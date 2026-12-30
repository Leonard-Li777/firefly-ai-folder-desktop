import { ipcMain } from 'electron'
import type { QueueActionScope } from '@firefly/types'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { logger, LogCategory } from '@firefly/shared'
import { registerSafeIpcHandler } from './safe-ipc-handler'

/**
 * 渲染进程可声明的 canonical 重建来源白名单。
 *
 * `reason` 会进入 `logger.info` 与设置页「最近一次重建：{reason}」文案，
 * 属渲染进程可控字符串，必须先收敛再落日志/上屏（防换行注入与任意文案）。
 * 服务内部的自动来源（`startup` / `AI_EMBEDDING_PROFILE:...`）不经此 IPC，不受此限。
 */
const CANONICAL_MAINTENANCE_REASONS = new Set(['settings_manual', 'manual'])

export function registerAnalysisQueueIPCHandlers() {
  ipcMain.handle('analysis-queue/get', async (event, workspaceId?: number) => {
    return analysisQueueService.getSnapshot(workspaceId)
  })
  registerSafeIpcHandler(
    'analysis-queue/add',
    async (
      event,
      items: { path: string; name: string; size: number; type: string }[],
      forceReanalyze?: boolean
    ) => {
      try {
        return await analysisQueueService.addItems(items, !!forceReanalyze, { intent: 'user' })
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 添加分析队列项目失败:', error)
        throw error
      }
    }
  )
  registerSafeIpcHandler(
    'analysis-queue/add-resolve',
    async (
      event,
      items: { path: string; name: string; size: number; type: string }[],
      forceReanalyze?: boolean
    ) => {
      try {
        return await analysisQueueService.addItemsResolved(items, !!forceReanalyze, {
          intent: 'user'
        })
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 添加解析分析队列项目失败:', error)
        throw error
      }
    }
  )
  registerSafeIpcHandler(
    'analysis-queue/retry-failed',
    async (_event, scope?: QueueActionScope) => {
      try {
        await analysisQueueService.retryFailed(scope)
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 重试失败队列项目失败:', error)
        throw error
      }
    }
  )
  registerSafeIpcHandler(
    'analysis-queue/clear-pending',
    async (_event, scope?: QueueActionScope) => {
      try {
        await analysisQueueService.clearPending(scope)
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 清空待处理队列失败:', error)
        throw error
      }
    }
  )
  registerSafeIpcHandler('analysis-queue/clear-all', async (_event, scope?: QueueActionScope) => {
    try {
      await analysisQueueService.clearAll(scope)
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 清空全部队列失败:', error)
      throw error
    }
  })
  registerSafeIpcHandler('analysis-queue/delete-item', async (event, id: number) => {
    try {
      await analysisQueueService.deleteItem(id)
    } catch (error) {
      logger.error(LogCategory.MAIN, `[IPC] 删除队列项目失败: ${id}`, error)
      throw error
    }
  })
  // Spec §10.2 (N-1) / B6：用户主动取消任务，状态落库 failed + error='canceled_by_user'
  registerSafeIpcHandler('analysis-queue/cancel-item', async (_event, id: number) => {
    try {
      await analysisQueueService.cancelItemByUser(id)
    } catch (error) {
      logger.error(LogCategory.MAIN, `[IPC] 取消队列项目失败: ${id}`, error)
      throw error
    }
  })
  registerSafeIpcHandler('analysis-queue/start', async (event, workspaceId?: number) => {
    try {
      await analysisQueueService.start(workspaceId, { byUser: true })
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 启动分析队列失败:', error)
      throw error
    }
  })
  registerSafeIpcHandler('analysis-queue/pause', async (event, workspaceId?: number) => {
    try {
      await analysisQueueService.pause(workspaceId, { byUser: true })
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 暂停分析队列失败:', error)
      throw error
    }
  })

  // Spec §8.1 / B7：前端交互让路协议（YIELD_FOR_UI / RESUME 双端联动）
  ipcMain.on('analysis:yield-for-ui', (_event, timeoutMs?: number) => {
    const safeTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.min(timeoutMs, 10_000)
        : 2000
    analysisQueueService.yieldForUi(safeTimeout)
  })
  ipcMain.on('analysis:resume-from-ui', () => {
    analysisQueueService.resumeFromUi()
  })

  ipcMain.handle('analysis-queue/check-extension-mismatch', async (event, workspaceId: number) => {
    try {
      return await analysisQueueService.checkExtensionMismatch(workspaceId)
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 检查扩展名不匹配失败:', error)
      throw error
    }
  })

  registerSafeIpcHandler(
    'analysis-queue/batch-fix-extensions',
    async (event, fixes: Array<{ fileFingerprint: string; chosenExtension: string | null }>) => {
      try {
        return await analysisQueueService.batchFixExtensions(fixes)
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 批量修正扩展名失败:', error)
        throw error
      }
    }
  )

  ipcMain.handle('analysis-queue/check-stage4-files', async (event, filePaths: string[]) => {
    try {
      return await analysisQueueService.checkAlreadyAnalyzedFiles(filePaths)
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 检查已分析文件失败:', error)
      throw error
    }
  })

  ipcMain.handle(
    'analysis-queue/check-already-analyzed-files',
    async (event, filePaths: string[]) => {
      try {
        return await analysisQueueService.checkAlreadyAnalyzedFiles(filePaths)
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 检查已分析文件失败:', error)
        throw error
      }
    }
  )

  /**
   * 工单 13：canonical 语义索引重建计数。
   * 工单 06 只暴露了服务方法（`getCanonicalRebuildCounts`），设置页需要的读数出口在此补齐。
   */
  ipcMain.handle('analysis-queue/canonical-rebuild-counts', async () => {
    try {
      return analysisQueueService.getCanonicalRebuildCounts()
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 获取 canonical 重建计数失败:', error)
      throw error
    }
  })

  /** 工单 13：手动触发 canonical 语义索引重建（设置页「重建语义索引」入口） */
  registerSafeIpcHandler(
    'analysis-queue/run-canonical-maintenance',
    async (_event, reason?: unknown) => {
      try {
        // reason 会进入日志行与设置页「最近一次重建：{reason}」文案，
        // 渲染进程可控字符串必须先收敛到白名单，避免换行注入与任意文案上屏。
        const safeReason =
          typeof reason === 'string' && CANONICAL_MAINTENANCE_REASONS.has(reason)
            ? reason
            : 'settings_manual'
        await analysisQueueService.runCanonicalMaintenance(safeReason)
        return { success: true }
      } catch (error) {
        logger.error(LogCategory.MAIN, '[IPC] 触发 canonical 重建失败:', error)
        throw error
      }
    }
  )
}
