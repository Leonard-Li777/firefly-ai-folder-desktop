import type {
  AnalysisQueueItem,
  AnalysisQueueSnapshot,
  ILlamaIndexAIService,
  QueueLifecyclePhase,
  WarmupAbortReason,
  WarmupHintCode
} from '@firefly/types'
import {
  DimensionAnalyzer,
  QualityScoringService,
  UnitRecognitionService,
  FileProcessorService
} from '@firefly/core-engine'
import {
  DEFAULT_VIDEO_QUOTA_MAX,
  LogCategory,
  logger,
  resolveWorkspaceAutoIdleBackfillEnabled
} from '@firefly/shared'
import { ConfigOrchestrator } from '@app/electron/config/config-orchestrator'
import { cloudSyncWorker } from '../ai/cloud-sync-worker'
import { ConfigDbManager } from '../config/config-db-manager'
import { controlledCodeHydrationMicrobatch } from '../config/hydration-microbatch'
import { databaseService } from '../database/database-service'
import { getDisplayLocaleEpoch } from '../database/database-service/display-locale-seam'
import { anydocService } from '../system/anydoc-service'
import { omniClient } from '../../services/omni-client'
import { resolveWorkspaceEffectiveConfig } from '../system/workspace-analysis-context'
import { userTierService } from '../user-tier/user-tier-service'
import type { AIServiceManager } from './ai-service-manager'
import {
  AnalysisOrchestratorWorker,
  type AnalysisOrchestratorGpuYieldHooks
} from './analysis-orchestrator-worker'
import type { AnalysisStatsCollector } from './analysis-stats-collector'
import type { BatchPlanSession } from './analysis-warmup-barrier'
import type { AnalysisWriteDispatcher } from './analysis-write-dispatcher'
import {
  canonicalMaintenanceService,
  installCanonicalMaintenanceListener
} from './canonical-maintenance-service'
import { DirectoryProcessor } from './directory-processor'
import { FileProcessor } from './file-processor'
import { resolveWorkspaceVideoDurationLimits } from './file-processor/db-analysis-state'
import { resolveTargetProfileAndDim } from './file-processor/stage-reuse-planner'
import { flushFtsSync, queueFtsSync } from './fts-sync-hooks'
import { OrphanWatchdog } from './orphan-watchdog'
import type { QueueManager } from './queue-manager'
import type { StageNotifier } from './stage-notifier'
import type { EnqueueInput, IErrorRecoveryConfig } from './types'
import {
  VideoSegmentBackfillWorker,
  computeVideoVisualParamsHash
} from './video-segment-backfill-worker'
import {
  AnalysisDbWriterProcess,
  WorkerOrchestratorBridge,
  type WriteSetBatchDispatcher,
  type WorkerWriteSink,
  type WriterTailHookPayload
} from './worker-orchestrator'
import type { WriterProcessStack } from './worker-orchestrator/writer-process-wiring'

/**
 * 队列简要状态返回结构（与 AnalysisQueueService.getQueueStatus 保持 100% 一致）
 */
export interface AnalysisQueueStatusSummary {
  systemIdle: boolean
  queueLength: number
  currentProcessingFile: string | null
  total: number
  pending: number
  processing: number
  completed: number
  failed: number
}

export type EnqueueIntent = 'user' | 'user_new_file' | 'internal'
export type EnqueueOptions = { intent?: EnqueueIntent }
export type StartQueueOptions = { byUser?: boolean; clearGlobalUserPause?: boolean }

/**
 * 队列变更操作窄 Host 接口（单向依赖，严禁反向导入 analysis-queue-service.ts）
 */
export interface AnalysisQueueMutationHost {
  ensureInitialized: () => Promise<void>
  getQueueManager: () => QueueManager
  getCurrent: () => AnalysisQueueItem | undefined
  getWarmingUpWorkspaceId: () => number | null
  hasAbortController: () => boolean
  isRunning: () => boolean
  isProcessingLoopActive: () => boolean
  isInitialized: () => boolean
  getBatchPlanSession: () => BatchPlanSession
  getVideoSegmentBackfillWorker: () => VideoSegmentBackfillWorker
  getWorkerBridge: () => WorkerOrchestratorBridge
  getOrchestratorWorker: () => AnalysisOrchestratorWorker
  getWriteDispatcher: () => AnalysisWriteDispatcher
  triggerAbort: (reason: WarmupAbortReason) => void
  wakeVisualBreakerWaiter: () => void
  start: (workspaceId?: number, options?: StartQueueOptions) => Promise<void>
  /** 运行中收到非当前工作目录的后台入队时，将其放入运行栈底而不抢占当前工作目录 */
  enqueueWorkspaceInBackground: (workspaceId: number) => void
}

