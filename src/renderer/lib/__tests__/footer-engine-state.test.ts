import { describe, it, expect } from 'vitest'
import { AIErrorType, AIServiceStatus } from '@firefly/types'
import {
  clearEngineGuideDismiss,
  clearEngineGuideDismissVariants,
  deriveEngineHibernationState,
  ENGINE_GUIDE_DISMISS_TTL_MS,
  ENGINE_GUIDE_DISMISSED_STORAGE_KEY,
  isEngineGuideVariantDismissed,
  isLocalGenerativeEngineUnavailable,
  LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY,
  readEngineGuideDismissMap,
  recordEngineGuideDismiss,
  resolveFooterEnginePresentation,
  type FooterEngineStateInput
} from '../footer-engine-state'

function makeInput(overrides: Partial<FooterEngineStateInput> = {}): FooterEngineStateInput {
  return {
    currentAiServiceMode: 'local',
    isAdvancedAiEnabled: true,
    isCpuMode: false,
    effectiveStatus: AIServiceStatus.STOPPED,
    serviceStatus: AIServiceStatus.STOPPED,
    effectiveErrorCode: null,
    hasStoreError: false,
    engineReportedError: false,
    isCloudApiKeyError: false,
    hasCpuError: false,
    showRecommendation: false,
    engineGuideDismissed: false,
    setupState: 'ready',
    ...overrides
  }
}

