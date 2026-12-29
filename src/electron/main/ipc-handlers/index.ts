import { ipcMain } from 'electron'
import { registerConfigIPCHandlers } from './config'
import { registerFileIPCHandlers } from './file'
import { registerAIServiceIPCHandlers } from './ai-service'
import { registerAnalysisQueueIPCHandlers } from './analysis-queue'
import { registerVirtualDirectoryIPCHandlers } from './virtual-directory'
import { registerDirectoryProfileReadIpc } from './virtual-directory-context-and-batch-ipc'
import { registerAnalyzedDirectoryIpc } from './virtual-directory-organize-ipc'
import { registerHardwareIPCHandlers } from './hardware'
import { registerWindowIPCHandlers } from './window'
import { registerQueueWindowIPCHandlers } from './queue-window-ipc'
import { registerMiscIPCHandlers } from './misc'
import { registerEngineBridgeIPCHandlers } from './engine-bridge'
import { registerUpdateIPCHandlers } from './update'
import { registerDeviceBindIPCHandlers } from './device-bind'
import { registerRegionIPCHandlers } from './region'
import { registerPreviewIPCHandlers } from './preview'
import { registerVoiceIPCHandlers } from './voice'
import { registerModularResourceIpcHandlers } from '../../runtime-services/ipc/modular-resource-ipc-handler'
import { registerHibernationIPCHandlers } from '../../runtime-services/ipc/hibernation-ipc-handler'
import { registerSubtitleIPCHandlers } from '../../ipc/subtitles'
import { registerTranslationIPCHandlers } from './translation'
import { getSubtitleRuntimeService } from '../../runtime-services/ai/subtitle-runtime-service'
import { workspaceRuntimeContextService } from '../../runtime-services/system/workspace-runtime-context-service'
import { logger, LogCategory } from '@firefly/shared'
import { getEditionPolicy } from '../../../shared/edition'
import { createEditionBlockedError, installEditionIpcGuard } from '../ipc/edition-guard'

/**
 * 延迟注册 IPC 模块静态通道清单（Ticket 01 / Spec §2.1 & §3.2）
 *
 * 严禁从 `./tts`、`./av-enhance-ipc`、`./external-api` 顶层静态导入常量，
 * 以免破坏冷启动延迟加载边界；本清单与对应模块真实注册通道由单测硬断言 100% 一致（零漂移）。
 */
export const DEFERRED_IPC_CHANNEL_MANIFEST = {
  tts: [
    'tts:synthesize-chunk',
    'tts:abort-session',
    'tts:save-wav-file',
    'tts:get-cache-path',
    'tts:read-wav-metadata',
    'tts:read-wav-file',
    'tts:append-wav-chunk',
    'tts:locate-wav-file',
    'tts:list-voices',
    'tts:analyze-voice-file',
    'tts:save-custom-voice',
    'tts:remove-custom-voice',
    'tts:scale-wav',
    'tts:derive-scaled-wav',
    'tts:split-chunks',
    'tts:save-chunk',
    'tts:read-chunk',
    'tts:stream-start'
  ],
  'av-enhance-ipc': [
    'av-enhance:get-resolved-config',
    'av-enhance:list-pending-videos',
    'av-enhance:get-active-progress',
    'av-enhance:start',
    'av-enhance:pause',
    'av-enhance:retry',
    'av-enhance:clear-degradation',
    'av-enhance:prioritize',
    'av-enhance:skip-workspace',
    'av-enhance:setup-get-state',
    'av-enhance:setup-install',
    'av-enhance:setup-cancel',
    'av-enhance:setup-uninstall'
  ],
  'external-api': [
    'external-api:get-status',
    'external-api:set-desired',
    'external-api:test-connection'
  ]
} as const

export type DeferredIpcModuleName = keyof typeof DEFERRED_IPC_CHANNEL_MANIFEST

export interface DeferredIpcMainLike {
  handle: (channel: string, listener: (...args: any[]) => any) => void
  removeHandler: (channel: string) => void
}

