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
import { isDeferredTTSActive } from './ipc-handlers'
import {
  llamaServerService,
  multiModalModelService,
  ConfigOrchestrator as AIPackageConfigOrchestrator
} from '@firefly/electron-llamaIndex-service'
import {
  ensureGenerativeServiceInstance,
  resolveGenerativeRuntimePort
} from './runtime-composition'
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
import { getEditionPolicy, type EditionPolicy, type FireflyEdition } from '../../shared/edition'
import { omniService, setOmniConfigValueProvider } from '../runtime-services/system/omni-service'
import { invitationService } from '../runtime-services/invitation/invitation-service'
import { modelMigrationService } from '../runtime-services/llama/model-migration-service'
import { deploymentIntegrityVerifier } from '../runtime-services/llama/deployment-integrity-verifier'
import { aiErrorHandler } from '../runtime-services/ai/ai-error-handler'
import { dataMigrationService } from '../runtime-services/system/data-migration-service'
import { createModelCapabilityAdapter } from '../adapters/model-capability-adapter'
import * as path from 'path'
import * as fs from 'fs'
import {
  getRegionHint,
  requireConfirmedRegion,
  resolveDefaultLanguageForRegion,
  setDeferredStartupPhase,
  isQuittingForRegionSwitch,
  shouldBypassDevHotEngine
} from './worktree-env'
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
  registerServiceHealthChecks,
  resetServiceHealthChecksForTest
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
 * 主进程唯一运行时装配根契约（Ticket 02 / Spec §3.3）：
 * 统一按 EditionPolicy 对所有非 LLM 后台副作用子系统执行 construct-or-skip 裁决，
 * 并在 Ticket 03 中进一步挂载 GenerativeRuntimePort。
 */
export {
  composeRuntime,
  getRuntimeComposition,
  type RuntimeComposition
} from './runtime-composition'
import { composeRuntime, getRuntimeComposition } from './runtime-composition'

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

/**
 * 进程级单例订阅：零耦合同步引擎真实运行时上下文窗口与卸载档位至 llamaServerService / HttpClient。
 * 独立于 boundLlamaIndexServices 实例集合执行，确保首次动态 import 失败复位后，同实例重入仍可重试恢复。
 */
function ensureEngineCtxSyncBound(): void {
  if (engineCtxSyncBound) {
    return
  }
  engineCtxSyncBound = true
  void import('../runtime-services/engine-bridge')
    .then(({ engineBridgeService }) => {
      const initialSnap = engineBridgeService.getSnapshot?.()
      const initialCtx = engineBridgeService.getRuntimeContextSize?.()
      const initialRev = initialSnap?.revision ?? initialSnap?.raw?.revision
      const initialInstanceId = initialSnap?.raw?.instance_id ?? null
      const initialIsServing =
        initialSnap?.raw?.status === 'ready' || initialSnap?.raw?.status === 'processing'
      if (initialCtx) {
        llamaServerService?.setContextSize?.(initialCtx, initialRev, initialInstanceId)
      } else if (initialSnap?.raw) {
        llamaServerService?.setContextSize?.(null, initialRev, initialInstanceId)
      }
      if (initialSnap && initialIsServing) {
        llamaServerService?.setOffloadModeFromRuntimeParams?.(
          initialSnap.raw?.runtime_params ?? undefined,
          initialSnap.backend ?? initialSnap.raw?.active_backend ?? initialSnap.raw?.backend,
          initialRev,
          initialInstanceId
        )
      } else if (initialSnap?.raw && !initialIsServing) {
        llamaServerService?.setOffloadModeFromRuntimeParams?.(
          null,
          null,
          initialRev,
          initialInstanceId
        )
      }
      if (typeof engineBridgeService.subscribe === 'function') {
        engineCtxSyncUnsubscribe?.()
        const unsub = engineBridgeService.subscribe(snap => {
          if (!snap) return
          const rev = snap.revision ?? snap.raw?.revision
          const instanceId = snap.raw?.instance_id ?? null
          llamaServerService?.setContextSize?.(snap.runtimeContextSize, rev, instanceId)
          const isServing = snap.raw?.status === 'ready' || snap.raw?.status === 'processing'
          llamaServerService?.setOffloadModeFromRuntimeParams?.(
            isServing ? (snap.raw?.runtime_params ?? undefined) : null,
            isServing ? (snap.backend ?? snap.raw?.active_backend ?? snap.raw?.backend) : null,
            rev,
            instanceId
          )
        })
        engineCtxSyncUnsubscribe = typeof unsub === 'function' ? unsub : null
      }
    })
    .catch(() => {
      engineCtxSyncBound = false
    })
}

