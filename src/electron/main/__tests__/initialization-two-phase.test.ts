// @vitest-environment node

import * as os from 'node:os'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => {
  const configValues: Record<string, any> = {
    AI_SERVICE_MODE: 'local',
    DEFAULT_LANGUAGE: 'zh-CN',
    IS_FIRST_RUN: true,
    ENABLE_AI_SKILL_API: false
  }
  const configChangeListeners: Array<(changes: Record<string, any>) => void> = []
  const valueChangeListeners: Record<string, Array<(val: any) => void>> = {}
  const ipcHandlers: Record<string, (...args: any[]) => any> = {}

  return {
    configValues,
    configChangeListeners,
    valueChangeListeners,
    ipcHandlers,
    databaseGateReady: true,
    quittingForRegionSwitch: false,
    deferredStartupPhase: 'idle' as 'idle' | 'running' | 'ready' | 'degraded',
    cloudGateSettled: false,
    cloudGateOk: false,
    cloudGateError: null as unknown,
    startupGatesInitialized: true,
    skipAIServiceInTest: false,
    fileWatcherReady: false,
    managedByStore: false,
    callOrder: [] as string[],
    broadcastStatesDuringCall: [] as Array<{ phase: string; warmupState: string }>,

    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      log: vi.fn()
    },
    mark: vi.fn(),
    setDeferredStartupPhase: vi.fn((phase: 'idle' | 'running' | 'ready' | 'degraded') => {
      mocks.deferredStartupPhase = phase
    }),
    broadcastRegionState: vi.fn(),
    settleGateOk: vi.fn((gateName: string) => {
      if (gateName === 'cloudReady') {
        mocks.cloudGateSettled = true
        mocks.cloudGateOk = true
      }
    }),
    settleGateFailed: vi.fn((gateName: string, err?: unknown) => {
      if (gateName === 'cloudReady') {
        mocks.cloudGateSettled = true
        mocks.cloudGateOk = false
        mocks.cloudGateError = err
      }
    }),
    updateValue: vi.fn(async (key: string, val: any) => {
      configValues[key] = val
    }),

    // Services
    startDatabaseRuntimeWatchers: vi.fn(async () => {}),
    registerServiceHealthChecks: vi.fn(),
    resetServiceHealthChecksForTest: vi.fn(),
    reconcileBuiltinModuleBindingsSync: vi.fn(),
    reconcileOnStartup: vi.fn(async () => {}),
    runFastReadyBarrier: vi.fn(async () => ({ rootStatus: 'ready', timedOut: false })),
    autoUpdateInitialize: vi.fn(),
    autoUpdateScheduleInitialCheck: vi.fn(async () => {}),
    userTierInitialize: vi.fn(async () => {}),
    userTierGetCachedData: vi.fn(() => ({ tier: 'PRO' })),
    checkLicenseStatus: vi.fn(async () => ({ status: 'AUTHORIZED' })),
    initializeLlamaServer: vi.fn(async () => {}),
    cloudInitialize: vi.fn(async () => {}),
    cloudSetSupabaseClient: vi.fn(),
    cloudSetIdentityProvider: vi.fn(),
    ffmpegInitialize: vi.fn(async () => {}),
    engineSetBridge: vi.fn(),
    engineEnsureMode: vi.fn(async () => ({ ok: true })),
    engineShutdown: vi.fn(async () => {}),
    migrateModels: vi.fn(async () => {}),
    llamaIsInitialized: vi.fn(() => false),
    llamaInitialize: vi.fn(async () => {}),
    omniStart: vi.fn(async () => {}),
    omniStop: vi.fn(async () => {}),
    registerConfigDbTaxonomySelfHeal: vi.fn(async () => {}),
    coreEngineInitialize: vi.fn(async () => {}),
    coreEngineOn: vi.fn(),
    queueInitialize: vi.fn(async () => {}),
    queueDetermineIntentMode: vi.fn(() => 'language' as string | null),
    queueHasPendingItems: vi.fn(() => false),
    queueStart: vi.fn(async () => {}),
    queueRequeueIncompleteVideos: vi.fn(async () => {}),
    fileWatcherInitialize: vi.fn(async () => {
      mocks.fileWatcherReady = true
    }),
    fileWatcherStartAllAutoWatchers: vi.fn(async () => {}),
    fileWatcherStartWatching: vi.fn(async () => {}),
    fileWatcherStopWatching: vi.fn(async () => {}),
    aiSkillInitialize: vi.fn(async () => {}),
    aiSkillSetDesired: vi.fn(async () => {}),
    aiSkillShutdown: vi.fn(async () => {}),
    aiSkillSyncCleanup: vi.fn(),
    runWhenIdle: vi.fn(),
    updateAutoWatch: vi.fn(async () => {}),
    getWorkspaceDirectoryById: vi.fn(async (id: number) => ({
      id,
      path: 'C:\\workspace\\demo',
      isActive: true,
      autoWatch: true
    }))
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '4.0.0'),
    isPackaged: false,
    once: vi.fn(),
    on: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      mocks.ipcHandlers[channel] = handler
    }),
    on: vi.fn(),
    removeHandler: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    logger: mocks.logger,
    LogCategory: {
      ...(actual.LogCategory ?? {}),
      MAIN: 'MAIN',
      SYSTEM: 'SYSTEM',
      AI_SERVICE: 'AI_SERVICE',
      ANALYSIS_QUEUE: 'ANALYSIS_QUEUE',
      SETTING: 'SETTING',
      CONFIG: 'CONFIG',
      STARTUP: 'STARTUP'
    },
    ErrorNormalizer: {
      normalize: vi.fn((err: any, fallbackCode?: string) => ({
        code: err?.code || fallbackCode || 'UNKNOWN_ERROR',
        message: err?.message || String(err)
      }))
    },
    shouldSkipAIServiceInTest: () => mocks.skipAIServiceInTest,
    ResourceLocator: {
      getBaseResourceDir: vi.fn(() => os.tmpdir())
    }
  }
})

