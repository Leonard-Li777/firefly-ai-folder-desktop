import { app, BrowserWindow } from 'electron'
import * as os from 'os'
import {
  logger,
  LogCategory,
  ErrorNormalizer,
  shouldSkipAIServiceInTest,
  ResourceLocator
} from '@firefly/shared'
import { AIErrorType, UserTier } from '@firefly/types'
import type { AICapabilities, ILlamaIndexAIService, LanguageCode } from '@firefly/types'
import { databaseService } from '../runtime-services/database/database-service'
import { cloudAnalysisService, WORKSPACE_CONSTANTS } from '@firefly/server'
import { createSupabaseClient } from '../runtime-services/system/supabase-client-factory'
import { analysisQueueService } from '../runtime-services/analysis-queue-service'
import { moduleHibernationCoordinator } from '../runtime-services/hibernation/module-hibernation-coordinator'
import { isTTSActive } from './ipc-handlers/tts'
import {
  llamaServerService,
  LlamaIndexAIService,
  multiModalModelService,
  ConfigOrchestrator as AIPackageConfigOrchestrator
} from '@firefly/electron-llamaIndex-service'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import { DirectoryContextService } from '../runtime-services/filesystem/directory-context-service'
import { fileWatcherService } from '../runtime-services/filesystem/file-watcher-service'
import { createCoreEngine } from '@firefly/core-engine'
import { createCoreEngineAdapters } from '../adapters'
import { ffmpegService } from '../runtime-services/system/ffmpeg-service'
import { SystemIdentityService } from '../runtime-services/system/system-identity-service'
import { unifiedModelManager } from '../runtime-services/llama/unified-model-manager'
import { hardwareDetectionService } from '../runtime-services/system/hardware-detection-service'
import { LicenseService, LicenseStatus } from '../runtime-services/system/license-service'
import { userTierService } from '../runtime-services/user-tier/user-tier-service'
import { networkInterceptorService } from '../services/network-interceptor-service'
import { omniService } from '../runtime-services/system/omni-service'
import { invitationService } from '../runtime-services/invitation/invitation-service'
import { modelMigrationService } from '../runtime-services/llama/model-migration-service'
import { deploymentIntegrityVerifier } from '../runtime-services/llama/deployment-integrity-verifier'
import { aiErrorHandler } from '../runtime-services/ai/ai-error-handler'
import { dataMigrationService } from '../runtime-services/system/data-migration-service'
import { createModelCapabilityAdapter } from '../adapters/model-capability-adapter'
import * as path from 'path'
import * as fs from 'fs'
import { requireConfirmedRegion, setDeferredStartupPhase } from './worktree-env'
import { isDatabaseGateReady, bootRegion } from './region-lifecycle'
import {
  globalLlamaIndexService,
  setGlobalLlamaIndexService,
  coreEngine,
  setCoreEngine,
  directoryContextService,
  setDirectoryContextService,
  initializationPhaseStarted,
  setInitializationPhaseStarted
} from './state'
import { enrichAIStatus, clearEnrichCache } from './utils'
import { mark } from '@pro/perf/startup-timeline'
import {
  isGateSettled,
  isStartupGatesInitialized,
  settleGateOk,
  settleGateFailed
} from './startup-gates'
import { getPerfFlagsSnapshot } from './perf-flags'
import { getDistributionUpdatePolicy } from '../runtime-services/system/distribution-channel'
import {
  registerConfigDbTaxonomySelfHeal,
  registerClipTextRuntimeReset,
  isExternalEngineDisabledMode,
  markEngineSkippedIfUnset,
  initializeHardwareDetection,
  initializeLlamaServer
} from './initialization/runtime-helpers'
import {
  initDatabaseCore,
  startDatabaseRuntimeWatchers,
  initDatabaseAndDependentServices,
  registerServiceHealthChecks
} from './initialization/database-bootstrap'

export {
  registerConfigDbTaxonomySelfHeal,
  initializeHardwareDetection,
  initializeLlamaServer,
  initDatabaseCore,
  startDatabaseRuntimeWatchers,
  initDatabaseAndDependentServices,
  registerServiceHealthChecks
}

/**
 * 幂等记录已绑定钩子与监听器的 LlamaIndexAIService 实例，
 * 防止 Split Critical 阶段、initializeFullServices 与 IPC 懒初始化重复挂载或漏绑 setEnsureLocalServerHandler。
 */
const boundLlamaIndexServices = new WeakSet<object>()

/**
 * 进程级单例护栏：确保 engineBridgeService -> llamaServerService.setContextSize 的
 * 上下文窗口订阅全进程仅注册一次，避免跨实例调用 ensureLlamaIndexServiceBound 时泄漏监听器。
 */
let engineCtxSyncBound = false
let engineCtxSyncUnsubscribe: (() => void) | null = null