/**
 * 队列快照、进度、状态与视觉探针窄 Host 接口（单向依赖，严禁反向导入 analysis-queue-service.ts）
 */
export interface AnalysisQueueSnapshotHost {
  getQueueManager: () => QueueManager | undefined
  getCurrent: () => AnalysisQueueItem | undefined
  isRunning: () => boolean
  isProcessingLoopActive: () => boolean
  getRunningWorkspaceStack: () => number[]
  getLifecyclePhase: () => QueueLifecyclePhase
  getWarmupHintCode: () => WarmupHintCode | undefined
  isAutoYieldedForOrganize?: () => boolean
  getAiService: () => ILlamaIndexAIService | undefined
  getVideoSegmentBackfillWorker: () => VideoSegmentBackfillWorker
  getWriteDispatcher: () => AnalysisWriteDispatcher
  wakeVisualBreakerWaiter: () => void
  start?: (workspaceId?: number) => Promise<void>
  getSnapshot: (workspaceId?: number) => AnalysisQueueSnapshot
  getQueueStatus: (workspaceId?: number) => AnalysisQueueStatusSummary
}

/**
 * 构造 Stage2 S-B utilityProcess 独立写进程宿主
 */
export function createAnalysisDbWriterProcess(deps: {
  getWorkerBridge: () => WorkerOrchestratorBridge
  getWriterProcessStack: () => WriterProcessStack
}): AnalysisDbWriterProcess {
  return new AnalysisDbWriterProcess({
    getDbPath: () => databaseService.getDbPath(),
    getDisplayLocale: () =>
      ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN',
    getDisplayLocaleEpoch: () => getDisplayLocaleEpoch(),
    onWriteAck: ack => deps.getWorkerBridge().sendWriteAck(ack),
    onTailHook: (payload: WriterTailHookPayload) => {
      if (payload.canonicalWakeups.length > 0) {
        void canonicalMaintenanceService.runMaintenance('stage2_write_set')
      }
      if (payload.workspaceDeletes.length > 0) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 写进程回传 ${payload.workspaceDeletes.length} 条失效工作区文件删除记录（由 canonical 维护周期兜底收敛）`
        )
      }
      if (payload.controlledCodesToHydrate && payload.controlledCodesToHydrate.length > 0) {
        controlledCodeHydrationMicrobatch.enqueue(payload.controlledCodesToHydrate)
      }
      if (payload.cloudSyncDelayMs !== undefined) {
        cloudSyncWorker.triggerSync(payload.cloudSyncDelayMs)
      }
    },
    onWriterRestarted: () => {
      // 时机 ②：常驻写进程任意重启重新 READY 后触发活跃受控码全量差集补译（四源 UNION）
      void ConfigDbManager.getInstance().requestActiveControlledCodesHydration()
    },
    onDegradedToLocal: (reason, entries) => {
      logger.error(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 写进程不可用 (reason=${reason})，${entries.length} 个写集显式降级至主进程本地执行器`
      )
      deps.getWriterProcessStack().handleDegraded(reason, entries)
    }
  })
}

/**
 * 构造独立单切片长视频后台回填器
 */
