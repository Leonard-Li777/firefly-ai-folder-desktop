import type {
  AnalysisQueueItem,
  AnalysisQueueSnapshot,
  IIgnoreRule,
  ILlamaIndexAIService,
  QueueLifecyclePhase,
  WarmupAbortReason,
  WarmupHintCode
} from '@firefly/types'
import { t } from '@app/languages'
import type {
  DimensionAnalyzer,
  QualityScoringService,
  UnitRecognitionService,
  FileProcessorService
} from '@firefly/core-engine'
import type { EnqueueInput, IErrorRecoveryConfig } from './types'
import { LogCategory, logger, isCpuBackend } from '@firefly/shared'
import { loggingService } from '../system/logging-service'
import { systemHealthService } from '../system'
import { loadIgnoreRules } from '../analysis/analysis-ignore-service'
import { globalLlamaIndexService } from '../../main/state'
import { ConfigOrchestrator } from '@app/electron/config/config-orchestrator'
import { isAiStageEnabled } from '@app/electron/config/analysis-mode'
import { getEditionPolicy } from '../../../shared/edition'
import { DirectoryContextService } from '../filesystem/directory-context-service'
import { QueueManager, pickNextPending, type EnqueueResult } from './queue-manager'
export type { EnqueueResult }
import { cloudSyncWorker } from '../ai/cloud-sync-worker'
import { controlledCodeHydrationMicrobatch } from '../config/hydration-microbatch'
import { createCoreEngineAdapters } from '../../adapters'
import { databaseService } from '../database/database-service'
import { setWriterLeaseHandshake } from '../database/database-service/writer-lease-seam'
import { moduleHibernationCoordinator } from '../hibernation/module-hibernation-coordinator'
import { engineBridgeService, type EngineBridgeSnapshot } from '../engine-bridge'
import { AIServiceManager } from './ai-service-manager'
import { AnalysisStatsCollector } from './analysis-stats-collector'
import type { DirectoryProcessor } from './directory-processor'
import type { FileProcessor } from './file-processor'
import { resolveTargetProfileAndDim } from './file-processor/stage-reuse-planner'
import * as os from 'node:os'
import {
  AnalysisWarmupBarrier,
  BatchPlanSession,
  ConsumerSideWaveEvictor,
  deriveWindowWarmupPlan,
  isWarmupAbortError
} from './analysis-warmup-barrier'
import { liveOmniVaultAdapter } from '../resource-arbiter'
import { canonicalMaintenanceService } from './canonical-maintenance-service'
import type { VideoSegmentBackfillWorker } from './video-segment-backfill-worker'
import { visualTaggerCoordinator, isVisualMediaExtensionOrPath } from './visual-tagger-coordinator'
import { omniClient } from '../../services/omni-client'
import { ProbeBridgeService } from '../e2e/probe-bridge'
import { getE2EConfig } from '../e2e/e2e-gate'
import { resolveWorkspaceEffectiveConfig } from '../system/workspace-analysis-context'

import { StageNotifier, Stage2TimeoutError, STAGE2_WAIT_TIMEOUT_MS } from './stage-notifier'
export { StageNotifier, Stage2TimeoutError }
import { AnalysisWriteDispatcher } from './analysis-write-dispatcher'
import type { AnalysisOrchestratorWorker } from './analysis-orchestrator-worker'
import { OmniHttpAdapter } from './omni-http-adapter'
import type { OrphanWatchdog } from './orphan-watchdog'
import {
  cancelScheduledBodyFtsReconcile,
  flushFtsSync,
  queueBodyFtsSync,
  resetBodyFtsState,
  scheduleBodyFtsReconcile
} from './fts-sync-hooks'
import {
  WriteSetBatchDispatcher,
  type AnalysisDbWriterProcess,
  type WorkerOrchestratorBridge,
  type WorkerQueueItem,
  type WorkerWriteSink
} from './worker-orchestrator'
import {
  createWriterProcessStack,
  type WriterProcessStack
} from './worker-orchestrator/writer-process-wiring'
import {
  updateVirtualDirectoriesAfterQueueCompletion,
  type ExtensionMismatchItem
} from './extension-and-precheck-helpers'
import { panClusterPrecomputeScheduler } from '../filesystem/virtual-directory-service/pan-cluster-precompute-scheduler'
import {
  idleBackfillCoordinator,
  type MainQueueResumeResult
} from '../system/idle-backfill-coordinator'
import { rendererThumbnailBackfillService } from '../filesystem/renderer-thumbnail-backfill-service'
import {
  createAnalysisDbWriterProcess,
  createAnalysisOrphanWatchdog,
  createAnalysisProcessorsBundle,
  createAnalysisWorkerBridge,
  createCoreEngineServicesFromAdapters,
  createVideoSegmentBackfillWorker,
  disposeAnalysisQueueResources,
  installAnalysisCanonicalMaintenance,
  type AnalysisQueueMutationHost,
  type AnalysisQueueSnapshotHost,
  type AnalysisQueueStatusSummary,
  type EnqueueOptions,
  type StartQueueOptions
} from './analysis-queue-host'
import * as queueMutations from './analysis-queue-mutations'
import * as queueSnapshots from './analysis-queue-snapshots'

/**
 * 分析队列服务类
 * 整合所有模块,实现完整的文件分析队列处理
 */
export type ComputeYieldScope = 'all' | 'gpu-only' | 'auto-by-gpu'

export interface ComputeYieldLeaseOptions {
  /**
   * 让路范围：
   * - 'all'（默认）：暂停整个后台分析队列（CPU + GPU 均暂停）
   * - 'gpu-only'：仅暂停后台分析队列 GPU/AI 阶段（Stage 3~4），CPU 阶段（Stage 2）继续运行
   * - 'auto-by-gpu'：检测到独立显卡时采用 'gpu-only'（CPU 继续、GPU 暂停），无独立显卡（核显/纯 CPU）时采用 'all' 以让出 CPU
   */
  scope?: ComputeYieldScope
  /** 'gpu-only' 模式下等待当前在途 GPU 推理排空的超时毫秒数（默认 15000ms） */
  gpuDrainTimeoutMs?: number
}

/**
 * 基于引擎硬件快照判定当前宿主是否拥有独立显卡（非核显/非共享显存/非纯 CPU）。
 * 无法判定时保守返回 false（按无独显处理，暂停 CPU+GPU 防止争抢 CPU）。
 */
export function hasDiscreteGpuFromEngineSnapshot(
  snap: EngineBridgeSnapshot | null | undefined
): boolean {
  if (!snap) return false
  const raw = snap.raw as Record<string, any> | null | undefined
  const hw = raw?.hardware && typeof raw.hardware === 'object' ? raw.hardware : null

  if (hw) {
    if (hw.is_integrated === true) return false
    if (hw.is_integrated === false) {
      const totalVramGb = typeof hw.total_vram_gb === 'number' ? hw.total_vram_gb : null
      if (totalVramGb !== null) return totalVramGb > 0.5
      const bestTier = typeof hw.best_tier === 'string' ? hw.best_tier.toLowerCase() : ''
      return bestTier.length > 0 && bestTier !== 'cpu'
    }
  }

  if (snap.metrics) {
    if (snap.metrics.isSharedMemory) return false
    return snap.metrics.totalVramBytes > 0.5 * 1024 ** 3
  }

  const backend = typeof snap.backend === 'string' ? snap.backend.toLowerCase() : ''
  if (!backend || backend === 'cpu') return false
  return backend.startsWith('cuda') || backend.startsWith('rocm')
}

export class AnalysisQueueService {
  private queueManager!: QueueManager
  private fileProcessorService!: FileProcessorService

  private dimensionAnalyzer!: DimensionAnalyzer
  private qualityScoringService!: QualityScoringService
  private unitRecognitionService!: UnitRecognitionService
  private directoryContextService?: DirectoryContextService
  private aiService?: ILlamaIndexAIService

  private running = false
  private runningWorkspaceStack: number[] = []
  private isProcessingLoopActive = false
  private current?: AnalysisQueueItem
  private isInitialized = false
  private initializePromise?: Promise<void>
  /**
   * GPU 通道等待 CPU 提取的就绪超时。默认 30 分钟，单测会把它改小以覆盖超时分支。
   */
  private stage2WaitTimeoutMs: number = STAGE2_WAIT_TIMEOUT_MS

  private ignoreRules: IIgnoreRule[] = []
  private errorRecoveryConfig: IErrorRecoveryConfig = {
    maxRetries: 0,
    retryDelay: 0,
    fileProcessingTimeout: 0,
    aiRequestTimeout: 0,
    unitRecognitionTimeout: 0
  }

  // 委托组件
  private aiServiceManager: AIServiceManager
  private statsCollector: AnalysisStatsCollector
  private directoryProcessor: DirectoryProcessor
  private fileProcessor: FileProcessor
  private writeDispatcher: AnalysisWriteDispatcher
  private orchestratorWorker: AnalysisOrchestratorWorker
  private omniAdapter: OmniHttpAdapter
  private orphanWatchdog: OrphanWatchdog
  private writeSetBatchDispatcher: WriteSetBatchDispatcher
  private dbWriterProcess: AnalysisDbWriterProcess
  /** Stage2 S-B 数据面装配（宿主/本地执行器路由，见 writer-process-wiring.ts） */
  private writerProcessStack: WriterProcessStack
  /** Stage2 S-B 数据面路由：按 ANALYSIS_USE_DB_WRITER_PROCESS 特性开关在写进程与本地执行器间分派 */
  private writerSink: WorkerWriteSink
  private workerBridge: WorkerOrchestratorBridge
  /** Wave 3b：薄 Worker + 独立写进程 WRITE_ACK(fileFingerprint) 触发的 Stage 2→3 交接通知器 */
  private thinWorkerStageNotifier = new StageNotifier()
  private videoSegmentBackfillWorker: VideoSegmentBackfillWorker
  private currentAbortController: AbortController | null = null
  private abortGeneration = 0
  private currentAbortReason: WarmupAbortReason | null = null
  private warmingUpWorkspaceId: number | null = null
  /** 当前主循环迭代正在执行的工作区 ID（用于跨工作区实时抢占，不仅限于预热阶段） */
  private activeCycleWorkspaceId: number | null = null
  /** 最近一次主循环执行过的工作区 ID（用于 main_queue_idle 时传递目标工作区） */
  private lastActiveWorkspaceId: number | null = null
  /** DEC-9: 用户主动暂停主分析队列标记（与程序性 pause、系统配额硬停正交） */
  private userPaused = false
  /** 硬账单/配额门禁：私有目录配额用尽触发，与 userPaused 正交，防止后台补全绕过硬配额 */
  private systemQuotaPaused = false
  /** 高优归类/聚类算力让路租约表（leaseId -> reason），支持并发/嵌套引用计数 */
  private computeYieldLeases = new Map<string, string>()
  /** 首个让路租约暂停运行中队列时保存的工作区运行栈快照；null 表示让路前未在运行或已被用户显式接管 */
  private computeYieldSavedStack: number[] | null = null
  /** 让路期间是否收到过非用户发起的全量 start(undefined) 请求 */
  private computeYieldDeferredStartAll = false
  /** 正在执行的系统让路暂停 Promise，用于串行化并发租约申请，避免 TOCTOU */
  private computeYieldPausePromise: Promise<void> | null = null
  private computeYieldLeaseSeq = 0
  /** 仅暂停 GPU/AI 阶段的算力让路租约表（CPU 阶段可继续运行） */
  private gpuYieldLeases = new Map<string, string>()
  /** 挂起等待 GPU 让路释放的唤醒回调集合 */
  private gpuYieldReleaseWaiters = new Set<() => void>()
  /** 当前在途 GPU 推理执行计数（用于 gpu-only 租约申请时排空当前文件推理） */
  private activeGpuExecutionCount = 0
  /** 等待在途 GPU 推理排空的唤醒回调集合 */
  private gpuDrainWaiters = new Set<() => void>()
  private lifecyclePhase: QueueLifecyclePhase = 'idle'
  private warmupHintCode: WarmupHintCode | undefined = undefined
  private backoffMs = 50
  private readonly batchPlanSession = new BatchPlanSession()
  private readonly warmupBarrier = new AnalysisWarmupBarrier()

