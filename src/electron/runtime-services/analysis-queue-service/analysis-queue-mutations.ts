import { LogCategory, logger, isPathEqual, isSubPath } from '@firefly/shared'
import type { QueueActionScope } from '@firefly/types'
import { databaseService } from '../database/database-service'
import { idleBackfillCoordinator } from '../system/idle-backfill-coordinator'
import type {
  AnalysisQueueMutationHost,
  EnqueueIntent,
  EnqueueOptions
} from './analysis-queue-host'
import { bumpRetagEpochIfNoActiveTask } from './file-processor/stage-reuse-planner'
import type { EnqueueResult } from './queue-manager'
import type { EnqueueInput } from './types'

export function collectQueuedFingerprintsByItemId(id: number): string[] {
  const db = databaseService.db
  if (!db) return []
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT wf.file_fingerprint AS fp
         FROM analysis_queue aq
         JOIN workspace_files wf ON wf.id = aq.item_id
         WHERE aq.id = ? AND aq.item_type = 'file' AND wf.file_fingerprint IS NOT NULL`
      )
      .all(id) as Array<{ fp?: string }>
    return rows.map(r => r.fp).filter((fp): fp is string => Boolean(fp))
  } catch (error) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 按任务 ID 查询指纹失败:', error)
    return []
  }
}

export function collectQueuedFingerprintsByPath(filePath: string): string[] {
  const db = databaseService.db
  if (!db) return []
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT file_fingerprint AS fp FROM workspace_files WHERE path = ? AND file_fingerprint IS NOT NULL`
      )
      .all(filePath) as Array<{ fp?: string }>
    return rows.map(r => r.fp).filter((fp): fp is string => Boolean(fp))
  } catch (error) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 按路径查询指纹失败:', error)
    return []
  }
}

export function collectQueuedFingerprintsByDirectory(directoryPath: string): string[] {
  const db = databaseService.db
  if (!db) return []
  try {
    const prefixForward = directoryPath.replace(/[\\/]+$/, '')
    const rows = db
      .prepare(
        `SELECT DISTINCT wf.file_fingerprint AS fp
         FROM analysis_queue aq
         JOIN workspace_files wf ON wf.id = aq.item_id
         WHERE aq.item_type = 'file'
           AND wf.file_fingerprint IS NOT NULL
           AND (wf.path = ? OR wf.path LIKE ? OR wf.path LIKE ?)`
      )
      .all(directoryPath, `${prefixForward}/%`, `${prefixForward}\\%`) as Array<{ fp?: string }>
    return rows.map(r => r.fp).filter((fp): fp is string => Boolean(fp))
  } catch (error) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 按目录查询指纹失败:', error)
    return []
  }
}

export function bumpRetagEpochsIfIdle(fingerprints: ReadonlyArray<string>): void {
  const db = databaseService.db
  if (!db || fingerprints.length === 0) return
  for (const fp of new Set(fingerprints)) {
    bumpRetagEpochIfNoActiveTask(db, fp)
  }
}

async function scheduleAfterEnqueue(
  host: AnalysisQueueMutationHost,
  result: EnqueueResult,
  intent: EnqueueIntent,
  startPauseEpoch: number
): Promise<void> {
  const hasNew = result.addedCount > 0
  const hasAny = hasNew || result.updatedCount > 0
  const coord = idleBackfillCoordinator as any
  const { pauseEpochChanged, isUserWake, blockedByPause } =
    typeof coord?.evaluateEnqueueDisposition === 'function'
      ? coord.evaluateEnqueueDisposition(intent, hasNew, hasAny, startPauseEpoch)
      : {
          pauseEpochChanged: false,
          isUserWake: (intent === 'user' && hasAny) || (intent === 'user_new_file' && hasNew),
          blockedByPause: false
        }
  if (hasAny) {
    host.getBatchPlanSession().clear()
    if (!blockedByPause && !pauseEpochChanged) host.getVideoSegmentBackfillWorker().requestYield()
    host.wakeVisualBreakerWaiter()
  }
  if (!host.isInitialized()) return
  const enqueuedWsIds = result.enqueuedWorkspaceIds ?? []
  const currentWs =
    typeof databaseService.getCurrentWorkspaceDirectory === 'function'
      ? await databaseService.getCurrentWorkspaceDirectory()
      : null
  const targetWsId =
    currentWs?.id != null && enqueuedWsIds.includes(currentWs.id) ? currentWs.id : undefined
  if (pauseEpochChanged) {
    idleBackfillCoordinator.scheduleOnMainQueueIdle(
      targetWsId ?? enqueuedWsIds[0] ?? null,
      'main_queue_idle'
    )
    return
  }
  if (blockedByPause) return
  // @pitfall: user / user_new_file 仅传 clearGlobalUserPause: true + byUser: false，严禁借道 byUser: true 击穿 systemQuotaPaused
  const startOpts = isUserWake ? { clearGlobalUserPause: true, byUser: false } : undefined
  if (targetWsId != null) {
    void (startOpts ? host.start(targetWsId, startOpts) : host.start(targetWsId))
    return
  }
  if (!host.isProcessingLoopActive()) {
    void (startOpts ? host.start(undefined, startOpts) : host.start())
    return
  }
  for (const wsId of enqueuedWsIds) host.enqueueWorkspaceInBackground(wsId)
}