export function createVideoSegmentBackfillWorker(deps: {
  isMainQueueActive: () => boolean
  isUserPaused?: () => boolean
  isSystemQuotaPaused?: () => boolean
  onDrained?: (workspaceId: number | null, info: { workDone: boolean }) => void
  emitSnapshotUpdate: () => void
  onHibernationChange: (active: boolean) => void
  wakeVisualBreakerWaiter: () => void
  getSelf: () => VideoSegmentBackfillWorker
}): VideoSegmentBackfillWorker {
  return new VideoSegmentBackfillWorker({
    isMainQueueActive: deps.isMainQueueActive,
    isUserPaused: deps.isUserPaused,
    isSystemQuotaPaused: deps.isSystemQuotaPaused,
    onDrained: deps.onDrained,
    emitSnapshotUpdate: deps.emitSnapshotUpdate,
    onHibernationChange: deps.onHibernationChange,
    resolveWorkspaceContext: async workspaceId => {
      const effectiveConfig = await resolveWorkspaceEffectiveConfig(workspaceId)
      const cachedTierData = userTierService.getCachedData?.()
      const { isFreeTier, configuredLimitSec, effectiveLimitSec } =
        resolveWorkspaceVideoDurationLimits(effectiveConfig, cachedTierData?.computed_limits)
      const videoFrameQuotaMax =
        effectiveConfig.effectiveParams.videoFrameQuotaMax ?? DEFAULT_VIDEO_QUOTA_MAX
      const videoSoftTokenBudget = effectiveConfig.effectiveParams.videoSoftTokenBudget ?? 140
      const videoCutSensitivity =
        (effectiveConfig.effectiveParams.videoCutSensitivity as any) || 'medium'
      const paramsHash = computeVideoVisualParamsHash(
        videoFrameQuotaMax,
        videoSoftTokenBudget,
        videoCutSensitivity
      )
      const allWs = (await databaseService.getAllWorkspaceDirectories?.()) ?? []
      const ws = allWs.find((w: any) => Number(w.id) === Number(workspaceId))
      const wsConfig =
        typeof databaseService.getWorkspaceConfig === 'function'
          ? await databaseService.getWorkspaceConfig(workspaceId)
          : undefined
      return {
        isFreeTier,
        effectiveLimitSec,
        configuredLimitSec,
        videoVisualAnalysisEnabled: effectiveConfig.capabilities.videoVisualAnalysisEnabled,
        autoIdleBackfillEnabled: resolveWorkspaceAutoIdleBackfillEnabled(wsConfig),
        workspaceName: ws?.name,
        paramsHash,
        perceptionParams: {
          language:
            ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN',
          enableImageOcr: effectiveConfig.effectiveParams.enableImageOcr,
          ocrModelSize: effectiveConfig.effectiveParams.ocrModelSize,
          maxDocumentOcrItems: effectiveConfig.effectiveParams.maxDocumentOcrItems,
          extractPages: effectiveConfig.effectiveParams.extractPages,
          maxContentSizeKb: effectiveConfig.effectiveParams.maxContentSizeKb,
          enableOfficeCover: effectiveConfig.effectiveParams.enableOfficeCover,
          enableVideoVisualAnalysis: effectiveConfig.capabilities.videoVisualAnalysisEnabled,
          enableNsfwPerception: effectiveConfig.capabilities.nsfwEffectivelyEnabled,
          enableFacePerception: effectiveConfig.capabilities.faceEffectivelyEnabled,
          videoFrameQuotaMax,
          videoCutSensitivity,
          videoSoftTokenBudget
        }
      }
    },
    getWorkspaceIdsWithPendingVideoSegments: () =>
      databaseService.getWorkspaceIdsWithPendingVideoSegments(),
    getPendingVideoSegmentsForWorkspace: (wsId, maxStartPtsSec) =>
      databaseService.getPendingVideoSegmentsForWorkspace(wsId, maxStartPtsSec),
    getWorkspacePendingBackfillVideos: (wsId, effectiveLimitSec) =>
      databaseService.getWorkspacePendingBackfillVideos(wsId, effectiveLimitSec),
    resetFailedVideoSegmentsForWorkspace: (wsId, effectiveLimitSec) =>
      databaseService.resetFailedVideoSegmentsForWorkspace(wsId, effectiveLimitSec),
    clearVideoBackfillClearedMeta: (wsId, fileFingerprint) =>
      databaseService.clearVideoBackfillClearedMeta(wsId, fileFingerprint),
    resetUpgradedVideoSegmentsForWorkspace: (wsId, effectiveLimitSec, expectedHash, isReusableFn) =>
      databaseService.resetUpgradedVideoSegmentsForWorkspace(
        wsId,
        effectiveLimitSec,
        expectedHash,
        isReusableFn
      ),
    getVideoSegments: fileId => databaseService.getVideoSegments(fileId),
    executorDeps: {
      get db() {
        return databaseService.db
      },
      get databaseService() {
        return databaseService
      },
      get anydocService() {
        return anydocService
      },
      get omniClient() {
        return omniClient
      },
      queueFtsSync,
      get language() {
        return ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      },
      resolveActiveEncoderId: (hint?: number) => {
        try {
          const { resolveActiveVisualEncoderAndResource } = require('./visual-tagger-coordinator')
          const cfg = ConfigOrchestrator.getInstance()
          const { profile } = resolveTargetProfileAndDim()
          return resolveActiveVisualEncoderAndResource({
            embeddingProfile: profile,
            language: cfg.getValue<string>('DEFAULT_LANGUAGE'),
            encoderIdHint: hint
          }).encoderId
        } catch {
          return hint ?? 2
        }
      },
      onReconcile409: async (encoderId: number) => {
        try {
          const {
            visualTaggerCoordinator,
            resolveActiveVisualEncoderAndResource
          } = require('./visual-tagger-coordinator')
          const { modularResourceService } = require('../system/modular-resource-service')
          const { BUILTIN_PLUGIN_CATALOG_META } = require('@firefly/shared')
          const cfg = ConfigOrchestrator.getInstance()
          const { profile } = resolveTargetProfileAndDim()
          const { resourceId } = resolveActiveVisualEncoderAndResource({
            embeddingProfile: profile,
            language: cfg.getValue<string>('DEFAULT_LANGUAGE'),
            encoderIdHint: encoderId
          })
          const catalogMeta = BUILTIN_PLUGIN_CATALOG_META[resourceId]
          const expectedFingerprint =
            catalogMeta?.visualVocabMeta?.matrixSha256 || catalogMeta?.expectedSha256 || resourceId
          const res = await visualTaggerCoordinator.handleEngineNotReady409({
            resourceId,
            expectedFingerprint,
            localVerifyAndHealFn: async () =>
              modularResourceService.reconcileVisualVocabResource(resourceId, {
                skipDownload: true
              }),
            downloadAndReconcileFn: async () =>
              modularResourceService.reconcileVisualVocabResource(resourceId, {
                skipDownload: false,
                forceDownload: true
              })
          })
          if (res.outcome === 'recovered') {
            let appVersion: string | null = null
            try {
              appVersion = require('electron')?.app?.getVersion?.() || null
            } catch {
              appVersion = null
            }
            const obs = databaseService.observeTaggerHealthyOrFingerprintChangedTx(
              encoderId,
              expectedFingerprint,
              appVersion
            )
            visualTaggerCoordinator.resetBreakerForGeneration(obs.currentGeneration)
            visualTaggerCoordinator.notifyRecoveryWake(encoderId, obs.currentGeneration, {
              includeNeedsAppUpdate: Boolean(obs.appVersionChanged || obs.previousGeneration === 0)
            })
            setTimeout(() => {
              deps.getSelf().scheduleStart('visual_409_recovered')
            }, 0)
            return
          }
          if (res.outcome === 'pending_reconcile') {
            const nextAt = visualTaggerCoordinator.getNextVisualReconcileRetryAt()
            const waitMs = Math.max(1000, (nextAt ?? Date.now() + 60_000) - Date.now())
            setTimeout(
              () => {
                deps.wakeVisualBreakerWaiter()
                deps.getSelf().scheduleStart('visual_409_cooldown_elapsed')
              },
              Math.min(waitMs, 30 * 60_000)
            )
            return
          }
          // 终态阻断（如 needs_plugin_update）：使用非阻塞立标暂停以免在 runLoop 内自等待 activeLoopPromise 死锁
          deps.getSelf().requestPauseByVisualBreakerNonBlocking()
        } catch (err) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[视频补全] 409 对账联动异常:', err)
        }
      }
    }
  })
}

