import { describe, it, expect } from 'vitest'
import { AIErrorType, AIServiceStatus } from '@firefly/types'
import {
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
  it('AC-1: 生产首次态 offline + MODEL_NOT_FOUND 时抑制红字报错，展示温和引导与 CTA', () => {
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
      showEnableEngineCta: true,
      secondaryBanner: 'first_run_guide',
      showAiError: false
    })
  })

  it('AC-2: 未安装引擎二进制 needs_binary + 任意报错时强制抑制红字，展示安装引导', () => {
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
      showEnableEngineCta: true,
      secondaryBanner: 'first_run_guide',
      showAiError: false
    })
  })

  it('AC-3: 引擎已连接但 0 模型 / 未装后端 / 建连竞态时展示待配置引导并抑制红字', () => {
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
      expect(res.showEnableEngineCta).toBe(true)
      expect(res.secondaryBanner).toBe('first_run_guide')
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
    expect(racing.secondaryBanner).toBe('first_run_guide')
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
      expect(res.showEnableEngineCta).toBe(false)
      expect(res.secondaryBanner).toBe('none')
      expect(res.showAiError).toBe(false)
    }
  })

  it('AC-5: 点击「知道了」后统一收起 CTA 与副行引导', () => {
    for (const setupState of ['needs_binary', 'needs_model', 'offline'] as const) {
      const res = resolveFooterEnginePresentation(
        makeInput({
          setupState,
          engineGuideDismissed: true,
          effectiveErrorCode: AIErrorType.MODEL_NOT_FOUND,
          serviceStatus: AIServiceStatus.ERROR
        })
      )
      expect(res.showEnableEngineCta).toBe(false)
      expect(res.secondaryBanner).toBe('none')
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
      showEnableEngineCta: false,
      secondaryBanner: 'none',
      showAiError: false
    })
  })

  it('AC-7: 已配置态与离线真实运行时故障不丢失且与 CTA 严格互斥', () => {
    // 7a: ready + 显存不足
    const vramErr = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'ready',
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.INSUFFICIENT_VRAM
      })
    )
    expect(vramErr.secondaryBanner).toBe('error')
    expect(vramErr.showAiError).toBe(true)
    expect(vramErr.showEnableEngineCta).toBe(false)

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
    expect(rawErr.secondaryBanner).toBe('error')
    expect(rawErr.showAiError).toBe(true)

    // 7c: offline + 明确显卡驱动故障（非初始化缺失类）→ 显示错误且不叠加 CTA
    const driverErr = resolveFooterEnginePresentation(
      makeInput({
        setupState: 'offline',
        serviceStatus: AIServiceStatus.ERROR,
        hasStoreError: true,
        effectiveErrorCode: AIErrorType.GPU_DRIVER_OUTDATED
      })
    )
    expect(driverErr.secondaryBanner).toBe('error')
    expect(driverErr.showAiError).toBe(true)
    expect(driverErr.showEnableEngineCta).toBe(false)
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
    expect(cloud.showEnableEngineCta).toBe(false)
    expect(cloud.secondaryBanner).toBe('error')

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
    expect(cpu.secondaryBanner).toBe('error')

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
      expect(disabled.showEnableEngineCta).toBe(false)
      expect(disabled.secondaryBanner).toBe('none')
    }
  })
})