export async function addItems(
  host: AnalysisQueueMutationHost,
  inputs: EnqueueInput[],
  forceReanalyze = false,
  options?: EnqueueOptions
): Promise<EnqueueResult> {
  const startPauseEpoch = (idleBackfillCoordinator as any).getPauseEpoch?.() ?? 0
  await host.ensureInitialized()
  const result = await host.getQueueManager().addItems(inputs, forceReanalyze)
  await scheduleAfterEnqueue(host, result, options?.intent ?? 'internal', startPauseEpoch)
  return result
}

export async function addItemsResolved(
  host: AnalysisQueueMutationHost,
  inputs: EnqueueInput[],
  forceReanalyze = false,
  options?: EnqueueOptions
): Promise<EnqueueResult> {
  const startPauseEpoch = (idleBackfillCoordinator as any).getPauseEpoch?.() ?? 0
  await host.ensureInitialized()
  const result = await host.getQueueManager().addItemsResolved(inputs, forceReanalyze)
  await scheduleAfterEnqueue(host, result, options?.intent ?? 'internal', startPauseEpoch)
  return result
}

export async function deleteItem(host: AnalysisQueueMutationHost, id: number): Promise<void> {
  await host.ensureInitialized()
  const affectedFps = collectQueuedFingerprintsByItemId(id)
  const queueManager = host.getQueueManager()
  const targetItem = queueManager.getSnapshot().items.find(i => i.id === id)
  const targetWsId = targetItem?.workspaceId
  host.getBatchPlanSession().invalidateItem(id)
  const warmingUpWorkspaceId = host.getWarmingUpWorkspaceId()
  const isWarmupHit =
    warmingUpWorkspaceId !== null && targetWsId != null && warmingUpWorkspaceId === targetWsId
  if (host.getCurrent()?.id === id || isWarmupHit) {
    host.triggerAbort('drain')
  }
  host.getWorkerBridge().cancelItem(id, false)
  queueManager.deleteItem(id)
  bumpRetagEpochsIfIdle(affectedFps)
}

export async function deleteItemByPath(
  host: AnalysisQueueMutationHost,
  filePath: string
): Promise<void> {
  await host.ensureInitialized()
  const affectedFps = collectQueuedFingerprintsByPath(filePath)
  const queueManager = host.getQueueManager()
  const matchedItems = queueManager
    .getSnapshot()
    .items.filter(i => i.path && isPathEqual(i.path, filePath))
  const batchPlanSession = host.getBatchPlanSession()
  for (const m of matchedItems) {
    batchPlanSession.invalidateItem(m.id)
  }
  const warmingUpWorkspaceId = host.getWarmingUpWorkspaceId()
  const isWarmupHit =
    warmingUpWorkspaceId !== null && matchedItems.some(m => m.workspaceId === warmingUpWorkspaceId)
  const current = host.getCurrent()
  if ((current?.path && isPathEqual(current.path, filePath)) || isWarmupHit) {
    host.triggerAbort('drain')
  }
  await host.getVideoSegmentBackfillWorker().abortAndWaitCurrent(filePath)
  queueManager.deleteItemByPath(filePath)
  bumpRetagEpochsIfIdle(affectedFps)
}

