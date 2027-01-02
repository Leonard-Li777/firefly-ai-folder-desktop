/**
 * 实时视频双语字幕主进程运行时服务 (Ticket 06 / Spec §3.4)
 *
 * 统一编排：
 * - SubtitleDao (SQLite V7 五表)
 * - Tier-0 软字幕探测与覆盖率门禁
 * - P0RealtimeSessionManager（内存态单聚焦实时会话）
 * - SubtitleExtractionQueue（持久化 P1/P2 独立队列）
 * - IPC 推送广播器（cue-patch / job-progress / job-removed）
 */

import * as fs from 'fs'
import { logger, LogCategory } from '@firefly/shared'
import { getEditionPolicy } from '../../../shared/edition'
import {
  TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
  TRANSLATION_PLUGIN_MODULE_ID,
  getTranslationModelSetupService,
  resolveInstalledTranslationModelPaths
} from './translation-model-setup-service'
import type {
  BilingualSubtitleCueView,
  ModeCReason,
  SubtitleCapabilitySummaryResponse,
  SubtitleControlQueueRequest,
  SubtitleControlQueueResponse,
  SubtitleCuePatchEvent,
  SubtitleEditCueRequest,
  SubtitleEditCueResponse,
  SubtitleEnqueueBackgroundRequest,
  SubtitleEnqueueImmediateRequest,
  SubtitleJobProgressEvent,
  SubtitleJobRemovedEvent,
  SubtitleListQueueRequest,
  SubtitleListQueueResponse,
  SubtitleModelReadiness,
  SubtitleProbeTracksRequest,
  SubtitleProbeTracksResponse,
  SubtitleSeekRequest,
  SubtitleSeekResponse,
  SubtitleSetAutoBgExtractRequest,
  SubtitleStartSessionRequest,
  SubtitleStartSessionResponse,
  SubtitleStopSessionRequest,
  VideoSubtitleJobRecord,
  VideoSubtitleTrackRecord
} from '@firefly/types'
import { resourceArbiter, type ResourceLease } from '../resource-arbiter'
import {
  AiEngineMtBrokerClient,
  OmniAsrHttpClient,
  P0RealtimeSessionManager,
  SUBTITLE_PIPELINE_VER,
  SubtitleCapabilityCalibrator,
  SubtitleDao,
  SubtitleEngineError,
  SubtitleExtractionQueue,
  computeSourceKey,
  probeTier0Tracks,
  type ISubtitleAsrEngine,
  type ISubtitleMtEngine,
  type IVramArbiterLike,
  type IFfprobeRunner,
  type SubtitleDatabaseLike
} from '@firefly/core-engine'

import {
  TranslationSidecarReclaimController,
  type TranslationSidecarReclaimSnapshot,
  type TranslationSidecarStopResult
} from '@pro/perf/translation-sidecar-reclaim'

export type { TranslationSidecarReclaimSnapshot, TranslationSidecarStopResult }

export interface SubtitlePushBroadcaster {
  sendCuePatch: (windowId: number, event: SubtitleCuePatchEvent) => void
  broadcastJobProgress: (event: SubtitleJobProgressEvent) => void
  broadcastJobRemoved: (event: SubtitleJobRemovedEvent) => void
}

export interface SubtitleRuntimeServiceDeps {
  db: SubtitleDatabaseLike
  asrEngine?: ISubtitleAsrEngine
  mtEngine?: ISubtitleMtEngine
  mtBrokerClient?: Pick<
    AiEngineMtBrokerClient,
    'checkCoexistence' | 'acquireSlot' | 'heartbeatSlot' | 'releaseSlot'
  > &
    Partial<Pick<AiEngineMtBrokerClient, 'checkHealth' | 'checkDiscreteGpuFullPrefetchEligible'>>
  vramArbiter?: IVramArbiterLike
  tier0Runner?: IFfprobeRunner
  broadcaster?: SubtitlePushBroadcaster
  checkFileExists?: (filePath: string) => Promise<boolean> | boolean
  resolveVideoDurationMs?: (filePath: string) => Promise<number> | number
  resolveFilePathByFingerprint?: (
    workspaceId: number,
    fileFingerprint: string
  ) => Promise<string | null> | string | null
  defaultAsrModelId?: string
  defaultMtModelId?: string
  defaultProfileKey?: string
  onForegroundStateChanged?: (active: boolean, workspaceId?: number | null) => void | Promise<void>
  resolveOmniBaseUrl?: () => string | null | undefined
  omniFetch?: typeof fetch
  resolveEngineBaseUrl?: () => string | null | undefined
  /** 双语字幕启动前按需确保 Tier 2 AI 引擎宿主在线（冷启动或休眠后唤醒，避免未就绪直接 fetch failed 落入 MODE_C） */
  ensureEngineRunning?: () => Promise<boolean>
  /** 是否允许双语翻译（萤核千寻 search_free 下固定 false，仅保留原声 ASR 字幕且不连接生成式引擎） */
  bilingualSupported?: boolean
  /** 翻译侧车空闲回收延迟（毫秒，默认 60_000） */
  translationIdleReclaimMs?: number
  /** `prove_reclaim` 返回 `reclaimed: false` 时的有界退避重试间隔（毫秒，默认 [2000, 4000, 8000]） */
  translationReclaimRetryBackoffMs?: number[]
  /** 可注入的停止翻译侧车回调（默认调用 `POST /api/model-broker/stop-translation`） */
  stopTranslationSidecar?: () => Promise<TranslationSidecarStopResult>
  isUserPausedBackground?: () => boolean
  isPowerBlocked?: () => boolean
  now?: () => number
}

const FALLBACK_OMNI_BASE_URL = 'http://127.0.0.1:8765'
const FALLBACK_ENGINE_BASE_URL = 'http://127.0.0.1:18765'

function safeResolveUrl(
  resolver: (() => string | null | undefined) | undefined,
  fallback: string
): string {
  try {
    const url = resolver?.()
    if (typeof url === 'string' && url.trim().length > 0) {
      return url.replace(/\/+$/, '')
    }
  } catch {
    // 服务发现未就绪时回退本地默认地址
  }
  return fallback
}

function createDynamicOriginFetch(getBaseUrl: () => string, baseFetch: typeof fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof input === 'string') {
      try {
        const parsed = new URL(input)
        const liveOrigin = new URL(getBaseUrl()).origin
        if (parsed.origin !== liveOrigin) {
          return baseFetch(`${liveOrigin}${parsed.pathname}${parsed.search}`, init)
        }
      } catch {
        // 保持原始 URL
      }
    }
    return baseFetch(input, init)
  }) as typeof fetch
}

export class SubtitleRuntimeService {
  public readonly dao: SubtitleDao
  public readonly calibrator: SubtitleCapabilityCalibrator
  public readonly p0Manager: P0RealtimeSessionManager
  public readonly queue: SubtitleExtractionQueue

  private readonly deps: SubtitleRuntimeServiceDeps
  private readonly asrEngine: ISubtitleAsrEngine
  private readonly mtEngine: ISubtitleMtEngine
  private readonly managedMtBrokerClient:
    | (Pick<
        AiEngineMtBrokerClient,
        'checkCoexistence' | 'acquireSlot' | 'heartbeatSlot' | 'releaseSlot'
      > &
        Partial<
          Pick<AiEngineMtBrokerClient, 'checkHealth' | 'checkDiscreteGpuFullPrefetchEligible'>
        >)
    | null
  private readonly translationSidecarReclaim: TranslationSidecarReclaimController<ResourceLease>
  private readonly defaultAsrModelId: string
  private readonly defaultMtModelId: string
  private readonly defaultProfileKey: string
  private readonly bilingualSupported: boolean

  private autoBgExtractEnabled = false
  private onlyWhenIdle = true
  private onlyOnAcPower = false
  private defaultTargetLang = 'zh-CN'

  /** sessionId -> windowId 映射，供 webContents 销毁时精准自动 GC */
  private sessionWindowMap = new Map<string, number>()
  /** Slice 2 红线：在 SubtitleRuntimeService 侧保留极薄的 activeP0Lease / isP0Active() 重入守卫，严禁在 ResourceArbiter.admit() 内静默复用 leaseId */
  private activeP0Lease: ResourceLease | null = null
  private p0BrokerSlotHeld = false
  private p0BrokerSlotIsSuspendOnly = false
  private p0CoexistMode = false
  private p0GpuFullPrefetchEnabled = false

  public getTranslationSidecarReclaimState(): TranslationSidecarReclaimSnapshot {
    return this.translationSidecarReclaim.getState()
  }