  /** 工单 06：canonical 档位切换维护监听的取消订阅句柄 */
  private canonicalMaintenanceUnsubscribe?: () => void

  private triggerAbort(reason: WarmupAbortReason): void {
    this.currentAbortReason = reason
    this.abortGeneration += 1
    if (this.currentAbortController) {
      this.currentAbortController.abort(reason)
      this.currentAbortController = null
    }
  }

  constructor() {
    // 延迟到微任务安装 FTS 钩子，避免打包后循环依赖模块求值顺序触发 databaseService TDZ
    queueMicrotask(() => {
      try {
        this.installBodyFtsHooks()
      } catch (err) {
        logger.error(
          LogCategory.ANALYSIS_QUEUE,
          '[AnalysisQueueService] 延迟安装 FTS 钩子失败:',
          err
        )
        throw err
      }
    })
    // 初始化委托组件
    this.writeDispatcher = new AnalysisWriteDispatcher(
      () => this.queueManager,
      () => this.getSnapshot(),
      undefined,
      undefined,
      workspaceId =>
        this.running &&
        (this.runningWorkspaceStack.length === 0 ||
          (workspaceId !== undefined && this.runningWorkspaceStack.includes(workspaceId))),
      () => this.getMetaSnapshot()
    )

    // Stage 2 Worker 写微事务执行器 + 独立 worker_threads 托管桥（B1~B7 全链路接线）
    this.writeSetBatchDispatcher = new WriteSetBatchDispatcher({
      getDb: () => databaseService.db,
      // ADR-0092 / OBS-4 Phase 1：主进程本地执行器收紧单批上限为 4，压降事件循环峰值阻塞
      maxBatchSize: 4,
      onWriteAck: ack => this.workerBridge.sendWriteAck(ack),
      onWakeCanonicalMaintenance: () => {
        void canonicalMaintenanceService.runMaintenance('stage2_write_set')
      },
      onTriggerCloudSync: delayMs => {
        cloudSyncWorker.triggerSync(delayMs)
      },
      onControlledCodesPersisted: codes => {
        if (codes.length > 0) {
          controlledCodeHydrationMicrobatch.enqueue(codes)
        }
      }
    })

    // Stage2 S-B（工单 05）：utilityProcess 独立写进程宿主（装配细节见 analysis-queue-host.ts）
    this.dbWriterProcess = createAnalysisDbWriterProcess({
      getWorkerBridge: () => this.workerBridge,
      getWriterProcessStack: () => this.writerProcessStack
    })

    // 特性开关热切换：true=写进程（Spec Phase B 绞杀者目标态）；false=主进程本地执行器。
    const useDbWriterProcess = (): boolean =>
      ConfigOrchestrator.getInstance().getValue<boolean>('ANALYSIS_USE_DB_WRITER_PROCESS') === true
    this.writerProcessStack = createWriterProcessStack({
      dbWriterProcess: this.dbWriterProcess,
      localDispatcher: this.writeSetBatchDispatcher,
      useDbWriterProcess,
      onDegradedAck: ack => this.workerBridge.sendWriteAck(ack)
    })
    this.writerSink = this.writerProcessStack.sink

    this.workerBridge = createAnalysisWorkerBridge({
      writerSink: this.writerSink,
      thinWorkerStageNotifier: this.thinWorkerStageNotifier,
      writeDispatcher: this.writeDispatcher
    })

    // W4/J-13：向 database-service 层注册写进程租约握手缝——
    // query-proxy 每批 .immediate() 短事务前经此 await YIELD_ACK，与写进程互斥让锁。
    // 前置守卫：仅特性开关打开且子进程 isReady() 才握手，避免 idle/starting 空塞 outbox。
    setWriterLeaseHandshake({
      isWriterProcessActive: () =>
        this.writerSink !== undefined && useDbWriterProcess() && this.dbWriterProcess.isReady(),
      sendYieldAndWaitAck: (leaseId, timeoutMs) =>
        this.dbWriterProcess.sendYieldAndWaitAck(leaseId, timeoutMs),
      resumeLease: leaseId => this.dbWriterProcess.resumeFromUi(leaseId),
      observeWriteLockWaitMs: ms => this.dbWriterProcess.observeMainLockWaitMs(ms)
    })

    this.aiServiceManager = new AIServiceManager(
      () => this.aiService,
      () => this.running,
      (type, message, sticky, id, autoClose, action) =>
        this.writeDispatcher.notifyFrontend(type, message, sticky, id, autoClose, action)
    )

    this.omniAdapter = new OmniHttpAdapter()

    this.statsCollector = new AnalysisStatsCollector()
    this.videoSegmentBackfillWorker = createVideoSegmentBackfillWorker({
      isMainQueueActive: () => this.isMainQueueActiveForBackground(),
      isUserPaused: () => this.isUserPaused(),
      isSystemQuotaPaused: () => this.systemQuotaPaused,
      onDrained: (wsId, info) => {
        idleBackfillCoordinator.onVideoBackfillDrained(wsId ?? this.lastActiveWorkspaceId, info)
      },
      emitSnapshotUpdate: () => {
        this.writeDispatcher.emitUpdate()
      },
      onHibernationChange: active => {
        this.syncHibernationState(active)
      },
      wakeVisualBreakerWaiter: () => {
        this.wakeVisualBreakerWaiter()
      },
      getSelf: () => this.videoSegmentBackfillWorker
    })
    idleBackfillCoordinator.updateDeps({
      isMainQueueActive: () => this.isMainQueueActiveForBackground(),
      isUserPaused: () => this.userPaused,
      isSystemQuotaPaused: () => this.systemQuotaPaused,
      isVideoBackfillRunning: () => this.videoSegmentBackfillWorker.isRunning(),
      startVideoBackfill: reason => this.startVideoBackfill(reason, { byUser: false }),
      pauseMainQueueActiveLoad: () => this.pause(undefined, { byGlobalPauseHook: true }),
      pauseVideoBackfillActiveLoad: () => this.videoSegmentBackfillWorker.abortAndWaitCurrent(),
      resumeMainQueueIfPending: () => this.resumeMainQueueIfPending(),
      onYieldVideoBackfill: reason => {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[IdleBackfill] ResourceArbiter 触发视频后台补全让路: ${reason}`
        )
        this.videoSegmentBackfillWorker.requestYield()
      },
      onYieldDecisionBackfill: reason => {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[IdleBackfill] ResourceArbiter 触发决策后台补全让路: ${reason}`
        )
        this.videoSegmentBackfillWorker.requestSafeBoundaryYield()
      },
      resumeCanonicalIfPending: (wsId, maxBatch) =>
        canonicalMaintenanceService.resumeCanonicalIfPending(wsId, maxBatch),
      listAllWorkspaceIds: async () => {
        try {
          if (typeof databaseService.getAllWorkspaceDirectories !== 'function') return []
          const dirs = await databaseService.getAllWorkspaceDirectories()
          return dirs
            .map(d => d?.id)
            .filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
        } catch (error) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[IdleBackfill] 查询全量工作区 ID 列表失败:',
            error
          )
          return []
        }
      },
      isWorkspaceAutoIdleEnabled: async (workspaceId: number) => {
        try {
          if (typeof databaseService.getWorkspaceConfig !== 'function') return true
          const wsConfig = await databaseService.getWorkspaceConfig(workspaceId)
          const { resolveWorkspaceAutoIdleBackfillEnabled } = await import('@firefly/shared')
          return resolveWorkspaceAutoIdleBackfillEnabled(wsConfig)
        } catch (error) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[IdleBackfill] 读取工作区 ${workspaceId} 空闲自动补全开关失败，默认允许:`,
            error
          )
          return true
        }
      }
    })
    rendererThumbnailBackfillService.setRuntimeDeps({
      isUserPaused: () => this.isUserPaused(),
      isMainQueueActive: () => this.isMainQueueActiveForBackground(),
      clearRecoveryCooldown: (wsId, ids, options) =>
        idleBackfillCoordinator.clearRecoveryCooldown(wsId, ids, options),
      scheduleOnMainQueueIdle: (wsId, reason) =>
        idleBackfillCoordinator.scheduleOnMainQueueIdle(wsId, reason)
    })
    this.orphanWatchdog = createAnalysisOrphanWatchdog({
      isItemActive: itemId =>
        this.current?.id === itemId ||
        this.orchestratorWorker.isItemActive(itemId) ||
        this.workerBridge.getInflightQueueIds().includes(itemId),
      getQueueManager: () => this.queueManager,
      writeDispatcher: this.writeDispatcher,
      useDbWriterProcess,
      dbWriterProcess: this.dbWriterProcess
    })

    const processors = createAnalysisProcessorsBundle({
      getDirectoryProcessorDeps: () => ({
        unitRecognitionService: this.unitRecognitionService,
        directoryContextService: this.directoryContextService,
        errorRecoveryConfig: this.errorRecoveryConfig,
        ignoreRules: this.ignoreRules
      }),
      getFileProcessorDeps: () => ({
        fileProcessor: this.fileProcessorService,
        dimensionAnalyzer: this.dimensionAnalyzer,
        errorRecoveryConfig: this.errorRecoveryConfig
      }),
      getQueueManager: () => this.queueManager,
      aiServiceManager: this.aiServiceManager,
      statsCollector: this.statsCollector,
      writeDispatcher: this.writeDispatcher,
      pause: options => this.pause(undefined, options),
      addItems: async (inputs, forceReanalyze) => {
        await this.addItems(inputs, forceReanalyze, { intent: 'internal' })
      },
      reinitFromAdapters: adapters => this.reinitFromAdapters(adapters),
      gpuYieldHooks: {
        waitForGpuYieldRelease: signal => this.waitForGpuYieldRelease(signal),
        onGpuExecutionStart: () => this.onGpuExecutionStart(),
        onGpuExecutionEnd: () => this.onGpuExecutionEnd()
      }
    })
    this.directoryProcessor = processors.directoryProcessor
    this.fileProcessor = processors.fileProcessor
    this.orchestratorWorker = processors.orchestratorWorker

    visualTaggerCoordinator.onBreakerTripped(() => {
      void this.videoSegmentBackfillWorker.pauseByVisualBreaker()
      this.writeDispatcher.notifyFrontend(
        'warning',
        t('AI 标签不可用'),
        false,
        'visual-tagger-unavailable',
        6000
      )
      this.writeDispatcher.emitUpdate()
    })

    visualTaggerCoordinator.onRecoveryWake(({ encoderId, generation, includeNeedsAppUpdate }) => {
      this.applyVisualTaggerGenerationRecovery(encoderId, generation, { includeNeedsAppUpdate })
    })

    loggingService.info(LogCategory.ANALYSIS_QUEUE, '[分析队列] 服务实例已创建')
  }

  private visualBreakerWaitResolve: (() => void) | null = null

  public wakeVisualBreakerWaiter(): void {
    if (this.visualBreakerWaitResolve) {
      const resolve = this.visualBreakerWaitResolve
      this.visualBreakerWaitResolve = null
      resolve()
    }
  }

  private readonly mutationHost: AnalysisQueueMutationHost = {
    ensureInitialized: () => this.ensureInitialized(),
    getQueueManager: () => this.queueManager,
    getCurrent: () => this.current,
    getWarmingUpWorkspaceId: () => this.warmingUpWorkspaceId,
    hasAbortController: () => this.currentAbortController !== null,
    isRunning: () => this.running,
    isProcessingLoopActive: () => this.isProcessingLoopActive,
    isInitialized: () => this.isInitialized,
    getBatchPlanSession: () => this.batchPlanSession,
    getVideoSegmentBackfillWorker: () => this.videoSegmentBackfillWorker,
    getWorkerBridge: () => this.workerBridge,
    getOrchestratorWorker: () => this.orchestratorWorker,
    getWriteDispatcher: () => this.writeDispatcher,
    triggerAbort: reason => this.triggerAbort(reason),
    wakeVisualBreakerWaiter: () => this.wakeVisualBreakerWaiter(),
    start: (workspaceId, options) =>
      options ? this.start(workspaceId, options) : this.start(workspaceId),
    enqueueWorkspaceInBackground: workspaceId => this.enqueueWorkspaceInBackground(workspaceId)
  }

  private readonly snapshotHost: AnalysisQueueSnapshotHost = {
    getQueueManager: () => this.queueManager,
    getCurrent: () => this.current,
    isRunning: () => this.running,
    isProcessingLoopActive: () => this.isProcessingLoopActive,
    getRunningWorkspaceStack: () => this.runningWorkspaceStack,
    getLifecyclePhase: () => this.lifecyclePhase,
    getWarmupHintCode: () => this.warmupHintCode,
    isAutoYieldedForOrganize: () => this.isAutoYieldedForOrganize(),
    getAiService: () => this.aiService,
    getVideoSegmentBackfillWorker: () => this.videoSegmentBackfillWorker,
    getWriteDispatcher: () => this.writeDispatcher,
    wakeVisualBreakerWaiter: () => this.wakeVisualBreakerWaiter(),
    start: workspaceId => this.start(workspaceId),
    getSnapshot: workspaceId => this.getSnapshot(workspaceId),
    getQueueStatus: workspaceId => this.getQueueStatus(workspaceId)
  }

  /**
   * 视觉槽恢复（generation 递增）后执行解封、限速重投、恢复视频补全并唤醒挂起主循环
   */
  public applyVisualTaggerGenerationRecovery(
    encoderId: number,
    generation: number,
    opts?: { includeNeedsAppUpdate?: boolean; limit?: number }
  ): { requeuedQueueCount: number; requeuedSegmentCount: number } {
    return queueSnapshots.applyVisualTaggerGenerationRecovery(
      this.snapshotHost,
      encoderId,
      generation,
      opts
    )
  }

  /**
   * 视觉打标可观测状态（只读）：E2E 探针与单测共用同一取值面。
   */
  public getVisualTaggerProbeState(): ReturnType<typeof queueSnapshots.getVisualTaggerProbeState> {
    return queueSnapshots.getVisualTaggerProbeState()
  }

  /**
   * 注册 `visual-tagger` 探针作用域（仅 FF_E2E_MODE=1 生效）。
   * 注册点收敛在服务自身，因为探针字段只由本服务持有；IPC 层仅透传。
   */
  private registerVisualTaggerProbe(): void {
    if (!getE2EConfig().isE2EMode) return
    ProbeBridgeService.registerScopeHandler('visual-tagger', async () =>
      this.getVisualTaggerProbeState()
    )
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return
    // 并发入口共享同一个在途 Promise；失败清理只由发起者负责，避免并发重跑与监听泄漏
    if (this.initializePromise) return this.initializePromise

    const initPromise = (async () => {
      logger.info(LogCategory.ANALYSIS_QUEUE, '[分析队列] 开始初始化服务...')

      this.errorRecoveryConfig.maxRetries =
        ConfigOrchestrator.getInstance().getValue<number>('ERROR_MAX_RETRIES') ?? 0
      this.errorRecoveryConfig.retryDelay =
        ConfigOrchestrator.getInstance().getValue<number>('ERROR_RETRY_DELAY') ?? 1000
      this.errorRecoveryConfig.fileProcessingTimeout =
        ConfigOrchestrator.getInstance().getValue<number>('FILE_ANALYSIS_TOTAL_TIMEOUT') ?? 120000
      this.errorRecoveryConfig.aiRequestTimeout =
        ConfigOrchestrator.getInstance().getValue<number>('AI_REQUEST_TIMEOUT') ?? 60000
      this.errorRecoveryConfig.unitRecognitionTimeout = 10000

      this.errorRecoveryConfig.enableFallbackProcessing = false
      this.errorRecoveryConfig.fallbackToBasicAnalysis = false

      let adapters
      try {
        adapters = await createCoreEngineAdapters()
      } catch (error) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 适配器创建失败:', error)
        adapters = null
      }

      if (adapters) {
        this.reinitFromAdapters(adapters)
      }
      // 适配器创建失败时，dimensionAnalyzer / fileProcessorService 会保持为空，
      // 导致后续所有文件在 GPU 阶段以「AI 服务未就绪」失败且**永不重试**
      // （initialize() 被 isInitialized 短路，须重启应用才能恢复）。
      // 因此失败时不标记已初始化，允许 ensureInitialized() 在后续入口重入重试。
      const adaptersReady = adapters !== null

      const db = databaseService.db
      if (db && adapters) {
        try {
          this.aiService = globalLlamaIndexService!
          if (this.aiService) {
            this.directoryContextService = new DirectoryContextService(this.aiService)
          }
        } catch (error) {
          logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 上下文服务初始化失败:', error)
        }
      }

      try {
        this.ignoreRules = loadIgnoreRules()
      } catch (error) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] 加载忽略规则失败，降级为空规则集:',
          error
        )
        this.ignoreRules = []
      }

      this.queueManager = new QueueManager(this.ignoreRules, {
        onUpdate: hint => this.writeDispatcher.emitUpdate(hint)
      })

      await this.queueManager.loadFromDB()
      await this.queueManager.validateQueueConsistency()
      // 启动时清理残留的 processing 状态，保护崩溃后任务安全恢复 (ISS-25 / ISS-37)
      if (db) {
        this.installBodyFtsHooks()
        scheduleBodyFtsReconcile()
        try {
          databaseService.resetDanglingVideoSegmentsOnStartup()
        } catch (error) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 启动重置视频切片状态失败:', error)
        }
      }

      // 仅当适配器就绪时才视为完成初始化；否则保留未初始化态，
      // 让后续 ensureInitialized() 能重新走一遍装配（引擎后续拉起时即可恢复）。
      this.isInitialized = adaptersReady
      if (adaptersReady) {
        logger.info(LogCategory.ANALYSIS_QUEUE, '[分析队列] 服务初始化完成')
        this.installCanonicalMaintenance()
        // 视觉打标探针（仅 E2E 模式注册；Ticket 11 §3）
        this.registerVisualTaggerProbe()
      } else {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] 适配器未就绪，跳过标记初始化完成（后续入口将重试装配）'
        )
      }
    })()
    this.initializePromise = initPromise

    try {
      await initPromise
    } finally {
      // 未成功初始化（适配器未就绪或装配抛错）时清空，允许后续入口重新装配
      if (!this.isInitialized && this.initializePromise === initPromise) {
        this.initializePromise = undefined
      }
    }
  }

  private installBodyFtsHooks(): void {
    const onBodyFtsDirty = (fingerprint: string, dbEpoch: number): void => {
      queueBodyFtsSync(fingerprint, dbEpoch)
    }
    const onBeforeCloseFlushFts = (ctx?: {
      reason?: 'close' | 'switch' | 'checkpoint' | 'reset'
    }): void => {
      panClusterPrecomputeScheduler.cancelAll()
      cancelScheduledBodyFtsReconcile()
      if (ctx?.reason === 'reset') {
        resetBodyFtsState()
        return
      }
      flushFtsSync({ reason: ctx?.reason })
    }
    if (typeof (databaseService as any).setBodyFtsDirtyHook === 'function') {
      ;(databaseService as any).setBodyFtsDirtyHook(onBodyFtsDirty)
    }
    if (typeof (databaseService as any).setBeforeCloseHook === 'function') {
      ;(databaseService as any).setBeforeCloseHook(onBeforeCloseFlushFts)
    }
  }

  private installCanonicalMaintenance(): void {
    this.canonicalMaintenanceUnsubscribe = installAnalysisCanonicalMaintenance({
      onStartupBackfillSettled: () => {
        void this.scheduleStartupIdleBackfillIfIdle()
      }
    })
  }

  /**
   * 解析空闲级联调度应优先评估的目标工作区：
   * 始终优先采用当前激活工作区（避免多工作区排空后被栈底工作区污染），仅在无法获取时回退到传入值或 lastActiveWorkspaceId。
   */
  private async resolveIdleBackfillWorkspaceId(
    fallbackWsId?: number | null
  ): Promise<number | null> {
    try {
      if (typeof databaseService.getCurrentWorkspaceDirectory === 'function') {
        const currentWs = await databaseService.getCurrentWorkspaceDirectory()
        if (typeof currentWs?.id === 'number' && Number.isFinite(currentWs.id)) {
          return currentWs.id
        }
      }
    } catch {
      // 忽略数据库未就绪或查询异常，安全回退
    }
    if (typeof fallbackWsId === 'number' && Number.isFinite(fallbackWsId)) {
      return fallbackWsId
    }
    return this.lastActiveWorkspaceId
  }

  private async scheduleStartupIdleBackfillIfIdle(): Promise<void> {
    if (
      this.running ||
      this.isProcessingLoopActive ||
      this.runningWorkspaceStack.length > 0 ||
      this.isUserPaused() ||
      this.systemQuotaPaused
    ) {
      return
    }
    const targetWsId = await this.resolveIdleBackfillWorkspaceId(null)
    if (targetWsId != null) {
      idleBackfillCoordinator.scheduleOnMainQueueIdle(targetWsId, 'startup_idle')
    }
  }

  private reinitFromAdapters(adapters: any): void {
    const services = createCoreEngineServicesFromAdapters(adapters, this.errorRecoveryConfig)
    this.qualityScoringService = services.qualityScoringService
    this.dimensionAnalyzer = services.dimensionAnalyzer
    this.unitRecognitionService = services.unitRecognitionService
    this.fileProcessorService = services.fileProcessorService
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize()
    }
  }

  clearDirectoryContextCache(directoryPath?: string): void {
    this.directoryProcessor.clearDirectoryContextCache(directoryPath)
  }

  reloadIgnoreRules(): void {
    try {
      this.ignoreRules = loadIgnoreRules()
      if (this.queueManager) {
        this.queueManager.setIgnoreRules(this.ignoreRules)
      }
    } catch (error) {
      logger.warn(LogCategory.MAIN, '[AnalysisQueue] 重新加载忽略规则失败:', error)
    }
  }

  async reloadDatabase(): Promise<void> {
    if (!this.isInitialized) return
    const db = databaseService.db
    if (!db) return

    if (!this.aiService) {
      this.aiService = globalLlamaIndexService!
    }

    try {
      // 创世 Baseline V1 起，维度/标签体系已统一由 file_tags 树承载，
      // 不再存在 FileDimensionService 与 file_dimensions 表的运行时初始化流程。
      this.directoryContextService = new DirectoryContextService(this.aiService)
      this.installBodyFtsHooks()
      scheduleBodyFtsReconcile()
    } catch (error) {
      logger.error(LogCategory.MAIN, '[AnalysisQueue] 重新加载数据库相关的维度服务失败:', error)
    }
  }

  private async ensureWorkspaceConfigReadyOrBrake(
    workspaceId: number,
    inLoop: boolean
  ): Promise<boolean> {
    let isReady = await databaseService.isWorkspaceConfigReady(workspaceId)
    if (!isReady) {
      await databaseService.ensureWorkspaceConfigReady(workspaceId)
      isReady = await databaseService.isWorkspaceConfigReady(workspaceId)
    }
    if (!isReady) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        inLoop
          ? `[分析队列动态刹车] 工作区 ${workspaceId} 尚未就绪 (status: pending)，挂起调度并弹出运行栈`
          : `[分析队列动态刹车] 启动工作区 ${workspaceId} 尚未就绪 (status: pending)，立即拦截并通知`
      )
      if (inLoop) {
        this.runningWorkspaceStack.pop()
        this.writeDispatcher.emitUpdate()
      }
      this.writeDispatcher.notifyLatchBrake(workspaceId)
      return false
    }
    return true
  }

  /**
   * 后台入队（非当前工作目录）时，若队列正在运行且该工作区尚未在运行栈中，
   * 将其压入栈底（unshift），确保当前栈顶工作区优先跑完后再自然处理该工作区。
   */
  private enqueueWorkspaceInBackground(workspaceId: number): void {
    if (!this.running || !workspaceId) return
    if (!this.runningWorkspaceStack.includes(workspaceId)) {
      this.runningWorkspaceStack.unshift(workspaceId)
      this.writeDispatcher.emitUpdate()
    }
  }

  /**
   * 切换当前工作目录时调用：
   * - 若分析队列运行中且目标工作目录存在待分析任务（或已在运行栈中），将其置顶并抢占切换；
   * - 若主队列处于非暂停空闲态，则仅通知统一空闲级联调度器按防抖评估新激活工作区的待补项，绝不擅自拉起主队列。
   */
  async prioritizeWorkspaceIfRunning(workspaceId?: number): Promise<void> {
    if (!this.running || this.runningWorkspaceStack.length === 0) {
      if (
        !this.running &&
        !this.isProcessingLoopActive &&
        this.runningWorkspaceStack.length === 0 &&
        !this.isUserPaused() &&
        !this.systemQuotaPaused
      ) {
        const targetWsId = await this.resolveIdleBackfillWorkspaceId(workspaceId)
        if (targetWsId != null) {
          idleBackfillCoordinator.scheduleOnMainQueueIdle(targetWsId, 'workspace_switched')
        }
      }
      return
    }
    let targetWsId = workspaceId
    if (!targetWsId && typeof databaseService.getCurrentWorkspaceDirectory === 'function') {
      const currentWs = await databaseService.getCurrentWorkspaceDirectory()
      targetWsId = currentWs?.id
    }
    if (!targetWsId) return

    const hasPendingInTarget = Boolean(
      this.queueManager
        ?.getSnapshot(undefined, targetWsId)
        .items.some(item => item.status === 'pending')
    )
    const alreadyInStack = this.runningWorkspaceStack.includes(targetWsId)
    if (!hasPendingInTarget && !alreadyInStack) return

    const stackTop = this.runningWorkspaceStack[this.runningWorkspaceStack.length - 1]
    if (
      stackTop === targetWsId &&
      (this.activeCycleWorkspaceId === null || this.activeCycleWorkspaceId === targetWsId) &&
      (this.warmingUpWorkspaceId === null || this.warmingUpWorkspaceId === targetWsId)
    ) {
      return
    }

    await this.start(targetWsId)
  }

  private preemptOtherWorkspaceIfActive(priorityWorkspaceId: number): void {
    const isOtherWorkspaceWarmingUp =
      this.warmingUpWorkspaceId !== null && this.warmingUpWorkspaceId !== priorityWorkspaceId
    const isOtherWorkspaceRunningCycle =
      this.activeCycleWorkspaceId !== null && this.activeCycleWorkspaceId !== priorityWorkspaceId
    if (isOtherWorkspaceWarmingUp || isOtherWorkspaceRunningCycle) {
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 工作空间 ${priorityWorkspaceId} 置顶抢占当前在途工作空间 ${this.activeCycleWorkspaceId ?? this.warmingUpWorkspaceId}`
      )
      this.triggerAbort('preempt')
      this.wakeVisualBreakerWaiter()
    }
  }

  async start(workspaceId?: number, options?: StartQueueOptions): Promise<void> {
    const proPause = this.hasProGlobalPause()
    let handoffActive = false
    let started = false
    if ((options?.byUser || options?.clearGlobalUserPause) && proPause) {
      if (
        !(await idleBackfillCoordinator.requestGlobalResume(
          options?.byUser ? 'main_queue' : 'file_watcher',
          workspaceId ?? this.lastActiveWorkspaceId
        ))
      )
        return
      handoffActive = true
    } else if (!proPause && (options?.byUser || options?.clearGlobalUserPause)) {
      this.userPaused = false
    }
    try {
      if (this.isUserPaused()) return
      if (this.systemQuotaPaused && !options?.byUser) {
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] 处于系统配额硬停状态，拒绝非用户显式发起的 start()'
        )
        return
      }
      if (this.computeYieldLeases.size > 0) {
        if (!options?.byUser) {
          if (this.isUserPaused() || this.systemQuotaPaused) return
          if (this.computeYieldSavedStack === null) this.computeYieldSavedStack = []
          if (workspaceId) {
            if (!this.computeYieldSavedStack.includes(workspaceId))
              this.computeYieldSavedStack.push(workspaceId)
          } else {
            this.computeYieldDeferredStartAll = true
          }
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 当前正为智能归类/聚类让路，暂缓非用户发起的 start(workspace=${workspaceId ?? 'all'})，待归类完成后自动恢复`
          )
          this.writeDispatcher.emitUpdate()
          return
        }
        this.computeYieldSavedStack = null
        this.computeYieldDeferredStartAll = false
      }
      if (workspaceId) {
        if (!(await this.ensureWorkspaceConfigReadyOrBrake(workspaceId, false))) return
        this.runningWorkspaceStack = this.runningWorkspaceStack.filter(id => id !== workspaceId)
        this.runningWorkspaceStack.push(workspaceId)
        this.preemptOtherWorkspaceIfActive(workspaceId)
      } else {
        const allWorkspaces = await databaseService.getAllWorkspaceDirectories()
        const currentWs =
          typeof databaseService.getCurrentWorkspaceDirectory === 'function'
            ? await databaseService.getCurrentWorkspaceDirectory()
            : null
        const currentWsId = currentWs?.id ?? null
        for (const ws of allWorkspaces) {
          if (ws.id && ws.id !== currentWsId && !this.runningWorkspaceStack.includes(ws.id))
            this.runningWorkspaceStack.push(ws.id)
        }
        if (currentWsId != null) {
          this.runningWorkspaceStack = this.runningWorkspaceStack.filter(id => id !== currentWsId)
          this.runningWorkspaceStack.push(currentWsId)
          this.preemptOtherWorkspaceIfActive(currentWsId)
        }
      }
      this.userPaused = false
      if (options?.byUser) this.systemQuotaPaused = false
      started = this.runningWorkspaceStack.length > 0
      this.running = started
      if (started) {
        idleBackfillCoordinator.onMainQueueActivated()
        this.videoSegmentBackfillWorker.requestYield()
        this.syncHibernationState(true)
      }
    } finally {
      if (handoffActive)
        idleBackfillCoordinator.endResumeHandoff(started, workspaceId ?? this.lastActiveWorkspaceId)
    }
    if (!started) return
    // Wave 1 闲置门控：仅在显式启用 Stage 2 Worker 切流时拉起 worker_threads，避免零流量空转与心跳开销
    if (process.env.ANALYSIS_USE_STAGE2_WORKER === '1') {
      this.workerBridge.start()
    }

    // 步骤 3：若主循环已在跑则直接刷新状态并返回（抢占信号已在步骤 2 送达）
    if (this.isProcessingLoopActive) {
      this.writeDispatcher.emitUpdate()
      return
    }

    this.isProcessingLoopActive = true
    // 确保被抢占的后台待补视频切片已完成中止与回滚，再向 Omni 派发主队列任务，杜绝双视频并发争抢
    await this.videoSegmentBackfillWorker.abortAndWaitCurrent()
    let loopAbortGen = this.abortGeneration

    // [N3] 周期巡检已停用（2026-11-27 决策），未启动时仅更新配置与记日志；可用性由各能力用时检查保证
    systemHealthService.updateMonitoringInterval(30000)
    cloudSyncWorker.updateInterval(30000)
    this.orphanWatchdog.start()

    this.writeDispatcher.emitUpdate()
    let drainedNaturally = false

    while (this.running && this.runningWorkspaceStack.length > 0) {
      const localController = new AbortController()
      this.currentAbortController = localController
      let windowAsrLease: { release: () => void } | null = null

      try {
        const activeWorkspaceId = this.runningWorkspaceStack[this.runningWorkspaceStack.length - 1]
        this.activeCycleWorkspaceId = activeWorkspaceId ?? null
        if (typeof activeWorkspaceId === 'number') {
          this.lastActiveWorkspaceId = activeWorkspaceId
        }

        // TASK-01 动态刹车：若当前工作区尚未确认配置 (pending)，尝试自适应就绪默认配置
        if (
          activeWorkspaceId != null &&
          !(await this.ensureWorkspaceConfigReadyOrBrake(activeWorkspaceId, true))
        ) {
          continue
        }

        const config = ConfigOrchestrator.getInstance()
        const aiServiceMode = config.getValue<string>('AI_SERVICE_MODE') ?? 'local'
        // PRD-0049：当前引擎唯一真相 = 萤核AI引擎桥接快照 backend
        const backendSnap = this.omniAdapter.getBackendSnapshot()
        const currentEngineAcc = backendSnap.backend

        // 仅在明确处于 CPU 引擎模式时串行；非 CPU 引擎均启用并行
        const isCpuEngine =
          aiServiceMode === 'cpu' || (aiServiceMode === 'local' && isCpuBackend(currentEngineAcc))

        // 统一按当前活跃工作区解析有效分析模式（SLICE-04 旁路收口；仅信 hasInstalledEngines，移除 backend/model 启发式防止冷启 stopped 被误降 simple）
        const hasInstalledAiEngine =
          aiServiceMode === 'local' ? this.omniAdapter.hasInstalledEngines() : true
        const effectiveConfig = await resolveWorkspaceEffectiveConfig(
          activeWorkspaceId ?? null,
          hasInstalledAiEngine
        )
        const analysisMode = effectiveConfig.effectiveParams.analysisMode

        const decisionSnapshot = this.queueManager.getSnapshot(undefined, activeWorkspaceId)
        const pendingItems = decisionSnapshot.items.filter(i => i.status === 'pending')

        if (pendingItems.length === 0) {
          if ((await this.advanceOrStopWorkspaceQueue(activeWorkspaceId)) === 'continue') {
            continue
          }
          drainedNaturally = true
          break
        }

        const breakerTripped = visualTaggerCoordinator.isVisualBreakerTripped()
        const next409RetryAt = visualTaggerCoordinator.getNextVisualReconcileRetryAt()
        const in409Cooldown = next409RetryAt !== null && next409RetryAt > Date.now()
        const dispatchablePendingItems =
          breakerTripped || in409Cooldown
            ? pendingItems.filter(i => !isVisualMediaExtensionOrPath(i.path, (i as any).fileType))
            : pendingItems

        if (dispatchablePendingItems.length === 0) {
          if (breakerTripped) {
            // 视觉模型缺失/不可用导致熔断且剩余 pending 均为视觉文件时，不要无限挂起在 running=true（会导致 UI 假死在「分析中 · 等待: N」）；
            // 退出当前工作区的运行态，待视觉模型安装/恢复触发 onRecoveryWake 时再自动拉起队列。
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 工作空间 ${activeWorkspaceId} 剩余 ${pendingItems.length} 个待处理任务均为视觉文件，但视觉模型不可用已熔断，暂停等待模型恢复`
            )
            this.runningWorkspaceStack.pop()
            if (this.runningWorkspaceStack.length > 0) {
              this.writeDispatcher.emitUpdate()
              continue
            }
            this.running = false
            this.current = undefined
            this.isProcessingLoopActive = false
            this.lifecyclePhase = 'idle'
            this.warmupHintCode = undefined
            this.writeDispatcher.emitUpdate()
            break
          }

          // 409 退避冷却（有明确到期时间）：挂起休眠直到恢复/冷却到期/取消/新非视觉入队
          await new Promise<void>(resolve => {
            let cooldownTimer: ReturnType<typeof setTimeout> | null = null
            const cleanupAndResolve = () => {
              if (cooldownTimer) {
                clearTimeout(cooldownTimer)
                cooldownTimer = null
              }
              resolve()
            }
            this.visualBreakerWaitResolve = cleanupAndResolve
            const onAbort = () => {
              this.wakeVisualBreakerWaiter()
            }
            if (localController.signal.aborted) {
              this.wakeVisualBreakerWaiter()
              return
            }
            localController.signal.addEventListener('abort', onAbort, { once: true })
            if (in409Cooldown && next409RetryAt !== null) {
              const waitMs = Math.max(500, next409RetryAt - Date.now())
              cooldownTimer = setTimeout(() => {
                this.wakeVisualBreakerWaiter()
              }, waitMs)
            }
          })
          continue
        }

        // 256 切片规划 + 同源 K<=64 执行窗口（Spec §2.1 / §3.1）
        if (activeWorkspaceId != null) {
          await this.batchPlanSession.planChunkForWindow(
            databaseService.db,
            activeWorkspaceId,
            dispatchablePendingItems,
            effectiveConfig
          )
        }
        const windowItems = this.batchPlanSession.takeAffinityWindow(
          dispatchablePendingItems,
          effectiveConfig
        )
        const isParallel = !isCpuEngine && isAiStageEnabled(analysisMode)

        // 基于同一 windowItems 推导本窗口精准预热计划
        const warmupPlan = deriveWindowWarmupPlan(
          windowItems,
          this.batchPlanSession.decisions,
          effectiveConfig,
          { aiServiceMode, isCpuEngine, isParallelDispatch: isParallel }
        )

        // OD-2 正交兼容：local 并行模式下不阻塞 Stage 1/2 栅栏，后台与冷启/CPU 预热并发推进
        if (isParallel && aiServiceMode === 'local' && !this.isGpuYielded()) {
          this.aiServiceManager.preheatLocalEngineNonBlocking(analysisMode)
        }

        // 批前统一预热栅栏（300ms 延迟切换 warming_up；非 Abort 失败一律 Fail-Open）
        this.warmingUpWorkspaceId = activeWorkspaceId ?? null
        const barrierResult = await this.warmupBarrier.run(
          warmupPlan,
          localController.signal,
          {
            warmupOmniEngine: async (plan, sig) =>
              omniClient.warmupEngine(
                {
                  textAndLexicon: plan.textAndLexicon,
                  visionTower: plan.visionTower,
                  nsfwDetector: plan.nsfwDetector,
                  imageOcr: plan.imageOcr,
                  ocrModelSize: plan.ocrModelSize
                },
                { signal: sig }
              ),
            warmupAsrModule: async sig => {
              if (sig.aborted) {
                throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
              }
              try {
                await moduleHibernationCoordinator.withHibernationGate(
                  { targetId: 'asr-sensevoice-onnx', clusterId: 'analysis_suite' },
                  async () => true
                )
                return true
              } catch (asrErr: any) {
                if (isWarmupAbortError(asrErr, sig)) throw asrErr
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  '[WarmupBarrier] ASR 按需预加载异常（Fail-Open 放行）:',
                  asrErr
                )
                return false
              }
            },
            acquireAsrLease: () => moduleHibernationCoordinator.acquireAsrActiveLease(),
            acquireStage3Capability: async (mode, sig) => {
              await this.waitForGpuYieldRelease(sig)
              const lease = await this.aiServiceManager.acquireStage3Capability(mode, sig, {
                silentToast: true
              })
              return lease.granted
            },
            getCurrentEmbeddingProfile: () => resolveTargetProfileAndDim().profile
          },
          (phase, hintCode) => {
            this.lifecyclePhase = phase
            this.warmupHintCode = hintCode
            this.writeDispatcher.emitUpdate({
              wsId: activeWorkspaceId ?? null,
              frameType: 'delta'
            })
          }
        )
        windowAsrLease = barrierResult.asrLease
        this.warmingUpWorkspaceId = null
        this.lifecyclePhase = 'analyzing'
        this.warmupHintCode = undefined
        this.writeDispatcher.emitUpdate({
          wsId: activeWorkspaceId ?? null,
          frameType: 'delta'
        })

        if (isParallel) {
          const totalRamMb = Math.floor(os.totalmem() / (1024 * 1024))
          const waveEvictor = new ConsumerSideWaveEvictor(
            windowItems,
            totalRamMb,
            effectiveConfig,
            async slotIds => {
              const evicted: string[] = []
              const skippedBusy: string[] = []
              for (const slotId of slotIds) {
                const res = await liveOmniVaultAdapter.evictSlotDirect({
                  slotId,
                  expectedEpoch: 0,
                  deadlineAt: Date.now() + 2000,
                  reason: 'consumer_wave_evict'
                })
                if (res.status === 'evicted') {
                  evicted.push(slotId)
                } else {
                  skippedBusy.push(slotId)
                }
              }
              return { evicted, skippedBusy }
            }
          )
          await this.orchestratorWorker.runParallel(
            windowItems,
            localController.signal,
            this.stage2WaitTimeoutMs,
            this.batchPlanSession.decisions,
            {
              onItemConsumed: async item => {
                await waveEvictor.onItemConsumed(item)
              }
            }
          )
          this.aiServiceManager.flushDegradeLogSummary()
        } else {
          // SERIAL LOOP（同样仅派发与 warmupPlan 同源的 windowItems[0]）
          const next = pickNextPending(windowItems)
          if (!next) {
            if ((await this.advanceOrStopWorkspaceQueue(activeWorkspaceId)) === 'continue') {
              continue
            }
            drainedNaturally = true
            break
          }

          this.current = next
          await this.orchestratorWorker.runSerialItem(
            next,
            localController.signal,
            isAiStageEnabled(),
            this.omniAdapter,
            (msg, err) => logger.warn(LogCategory.ANALYSIS_QUEUE, msg, err)
          )
        }

        this.backoffMs = 50

        const updatedSnapshot = this.queueManager.getSnapshot(undefined, activeWorkspaceId)
        if (updatedSnapshot.items.filter(item => item.status === 'pending').length === 0) {
          await updateVirtualDirectoriesAfterQueueCompletion()
        }
      } catch (error) {
        const isCurrentCycleAborted =
          localController.signal.aborted && loopAbortGen !== this.abortGeneration
        if (isCurrentCycleAborted) {
          const signalReason = (localController.signal as { reason?: unknown }).reason
          const reason = typeof signalReason === 'string' ? signalReason : this.currentAbortReason
          loopAbortGen = this.abortGeneration
          this.currentAbortReason = null
          if (reason === 'preempt') {
            this.backoffMs = 50
            continue
          }
          if (reason === 'pause') {
            if (!this.running || this.runningWorkspaceStack.length === 0) {
              break
            }
            continue
          }
          if (reason === 'drain') {
            this.backoffMs = 50
            continue
          }
        }
        if (isWarmupAbortError(error, localController.signal)) {
          continue
        }
        const waitMs = this.backoffMs
        this.backoffMs = Math.min(2000, this.backoffMs * 2)
        logger.error(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 调度主循环异常，${waitMs}ms 后重试:`,
          error
        )
        await new Promise(resolve => setTimeout(resolve, waitMs))
      } finally {
        windowAsrLease?.release()
        windowAsrLease = null
        this.warmingUpWorkspaceId = null
        this.activeCycleWorkspaceId = null
        if (this.currentAbortController === localController) {
          this.currentAbortController = null
        }
        this.current = undefined
        if (!this.running || this.runningWorkspaceStack.length === 0) {
          this.lifecyclePhase = 'idle'
          this.warmupHintCode = undefined
        }
        this.writeDispatcher.emitUpdate()
      }
    }
    this.isProcessingLoopActive = false
    this.lifecyclePhase = 'idle'
    this.warmupHintCode = undefined
    // 主队列因非自然排空（如中断/停止）退出主循环后，若不再运行则交由统一空闲级联调度器按 P1->P2->P3->P4 推进；
    // 自然排空路径已由 advanceOrStopWorkspaceQueue 在 P0 泛维度预计算落定后统一派发 queue_drained，避免双触发。
    const mainQueueStopped = !this.running && this.runningWorkspaceStack.length === 0
    if (mainQueueStopped && !drainedNaturally) {
      const idleTargetWsId = await this.resolveIdleBackfillWorkspaceId(this.lastActiveWorkspaceId)
      idleBackfillCoordinator.scheduleOnMainQueueIdle(idleTargetWsId, 'main_queue_idle')
    }
    if (mainQueueStopped && !this.videoSegmentBackfillWorker.getSnapshot().running) {
      this.syncHibernationState(false)
    }
    this.orphanWatchdog.stop()
    this.aiServiceManager.flushDegradeLogSummary()
    flushFtsSync()
    this.writeDispatcher.emitUpdate()
  }

  private async advanceOrStopWorkspaceQueue(
    activeWorkspaceId: number
  ): Promise<'continue' | 'break'> {
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 工作空间 ${activeWorkspaceId} 的队列已分析完毕，从运行栈中弹出`
    )
    this.runningWorkspaceStack.pop()

    if (this.runningWorkspaceStack.length > 0) {
      const nextWsId = this.runningWorkspaceStack[this.runningWorkspaceStack.length - 1]
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 自动恢复运行栈顶工作空间 ${nextWsId} 的分析队列`
      )
      this.writeDispatcher.emitUpdate()
      return 'continue'
    }

    this.running = false
    this.current = undefined
    this.isProcessingLoopActive = false
    // [N3] 周期巡检已停用（2026-11-27 决策），未启动时仅更新配置与记日志；可用性由各能力用时检查保证
    systemHealthService.updateMonitoringInterval(300000)
    cloudSyncWorker.updateInterval(300000)
    await updateVirtualDirectoriesAfterQueueCompletion()
    // #62 + Spec §2.3 + unified-idle-backfill-cascade-scheduler-spec：
    // 主队列自然排空后，先执行泛维度标签聚类预计算（P0，轻量 <3s），
    // 待其落定后再由统一空闲级联调度器按 P1(渲染补图) -> P2(能力恢复分批) -> P3(长视频单切片) -> P4(WeMM) 推进；
    // 目标工作区优先取当前激活工作区，避免多工作区排空时被栈底工作区污染。
    const idleTargetWsId = await this.resolveIdleBackfillWorkspaceId(activeWorkspaceId)
    const scheduled = this.schedulePanClusterPrecomputeAfterDrain(activeWorkspaceId, () => {
      if (!this.running && this.runningWorkspaceStack.length === 0) {
        idleBackfillCoordinator.scheduleOnMainQueueIdle(idleTargetWsId, 'queue_drained')
      }
    })
    if (!scheduled) {
      idleBackfillCoordinator.scheduleOnMainQueueIdle(idleTargetWsId, 'queue_drained')
    }
    this.writeDispatcher.emitUpdate()
    return 'break'
  }

  private schedulePanClusterPrecomputeAfterDrain(
    workspaceId: number,
    onSettled?: () => void
  ): boolean {
    try {
      const db = databaseService.db
      if (!db || !Number.isFinite(workspaceId)) return false
      const wsRow = db
        .prepare('SELECT path FROM workspaces WHERE workspace_id = ?')
        .get(workspaceId) as { path?: string } | undefined
      panClusterPrecomputeScheduler.scheduleWorkspacePrecompute({
        db,
        workspaceId,
        workspacePath: wsRow?.path,
        reason: 'queue_drained',
        shouldYield: () => this.running || this.runningWorkspaceStack.length > 0,
        onSettled
      })
      return true
    } catch (error) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 调度工作区 ${workspaceId} 泛维度后台预计算失败:`,
        error
      )
      return false
    }
  }

  /**
   * 同步分析队列活跃状态至休眠协调器
   * 彻底杜绝分析队列正在运行而 UI 却显示已休眠的状态撒谎
   */
  private syncHibernationState(active: boolean): void {
    try {
      if (active) {
        if (
          getEditionPolicy().hasCapability('smart_hibernation_runtime') &&
          getEditionPolicy().hasCapability('generative_llm')
        ) {
          moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
        }
        moduleHibernationCoordinator.cancelIdleHibernation('analysis_suite')
      } else {
        moduleHibernationCoordinator.scheduleIdleHibernation('analysis_suite')
      }
    } catch (error) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 同步休眠协调器状态失败:', error)
    }
  }

  private hasProGlobalPause(): boolean {
    return typeof (idleBackfillCoordinator as any)?.requestGlobalPause === 'function'
  }

  // @pitfall: 级联前置恢复严禁携带 byUser 或 clearGlobalUserPause，绝不可在后台级联内部解除全局用户暂停或配额硬停
  private resumeMainQueueIfPending(): MainQueueResumeResult {
    if (this.isUserPaused() || this.systemQuotaPaused || this.computeYieldLeases.size > 0)
      return 'blocked'
    if (!this.queueManager?.getSnapshot().items.some(i => i.status === 'pending')) return 'none'
    void this.start()
    return 'started'
  }

  isUserPaused(): boolean {
    return this.hasProGlobalPause()
      ? idleBackfillCoordinator.isGloballyUserPaused() || this.userPaused
      : this.userPaused
  }

  isSystemQuotaPaused(): boolean {
    return this.systemQuotaPaused
  }

  clearSystemQuotaPause(): void {
    if (!this.systemQuotaPaused) return
    this.systemQuotaPaused = false
    if (
      !this.isUserPaused() &&
      !this.running &&
      !this.isProcessingLoopActive &&
      this.runningWorkspaceStack.length === 0
    ) {
      idleBackfillCoordinator.onPauseStateChanged(false, this.lastActiveWorkspaceId)
    }
  }

  async pause(
    workspaceId?: number,
    options?: {
      byUser?: boolean
      byQuota?: boolean
      bySystemYield?: boolean
      byGlobalPauseHook?: boolean
    }
  ): Promise<void> {
    let targetWsId = workspaceId
    if (!targetWsId && !options?.bySystemYield && !options?.byGlobalPauseHook) {
      const currentWs = await databaseService.getCurrentWorkspaceDirectory()
      if (currentWs?.id) targetWsId = currentWs.id
    }
    if (options?.byUser) {
      this.computeYieldSavedStack = null
      this.computeYieldDeferredStartAll = false
      if (this.hasProGlobalPause()) {
        await idleBackfillCoordinator.requestGlobalPause(
          'main_queue',
          targetWsId ?? this.lastActiveWorkspaceId
        )
        return
      }
      this.userPaused = true
    }
    if (options?.byQuota) {
      this.systemQuotaPaused = true
      this.computeYieldSavedStack = null
      this.computeYieldDeferredStartAll = false
    }
    if (
      !options?.byGlobalPauseHook &&
      (options?.byUser || options?.byQuota || options?.bySystemYield)
    ) {
      idleBackfillCoordinator.onPauseStateChanged(true, targetWsId ?? this.lastActiveWorkspaceId)
      // D-9 安全边界让出：不硬中断在途长视频切片，仅在安全边界停止继续取新切片
      this.videoSegmentBackfillWorker.requestSafeBoundaryYield()
    }

    if (targetWsId) {
      this.runningWorkspaceStack = this.runningWorkspaceStack.filter(id => id !== targetWsId)
      panClusterPrecomputeScheduler.cancelWorkspace(targetWsId)
    } else {
      this.runningWorkspaceStack = []
      panClusterPrecomputeScheduler.cancelAll()
    }

    // 中止当前正在执行的任务。
    //
    // 注意：这里只按「是否指定了 workspaceId」判断，而不再要求
    // `this.current.workspaceId === targetWsId`。原因：targetWsId 取自
    // 「当前打开的工作目录」，而 this.current 可能是运行栈中另一个工作空间的
    // 任务。若二者不一致，旧逻辑会跳过 abort，但下方仍把 running 置为 false，
    // 导致「界面显示已暂停，任务却在后台继续跑」。
    const shouldAbortCurrent =
      (this.current && (!workspaceId || this.current.workspaceId === workspaceId)) ||
      this.orchestratorWorker.hasActiveItems(workspaceId) ||
      (this.warmingUpWorkspaceId !== null &&
        (!workspaceId || this.warmingUpWorkspaceId === workspaceId))
    if (shouldAbortCurrent) {
      this.triggerAbort('pause')
    }

    if (this.runningWorkspaceStack.length === 0) {
      this.running = false
      this.lifecyclePhase = 'idle'
      this.warmupHintCode = undefined
      flushFtsSync()
    }

    // 同步将目标工作区（或全队列）残留的 analyzing 项回滚为 pending，防止暂停快照仍暴露伪 analyzing 项
    this.queueManager?.resetAnalyzingToPending(
      this.runningWorkspaceStack.length === 0 ? undefined : targetWsId
    )

    // DEC-9：移除原 scheduleStart('main_queue_paused') 绕过入口；
    // 用户暂停与配额硬停由统一空闲级联调度器门禁拦截，恢复后经主队列空闲信号重新触发级联评估。
    this.wakeVisualBreakerWaiter()

    this.writeDispatcher.emitUpdate()
  }

  async addItems(
    inputs: EnqueueInput[],
    forceReanalyze = false,
    options?: EnqueueOptions
  ): Promise<EnqueueResult> {
    return queueMutations.addItems(this.mutationHost, inputs, forceReanalyze, options)
  }

  async addItemsResolved(
    inputs: EnqueueInput[],
    forceReanalyze = false,
    options?: EnqueueOptions
  ): Promise<EnqueueResult> {
    return queueMutations.addItemsResolved(this.mutationHost, inputs, forceReanalyze, options)
  }

  async deleteItem(id: number): Promise<void> {
    return queueMutations.deleteItem(this.mutationHost, id)
  }

  async deleteItemByPath(filePath: string): Promise<void> {
    return queueMutations.deleteItemByPath(this.mutationHost, filePath)
  }

  async deleteItemsByDirectory(directoryPath: string): Promise<void> {
    return queueMutations.deleteItemsByDirectory(this.mutationHost, directoryPath)
  }

  async abortAndDeleteItemsByDirectory(directoryPath: string): Promise<void> {
    return queueMutations.abortAndDeleteItemsByDirectory(this.mutationHost, directoryPath)
  }

  async clearPending(scope?: import('@firefly/types').QueueActionScope): Promise<void> {
    return queueMutations.clearPending(this.mutationHost, scope)
  }

  async cancelUnmatchedTasks(
    workspaceId: number,
    allowedExtensions: string[] | null | undefined,
    directoryPrefix?: string
  ): Promise<{ cancelledCount: number }> {
    return queueMutations.cancelUnmatchedTasks(
      this.mutationHost,
      workspaceId,
      allowedExtensions,
      directoryPrefix
    )
  }

  async clearAll(scope?: import('@firefly/types').QueueActionScope): Promise<void> {
    if (scope?.workspaceId && this.computeYieldSavedStack) {
      this.computeYieldSavedStack = this.computeYieldSavedStack.filter(
        id => id !== scope.workspaceId
      )
      if (this.computeYieldSavedStack.length === 0 && !this.computeYieldDeferredStartAll) {
        this.computeYieldSavedStack = null
      }
    } else {
      this.computeYieldSavedStack = null
      this.computeYieldDeferredStartAll = false
    }
    return queueMutations.clearAll(this.mutationHost, scope)
  }

  async retryFailed(scope?: import('@firefly/types').QueueActionScope): Promise<void> {
    return queueMutations.retryFailed(this.mutationHost, scope)
  }

  /**
   * Spec §8.3.2 / B7 + W4/J-13：前端交互优先让路（Worker + 主进程写分发器 + 写进程三端联动）。
   * leaseId 缺省为 'ui'（UI 交互租约）；J-13 按工作区生成独立 leaseId 经 writer-lease-seam
   * 直接握手写进程宿主，互不踩踏——严禁工作区 A 的 RESUME 提前解冻 B。
   */
  public yieldForUi(timeoutMs = 2000, leaseId?: string): void {
    this.workerBridge.yieldForUi(timeoutMs, leaseId)
  }

  /** 恢复双端让路状态（按租约释放；无参释放缺省 'ui'） */
  public resumeFromUi(leaseId?: string): void {
    this.workerBridge.resumeFromUi(leaseId)
  }

  private isMainQueueActiveForBackground(): boolean {
    return (
      this.running ||
      this.isProcessingLoopActive ||
      this.runningWorkspaceStack.length > 0 ||
      this.computeYieldLeases.size > 0 ||
      this.gpuYieldLeases.size > 0
    )
  }

  /** 当前是否处于仅暂停 GPU/AI 阶段的算力让路态（CPU 阶段可继续运行） */
  public isGpuYielded(): boolean {
    return this.gpuYieldLeases.size > 0
  }

  /** 判定当前宿主是否具备独立显卡 */
  public hasDiscreteGpu(): boolean {
    return hasDiscreteGpuFromEngineSnapshot(engineBridgeService?.getSnapshot?.())
  }

  private waitForGpuYieldRelease(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    if (this.gpuYieldLeases.size === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onRelease = () => {
        signal.removeEventListener('abort', onAbort)
        this.gpuYieldReleaseWaiters.delete(onRelease)
        resolve()
      }
      const onAbort = () => {
        this.gpuYieldReleaseWaiters.delete(onRelease)
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      }
      this.gpuYieldReleaseWaiters.add(onRelease)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private onGpuExecutionStart(): void {
    this.activeGpuExecutionCount += 1
  }

  private onGpuExecutionEnd(): void {
    this.activeGpuExecutionCount = Math.max(0, this.activeGpuExecutionCount - 1)
    if (this.activeGpuExecutionCount === 0 && this.gpuDrainWaiters.size > 0) {
      const waiters = Array.from(this.gpuDrainWaiters)
      this.gpuDrainWaiters.clear()
      for (const wake of waiters) wake()
    }
  }

  private waitForActiveGpuDrain(timeoutMs = 15000): Promise<void> {
    if (this.activeGpuExecutionCount <= 0) {
      return Promise.resolve()
    }
    return new Promise<void>(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.gpuDrainWaiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(50, timeoutMs))
      this.gpuDrainWaiters.add(finish)
    })
  }

  /**
   * 当前是否因高优智能聚类/自动归类而处于自动让路暂停态（仅在确实暂停了运行中队列且未被用户/配额硬停时为 true）。
   */
  public isAutoYieldedForOrganize(): boolean {
    return (
      this.computeYieldLeases.size > 0 &&
      this.computeYieldSavedStack !== null &&
      !this.isUserPaused() &&
      !this.systemQuotaPaused
    )
  }

  /**
   * 为高优前台任务（智能聚类 / 自动归类 / 实时字幕 / 文本翻译）申请算力让路租约（支持并发/嵌套引用计数）：
   * - `scope: 'all'`（默认）：若分析队列正在运行，则暂停全队列（CPU + GPU）并在释放后自动恢复；
   * - `scope: 'gpu-only'`：仅暂停 GPU/AI 阶段（Stage 3~4）并排空当前在途 GPU 推理，CPU 阶段（Stage 2）继续运行；
   * - `scope: 'auto-by-gpu'`：检测到独立显卡时走 `'gpu-only'`，无独立显卡（核显/纯 CPU）时走 `'all'` 以让出 CPU。
   */
  public async acquireComputeYieldLease(
    reason: string,
    options?: ComputeYieldLeaseOptions
  ): Promise<() => void> {
    const requestedScope: ComputeYieldScope = options?.scope ?? 'all'
    const effectiveScope: 'all' | 'gpu-only' =
      requestedScope === 'auto-by-gpu'
        ? this.hasDiscreteGpu()
          ? 'gpu-only'
          : 'all'
        : requestedScope

    if (effectiveScope === 'gpu-only') {
      const leaseId = `gpu-yield-${++this.computeYieldLeaseSeq}:${reason}`
      const isFirstGpuLease = this.gpuYieldLeases.size === 0
      this.gpuYieldLeases.set(leaseId, reason)

      if (isFirstGpuLease) {
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 为前台任务 (${reason}) 暂停 GPU/AI 阶段，CPU 阶段继续运行，完成后将自动恢复`
        )
        if (this.videoSegmentBackfillWorker.isRunning()) {
          idleBackfillCoordinator.onPauseStateChanged(true, this.lastActiveWorkspaceId)
          this.videoSegmentBackfillWorker.requestSafeBoundaryYield()
        }
      }

      await this.waitForActiveGpuDrain(options?.gpuDrainTimeoutMs ?? 15000)

      let released = false
      return () => {
        if (released) return
        released = true
        this.releaseGpuYieldLease(leaseId)
      }
    }

    const leaseId = `yield-${++this.computeYieldLeaseSeq}:${reason}`
    this.computeYieldLeases.set(leaseId, reason)

    const wasMainQueueActive =
      this.running || this.isProcessingLoopActive || this.runningWorkspaceStack.length > 0
    try {
      if (this.computeYieldPausePromise) {
        await this.computeYieldPausePromise
      } else if (this.computeYieldSavedStack === null && wasMainQueueActive) {
        this.computeYieldSavedStack = this.runningWorkspaceStack.slice()
        this.computeYieldDeferredStartAll = false
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 为高优任务 (${reason}) 自动暂停后台分析队列（含 CPU 与 GPU 阶段），完成后将自动恢复 (savedStack=[${this.computeYieldSavedStack.join(',')}])`
        )
        const pausePromise = this.pause(undefined, { bySystemYield: true }).finally(() => {
          if (this.computeYieldPausePromise === pausePromise) {
            this.computeYieldPausePromise = null
          }
        })
        this.computeYieldPausePromise = pausePromise
        await pausePromise
      } else if (this.videoSegmentBackfillWorker.isRunning()) {
        idleBackfillCoordinator.onPauseStateChanged(true, this.lastActiveWorkspaceId)
        this.videoSegmentBackfillWorker.requestSafeBoundaryYield()
      }
    } catch (err) {
      this.computeYieldLeases.delete(leaseId)
      if (this.computeYieldLeases.size === 0) {
        this.computeYieldSavedStack = null
        this.computeYieldDeferredStartAll = false
        this.writeDispatcher.emitUpdate()
      }
      throw err
    }

    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseComputeYieldLease(leaseId)
    }
  }

  private releaseGpuYieldLease(leaseId: string): void {
    if (!this.gpuYieldLeases.delete(leaseId)) return
    if (this.gpuYieldLeases.size > 0) return

    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 前台任务已完成，自动恢复后台分析队列 GPU/AI 阶段'
    )
    const waiters = Array.from(this.gpuYieldReleaseWaiters)
    this.gpuYieldReleaseWaiters.clear()
    for (const wake of waiters) wake()

    if (
      this.computeYieldLeases.size === 0 &&
      !this.isUserPaused() &&
      !this.systemQuotaPaused &&
      !this.running &&
      !this.isProcessingLoopActive &&
      this.runningWorkspaceStack.length === 0
    ) {
      idleBackfillCoordinator.onPauseStateChanged(false, this.lastActiveWorkspaceId)
    }
  }

  private releaseComputeYieldLease(leaseId: string): void {
    if (!this.computeYieldLeases.delete(leaseId)) return
    if (this.computeYieldLeases.size > 0) return

    const savedStack = this.computeYieldSavedStack
    const deferredStartAll = this.computeYieldDeferredStartAll
    this.computeYieldSavedStack = null
    this.computeYieldDeferredStartAll = false

    if (savedStack === null || (savedStack.length === 0 && !deferredStartAll)) {
      if (
        !this.isUserPaused() &&
        !this.systemQuotaPaused &&
        !this.running &&
        !this.isProcessingLoopActive &&
        this.runningWorkspaceStack.length === 0
      ) {
        idleBackfillCoordinator.onPauseStateChanged(false, this.lastActiveWorkspaceId)
      }
      this.writeDispatcher.emitUpdate()
      return
    }

    if (this.isUserPaused() || this.systemQuotaPaused || this.running) {
      this.writeDispatcher.emitUpdate()
      return
    }

    if (!this.hasPendingItems()) {
      idleBackfillCoordinator.onPauseStateChanged(false, this.lastActiveWorkspaceId)
      this.writeDispatcher.emitUpdate()
      return
    }

    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 高优归类/聚类已完成，自动恢复后台分析队列 (savedStack=[${savedStack.join(',')}])`
    )
    if (savedStack.length > 1) {
      for (const wsId of savedStack.slice(0, -1)) {
        if (!this.runningWorkspaceStack.includes(wsId)) {
          this.runningWorkspaceStack.push(wsId)
        }
      }
    }
    const resumeTargetWsId = savedStack.length > 0 ? savedStack[savedStack.length - 1] : undefined
    void this.start(resumeTargetWsId).catch(err => {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 自动恢复后台分析队列失败:', err)
    })
  }

  /**
   * 以算力让路租约包裹高优异步任务（try/finally 保证异常或中断时必定释放并恢复队列）。
   */
  public async withComputeYieldLease<T>(
    reason: string,
    task: () => Promise<T>,
    options?: ComputeYieldLeaseOptions
  ): Promise<T> {
    const release = await this.acquireComputeYieldLease(reason, options)
    try {
      return await task()
    } finally {
      release()
    }
  }

  /** Spec §10.2 (N-1) / B6：用户主动取消任务，状态落库 failed + error='canceled_by_user' */
  public async cancelItemByUser(id: number): Promise<void> {
    return queueMutations.cancelItemByUser(this.mutationHost, id)
  }

  /** 获取 Stage 2 独立 Worker 托管桥（供调度与可观测性检查） */
  public getWorkerBridge(): WorkerOrchestratorBridge {
    return this.workerBridge
  }

  /** Wave 3b：获取薄 Worker 三段式 Stage 2→3 交接通知器（WRITE_ACK(fileFingerprint) 触发） */
  public getThinWorkerStageNotifier(): StageNotifier {
    return this.thinWorkerStageNotifier
  }

  /** 获取主进程写微事务执行器（供调度与可观测性检查） */
  public getWriteSetBatchDispatcher(): WriteSetBatchDispatcher {
    return this.writeSetBatchDispatcher
  }

  /** Stage2 S-B：获取 utilityProcess 写进程宿主（供量化验收与可观测性检查） */
  public getDbWriterProcess(): AnalysisDbWriterProcess {
    return this.dbWriterProcess
  }

  /** 将文件任务投递至独立 Stage 2 worker_threads 编排线程（B1 生产入口） */
  public enqueueToWorkerOrchestrator(items: WorkerQueueItem[]): boolean {
    return this.workerBridge.enqueue(items)
  }

  /**
   * 优雅销毁分析队列服务（应用退出前由 main/index.ts 调用，必须在关库前完成）。
   * 闭环停止循环、孤儿 watchdog、Worker 线程，同步冲刷待写微批与 FTS 并解绑配置监听。
   * 注意：退出阶段严禁通过 setImmediate 异步触发后台维护/云同步尾钩子，避免撞上已关闭 DB。
   */
  public async dispose(): Promise<void> {
    this.running = false
    this.runningWorkspaceStack = []
    this.computeYieldLeases.clear()
    this.computeYieldSavedStack = null
    this.computeYieldDeferredStartAll = false
    this.computeYieldPausePromise = null
    this.gpuYieldLeases.clear()
    this.activeGpuExecutionCount = 0
    panClusterPrecomputeScheduler.cancelAll()
    if (this.currentAbortController) {
      this.currentAbortController.abort()
      this.currentAbortController = null
    }
    for (const wake of Array.from(this.gpuYieldReleaseWaiters)) wake()
    this.gpuYieldReleaseWaiters.clear()
    for (const wake of Array.from(this.gpuDrainWaiters)) wake()
    this.gpuDrainWaiters.clear()
    const unsub = this.canonicalMaintenanceUnsubscribe
    this.canonicalMaintenanceUnsubscribe = undefined
    await disposeAnalysisQueueResources({
      orphanWatchdog: this.orphanWatchdog,
      videoSegmentBackfillWorker: this.videoSegmentBackfillWorker,
      workerBridge: this.workerBridge,
      dbWriterProcess: this.dbWriterProcess,
      writeSetBatchDispatcher: this.writeSetBatchDispatcher,
      writeDispatcher: this.writeDispatcher,
      aiServiceManager: this.aiServiceManager,
      canonicalMaintenanceUnsubscribe: unsub
    })
  }

  /**
   * 工单 06：canonical 重建计数（供设置页展示，方案 §3.10「禁止静默空召回」）。
   * UI 接入属工单 13，此处只暴露数据出口。
   */
  public getCanonicalRebuildCounts(): ReturnType<
    typeof canonicalMaintenanceService.getRebuildCounts
  > {
    return canonicalMaintenanceService.getRebuildCounts()
  }

  /**
   * 工单 06：手动触发一次 canonical 维护（「重建语义索引」入口，UI 由工单 13 接入）。
   */
  public async runCanonicalMaintenance(reason = 'manual'): Promise<void> {
    await canonicalMaintenanceService.runMaintenance(reason)
  }

  /**
   * 恢复并唤醒存在未完成 k >= 1 切片的长视频后台补全（ISS-60 / ISS-66 / Spec §2.3）
   */
  public async requeueIncompleteVideos(): Promise<number> {
    return queueMutations.requeueIncompleteVideos(this.mutationHost)
  }

  public async startVideoBackfill(
    reason = 'manual',
    options?: { byUser?: boolean }
  ): Promise<boolean> {
    if (options?.byUser) {
      const run = async () => {
        this.clearSystemQuotaPause()
        const started =
          this.videoSegmentBackfillWorker.resumeByUser() ||
          this.videoSegmentBackfillWorker.scheduleStart(reason)
        return { started, value: started }
      }
      if (!this.hasProGlobalPause()) return (await run()).value
      const gate = await idleBackfillCoordinator.runWithGlobalResume(
        'video_backfill',
        this.lastActiveWorkspaceId,
        run
      )
      return gate.resumed ? Boolean(gate.value) : false
    }
    if (this.isUserPaused() || this.systemQuotaPaused) return false
    return this.videoSegmentBackfillWorker.scheduleStart(reason)
  }

  public async pauseVideoBackfill(): Promise<void> {
    if (this.hasProGlobalPause()) {
      await idleBackfillCoordinator.requestGlobalPause('video_backfill', this.lastActiveWorkspaceId)
      return
    }
    await this.videoSegmentBackfillWorker.pauseByUser()
  }

  public prioritizeVideoBackfill(workspaceId: number, fileFingerprint: string): boolean {
    return this.videoSegmentBackfillWorker.prioritizeFile(workspaceId, fileFingerprint)
  }

  public async retryFailedVideoBackfill(workspaceId: number): Promise<number> {
    return this.videoSegmentBackfillWorker.retryFailedForWorkspace(workspaceId)
  }

  public async skipWorkspaceVideoBackfill(
    workspaceId: number,
    scope: 'all' | 'failed' = 'all'
  ): Promise<number> {
    const skipped = databaseService.skipWorkspacePendingVideoBackfill(workspaceId, scope)
    await this.videoSegmentBackfillWorker.onWorkspaceConfigChanged(workspaceId)
    return skipped
  }

  public async listWorkspacePendingBackfillVideos(workspaceId: number) {
    return this.videoSegmentBackfillWorker.listWorkspacePendingVideos(workspaceId)
  }

  public async notifyWorkspaceConfigChangedForBackfill(workspaceId: number): Promise<void> {
    await this.videoSegmentBackfillWorker.onWorkspaceConfigChanged(workspaceId)
  }

  getSnapshot(workspaceId?: number): AnalysisQueueSnapshot {
    return queueSnapshots.getSnapshot(this.snapshotHost, workspaceId)
  }

  public getMetaSnapshot(): ReturnType<typeof queueSnapshots.getMetaSnapshot> {
    return queueSnapshots.getMetaSnapshot(this.snapshotHost)
  }

  public getQueueStatus(workspaceId?: number): AnalysisQueueStatusSummary {
    return queueSnapshots.getQueueStatus(this.snapshotHost, workspaceId)
  }

  public getProgress(workspaceId?: number): ReturnType<typeof queueSnapshots.getProgress> {
    return queueSnapshots.getProgress(this.snapshotHost, workspaceId)
  }

  public determineIntentMode(): 'language' | null {
    return queueSnapshots.determineIntentMode(this.snapshotHost)
  }

  public hasPendingItems(): boolean {
    return queueSnapshots.hasPendingItems(this.snapshotHost)
  }

  isLocalModelBusy(): boolean {
    return queueSnapshots.isLocalModelBusy(this.snapshotHost)
  }

  notifyLocalModelBusy(): void {
    queueSnapshots.notifyLocalModelBusy(this.snapshotHost)
  }

  async checkExtensionMismatch(workspaceId: number): Promise<ExtensionMismatchItem[]> {
    return queueSnapshots.checkExtensionMismatch(workspaceId)
  }

  async batchFixExtensions(
    fixes: Array<{ fileFingerprint: string; chosenExtension: string | null }>
  ): Promise<{ success: boolean; count: number }> {
    return queueSnapshots.batchFixExtensions(fixes)
  }

  async checkAlreadyAnalyzedFiles(filePaths: string[]): Promise<any[]> {
    return queueSnapshots.checkAlreadyAnalyzedFiles(filePaths)
  }

  // 兼容原有方法名
  async checkStage4Files(filePaths: string[]): Promise<string[]> {
    return this.checkAlreadyAnalyzedFiles(filePaths)
  }
}