/**
 * 构造 Stage 2 独立 worker_threads 托管桥
 */
export function createAnalysisWorkerBridge(deps: {
  writerSink: WorkerWriteSink
  thinWorkerStageNotifier: StageNotifier
  writeDispatcher: AnalysisWriteDispatcher
}): WorkerOrchestratorBridge {
  return new WorkerOrchestratorBridge({
    getDb: () => databaseService.db,
    writeDispatcher: deps.writerSink,
    onWriteAckReceived: ack => {
      if (ack.result === 'ok' && ack.fileFingerprint) {
        deps.thinWorkerStageNotifier.notify(ack.queueId, {
          outcome: 'proceed',
          fingerprint: ack.fileFingerprint,
          cpuSkipped: false
        })
      }
    },
    onProgress: (queueId, stage, pct) => {
      deps.writeDispatcher.updateItemStatus(queueId, 'analyzing', pct, undefined, {
        analysisStage: stage
      })
    },
    onItemFailed: (queueId, errorMessage, retryable) => {
      deps.writeDispatcher.updateItemStatus(
        queueId,
        retryable ? 'pending' : 'failed',
        retryable ? 0 : 100,
        errorMessage
      )
    }
  })
}

/**
 * 构造孤儿任务看门狗
 */
export function createAnalysisOrphanWatchdog(deps: {
  isItemActive: (itemId: number) => boolean
  getQueueManager: () => QueueManager | undefined
  writeDispatcher: AnalysisWriteDispatcher
  useDbWriterProcess: () => boolean
  dbWriterProcess: AnalysisDbWriterProcess
}): OrphanWatchdog {
  return new OrphanWatchdog(
    deps.isItemActive,
    reclaimedIds => {
      // 同步 queueManager 内存态，避免前端快照残留 analyzing 状态
      const idSet = new Set(reclaimedIds)
      const now = Date.now()
      for (const item of deps.getQueueManager()?.getQueue() ?? []) {
        if (idSet.has(item.id) && item.status === 'analyzing') {
          item.status = 'failed'
          item.error = 'orphaned_reclaimed'
          item.updatedAt = now
        }
      }
      deps.writeDispatcher.emitUpdate()
    },
    {
      isWriterActive: () => deps.useDbWriterProcess() && deps.dbWriterProcess.isReady(),
      acquireLease: (leaseId, timeoutMs) =>
        deps.dbWriterProcess.sendYieldAndWaitAck(leaseId, timeoutMs),
      releaseLease: leaseId => deps.dbWriterProcess.resumeFromUi(leaseId)
    }
  )
}