export async function deleteItemsByDirectory(
  host: AnalysisQueueMutationHost,
  directoryPath: string
): Promise<void> {
  await host.ensureInitialized()
  const affectedFps = collectQueuedFingerprintsByDirectory(directoryPath)
  const queueManager = host.getQueueManager()
  const matchedItems = queueManager
    .getSnapshot()
    .items.filter(
      i => i.path && (isPathEqual(i.path, directoryPath) || isSubPath(directoryPath, i.path))
    )
  host.getBatchPlanSession().invalidateItems(matchedItems.map(m => m.id))
  const warmingUpWorkspaceId = host.getWarmingUpWorkspaceId()
  const isWarmupHit =
    warmingUpWorkspaceId !== null && matchedItems.some(m => m.workspaceId === warmingUpWorkspaceId)
  const current = host.getCurrent()
  if (
    (current?.path &&
      (isPathEqual(current.path, directoryPath) || isSubPath(directoryPath, current.path))) ||
    isWarmupHit
  ) {
    host.triggerAbort('drain')
  }
  // Spec §2.3：删除工作目录前中止并等待在途视频补全切片释放文件句柄，防 Windows EBUSY
  await host.getVideoSegmentBackfillWorker().abortAndWaitCurrent(directoryPath)

  queueManager.deleteItemsByDirectory(directoryPath)
  bumpRetagEpochsIfIdle(affectedFps)
}

/**
 * 中止并移除属于指定工作目录的全部队列任务（含正在处理的当前任务）。
 *
 * 与 `deleteItemsByDirectory` 的区别：后者只摘掉排队中的条目，对「正在处理」的
 * 任务不发声，而这个任务往往正握着 `.VirtualDirectory/.thumbnail` 的写入句柄。
 * 删除工作目录前必须先调用本方法，否则随后的 `fs.rm` 会撞 EBUSY，
 * 或者刚删掉就被在途的缩略图任务重新创建出来。
 */
export async function abortAndDeleteItemsByDirectory(
  host: AnalysisQueueMutationHost,
  directoryPath: string
): Promise<void> {
  await host.ensureInitialized()
  const affectedFps = collectQueuedFingerprintsByDirectory(directoryPath)

  const belongsToDirectory = (filePath?: string): boolean => {
    if (!filePath) return false
    return isPathEqual(filePath, directoryPath) || isSubPath(directoryPath, filePath)
  }

  const queueManager = host.getQueueManager()
  const matchedItems = queueManager.getSnapshot().items.filter(i => belongsToDirectory(i.path))
  host.getBatchPlanSession().invalidateItems(matchedItems.map(m => m.id))
  const warmingUpWorkspaceId = host.getWarmingUpWorkspaceId()
  const isWarmupHit =
    warmingUpWorkspaceId !== null && matchedItems.some(m => m.workspaceId === warmingUpWorkspaceId)

  const current = host.getCurrent()
  const shouldAbortDirectoryTask =
    (current && belongsToDirectory(current.path)) ||
    host.getOrchestratorWorker().hasActiveItemMatching(belongsToDirectory) ||
    isWarmupHit
  if (shouldAbortDirectoryTask) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 删除工作目录前中止在途任务，释放 .VirtualDirectory 句柄:',
      current?.path || directoryPath
    )
    host.triggerAbort('drain')
  }

  // Spec §2.3：删除工作目录前中止并等待在途视频补全切片释放文件句柄，防 Windows EBUSY
  await host.getVideoSegmentBackfillWorker().abortAndWaitCurrent(directoryPath)

  queueManager.deleteItemsByDirectory(directoryPath)
  bumpRetagEpochsIfIdle(affectedFps)
}

