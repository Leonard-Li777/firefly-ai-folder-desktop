import type { AnalysisQueueSnapshot } from '@firefly/types'
import { AIServiceStatus } from '@firefly/types'
import { t } from '@app/languages'
import { LogCategory, logger } from '@firefly/shared'
import { ConfigOrchestrator } from '@app/electron/config/config-orchestrator'
import { isAiStageEnabled } from '@app/electron/config/analysis-mode'
import { databaseService } from '../database/database-service'
import type {
  AnalysisQueueSnapshotHost,
  AnalysisQueueStatusSummary
} from './analysis-queue-host'
import {
  checkExtensionMismatchFiles,
  batchFixFileExtensions,
  checkAlreadyAnalyzedFilesByPaths,
  type ExtensionMismatchItem
} from './extension-and-precheck-helpers'
import { pickNextPending } from './queue-manager'
import { visualTaggerCoordinator } from './visual-tagger-coordinator'

/**
 * 视觉槽恢复（generation 递增）后执行解封、限速重投、恢复视频补全并唤醒挂起主循环
 */
export function applyVisualTaggerGenerationRecovery(
  host: AnalysisQueueSnapshotHost,
  encoderId: number,
  generation: number,
  opts?: { includeNeedsAppUpdate?: boolean; limit?: number }
): { requeuedQueueCount: number; requeuedSegmentCount: number } {
  visualTaggerCoordinator.resetBreakerForGeneration(generation)
  const requeued = databaseService.requeueEligibleFailedItemsTx({
    activeEncoderId: encoderId,
    currentGeneration: generation,
    limit: opts?.limit ?? 50,
    includeNeedsAppUpdate: opts?.includeNeedsAppUpdate
  })
  const queueManager = host.getQueueManager()
  if (requeued.requeuedQueueCount > 0 && queueManager) {
    // 确保 DB 重投状态先刷入内存队列快照后再恢复后台补全与唤醒主循环，防读取陈旧 pendingItems
    void Promise.resolve(queueManager.loadFromDB()).finally(() => {
      host.getVideoSegmentBackfillWorker().resumeFromVisualBreaker()
      host.wakeVisualBreakerWaiter()
      host.getWriteDispatcher().emitUpdate()
    })
    return requeued
  }
  host.getVideoSegmentBackfillWorker().resumeFromVisualBreaker()
  host.wakeVisualBreakerWaiter()
  host.getWriteDispatcher().emitUpdate()
  return requeued
}

/**
 * 视觉打标可观测状态（只读）：E2E 探针与单测共用同一取值面。
 * 每个字段都来自既有 API / SQL，严禁新建平行状态（Ticket 11 §3）。
 */