export interface DeferredIpcLoaders {
  tts?: () => Promise<{
    registerTTSIPCHandlers: () => void
    isTTSActive?: () => boolean
  }>
  'av-enhance-ipc'?: () => Promise<{
    registerAvEnhanceIPCHandlers: (targetIpcMain?: any) => void
  }>
  'external-api'?: () => Promise<{
    registerExternalApiIPCHandlers: () => void
  }>
}

export interface SetupDeferredIpcOptions {
  ipc?: DeferredIpcMainLike
  loaders?: DeferredIpcLoaders
  onWarn?: (message: string, err?: unknown) => void
}

/** 延迟加载的 TTS 活跃检测器：模块尚未加载前无活跃会话，恒返回 false */
let loadedTtsActiveChecker: (() => boolean) | null = null

export function isDeferredTTSActive(): boolean {
  return loadedTtsActiveChecker ? loadedTtsActiveChecker() : false
}

/** 延迟 IPC 注册完成门闩（不设人为超时，供 createMainWindow/createWindow 内部首行幂等 await） */
export let deferredIpcReady: Promise<void> = Promise.resolve()
let deferredIpcSetupStarted = false

export function getDeferredIpcReady(): Promise<void> {
  return deferredIpcReady
}

function registerFailedModuleStubs(
  moduleName: DeferredIpcModuleName,
  reason: string,
  ipc: DeferredIpcMainLike,
  onWarn?: (message: string, err?: unknown) => void
): void {
  const channels = DEFERRED_IPC_CHANNEL_MANIFEST[moduleName]
  for (const channel of channels) {
    try {
      ipc.removeHandler(channel)
    } catch {
      // 通道尚未注册时忽略
    }
    try {
      ipc.handle(channel, async () => {
        throw new Error(`[IPC_SETUP_FAILED:${moduleName}] ${reason}`)
      })
    } catch (stubErr) {
      if (onWarn) {
        onWarn(`[IPC] deferred stub registration failed for ${channel}`, stubErr)
      } else {
        logger.warn(
          LogCategory.MAIN,
          `[IPC] 延迟模块 ${moduleName} 注册降级 Stub 通道 ${channel} 失败:`,
          stubErr
        )
      }
    }
  }
}

/**
 * 异步动态导入并注册延迟 IPC 模块（tts / av-enhance-ipc / external-api）。
 * 任意模块导入或注册中途抛错时，先按静态 manifest 清理半途残留 handler，
 * 再注册显式拒绝型 stub handler（抛 `[IPC_SETUP_FAILED:<module>]` Error）并记录 warn 日志。
 */
export function setupDeferredIPCHandlers(options?: SetupDeferredIpcOptions): Promise<void> {
  if (!options && deferredIpcSetupStarted) {
    return deferredIpcReady
  }
  if (!options) {
    deferredIpcSetupStarted = true
  }
  const ipc: DeferredIpcMainLike = options?.ipc ?? ipcMain

  const registerOne = async (
    moduleName: DeferredIpcModuleName,
    run: () => Promise<void>
  ): Promise<void> => {
    try {
      await run()
    } catch (err) {
      if (moduleName === 'tts') {
        loadedTtsActiveChecker = null
      }
      const reason = err instanceof Error ? err.message : String(err)
      if (options?.onWarn) {
        options.onWarn(`[IPC] deferred module ${moduleName} failed: ${reason}`, err)
      } else {
        logger.warn(
          LogCategory.MAIN,
          `[IPC] 延迟模块 ${moduleName} 加载或注册失败，回退为显式拒绝 Stub: ${reason}`,
          err
        )
      }
      registerFailedModuleStubs(moduleName, reason, ipc, options?.onWarn)
    }
  }

  const policy = getEditionPolicy()
  const registerEditionBlockedStubs = (moduleName: DeferredIpcModuleName) => {
    for (const channel of DEFERRED_IPC_CHANNEL_MANIFEST[moduleName]) {
      try {
        ipc.removeHandler(channel)
      } catch {
        // ignore
      }
      ipc.handle(channel, async () => createEditionBlockedError(channel))
    }
  }

  const tasks: Array<Promise<void>> = [
    registerOne('tts', async () => {
      if (!policy.hasCapability('voice_tts')) {
        registerEditionBlockedStubs('tts')
        return
      }
      const mod = await (options?.loaders?.tts ? options.loaders.tts() : import('./tts'))
      mod.registerTTSIPCHandlers()
      if (typeof mod.isTTSActive === 'function') {
        loadedTtsActiveChecker = mod.isTTSActive
      }
    }),
    registerOne('av-enhance-ipc', async () => {
      if (!policy.hasCapability('av_enhance')) {
        registerEditionBlockedStubs('av-enhance-ipc')
        return
      }
      const mod = await (options?.loaders?.['av-enhance-ipc']
        ? options.loaders['av-enhance-ipc']()
        : import('./av-enhance-ipc'))
      mod.registerAvEnhanceIPCHandlers(options?.ipc)
    }),
    registerOne('external-api', async () => {
      if (!policy.hasCapability('external_api')) {
        registerEditionBlockedStubs('external-api')
        return
      }
      const mod = await (options?.loaders?.['external-api']
        ? options.loaders['external-api']()
        : import('./external-api'))
      mod.registerExternalApiIPCHandlers()
    })
  ]

  deferredIpcReady = Promise.all(tasks).then(() => {
    logger.info(LogCategory.MAIN, '[IPC] 延迟组 IPC 处理程序注册完成')
  })

  return deferredIpcReady
}