export async function clearPending(
  host: AnalysisQueueMutationHost,
  scope?: QueueActionScope
): Promise<void> {
  await host.ensureInitialized()
  const wasRunning = host.isRunning()
  const targetWsId =
    scope?.workspaceId != null && Number.isFinite(Number(scope.workspaceId))
      ? Number(scope.workspaceId)
      : undefined
  const statusScope = scope?.statusScope
  const db = databaseService.db
  let pendingFps: string[] = []
  if (db) {
    try {
      const sql =
        targetWsId !== undefined
          ? `SELECT DISTINCT wf.file_fingerprint AS fp
             FROM analysis_queue aq
             JOIN workspace_files wf ON wf.id = aq.item_id
             WHERE aq.item_type = 'file'
               AND aq.status = 'pending'
               AND wf.workspace_id = ?
               AND wf.file_fingerprint IS NOT NULL`
          : `SELECT DISTINCT wf.file_fingerprint AS fp
             FROM analysis_queue aq
             JOIN workspace_files wf ON wf.id = aq.item_id
             WHERE aq.item_type = 'file'
               AND aq.status = 'pending'
               AND wf.file_fingerprint IS NOT NULL`
      const rows = (
        targetWsId !== undefined ? db.prepare(sql).all(targetWsId) : db.prepare(sql).all()
      ) as Array<{ fp?: string }>
      pendingFps = rows.map(r => r.fp).filter((fp): fp is string => Boolean(fp))
    } catch (error) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 清理待处理任务前查询指纹失败:', error)
    }
  }
  const removedIds = host.getQueueManager().clearPending(scope)
  if (targetWsId === undefined && (!statusScope || statusScope === 'all')) {
    host.getBatchPlanSession().clear()
    if (host.hasAbortController() || host.getWarmingUpWorkspaceId() !== null) {
      host.triggerAbort('drain')
    }
  } else {
    if (removedIds.length > 0) {
      host.getBatchPlanSession().invalidateItems(removedIds)
    }
    const touchesAnalyzing = !statusScope || statusScope === 'all' || statusScope === 'analyzing'
    const currentWsHit =
      targetWsId === undefined
        ? host.hasAbortController()
        : host.getCurrent()?.workspaceId === targetWsId
    const warmupWsHit =
      targetWsId === undefined
        ? host.getWarmingUpWorkspaceId() !== null
        : host.getWarmingUpWorkspaceId() === targetWsId
    if (touchesAnalyzing && (currentWsHit || warmupWsHit)) {
      host.triggerAbort('drain')
    }
  }
  bumpRetagEpochsIfIdle(pendingFps)
  if (wasRunning && !host.isRunning() && host.isInitialized()) {
    void host.start()
  }
}

export async function cancelUnmatchedTasks(
  host: AnalysisQueueMutationHost,
  workspaceId: number,
  allowedExtensions: string[] | null | undefined,
  directoryPrefix?: string
): Promise<{ cancelledCount: number }> {
  await host.ensureInitialized()
  const queueManager = host.getQueueManager()
  const beforeItems = queueManager.getSnapshot(undefined, workspaceId).items
  const result = queueManager.cancelUnmatchedTasks(workspaceId, allowedExtensions, directoryPrefix)
  if (result.cancelledCount > 0) {
    const afterIds = new Set(queueManager.getSnapshot(undefined, workspaceId).items.map(i => i.id))
    const removedIds: number[] = []
    const removedFps: string[] = []
    const db = databaseService.db
    for (const item of beforeItems) {
      if (!afterIds.has(item.id)) {
        removedIds.push(item.id)
        if (db && item.path) {
          const fp = databaseService.getFileFingerprintByPath(item.path)
          if (fp) removedFps.push(fp)
        }
      }
    }
    host.getBatchPlanSession().invalidateItems(removedIds)
    const current = host.getCurrent()
    const activeHit =
      (current && removedIds.includes(current.id)) || host.getWarmingUpWorkspaceId() === workspaceId
    if (activeHit) {
      host.triggerAbort('drain')
    }
    bumpRetagEpochsIfIdle(removedFps)
  }
  return result
}