  public isP0Active(): boolean {
    return (
      this.activeP0Lease !== null ||
      this.p0BrokerSlotHeld ||
      (this.p0PumpAbortController !== null && !this.p0PumpAbortController.signal.aborted)
    )
  }
  private p0ActiveWorkspaceId: number | null = null
  private p0ActiveChatTemplatePath: string | undefined = undefined
  private p0ActiveBilingualMode = false
  private p0BrokerAcquireInFlight: Promise<boolean> | null = null
  private p0BrokerHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private startSessionSeq = 0
  private inFlightStartCount = 0
  private windowDestroyedSeq = 0
  private p0PumpAbortController: AbortController | null = null
  private p0FullVideoCompletedSessionId: string | null = null
  private p0AnchorPlaybackMs = 0
  private p0AnchorWallMs = 0
  private p0SessionDurationMs = 3_600_000

  constructor(deps: SubtitleRuntimeServiceDeps) {
    this.deps = deps
    this.dao = new SubtitleDao(deps.db, deps.now)
    this.defaultAsrModelId = deps.defaultAsrModelId ?? 'sensevoice-small'
    this.defaultMtModelId = deps.defaultMtModelId ?? TRANSLATION_HYMT3_RELATIVE_MODEL_ID
    this.defaultProfileKey = deps.defaultProfileKey ?? 'default_hardware_profile'
    this.bilingualSupported =
      deps.bilingualSupported ?? getEditionPolicy().hasCapability('subtitle_bilingual')

    const savedProfile = this.dao.getLatestCapabilityProfile()
    if (savedProfile) {
      this.autoBgExtractEnabled = savedProfile.autoBgExtractEnabled
    }

    this.calibrator = new SubtitleCapabilityCalibrator(savedProfile?.executionMode ?? 'MODE_A')
    if (savedProfile?.executionMode === 'MODE_C' && savedProfile.modeCReason) {
      this.calibrator.forceModeC(savedProfile.modeCReason)
    }

    const getOmniBaseUrl = () => safeResolveUrl(deps.resolveOmniBaseUrl, FALLBACK_OMNI_BASE_URL)
    const getEngineBaseUrl = () =>
      safeResolveUrl(deps.resolveEngineBaseUrl, FALLBACK_ENGINE_BASE_URL)

    this.asrEngine =
      deps.asrEngine ??
      new OmniAsrHttpClient({
        baseUrl: getOmniBaseUrl(),
        fetchImpl: createDynamicOriginFetch(getOmniBaseUrl, deps.omniFetch ?? globalThis.fetch)
      })
    const defaultMtClient =
      deps.mtEngine || !this.bilingualSupported
        ? null
        : new AiEngineMtBrokerClient({
            baseUrl: getEngineBaseUrl(),
            fetchImpl: createDynamicOriginFetch(getEngineBaseUrl, globalThis.fetch)
          })
    this.managedMtBrokerClient = deps.mtBrokerClient ?? defaultMtClient
    this.translationSidecarReclaim = new TranslationSidecarReclaimController<ResourceLease>({
      idleReclaimMs: deps.translationIdleReclaimMs,
      retryBackoffMs: deps.translationReclaimRetryBackoffMs,
      getEngineBaseUrl,
      isSessionForegroundActive: () =>
        this.inFlightStartCount > 0 || this.p0Manager.isSubtitleForegroundActive(),
      stopTranslationSidecar: deps.stopTranslationSidecar
    })
    this.mtEngine = deps.mtEngine ??
      defaultMtClient ?? {
        async translateCues(req) {
          return {
            translations: req.cues.map(c => ({ cueId: c.cueId, tgtText: c.srcText }))
          }
        }
      }

    this.queue = new SubtitleExtractionQueue({
      dao: this.dao,
      asrEngine: this.asrEngine,
      mtEngine: this.mtEngine,
      checkFileExists: deps.checkFileExists ?? (filePath => fs.existsSync(filePath)),
      resolveJobContext: async job => {
        const track = this.dao.getTrack(job.sourceKey)
        const livePaths = this.dao.listLiveWorkspacePathsForFingerprint(job.fileFingerprint)
        const filePath =
          job.filePath ??
          livePaths[0] ??
          (deps.resolveFilePathByFingerprint
            ? await deps.resolveFilePathByFingerprint(job.createdByWorkspaceId, job.fileFingerprint)
            : null)
        if (!filePath) return null
        const durationMs = deps.resolveVideoDurationMs
          ? await deps.resolveVideoDurationMs(filePath)
          : 120_000
        return {
          filePath,
          durationMs: Math.max(1_000, durationMs),
          srcLang: track?.sourceLang ?? 'auto',
          asrModelId: this.defaultAsrModelId,
          mtModelId: this.defaultMtModelId
        }
      },
      isSubtitleForegroundActive: () => this.p0Manager.isSubtitleForegroundActive(),
      isSourceLockedByP0: sourceKey => this.p0Manager.isSourceLockedByP0(sourceKey),
      isUserPausedBackground: deps.isUserPausedBackground,
      isPowerBlocked: deps.isPowerBlocked,
      onJobProgress: event => this.deps.broadcaster?.broadcastJobProgress(event),
      onJobRemoved: event => this.deps.broadcaster?.broadcastJobRemoved(event),
      now: deps.now
    })

    this.p0Manager = new P0RealtimeSessionManager({
      dao: this.dao,
      asrEngine: this.asrEngine,
      mtEngine: this.mtEngine,
      calibrator: this.calibrator,
      vramArbiter: deps.vramArbiter,
      preemptBackgroundWork: () => this.queue.preemptForForegroundP0(),
      onCuePatch: (windowId, payload) => {
        this.deps.broadcaster?.sendCuePatch(windowId, payload)
      },
      onTranslationDeferred: params => {
        // 两段式熔断触发 TRANSLATION_DEFERRED，自动转交后台队列补全
        this.queue.enqueue({
          createdByWorkspaceId: params.workspaceId,
          fileFingerprint: params.fileFingerprint,
          sourceKey: params.sourceKey,
          tgtLang: params.tgtLang,
          priority: 'P2_BACKGROUND',
          triggerSource: 'playback_prompt',
          priorityCursorMs: params.cursorMs
        })
      },
      now: deps.now
    })

    // 启动恢复：running -> waiting，paused 保持 paused
    this.queue.recoverOnStartup()
  }

  public isSubtitleForegroundActive(): boolean {
    return this.p0Manager.isSubtitleForegroundActive()
  }

  /**
   * 检查指定轨道是否存在人工精校记录（`user_edited = 1`，含原文精校与译文精校）。
   * 用于管线升级至 `SUBTITLE_PIPELINE_VER` 时保护历史 `v1` 人工精校成果不被隐藏或覆盖（Spec v1.3 §2.5）。
   */
  private hasUserEditedRecords(sourceKey: string): boolean {
    const cueEdited = this.deps.db
      .prepare(
        `SELECT 1 AS hit FROM video_subtitle_cues WHERE source_key = ? AND user_edited = 1 LIMIT 1`
      )
      .get(sourceKey)
    if (cueEdited) return true
    const trEdited = this.deps.db
      .prepare(
        `SELECT 1 AS hit FROM video_subtitle_translations WHERE source_key = ? AND user_edited = 1 LIMIT 1`
      )
      .get(sourceKey)
    return Boolean(trEdited)
  }

  /**
   * 按确定性优先级选取主轨道（Spec v1.3 §2.5）：
   * 1. 优先命中包含 `user_edited = 1` 人工精校记录的轨道（同为人工精校时优先当前 `SUBTITLE_PIPELINE_VER`）；
   * 2. 其次命中 `pipelineVer === SUBTITLE_PIPELINE_VER` 的轨道；
   * 3. 否则返回 `null`（视作未命中当前版本缓存）。
   */
  private selectPrimaryTrack(
    fileFingerprint: string,
    selectedTrack?: string
  ): VideoSubtitleTrackRecord | null {
    const existingTracks = this.dao.listTracksByFingerprint(fileFingerprint)
    const candidates = selectedTrack
      ? existingTracks.filter(t => t.audioOrSubtitleTrack === selectedTrack)
      : existingTracks
    if (candidates.length === 0) return null

    const userEditedTracks = candidates.filter(t => this.hasUserEditedRecords(t.sourceKey))
    if (userEditedTracks.length > 0) {
      return (
        userEditedTracks.find(t => t.pipelineVer === SUBTITLE_PIPELINE_VER) ?? userEditedTracks[0]
      )
    }

    return candidates.find(t => t.pipelineVer === SUBTITLE_PIPELINE_VER) ?? null
  }