/**
 * 构造目录处理器、文件处理器与编排工作器三件套
 */
export function createAnalysisProcessorsBundle(deps: {
  getDirectoryProcessorDeps: ConstructorParameters<typeof DirectoryProcessor>[0]
  getFileProcessorDeps: ConstructorParameters<typeof FileProcessor>[0]
  getQueueManager: () => QueueManager
  aiServiceManager: AIServiceManager
  statsCollector: AnalysisStatsCollector
  writeDispatcher: AnalysisWriteDispatcher
  pause: (options?: { byUser?: boolean; byQuota?: boolean }) => Promise<void>
  addItems: (inputs: EnqueueInput[], forceReanalyze?: boolean) => Promise<void>
  reinitFromAdapters: (adapters: any) => void
  gpuYieldHooks?: AnalysisOrchestratorGpuYieldHooks
}): {
  directoryProcessor: DirectoryProcessor
  fileProcessor: FileProcessor
  orchestratorWorker: AnalysisOrchestratorWorker
} {
  const directoryProcessor = new DirectoryProcessor(
    deps.getDirectoryProcessorDeps,
    (itemId, status, progress, error) =>
      deps.writeDispatcher.updateItemStatus(itemId, status, progress, error),
    deps.pause,
    deps.addItems,
    deps.reinitFromAdapters,
    dirPath => deps.getQueueManager()?.markDirectoryCompleted(dirPath)
  )

  const fileProcessor = new FileProcessor(
    deps.getFileProcessorDeps,
    (itemId, status, progress, error, extra) =>
      deps.writeDispatcher.updateItemStatus(itemId, status, progress, error, extra),
    deps.pause,
    timer => deps.statsCollector.collectAnalysisStats(timer),
    (modelId, mode) => deps.statsCollector.getModelName(modelId, mode),
    (directoryPath, force?, cacheOnly?) =>
      directoryProcessor.analyzeDirectoryContext(directoryPath, force, cacheOnly)
  )

  const orchestratorWorker = new AnalysisOrchestratorWorker(
    deps.getQueueManager,
    deps.aiServiceManager,
    directoryProcessor,
    fileProcessor,
    (itemId, status, progress, error, extra) =>
      deps.writeDispatcher.updateItemStatus(itemId, status, progress, error, extra),
    deps.gpuYieldHooks
  )

  return { directoryProcessor, fileProcessor, orchestratorWorker }
}

/**
 * 从适配器束重建核心引擎服务实例
 */