vi.mock('@firefly/types', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    AIErrorType: {
      ...(actual.AIErrorType ?? {}),
      UNKNOWN_ERROR: 'UNKNOWN_ERROR',
      SERVER_START_FAILED: 'SERVER_START_FAILED',
      ENGINE_NOT_FOUND: 'ENGINE_NOT_FOUND',
      MODEL_NOT_FOUND: 'MODEL_NOT_FOUND'
    },
    UserTier: {
      ...(actual.UserTier ?? {}),
      FREE: 'FREE',
      PRO: 'PRO',
      VIP: 'VIP'
    }
  }
})

vi.mock('@firefly/server', () => ({
  cloudAnalysisService: {
    setSupabaseClient: mocks.cloudSetSupabaseClient,
    setIdentityProvider: mocks.cloudSetIdentityProvider,
    initialize: mocks.cloudInitialize
  },
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key'
  }
}))

vi.mock('@firefly/electron-llamaIndex-service', () => {
  const serviceInstance = {
    on: vi.fn(),
    listenerCount: vi.fn(() => 0),
    onStatusChange: vi.fn(),
    setEnsureLocalServerHandler: vi.fn(),
    isInitialized: mocks.llamaIsInitialized,
    initialize: mocks.llamaInitialize
  }
  return {
    llamaServerService: { setContextSize: vi.fn() },
    LlamaIndexAIService: {
      getInstance: vi.fn(() => serviceInstance)
    },
    multiModalModelService: {
      setModelManager: vi.fn()
    },
    ConfigOrchestrator: {
      setInstance: vi.fn()
    }
  }
})

vi.mock('@firefly/core-engine', () => ({
  createCoreEngine: vi.fn(() => ({
    initialize: mocks.coreEngineInitialize,
    on: mocks.coreEngineOn,
    isInitialized: () => true,
    getQueueSnapshot: () => ({})
  }))
}))

vi.mock('@pro/perf/startup-timeline', () => ({
  mark: mocks.mark,
  getMarks: () => ({ marks: [] })
}))

vi.mock('@pro/perf/scheduler', () => ({
  getSchedulerService: () => ({
    runWhenIdle: mocks.runWhenIdle
  })
}))

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => mocks.configValues[key],
      getConfig: () => ({ language: mocks.configValues.DEFAULT_LANGUAGE }),
      updateValue: mocks.updateValue,
      onConfigChange: (cb: (changes: Record<string, any>) => void) => {
        mocks.configChangeListeners.push(cb)
      },
      onValueChange: (key: string, cb: (val: any) => void) => {
        if (!mocks.valueChangeListeners[key]) mocks.valueChangeListeners[key] = []
        mocks.valueChangeListeners[key].push(cb)
      }
    })
  }
}))

vi.mock('../../runtime-services/database/database-service', () => ({
  databaseService: {
    db: { prepare: vi.fn(() => ({ run: vi.fn() })) },
    updateAutoWatch: mocks.updateAutoWatch,
    getWorkspaceDirectoryById: mocks.getWorkspaceDirectoryById
  }
}))

vi.mock('../../runtime-services/system/supabase-client-factory', () => ({
  createSupabaseClient: vi.fn(() => ({}))
}))

vi.mock('../../runtime-services/analysis-queue-service', () => ({
  analysisQueueService: {
    initialize: mocks.queueInitialize,
    determineIntentMode: mocks.queueDetermineIntentMode,
    hasPendingItems: mocks.queueHasPendingItems,
    start: mocks.queueStart,
    requeueIncompleteVideos: mocks.queueRequeueIncompleteVideos
  }
}))

vi.mock('../../runtime-services/hibernation/module-hibernation-coordinator', () => ({
  moduleHibernationCoordinator: {
    setEngineBridgeService: mocks.engineSetBridge,
    setAnalysisQueueService: vi.fn(),
    setTtsActiveChecker: vi.fn(),
    setOmniLifecycleProvider: vi.fn(),
    forceResetExternalHibernated: vi.fn()
  }
}))

vi.mock('../ipc-handlers', () => ({
  isDeferredTTSActive: () => false
}))

vi.mock('../../runtime-services/filesystem/directory-context-service', () => ({
  DirectoryContextService: vi.fn().mockImplementation(() => ({}))
}))