  /**
   * 在 `startSession` 未传 `forceRefreshAsr` 时，查找应沿用的历史 `user_edited = 1` 人工精校轨道，
   * 确保 `probeTracks` 与 `startSession` 100% 一致、零双写分裂脑。
   */
  private findPreservedUserEditedTrack(
    fileFingerprint: string,
    selectedTrack: string | undefined,
    explicitSrcLang: string | null
  ): VideoSubtitleTrackRecord | null {
    const existingTracks = this.dao.listTracksByFingerprint(fileFingerprint)
    const candidates = selectedTrack
      ? existingTracks.filter(t => t.audioOrSubtitleTrack === selectedTrack)
      : existingTracks
    const userEditedTracks = candidates.filter(t => {
      if (!this.hasUserEditedRecords(t.sourceKey)) return false
      if (explicitSrcLang && t.sourceLang) {
        const trackLang = normalizeSpokenLanguageCode(t.sourceLang)
        if (trackLang && trackLang !== explicitSrcLang) {
          return false
        }
      }
      return true
    })
    if (userEditedTracks.length === 0) return null
    return (
      userEditedTracks.find(t => t.pipelineVer === SUBTITLE_PIPELINE_VER) ?? userEditedTracks[0]
    )
  }

  public async probeTracks(req: SubtitleProbeTracksRequest): Promise<SubtitleProbeTracksResponse> {
    const tgtLang = req.tgtLang ?? this.defaultTargetLang
    const probe = this.deps.tier0Runner
      ? await probeTier0Tracks(this.deps.tier0Runner, {
          filePath: req.filePath,
          tgtLang
        })
      : {
          embeddedTracks: [],
          sidecarTracks: [],
          trackDisposition: 'asr_mt_fallback' as const,
          graphicSubtitleDetected: false,
          hasEffectiveAudio: true
        }

    const primaryTrack = this.selectPrimaryTrack(req.fileFingerprint)
    const sourceKey =
      primaryTrack?.sourceKey ??
      computeSourceKey({
        fileFingerprint: req.fileFingerprint,
        mediaRevision: 'v1',
        audioOrSubtitleTrack: 'audio:0',
        extractorOrAsrVer: this.defaultAsrModelId,
        pipelineVer: SUBTITLE_PIPELINE_VER
      })

    const cachedLanguages = primaryTrack ? this.dao.listCachedLanguages(sourceKey) : []
    const cues = primaryTrack ? this.dao.getJoinedCuesForPlayback(sourceKey, tgtLang) : []
    const cacheState =
      cues.length === 0
        ? 'none'
        : cues.every(c => c.trStatus === 'TRANSLATED')
          ? 'complete'
          : 'partial'

    let modelReadiness: SubtitleModelReadiness = 'ready'
    let modelDownloadProgress: number | undefined
    if (this.bilingualSupported && this.mtEngine.checkHealth) {
      const health = await this.mtEngine.checkHealth(this.defaultMtModelId)
      modelReadiness = health.modelReadiness
      modelDownloadProgress = health.downloadProgress
    }

    return {
      embeddedTracks: probe.embeddedTracks,
      sidecarTracks: probe.sidecarTracks,
      trackDisposition: probe.trackDisposition,
      graphicSubtitleDetected: probe.graphicSubtitleDetected,
      cachedLanguages,
      modelReadiness,
      modelDownloadProgress,
      cacheState,
      sourceKey,
      hasEffectiveAudio: probe.hasEffectiveAudio
    }
  }

  private startP0BrokerHeartbeat(): void {
    this.stopP0BrokerHeartbeat()
    if (!this.managedMtBrokerClient) return
    this.p0BrokerHeartbeatTimer = setInterval(() => {
      if (!this.p0BrokerSlotHeld || !this.managedMtBrokerClient) {
        this.stopP0BrokerHeartbeat()
        return
      }
      void this.managedMtBrokerClient.heartbeatSlot('subtitle_p0_realtime').catch(err => {
        logger.warn(LogCategory.MAIN, '[SubtitleRuntime] heartbeatSlot 失败:', err)
      })
    }, 30_000)
  }

  private stopP0BrokerHeartbeat(): void {
    if (this.p0BrokerHeartbeatTimer !== null) {
      clearInterval(this.p0BrokerHeartbeatTimer)
      this.p0BrokerHeartbeatTimer = null
    }
  }

  private async releaseP0BrokerSlotIfIdle(
    allowWhileSessionMounted = false,
    expectedSession?: { sessionId: string; sessionEpoch: number }
  ): Promise<void> {
    if (this.p0BrokerAcquireInFlight) {
      await this.p0BrokerAcquireInFlight.catch(() => {})
    }
    if (this.inFlightStartCount > 0) {
      return
    }
    if (allowWhileSessionMounted) {
      if (this.p0PumpAbortController !== null) {
        return
      }
      if (expectedSession) {
        const active = this.p0Manager.getActiveSessionInfo()
        if (
          !active ||
          active.sessionId !== expectedSession.sessionId ||
          active.sessionEpoch !== expectedSession.sessionEpoch
        ) {
          return
        }
      }
    } else if (this.p0Manager.isSubtitleForegroundActive()) {
      return
    }
    const shouldHoldForSidecarReclaim = this.translationSidecarReclaim.isSidecarActive()
    this.p0CoexistMode = false
    this.p0GpuFullPrefetchEnabled = false
    if (shouldHoldForSidecarReclaim) {
      // 共存模式翻译侧车仍常驻显存：将 activeP0Lease 交由 Pro 回收控制器保持占位并启动 60s 空闲回收计时器
      const leaseToHold = this.activeP0Lease
      this.activeP0Lease = null
      this.translationSidecarReclaim.scheduleIdleReclaim(leaseToHold)
    } else if (this.activeP0Lease) {
      const leaseToRelease = this.activeP0Lease
      this.activeP0Lease = null
      await leaseToRelease.release().catch((err: unknown) => {
        logger.warn(
          LogCategory.MAIN,
          '[SubtitleRuntime] 释放 P0 复合 ResourceArbiter 租约失败:',
          err
        )
      })
    }
    if (!this.p0BrokerSlotHeld) return
    this.p0BrokerSlotHeld = false
    this.p0BrokerSlotIsSuspendOnly = false
    this.stopP0BrokerHeartbeat()
    if (this.managedMtBrokerClient) {
      await this.managedMtBrokerClient.releaseSlot('subtitle_p0_realtime').catch(err => {
        logger.warn(LogCategory.MAIN, '[SubtitleRuntime] releaseSlot 失败:', err)
      })
    }
  }

  private stopP0WindowPump(): void {
    if (this.p0PumpAbortController) {
      this.p0PumpAbortController.abort()
      this.p0PumpAbortController = null
    }
  }

  /**
   * 窗口泵送正常跑完退出后立即回收 P0 独占租约与分析队列 GPU 让路锁，
   * 避免视频预览仍挂载但已无翻译推理时持续占锁阻塞 WeMM 与分析队列自动调度。
   * @pitfall: 必须保留泵送完成自动释放及 await 后 sessionId/sessionEpoch/p0PumpAbortController 复核 | 禁改后果：视频预览停留挂载时 subtitle_p0_realtime 独占租约与分析队列 GPU 让路锁永久泄漏，导致 WeMM 报 ERR_ENGINE_BUSY 且主分析队列停止自动调度；删去复核会在 seek 重泵时误释新泵槽位 | 详见：docs/retro/PITFALLS.md §2
   */
  private async releaseP0LeasesAfterPumpComplete(
    sessionId: string,
    sessionEpoch: number
  ): Promise<void> {
    if (this.inFlightStartCount > 0 || this.p0PumpAbortController !== null) return
    const active = this.p0Manager.getActiveSessionInfo()
    if (!active || active.sessionId !== sessionId || active.sessionEpoch !== sessionEpoch) {
      return
    }
    const hadExclusiveHold = this.p0BrokerSlotHeld || this.activeP0Lease !== null
    await this.releaseP0BrokerSlotIfIdle(true, { sessionId, sessionEpoch })
    const activeAfter = this.p0Manager.getActiveSessionInfo()
    if (
      this.inFlightStartCount === 0 &&
      this.p0PumpAbortController === null &&
      activeAfter &&
      activeAfter.sessionId === sessionId &&
      activeAfter.sessionEpoch === sessionEpoch
    ) {
      await this.deps.onForegroundStateChanged?.(false)
      if (hadExclusiveHold) {
        logger.info(
          LogCategory.MAIN,
          `[SubtitleRuntime] P0 窗口泵送完成，已自动释放前台独占租约与分析队列 GPU 让路锁 (session=${sessionId})`
        )
      }
    }
  }