export function ensureLlamaIndexServiceBound(
  service: ILlamaIndexAIService | LlamaIndexAIService | null | undefined
): void {
  if (!service || boundLlamaIndexServices.has(service as unknown as object)) {
    return
  }
  boundLlamaIndexServices.add(service as unknown as object)

  const emitter = service as unknown as LlamaIndexAIService

  if (typeof emitter.on === 'function') {
    emitter.on('memory-cache-save', (data: any) => {
      try {
        if (!databaseService.db) return

        // training_data_collection 门控：企业版禁用训练数据收集
        try {
          const tierData = userTierService.getCachedData()
          if (tierData?.computed_limits?.training_data_collection === false) {
            return
          }
        } catch {
          // 未就绪时默认允许写入
        }

        // 排除 ollama 服务商，不需要缓存
        if (data.provider === 'ollama') {
          return
        }

        // 如果指纹为全零 0000...（文件操作但获取指纹失败），不保存
        // 空字符串表示非文件操作，允许通过
        if (data.fileFingerprint && data.fileFingerprint.startsWith('0000')) {
          return
        }

        const id = require('crypto').randomUUID()
        databaseService.db
          .prepare(
            `
            INSERT INTO memory_cache (
              id, request_data, response_data, model, provider, latency_ms,
              file_fingerprint, sync_status, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
          `
          )
          .run(
            id,
            data.requestData,
            data.responseData,
            data.model,
            data.provider || 'unknown',
            data.latencyMs,
            data.fileFingerprint,
            Date.now()
          )
        logger.debug(LogCategory.AI_SERVICE, `[initialization] 微调数据已存入 memory_cache: ${id}`)
      } catch (err) {
        logger.error(LogCategory.AI_SERVICE, `[initialization] 存入 memory_cache 失败: ${err}`)
      }
    })
  }

  if (typeof emitter.listenerCount === 'function' && emitter.listenerCount('error') <= 1) {
    logger.debug(
      LogCategory.MAIN,
      `正在注册 AI 服务全局错误监听器 (当前监听器数: ${emitter.listenerCount('error')})`
    )
    emitter.on('error', (error: any) => {
      const normalized = ErrorNormalizer.normalize(error, error?.code || error?.aiErrorType)
      logger.warn(
        LogCategory.AI_SERVICE,
        `[initialization] 捕获到 AI 服务错误: ${normalized.message}, 代码: ${normalized.code || '未知'}`
      )
      const code = (normalized.code as AIErrorType) || AIErrorType.UNKNOWN_ERROR
      const aiError = aiErrorHandler.createAIError(
        code,
        normalized.message,
        'LlamaIndexAIService',
        normalized.details,
        error instanceof Error ? error : undefined
      )
      aiErrorHandler.handleError(aiError).catch(err => {
        logger.error(LogCategory.AI_SERVICE, '[initialization] AI 错误处理器处理失败:', err)
      })
    })
  }

  if (
    !shouldSkipAIServiceInTest() &&
    typeof (service as any).setEnsureLocalServerHandler === 'function'
  ) {
    ;(service as any).setEnsureLocalServerHandler(async () => {
      const mode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (isExternalEngineDisabledMode(mode)) {
        return false
      }
      const { engineBridgeService } = await import('../runtime-services/engine-bridge')
      const targetMode = analysisQueueService.determineIntentMode() ?? 'language'
      const res = await engineBridgeService.ensureMode(targetMode, { force: true })
      return res.ok
    })
  }

  // 缓存上次的模型身份和能力信息，避免未切换模型时重复检测
  let lastModelIdentity: string | null = null
  let lastCapabilities: AICapabilities | null = null

  // 监听模型配置更新，发生变更时强行使状态缓存与能力缓存失效
  ConfigOrchestrator.getInstance().onConfigChange(changes => {
    if (
      // PRD-0044：SELECTED_MODEL_ID / SELECTED_MODEL_SOURCE 订阅点随配置键删除（本地模型身份以引擎桥接快照为准）
      'AI_CLOUD_SELECTED_MODEL_ID' in changes ||
      'AI_SERVICE_MODE' in changes ||
      'AI_CLOUD_PROVIDER' in changes
    ) {
      logger.info(LogCategory.MAIN, '[initialization] 模型关键配置变更，重置模型身份与能力缓存')
      lastModelIdentity = null
      lastCapabilities = null
      clearEnrichCache()
      createModelCapabilityAdapter().clearCache()
    }

    // PRD-0044：生效引擎切换为「禁用/云端」时，完全退出萤核AI引擎应用（不再需要本地推理）；
    // 反向对称：用户显式选择「萤核AI引擎」（local）时，desktop 主动拉起引擎应用，
    // 避免用户还要额外点一次设置页按钮。
    // onConfigChange 回调的 changes 值即为该 key 的新值
    if ('AI_SERVICE_MODE' in changes) {
      const newMode = changes['AI_SERVICE_MODE']
      if (isExternalEngineDisabledMode(newMode)) {
        logger.info(
          LogCategory.MAIN,
          `[initialization] 生效引擎切换为 ${newMode}，请求萤核AI引擎完全退出`
        )
        void (async () => {
          try {
            const { engineBridgeService } = await import('../runtime-services/engine-bridge')
            await engineBridgeService.shutdown()
          } catch (err) {
            logger.warn(
              LogCategory.MAIN,
              '[initialization] 请求引擎退出失败（引擎可能未运行）:',
              err
            )
          }
        })()
      } else if (newMode === 'local') {
        logger.info(
          LogCategory.MAIN,
          '[initialization] 生效引擎切换为 local，主动自适应拉起萤核AI引擎模型'
        )
        void (async () => {
          try {
            const { engineBridgeService } = await import('../runtime-services/engine-bridge')
            const targetMode = analysisQueueService.determineIntentMode()
            if (targetMode) {
              const res = await engineBridgeService.ensureMode(targetMode)
              logger.info(
                LogCategory.MAIN,
                `[initialization] 萤核AI引擎${res.ok ? `已就绪并启动 (${targetMode})` : '未能拉起（将由 Tier 1 兜底）'}`
              )
            } else {
              logger.info(
                LogCategory.MAIN,
                '[initialization] 生效引擎切换为 local，当前无需拉起模型（标准分析或无待办）'
              )
            }
            if (analysisQueueService.hasPendingItems()) {
              logger.info(
                LogCategory.MAIN,
                '[initialization] 切换 local 模式后检测到待办任务，自动启动分析队列循环'
              )
              void analysisQueueService.start()
            }
          } catch (err) {
            logger.warn(LogCategory.MAIN, '[initialization] 主动拉起萤核AI引擎失败:', err)
          }
        })()
      }
    }
  })

  service.onStatusChange(async info => {
    const orchestrator = ConfigOrchestrator.getInstance()
    const mode = orchestrator.getValue<string>('AI_SERVICE_MODE') || 'local'
    // PRD-0044：本地分支模型身份唯一真相 = 萤核AI引擎侧当前加载模型（桥接快照），desktop 不再读 SELECTED_MODEL_ID
    const activeModelId =
      mode === 'cloud'
        ? orchestrator.getValue<string>('AI_CLOUD_SELECTED_MODEL_ID')
        : (await import('../runtime-services/engine-bridge')).engineBridgeService.getSnapshot()
            .model
    const cloudProvider =
      mode === 'cloud' ? orchestrator.getValue<string>('AI_CLOUD_PROVIDER') : null

    // 构建当前模型身份标识（结合真实选中的 modelId、mode 和 provider，避免受滞后 status 干扰）
    const currentModelIdentity = JSON.stringify({
      mode,
      modelId: activeModelId,
      provider: cloudProvider || info.provider
    })

    // 仅当模型身份发生变化或未命中缓存时才重新检测能力
    if (currentModelIdentity !== lastModelIdentity || !lastCapabilities) {
      try {
        const adapter = createModelCapabilityAdapter()
        adapter.clearCache()
        const caps = await adapter.getCapabilities()
        lastCapabilities = caps
        info.capabilities = caps
        info.modelName = caps.modelName || activeModelId || info.modelName
        info.provider = caps.provider || cloudProvider || info.provider
      } catch (err) {
        logger.error(LogCategory.MAIN, '[StatusChange] Failed to fetch capabilities:', err)
      }
      lastModelIdentity = currentModelIdentity
    } else if (lastCapabilities) {
      // 模型未切换，复用缓存的能力信息
      info.capabilities = lastCapabilities
      info.modelName = lastCapabilities.modelName || activeModelId || info.modelName
      info.provider = lastCapabilities.provider || cloudProvider || info.provider
    }

    const enrichedInfo = await enrichAIStatus(info)
    logger.debug(LogCategory.MAIN, 'AI服务状态变更，广播给渲染进程:', enrichedInfo)
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('ai-model-status-changed', enrichedInfo)
      }
    })
  })

  // PRD-0044（S5）：模型未下载通知链（onModelNotDownloaded → model-not-downloaded IPC）
  // 随「内置模型下载链」清退删除：渲染侧强制跳转监听器已下线，模型存在性归萤核AI引擎自管

  // 进程级单例订阅：零耦合同步引擎真实运行时上下文窗口至 llamaServerService / HttpClient
  if (!engineCtxSyncBound) {
    engineCtxSyncBound = true
    void import('../runtime-services/engine-bridge')
      .then(({ engineBridgeService }) => {
        const initialCtx = engineBridgeService.getRuntimeContextSize?.()
        if (initialCtx) {
          const initialSnap = engineBridgeService.getSnapshot?.()
          const initialRev = initialSnap?.revision ?? initialSnap?.raw?.revision
          llamaServerService?.setContextSize?.(initialCtx, initialRev)
        }
        if (typeof engineBridgeService.subscribe === 'function') {
          engineCtxSyncUnsubscribe?.()
          const unsub = engineBridgeService.subscribe(snap => {
            if (!snap) return
            const rev = snap.revision ?? snap.raw?.revision
            llamaServerService?.setContextSize?.(snap.runtimeContextSize, rev)
          })
          engineCtxSyncUnsubscribe = typeof unsub === 'function' ? unsub : null
        }
      })
      .catch(() => {
        engineCtxSyncBound = false
      })
  }
}