vi.mock('../../runtime-services/filesystem/file-watcher-service', () => ({
  fileWatcherService: {
    isReady: () => mocks.fileWatcherReady,
    initialize: mocks.fileWatcherInitialize,
    startAllAutoWatchers: mocks.fileWatcherStartAllAutoWatchers,
    startWatching: mocks.fileWatcherStartWatching,
    stopWatching: mocks.fileWatcherStopWatching
  }
}))

vi.mock('../../adapters', () => ({
  createCoreEngineAdapters: vi.fn(async () => ({}))
}))

vi.mock('../../adapters/model-capability-adapter', () => ({
  createModelCapabilityAdapter: () => ({ clearCache: vi.fn(), getCapabilities: vi.fn() })
}))

vi.mock('../../runtime-services/system/ffmpeg-service', () => ({
  ffmpegService: { initialize: mocks.ffmpegInitialize }
}))

vi.mock('../../runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({ getMachineId: () => 'test-machine-id' })
  }
}))

vi.mock('../../runtime-services/llama/unified-model-manager', () => ({
  unifiedModelManager: {
    getModelBaseDir: () => os.tmpdir(),
    ensureLoaded: vi.fn()
  }
}))

vi.mock('../../runtime-services/system/hardware-detection-service', () => ({
  hardwareDetectionService: {
    setConfigOrchestrator: vi.fn(),
    setDeploymentIntegrityVerifier: vi.fn()
  }
}))

vi.mock('../../runtime-services/system/license-service', () => ({
  LicenseStatus: {
    AUTHORIZED: 'AUTHORIZED',
    UNAUTHORIZED: 'UNAUTHORIZED',
    LOCAL_GRACE_PENDING: 'LOCAL_GRACE_PENDING'
  },
  LicenseService: {
    getInstance: () => ({
      checkLicenseStatus: mocks.checkLicenseStatus,
      initializeGraceTimestamps: vi.fn(),
      startTimeMonitor: vi.fn(),
      checkLocalLicenseFast: vi.fn(),
      restoreFromOfflineLicenseIfNeeded: vi.fn(async () => {})
    })
  }
}))

vi.mock('../../runtime-services/user-tier/user-tier-service', () => ({
  userTierService: {
    initialize: mocks.userTierInitialize,
    getCachedData: mocks.userTierGetCachedData
  }
}))

vi.mock('../../services/network-interceptor-service', () => ({
  networkInterceptorService: { initialize: vi.fn(async () => {}) }
}))

vi.mock('../../runtime-services/system/omni-service', () => ({
  omniService: {
    start: mocks.omniStart,
    stop: mocks.omniStop,
    onLifecycleInactive: vi.fn(),
    onInstanceChanged: vi.fn(),
    registerHotUpdateAdapter: vi.fn()
  }
}))

vi.mock('../../runtime-services/invitation/invitation-service', () => ({
  invitationService: { initialize: vi.fn() }
}))

vi.mock('../../runtime-services/llama/model-migration-service', () => ({
  modelMigrationService: { migrateModels: mocks.migrateModels }
}))

vi.mock('../../runtime-services/llama/deployment-integrity-verifier', () => ({
  deploymentIntegrityVerifier: {}
}))

vi.mock('../../runtime-services/ai/ai-error-handler', () => ({
  aiErrorHandler: { createAIError: vi.fn(), handleError: vi.fn(async () => {}) }
}))

vi.mock('../../runtime-services/system/data-migration-service', () => ({
  dataMigrationService: { migrate: vi.fn(async () => {}) }
}))

vi.mock('../worktree-env', () => ({
  requireConfirmedRegion: () => 'cn',
  setDeferredStartupPhase: mocks.setDeferredStartupPhase,
  isQuittingForRegionSwitch: () => mocks.quittingForRegionSwitch
}))

vi.mock('../region-lifecycle', () => ({
  isDatabaseGateReady: () => mocks.databaseGateReady,
  bootRegion: vi.fn(async () => {})
}))

vi.mock('../startup-gates', () => ({
  isGateSettled: (name: string) => (name === 'cloudReady' ? mocks.cloudGateSettled : false),
  isStartupGatesInitialized: () => mocks.startupGatesInitialized,
  settleGateOk: mocks.settleGateOk,
  settleGateFailed: mocks.settleGateFailed
}))

vi.mock('../perf-flags', () => ({
  getPerfFlagsSnapshot: () => ({ startup: { earlyWindow: true } })
}))

vi.mock('../../runtime-services/system/distribution-channel', () => ({
  getDistributionUpdatePolicy: () => ({
    managedByStore: mocks.managedByStore,
    channel: 'direct'
  })
}))

vi.mock('../initialization/runtime-helpers', () => ({
  registerConfigDbTaxonomySelfHeal: mocks.registerConfigDbTaxonomySelfHeal,
  registerClipTextRuntimeReset: vi.fn(),
  isExternalEngineDisabledMode: (mode?: unknown) =>
    mode === 'cloud' || mode === 'disabled' || mode === 'cpu',
  markEngineSkippedIfUnset: vi.fn(),
  initializeHardwareDetection: vi.fn(async () => {}),
  initializeLlamaServer: mocks.initializeLlamaServer
}))