export async function clearAll(
  host: AnalysisQueueMutationHost,
  scope?: QueueActionScope
): Promise<void> {
  await host.ensureInitialized()
  const wasRunning = host.isRunning()
  const targetWsId =
    scope?.workspaceId != null && Number.isFinite(Number(scope.workspaceId))
      ? Number(scope.workspaceId)
      : undefined
  const statusScope = scope?.statusScope
  const db = databaseService.db
  let allFps: string[] = []
  if (db) {
    try {
      const sql =
        targetWsId !== undefined
          ? `SELECT DISTINCT wf.file_fingerprint AS fp
             FROM analysis_queue aq
             JOIN workspace_files wf ON wf.id = aq.item_id
             WHERE aq.item_type = 'file'
               AND wf.workspace_id = ?
               AND wf.file_fingerprint IS NOT NULL`
          : `SELECT DISTINCT wf.file_fingerprint AS fp
             FROM analysis_queue aq
             JOIN workspace_files wf ON wf.id = aq.item_id
             WHERE aq.item_type = 'file'
               AND wf.file_fingerprint IS NOT NULL`
      const rows = (
        targetWsId !== undefined ? db.prepare(sql).all(targetWsId) : db.prepare(sql).all()
      ) as Array<{ fp?: string }>
      allFps = rows.map(r => r.fp).filter((fp): fp is string => Boolean(fp))
    } catch (error) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 清空队列前查询指纹失败:', error)
    }
  }
  const removedIds = host.getQueueManager().clearAll(scope)
  if (targetWsId === undefined && (!statusScope || statusScope === 'all')) {
    host.getBatchPlanSession().clear()
    if (host.hasAbortController() || host.getWarmingUpWorkspaceId() !== null) {
      host.triggerAbort('drain')
    }
  } else {
    if (removedIds.length > 0) {
      host.getBatchPlanSession().invalidateItems(removedIds)
    }
    const touchesAnalyzing = !statusScope || statusScope === 'all' || statusScope === 'analyzing'
    const currentWsHit =
      targetWsId === undefined
        ? host.hasAbortController()
        : host.getCurrent()?.workspaceId === targetWsId
    const warmupWsHit =
      targetWsId === undefined
        ? host.getWarmingUpWorkspaceId() !== null
        : host.getWarmingUpWorkspaceId() === targetWsId
    if (touchesAnalyzing && (currentWsHit || warmupWsHit)) {
      host.triggerAbort('drain')
    }
  }
  bumpRetagEpochsIfIdle(allFps)
  if (wasRunning && !host.isRunning() && host.isInitialized()) {
    void host.start()
  }
}

export async function retryFailed(
  host: AnalysisQueueMutationHost,
  scope?: QueueActionScope
): Promise<void> {
  await host.ensureInitialized()
  const retriedIds = host.getQueueManager().retryFailed(scope)
  if (scope?.workspaceId != null) {
    if (retriedIds.length > 0) {
      host.getBatchPlanSession().invalidateItems(retriedIds)
    }
  } else {
    host.getBatchPlanSession().clear()
  }
  if (!host.isRunning() && host.isInitialized()) {
    void host.start()
  }
}

/** Spec §10.2 (N-1) / B6：用户主动取消任务，状态落库 failed + error='canceled_by_user' */
export async function cancelItemByUser(host: AnalysisQueueMutationHost, id: number): Promise<void> {
  await host.ensureInitialized()
  const affectedFps = collectQueuedFingerprintsByItemId(id)
  const targetWsId = host
    .getQueueManager()
    .getSnapshot()
    .items.find(i => i.id === id)?.workspaceId
  host.getBatchPlanSession().invalidateItem(id)
  const warmingUpWorkspaceId = host.getWarmingUpWorkspaceId()
  const isWarmupHit =
    warmingUpWorkspaceId !== null && targetWsId != null && warmingUpWorkspaceId === targetWsId
  if (host.getCurrent()?.id === id || isWarmupHit) {
    host.triggerAbort('drain')
  }
  host.getWorkerBridge().cancelItem(id, true)
  host.getWriteDispatcher().updateItemStatus(id, 'failed', 0, 'canceled_by_user')
  bumpRetagEpochsIfIdle(affectedFps)
}

/**
 * 恢复并唤醒存在未完成 k >= 1 切片的长视频后台补全（ISS-60 / ISS-66 / Spec §2.3）：
 * 废弃原 addItems(inputs, true) 整文件回灌主队列，改为纯 Stage 2 独立单切片后台回填，0 次多余 LLM。
 */
export async function requeueIncompleteVideos(host: AnalysisQueueMutationHost): Promise<number> {
  databaseService.resetDanglingVideoSegmentsOnStartup()
  try {
    const { workspaceRuntimeContextService } =
      await import('../system/workspace-runtime-context-service')
    await workspaceRuntimeContextService.refresh('requeue_incomplete_videos')
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      '[AnalysisQueue] 唤醒待补视频前刷新运行时上下文失败:',
      err
    )
  }
  const worker = host.getVideoSegmentBackfillWorker()
  const next = await worker.pickNextEligibleSegment()
  const count = next?.pendingVideoCount ?? 0
  if (count > 0) {
    worker.scheduleStart('requeue_api')
  }
  return count
}