/**
 * 共享单飞延后启动 Promise（Spec §2.3 / Ticket 02）：
 * 并发调用复用同一 Promise；失败后清空以便 region:retryDeferredStartup 幂等重入。
 */
let deferredStartupPromise: Promise<void> | null = null

export function getDeferredStartupPromise(): Promise<void> | null {
  return deferredStartupPromise
}

/**
 * Deferred 启动链壳层（Spec §2.3 / Ticket 02）：
 * 明确 initializeFullServices() 为延后启动链唯一编排器；本函数仅作为壳层按门控委派。
 */
export function runDeferredStartupChain(): Promise<void> {
  if (!isDatabaseGateReady()) {
    logger.debug(
      LogCategory.MAIN,
      '[Deferred] 数据库门控未就绪 (LANGUAGE_CONFIRMED && REGION_CONFIRMED)，跳过延后启动链'
    )
    return Promise.resolve()
  }
  return initializeFullServices()
}

export async function initializeMinimalServices(options?: {
  onProgress?: (msg: string) => void
}): Promise<void> {
  const updatePolicy = getDistributionUpdatePolicy()
  const perfFlags = getPerfFlagsSnapshot(app.getPath('userData'))
  const isSplitMode = perfFlags.startup.earlyWindow && process.env.NODE_ENV !== 'test'

  try {
    // 关键：将桌面侧 ConfigOrchestrator 注入 AI 包（包内服务如 unifiedModelManager 通过该静态入口读取配置）
    AIPackageConfigOrchestrator.setInstance(ConfigOrchestrator.getInstance())
    logger.debug(LogCategory.MAIN, '正在初始化配置阶段所需的最小服务...')
    // 固化热更新启动序（Spec v1.4 §3.4 / Ticket 04）：
    // 早于 engineBridgeService.ensureRunning() 与 omniService.start()，先同步注册双引擎 RuntimeAdapter 并启动异步旧槽复检；
    // 商店托管分发（MSIX / Flatpak）跳过冷启动热更新初始化，保持只读沙箱合规。
    if (updatePolicy.managedByStore) {
      logger.info(
        LogCategory.MAIN,
        `[EngineHotUpdate] 商店托管分发 (${updatePolicy.channel})，跳过冷启动热更新适配器注册与旧槽复检`
      )
    } else {
      try {
        const [{ engineHotUpdateService }, { engineBridgeService }] = await Promise.all([
          import('../runtime-services/system/engine-hot-update-service'),
          import('../runtime-services/engine-bridge')
        ])
        omniService.registerHotUpdateAdapter()
        engineBridgeService.registerHotUpdateAdapter()
        void engineHotUpdateService.reconcileActiveSlotsOnStartup().catch(err => {
          logger.warn(LogCategory.MAIN, '[EngineHotUpdate] 启动期异步旧槽复检失败:', err)
        })
      } catch (err) {
        logger.error(LogCategory.MAIN, '[EngineHotUpdate] 初始化热更新适配器失败:', err)
      }
    }
    invitationService.initialize()

    hardwareDetectionService.setConfigOrchestrator(ConfigOrchestrator.getInstance())
    hardwareDetectionService.setDeploymentIntegrityVerifier(deploymentIntegrityVerifier)

    moduleHibernationCoordinator.setAnalysisQueueService(analysisQueueService)
    moduleHibernationCoordinator.setTtsActiveChecker(isTTSActive)
    moduleHibernationCoordinator.setOmniLifecycleProvider(omniService)
    const managedOmniModuleIds = [
      'tts-m5-onnx',
      'tts-moss-onnx',
      'asr-sensevoice-onnx',
      'pocket-cpu-int8-onnx'
    ] as const
    omniService.onLifecycleInactive(nextGeneration => {
      for (const moduleId of managedOmniModuleIds) {
        moduleHibernationCoordinator.forceResetExternalHibernated(moduleId, nextGeneration)
      }
    })
    omniService.onInstanceChanged(nextGeneration => {
      for (const moduleId of managedOmniModuleIds) {
        moduleHibernationCoordinator.forceResetExternalHibernated(moduleId, nextGeneration)
      }
    })
    registerClipTextRuntimeReset()

    LicenseService.getInstance().initializeGraceTimestamps()
    LicenseService.getInstance().startTimeMonitor()

    if (isSplitMode) {
      // Critical 分层启动路径：仅执行纯本地 DB + Journal 自愈 + 本地快速授权判定，
      // 严禁在建主窗前阻塞于网络或外部进程。
      const isFirstRun = ConfigOrchestrator.getInstance().getValue<boolean>('IS_FIRST_RUN')
      if (isFirstRun) {
        await initializeHardwareDetection(true)
      }

      if (isDatabaseGateReady()) {
        const language = ConfigOrchestrator.getInstance().getValue<string>(
          'DEFAULT_LANGUAGE'
        ) as LanguageCode
        await bootRegion(requireConfirmedRegion(), {
          language,
          cause: 'confirmed_cold_start'
        })
        await dataMigrationService.migrate()
      } else {
        settleGateOk('dbReady')
      }

      // 构造轻量 LlamaIndexAIService 实例供阶段 A 注入 DirectoryContextService，
      // 并同步幂等绑定外部引擎预热钩子与监听器，避免首次运行结束提前 initialize() 时漏绑 setEnsureLocalServerHandler 导致 38400 端口 30s 超时
      if (!globalLlamaIndexService) {
        const service = LlamaIndexAIService.getInstance(
          ConfigOrchestrator.getInstance(),
          llamaServerService,
          ConfigOrchestrator.getInstance()
        )
        setGlobalLlamaIndexService(service)
        ensureLlamaIndexServiceBound(service)
      } else {
        ensureLlamaIndexServiceBound(globalLlamaIndexService)
      }
      settleGateOk('phaseAGate')

      await LicenseService.getInstance().checkLocalLicenseFast()
      mark('license:local')

      LicenseService.getInstance()
        .restoreFromOfflineLicenseIfNeeded()
        .catch(err => {
          logger.error(LogCategory.SYSTEM, '[License] 从离线授权恢复 userTierData 失败:', err)
        })
      networkInterceptorService.initialize().catch(err => {
        logger.error(LogCategory.SYSTEM, '网络拦截服务初始化失败:', err)
      })

      // Spec §2.1：未确认态亦允许非阻断全量更新检查（allowDifferentialCache: false，禁止写入区域差分缓存）
      if (!updatePolicy.managedByStore) {
        void import('../runtime-services/system/auto-update-service')
          .then(({ autoUpdateService }) => {
            void autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: false })
          })
          .catch(err => {
            logger.warn(LogCategory.MAIN, '[AutoUpdate] 最小阶段触发非阻断更新检查失败:', err)
          })
      }

      logger.debug(LogCategory.MAIN, 'Critical 阶段最小服务初始化完成')
      return
    }

    // 回退或测试全量串行路径（earlyWindow=0 或 NODE_ENV=test）
    // Spec §2.1：非 Split 路径同样允许非阻断全量更新检查（allowDifferentialCache: false）
    if (!updatePolicy.managedByStore) {
      void import('../runtime-services/system/auto-update-service')
        .then(({ autoUpdateService }) => {
          void autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: false })
        })
        .catch(err => {
          logger.warn(LogCategory.MAIN, '[AutoUpdate] 串行路径触发非阻断更新检查失败:', err)
        })
    }

    await initializeHardwareDetection(true)

    if (isDatabaseGateReady()) {
      const machineId = SystemIdentityService.getInstance().getMachineId()
      const supabaseClient = createSupabaseClient(
        WORKSPACE_CONSTANTS.SUPABASE_URL,
        WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
        machineId
      )
      cloudAnalysisService.setSupabaseClient(supabaseClient)
      cloudAnalysisService.setIdentityProvider(SystemIdentityService.getInstance())
      logger.debug(LogCategory.MAIN, '系统身份服务初始化成功')

      try {
        await cloudAnalysisService.initialize()
        settleGateOk('cloudReady')
        logger.debug(LogCategory.MAIN, '系统身份 Supabase 注册完成')
      } catch (err) {
        settleGateFailed('cloudReady', err)
        logger.warn(LogCategory.MAIN, '系统身份 Supabase 注册未完成 (可能离线):', err)
      }
      mark('cloud:registered')
    } else {
      logger.debug(
        LogCategory.MAIN,
        '[Initialization] 非 Split 路径数据库/区域门控未就绪，跳过提前绑定 Supabase 单例'
      )
    }

    try {
      const { engineBridgeService } = await import('../runtime-services/engine-bridge')
      moduleHibernationCoordinator.setEngineBridgeService(engineBridgeService)
      const initMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (!isExternalEngineDisabledMode(initMode)) {
        const tier2Online = await engineBridgeService.ensureRunning().catch(() => false)
        mark(tier2Online ? 'engine:ready' : 'engine:failed')
      } else {
        markEngineSkippedIfUnset()
      }
    } catch (bridgeError) {
      mark('engine:failed')
      logger.warn(
        LogCategory.MAIN,
        '[EngineBridge] Tier 2 引擎桥接初始化异常（不阻断启动）:',
        bridgeError
      )
    }

    await ffmpegService.initialize()
    logger.debug(LogCategory.MAIN, 'FFmpeg 服务初始化完成')

    if (isDatabaseGateReady()) {
      const language = ConfigOrchestrator.getInstance().getValue<string>(
        'DEFAULT_LANGUAGE'
      ) as LanguageCode
      const activeRegion = requireConfirmedRegion()
      await bootRegion(activeRegion, {
        language,
        cause: 'confirmed_cold_start'
      })
      await startDatabaseRuntimeWatchers()
      await dataMigrationService.migrate()
      logger.debug(LogCategory.MAIN, '数据库服务初始化成功')
    } else {
      settleGateOk('dbReady')
      logger.debug(
        LogCategory.MAIN,
        '[Initialization] 数据库门控未就绪 (LANGUAGE_CONFIRMED && REGION_CONFIRMED)，延迟初始化数据库...'
      )
    }

    try {
      unifiedModelManager.ensureLoaded()
      logger.debug(LogCategory.MAIN, '统一模型配置初始化成功 (含云端服务商)')
    } catch (error) {
      logger.error(LogCategory.MAIN, '统一模型配置初始化失败:', error)
    }

    settleGateOk('phaseAGate')

    LicenseService.getInstance()
      .restoreFromOfflineLicenseIfNeeded()
      .catch(err => {
        logger.error(LogCategory.SYSTEM, '[License] 从离线授权恢复 userTierData 失败:', err)
      })

    networkInterceptorService.initialize().catch(err => {
      logger.error(LogCategory.SYSTEM, '网络拦截服务初始化失败:', err)
    })

    logger.debug(LogCategory.MAIN, '配置阶段最小服务初始化完成')
  } catch (error) {
    // 兜底唤醒 dbReady 门闸（first-settle-wins，幂等），避免早于 initDatabaseCore 的异常导致等待方永挂
    settleGateFailed('dbReady', error)
    logger.error(LogCategory.MAIN, '最小服务初始化失败:', error)
    try {
      require('fs').writeSync(
        2,
        '[CRASH] ' + ((error as Error)?.message || (error as Error)?.stack || String(error)) + '\n'
      )
    } catch {}
    throw error
  } finally {
    if (isStartupGatesInitialized() && !isGateSettled('dbReady')) {
      settleGateFailed(
        'dbReady',
        new Error('initializeMinimalServices exited without settling dbReady')
      )
    }
  }
}