describe('resolveFooterEnginePresentation', () => {
  it('AC-1: 生产首次态 offline + MODEL_NOT_FOUND 时抑制红字报错，展示上方通栏引导', () => {
    const res = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND
      })
    )
    expect(res).toEqual({
      isProbing: false,
      guideVariant: 'engine_offline',
      isCurrentGuideDismissed: false,
      isRecommendationDismissed: false,
      topBanner: 'first_run_guide',
      showAiError: false,
      hibernationDisplay: 'none'
    })
  })

  it('AC-2: 未安装引擎二进制 needs_binary + 任意报错时强制抑制红字，展示安装引导通栏', () => {
    const res = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_binary',
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.SERVER_START_FAILED
      })
    )
    expect(res).toEqual({
      isProbing: false,
      guideVariant: 'install_engine',
      isCurrentGuideDismissed: false,
      isRecommendationDismissed: false,
      topBanner: 'first_run_guide',
      showAiError: false,
      hibernationDisplay: 'none'
    })
  })

  it('AC-3: 引擎已连接但 0 模型 / 未装后端 / 建连竞态时展示待配置引导通栏并抑制红字', () => {
    for (const setupState of ['needs_model', 'needs_backend'] as const) {
      const res = resolveFooterEnginePresentation(
        makeInput({
          setupState,
          serviceStatus: AIServiceStatus.ERROR,
          hasStoreError: true,
          engineReportedError: true,
          effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND
        })
      )
      expect(res.guideVariant).toBe('setup_model')
      expect(res.topBanner).toBe('first_run_guide')
      expect(res.showAiError).toBe(false)
    }

    // 建连瞬间列表未返回（setupState 暂为 ready）但携带 MODEL_NOT_FOUND 竞态双保险
    const racing = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.STOPPED,
        serviceStatus: AIServiceStatus.ERROR,
        engineReportedError: true,
        effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND
      })
    )
    expect(racing.guideVariant).toBe('setup_model')
    expect(racing.topBanner).toBe('first_run_guide')
    expect(racing.showAiError).toBe(false)
  })

  it('AC-4: Omni 分析文件期间（PROCESSING）隐藏引导但绝不解除初始化缺失错误抑制', () => {
    const cases: Array<Partial<FooterEngineStateInput>> = [
      { setupState: 'needs_binary', effectiveErrorCode: AIErrorType.ENGINE_NOT_FOUND },
      { setupState: 'needs_backend', effectiveErrorCode: AIErrorType.ENGINE_NOT_FOUND },
      { setupState: 'needs_model', effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND },
      { setupState: 'offline', effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND }
    ]
    for (const c of cases) {
      const res = resolveFooterEnginePresentation(
        makeInput({
          ...c,
          effectiveStatus: AIServiceStatus.PROCESSING,
          serviceStatus: AIServiceStatus.ERROR,
          hasStoreError: true,
          engineReportedError: true
        })
      )
      expect(res.guideVariant).toBe('none')
      expect(res.topBanner).toBe('none')
      expect(res.showAiError).toBe(false)
    }
  })

  it('AC-5: 点击「知道了」后仅收起当前子态引导/推荐通栏，其他子态不受影响且 24h 后重新提醒', () => {
    const now = 1_700_000_000_000
    const dismissedMap = { install_engine: now, gpu_recommendation: now }

    // install_engine 在 24h 内被静默
    const installDismissed = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_binary',
        engineGuideDismissedMap: dismissedMap,
        nowMs: now + ENGINE_GUIDE_DISMISS_TTL_MS - 1000
      })
    )
    expect(installDismissed.isCurrentGuideDismissed).toBe(true)
    expect(installDismissed.topBanner).toBe('none')

    // 切换到 setup_model（未静默）仍正常显示
    const setupStillShown = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_model',
        engineGuideDismissedMap: dismissedMap,
        nowMs: now + 1000
      })
    )
    expect(setupStillShown.isCurrentGuideDismissed).toBe(false)
    expect(setupStillShown.topBanner).toBe('first_run_guide')

    // gpu_recommendation 在 24h 内静默，到期后重新展示（真实运行时仅在引擎已就绪 IDLE 时触发推荐）
    const recDismissed = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.IDLE,
        serviceStatus: AIServiceStatus.IDLE,
        showRecommendation: true,
        engineGuideDismissedMap: dismissedMap,
        nowMs: now + ENGINE_GUIDE_DISMISS_TTL_MS - 1000
      })
    )
    expect(recDismissed.isRecommendationDismissed).toBe(true)
    expect(recDismissed.topBanner).toBe('none')

    const recExpired = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.IDLE,
        serviceStatus: AIServiceStatus.IDLE,
        showRecommendation: true,
        engineGuideDismissedMap: dismissedMap,
        nowMs: now + ENGINE_GUIDE_DISMISS_TTL_MS
      })
    )
    expect(recExpired.isRecommendationDismissed).toBe(false)
    expect(recExpired.topBanner).toBe('recommendation')

    // 超过 24h 后 install_engine 自动恢复显示
    const installExpired = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_binary',
        engineGuideDismissedMap: dismissedMap,
        nowMs: now + ENGINE_GUIDE_DISMISS_TTL_MS
      })
    )
    expect(installExpired.isCurrentGuideDismissed).toBe(false)
    expect(installExpired.topBanner).toBe('first_run_guide')

    // 兼容显式布尔 engineGuideDismissed=true
    for (const setupState of ['needs_binary', 'needs_model', 'offline'] as const) {
      const res = resolveFooterEnginePresentation(
        makeInput({
          setupState,
          engineGuideDismissed: true,
          effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND,
          serviceStatus: AIServiceStatus.ERROR
        })
      )
      expect(res.topBanner).toBe('none')
      expect(res.showAiError).toBe(false)
    }
  })

  it('AC-6: 首次探活窗口 setupState === null 时静默防闪烁，不展示红字错误', () => {
    const res = resolveFooterEnginePresentation(
      makeInput({
        setupState: null,
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.SERVER_START_FAILED
      })
    )
    expect(res).toEqual({
      isProbing: true,
      guideVariant: 'none',
      isCurrentGuideDismissed: false,
      isRecommendationDismissed: false,
      topBanner: 'none',
      showAiError: false,
      hibernationDisplay: 'none'
    })

    // 探活窗口内正在从休眠冷启动唤醒：直接展示 waking，避免首帧闪烁
    const probingWaking = resolveFooterEnginePresentation(
      makeInput({
        setupState: null,
        isEngineWaking: true
      })
    )
    expect(probingWaking.isProbing).toBe(true)
    expect(probingWaking.hibernationDisplay).toBe('waking')
  })

  it('AC-7: 已配置态与离线真实运行时故障不丢失且与引导/推荐通栏严格互斥（error 优先级最高）', () => {
    // 7a: ready + 显存不足
    const vramErr = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        showRecommendation: true,
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.INSUFFICIENT_VRAM
      })
    )
    expect(vramErr.topBanner).toBe('error')
    expect(vramErr.showAiError).toBe(true)

    // 7b: ready + raw.status === 'error'（即使 model-store 未切 ERROR）
    const rawErr = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        serviceStatus: AIServiceStatus.STOPPED,
        hasStoreError: false,
        engineReportedError: true,
        effectiveErrorCode: AIErrorType.SERVER_CRASHED
      })
    )
    expect(rawErr.topBanner).toBe('error')
    expect(rawErr.showAiError).toBe(true)

    // 7c: offline + 明确显卡驱动故障（非初始化缺失类）→ 仅展示错误通栏，不叠加引导
    const driverErr = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.GPU_DRIVER_OUTDATED
      })
    )
    expect(driverErr.topBanner).toBe('error')
    expect(driverErr.showAiError).toBe(true)
  })

  it('AC-8: 非本地模式（cloud / cpu / disabled / none）零回归', () => {
    const cloud = resolveFooterEnginePresentation(
      makeInput({
        currentAiServiceMode: 'cloud',
        setupState: null,
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        isCloudApiKeyError: true
      })
    )
    expect(cloud.isProbing).toBe(false)
    expect(cloud.guideVariant).toBe('none')
    expect(cloud.topBanner).toBe('error')

    const cpu = resolveFooterEnginePresentation(
      makeInput({
        currentAiServiceMode: 'cpu',
        isCpuMode: true,
        setupState: null,
        hasCpuError: true
      })
    )
    expect(cpu.isProbing).toBe(false)
    expect(cpu.guideVariant).toBe('none')
    expect(cpu.topBanner).toBe('error')

    for (const disabledMode of ['disabled', 'none']) {
      const disabled = resolveFooterEnginePresentation(
        makeInput({
          currentAiServiceMode: disabledMode,
          isAdvancedAiEnabled: false,
          setupState: 'offline'
        })
      )
      expect(disabled.isProbing).toBe(false)
      expect(disabled.guideVariant).toBe('none')
      expect(disabled.topBanner).toBe('none')
    }
  })

  it('AC-9: 引擎处于节能休眠态或休眠唤醒中时，offline 不弹出「生成式引擎未启动」引导，但不影响 needs_binary/needs_model 与真实报错', () => {
    // 节能休眠态 + offline（无错或初始化缺失错）→ 不展示 guide_offline 横幅，不展示红字错误
    const hibernated = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        isEngineHibernated: true,
        serviceStatus: AIServiceStatus.STOPPED
      })
    )
    expect(hibernated.guideVariant).toBe('none')
    expect(hibernated.topBanner).toBe('none')
    expect(hibernated.showAiError).toBe(false)
    expect(hibernated.hibernationDisplay).toBe('hibernated')

    // 正在从休眠中唤醒 + offline → 不闪烁「生成式引擎未启动」引导
    const waking = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        isEngineWaking: true,
        serviceStatus: AIServiceStatus.STOPPED
      })
    )
    expect(waking.guideVariant).toBe('none')
    expect(waking.topBanner).toBe('none')
    expect(waking.showAiError).toBe(false)
    expect(waking.hibernationDisplay).toBe('waking')

    // 真实缺失二进制或模型时，不受休眠态误伤
    const needsBinary = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_binary',
        isEngineHibernated: true
      })
    )
    expect(needsBinary.guideVariant).toBe('install_engine')
    expect(needsBinary.topBanner).toBe('first_run_guide')
    expect(needsBinary.hibernationDisplay).toBe('none')

    const needsModel = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'needs_model',
        isEngineHibernated: true
      })
    )
    expect(needsModel.guideVariant).toBe('setup_model')
    expect(needsModel.topBanner).toBe('first_run_guide')
    expect(needsModel.hibernationDisplay).toBe('none')

    // 休眠态但出现真实驱动故障，保留错误通栏且主行不得再显示绿色休眠态
    const realError = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        isEngineHibernated: true,
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.GPU_DRIVER_OUTDATED
      })
    )
    expect(realError.guideVariant).toBe('none')
    expect(realError.topBanner).toBe('error')
    expect(realError.showAiError).toBe(true)
    expect(realError.hibernationDisplay).toBe('none')
  })

  it('AC-10: 引擎宿主在线（setupState=ready）但推理服务未启动（effectiveStatus=STOPPED）时，应展示 engine_offline 引导；若处于节能休眠/唤醒态则抑制引导', () => {
    const connectedStopped = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.STOPPED,
        serviceStatus: AIServiceStatus.STOPPED
      })
    )
    expect(connectedStopped.guideVariant).toBe('engine_offline')
    expect(connectedStopped.topBanner).toBe('first_run_guide')
    expect(connectedStopped.showAiError).toBe(false)
    expect(connectedStopped.hibernationDisplay).toBe('none')

    const connectedStoppedHibernated = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.STOPPED,
        serviceStatus: AIServiceStatus.STOPPED,
        isEngineHibernated: true
      })
    )
    expect(connectedStoppedHibernated.guideVariant).toBe('none')
    expect(connectedStoppedHibernated.topBanner).toBe('none')
    expect(connectedStoppedHibernated.hibernationDisplay).toBe('hibernated')

    const connectedStoppedWaking = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.STOPPED,
        serviceStatus: AIServiceStatus.STOPPED,
        isEngineWaking: true
      })
    )
    expect(connectedStoppedWaking.guideVariant).toBe('none')
    expect(connectedStoppedWaking.topBanner).toBe('none')
    expect(connectedStoppedWaking.hibernationDisplay).toBe('waking')

    const connectedReady = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        effectiveStatus: AIServiceStatus.IDLE,
        serviceStatus: AIServiceStatus.IDLE
      })
    )
    expect(connectedReady.guideVariant).toBe('none')
    expect(connectedReady.topBanner).toBe('none')
  })
})