export function createCoreEngineServicesFromAdapters(
  adapters: any,
  errorRecoveryConfig: IErrorRecoveryConfig
): {
  qualityScoringService: QualityScoringService
  dimensionAnalyzer: DimensionAnalyzer
  unitRecognitionService: UnitRecognitionService
  fileProcessorService: FileProcessorService
} {
  const qualityScoringService = new QualityScoringService(
    adapters.logger,
    adapters.llamaRuntime,
    adapters.database,
    adapters.config,
    {
      getQualityScorePrompt: () =>
        ConfigOrchestrator.getInstance().getValue<string>('QUALITY_SCORE_PROMPT'),
      defaultScore: 3,
      defaultConfidence: 0.6
    },
    adapters.modelCapability,
    adapters.aiHelper
  )
  const dimensionAnalyzer = new DimensionAnalyzer(
    adapters.logger,
    adapters.llamaRuntime,
    adapters.database,
    adapters.config,
    adapters.modelCapability,
    adapters.aiHelper
  )
  const unitRecognitionService = new UnitRecognitionService(adapters.fileSystem, adapters.logger)
  const fileProcessorService = new FileProcessorService(
    adapters.logger,
    adapters.config,
    adapters.fileSystem,
    qualityScoringService,
    errorRecoveryConfig
  )
  return {
    qualityScoringService,
    dimensionAnalyzer,
    unitRecognitionService,
    fileProcessorService
  }
}

/**
 * 工单 06：注册档位/维度变更监听，并启动一次「启动后有界回填」。
 */
export function installAnalysisCanonicalMaintenance(options?: {
  onStartupBackfillSettled?: () => void
}): (() => void) | undefined {
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = installCanonicalMaintenanceListener(canonicalMaintenanceService)
  } catch (err: any) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[CanonicalMaintenance] 监听注册失败（不影响分析队列）: ${err?.message ?? err}`
    )
  }
  // 启动后回填：先对存量 .lnk/.url 执行版本化幂等轻量修复（清理幻觉描述并回填 provenance），
  // 再探空 ready 行（向量被删除但 state 未失效的场景），最后有界回填
  void (async () => {
    try {
      await canonicalMaintenanceService.runShortcutRepairIfNeeded()
      await canonicalMaintenanceService.probeReadyRowsForMissingVectors()
      const solidified = await canonicalMaintenanceService.runBackfill()
      if (solidified > 0) {
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          `[CanonicalMaintenance] 启动后有界回填完成：固化 ${solidified} 个 canonical 向量`
        )
      }
    } catch (err: any) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[CanonicalMaintenance] 启动后回填异常（不影响分析队列）: ${err?.message ?? err}`
      )
    } finally {
      try {
        options?.onStartupBackfillSettled?.()
      } catch (cbErr: any) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[CanonicalMaintenance] 启动后空闲回调异常: ${cbErr?.message ?? cbErr}`
        )
      }
    }
  })()
  return unsubscribe
}

/**
 * 优雅销毁分析队列底层资源（应用退出前由 AnalysisQueueService.dispose 调用）
 */
export async function disposeAnalysisQueueResources(deps: {
  orphanWatchdog: OrphanWatchdog
  videoSegmentBackfillWorker: VideoSegmentBackfillWorker
  workerBridge: WorkerOrchestratorBridge
  dbWriterProcess: AnalysisDbWriterProcess
  writeSetBatchDispatcher: WriteSetBatchDispatcher
  writeDispatcher: AnalysisWriteDispatcher
  aiServiceManager: AIServiceManager
  canonicalMaintenanceUnsubscribe?: () => void
}): Promise<void> {
  deps.orphanWatchdog.stop()
  try {
    await deps.videoSegmentBackfillWorker.abortAndWaitCurrent()
  } catch (err) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 退出中止视频后台回填器失败:', err)
  }
  try {
    await deps.workerBridge.dispose()
  } catch (err) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 退出销毁 WorkerBridge 失败:', err)
  }
  try {
    // Stage2 S-B：写进程随主服务退出优雅关停（SHUTDOWN → 冲刷在途写集 → 等待退出）
    await deps.dbWriterProcess.dispose()
  } catch (err) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 退出销毁 DbWriterProcess 失败:', err)
  }
  try {
    deps.writeSetBatchDispatcher.resumeFromUi()
    await deps.writeSetBatchDispatcher.flush()
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 退出冲刷 WriteSetBatchDispatcher 失败:',
      err
    )
  } finally {
    deps.writeSetBatchDispatcher.dispose()
  }
  flushFtsSync()
  deps.writeDispatcher.dispose()
  deps.aiServiceManager.dispose()
  if (deps.canonicalMaintenanceUnsubscribe) {
    try {
      deps.canonicalMaintenanceUnsubscribe()
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 取消 canonicalMaintenance 监听失败:', err)
    }
  }
}