/**
 * 延后启动链唯一编排器（Spec §2.3 / Ticket 02）：
 * - 门控 `isDatabaseGateReady()` 严格置于 `setInitializationPhaseStarted(true)` 之前早退；
 * - 共享单飞 `deferredStartupPromise` + 四态 `DeferredStartupPhase`，失败清空以便重试重入。
 */
export async function initializeFullServices(): Promise<void> {
  if (!isDatabaseGateReady()) {
    logger.debug(
      LogCategory.MAIN,
      '[Initialization] 数据库门控未就绪 (LANGUAGE_CONFIRMED && REGION_CONFIRMED)，延后 initializeFullServices'
    )
    return
  }
  if (deferredStartupPromise) {
    return deferredStartupPromise
  }
  if (initializationPhaseStarted) {
    logger.warn(LogCategory.MAIN, '完整初始化已启动，忽略重复调用')
    return
  }
  setInitializationPhaseStarted(true)
  setDeferredStartupPhase('running')

  deferredStartupPromise = (async () => {
    try {
      // 1. 数据库后台监听器、云端设备注册与在线授权校验（原 runDeferredStartupChain 合并收口）
      await startDatabaseRuntimeWatchers().catch(err => {
        logger.warn(LogCategory.MAIN, '[Deferred] 数据库后台监听器启动异常:', err)
      })

      try {
        const machineId = SystemIdentityService.getInstance().getMachineId()
        const supabaseClient = createSupabaseClient(
          WORKSPACE_CONSTANTS.SUPABASE_URL,
          WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
          machineId
        )
        cloudAnalysisService.setSupabaseClient(supabaseClient)
        cloudAnalysisService.setIdentityProvider(SystemIdentityService.getInstance())
        await cloudAnalysisService.initialize()
        mark('cloud:registered')
        settleGateOk('cloudReady')
      } catch (err) {
        settleGateFailed('cloudReady', err)
        logger.warn(LogCategory.MAIN, '[Deferred] 系统身份 Supabase 注册未完成 (可能离线):', err)
      }

      try {
        const licenseResult = await LicenseService.getInstance().checkLicenseStatus(true)
        mark('license:online')
        if (licenseResult.status === LicenseStatus.AUTHORIZED) {
          await ConfigOrchestrator.getInstance().updateValue('MACHINE_REGISTERED', true)
          void initializeLlamaServer().catch(err => {
            logger.warn(LogCategory.MAIN, '[LlamaServer] 延迟健康检查异常:', err)
          })
        }
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[Deferred] 后台授权校验异常:', err)
      }

      await ffmpegService.initialize().catch(err => {
        logger.warn(LogCategory.MAIN, '[Deferred] FFmpeg 服务初始化异常:', err)
      })

      if (!ConfigOrchestrator.getInstance().getValue<boolean>('IS_FIRST_RUN')) {
        void initializeHardwareDetection(false)
      }

      logger.debug(LogCategory.MAIN, '进入初始化阶段，开始完整服务初始化...')
      logger.debug(LogCategory.MAIN, '正在初始化统一AI服务...')

      // 无条件绑定引擎桥接至休眠协调器，确保云端启动后运行期切回本地模式时仍具备休眠控制能力
      try {
        const { engineBridgeService } = await import('../runtime-services/engine-bridge')
        moduleHibernationCoordinator.setEngineBridgeService(engineBridgeService)
      } catch {}

      const fullInitMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')

      if (isExternalEngineDisabledMode(fullInitMode)) {
        markEngineSkippedIfUnset()
        logger.debug(LogCategory.MAIN, `当前为 ${fullInitMode} 模式，跳过本地 AI 引擎初始化`)
      } else {
        logger.debug(LogCategory.MAIN, '本地模式：启动阶段自适应拉起 Tier 2 引擎模型推理服务')
        // 启动阶段在初始化 AI 服务前，确保外部 Tier 2 引擎与模型推理服务就绪（避免 waitForModelReady 超时）
        if (shouldSkipAIServiceInTest()) {
          markEngineSkippedIfUnset()
        } else {
          try {
            const { engineBridgeService } = await import('../runtime-services/engine-bridge')
            const targetMode = analysisQueueService.determineIntentMode()
            if (!targetMode) {
              markEngineSkippedIfUnset()
              logger.debug(
                LogCategory.MAIN,
                '[EngineBridge] 启动阶段判定当前无需拉起引擎模型（分析模式为标准分析且无高维修正需求）'
              )
            } else {
              logger.debug(
                LogCategory.MAIN,
                `[EngineBridge] 启动阶段自适应拉起 Tier 2 引擎模型，目标意图: ${targetMode}`
              )
              const res = await engineBridgeService.ensureMode(targetMode)
              mark(res.ok ? 'engine:ready' : 'engine:failed')
              if (res.ok) {
                logger.debug(
                  LogCategory.MAIN,
                  `[EngineBridge] Tier 2 引擎模型推理服务已就绪 (${targetMode})`
                )
              } else if (res.code === 'no_model_installed' || res.code === 'no_engine_installed') {
                logger.info(
                  LogCategory.MAIN,
                  `[EngineBridge] 启动阶段前置条件未满足 (${res.code}): ${res.error}`
                )
              } else {
                logger.warn(LogCategory.MAIN, `[EngineBridge] 引擎模型服务拉起告警: ${res.error}`)
              }
            }
          } catch (err) {
            mark('engine:failed')
            logger.warn(LogCategory.MAIN, '[EngineBridge] 启动阶段拉起引擎模型服务失败:', err)
          }
        }
      }

      // PRD-0044：MODEL_STORAGE_PATH 配置键删除；内置元数据底座迁移按默认底座目录（userData/models）静默执行
      // （迁移进度 IPC 已随「内置模型迁移链」清退，服务仅做文件迁移并写日志）
      const modelStoragePath = unifiedModelManager.getModelBaseDir()
      try {
        await modelMigrationService.migrateModels(modelStoragePath)
      } catch (err) {
        logger.error(LogCategory.MAIN, '内置模型后台静默迁移失败:', err)
      }

      // Inject ModelManager into multiModalModelService
      multiModalModelService.setModelManager(unifiedModelManager)

      if (!globalLlamaIndexService) {
        const service = LlamaIndexAIService.getInstance(
          ConfigOrchestrator.getInstance(),
          llamaServerService,
          ConfigOrchestrator.getInstance()
        )

        if (!service) {
          logger.error(LogCategory.MAIN, '无法获取 LlamaIndexAIService 实例')
          throw new Error('无法获取 LlamaIndexAIService 实例')
        }

        setGlobalLlamaIndexService(service)
      }

      if (globalLlamaIndexService) {
        ensureLlamaIndexServiceBound(globalLlamaIndexService)
      }

      if (globalLlamaIndexService) {
        try {
          if (!globalLlamaIndexService.isInitialized()) {
            // 单元/集成测试环境下跳过 AI 服务初始化（使用 mock 数据），E2E 端到端测试不跳过真实 AI 初始化
            if (shouldSkipAIServiceInTest()) {
              logger.debug(LogCategory.MAIN, '[Test] 集成测试环境跳过 AI 服务初始化')
            } else {
              await globalLlamaIndexService.initialize()
            }
          }
          logger.debug(LogCategory.MAIN, '统一AI服务初始化成功')
        } catch (error) {
          const errCode = (error as any)?.code
          let targetError = ErrorNormalizer.normalize(
            error,
            AIErrorType.SERVER_START_FAILED,
            'main:initializeFullServices'
          )
          const isNoEngineOrDegraded =
            errCode === 'no_engine_installed' ||
            errCode === 'no_model_installed' ||
            targetError.code === AIErrorType.ENGINE_NOT_FOUND ||
            targetError.code === AIErrorType.MODEL_NOT_FOUND

          if (isNoEngineOrDegraded) {
            logger.info(
              LogCategory.MAIN,
              `[initialization] 本地生成式引擎或模型尚未安装 (${targetError.code || errCode})，系统转由基础 AI 引擎全程保底，不广播错误弹窗`
            )
          } else {
            logger.error(LogCategory.MAIN, '统一AI服务初始化失败，等待用户手动重试:', error)
            try {
              const service = LlamaIndexAIService.getInstance() as any

              if (service && service.lastInitError) {
                const priorityMap: Record<string, number> = {
                  GPU_DRIVER_OUTDATED: 1,
                  INSUFFICIENT_VRAM: 1,
                  MODEL_OUT_OF_MEMORY: 1,
                  INSUFFICIENT_MEMORY: 2,
                  GPU_NOT_AVAILABLE: 2,
                  MODEL_LOAD_FAILED: 3,
                  MODEL_NOT_FOUND: 3,
                  MODEL_CORRUPTED: 3,
                  FREQUENT_CRASH: 3,
                  SERVER_START_FAILED: 4,
                  SERVICE_SWITCH_FAILED: 4,
                  MODEL_SWITCH_FAILED: 4,
                  CONFIG_INVALID: 5,
                  CONNECTION_FAILED: 5,
                  NETWORK_ERROR: 5,
                  SERVER_CRASHED: 5
                }
                const existingPriority = priorityMap[service.lastInitError.code || ''] ?? 99
                const incomingPriority = priorityMap[targetError.code || ''] ?? 99
                if (existingPriority < incomingPriority) {
                  targetError = service.lastInitError
                }
              }

              BrowserWindow.getAllWindows().forEach(win => {
                if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
                  win.webContents.send('ai-service:error', targetError)
                }
              })
            } catch (normalizeError) {
              logger.error(LogCategory.MAIN, '规范化或广播AI初始化错误失败:', normalizeError)
            }
          }
        } finally {
          // 保证无论 AI 引擎是否就绪，工作区目录上下文服务 100% 成功注入
          if (databaseService.db && !directoryContextService) {
            setDirectoryContextService(new DirectoryContextService(globalLlamaIndexService))
            logger.debug(LogCategory.MAIN, '目录上下文服务已初始化')
          }
        }
      }

      // 启动时序铁律 (§3.1): 先执行 DB 绑定同步对账、冷启动回收自愈与 200ms 域 B 快路径校验，再拉起 Omni
      try {
        const { modularResourceService } =
          await import('../runtime-services/system/modular-resource-service')
        modularResourceService.reconcileBuiltinModuleBindingsSync()
        await modularResourceService.reconcileOnStartup()
        const fastReadyResult = await modularResourceService.runFastReadyBarrier(200)
        logger.info(
          LogCategory.MAIN,
          `[ModularResource] 启动期绑定对账与快路径校验完成 (root=${fastReadyResult.rootStatus}, timedOut=${fastReadyResult.timedOut})`
        )
      } catch (modInitErr) {
        logger.error(
          LogCategory.MAIN,
          '[ModularResource] 启动期数据库或插件对账发生致命异常，中止 Omni 拉起:',
          modInitErr
        )
        throw modInitErr
      }

      // 初始化常驻微服务 (Omni 原生微服务) —— 必须在对账与快路径校验之后启动
      const { omniService } = await import('../runtime-services/system/omni-service')
      await omniService.start().catch(err => {
        logger.error(LogCategory.MAIN, '[OmniService] 原生微服务启动失败:', err)
      })
      mark('omni:ready')
      // 延迟绑定 ConfigDbManager Push/Pull 双通道自愈（不阻塞启动关键路径）
      void registerConfigDbTaxonomySelfHeal()

      logger.debug(LogCategory.MAIN, '正在初始化核心引擎...')
      try {
        const adapters = await createCoreEngineAdapters()
        const resourcesPath = ResourceLocator.getBaseResourceDir()

        const rendererConfig = ConfigOrchestrator.getInstance().getConfig()
        const defaultLanguage = (rendererConfig.language ||
          ConfigOrchestrator.getInstance().getValue<LanguageCode>('DEFAULT_LANGUAGE') ||
          'zh-CN') as LanguageCode
        const queueConcurrency =
          ConfigOrchestrator.getInstance().getValue<number>('QUEUE_MAX_CONCURRENCY') ?? 3
        const queueBatchSize =
          ConfigOrchestrator.getInstance().getValue<number>('QUEUE_BATCH_SIZE') ?? 10
        const aiTemperature =
          ConfigOrchestrator.getInstance().getValue<number>('MODEL_TEMPERATURE') ?? 0.2
        const aiMaxTokens =
          ConfigOrchestrator.getInstance().getValue<number>('MODEL_MAX_TOKENS') ?? 2048
        const aiTimeout =
          ConfigOrchestrator.getInstance().getValue<number>('AI_REQUEST_TIMEOUT') ?? 300000
        const errorMaxRetries =
          ConfigOrchestrator.getInstance().getValue<number>('ERROR_MAX_RETRIES') ?? 3
        const errorRetryDelay =
          ConfigOrchestrator.getInstance().getValue<number>('ERROR_RETRY_DELAY') ?? 1000

        const engine = createCoreEngine(adapters, {
          language: defaultLanguage,
          resourcesPath,
          errorRecovery: {
            maxRetries: errorMaxRetries,
            retryDelay: errorRetryDelay,
            fileProcessingTimeout: aiTimeout,
            aiRequestTimeout: aiTimeout,
            unitRecognitionTimeout: 5000
          },
          queue: {
            maxConcurrency: queueConcurrency,
            batchSize: queueBatchSize,
            enableAutoRetry: true
          },
          ai: {
            temperature: aiTemperature,
            maxTokens: aiMaxTokens,
            timeout: aiTimeout,
            enableMultimodal: true
          }
        })
        setCoreEngine(engine)

        if (coreEngine) {
          await coreEngine.initialize()
          coreEngine.on('event', (event: unknown) => {
            const allWindows = BrowserWindow.getAllWindows()
            allWindows.forEach(win => {
              win.webContents.send('core-engine-event', event)
            })
          })
        }

        logger.info(LogCategory.MAIN, '核心引擎初始化成功')
      } catch (error) {
        logger.error(LogCategory.MAIN, '核心引擎初始化失败:', error)
      }

      logger.debug(LogCategory.MAIN, '正在初始化文件监听服务...')
      try {
        await fileWatcherService.initialize()
        logger.debug(LogCategory.MAIN, '文件监听服务初始化成功')
      } catch (error) {
        logger.error(LogCategory.MAIN, '文件监听服务初始化失败:', error)
      }

      logger.debug(LogCategory.MAIN, '正在初始化分析队列服务...')
      try {
        await analysisQueueService.initialize()
        logger.debug(LogCategory.MAIN, '分析队列服务初始化成功')
      } catch (error) {
        logger.error(LogCategory.MAIN, '[analysis-queue] 分析队列服务初始化失败:', error)
      }

      // 应用启动时，若用户是 Pro/VIP 会员，自动唤醒待续作长视频 (ISS-66)
      try {
        const tierData = userTierService.getCachedData()
        if (tierData?.tier && tierData.tier !== UserTier.FREE) {
          analysisQueueService.requeueIncompleteVideos().catch(err => {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              '[analysis-queue] 启动时唤醒待续作长视频失败:',
              err
            )
          })
        }
      } catch {}

      // 队列初始化完成后，若存在待办任务且处于可用模式，自动启动分析队列循环
      try {
        const mode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
        if (mode !== 'disabled' && analysisQueueService.hasPendingItems()) {
          logger.info(LogCategory.MAIN, '[analysis-queue] 检测到待办任务，自动启动分析队列循环')
          void analysisQueueService.start()
        }
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[analysis-queue] 自动启动分析队列失败:', err)
      }

      registerServiceHealthChecks()
      const orchestrator = ConfigOrchestrator.getInstance()

      // 启动 AI Skill API 协调器 (由全局配置 ENABLE_AI_SKILL_API 与设置页驱动)
      try {
        const { aiSkillApiReconciler } =
          await import('../runtime-services/system/ai-skill-reconciler')
        const { aiSkillApiService } = await import('../runtime-services/ai-skill-api-service')
        const initialEnabled = Boolean(
          orchestrator.getValue<boolean>('ENABLE_AI_SKILL_API') ?? false
        )
        await aiSkillApiReconciler.initialize(initialEnabled)

        orchestrator.onValueChange<boolean>('ENABLE_AI_SKILL_API', enabled => {
          aiSkillApiReconciler.setDesired(Boolean(enabled)).catch(err => {
            logger.warn(LogCategory.SYSTEM, '[AISkillApiReconciler] setDesired 失败:', err)
          })
        })

        app.once('before-quit', async () => {
          try {
            await Promise.race([
              aiSkillApiReconciler.shutdown(),
              new Promise(resolve => setTimeout(resolve, 2500))
            ])
          } catch (stopErr) {
            logger.warn(LogCategory.SYSTEM, '[AISkillApiReconciler] before-quit 停止失败:', stopErr)
          }
        })

        process.on('exit', () => {
          try {
            aiSkillApiService.syncCleanupOnExit()
          } catch {}
        })
      } catch (skillErr) {
        logger.warn(LogCategory.SYSTEM, '[AISkillApiReconciler] 初始化启动失败:', skillErr)
      }

      logger.info(LogCategory.MAIN, '初始化阶段完成，所有服务已初始化')
      logger.debug(LogCategory.MAIN, '开始同步云端配置...')

      // 挂载自动更新服务 (支持双轨寻路与探针快速故障转移，与最小阶段共享单飞锁)
      const updatePolicy = getDistributionUpdatePolicy()
      try {
        const { autoUpdateService } = await import('../runtime-services/system/auto-update-service')
        autoUpdateService.initialize()
        if (!updatePolicy.managedByStore) {
          void autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: true })
        }
        logger.debug(LogCategory.MAIN, '[AutoUpdate] 自动更新服务初始化成功')
      } catch (updateErr: any) {
        logger.warn(LogCategory.MAIN, '[AutoUpdate] 自动更新服务初始化失败:', updateErr.message)
      }

      // ST-P1-8：将更新缓存清理与差分基线播种延后至 SchedulerService.runWhenIdle，不阻塞启动关键路径；
      // 商店托管分发（MSIX / Flatpak）跳过 updaterCacheDir 清理与 seedBaselineInstaller。
      if (updatePolicy.managedByStore) {
        logger.info(
          LogCategory.MAIN,
          `[BaselineSeeder] 商店托管分发 (${updatePolicy.channel})，跳过更新缓存清理与差分基线播种`
        )
      } else {
        void import('@pro/perf/scheduler')
          .then(({ getSchedulerService }) => {
            getSchedulerService().runWhenIdle(
              'initialization:updater-cleanup-and-baseline-seed',
              async () => {
                try {
                  const { computeUpdaterCacheDir, seedBaselineInstaller } =
                    await import('../runtime-services/system/installer-baseline-seeder')
                  const localAppData =
                    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
                  const updaterCacheDir = computeUpdaterCacheDir(localAppData)

                  if (
                    await fs.promises.access(updaterCacheDir).then(
                      () => true,
                      () => false
                    )
                  ) {
                    const files = await fs.promises.readdir(updaterCacheDir)
                    for (const f of files) {
                      const isTemp =
                        (f.startsWith('temp-') || f.endsWith('.tmp')) &&
                        f !== 'installer.exe' &&
                        f !== 'pending'
                      if (isTemp) {
                        try {
                          await fs.promises.unlink(path.join(updaterCacheDir, f))
                        } catch (unlinkErr: any) {
                          logger.warn(
                            LogCategory.MAIN,
                            '[Initialization] 清理更新临时文件失败:',
                            unlinkErr?.message
                          )
                        }
                      }
                    }
                  }

                  if (app.isPackaged) {
                    await seedBaselineInstaller({
                      currentVersion: app.getVersion(),
                      localAppDataDir: localAppData,
                      programDataDir: process.env.PROGRAMDATA || path.join(localAppData, '..'),
                      installDir: path.dirname(app.getPath('exe'))
                    })
                  } else {
                    logger.debug(
                      LogCategory.MAIN,
                      '[BaselineSeeder] 非打包开发环境，跳过差分基线播种'
                    )
                  }
                } catch (cleanupErr: any) {
                  logger.warn(
                    LogCategory.MAIN,
                    '[Initialization] 空闲期更新缓存清理/基线播种失败:',
                    cleanupErr?.message
                  )
                }
              },
              { priority: 'normal' }
            )
          })
          .catch(err => {
            logger.warn(LogCategory.MAIN, '[Initialization] 调度空闲期基线播种失败:', err)
          })
      }

      logger.info(LogCategory.MAIN, '完整服务初始化完成')
      setDeferredStartupPhase('ready')
      try {
        const { regionIpcController } = await import('./ipc-handlers/region')
        regionIpcController.broadcastRegionState()
      } catch (broadcastErr) {
        logger.warn(LogCategory.MAIN, '[Initialization] 广播 ready 区域状态失败:', broadcastErr)
      }
      mark('full:done')
    } catch (error) {
      deferredStartupPromise = null
      setInitializationPhaseStarted(false)
      setDeferredStartupPhase('degraded')
      try {
        const { regionIpcController } = await import('./ipc-handlers/region')
        regionIpcController.broadcastRegionState()
      } catch (broadcastErr) {
        logger.warn(LogCategory.MAIN, '[Initialization] 广播 degraded 区域状态失败:', broadcastErr)
      }
      logger.error(LogCategory.MAIN, '服务初始化失败:', error)
      mark('full:done')
      throw error
    }
  })()

  return deferredStartupPromise
}
