import { ipcMain } from 'electron'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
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
      reorganizePauseFlags.set(virtualDirectoryId, false)
      reorganizeEndFlags.set(virtualDirectoryId, false)
      // 实时中断控制器：启动前先中止同 ID 遗留请求，支持 end-reorganize 毫秒级中断引擎拉起与飞行中 HTTP 推理
      reorganizeAbortControllers.get(virtualDirectoryId)?.abort()
      const abortController = new AbortController()
      reorganizeAbortControllers.set(virtualDirectoryId, abortController)

      try {
        if (aiServiceMode === 'local' && options?.isRescue) {
          const { engineBridgeService, matchesEngineTargetMode } = await import(
            '../../runtime-services/engine-bridge'
          )
          const engineSnap = engineBridgeService.getSnapshot()
          const isLocalLanguageReady =
            engineSnap.connected &&
            engineSnap.setupState === 'ready' &&
            (engineSnap.raw?.status === 'ready' || engineSnap.raw?.status === 'processing') &&
            matchesEngineTargetMode(engineSnap.raw, 'language')

          if (!isLocalLanguageReady) {
            event.sender.send('virtual-directory/reorganize-progress', {
              currentStep: 0,
              totalSteps: 1,
              message: t('正在启动：萤核AI引擎'),
              isRescue: true,
              phase: 'engine_starting'
            })

            const isAlreadyStartingLanguage =
              engineSnap.connected &&
              engineSnap.raw?.status === 'starting' &&
              matchesEngineTargetMode(engineSnap.raw, 'language')

            let ensureRes: { ok: boolean; code?: string; error?: string }
            try {
              ensureRes = await engineBridgeService.ensureReady({
                mode: 'language',
                force: !isAlreadyStartingLanguage,
                timeoutMs: 60_000,
                signal: abortController.signal
              })
            } catch (err: any) {
              if (abortController.signal.aborted || err?.name === 'AbortError') {
                return {
                  success: false,
                  status: 'ABORTED',
                  message: t('已停止找补')
                }
              }
              logger.warn(
                LogCategory.MAIN,
                '[IPC] virtual-directory/reorganize: 自动拉起萤核AI引擎异常:',
                err
              )
              ensureRes = {
                ok: false,
                code: 'host_start_failed',
                error: err instanceof Error ? err.message : String(err)
              }
            }

            engineBridgeService.broadcastStatus()

            if (abortController.signal.aborted) {
              return {
                success: false,
                status: 'ABORTED',
                message: t('已停止找补')
              }
            }

            if (!ensureRes.ok) {
              logger.warn(
                LogCategory.MAIN,
                `[IPC] virtual-directory/reorganize: 自动拉起萤核AI引擎失败 (code=${ensureRes.code ?? 'unknown'}): ${ensureRes.error ?? ''}`
              )
              return {
                success: false,
                status: 'GENERATIVE_ENGINE_UNAVAILABLE',
                reasonCode: ensureRes.code,
                message: t(
                  '萤核AI引擎启动失败，请手动启动或检查引擎状态，也可在设置中切换为云端智能'
                )
              }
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
          if (abortController.signal.aborted) {
            return {
              success: false,
              status: 'ABORTED',
              message: t('已停止找补')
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

        const yieldReason = options?.isRescue
          ? 'virtual-directory-rescue'
          : 'virtual-directory-reorganize'
        return await analysisQueueService.withComputeYieldLease(yieldReason, () =>
          virtualDirectoryService.reorganize(virtualDirectoryId, {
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
        )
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