  private startP0WindowPump(
    sessionId: string,
    sessionEpoch: number,
    startPositionMs: number,
    durationMs: number
  ): void {
    this.stopP0WindowPump()
    const controller = new AbortController()
    this.p0PumpAbortController = controller
    const nowFn = this.deps.now ?? (() => Date.now())
    this.p0AnchorPlaybackMs = Math.max(0, startPositionMs)
    this.p0AnchorWallMs = nowFn()
    this.p0SessionDurationMs = Math.max(15_000, durationMs)
    void this.runP0WindowPumpLoop(
      sessionId,
      sessionEpoch,
      this.p0AnchorPlaybackMs,
      this.p0SessionDurationMs,
      controller.signal
    ).finally(() => {
      if (this.p0PumpAbortController === controller) {
        this.p0PumpAbortController = null
      }
      if (!controller.signal.aborted) {
        void this.releaseP0LeasesAfterPumpComplete(sessionId, sessionEpoch).catch(err => {
          logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 泵送完成后自动释放租约失败:', err)
        })
      }
    })
  }

  private async acquireP0BrokerSlot(
    wantSuspendOnly: boolean,
    workspaceId: number,
    chatTemplatePath?: string
  ): Promise<boolean> {
    if (!this.managedMtBrokerClient) {
      return false
    }
    if (this.p0BrokerAcquireInFlight) {
      return this.p0BrokerAcquireInFlight
    }
    const mtBrokerClient = this.managedMtBrokerClient
    // 若已持有方案 A 独占租约（LLM/WeMM 已被驱逐），跳过共存探针直接走 allowNestedOverride，避免空闲显存虚高导致误切共存并泄漏独占租约
    const alreadyHoldingExclusiveLease = this.p0BrokerSlotHeld
    this.p0BrokerAcquireInFlight = (async () => {
      let acquiredP0LeaseThisCall = false
      const rollbackAcquiredP0Lease = async (): Promise<void> => {
        if (!acquiredP0LeaseThisCall || !this.activeP0Lease) return
        const toRelease = this.activeP0Lease
        this.activeP0Lease = null
        acquiredP0LeaseThisCall = false
        await toRelease.release().catch(() => {})
      }
      try {
        // 若新会话在 60s 翻译侧车空闲回收窗口内到来，立即取消回收计时器并接管既有租约占位
        const reclaimedLease = this.translationSidecarReclaim.cancelAndTakeHeldLease()
        if (!this.activeP0Lease && reclaimedLease) {
          this.activeP0Lease = reclaimedLease
        }

        // Slice 2: 复合 P0 租约（omni_ort ASR + ai_engine_mt MT），已持有时通过重入守卫复用/透传 parentLeaseId
        if (!this.activeP0Lease) {
          const admission = await resourceArbiter.admit({
            callerId: 'subtitle_p0_realtime',
            priority: 'P0',
            targets: wantSuspendOnly ? ['omni_ort'] : ['omni_ort', 'ai_engine_mt'],
            targetModes: wantSuspendOnly
              ? { omni_ort: 'mixed_dml' }
              : { omni_ort: 'mixed_dml', ai_engine_mt: 'gpu_heavy' },
            targetDemands: wantSuspendOnly
              ? { omni_ort: { ramMb: 512, vramMb: 512 } }
              : {
                  omni_ort: { ramMb: 512, vramMb: 512 },
                  ai_engine_mt: { ramMb: 512, vramMb: 1536 }
                },
            executionProvider: 'dml',
            cancelable: false
          })
          if (admission.admitted) {
            this.activeP0Lease = admission.lease
            acquiredP0LeaseThisCall = true
          } else {
            logger.warn(
              LogCategory.MAIN,
              `[SubtitleRuntime] P0 复合租约准入受限 (${admission.reason})，继续由底层共存探针与 CPU 降级通道兜底`
            )
          }
        }
        const coexistence = alreadyHoldingExclusiveLease
          ? {
              canCoexist: false,
              isDiscreteGpu: false,
              freeVramMb: 0,
              mtEstimatedVramMb: 0,
              remainingAfterMtMb: 0,
              minHeadroomMb: 3072,
              translationWorkerRunning: false
            }
          : await mtBrokerClient.checkCoexistence(this.defaultMtModelId).catch(async err => {
              await rollbackAcquiredP0Lease()
              throw err
            })
        if (coexistence.canCoexist) {
          logger.info(
            LogCategory.MAIN,
            `[SubtitleRuntime] 显存余量充足（加载翻译模型后预计余量 ${coexistence.remainingAfterMtMb}MB >= ${coexistence.minHeadroomMb}MB），语言模型常驻且不暂停分析队列 GPU 阶段`
          )
          if (wantSuspendOnly) {
            // 单语 ASR 且显存充足：通用语言模型保持常驻，无需抢占槽位
            this.p0CoexistMode = true
            this.activeP0Lease?.markReady()
            return true
          }
          try {
            const res = await mtBrokerClient.acquireSlot({
              targetModel: this.defaultMtModelId,
              holder: 'subtitle_p0_realtime',
              priority: 'foreground',
              isTemporary: true,
              leaseTtlSecs: 120,
              allowCoexist: true,
              allowNestedOverride: true,
              launchProfile: {
                profileName: 'subtitle_mt_hymt3',
                parallel: 1,
                ctxSize: 8192,
                repeatPenalty: 1.05,
                jinja: true,
                chatTemplateFile: chatTemplatePath
              }
            })
            const grantMode = (res.grant as { mode?: string } | undefined)?.mode
            if (grantMode === 'coexist') {
              this.p0CoexistMode = true
              this.translationSidecarReclaim.setSidecarActive(true)
              this.activeP0Lease?.markReady()
              return true
            }
            // 侧车拉起失败自动回退独占模式：立即让分析队列让路并持有独占租约
            this.p0CoexistMode = false
            await this.deps.onForegroundStateChanged?.(true, workspaceId)
            this.p0BrokerSlotHeld = true
            this.p0BrokerSlotIsSuspendOnly = false
            this.startP0BrokerHeartbeat()
            this.activeP0Lease?.markReady()
            return true
          } catch (err) {
            this.p0CoexistMode = false
            await rollbackAcquiredP0Lease()
            logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 共存模式拉起翻译侧车失败:', err)
            return false
          }
        }

        // 方案 A：显存余量不足 3GB -> 先暂停分析队列 GPU 阶段，再让语言模型与 WeMM 让路（双语切 Hy-MT3 / 单语卸载释放显存）
        this.p0CoexistMode = false
        await this.deps.onForegroundStateChanged?.(true, workspaceId)
        try {
          await mtBrokerClient.acquireSlot({
            targetModel: wantSuspendOnly ? '__subtitle_yield__' : this.defaultMtModelId,
            holder: 'subtitle_p0_realtime',
            priority: 'foreground',
            isTemporary: true,
            leaseTtlSecs: 120,
            allowCoexist: false,
            suspendOnly: wantSuspendOnly,
            allowNestedOverride: true,
            launchProfile: wantSuspendOnly
              ? undefined
              : {
                  profileName: 'subtitle_mt_hymt3',
                  parallel: 1,
                  ctxSize: 8192,
                  repeatPenalty: 1.05,
                  jinja: true,
                  chatTemplateFile: chatTemplatePath
                }
          })
          this.p0BrokerSlotHeld = true
          this.p0BrokerSlotIsSuspendOnly = wantSuspendOnly
          this.startP0BrokerHeartbeat()
          this.activeP0Lease?.markReady()
          return true
        } catch (err) {
          // Broker 不可用或忙碌时交由 p0Manager.startSession 走既定降级路径
          await rollbackAcquiredP0Lease()
          logger.warn(LogCategory.MAIN, '[SubtitleRuntime] acquireSlot 失败:', err)
          return false
        }
      } finally {
        this.p0BrokerAcquireInFlight = null
      }
    })()
    return this.p0BrokerAcquireInFlight
  }