export function getVisualTaggerProbeState(): {
  breaker: {
    tripped: boolean
    generation: number
    consecutiveAssetFailures: number
    trippedEncoderId: number | null
    threshold: number
  }
  queue: { pendingAnalysisCount: number; analyzingCount: number; totalRetryCount: number }
  reconcile: { nextRetryAt: number | null }
  lastFailure: { code: string; encoderId: number | null; generation: number | null } | null
} {
  const snapshot = visualTaggerCoordinator.getBreakerSnapshot()
  const breaker = {
    tripped: snapshot.tripped,
    generation: snapshot.generation,
    consecutiveAssetFailures: snapshot.consecutiveAssetFailures,
    trippedEncoderId: snapshot.trippedEncoderId ?? null,
    threshold: snapshot.threshold
  }

  let queue = { pendingAnalysisCount: 0, analyzingCount: 0, totalRetryCount: 0 }
  let lastFailure: { code: string; encoderId: number | null; generation: number | null } | null =
    null

  const db = databaseService.db
  if (db) {
    try {
      const aggregate = db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
             SUM(CASE WHEN status = 'analyzing' THEN 1 ELSE 0 END) AS analyzingCount,
             COALESCE(SUM(retry_count), 0) AS totalRetryCount
           FROM analysis_queue`
        )
        .get() as {
        pendingCount: number | null
        analyzingCount: number | null
        totalRetryCount: number | null
      }
      queue = {
        pendingAnalysisCount: aggregate?.pendingCount ?? 0,
        analyzingCount: aggregate?.analyzingCount ?? 0,
        totalRetryCount: aggregate?.totalRetryCount ?? 0
      }

      const failure = db
        .prepare(
          `SELECT failure_code AS code,
                  failure_encoder_id AS encoderId,
                  failure_generation AS generation
           FROM analysis_queue
           WHERE failure_code IS NOT NULL
           ORDER BY updated_at DESC
           LIMIT 1`
        )
        .get() as
        | { code: string; encoderId: number | null; generation: number | null }
        | undefined
      lastFailure = failure ?? null
    } catch (error) {
      // 探针不得静默降级：失败必须显式上报，字段回落零值由调用方判定
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 视觉探针读取队列快照失败:', error)
    }
  }

  return {
    breaker,
    queue,
    reconcile: { nextRetryAt: visualTaggerCoordinator.getNextVisualReconcileRetryAt() },
    lastFailure
  }
}

export function getSnapshot(
  host: AnalysisQueueSnapshotHost,
  workspaceId?: number
): AnalysisQueueSnapshot {
  const queueManager = host.getQueueManager()
  if (!queueManager) {
    return {
      items: [],
      running: false,
      currentItemId: undefined,
      activeRunningWorkspaceId: undefined,
      runningWorkspaceStack: []
    }
  }
  const runningWorkspaceStack = host.getRunningWorkspaceStack()
  const activeRunningWorkspaceId =
    runningWorkspaceStack.length > 0
      ? runningWorkspaceStack[runningWorkspaceStack.length - 1]
      : undefined

  const current = host.getCurrent()
  const currentAnalyzingItem =
    current && current.status === 'analyzing' ? { ...current } : undefined

  const snapshot = queueManager.getSnapshot(current?.id, workspaceId)
  const running = host.isRunning()
  const isWorkspaceRunning =
    workspaceId !== undefined && workspaceId !== null
      ? String(activeRunningWorkspaceId) === String(workspaceId)
      : running

  // 全局队列状态：运行中 / 已暂停（未运行但有排队任务）/ 空闲
  const hasQueuedWork = snapshot.items.some(i => i.status === 'pending' || i.status === 'analyzing')
  const queueStatus: 'idle' | 'running' | 'paused' =
    running || runningWorkspaceStack.length > 0 ? 'running' : hasQueuedWork ? 'paused' : 'idle'

  const lifecyclePhase = host.getLifecyclePhase()
  const warmupHintCode = host.getWarmupHintCode()

  return {
    ...snapshot,
    items: snapshot.items,
    running: isWorkspaceRunning,
    activeRunningWorkspaceId,
    runningWorkspaceStack: runningWorkspaceStack.slice(),
    currentAnalyzingItem,
    status: queueStatus,
    lifecyclePhase,
    ...(lifecyclePhase === 'warming_up' && warmupHintCode ? { warmupHintCode } : {}),
    videoBackfill: host.getVideoSegmentBackfillWorker().getSnapshot()
  }
}

/**
 * 轻量 O(1) 控制面元数据快照（供 delta 帧使用，零 queue.slice() 拷贝）
 */
export function getMetaSnapshot(host: AnalysisQueueSnapshotHost) {
  const runningWorkspaceStack = host.getRunningWorkspaceStack()
  const activeRunningWorkspaceId =
    runningWorkspaceStack.length > 0
      ? runningWorkspaceStack[runningWorkspaceStack.length - 1]
      : null
  const current = host.getCurrent()
  const currentAnalyzingItem = current && current.status === 'analyzing' ? { ...current } : null
  const running = host.isRunning()
  const queueManager = host.getQueueManager()
  const queueStatus: 'idle' | 'running' | 'paused' =
    running || runningWorkspaceStack.length > 0
      ? 'running'
      : queueManager &&
          queueManager.getQueue().some(i => i.status === 'pending' || i.status === 'analyzing')
        ? 'paused'
        : 'idle'

  const lifecyclePhase = host.getLifecyclePhase()
  const warmupHintCode = host.getWarmupHintCode()

  return {
    running,
    status: queueStatus,
    activeRunningWorkspaceId,
    runningWorkspaceStack: runningWorkspaceStack.slice(),
    currentItemId: currentAnalyzingItem?.id ?? null,
    currentAnalyzingItem,
    lifecyclePhase,
    warmupHintCode: lifecyclePhase === 'warming_up' && warmupHintCode ? warmupHintCode : null,
    videoBackfill: host.getVideoSegmentBackfillWorker().getSnapshot()
  }
}

/**
 * 获取分析队列简要状态（供对外 HTTP API 及状态监测使用）
 */
export function getQueueStatus(
  host: AnalysisQueueSnapshotHost,
  workspaceId?: number
): AnalysisQueueStatusSummary {
  const snapshot = host.getSnapshot(workspaceId)
  const items = snapshot.items || []
  const pendingItems = items.filter(i => i.status === 'pending')
  const analyzingItem = snapshot.currentAnalyzingItem || items.find(i => i.status === 'analyzing')
  const completedItems = items.filter(i => i.status === 'completed')
  const failedItems = items.filter(i => i.status === 'failed')

  const queueLength = pendingItems.length + (analyzingItem ? 1 : 0)
  const systemIdle = !snapshot.running && queueLength === 0

  return {
    systemIdle,
    queueLength,
    currentProcessingFile: analyzingItem?.path || null,
    total: items.length,
    pending: pendingItems.length,
    processing: analyzingItem ? 1 : 0,
    completed: completedItems.length,
    failed: failedItems.length
  }
}

/**
 * 获取分析总体进度（供对外 HTTP API 及状态监测使用）
 */
export function getProgress(
  host: AnalysisQueueSnapshotHost,
  workspaceId?: number
): {
  isIdle: boolean
  percentage: number
  analysis: {
    status: 'idle' | 'processing' | 'paused'
    progressPercentage: number
  }
  organizePage: {
    status: 'idle' | 'processing'
    progressPercentage: number
  }
} {
  const queueStatus = host.getQueueStatus(workspaceId)
  const snapshot = host.getSnapshot(workspaceId)
  const items = snapshot.items || []
  const total = items.length

  let progressPercentage = 100
  if (total > 0) {
    const analyzingItem = snapshot.currentAnalyzingItem || items.find(i => i.status === 'analyzing')
    const doneCount = queueStatus.completed + queueStatus.failed
    const partial = analyzingItem ? (analyzingItem.progress || 0) / 100 : 0
    progressPercentage = Number(
      Math.min(100, Math.max(0, ((doneCount + partial) / total) * 100)).toFixed(1)
    )
  }

  const analysisStatus: 'idle' | 'processing' | 'paused' =
    snapshot.status === 'running' || queueStatus.processing > 0
      ? 'processing'
      : snapshot.status === 'paused'
        ? 'paused'
        : 'idle'

  return {
    isIdle: queueStatus.systemIdle,
    percentage: progressPercentage,
    analysis: {
      status: analysisStatus,
      progressPercentage
    },
    organizePage: {
      status: 'idle',
      progressPercentage: 0
    }
  }
}

/**
 * 推导当前队列意图模式：
 * - 队列中有待办任务时，按 pickNextPending 判定首选任务模式：
 *   - 若首选为普通分析且启用 AI 阶段（quick_name/full），返回 'language'；标准分析模式无需语言模型，返回 null
 * - 队列为空时：
 *   - 仅在启用 AI 阶段时预置 'language'，标准分析模式返回 null
 */
export function determineIntentMode(host: AnalysisQueueSnapshotHost): 'language' | null {
  const queueManager = host.getQueueManager()
  if (!queueManager) {
    return isAiStageEnabled() ? 'language' : null
  }
  const snapshot = queueManager.getSnapshot()
  const next = snapshot?.items ? pickNextPending(snapshot.items) : undefined
  if (next?.taskType === 'analysis') {
    return isAiStageEnabled() ? 'language' : null
  }
  return isAiStageEnabled() ? 'language' : null
}

/**
 * 检测队列中是否存在待处理的任务（pending / analyzing）。
 *
 * `analyzing` 必须计入：canonical 回填以此判断「队列忙碌即暂停」，
 * 若只认 pending，正在跑的分析（且恰好暂无 pending）期间回填会与本地模型抢同一路嵌入。
 */
export function hasPendingItems(host: AnalysisQueueSnapshotHost): boolean {
  const queueManager = host.getQueueManager()
  if (!queueManager) {
    return false
  }
  const snapshot = queueManager.getSnapshot()
  return (
    Array.isArray(snapshot?.items) &&
    snapshot.items.some(i => i.status === 'pending' || i.status === 'analyzing')
  )
}

/**
 * 检测本地模型当前是否正忙（已有请求在进行中）
 * 云端模型不限制并发；本地模型无法同时负载多个请求，需拒绝新的 AI 请求
 * @returns true 表示本地模型正忙，应拒绝本次请求
 */
export function isLocalModelBusy(host: AnalysisQueueSnapshotHost): boolean {
  try {
    // 云端模型不限制
    const mode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    if (mode === 'cloud') return false

    // 分析队列正在运行（本地模型正被队列占用）
    if (host.isRunning() || host.isProcessingLoopActive()) return true

    // AI 服务正在处理请求
    const aiService = host.getAiService()
    if (aiService && aiService.getServiceStatus() === AIServiceStatus.PROCESSING) {
      return true
    }

    return false
  } catch (error) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 检测本地模型忙碌状态失败:', error)
    return false
  }
}

/**
 * 通知前端：本地模型正忙，请停止当前 AI 工作后再请求
 */
export function notifyLocalModelBusy(host: AnalysisQueueSnapshotHost): void {
  void host
    .getWriteDispatcher()
    .notifyFrontend(
      'warning',
      t('当前AI已经在工作中，如：分析队列，请停止后再请求'),
      false,
      'local-model-busy',
      5000
    )
}

/**
 * 检查扩展名不匹配的文件
 * 查询工作区中 file_group.extensions 不包含 files.extension 的文件列表
 */
export async function checkExtensionMismatch(
  workspaceId: number
): Promise<ExtensionMismatchItem[]> {
  return checkExtensionMismatchFiles(workspaceId)
}

/**
 * 批量修正扩展名
 * @param fixes 包含文件指纹和选择的扩展名（null 表示不更名）
 */
export async function batchFixExtensions(
  fixes: Array<{ fileFingerprint: string; chosenExtension: string | null }>
): Promise<{ success: boolean; count: number }> {
  return batchFixFileExtensions(fixes)
}

/**
 * 检查指定文件的分析状态，供前端弹窗提示用户。
 * 按「相对当前模式的完成程度」分为 `analyzed` | `insufficient`。
 */
export async function checkAlreadyAnalyzedFiles(filePaths: string[]): Promise<any[]> {
  return checkAlreadyAnalyzedFilesByPaths(filePaths)
}

// 兼容原有方法名
export async function checkStage4Files(filePaths: string[]): Promise<string[]> {
  return checkAlreadyAnalyzedFiles(filePaths)
}
