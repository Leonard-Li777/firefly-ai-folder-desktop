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
  VideoSubtitleJobRecord
} from '@firefly/types'
import {
  AiEngineMtBrokerClient,
  OmniAsrHttpClient,
  P0RealtimeSessionManager,
  SubtitleCapabilityCalibrator,
  SubtitleDao,
  SubtitleExtractionQueue,
  computeSourceKey,
  probeTier0Tracks,
  type ISubtitleAsrEngine,
  type ISubtitleMtEngine,
  type IVramArbiterLike,
  type IFfprobeRunner,
  type SubtitleDatabaseLike
} from '@firefly/core-engine'

export interface SubtitlePushBroadcaster {
  sendCuePatch: (windowId: number, event: SubtitleCuePatchEvent) => void
  broadcastJobProgress: (event: SubtitleJobProgressEvent) => void
  broadcastJobRemoved: (event: SubtitleJobRemovedEvent) => void
}

export interface SubtitleRuntimeServiceDeps {
  db: SubtitleDatabaseLike
  asrEngine?: ISubtitleAsrEngine
  mtEngine?: ISubtitleMtEngine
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
  onForegroundStateChanged?: (active: boolean, workspaceId?: number | null) => void
  resolveOmniBaseUrl?: () => string | null | undefined
  resolveEngineBaseUrl?: () => string | null | undefined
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
  private readonly defaultAsrModelId: string
  private readonly defaultMtModelId: string
  private readonly defaultProfileKey: string

  private autoBgExtractEnabled = false
  private onlyWhenIdle = true
  private onlyOnAcPower = false
  private defaultTargetLang = 'zh-CN'

  /** sessionId -> windowId 映射，供 webContents 销毁时精准自动 GC */
  private sessionWindowMap = new Map<string, number>()

  constructor(deps: SubtitleRuntimeServiceDeps) {
    this.deps = deps
    this.dao = new SubtitleDao(deps.db, deps.now)
    this.defaultAsrModelId = deps.defaultAsrModelId ?? 'sensevoice-small'
    this.defaultMtModelId = deps.defaultMtModelId ?? 'hy-mt3-1.8b'
    this.defaultProfileKey = deps.defaultProfileKey ?? 'default_hardware_profile'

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
        fetchImpl: createDynamicOriginFetch(getOmniBaseUrl, globalThis.fetch)
      })
    this.mtEngine =
      deps.mtEngine ??
      new AiEngineMtBrokerClient({
        baseUrl: getEngineBaseUrl(),
        fetchImpl: createDynamicOriginFetch(getEngineBaseUrl, globalThis.fetch)
      })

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

    const existingTracks = this.dao.listTracksByFingerprint(req.fileFingerprint)
    const primaryTrack = existingTracks[0] ?? null
    const sourceKey =
      primaryTrack?.sourceKey ??
      computeSourceKey({
        fileFingerprint: req.fileFingerprint,
        mediaRevision: 'v1',
        audioOrSubtitleTrack: 'audio:0',
        extractorOrAsrVer: this.defaultAsrModelId,
        pipelineVer: 'v1'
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
    if (this.mtEngine.checkHealth) {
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

  public async startSession(
    windowId: number,
    req: SubtitleStartSessionRequest
  ): Promise<SubtitleStartSessionResponse> {
    const sourceKey = computeSourceKey({
      fileFingerprint: req.fileFingerprint,
      mediaRevision: 'v1',
      audioOrSubtitleTrack: req.selectedTrack ?? 'audio:0',
      extractorOrAsrVer: this.defaultAsrModelId,
      pipelineVer: 'v1'
    })

    const existingTrack = this.dao.getTrack(sourceKey)
    const durationMs = this.deps.resolveVideoDurationMs
      ? await this.deps.resolveVideoDurationMs(req.filePath)
      : 120_000

    const result = await this.p0Manager.startSession({
      windowId,
      workspaceId: req.workspaceId,
      fileFingerprint: req.fileFingerprint,
      sourceKey,
      filePath: req.filePath,
      srcLang: existingTrack?.sourceLang ?? 'auto',
      tgtLang: req.tgtLang,
      durationMs,
      startPositionMs: req.playheadMs ?? 0,
      asrModelId: this.defaultAsrModelId,
      mtModelId: this.defaultMtModelId,
      autoBgExtractEnabled: this.autoBgExtractEnabled
    })

    this.sessionWindowMap.set(result.sessionId, windowId)
    if (this.p0Manager.isSubtitleForegroundActive()) {
      this.deps.onForegroundStateChanged?.(true, req.workspaceId)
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
  }

  public async stopSession(req: SubtitleStopSessionRequest): Promise<{ success: boolean }> {
    const windowId = this.sessionWindowMap.get(req.sessionId)
    this.sessionWindowMap.delete(req.sessionId)
    await this.p0Manager.stopSessionById(req.sessionId)
    if (!this.p0Manager.isSubtitleForegroundActive()) {
      this.deps.onForegroundStateChanged?.(false)
    }
    void windowId
    return { success: true }
  }

  /** `webContents` 销毁时自动回收对应的 P0 会话与租约 */
  public async handleWindowDestroyed(windowId: number): Promise<void> {
    for (const [sid, wid] of this.sessionWindowMap.entries()) {
      if (wid === windowId) {
        this.sessionWindowMap.delete(sid)
      }
    }
    await this.p0Manager.stopSessionByWindow(windowId)
    if (!this.p0Manager.isSubtitleForegroundActive()) {
      this.deps.onForegroundStateChanged?.(false)
    }
  }

  public seek(req: SubtitleSeekRequest): SubtitleSeekResponse {
    const nextEpoch = this.p0Manager.seek(req.sessionId, req.positionMs)
    return {
      sessionEpoch: nextEpoch ?? this.p0Manager.getCurrentEpoch()
    }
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
      const sourceKey = computeSourceKey({
        fileFingerprint: fp,
        mediaRevision: 'v1',
        audioOrSubtitleTrack: 'audio:0',
        extractorOrAsrVer: this.defaultAsrModelId,
        pipelineVer: 'v1'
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
    if (this.mtEngine.checkHealth) {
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