  private async runP0WindowPumpLoop(
    sessionId: string,
    sessionEpoch: number,
    startPositionMs: number,
    durationMs: number,
    signal: AbortSignal
  ): Promise<void> {
    const WINDOW_MS = 15_000
    const IDLE_WAIT_MS = 500
    const RETRY_DELAY_MS = 1_500
    const MAX_CONSECUTIVE_EMPTY = this.p0GpuFullPrefetchEnabled ? 40 : 8
    const nowFn = this.deps.now ?? (() => Date.now())

    const sleepAbortable = (ms: number): Promise<void> =>
      new Promise(resolve => {
        if (signal.aborted) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })

    // 从当前播放点前 2 秒开始首窗，确保拖动进度条后立即识别当前句而非等待整段 15 秒前文；
    // 独显全量预取模式下到达片尾后自动绕回 [0, initialCursorMs) 补齐视频开头（如中途切换原声语言清缓存后）。
    const initialCursorMs = Math.max(0, startPositionMs - 2_000)
    let cursorMs = initialCursorMs
    let segmentEndMs = durationMs
    let wrappedToHead = false
    let consecutiveErrors = 0
    let consecutiveEmpty = 0
    let skippedErrorWindow = false

    // 若前序泵送已完成并释放了独占租约，用户拖动进度条触发重泵时按需重新申请槽位
    if (
      !signal.aborted &&
      this.managedMtBrokerClient &&
      !this.p0BrokerSlotHeld &&
      !this.p0CoexistMode &&
      cursorMs < segmentEndMs
    ) {
      const acquired = await this.acquireP0BrokerSlot(
        !this.p0ActiveBilingualMode,
        this.p0ActiveWorkspaceId ?? 0,
        this.p0ActiveChatTemplatePath
      ).catch(err => {
        logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 重泵按需申请翻译槽位失败:', err)
        return false
      })
      if (signal.aborted) {
        return
      }
      if (!acquired && this.p0ActiveBilingualMode) {
        logger.warn(
          LogCategory.MAIN,
          `[SubtitleRuntime] 重泵未能重新获取翻译槽位，终止本次窗口泵送 (session=${sessionId})`
        )
        return
      }
    }

    while (!signal.aborted && cursorMs < segmentEndMs) {
      const active = this.p0Manager.getActiveSessionInfo()
      if (!active || active.sessionId !== sessionId || active.sessionEpoch !== sessionEpoch) {
        break
      }

      const lookaheadMs = this.calibrator.getSnapshot().lookaheadSec * 1000
      if (lookaheadMs <= 0) {
        break
      }

      const estimatedPlayheadMs =
        this.p0AnchorPlaybackMs + Math.max(0, nowFn() - this.p0AnchorWallMs)
      if (!this.p0GpuFullPrefetchEnabled && cursorMs > estimatedPlayheadMs + lookaheadMs) {
        await sleepAbortable(IDLE_WAIT_MS)
        continue
      }

      const coreEndMs = Math.min(segmentEndMs, cursorMs + WINDOW_MS)
      try {
        const res = await this.p0Manager.processWindow({
          coreStartMs: cursorMs,
          coreEndMs,
          playbackPositionMs: estimatedPlayheadMs,
          bypassLookaheadLimit: this.p0GpuFullPrefetchEnabled
        })
        if (signal.aborted || res.droppedStaleEpoch) {
          break
        }
        consecutiveErrors = 0
        if (res.finalCues.length === 0) {
          consecutiveEmpty++
        } else {
          consecutiveEmpty = 0
        }
        cursorMs = coreEndMs
        if (
          cursorMs >= segmentEndMs &&
          !wrappedToHead &&
          this.p0GpuFullPrefetchEnabled &&
          initialCursorMs > 0
        ) {
          wrappedToHead = true
          cursorMs = 0
          segmentEndMs = initialCursorMs
          consecutiveEmpty = 0
          continue
        }
        if (consecutiveEmpty >= MAX_CONSECUTIVE_EMPTY) {
          break
        }
      } catch (err) {
        if (signal.aborted) {
          break
        }
        const errMsg = err instanceof Error ? err.message : String(err)
        const isUnsupportedLanguage =
          (err instanceof SubtitleEngineError && err.code === 'UNSUPPORTED_LANGUAGE') ||
          /UNSUPPORTED_LANGUAGE|Omni\s+ASR\s+HTTP\s+422/i.test(errMsg)
        if (isUnsupportedLanguage) {
          logger.warn(
            LogCategory.MAIN,
            `[SubtitleRuntime] P0 实时字幕语种不受当前本地 ASR 模型支持，终止窗口泵送 (session=${sessionId}, cursorMs=${cursorMs}):`,
            errMsg
          )
          break
        }
        consecutiveErrors++
        logger.warn(
          LogCategory.MAIN,
          `[SubtitleRuntime] P0 窗口泵送失败 (session=${sessionId}, cursorMs=${cursorMs}, consecutiveErrors=${consecutiveErrors}):`,
          err
        )
        const isBrokerDisrupted =
          /503\s+resource\s+pressure|not\s+ready\s+within|MT\s+HTTP\s+502|bad_gateway|fetch\s+failed|ECONNREFUSED|socket\s+hang\s+up/i.test(
            errMsg
          )
        if (
          consecutiveErrors === 1 &&
          isBrokerDisrupted &&
          this.p0ActiveBilingualMode &&
          this.managedMtBrokerClient
        ) {
          logger.warn(
            LogCategory.MAIN,
            '[SubtitleRuntime] 检测到翻译侧车/引擎中断或 502/503，正在自动唤醒引擎并重新协商槽位（共存/方案 A）...'
          )
          const hadHeldSlot = this.p0BrokerSlotHeld
          this.p0CoexistMode = false
          this.p0BrokerSlotHeld = false
          this.p0BrokerSlotIsSuspendOnly = false
          this.stopP0BrokerHeartbeat()
          if (this.deps.ensureEngineRunning) {
            await this.deps.ensureEngineRunning().catch(wakeErr => {
              logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 自愈唤醒 AI 引擎宿主失败:', wakeErr)
              return false
            })
            if (signal.aborted) {
              break
            }
          }
          if (hadHeldSlot) {
            await this.managedMtBrokerClient.releaseSlot('subtitle_p0_realtime').catch(relErr => {
              logger.warn(
                LogCategory.MAIN,
                '[SubtitleRuntime] 自愈前释放旧独占租约失败（忽略继续重协商）:',
                relErr
              )
            })
            if (signal.aborted) {
              break
            }
          }
          const recovered = await this.acquireP0BrokerSlot(
            false,
            this.p0ActiveWorkspaceId ?? 0,
            this.p0ActiveChatTemplatePath
          ).catch(recoverErr => {
            logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 翻译槽位自愈协商异常:', recoverErr)
            return false
          })
          if (recovered && !signal.aborted) {
            consecutiveErrors = 0
            const prefetchProbe = await (
              this.managedMtBrokerClient.checkDiscreteGpuFullPrefetchEligible?.(
                this.defaultMtModelId
              ) ??
              Promise.resolve({
                eligible: false,
                activeBackend: null,
                freeVramMb: 0,
                minHeadroomMb: 3072
              })
            ).catch(() => ({
              eligible: false,
              activeBackend: null,
              freeVramMb: 0,
              minHeadroomMb: 3072
            }))
            const latestActive = this.p0Manager.getActiveSessionInfo()
            if (
              !signal.aborted &&
              latestActive &&
              latestActive.sessionId === sessionId &&
              latestActive.sessionEpoch === sessionEpoch
            ) {
              this.p0GpuFullPrefetchEnabled = prefetchProbe.eligible
              logger.info(
                LogCategory.MAIN,
                `[SubtitleRuntime] 翻译槽位已自愈恢复 (coexist=${this.p0CoexistMode}, fullPrefetch=${this.p0GpuFullPrefetchEnabled})`
              )
            }
          }
        }
        if (consecutiveErrors >= 3) {
          cursorMs = coreEndMs
          consecutiveErrors = 0
          skippedErrorWindow = true
        }
        await sleepAbortable(RETRY_DELAY_MS)
      }
    }

    const activeAtEnd = this.p0Manager.getActiveSessionInfo()
    if (
      !signal.aborted &&
      !skippedErrorWindow &&
      cursorMs >= segmentEndMs &&
      (initialCursorMs === 0 || wrappedToHead) &&
      consecutiveEmpty < MAX_CONSECUTIVE_EMPTY &&
      activeAtEnd?.sessionId === sessionId &&
      activeAtEnd?.sessionEpoch === sessionEpoch
    ) {
      this.p0FullVideoCompletedSessionId = sessionId
    }
  }

