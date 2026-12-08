import { ipcMain } from 'electron'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import {
  virtualDirectoryService,
  organizeRealDirectoryService,
  reorganizePauseFlags,
  reorganizeEndFlags,
  globalLlamaIndexService,
  coreEngine
} from '../state'

// 整理/找补飞行中请求的实时中断控制器（按 virtualDirectoryId 索引）
const reorganizeAbortControllers = new Map<number, AbortController>()

/**
 * 注册虚拟目录重新整理与深度找补相关 IPC 处理器（含模式门控与实时 AbortSignal 中断）。
 */
export function registerVirtualDirectoryReorganizeIpc() {
  ipcMain.handle(
    'virtual-directory/estimate-reorganize-batches',
    async (_event, virtualDirectoryId: number, options: any) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      // 估算整理批次只做数据库查询与数学计算，不调用 AI，模型切换期间仍可正常估算；
      // 仅当核心引擎尚未创建/初始化完成时返回 0，前端会回退到本地估算
      if (!coreEngine || !coreEngine.isInitialized()) {
        logger.warn(
          LogCategory.MAIN,
          '[IPC] virtual-directory/estimate-reorganize-batches: 核心引擎未就绪，返回 0'
        )
        return 0
      }
      return await virtualDirectoryService.estimateReorganizeBatches(virtualDirectoryId, {
        ...options,
        language: ConfigOrchestrator.getInstance().getValue('DEFAULT_LANGUAGE') as string
      })
    }
  )

  ipcMain.handle(
    'virtual-directory/reorganize',
    async (event, virtualDirectoryId: number, options: any) => {
      // 前置快速模式门控：在 waitForReady(60000) 之前拦截关闭态、轻量模式与不可用的本地生成式引擎，避免盲等 60 秒
      const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (aiServiceMode === 'disabled' || aiServiceMode === 'none') {
        return {
          success: false,
          status: 'GENERATIVE_DISABLED',
          message: t('请先在设置中开启智能整理服务，再使用深度找补功能')
        }
      }
      if (aiServiceMode === 'cpu' && options?.isRescue) {
        return {
          success: false,
          status: 'GENERATIVE_CPU_UNSUPPORTED',
          message: t(
            '当前为轻量快速模式，暂不支持深度找补，请在设置中切换为标准智能模式或云端智能后重试'
          )
        }
      }
      if (aiServiceMode === 'local' && options?.isRescue) {
        const { engineBridgeService } = await import('../../runtime-services/engine-bridge')
        const engineSnap = engineBridgeService.getSnapshot()
        const isLocalUnavailable =
          engineSnap.setupState === 'needs_binary' ||
          engineSnap.setupState === 'needs_backend' ||
          engineSnap.setupState === 'needs_model' ||
          engineSnap.setupState === 'offline' ||
          !engineSnap.connected ||
          engineSnap.hasInstalledEngines === false ||
          engineSnap.modelCount === 0 ||
          engineSnap.raw?.status === 'error'
        if (isLocalUnavailable) {
          return {
            success: false,
            status: 'GENERATIVE_ENGINE_UNAVAILABLE',
            message: t('生成式引擎当前不可用，请先在设置中启用生成式引擎（萤核AI引擎或云端AI引擎）')
          }
        }
      }
      if (globalLlamaIndexService?.isSwitchingService()) {
        logger.debug(
          LogCategory.MAIN,
          '[IPC] virtual-directory/reorganize: 模型正在切换中，拒绝请求'
        )
        return {
          success: false,
          status: 'SERVICE_SWITCHING',
          message: t('模型正在切换中，请等待')
        }
      }
      // 等待 AI 服务就绪，避免核心引擎尚未创建时抛出“核心引擎未初始化”错误
      if (globalLlamaIndexService) {
        try {
          await globalLlamaIndexService.waitForReady(60000)
        } catch (err) {
          logger.warn(LogCategory.MAIN, '[IPC] virtual-directory/reorganize: AI 服务未就绪:', err)
          return {
            success: false,
            status: 'SERVICE_LOADING',
            message: t('AI 服务正在初始化中，请稍候再试')
          }
        }
      }
      // 核心引擎尚未创建/初始化完成（初始化阶段刚结束存在极短竞争窗口），同样返回未就绪提示
      if (!coreEngine || !coreEngine.isInitialized()) {
        logger.warn(LogCategory.MAIN, '[IPC] virtual-directory/reorganize: 核心引擎未就绪')
        return {
          success: false,
          status: 'SERVICE_LOADING',
          message: t('AI 服务正在初始化中，请稍候再试')
        }
      }
      // 整理容量：记录大文件数日志，遵从用户选择权继续执行整理
      if (!options?.isRescue) {
        let fileCount =
          options?.fileIds?.length ??
          options?.selectedFileIds?.length ??
          options?.files?.length ??
          undefined
        if (fileCount === undefined) {
          if (options?.workspaceDirectoryPath && organizeRealDirectoryService) {
            fileCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(
              options.workspaceDirectoryPath
            )
          } else if (virtualDirectoryId > 0 && virtualDirectoryService) {
            fileCount =
              await virtualDirectoryService.getVirtualDirectoryFileCount(virtualDirectoryId)
          }
        }
        if (fileCount !== undefined && fileCount > 500) {
          logger.warn(
            LogCategory.MAIN,
            '[IPC] virtual-directory/reorganize: 待推导文件数较大，遵从用户选择继续执行整理',
            { fileCount }
          )
        }
      }

      reorganizePauseFlags.set(virtualDirectoryId, false)
      reorganizeEndFlags.set(virtualDirectoryId, false)
      // 实时中断控制器：启动前先中止同 ID 遗留请求，支持 end-reorganize 毫秒级中断飞行中 HTTP 推理
      reorganizeAbortControllers.get(virtualDirectoryId)?.abort()
      const abortController = new AbortController()
      reorganizeAbortControllers.set(virtualDirectoryId, abortController)
      try {
        return await virtualDirectoryService.reorganize(virtualDirectoryId, {
          ...options,
          signal: abortController.signal,
          language: ConfigOrchestrator.getInstance().getValue('DEFAULT_LANGUAGE') as string,
          onProgress: progress => {
            event.sender.send('virtual-directory/reorganize-progress', {
              ...progress,
              isRescue: Boolean(options?.isRescue)
            })
          },
          checkPaused: async () => {
            while (reorganizePauseFlags.get(virtualDirectoryId)) {
              if (reorganizeEndFlags.get(virtualDirectoryId) || abortController.signal.aborted) {
                return false
              }
              await new Promise(resolve => setTimeout(resolve, 200))
            }
            return !reorganizeEndFlags.get(virtualDirectoryId) && !abortController.signal.aborted
          }
        })
      } finally {
        if (reorganizeAbortControllers.get(virtualDirectoryId) === abortController) {
          reorganizeAbortControllers.delete(virtualDirectoryId)
        }
      }
    }
  )

  ipcMain.handle(
    'virtual-directory/pause-reorganize',
    async (_event, virtualDirectoryId: number) => {
      reorganizePauseFlags.set(virtualDirectoryId, true)
      return { success: true }
    }
  )

  ipcMain.handle(
    'virtual-directory/resume-reorganize',
    async (_event, virtualDirectoryId: number) => {
      reorganizePauseFlags.set(virtualDirectoryId, false)
      return { success: true }
    }
  )

  ipcMain.handle('virtual-directory/end-reorganize', async (_event, virtualDirectoryId: number) => {
    reorganizePauseFlags.set(virtualDirectoryId, false)
    reorganizeEndFlags.set(virtualDirectoryId, true)
    reorganizeAbortControllers.get(virtualDirectoryId)?.abort()
    return { success: true }
  })
}