describe('deriveEngineHibernationState', () => {
  const makeSnapshot = (engineOverrides: Record<string, unknown> | null): any => ({
    enabled: true,
    isEnergySaving: true,
    totalResidentRamBytes: 0,
    totalResidentVramBytes: 0,
    totalSavedRamBytes: 0,
    totalSavedVramBytes: 0,
    availableMemoryBytes: 0,
    hasUncertainVramModules: false,
    hasUncertainMemoryModules: false,
    uncertainKinds: [],
    modules: engineOverrides
      ? [
          {
            id: 'firefly-ai-engine',
            clusterId: 'analysis_suite',
            modelGeneration: 0,
            defaultMemoryKind: 'vram',
            effectiveMemoryKind: 'vram',
            i18nNameKey: '萤核AI引擎',
            state: 'hibernated',
            residentBytes: 0,
            lastActiveTimestamp: 0,
            crashStreak: 0,
            unloadFailStreak: 0,
            blockedUnloadNoHandle: 0,
            blockedUnloadIdentity: null,
            activeTasks: 0,
            ...engineOverrides
          }
        ]
      : []
  })

  it('无快照、无目标模块或初始默认 hibernated（无释放记录）时返回 none', () => {
    expect(deriveEngineHibernationState(null)).toBe('none')
    expect(deriveEngineHibernationState(undefined)).toBe('none')
    expect(deriveEngineHibernationState(makeSnapshot(null))).toBe('none')
    // 从未运行过的默认初始 hibernated（无 lastReleasedBytes / lastReleased）
    expect(deriveEngineHibernationState(makeSnapshot({ state: 'hibernated' }))).toBe('none')
    expect(
      deriveEngineHibernationState(makeSnapshot({ state: 'hibernated', lastReleasedBytes: 0 }))
    ).toBe('none')
    // lastReleased.state === 'reserved'（与 memory-gauges 同源：未确认释放）返回 none
    expect(
      deriveEngineHibernationState(
        makeSnapshot({
          state: 'hibernated',
          lastReleasedBytes: 1800 * 1024 * 1024,
          lastReleased: {
            bytes: 1800 * 1024 * 1024,
            releasedAt: Date.now(),
            modelGeneration: 1,
            kind: 'vram',
            state: 'reserved'
          }
        })
      )
    ).toBe('none')
    // lastReleased.modelGeneration 与当前 modelGeneration 不一致（跨代残留）返回 none
    expect(
      deriveEngineHibernationState(
        makeSnapshot({
          state: 'hibernated',
          modelGeneration: 2,
          lastReleasedBytes: 1800 * 1024 * 1024,
          lastReleased: {
            bytes: 1800 * 1024 * 1024,
            releasedAt: Date.now(),
            modelGeneration: 1,
            kind: 'vram',
            state: 'available'
          }
        })
      )
    ).toBe('none')
    expect(deriveEngineHibernationState(makeSnapshot({ state: 'resident' }))).toBe('none')
    expect(deriveEngineHibernationState(makeSnapshot({ state: 'error' }))).toBe('none')
  })

  it('已休眠释放内存或排空准备休眠时返回 hibernated，冷启动唤醒时返回 waking', () => {
    expect(
      deriveEngineHibernationState(
        makeSnapshot({
          state: 'hibernated',
          lastReleasedBytes: 1800 * 1024 * 1024
        })
      )
    ).toBe('hibernated')
    expect(
      deriveEngineHibernationState(
        makeSnapshot({
          state: 'hibernated',
          modelGeneration: 1,
          lastReleased: {
            bytes: 1800 * 1024 * 1024,
            releasedAt: Date.now(),
            modelGeneration: 1,
            kind: 'vram',
            state: 'available'
          }
        })
      )
    ).toBe('hibernated')
    expect(deriveEngineHibernationState(makeSnapshot({ state: 'draining' }))).toBe('hibernated')
    expect(deriveEngineHibernationState(makeSnapshot({ state: 'loading' }))).toBe('waking')
  })
})