  public async startSession(
    windowId: number,
    req: SubtitleStartSessionRequest
  ): Promise<SubtitleStartSessionResponse> {
    const myStartSeq = ++this.startSessionSeq
    const destroyedSeqBefore = this.windowDestroyedSeq
    this.p0FullVideoCompletedSessionId = null
    this.inFlightStartCount++
    let shouldReleaseOnExit = false

    const explicitSrcLang = normalizeSpokenLanguageCode(req.srcLang)
    const preservedUserEditedTrack = req.forceRefreshAsr
      ? null
      : this.findPreservedUserEditedTrack(req.fileFingerprint, req.selectedTrack, explicitSrcLang)
    const sourceKey =
      preservedUserEditedTrack?.sourceKey ??
      computeSourceKey({
        fileFingerprint: req.fileFingerprint,
        mediaRevision: 'v1',
        audioOrSubtitleTrack: req.selectedTrack ?? 'audio:0',
        extractorOrAsrVer: this.defaultAsrModelId,
        pipelineVer: SUBTITLE_PIPELINE_VER,
        ...(explicitSrcLang ? { srcLang: explicitSrcLang } : {})
      })

    const makeCancelledModeCResponse = (): SubtitleStartSessionResponse => ({
      sessionId: '',
      sessionEpoch: this.p0Manager.getCurrentEpoch(),
      sourceKey,
      executionMode: 'MODE_C',
      modeCReason: null,
      modelReadiness: 'ready',
      cacheState: 'none',
      cachedCues: [],
      needsUserPromptForQueue: false
    })

    try {
      if (req.forceRefreshAsr) {
        const purged = this.dao.purgeAsrTracksByFingerprint(req.fileFingerprint)
        if (purged.deletedTrackCount > 0 || purged.deletedCueCount > 0) {
          logger.info(
            LogCategory.MAIN,
            `[SubtitleRuntime] 切换原声语言强制刷新 ASR 缓存: file=${req.fileFingerprint}, srcLang=${req.srcLang ?? 'auto'}, tracks=${purged.deletedTrackCount}, cues=${purged.deletedCueCount}, translations=${purged.deletedTranslationCount}, jobs=${purged.deletedJobCount}`
          )
        }
      }

      const existingTrack = this.dao.getTrack(sourceKey)
      const durationMs = this.deps.resolveVideoDurationMs
        ? await this.deps.resolveVideoDurationMs(req.filePath)
        : 3_600_000

      if (myStartSeq !== this.startSessionSeq) {
        return makeCancelledModeCResponse()
      }
      if (
        this.windowDestroyedSeq !== destroyedSeqBefore &&
        !this.p0Manager.isSubtitleForegroundActive()
      ) {
        shouldReleaseOnExit = true
        return makeCancelledModeCResponse()
      }

      const effectiveBilingualMode = this.bilingualSupported ? Boolean(req.bilingualMode) : false

      if (this.managedMtBrokerClient) {
        if (effectiveBilingualMode && this.deps.ensureEngineRunning) {
          const engineReady = await this.deps.ensureEngineRunning().catch(err => {
            logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 按需唤醒 AI 引擎宿主失败:', err)
            return false
          })
          if (!engineReady) {
            logger.warn(
              LogCategory.MAIN,
              '[SubtitleRuntime] AI 引擎宿主未就绪，继续由模型目录兜底与降级通道处理'
            )
          }
          if (myStartSeq !== this.startSessionSeq) {
            return makeCancelledModeCResponse()
          }
          if (
            this.windowDestroyedSeq !== destroyedSeqBefore &&
            !this.p0Manager.isSubtitleForegroundActive()
          ) {
            shouldReleaseOnExit = true
            return makeCancelledModeCResponse()
          }
        }

        let installedPaths: Awaited<ReturnType<typeof resolveInstalledTranslationModelPaths>> = null
        let modelsDirAuthoritative = true
        if (effectiveBilingualMode) {
          try {
            const setupService = getTranslationModelSetupService()
            if (typeof setupService.resolveModelsDirDetailed === 'function') {
              const resolved = await setupService.resolveModelsDirDetailed()
              modelsDirAuthoritative = resolved.authoritative
              installedPaths = resolveInstalledTranslationModelPaths(resolved.modelsDir)
            } else {
              const modelsDir = await setupService.getModelsDir()
              installedPaths = resolveInstalledTranslationModelPaths(modelsDir)
            }
          } catch (err) {
            logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 解析翻译模型路径失败:', err)
            installedPaths = null
            modelsDirAuthoritative = false
          }

          if (!installedPaths) {
            let pluginActiveInDb = false
            if (!modelsDirAuthoritative) {
              try {
                const { modularResourceService } =
                  await import('../system/modular-resource-service')
                pluginActiveInDb =
                  modularResourceService?.getModule?.(TRANSLATION_PLUGIN_MODULE_ID)
                    ?.install_state === 'active'
              } catch {
                pluginActiveInDb = false
              }
            }

            const cachedCues = this.dao.getJoinedCuesForPlayback(sourceKey, req.tgtLang)
            if (pluginActiveInDb && !modelsDirAuthoritative) {
              logger.warn(
                LogCategory.MAIN,
                '[SubtitleRuntime] 翻译插件已激活但引擎未就绪（modelsDir 为非权威兜底），暂以 MODE_C(modeCReason=null) 保持缓存字幕而不误报 model_missing 或 resource_pressure'
              )
              return {
                sessionId: '',
                sessionEpoch: this.p0Manager.getCurrentEpoch(),
                sourceKey,
                executionMode: 'MODE_C',
                modeCReason: null,
                modelReadiness: 'ready',
                cacheState: cachedCues.length > 0 ? 'partial' : 'none',
                cachedCues,
                needsUserPromptForQueue: false
              }
            }

            return {
              sessionId: '',
              sessionEpoch: this.p0Manager.getCurrentEpoch(),
              sourceKey,
              executionMode: 'MODE_C',
              modeCReason: null,
              modelReadiness: 'model_missing',
              cacheState: cachedCues.length > 0 ? 'partial' : 'none',
              cachedCues,
              needsUserPromptForQueue: false
            }
          }
        }

        if (this.p0BrokerAcquireInFlight) {
          await this.p0BrokerAcquireInFlight.catch(() => {})
        }

        if (myStartSeq !== this.startSessionSeq) {
          return makeCancelledModeCResponse()
        }

        const wantSuspendOnly = !effectiveBilingualMode
        this.p0ActiveWorkspaceId = req.workspaceId
        this.p0ActiveChatTemplatePath = installedPaths?.chatTemplatePath
        this.p0ActiveBilingualMode = effectiveBilingualMode
        let needAcquireSlot = !this.p0BrokerSlotHeld
        if (this.p0BrokerSlotHeld && this.p0BrokerSlotIsSuspendOnly !== wantSuspendOnly) {
          // 单语让路与双语翻译之间切换：走 allowNestedOverride 复用同一基线，切换成功前保留旧 p0BrokerSlotHeld 防失败泄漏
          needAcquireSlot = true
        } else if (this.p0BrokerSlotHeld && !this.p0BrokerSlotIsSuspendOnly) {
          // 防御性校验：若底层引擎已被外部切回通用模型或停止导致与租约失同步，先释放再重新切回 Hy-MT3
          try {
            const status = this.managedMtBrokerClient.checkHealth
              ? await this.managedMtBrokerClient.checkHealth(this.defaultMtModelId)
              : { state: 'ready' as const }
            if (status.state !== 'ready') {
              this.p0BrokerSlotHeld = false
              this.stopP0BrokerHeartbeat()
              needAcquireSlot = true
              await this.managedMtBrokerClient.releaseSlot('subtitle_p0_realtime').catch(err => {
                logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 失同步释放槽位失败:', err)
              })
            }
          } catch (err) {
            logger.warn(
              LogCategory.MAIN,
              '[SubtitleRuntime] 校验翻译槽位健康状态失败，先释放旧槽位:',
              err
            )
            this.p0BrokerSlotHeld = false
            this.stopP0BrokerHeartbeat()
            needAcquireSlot = true
            await this.managedMtBrokerClient
              .releaseSlot('subtitle_p0_realtime')
              .catch(releaseErr => {
                logger.warn(
                  LogCategory.MAIN,
                  '[SubtitleRuntime] 健康校验异常后释放槽位失败:',
                  releaseErr
                )
              })
          }
        }

        if (needAcquireSlot) {
          await this.acquireP0BrokerSlot(
            wantSuspendOnly,
            req.workspaceId,
            installedPaths?.chatTemplatePath
          )

          // 若等待 acquireSlot 期间已被更新的 startSession 接管，直接让出而不释放槽位（避免抖动）
          if (myStartSeq !== this.startSessionSeq) {
            return makeCancelledModeCResponse()
          }
          // 若等待 acquireSlot 期间窗口被销毁，标记退出时回收槽位与让路租约
          if (
            this.windowDestroyedSeq !== destroyedSeqBefore &&
            !this.p0Manager.isSubtitleForegroundActive()
          ) {
            shouldReleaseOnExit = true
            return makeCancelledModeCResponse()
          }
        }
      }

      const resolvedSrcLang = await this.resolveSpokenLanguage(
        req.filePath,
        req.srcLang,
        existingTrack?.sourceLang
      )

      // 二次守卫：覆盖 resolveSpokenLanguage (ffprobe) 异步期间的并发切换或窗口销毁
      if (myStartSeq !== this.startSessionSeq) {
        return makeCancelledModeCResponse()
      }
      if (
        this.windowDestroyedSeq !== destroyedSeqBefore &&
        !this.p0Manager.isSubtitleForegroundActive()
      ) {
        shouldReleaseOnExit = true
        return makeCancelledModeCResponse()
      }

      const result = await this.p0Manager.startSession({
        windowId,
        workspaceId: req.workspaceId,
        fileFingerprint: req.fileFingerprint,
        sourceKey,
        filePath: req.filePath,
        srcLang: resolvedSrcLang,
        tgtLang: req.tgtLang,
        durationMs,
        startPositionMs: req.playheadMs ?? 0,
        asrModelId: this.defaultAsrModelId,
        mtModelId: this.defaultMtModelId,
        pipelineVer: existingTrack?.pipelineVer ?? SUBTITLE_PIPELINE_VER,
        bilingualMode: effectiveBilingualMode,
        autoBgExtractEnabled: this.autoBgExtractEnabled
      })

      // 若 p0Manager.startSession 期间又切了新视频，停掉本次刚建的旧会话但不释放槽位
      if (myStartSeq !== this.startSessionSeq) {
        if (result.sessionId) {
          await this.p0Manager.stopSessionById(result.sessionId).catch(() => {})
        }
        return makeCancelledModeCResponse()
      }

      this.sessionWindowMap.set(result.sessionId, windowId)
      if (this.p0Manager.isSubtitleForegroundActive()) {
        if (!this.p0CoexistMode) {
          await this.deps.onForegroundStateChanged?.(true, req.workspaceId)
        }
        if (effectiveBilingualMode && this.managedMtBrokerClient) {
          const prefetchCheck = await (
            this.managedMtBrokerClient.checkDiscreteGpuFullPrefetchEligible?.(
              this.defaultMtModelId
            ) ??
            Promise.resolve({
              eligible: false,
              activeBackend: null,
              freeVramMb: 0,
              minHeadroomMb: 3072
            })
          ).catch(() => ({
            eligible: false,
            activeBackend: null,
            freeVramMb: 0,
            minHeadroomMb: 3072
          }))
          this.p0GpuFullPrefetchEnabled = prefetchCheck.eligible
          if (prefetchCheck.eligible) {
            logger.info(
              LogCategory.MAIN,
              `[SubtitleRuntime] 独显 GPU 模式 (${prefetchCheck.activeBackend}) 且剩余显存 ${prefetchCheck.freeVramMb}MB >= ${prefetchCheck.minHeadroomMb}MB，放开 P0 预取上限直至全片翻译完成`
            )
          }
        } else {
          this.p0GpuFullPrefetchEnabled = false
        }
        if (result.executionMode !== 'MODE_C' && result.sessionId) {
          this.startP0WindowPump(
            result.sessionId,
            result.sessionEpoch,
            req.playheadMs ?? 0,
            durationMs
          )
        }
      } else {
        this.stopP0WindowPump()
        shouldReleaseOnExit = true
      }

      return {
        sessionId: result.sessionId,
        sessionEpoch: result.sessionEpoch,
        sourceKey: result.sourceKey,
        executionMode: result.executionMode,
        modeCReason: result.modeCReason,
        modelReadiness: result.modelReadiness,
        modelDownloadProgress: result.modelDownloadProgress,
        cacheState: result.cacheState,
        cachedCues: result.cachedCues,
        needsUserPromptForQueue: result.needsUserPromptForQueue
      }
    } catch (err) {
      this.stopP0WindowPump()
      shouldReleaseOnExit = true
      throw err
    } finally {
      this.inFlightStartCount = Math.max(0, this.inFlightStartCount - 1)
      if (
        shouldReleaseOnExit &&
        this.inFlightStartCount === 0 &&
        !this.p0Manager.isSubtitleForegroundActive()
      ) {
        await this.releaseP0BrokerSlotIfIdle()
        await this.deps.onForegroundStateChanged?.(false)
      }
    }
  }