vi.mock('../initialization/database-bootstrap', () => {
  let registered = false
  return {
    initDatabaseCore: vi.fn(async () => {}),
    startDatabaseRuntimeWatchers: mocks.startDatabaseRuntimeWatchers,
    initDatabaseAndDependentServices: vi.fn(async () => {}),
    registerServiceHealthChecks: vi.fn(() => {
      if (registered) return
      registered = true
      mocks.registerServiceHealthChecks()
    }),
    resetServiceHealthChecksForTest: vi.fn(() => {
      registered = false
      mocks.resetServiceHealthChecksForTest()
    })
  }
})

vi.mock('../../runtime-services/system/modular-resource-service', () => ({
  modularResourceService: {
    reconcileBuiltinModuleBindingsSync: mocks.reconcileBuiltinModuleBindingsSync,
    reconcileOnStartup: mocks.reconcileOnStartup,
    runFastReadyBarrier: mocks.runFastReadyBarrier
  }
}))

vi.mock('../../runtime-services/system/auto-update-service', () => ({
  autoUpdateService: {
    initialize: mocks.autoUpdateInitialize,
    scheduleInitialCheck: mocks.autoUpdateScheduleInitialCheck
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    ensureMode: mocks.engineEnsureMode,
    shutdown: mocks.engineShutdown,
    getSnapshot: () => ({ model: 'qwen', revision: 1 }),
    getRuntimeContextSize: () => 4096,
    subscribe: () => () => {}
  }
}))

vi.mock('../../runtime-services/system/ai-skill-reconciler', () => ({
  aiSkillApiReconciler: {
    initialize: mocks.aiSkillInitialize,
    setDesired: mocks.aiSkillSetDesired,
    shutdown: mocks.aiSkillShutdown
  }
}))

vi.mock('../../runtime-services/ai-skill-api-service', () => ({
  aiSkillApiService: {
    syncCleanupOnExit: mocks.aiSkillSyncCleanup
  }
}))

vi.mock('../ipc-handlers/region', () => ({
  regionIpcController: {
    broadcastRegionState: mocks.broadcastRegionState
  }
}))

vi.mock('../utils', () => ({
  clearEnrichCache: vi.fn(),
  enrichAIStatus: vi.fn(async (info: any) => info)
}))

import {
  initializeFullServices,
  getBackgroundWarmupPromise,
  getBackgroundWarmupStatus,
  waitForQueueReady,
  requestLocalStackCancelAndWait,
  resetLocalStackCancelFlag,
  resumeLocalStackWarmup,
  resetInitializationStateForTest
} from '../initialization'
import * as mainState from '../state'