describe('生成式引擎引导与显卡推荐按子态 24h 静默持久化辅助函数', () => {
  it('按子态写入/读取/过期判定、局部清零与全量清零（含历史键清理）', () => {
    const store = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      }
    }
    store.set(LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY, '1')

    const t0 = 1_700_000_000_000
    let map = recordEngineGuideDismiss({}, 'setup_model', t0, mockStorage)
    map = recordEngineGuideDismiss(map, 'gpu_recommendation', t0, mockStorage)
    expect(map).toEqual({ setup_model: t0, gpu_recommendation: t0 })
    expect(readEngineGuideDismissMap(mockStorage)).toEqual({
      setup_model: t0,
      gpu_recommendation: t0
    })
    expect(isEngineGuideVariantDismissed(map, 'setup_model', t0 + 1000)).toBe(true)
    expect(isEngineGuideVariantDismissed(map, 'gpu_recommendation', t0 + 1000)).toBe(true)
    expect(isEngineGuideVariantDismissed(map, 'engine_offline', t0 + 1000)).toBe(false)
    expect(
      isEngineGuideVariantDismissed(map, 'setup_model', t0 + ENGINE_GUIDE_DISMISS_TTL_MS)
    ).toBe(false)
    // 系统时钟回拨不永久锁死
    expect(isEngineGuideVariantDismissed(map, 'setup_model', t0 - 1)).toBe(false)

    // 局部清零仅清除引擎引导子态，不影响 gpu_recommendation
    const afterReady = clearEngineGuideDismissVariants(
      map,
      ['install_engine', 'setup_model', 'engine_offline'],
      { clearLegacyKey: true, storage: mockStorage }
    )
    expect(afterReady).toEqual({ gpu_recommendation: t0 })
    expect(store.has(LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY)).toBe(false)
    expect(readEngineGuideDismissMap(mockStorage)).toEqual({ gpu_recommendation: t0 })

    // 全量清零
    const cleared = clearEngineGuideDismiss(mockStorage)
    expect(cleared).toEqual({})
    expect(store.has(ENGINE_GUIDE_DISMISSED_STORAGE_KEY)).toBe(false)
  })
})