  public async stopSession(req: SubtitleStopSessionRequest): Promise<{ success: boolean }> {
    const windowId = this.sessionWindowMap.get(req.sessionId)
    this.sessionWindowMap.delete(req.sessionId)
    if (this.p0FullVideoCompletedSessionId === req.sessionId) {
      this.p0FullVideoCompletedSessionId = null
    }
    if (this.inFlightStartCount === 0) {
      this.stopP0WindowPump()
    }
    await this.p0Manager.stopSessionById(req.sessionId)
    if (this.inFlightStartCount === 0 && !this.p0Manager.isSubtitleForegroundActive()) {
      this.stopP0WindowPump()
      await this.releaseP0BrokerSlotIfIdle()
      await this.deps.onForegroundStateChanged?.(false)
    }
    void windowId
    return { success: true }
  }

  /** `webContents` 销毁时自动回收对应的 P0 会话与租约 */
  public async handleWindowDestroyed(windowId: number): Promise<void> {
    this.windowDestroyedSeq++
    for (const [sid, wid] of this.sessionWindowMap.entries()) {
      if (wid === windowId) {
        this.sessionWindowMap.delete(sid)
      }
    }
    const activeWindowId = this.p0Manager.getActiveSessionInfo()?.windowId
    if (this.inFlightStartCount === 0 || activeWindowId === windowId) {
      this.stopP0WindowPump()
    }
    await this.p0Manager.stopSessionByWindow(windowId)
    if (this.inFlightStartCount === 0 && !this.p0Manager.isSubtitleForegroundActive()) {
      this.p0FullVideoCompletedSessionId = null
      this.stopP0WindowPump()
      await this.releaseP0BrokerSlotIfIdle()
      await this.deps.onForegroundStateChanged?.(false)
    }
  }

  public seek(req: SubtitleSeekRequest): SubtitleSeekResponse {
    this.stopP0WindowPump()
    const nextEpoch = this.p0Manager.seek(req.sessionId, req.positionMs)
    if (
      nextEpoch !== null &&
      this.p0Manager.isSubtitleForegroundActive() &&
      this.p0FullVideoCompletedSessionId !== req.sessionId
    ) {
      // 超长影片（>60 分钟）回退默认时长时，确保 seek 位置之后至少还有可泵送窗口
      this.p0SessionDurationMs = Math.max(this.p0SessionDurationMs, req.positionMs + 600_000)
      this.startP0WindowPump(req.sessionId, nextEpoch, req.positionMs, this.p0SessionDurationMs)
    }
    return {
      sessionEpoch: nextEpoch ?? this.p0Manager.getCurrentEpoch()
    }
  }

  private async resolveSpokenLanguage(
    filePath: string,
    requestedSrcLang?: string,
    existingTrackLang?: string | null
  ): Promise<string> {
    const explicit = normalizeSpokenLanguageCode(requestedSrcLang)
    if (explicit) return explicit

    const cached = normalizeSpokenLanguageCode(existingTrackLang)
    if (cached) return cached

    // 尝试从容器音频轨 metadata（ffprobe tags.language）解析发音语种（如 fra -> fr）
    if (this.deps.tier0Runner) {
      try {
        const probe = await this.deps.tier0Runner.probe(filePath)
        const audioStreams = probe.streams.filter(s => s.codec_type === 'audio')
        for (const stream of audioStreams) {
          const detected = normalizeSpokenLanguageCode(stream.tags?.language)
          if (detected) return detected
        }
      } catch (err) {
        // 探测失败时记录告警并回退路径特征与 auto
        logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 探测音频轨语种失败，回退路径推断:', err)
      }
    }

    return inferSpokenLanguageFromPath(filePath) ?? 'auto'
  }

  public editCue(req: SubtitleEditCueRequest): SubtitleEditCueResponse {
    return this.dao.editCue(req)
  }

  public async enqueueImmediate(
    req: SubtitleEnqueueImmediateRequest
  ): Promise<
    | { job: VideoSubtitleJobRecord; created: boolean; promoted: boolean }
    | { blockedReason: SubtitleModelReadiness }
  > {
    // 模型未就绪/损坏/缺辅助文件绝不入队（AC-9）
    if (this.mtEngine.checkHealth) {
      const health = await this.mtEngine.checkHealth(this.defaultMtModelId)
      if (health.modelReadiness !== 'ready') {
        return { blockedReason: health.modelReadiness }
      }
    }

    return this.queue.enqueue({
      createdByWorkspaceId: req.workspaceId,
      fileFingerprint: req.fileFingerprint,
      sourceKey: req.sourceKey,
      tgtLang: req.tgtLang,
      priority: 'P1_USER_IMMEDIATE',
      triggerSource: req.triggerSource,
      priorityCursorMs: req.playheadMs ?? null
    })
  }

