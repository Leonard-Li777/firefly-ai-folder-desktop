import { describe, it, expect } from 'vitest'
import { AIErrorType, AIServiceStatus } from '@firefly/types'
import {
  clearEngineGuideDismiss,
  clearEngineGuideDismissVariants,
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
      showAiError: false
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
      showAiError: false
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

    // gpu_recommendation 在 24h 内静默，到期后重新展示
    const recDismissed = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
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
      showAiError: false
    })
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