describe('isLocalGenerativeEngineUnavailable', () => {
  it('snapshot 未就绪（null/undefined）时返回 false，避免首次探活前误拦截', () => {
    expect(isLocalGenerativeEngineUnavailable(null)).toBe(false)
    expect(isLocalGenerativeEngineUnavailable(undefined)).toBe(false)
  })

  it('未安装引擎/后端/模型或离线/报错时返回 true', () => {
    expect(isLocalGenerativeEngineUnavailable({ setupState: 'needs_binary' })).toBe(true)
    expect(isLocalGenerativeEngineUnavailable({ setupState: 'needs_backend' })).toBe(true)
    expect(
      isLocalGenerativeEngineUnavailable({
        setupState: 'needs_model',
        backend: 'cuda',
        modelCount: 0
      })
    ).toBe(true)
    expect(isLocalGenerativeEngineUnavailable({ setupState: 'offline', connected: false })).toBe(
      true
    )
    expect(
      isLocalGenerativeEngineUnavailable({ connected: true, modelCount: 0, backend: 'cuda' })
    ).toBe(true)
    expect(
      isLocalGenerativeEngineUnavailable({
        connected: true,
        setupState: 'ready',
        raw: { status: 'error' }
      })
    ).toBe(true)
  })

  it('已就绪且有模型时返回 false', () => {
    expect(
      isLocalGenerativeEngineUnavailable({
        connected: true,
        available: true,
        hasInstalledEngines: true,
        modelCount: 1,
        setupState: 'ready',
        raw: { status: 'ready' }
      })
    ).toBe(false)
  })
})