  public async enqueueBackground(
    req: SubtitleEnqueueBackgroundRequest
  ): Promise<{ jobs: VideoSubtitleJobRecord[]; blockedReason?: SubtitleModelReadiness }> {
    if (this.mtEngine.checkHealth) {
      const health = await this.mtEngine.checkHealth(this.defaultMtModelId)
      if (health.modelReadiness !== 'ready') {
        return { jobs: [], blockedReason: health.modelReadiness }
      }
    }

    const jobs: VideoSubtitleJobRecord[] = []
    for (const fp of req.fileFingerprints) {
      const preservedUserEditedTrack = this.findPreservedUserEditedTrack(fp, undefined, null)
      const sourceKey =
        preservedUserEditedTrack?.sourceKey ??
        computeSourceKey({
          fileFingerprint: fp,
          mediaRevision: 'v1',
          audioOrSubtitleTrack: 'audio:0',
          extractorOrAsrVer: this.defaultAsrModelId,
          pipelineVer: SUBTITLE_PIPELINE_VER
        })
      const res = this.queue.enqueue({
        createdByWorkspaceId: req.workspaceId,
        fileFingerprint: fp,
        sourceKey,
        tgtLang: req.tgtLang,
        priority: 'P2_BACKGROUND',
        triggerSource: req.triggerSource
      })
      jobs.push(res.job)
    }
    return { jobs }
  }

  public listQueue(req: SubtitleListQueueRequest): SubtitleListQueueResponse {
    return this.dao.listJobsByWorkspace(req.workspaceId, {
      statuses: req.statuses,
      limit: req.limit,
      offset: req.offset
    })
  }

  public controlQueue(req: SubtitleControlQueueRequest): SubtitleControlQueueResponse {
    const affectedJobIds: string[] = []
    const removedJobIds: string[] = []

    const targetJobIds: string[] = []
    if (req.applyToAll && req.workspaceId !== undefined) {
      const all = this.dao.listJobsByWorkspace(req.workspaceId, { limit: 500 })
      targetJobIds.push(...all.jobs.map(j => j.jobId))
    } else if (req.jobId) {
      targetJobIds.push(req.jobId)
    }

    for (const jobId of targetJobIds) {
      let ok = false
      switch (req.action) {
        case 'promote':
          ok = this.queue.promoteJob(jobId)
          break
        case 'pause':
          ok = this.queue.pauseJob(jobId)
          break
        case 'resume':
          ok = this.queue.resumeJob(jobId)
          break
        case 'retry':
          ok = this.queue.retryJob(jobId)
          break
        case 'cancel':
          ok = this.queue.cancelJob(jobId, 'cancelled')
          if (ok) removedJobIds.push(jobId)
          break
      }
      if (ok) affectedJobIds.push(jobId)
    }

    return {
      success: affectedJobIds.length > 0,
      affectedJobIds,
      ...(removedJobIds.length > 0 ? { removedJobIds } : {})
    }
  }

  public async getCapability(): Promise<SubtitleCapabilitySummaryResponse> {
    const profile = this.dao.getLatestCapabilityProfile()
    let modelReadiness: SubtitleModelReadiness = 'ready'
    let modelDownloadProgress: number | undefined
    if (this.bilingualSupported && this.mtEngine.checkHealth) {
      const health = await this.mtEngine.checkHealth(this.defaultMtModelId)
      modelReadiness = health.modelReadiness
      modelDownloadProgress = health.downloadProgress
    }
    return {
      profile,
      modelReadiness,
      modelDownloadProgress,
      autoBgExtractEnabled: this.autoBgExtractEnabled,
      onlyWhenIdle: this.onlyWhenIdle,
      onlyOnAcPower: this.onlyOnAcPower,
      defaultTargetLang: this.defaultTargetLang
    }
  }

  public setAutoBgExtract(req: SubtitleSetAutoBgExtractRequest): {
    success: boolean
    autoBgExtractEnabled: boolean
    onlyWhenIdle: boolean
    onlyOnAcPower: boolean
    defaultTargetLang: string
  } {
    this.autoBgExtractEnabled = Boolean(req.enabled)
    if (req.onlyWhenIdle !== undefined) this.onlyWhenIdle = Boolean(req.onlyWhenIdle)
    if (req.onlyOnAcPower !== undefined) this.onlyOnAcPower = Boolean(req.onlyOnAcPower)
    if (req.defaultTargetLang) this.defaultTargetLang = req.defaultTargetLang

    const existing = this.dao.getLatestCapabilityProfile()
    if (existing) {
      this.dao.setAutoBgExtractEnabled(existing.profileKey, this.autoBgExtractEnabled)
    } else {
      const snap = this.calibrator.getSnapshot()
      this.dao.upsertCapabilityProfile({
        profileKey: this.defaultProfileKey,
        mtModelVer: this.defaultMtModelId,
        executionMode: snap.executionMode,
        modeCReason: snap.modeCReason as ModeCReason | null,
        mtAudioSpanRtf: snap.rollingMtRtf,
        hotTtftMs: snap.rollingHotTtftMs,
        mtDecodeTps: 0,
        availRamMb: 0,
        availVramMb: 0,
        autoBgExtractEnabled: this.autoBgExtractEnabled
      })
    }

    return {
      success: true,
      autoBgExtractEnabled: this.autoBgExtractEnabled,
      onlyWhenIdle: this.onlyWhenIdle,
      onlyOnAcPower: this.onlyOnAcPower,
      defaultTargetLang: this.defaultTargetLang
    }
  }

  /** 供高频查询测试/IPC 复用 */
  public getJoinedCues(sourceKey: string, tgtLang: string): BilingualSubtitleCueView[] {
    return this.dao.getJoinedCuesForPlayback(sourceKey, tgtLang)
  }
}

const SPOKEN_LANG_ISO_MAP: Record<string, string> = {
  fra: 'fr',
  fre: 'fr',
  french: 'fr',
  francais: 'fr',
  français: 'fr',
  spa: 'es',
  spanish: 'es',
  espanol: 'es',
  español: 'es',
  deu: 'de',
  ger: 'de',
  german: 'de',
  deutsch: 'de',
  zho: 'zh',
  chi: 'zh',
  chinese: 'zh',
  eng: 'en',
  english: 'en',
  jpn: 'ja',
  japanese: 'ja',
  kor: 'ko',
  korean: 'ko',
  rus: 'ru',
  russian: 'ru',
  ita: 'it',
  italian: 'it',
  por: 'pt',
  portuguese: 'pt',
  ara: 'ar',
  arabic: 'ar',
  nld: 'nl',
  dut: 'nl',
  dutch: 'nl',
  pol: 'pl',
  polish: 'pl',
  ukr: 'uk',
  ukrainian: 'uk',
  yue: 'yue',
  cantonese: 'yue'
}

export function normalizeSpokenLanguageCode(raw?: string | null): string | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase().replace(/_/g, '-')
  if (
    !lower ||
    lower === 'auto' ||
    lower === 'und' ||
    lower === 'unknown' ||
    lower === 'mul' ||
    lower === 'zxx'
  ) {
    return null
  }
  if (lower === 'zh-hk' || lower === 'zh-yue' || lower === 'yue' || lower === 'cantonese') {
    return 'yue'
  }
  const primary = lower.split('-')[0] || lower
  return SPOKEN_LANG_ISO_MAP[primary] ?? primary
}

export function inferSpokenLanguageFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  // 仅匹配明确的音轨/配音语种标识，避免把“中英双字”等字幕标记误判为发音语种
  const patterns: Array<[RegExp, string]> = [
    [/(?:^|[\s._\-[(/])(french|fran[cç]ais|法语|法音)(?:$|[\s._\-)\]/])/i, 'fr'],
    [/(?:^|[\s._\-[(/])(spanish|espa[nñ]ol|西班牙语|西语)(?:$|[\s._\-)\]/])/i, 'es'],
    [/(?:^|[\s._\-[(/])(german|deutsch|德语|德音)(?:$|[\s._\-)\]/])/i, 'de'],
    [/(?:^|[\s._\-[(/])(japanese|日本語|日语|日音)(?:$|[\s._\-)\]/])/i, 'ja'],
    [/(?:^|[\s._\-[(/])(korean|한국어|韩语|韩音)(?:$|[\s._\-)\]/])/i, 'ko'],
    [/(?:^|[\s._\-[(/])(russian|русский|俄语|俄音)(?:$|[\s._\-)\]/])/i, 'ru'],
    [/(?:^|[\s._\-[(/])(italian|italiano|意大利语)(?:$|[\s._\-)\]/])/i, 'it'],
    [/(?:^|[\s._\-[(/])(cantonese|粤语|粵語)(?:$|[\s._\-)\]/])/i, 'yue']
  ]
  for (const [re, code] of patterns) {
    if (re.test(normalized)) return code
  }
  return null
}

let singletonSubtitleRuntimeService: SubtitleRuntimeService | null = null

export function initSubtitleRuntimeService(
  deps: SubtitleRuntimeServiceDeps
): SubtitleRuntimeService {
  singletonSubtitleRuntimeService = new SubtitleRuntimeService(deps)
  return singletonSubtitleRuntimeService
}

export function getSubtitleRuntimeService(): SubtitleRuntimeService | null {
  return singletonSubtitleRuntimeService
}