describe('initializeFullServices 两阶段解耦与后台双泳道预热', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    resetInitializationStateForTest()
    mainState.setGlobalLlamaIndexService(null)
    mainState.setDirectoryContextService(null)
    mainState.setCoreEngine(null)

    mocks.databaseGateReady = true
    mocks.quittingForRegionSwitch = false
    mocks.deferredStartupPhase = 'idle'
    mocks.cloudGateSettled = false
    mocks.cloudGateOk = false
    mocks.cloudGateError = null
    mocks.startupGatesInitialized = true
    mocks.skipAIServiceInTest = false
    mocks.fileWatcherReady = false
    mocks.managedByStore = false
    mocks.callOrder = []
    mocks.broadcastStatesDuringCall = []
    mocks.configValues.AI_SERVICE_MODE = 'local'
    mocks.configValues.DEFAULT_LANGUAGE = 'zh-CN'
    mocks.configValues.IS_FIRST_RUN = true
    mocks.configValues.ENABLE_AI_SKILL_API = false

    mocks.startDatabaseRuntimeWatchers.mockReset().mockImplementation(async () => {})
    mocks.reconcileOnStartup.mockReset().mockImplementation(async () => {})
    mocks.autoUpdateInitialize.mockReset().mockImplementation(() => {})
    mocks.userTierInitialize.mockReset().mockImplementation(async () => {})
    mocks.checkLicenseStatus.mockReset().mockImplementation(async () => ({ status: 'AUTHORIZED' }))
    mocks.cloudInitialize.mockReset().mockImplementation(async () => {})
    mocks.ffmpegInitialize.mockReset().mockImplementation(async () => {})
    mocks.engineEnsureMode.mockReset().mockImplementation(async () => ({ ok: true }))
    mocks.migrateModels.mockReset().mockImplementation(async () => {})
    mocks.llamaInitialize.mockReset().mockImplementation(async () => {})
    mocks.omniStart.mockReset().mockImplementation(async () => {})
    mocks.omniStop.mockReset().mockImplementation(async () => {})
    mocks.coreEngineInitialize.mockReset().mockImplementation(async () => {})
    mocks.queueInitialize.mockReset().mockImplementation(async () => {})
    mocks.queueRequeueIncompleteVideos.mockReset().mockImplementation(async () => {})
    mocks.fileWatcherInitialize.mockReset().mockImplementation(async () => {
      mocks.fileWatcherReady = true
    })
    mocks.aiSkillInitialize.mockReset().mockImplementation(async () => {})
    mocks.broadcastRegionState.mockImplementation(() => {
      mocks.broadcastStatesDuringCall.push({
        phase: mocks.deferredStartupPhase,
        warmupState: getBackgroundWarmupStatus().state
      })
    })
  })

  afterEach(() => {
    resetInitializationStateForTest()
    vi.useRealTimers()
  })

  it('AC-1: 慢速/挂起重服务不阻塞 Phase 1，broadcastRegionState 同一时刻 state===running（零 idle 空隙）', async () => {
    const never = () => new Promise<void>(() => {})
    mocks.engineEnsureMode.mockImplementation(() => new Promise(() => {}))
    mocks.omniStart.mockImplementation(never)
    mocks.cloudInitialize.mockImplementation(never)
    mocks.userTierInitialize.mockImplementation(never)
    mocks.fileWatcherInitialize.mockImplementation(never)

    const start = Date.now()
    await initializeFullServices()
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(200)
    expect(mocks.deferredStartupPhase).toBe('ready')
    expect(mocks.broadcastStatesDuringCall).toEqual([{ phase: 'ready', warmupState: 'running' }])
    expect(mocks.mark).toHaveBeenCalledWith('shell:ready')
    expect(mocks.startDatabaseRuntimeWatchers).toHaveBeenCalledTimes(1)
    expect(mocks.startDatabaseRuntimeWatchers).toHaveBeenCalledWith({ startWatchers: false })
    expect(mocks.reconcileOnStartup).toHaveBeenCalledTimes(1)
    expect(mocks.fileWatcherStartAllAutoWatchers).not.toHaveBeenCalled()
    expect(getBackgroundWarmupPromise()).not.toBeNull()
  })

  it('AC-2: Phase 1 第 2 步致命异常进 degraded 且不启动 Phase 2；第 4 步 autoUpdate 异常不阻断', async () => {
    // 2a: 插件对账致命异常
    mocks.reconcileOnStartup.mockRejectedValueOnce(new Error('db_corrupted'))
    await expect(initializeFullServices()).rejects.toThrow('db_corrupted')

    expect(mocks.deferredStartupPhase).toBe('degraded')
    expect(mainState.initializationPhaseStarted).toBe(false)
    expect(mocks.broadcastRegionState).toHaveBeenCalledTimes(1)
    expect(mocks.settleGateFailed).toHaveBeenCalledWith('cloudReady', expect.any(Error))
    expect(mocks.mark).toHaveBeenCalledWith('full:done')
    expect(getBackgroundWarmupPromise()).toBeNull()
    expect(getBackgroundWarmupStatus().state).toBe('idle')
    expect(mocks.userTierInitialize).not.toHaveBeenCalled()
    expect(mocks.omniStart).not.toHaveBeenCalled()

    // 2b: 第 4 步 autoUpdateService.initialize 抛错不阻断 Phase 1
    vi.clearAllMocks()
    resetInitializationStateForTest()
    mocks.cloudGateSettled = false
    mocks.reconcileOnStartup.mockResolvedValueOnce(undefined)
    mocks.autoUpdateInitialize.mockImplementationOnce(() => {
      throw new Error('updater_boom')
    })

    await initializeFullServices()
    await getBackgroundWarmupPromise()

    expect(mocks.deferredStartupPhase).toBe('ready')
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'MAIN',
      '[AutoUpdate] 自动更新服务初始化失败:',
      'updater_boom'
    )
    expect(getBackgroundWarmupStatus().state).toBe('completed')
  })

  it('AC-3(a): Lane A 云端注册 15s 挂起不阻塞 Lane B 与健康检查，requeueIncompleteVideos 等待 tierReady 后执行', async () => {
    vi.useFakeTimers()
    const tierDeferred = createDeferred<void>()
    mocks.userTierInitialize.mockImplementation(() => tierDeferred.promise)
    mocks.cloudInitialize.mockImplementation(() => new Promise<void>(() => {}))

    let requeuedAfterTier = false
    let tierDone = false
    mocks.queueRequeueIncompleteVideos.mockImplementation(async () => {
      requeuedAfterTier = tierDone
    })

    await initializeFullServices()
    // 先让 Lane B 跑到 waitForTierReady(5_000) 处
    await vi.advanceTimersByTimeAsync(50)
    expect(mocks.queueRequeueIncompleteVideos).not.toHaveBeenCalled()

    // 放行 tierReady，Lane B 立即完成并注册健康检查（无需等 Lane A 15s 超时）
    tierDone = true
    tierDeferred.resolve()
    await vi.advanceTimersByTimeAsync(50)

    expect(requeuedAfterTier).toBe(true)
    expect(mocks.registerServiceHealthChecks).toHaveBeenCalledTimes(1)
    expect(mocks.cloudGateSettled).toBe(false)

    // 推进 15s 触发 Lane A cloudAnalysisService.initialize 超时
    await vi.advanceTimersByTimeAsync(15_000)
    await getBackgroundWarmupPromise()

    expect(mocks.settleGateFailed).toHaveBeenCalledWith('cloudReady', expect.any(Error))
    expect(getBackgroundWarmupStatus()).toEqual({
      state: 'completed',
      failedSteps: ['cloudAnalysisService.initialize']
    })
    expect(mocks.deferredStartupPhase).toBe('ready')
  })

  it('AC-3(b): Lane B 各步骤故障隔离、零静默降级、分析队列严格先于文件监听、绝不回滚 ready', async () => {
    const order: string[] = []
    mocks.ffmpegInitialize.mockRejectedValueOnce(new Error('ffmpeg_err'))
    mocks.engineEnsureMode.mockRejectedValueOnce(new Error('engine_err'))
    mocks.omniStart.mockRejectedValueOnce(new Error('omni_err'))
    mocks.coreEngineInitialize.mockRejectedValueOnce(new Error('core_err'))
    mocks.queueInitialize.mockImplementationOnce(async () => {
      order.push('queue')
      throw new Error('queue_err')
    })
    mocks.fileWatcherInitialize.mockImplementationOnce(async () => {
      order.push('watcher')
      throw new Error('watcher_err')
    })
    mocks.aiSkillInitialize.mockRejectedValueOnce(new Error('skill_err'))

    await initializeFullServices()
    await getBackgroundWarmupPromise()

    expect(order).toEqual(['queue', 'watcher'])
    expect(mocks.deferredStartupPhase).toBe('ready')
    expect(mocks.mark).toHaveBeenCalledWith('full:done')
    expect(getBackgroundWarmupStatus().state).toBe('completed')
    expect(getBackgroundWarmupStatus().failedSteps).toEqual([
      'ffmpegService.initialize',
      'engineBridgeService.ensureMode',
      'omniService.start',
      'coreEngine.initialize',
      'analysisQueueService.initialize',
      'fileWatcherService.initialize',
      'aiSkillApiReconciler.initialize'
    ])
    for (const step of getBackgroundWarmupStatus().failedSteps) {
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'MAIN',
        `[BackgroundWarmup] ${step} 失败:`,
        expect.any(Error)
      )
    }
  })

  it('AC-4: 切区退出短路防僵尸（含 omniService.start 返回后二次检查 stop()），state 锁定 aborted 不被晚归覆写', async () => {
    const laneADeferred = createDeferred<void>()
    const omniStarted = createDeferred<void>()
    const omniDeferred = createDeferred<void>()
    mocks.userTierInitialize.mockImplementation(() => laneADeferred.promise)
    mocks.omniStart.mockImplementation(() => {
      omniStarted.resolve()
      return omniDeferred.promise
    })

    await initializeFullServices()
    const warmupPromise = getBackgroundWarmupPromise()
    expect(warmupPromise).not.toBeNull()

    // 等待 Lane B 真实进入 omniService.start() 后触发切区退出
    await omniStarted.promise
    mocks.quittingForRegionSwitch = true
    omniDeferred.resolve()

    // 放行晚归的 Lane A
    laneADeferred.resolve()
    await warmupPromise

    expect(mocks.omniStop).toHaveBeenCalledTimes(1)
    expect(mocks.coreEngineInitialize).not.toHaveBeenCalled()
    expect(getBackgroundWarmupPromise()).toBeNull()
    expect(getBackgroundWarmupStatus().state).toBe('aborted')
    expect(mocks.settleGateFailed).toHaveBeenCalledWith('cloudReady', expect.any(Error))
    expect(mocks.mark).toHaveBeenCalledWith('full:done')
  })

  it('AC-8(a) & AC-10: Lane A 严格按 userTier → checkLicenseStatus(true) → cloudRegister 顺序，云端挂起不阻塞授权探测', async () => {
    vi.useFakeTimers()
    const laneAOrder: string[] = []
    mocks.userTierInitialize.mockImplementation(async () => {
      laneAOrder.push('userTier')
    })
    mocks.checkLicenseStatus.mockImplementation(async () => {
      laneAOrder.push('licenseOnline')
      return { status: 'AUTHORIZED' }
    })
    mocks.cloudInitialize.mockImplementation(async () => {
      laneAOrder.push('cloudRegister')
      return new Promise<void>(() => {})
    })

    await initializeFullServices()
    await vi.advanceTimersByTimeAsync(100)

    expect(laneAOrder).toEqual(['userTier', 'licenseOnline', 'cloudRegister'])
    expect(mocks.mark).toHaveBeenCalledWith('license:online')
    expect(mocks.updateValue).toHaveBeenCalledWith('MACHINE_REGISTERED', true)
    expect(mocks.initializeLlamaServer).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(15_000)
    await getBackgroundWarmupPromise()
    expect(mocks.settleGateFailed).toHaveBeenCalledWith('cloudReady', expect.any(Error))
  })

  it('AC-9(a): 切语种协作取消 Lane B、仅补跑 Lane B、保留 Lane A 失败记录、健康检查与 full:done 总计各 1 次', async () => {
    vi.useFakeTimers()
    const ffmpegDeferred = createDeferred<void>()
    let ffmpegCount = 0
    mocks.ffmpegInitialize.mockImplementation(() => {
      ffmpegCount += 1
      if (ffmpegCount === 1) return ffmpegDeferred.promise
      return Promise.resolve()
    })
    // Lane A 云端注册超时失败，验证补跑 Lane B 后保留 Lane A 失败记录
    mocks.cloudInitialize.mockImplementation(() => new Promise<void>(() => {}))

    await initializeFullServices()
    const initialWarmup = getBackgroundWarmupPromise()!
    await vi.advanceTimersByTimeAsync(10)

    // 触发切语种协作取消
    const cancelPromise = requestLocalStackCancelAndWait()
    ffmpegDeferred.resolve()
    const cancelled = await cancelPromise

    expect(cancelled).toBe(true)
    expect(mocks.omniStart).not.toHaveBeenCalled()
    expect(mocks.omniStop).not.toHaveBeenCalled()
    expect(mocks.fileWatcherReady).toBe(false)

    // 复位取消标记并仅补跑 Lane B
    resetLocalStackCancelFlag()
    const resumePromise = resumeLocalStackWarmup()
    expect(getBackgroundWarmupStatus().state).toBe('running')
    await resumePromise

    // 此时首轮 Lane A 仍在云端注册挂起中，state 保持 running 不提前覆写为 completed
    expect(getBackgroundWarmupStatus().state).toBe('running')
    expect(mocks.omniStart).toHaveBeenCalledTimes(1)
    expect(mocks.fileWatcherInitialize).toHaveBeenCalledTimes(1)
    expect(mocks.fileWatcherReady).toBe(true)
    expect(mocks.registerServiceHealthChecks).toHaveBeenCalledTimes(1)
    // Lane A 不重跑
    expect(mocks.userTierInitialize).toHaveBeenCalledTimes(1)
    expect(mocks.checkLicenseStatus).toHaveBeenCalledTimes(1)

    // 推进 15s 让首轮 Lane A 结束并触发唯一的 full:done，随后收口为 completed
    await vi.advanceTimersByTimeAsync(15_000)
    await initialWarmup

    expect(getBackgroundWarmupStatus().state).toBe('completed')
    const fullDoneCalls = mocks.mark.mock.calls.filter(c => c[0] === 'full:done')
    expect(fullDoneCalls).toHaveLength(1)
    expect(getBackgroundWarmupStatus().failedSteps).toEqual(['cloudAnalysisService.initialize'])
  })

  it('AC-9(b): waitForQueueReady 未启动立即 resolve，挂起时 15s 超时 warn；ensureMode 返回后模式切 disabled 补调 shutdown', async () => {
    vi.useFakeTimers()
    // 未启动时立即 resolve
    await expect(waitForQueueReady(15_000)).resolves.toBeUndefined()

    // 模拟 ensureMode 期间用户切 disabled
    const ensureDeferred = createDeferred<{ ok: boolean }>()
    mocks.engineEnsureMode.mockImplementationOnce(() => ensureDeferred.promise)
    mocks.queueInitialize.mockImplementationOnce(() => new Promise<void>(() => {}))

    await initializeFullServices()
    await vi.advanceTimersByTimeAsync(10)

    // 在队列挂起期间调用 waitForQueueReady(15_000)
    const waitPromise = waitForQueueReady(15_000)
    mocks.configValues.AI_SERVICE_MODE = 'disabled'
    ensureDeferred.resolve({ ok: true })
    await vi.advanceTimersByTimeAsync(15_000)
    await waitPromise

    expect(mocks.engineShutdown).toHaveBeenCalledTimes(1)
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'MAIN',
      '[BackgroundWarmup] 等待 queueReady 超时 (15000ms)，继续执行后续逻辑'
    )
  })

  it('AC-3(a/b) 补充: Lane A userTierService 失败仍会 settle tierReady 且写入 failedSteps 不永挂', async () => {
    mocks.userTierInitialize.mockRejectedValueOnce(new Error('tier_init_boom'))

    await initializeFullServices()
    await getBackgroundWarmupPromise()

    expect(mocks.deferredStartupPhase).toBe('ready')
    expect(getBackgroundWarmupStatus()).toEqual({
      state: 'completed',
      failedSteps: ['userTierService.initialize']
    })
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'MAIN',
      '[BackgroundWarmup] userTierService.initialize 失败:',
      expect.any(Error)
    )
    expect(mocks.registerServiceHealthChecks).toHaveBeenCalledTimes(1)
  })

  it('AC-9(b) 补充: AI_SERVICE_MODE 回调等待 queueReady 期间切离 local 时不误拉起引擎', async () => {
    const queueDeferred = createDeferred<void>()
    mocks.queueInitialize.mockImplementationOnce(() => queueDeferred.promise)

    await initializeFullServices()
    await Promise.resolve()
    // 触发 ensureLlamaIndexServiceBound 注册的 AI_SERVICE_MODE -> local 回调
    mocks.engineEnsureMode.mockClear()
    const listener = mocks.configChangeListeners[mocks.configChangeListeners.length - 1]
    expect(listener).toBeTypeOf('function')

    mocks.configValues.AI_SERVICE_MODE = 'local'
    listener({ AI_SERVICE_MODE: 'local' })

    // 在 queueReady 等待期间将模式切为 cloud，随后放行队列
    mocks.configValues.AI_SERVICE_MODE = 'cloud'
    queueDeferred.resolve()
    await getBackgroundWarmupPromise()

    // 回调醒来后二次核对模式为 cloud，不再调用 ensureMode
    expect(mocks.engineEnsureMode).not.toHaveBeenCalled()
  })

  it('AC-9(a) 边界: Phase 1→2 窗口期切语种触发中断时，resetLocalStackCancelFlag(true) 返回 true 通知补跑', async () => {
    // 模拟 Phase 1 尚未完成前切语种调用 requestLocalStackCancelAndWait()
    const preCancel = await requestLocalStackCancelAndWait()
    expect(preCancel).toBe(false)

    // 重建窗口内 Phase 1 完成并派发 Phase 2，Lane B 立即被 rebuildInFlightCount > 0 拦截
    await initializeFullServices()
    await getBackgroundWarmupPromise()

    expect(mocks.omniStart).not.toHaveBeenCalled()
    // finally 复位时返回 true，通知调用方必须补跑 resumeLocalStackWarmup()
    const interruptedDuringRebuild = resetLocalStackCancelFlag(true)
    expect(interruptedDuringRebuild).toBe(true)

    await resumeLocalStackWarmup()
    expect(mocks.omniStart).toHaveBeenCalledTimes(1)
    expect(getBackgroundWarmupStatus().state).toBe('completed')
  })

  it('复审加固 P0-1 & P1-3: checkLicenseStatus 返回时已切区退出不写注册/不启 LlamaServer，Lane B finally 统一回收已启引擎', async () => {
    const licenseStarted = createDeferred<void>()
    const licenseDeferred = createDeferred<{ status: string }>()
    const coreStarted = createDeferred<void>()
    const coreDeferred = createDeferred<void>()

    mocks.checkLicenseStatus.mockImplementation(() => {
      licenseStarted.resolve()
      return licenseDeferred.promise
    })
    mocks.coreEngineInitialize.mockImplementation(() => {
      coreStarted.resolve()
      return coreDeferred.promise
    })

    await initializeFullServices()
    const warmupPromise = getBackgroundWarmupPromise()!

    // 等 Lane A 进入 checkLicenseStatus 且 Lane B 已拉起 engineBridge 与 omni 并进入 coreEngine
    await Promise.all([licenseStarted.promise, coreStarted.promise])
    mocks.quittingForRegionSwitch = true
    licenseDeferred.resolve({ status: 'AUTHORIZED' })
    coreDeferred.resolve()
    await warmupPromise

    // Lane A 返回后命中 shouldAbort，禁止写 MACHINE_REGISTERED、禁止拉起 LlamaServer、禁止云端注册
    expect(mocks.updateValue).not.toHaveBeenCalledWith('MACHINE_REGISTERED', true)
    expect(mocks.initializeLlamaServer).not.toHaveBeenCalled()
    expect(mocks.cloudInitialize).not.toHaveBeenCalled()
    // Lane B finally 统一回收本轮已启动的 engineBridge 与 omni
    expect(mocks.engineShutdown).toHaveBeenCalledTimes(1)
    expect(mocks.omniStop).toHaveBeenCalledTimes(1)
    expect(getBackgroundWarmupStatus().state).toBe('aborted')
  })

  it('复审加固 P0-2: 切语种重建失败后进入 aborted 并记住待恢复态，后续重建成功可恢复补跑 Lane B', async () => {
    const ffmpegStarted = createDeferred<void>()
    const ffmpegDeferred = createDeferred<void>()
    let ffmpegCount = 0
    mocks.ffmpegInitialize.mockImplementation(() => {
      ffmpegCount += 1
      if (ffmpegCount === 1) {
        ffmpegStarted.resolve()
        return ffmpegDeferred.promise
      }
      return Promise.resolve()
    })

    await initializeFullServices()
    await ffmpegStarted.promise

    // 首次切语种中断 Lane B，但 DB 重建失败（rebuildSucceeded = false）
    const cancel1 = requestLocalStackCancelAndWait()
    ffmpegDeferred.resolve()
    expect(await cancel1).toBe(true)
    resetLocalStackCancelFlag(false)
    expect(getBackgroundWarmupStatus().state).toBe('aborted')
    expect(mocks.omniStart).not.toHaveBeenCalled()

    // 再次切语种成功：即使此次未打断在途 Lane B，resetLocalStackCancelFlag(true) 仍返回 true 触发恢复补跑
    expect(await requestLocalStackCancelAndWait()).toBe(false)
    expect(resetLocalStackCancelFlag(true)).toBe(true)

    await resumeLocalStackWarmup()
    expect(mocks.omniStart).toHaveBeenCalledTimes(1)
    expect(mocks.fileWatcherReady).toBe(true)
    expect(getBackgroundWarmupStatus().state).toBe('completed')
  })
})