describe('resolveFooterEnginePresentation — 真实故障与 engine_offline 互斥（P0-2）', () => {
  it('setupState=ready + effectiveStatus=STOPPED 但存在未抑制真实故障（engineReportedError / hasStoreError）时，不进入 engine_offline，确保 error 优先', () => {
    const res = resolveFooterEnginePresentation({
      currentAiServiceMode: 'local',
      isAdvancedAiEnabled: true,
      isCpuMode: false,
      setupState: 'ready',
      effectiveStatus: AIServiceStatus.STOPPED,
      serviceStatus: AIServiceStatus.STOPPED,
      effectiveErrorCode: null,
      hasStoreError: false,
      hasCpuError: false,
      engineReportedError: true,
      isCloudApiKeyError: false,
      showRecommendation: false,
      engineGuideDismissedMap: {},
      nowMs: 1_700_000_000_000
    })

    expect(res.showAiError).toBe(true)
    expect(res.topBanner).toBe('error')
    expect(res.guideVariant).toBe('none')
  })

  it('setupState=ready + effectiveStatus=ERROR 时直接展示 error，不进入 engine_offline', () => {
    const res = resolveFooterEnginePresentation({
      currentAiServiceMode: 'local',
      isAdvancedAiEnabled: true,
      isCpuMode: false,
      setupState: 'ready',
      effectiveStatus: AIServiceStatus.ERROR,
      serviceStatus: AIServiceStatus.ERROR,
      effectiveErrorCode: AIErrorType.GPU_DRIVER_OUTDATED,
      hasStoreError: true,
      hasCpuError: false,
      engineReportedError: true,
      isCloudApiKeyError: false,
      showRecommendation: false,
      engineGuideDismissedMap: {},
      nowMs: 1_700_000_000_000
    })

    expect(res.showAiError).toBe(true)
    expect(res.topBanner).toBe('error')
    expect(res.guideVariant).toBe('none')
  })
})