export function ensureLlamaIndexServiceBound(
  service: ILlamaIndexAIService | null | undefined
): void {
  if (!service) {
    return
  }
  ensureEngineCtxSyncBound()
  if (boundLlamaIndexServices.has(service as unknown as object)) {
    return
  }
  boundLlamaIndexServices.add(service as unknown as object)

  const emitter = service as unknown as {
    on?: (event: string, listener: (...args: any[]) => void) => void
    listenerCount?: (event: string) => number
    onStatusChange?: (listener: (...args: any[]) => void) => void
    setEnsureLocalServerHandler?: (handler: () => Promise<boolean>) => void
  }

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
            await waitForQueueReady(15_000)
            if (isQuittingForRegionSwitch() || rebuildInFlightCount > 0 || laneBNeedsRecovery) {
              logger.info(
                LogCategory.MAIN,
                '[initialization] 等待队列就绪期间处于切区退出、数据库重建或待恢复态，跳过拉起'
              )
              return
            }
            const currentMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
            if (currentMode !== 'local') {
              logger.info(
                LogCategory.MAIN,
                `[initialization] 等待队列就绪期间引擎模式已变更为 ${currentMode}，跳过拉起`
              )
              return
            }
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
    // 幂等补齐 Omni 配置提供者（确保独立调用 initializeMinimalServices 路径亦完成注入）
    setOmniConfigValueProvider(<T>(key: string) =>
      ConfigOrchestrator.getInstance().getValue<T>(key as any)
    )
    logger.debug(LogCategory.MAIN, '正在初始化配置阶段所需的最小服务...')
    // 固化热更新启动序（Spec v1.4 §3.4 / Ticket 04）：
    // 早于 engineBridgeService.ensureRunning() 与 omniService.start()，先同步注册双引擎 RuntimeAdapter 并启动异步旧槽复检；
    // 商店托管分发（MSIX / Flatpak）跳过冷启动热更新初始化，保持只读沙箱合规。
    if (updatePolicy.managedByStore) {
      logger.info(
        LogCategory.MAIN,
        `[EngineHotUpdate] 商店托管分发 (${updatePolicy.channel})，跳过冷启动热更新适配器注册与旧槽复检`
      )
    } else if (shouldBypassDevHotEngine()) {
      logger.info(
        LogCategory.MAIN,
        '[EngineHotUpdate] 本地开发态默认跳过远程热更新槽位复检，始终运行本地编译/部署产物'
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
    moduleHibernationCoordinator.setTtsActiveChecker(isDeferredTTSActive)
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
        const language = (ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
          resolveDefaultLanguageForRegion(getRegionHint())) as LanguageCode
        await bootRegion(requireConfirmedRegion(), {
          language,
          cause: 'confirmed_cold_start'
        })
        await dataMigrationService.migrate()
      } else {
        settleGateOk('dbReady')
      }

      // 通过编译期+运行时双门禁端口装配生成式运行时（search_free 下返回 null，零实例化）
      if (!globalLlamaIndexService) {
        await ensureGenerativeServiceInstance(ensureLlamaIndexServiceBound)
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
      const runtime = composeRuntime()
      if (!runtime.enabledSubsystems.generativeRuntime) {
        markEngineSkippedIfUnset()
      } else {
        const { engineBridgeService } = await import('../runtime-services/engine-bridge')
        if (runtime.enabledSubsystems.moduleHibernation) {
          moduleHibernationCoordinator.setEngineBridgeService(engineBridgeService)
        }
        const initMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
        if (!isExternalEngineDisabledMode(initMode)) {
          const tier2Online = await engineBridgeService.ensureRunning().catch(() => false)
          mark(tier2Online ? 'engine:ready' : 'engine:failed')
        } else {
          markEngineSkippedIfUnset()
        }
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
      const language = (ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
        resolveDefaultLanguageForRegion(getRegionHint())) as LanguageCode
      const activeRegion = requireConfirmedRegion()
      await bootRegion(activeRegion, {
        language,
        cause: 'confirmed_cold_start'
      })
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

export type BackgroundWarmupState = 'idle' | 'running' | 'completed' | 'aborted'

export interface BackgroundWarmupStatus {
  state: BackgroundWarmupState
  failedSteps: string[]
}

interface SignalHandle {
  promise: Promise<void>
  resolve: () => void
  settled: boolean
}

function createSignalHandle(): SignalHandle {
  let resolveFn!: () => void
  const promise = new Promise<void>(resolve => {
    resolveFn = resolve
  })
  const handle: SignalHandle = {
    promise,
    settled: false,
    resolve: () => {
      if (!handle.settled) {
        handle.settled = true
        resolveFn()
      }
    }
  }
  return handle
}

/** Phase 2 后台预热单飞句柄与状态（Spec §3.2） */
let backgroundWarmupPromise: Promise<void> | null = null
let backgroundWarmupState: BackgroundWarmupState = 'idle'
let laneAFailedSteps: string[] = []
let laneBFailedSteps: string[] = []
let warmupEpoch = 0
let laneBEpoch = 0
let rebuildInFlightCount = 0
let laneAInFlight = false
let laneBInFlight = false
let laneBInterruptedByRebuild = false
let laneBNeedsRecovery = false
let aiSkillApiHooksRegistered = false
let tierReadySignal: SignalHandle | null = null
let queueReadySignal: SignalHandle | null = null
let localStackReadySignal: SignalHandle | null = null

function settleAllPendingSignals(): void {
  tierReadySignal?.resolve()
  queueReadySignal?.resolve()
  localStackReadySignal?.resolve()
}

function recordWarmupFailure(epoch: number, lane: 'A' | 'B', step: string, err: unknown): void {
  logger.warn(LogCategory.MAIN, `[BackgroundWarmup] ${step} 失败:`, err)
  if (epoch !== warmupEpoch) {
    return
  }
  const bucket = lane === 'A' ? laneAFailedSteps : laneBFailedSteps
  if (!bucket.includes(step)) {
    bucket.push(step)
  }
}

function markWarmupAborted(epoch: number): void {
  if (epoch !== warmupEpoch) {
    return
  }
  backgroundWarmupPromise = null
  backgroundWarmupState = 'aborted'
}

async function waitForSignalWithTimeout(
  signal: SignalHandle | null,
  label: string,
  timeoutMs: number
): Promise<void> {
  if (backgroundWarmupState !== 'running' || !signal || signal.settled) {
    return
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  let timedOut = false
  try {
    await Promise.race([
      signal.promise,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
  if (timedOut) {
    logger.warn(
      LogCategory.MAIN,
      `[BackgroundWarmup] 等待 ${label} 超时 (${timeoutMs}ms)，继续执行后续逻辑`
    )
  }
}

export function getBackgroundWarmupPromise(): Promise<void> | null {
  return backgroundWarmupPromise
}

export function getBackgroundWarmupStatus(): BackgroundWarmupStatus {
  const merged: string[] = []
  for (const step of laneAFailedSteps) {
    if (!merged.includes(step)) merged.push(step)
  }
  for (const step of laneBFailedSteps) {
    if (!merged.includes(step)) merged.push(step)
  }
  return {
    state: backgroundWarmupState,
    failedSteps: merged
  }
}

export function waitForTierReady(timeoutMs: number): Promise<void> {
  return waitForSignalWithTimeout(tierReadySignal, 'tierReady', timeoutMs)
}

export function waitForQueueReady(timeoutMs: number): Promise<void> {
  return waitForSignalWithTimeout(queueReadySignal, 'queueReady', timeoutMs)
}

/**
 * 协作取消在途 Phase 2 Lane B 并等待其收口（供 DEFAULT_LANGUAGE 切语种等关库重建入口调用）。
 * 使用引用计数支持并发切语种安全互斥；返回是否实际中断了在途 Lane B。
 */
export async function requestLocalStackCancelAndWait(): Promise<boolean> {
  rebuildInFlightCount += 1
  const signal = localStackReadySignal
  if (!laneBInFlight && (backgroundWarmupState !== 'running' || !signal || signal.settled)) {
    return false
  }
  if (signal && !signal.settled) {
    await signal.promise
  }
  return laneBInterruptedByRebuild
}

/**
 * 切语种重建 finally 必调，递减重建引用计数并原子返回重建窗口内是否曾中断过 Lane B，
 * 防止 Phase 1→2 边界被误杀永不补跑或污染后续 retryDeferredStartup。
 */
export function resetLocalStackCancelFlag(rebuildSucceeded = true): boolean {
  rebuildInFlightCount = Math.max(0, rebuildInFlightCount - 1)
  if (rebuildInFlightCount > 0) {
    return false
  }
  const interrupted = laneBInterruptedByRebuild
  laneBInterruptedByRebuild = false
  if (!rebuildSucceeded) {
    if (interrupted) {
      laneBNeedsRecovery = true
      if (backgroundWarmupState === 'running') {
        backgroundWarmupState = 'aborted'
        backgroundWarmupPromise = null
      }
    }
    return interrupted
  }
  const shouldResume = interrupted || laneBNeedsRecovery
  laneBNeedsRecovery = false
  return shouldResume
}

/** 单测专用状态复位：推进 epoch 前先 settle 全部未决句柄，防止旧用例异步微任务串台或永挂 */
export function resetInitializationStateForTest(): void {
  settleAllPendingSignals()
  warmupEpoch += 1
  laneBEpoch += 1
  deferredStartupPromise = null
  backgroundWarmupPromise = null
  backgroundWarmupState = 'idle'
  laneAFailedSteps = []
  laneBFailedSteps = []
  rebuildInFlightCount = 0
  laneAInFlight = false
  laneBInFlight = false
  laneBInterruptedByRebuild = false
  laneBNeedsRecovery = false
  aiSkillApiHooksRegistered = false
  tierReadySignal = null
  queueReadySignal = null
  localStackReadySignal = null
  setInitializationPhaseStarted(false)
  resetServiceHealthChecksForTest()
}

/**
 * Phase 2 Lane A（联网、权益与授权泳道）：
 * 严格按序执行 userTierService.initialize → checkLicenseStatus(true) → cloudAnalysisService.initialize(15s) → hardwareDetection。
 */
async function runLaneA(epoch: number): Promise<void> {
  const myTierSignal = tierReadySignal
  const shouldAbort = (): boolean => {
    if (epoch !== warmupEpoch) return true
    if (isQuittingForRegionSwitch()) {
      markWarmupAborted(epoch)
      return true
    }
    return false
  }

  laneAInFlight = true
  try {
    const runtime = getRuntimeComposition()
    if (!runtime.enabledSubsystems.cloudAccountAndLicense) {
      // 萤核千寻（search_free）无云端账号/许可刷新/云端设备注册能力，跳过联网初始化并放行下游信号
      myTierSignal?.resolve()
      if (!isGateSettled('cloudReady') && epoch === warmupEpoch) {
        settleGateFailed('cloudReady', new Error('EDITION_CLOUD_DISABLED'))
      }
      if (!shouldAbort()) {
        try {
          await initializeHardwareDetection()
        } catch (err) {
          recordWarmupFailure(epoch, 'A', 'initializeHardwareDetection', err)
        }
      }
      return
    }

    // 1. userTierService.initialize()（保持第 1 步确保 onLicenseConfirmed 已绑定，无论成败均 resolve tierReady）
    try {
      if (shouldAbort()) return
      await userTierService.initialize()
    } catch (err) {
      recordWarmupFailure(epoch, 'A', 'userTierService.initialize', err)
    } finally {
      myTierSignal?.resolve()
    }

    // 2. LicenseService.checkLicenseStatus(true)（前置到云端注册前，避免断网被 15s 云端超时拖累）
    if (shouldAbort()) return
    try {
      const licenseResult = await LicenseService.getInstance().checkLicenseStatus(true)
      if (shouldAbort()) return
      if (epoch === warmupEpoch) {
        mark('license:online')
      }
      if (licenseResult.status === LicenseStatus.AUTHORIZED) {
        await ConfigOrchestrator.getInstance().updateValue('MACHINE_REGISTERED', true)
        if (shouldAbort()) return
        void initializeLlamaServer().catch(err => {
          logger.warn(LogCategory.MAIN, '[LlamaServer] 延迟健康检查异常:', err)
        })
      }
    } catch (err) {
      recordWarmupFailure(epoch, 'A', 'licenseService.checkLicenseStatus', err)
    }

    // 3. 云端设备注册（仅在 !isGateSettled('cloudReady') 时执行，15s 超时保护）
    if (shouldAbort()) return
    if (!isGateSettled('cloudReady')) {
      let cloudTimeoutTimer: ReturnType<typeof setTimeout> | null = null
      try {
        const machineId = SystemIdentityService.getInstance().getMachineId()
        const supabaseClient = createSupabaseClient(
          WORKSPACE_CONSTANTS.SUPABASE_URL,
          WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
          machineId
        )
        cloudAnalysisService.setSupabaseClient(supabaseClient)
        cloudAnalysisService.setIdentityProvider(SystemIdentityService.getInstance())
        const timeoutErr = new Error('cloudAnalysisService.initialize timeout (15000ms)')
        const cloudInitPromise = cloudAnalysisService.initialize()
        // 防止超时后晚到的 reject 触发 unhandledRejection
        void cloudInitPromise.catch(() => {})
        await Promise.race([
          cloudInitPromise,
          new Promise<never>((_, reject) => {
            cloudTimeoutTimer = setTimeout(() => reject(timeoutErr), 15_000)
          })
        ])
        if (epoch === warmupEpoch) {
          mark('cloud:registered')
          settleGateOk('cloudReady')
        }
      } catch (err) {
        if (epoch === warmupEpoch) {
          settleGateFailed('cloudReady', err)
        }
        recordWarmupFailure(epoch, 'A', 'cloudAnalysisService.initialize', err)
      } finally {
        if (cloudTimeoutTimer !== null) {
          clearTimeout(cloudTimeoutTimer)
        }
      }
    }

    // 4. 非首次运行后台硬件探测
    if (shouldAbort()) return
    if (!ConfigOrchestrator.getInstance().getValue<boolean>('IS_FIRST_RUN')) {
      try {
        void initializeHardwareDetection(false)
      } catch (err) {
        recordWarmupFailure(epoch, 'A', 'initializeHardwareDetection', err)
      }
    }
  } finally {
    if (epoch === warmupEpoch) {
      laneAInFlight = false
    }
  }
}

/**
 * Phase 2 Lane B（本地重服务泳道，支持切语种重建后独立补跑）：
 * 逐项 try/catch 故障隔离、绝不回滚 startupPhase、不等 Lane A 独立收口健康检查与 localStackReady。
 */
async function runLaneB(epoch: number, myLaneBEpoch: number): Promise<void> {
  const myQueueSignal = queueReadySignal
  const myLocalStackSignal = localStackReadySignal
  const shouldStop = (): 'stale' | 'quitting' | 'rebuild' | null => {
    if (epoch !== warmupEpoch || myLaneBEpoch !== laneBEpoch) {
      return 'stale'
    }
    if (isQuittingForRegionSwitch()) {
      markWarmupAborted(epoch)
      return 'quitting'
    }
    if (rebuildInFlightCount > 0) {
      laneBInterruptedByRebuild = true
      return 'rebuild'
    }
    return null
  }

  laneBInFlight = true
  laneBInterruptedByRebuild = false
  let engineStartedByRun = false
  let omniStartedByRun = false
  try {
    // 1. FFmpeg 服务初始化
    if (shouldStop()) return
    try {
      await ffmpegService.initialize()
    } catch (err) {
      recordWarmupFailure(epoch, 'B', 'ffmpegService.initialize', err)
    }

    // 2. 外部 AI 引擎桥接、模型迁移与 LlamaIndexAIService.initialize()
    if (shouldStop()) return
    const runtimeB = getRuntimeComposition()
    // 无条件绑定引擎桥接至休眠协调器，确保云端启动后运行期切回本地模式时仍具备休眠控制能力
    if (
      runtimeB.enabledSubsystems.moduleHibernation &&
      runtimeB.enabledSubsystems.generativeRuntime
    ) {
      try {
        const { engineBridgeService } = await import('../runtime-services/engine-bridge')
        moduleHibernationCoordinator.setEngineBridgeService(engineBridgeService)
      } catch (err) {
        recordWarmupFailure(epoch, 'B', 'engineBridgeService.bindHibernation', err)
      }
    }

    if (shouldStop()) return
    const fullInitMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    if (!runtimeB.enabledSubsystems.generativeRuntime) {
      markEngineSkippedIfUnset()
      logger.debug(
        LogCategory.MAIN,
        '萤核千寻（search_free）仅使用检索式引擎，跳过生成式引擎连接与拉起'
      )
    } else if (isExternalEngineDisabledMode(fullInitMode)) {
      markEngineSkippedIfUnset()
      logger.debug(LogCategory.MAIN, `当前为 ${fullInitMode} 模式，跳过本地 AI 引擎初始化`)
    } else if (shouldSkipAIServiceInTest()) {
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
          // 执行前二次核对 AI_SERVICE_MODE，若窗口内已切禁用/云端则跳过拉起
          const modeBeforeLaunch =
            ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
          if (isExternalEngineDisabledMode(modeBeforeLaunch)) {
            markEngineSkippedIfUnset()
            logger.debug(
              LogCategory.MAIN,
              `[EngineBridge] 拉起前检测到模式已切为 ${modeBeforeLaunch}，跳过拉起`
            )
          } else {
            logger.debug(
              LogCategory.MAIN,
              `[EngineBridge] 启动阶段自适应拉起 Tier 2 引擎模型，目标意图: ${targetMode}`
            )
            const res = await engineBridgeService.ensureMode(targetMode)
            engineStartedByRun = true
            // 返回后二次核对 AI_SERVICE_MODE 与切区退出态，若窗口内已切禁用/云端或切区退出则补调 shutdown()
            const modeAfterLaunch =
              ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
            if (isExternalEngineDisabledMode(modeAfterLaunch) || isQuittingForRegionSwitch()) {
              logger.info(
                LogCategory.MAIN,
                `[EngineBridge] 拉起返回后检测到模式已切为 ${modeAfterLaunch} 或正在切区退出，补调 shutdown()`
              )
              engineStartedByRun = false
              await engineBridgeService.shutdown().catch(shutdownErr => {
                logger.warn(LogCategory.MAIN, '[EngineBridge] 补调 shutdown 失败:', shutdownErr)
              })
            } else {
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
          }
        }
      } catch (err) {
        mark('engine:failed')
        recordWarmupFailure(epoch, 'B', 'engineBridgeService.ensureMode', err)
      }
    }

    if (shouldStop()) return
    // PRD-0044：MODEL_STORAGE_PATH 配置键删除；内置元数据底座迁移按默认底座目录（userData/models）静默执行
    try {
      const modelStoragePath = unifiedModelManager.getModelBaseDir()
      await modelMigrationService.migrateModels(modelStoragePath)
    } catch (err) {
      recordWarmupFailure(epoch, 'B', 'modelMigrationService.migrateModels', err)
    }

    if (shouldStop()) return
    const generativePort = await resolveGenerativeRuntimePort({
      bindService: ensureLlamaIndexServiceBound
    })
    if (!generativePort.enabled || !runtimeB.enabledSubsystems.generativeRuntime) {
      logger.debug(
        LogCategory.MAIN,
        '萤核千寻（search_free）跳过生成式运行时初始化与语言模型健康检查'
      )
    } else if (globalLlamaIndexService) {
      try {
        if (!globalLlamaIndexService.isInitialized()) {
          if (shouldSkipAIServiceInTest()) {
            logger.debug(LogCategory.MAIN, '[Test] 集成测试环境跳过 AI 服务初始化')
          } else {
            const initResult = await generativePort.initialize()
            if (!initResult.ok) {
              const initErr = new Error(
                initResult.message || 'Generative runtime init failed'
              ) as Error & {
                code?: string
              }
              initErr.code = initResult.code
              throw initErr
            }
          }
          logger.debug(LogCategory.MAIN, '统一AI服务初始化成功')
        } else {
          logger.debug(LogCategory.MAIN, '统一AI服务初始化成功')
        }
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
          recordWarmupFailure(epoch, 'B', 'llamaIndexAIService.initialize', error)
          try {
            const service = globalLlamaIndexService as any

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
        if (databaseService.db && !directoryContextService) {
          setDirectoryContextService(new DirectoryContextService(globalLlamaIndexService))
          logger.debug(LogCategory.MAIN, '目录上下文服务已初始化')
        }
      }
    }

    // 3. Omni 原生微服务启动、CoreEngine、分析队列与文件监听
    if (shouldStop()) return
    try {
      const { omniService: omniRuntime } = await import('../runtime-services/system/omni-service')
      await omniRuntime.start()
      omniStartedByRun = true
      if (epoch === warmupEpoch) {
        mark('omni:ready')
      }
      // 切区退出二次检查：若 start() 返回时已进入切区退出则立即 stop() 防僵尸子进程
      if (isQuittingForRegionSwitch()) {
        markWarmupAborted(epoch)
        omniStartedByRun = false
        await omniRuntime.stop().catch(() => {})
        return
      }
    } catch (err) {
      recordWarmupFailure(epoch, 'B', 'omniService.start', err)
    }

    if (shouldStop()) return
    // 延迟绑定 ConfigDbManager Push/Pull 双通道自愈（不阻塞启动关键路径）
    void registerConfigDbTaxonomySelfHeal().catch(err => {
      recordWarmupFailure(epoch, 'B', 'registerConfigDbTaxonomySelfHeal', err)
    })

    if (shouldStop()) return
    logger.debug(LogCategory.MAIN, '正在初始化核心引擎...')
    try {
      const adapters = await createCoreEngineAdapters()
      const resourcesPath = ResourceLocator.getBaseResourceDir()

      const rendererConfig = ConfigOrchestrator.getInstance().getConfig()
      const defaultLanguage = (rendererConfig.language ||
        ConfigOrchestrator.getInstance().getValue<LanguageCode>('DEFAULT_LANGUAGE') ||
        resolveDefaultLanguageForRegion(getRegionHint())) as LanguageCode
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
            if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send('core-engine-event', event)
            }
          })
        })
      }

      logger.info(LogCategory.MAIN, '核心引擎初始化成功')
    } catch (error) {
      recordWarmupFailure(epoch, 'B', 'coreEngine.initialize', error)
    }

    // 严格先初始化分析队列，再初始化文件监听服务（Spec §2.1 / AC-3）
    if (shouldStop()) return
    logger.debug(LogCategory.MAIN, '正在初始化分析队列服务...')
    try {
      await analysisQueueService.initialize()
      logger.debug(LogCategory.MAIN, '分析队列服务初始化成功')
    } catch (error) {
      recordWarmupFailure(epoch, 'B', 'analysisQueueService.initialize', error)
    } finally {
      myQueueSignal?.resolve()
    }

    if (shouldStop()) return
    logger.debug(LogCategory.MAIN, '正在初始化文件监听服务...')
    try {
      await fileWatcherService.initialize()
      logger.debug(LogCategory.MAIN, '文件监听服务初始化成功')
    } catch (error) {
      recordWarmupFailure(epoch, 'B', 'fileWatcherService.initialize', error)
    }

    if (shouldStop()) return
    // 应用启动时，等待 Lane A tierReady（5s 超时）后，若用户是 Pro/VIP 会员，自动唤醒待续作长视频 (ISS-66)
    await waitForTierReady(5_000)
    if (shouldStop()) return
    try {
      const tierData = userTierService.getCachedData()
      if (tierData?.tier && tierData.tier !== UserTier.FREE) {
        await analysisQueueService.requeueIncompleteVideos()
      }
    } catch (err) {
      recordWarmupFailure(epoch, 'B', 'analysisQueueService.requeueIncompleteVideos', err)
    }

    if (shouldStop()) return
    // 队列初始化完成后，若存在待办任务且处于可用模式，自动启动分析队列循环
    try {
      const mode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (mode !== 'disabled' && analysisQueueService.hasPendingItems()) {
        logger.info(LogCategory.MAIN, '[analysis-queue] 检测到待办任务，自动启动分析队列循环')
        void analysisQueueService.start()
      }
    } catch (err) {
      recordWarmupFailure(epoch, 'B', 'analysisQueueService.autoStart', err)
    }

    // 4. 启动 AI Skill API 协调器（配进程级幂等钩子守卫 + 初始化后重读配置消除窗口丢失）
    if (shouldStop()) return
    const orchestrator = ConfigOrchestrator.getInstance()
    try {
      const { aiSkillApiReconciler } =
        await import('../runtime-services/system/ai-skill-reconciler')
      const { aiSkillApiService } = await import('../runtime-services/ai-skill-api-service')
      const initialEnabled = Boolean(orchestrator.getValue<boolean>('ENABLE_AI_SKILL_API') ?? false)
      await aiSkillApiReconciler.initialize(initialEnabled)

      if (!aiSkillApiHooksRegistered) {
        aiSkillApiHooksRegistered = true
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
      }

      const latestEnabled = Boolean(orchestrator.getValue<boolean>('ENABLE_AI_SKILL_API') ?? false)
      if (latestEnabled !== initialEnabled) {
        await aiSkillApiReconciler.setDesired(latestEnabled)
      }
    } catch (skillErr) {
      recordWarmupFailure(epoch, 'B', 'aiSkillApiReconciler.initialize', skillErr)
    }

    if (shouldStop()) return
    // ST-P1-8：将更新缓存清理与差分基线播种延后至 SchedulerService.runWhenIdle，不阻塞启动关键路径；
    // 商店托管分发（MSIX / Flatpak）跳过 updaterCacheDir 清理与 seedBaselineInstaller。
    const updatePolicy = getDistributionUpdatePolicy()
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

    // 5. Lane B 独立收口（不等 Lane A）：非切区短路且未被取消时注册健康检查
    if (!shouldStop()) {
      registerServiceHealthChecks()
    }
  } finally {
    if (isQuittingForRegionSwitch()) {
      if (engineStartedByRun) {
        engineStartedByRun = false
        await import('../runtime-services/engine-bridge')
          .then(({ engineBridgeService }) => engineBridgeService.shutdown())
          .catch(() => {})
      }
      if (omniStartedByRun) {
        omniStartedByRun = false
        await import('../runtime-services/system/omni-service')
          .then(({ omniService: omniRuntime }) => omniRuntime.stop())
          .catch(() => {})
      }
    }
    if (epoch === warmupEpoch && myLaneBEpoch === laneBEpoch) {
      laneBInFlight = false
    }
    myQueueSignal?.resolve()
    myLocalStackSignal?.resolve()
  }
}

/**
 * 切语种重建完成后仅补跑 Lane B（不重跑 Lane A、不重复打点 full:done、保留首轮 Lane A 失败记录）。
 */
export function resumeLocalStackWarmup(): Promise<void> {
  if (isQuittingForRegionSwitch() || rebuildInFlightCount > 0) {
    return Promise.resolve()
  }
  const epoch = warmupEpoch
  // 先结算上一代未决的本地栈句柄，防止旧等待方永挂
  queueReadySignal?.resolve()
  localStackReadySignal?.resolve()

  const myLaneBEpoch = ++laneBEpoch
  laneBFailedSteps = []
  queueReadySignal = createSignalHandle()
  localStackReadySignal = createSignalHandle()
  const myQueueSignal = queueReadySignal
  const myLocalStackSignal = localStackReadySignal
  backgroundWarmupState = 'running'

  const resumeRun = (async () => {
    try {
      await runLaneB(epoch, myLaneBEpoch)
      if (
        epoch === warmupEpoch &&
        myLaneBEpoch === laneBEpoch &&
        !laneAInFlight &&
        (backgroundWarmupState as BackgroundWarmupState) !== 'aborted' &&
        !isQuittingForRegionSwitch() &&
        rebuildInFlightCount === 0
      ) {
        backgroundWarmupState = 'completed'
      }
    } finally {
      myQueueSignal.resolve()
      myLocalStackSignal.resolve()
    }
  })()

  backgroundWarmupPromise = resumeRun
  return resumeRun
}

/**
 * Phase 2 后台双泳道预热单飞编排器（Spec §2.1 / §3.2）。
 * 绝不回滚 startupPhase 为 'degraded'，绝不触发 unhandledRejection。
 */
function runBackgroundWarmup(epoch: number): Promise<void> {
  if (backgroundWarmupPromise) {
    return backgroundWarmupPromise
  }

  const myLaneBEpoch = ++laneBEpoch
  const myTierSignal = tierReadySignal
  const myQueueSignal = queueReadySignal
  const myLocalStackSignal = localStackReadySignal

  const warmupRun = (async () => {
    try {
      await Promise.allSettled([runLaneA(epoch), runLaneB(epoch, myLaneBEpoch)])
      if (
        epoch === warmupEpoch &&
        !laneBInFlight &&
        backgroundWarmupState !== 'aborted' &&
        !isQuittingForRegionSwitch() &&
        rebuildInFlightCount === 0
      ) {
        backgroundWarmupState = 'completed'
      }
      logger.info(LogCategory.MAIN, '后台重服务预热链收口完成')
    } finally {
      myTierSignal?.resolve()
      myQueueSignal?.resolve()
      myLocalStackSignal?.resolve()
      if (epoch === warmupEpoch) {
        if (isStartupGatesInitialized() && !isGateSettled('cloudReady')) {
          settleGateFailed(
            'cloudReady',
            new Error('background warmup exited without settling cloudReady')
          )
        }
        mark('full:done')
      }
    }
  })()

  backgroundWarmupPromise = warmupRun
  return warmupRun
}

/**
 * 延后启动链唯一编排器（两阶段解耦：Phase 1 核心壳就绪链 + Phase 2 后台双泳道预热链）：
 * - 门控 `isDatabaseGateReady()` 严格置于 `setInitializationPhaseStarted(true)` 之前早退；
 * - Phase 1 仅执行核心壳就绪所需的 4 项轻量/强依赖步骤（<1s），完成后立即同步建句柄、置 `startupPhase='ready'`
 *   并广播，随后异步派发 Phase 2 后台预热；
 * - 仅 Phase 1 致命异常（插件对账或 LlamaIndexAIService.getInstance 失败）回退为 `'degraded'` 并清空单飞锁，
 *   绝不启动 Phase 2。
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
      // Phase 1.1（非致命）：数据库轻量运行态绑定（startWatchers=false，不含多目录监听与 userTierService）
      await startDatabaseRuntimeWatchers({ startWatchers: false }).catch(err => {
        logger.warn(LogCategory.MAIN, '[Deferred] 数据库后台监听器启动异常:', err)
      })

      // Phase 1.2（致命）：DB 绑定同步对账、唯一一次冷启动回收自愈与 200ms 域 B 快路径校验（严格早于 Phase 2 Omni 启动）
      try {
        const { modularResourceService } =
          await import('../runtime-services/system/modular-resource-service')
        modularResourceService.reconcileBuiltinModuleBindingsSync()
        await modularResourceService.reconcileOnStartup()
        // 按 EditionPolicy 清单 bundledPlugins.autoActivateOnStartup 自动激活内置插件；
        // app-only 瘦包下若本地缺资产则静默跳过，不阻塞启动
        const runtimeMod = getRuntimeComposition()
        const autoActivatePlugins = (runtimeMod.policy?.bundledPlugins ?? []).filter(
          p => p.autoActivateOnStartup
        )
        for (const bundledPlugin of autoActivatePlugins) {
          const pluginId = bundledPlugin.id
          const slotKey =
            pluginId === 'engine_gemma_unified'
              ? 'embedding_engine'
              : pluginId === 'asr_sensevoice_onnx'
                ? 'voice_asr'
                : pluginId === 'perception_nsfw'
                  ? 'perception_nsfw'
                  : null
          if (
            slotKey &&
            typeof modularResourceService.getActiveModuleBySlot === 'function' &&
            modularResourceService.getActiveModuleBySlot(slotKey)?.id === pluginId
          ) {
            continue
          }
          try {
            const record =
              typeof modularResourceService.getModule === 'function'
                ? modularResourceService.getModule(pluginId)
                : null
            if (record?.install_state === 'active') {
              continue
            }
            if (
              record?.install_state === 'installed_inactive' &&
              typeof modularResourceService.updateModuleState === 'function'
            ) {
              await modularResourceService.updateModuleState(pluginId, { active: true })
              logger.info(
                LogCategory.MAIN,
                `[ModularResource] 启动期已自动激活内置插件 (${pluginId})`
              )
            } else if (typeof modularResourceService.installModule === 'function') {
              const installPromise = modularResourceService
                .installModule(pluginId)
                .then(() => {
                  logger.info(
                    LogCategory.MAIN,
                    `[ModularResource] 启动期已完成内置插件安装与激活 (${pluginId})`
                  )
                })
                .catch(installErr => {
                  // app-only 瘦包缺资产时静默降级跳过
                  logger.debug(
                    LogCategory.MAIN,
                    `[ModularResource] 内置插件 ${pluginId} 自动安装跳过（可能为 app-only 缺资产）:`,
                    installErr
                  )
                })
              await Promise.race([
                installPromise,
                new Promise<void>(resolve => setTimeout(resolve, 4000))
              ])
            }
          } catch (autoErr) {
            logger.debug(
              LogCategory.MAIN,
              `[ModularResource] 内置插件 ${pluginId} 自动激活检查异常（已静默跳过）:`,
              autoErr
            )
          }
        }
        try {
          const { hydrateActivePluginPreviewers } =
            await import('../runtime-services/preview/plugin-previewer-bridge')
          const hydratedPreviewers = hydrateActivePluginPreviewers(
            modularResourceService.listModules(),
            modularResourceService.getPluginsRootDir()
          )
          if (hydratedPreviewers > 0) {
            logger.info(
              LogCategory.MAIN,
              `[ModularResource] 启动期已水合 ${hydratedPreviewers} 个活跃插件预览器`
            )
          }
        } catch (previewHydrateErr) {
          logger.warn(
            LogCategory.MAIN,
            '[ModularResource] 启动期水合插件预览器失败（非致命）:',
            previewHydrateErr
          )
        }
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

      // Phase 1.3：模型管理器与生成式运行时端口装配（search_free 下零构造，full 下确保 DirectoryContextService 零空指针）
      multiModalModelService.setModelManager(unifiedModelManager)

      if (getEditionPolicy().hasCapability('generative_llm')) {
        if (!globalLlamaIndexService) {
          const service = await ensureGenerativeServiceInstance(ensureLlamaIndexServiceBound)
          if (!service) {
            logger.error(LogCategory.MAIN, '无法获取生成式 AI 服务实例')
            throw new Error('无法获取生成式 AI 服务实例')
          }
        }
      }

      if (globalLlamaIndexService) {
        ensureLlamaIndexServiceBound(globalLlamaIndexService)
        if (databaseService.db && !directoryContextService) {
          setDirectoryContextService(new DirectoryContextService(globalLlamaIndexService))
          logger.debug(LogCategory.MAIN, '目录上下文服务已初始化')
        }
      }

      // Phase 1.4（非致命）：轻量更新器挂载（保留 updatePolicy.managedByStore 守卫，不阻塞网络）
      const updatePolicy = getDistributionUpdatePolicy()
      try {
        const { autoUpdateService } = await import('../runtime-services/system/auto-update-service')
        autoUpdateService.initialize()
        if (!updatePolicy.managedByStore) {
          void autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: true })
        }
        logger.debug(LogCategory.MAIN, '[AutoUpdate] 自动更新服务初始化成功')
      } catch (updateErr: any) {
        logger.warn(
          LogCategory.MAIN,
          '[AutoUpdate] 自动更新服务初始化失败:',
          updateErr?.message ?? updateErr
        )
      }

      // Phase 1 收口：在置 'ready' 与广播前同步推进 epoch、置预热状态为 'running' 并建立三个就绪句柄（消除 'idle' 空隙）
      settleAllPendingSignals()
      warmupEpoch += 1
      const currentEpoch = warmupEpoch
      backgroundWarmupPromise = null
      laneAInFlight = false
      laneBInFlight = false
      laneBNeedsRecovery = false
      laneAFailedSteps = []
      laneBFailedSteps = []
      backgroundWarmupState = 'running'
      tierReadySignal = createSignalHandle()
      queueReadySignal = createSignalHandle()
      localStackReadySignal = createSignalHandle()

      logger.info(LogCategory.MAIN, '核心壳就绪链（Phase 1）完成，放行主界面并转入后台预热')
      setDeferredStartupPhase('ready')
      try {
        const { regionIpcController } = await import('./ipc-handlers/region')
        regionIpcController.broadcastRegionState()
      } catch (broadcastErr) {
        logger.warn(LogCategory.MAIN, '[Initialization] 广播 ready 区域状态失败:', broadcastErr)
      }
      mark('shell:ready')

      // 异步派发 Phase 2 后台双泳道预热，不阻塞主界面放行
      void runBackgroundWarmup(currentEpoch)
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
      if (isStartupGatesInitialized() && !isGateSettled('cloudReady')) {
        settleGateFailed('cloudReady', error)
      }
      logger.error(LogCategory.MAIN, '服务初始化失败:', error)
      mark('full:done')
      throw error
    }
  })()

  return deferredStartupPromise
}