/** 仅限单元测试重置延迟 IPC 门闩与状态 */
export function resetDeferredIpcStateForTest(): void {
  deferredIpcReady = Promise.resolve()
  deferredIpcSetupStarted = false
  loadedTtsActiveChecker = null
}

export async function setupIPCHandlers(): Promise<void> {
  // 在注册任何通道前，优先安装主进程 IPC 版本白名单守卫（覆盖 ipcMain.handle 与 ipcMain.on）
  installEditionIpcGuard(ipcMain)

  const policy = getEditionPolicy()
  // 1. 首屏必需 IPC 组：同步立即注册（按 EditionPolicy 裁剪完整版专属模块）
  registerConfigIPCHandlers()
  registerFileIPCHandlers()
  registerAIServiceIPCHandlers()
  registerAnalysisQueueIPCHandlers()
  if (policy.hasCapability('organize') || policy.hasCapability('virtual_directory')) {
    registerVirtualDirectoryIPCHandlers()
  } else {
    // 萤核千寻（search_free）跳过虚拟目录/批量整理 IPC，保留物理目录画像/规则配置与已分析目录查询 IPC
    registerDirectoryProfileReadIpc()
    registerAnalyzedDirectoryIpc()
  }
  registerHardwareIPCHandlers()
  registerWindowIPCHandlers()
  registerQueueWindowIPCHandlers()
  registerMiscIPCHandlers()
  registerEngineBridgeIPCHandlers()
  registerUpdateIPCHandlers()
  if (policy.hasCapability('cloud_account')) {
    registerDeviceBindIPCHandlers()
  }
  registerRegionIPCHandlers()
  registerPreviewIPCHandlers()
  registerVoiceIPCHandlers()
  if (policy.hasCapability('plugin_center')) {
    registerModularResourceIpcHandlers()
  }
  if (policy.hasCapability('smart_hibernation_runtime')) {
    registerHibernationIPCHandlers()
  }
  // 基础 ASR 单语字幕链路在 search_free 与完整版均保留
  registerSubtitleIPCHandlers({ getService: () => getSubtitleRuntimeService() })
  if (policy.hasCapability('subtitle_bilingual')) {
    registerTranslationIPCHandlers()
  }
  // 延迟建库期间渲染层同样会请求 workspace-runtime-context:get-snapshot，必须随主 IPC 一并提前注册
  workspaceRuntimeContextService.initialize()

  // 2. 延迟组（tts / av-enhance-ipc / external-api）：后台并行动态导入，
  //    由 createMainWindow() / createWindow() 内部首行幂等 await deferredIpcReady 收口
  void setupDeferredIPCHandlers()

  logger.info(LogCategory.MAIN, '[IPC] 首屏必需 IPC 处理程序注册完成，延迟组异步加载中')
}
