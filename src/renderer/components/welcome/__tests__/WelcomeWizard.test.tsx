// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

vi.mock('@voerkai18n/react', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    useVoerkaI18n: () => ({
      t: (str: string, vars?: any) => {
        if (!vars) return str
        let res = str
        for (const [k, v] of Object.entries(vars)) {
          res = res.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
        }
        return res
      },
      activeLanguage: 'zh-CN',
      changeLanguage: vi.fn()
    })
  }
})

vi.mock('../../lib/posthog', () => ({
  captureEvent: vi.fn()
}))

const configMocks = vi.hoisted(() => ({
  completeSetup: vi.fn().mockResolvedValue(true)
}))

vi.mock('@stores/config-store', () => ({
  useWelcomeStore: {
    getState: () => ({
      completeSetup: configMocks.completeSetup
    })
  }
}))

vi.mock('@stores/settings-store', () => {
  const settingsState = {
    getConfigValue: vi.fn(() => 'zh-CN'),
    updateConfigValue: vi.fn().mockResolvedValue(true)
  }
  const useSettingsStore: any = (selector?: any) =>
    selector ? selector(settingsState) : settingsState
  useSettingsStore.getState = () => settingsState
  return {
    useSettingsStore,
    useConfigValue: vi.fn(() => 'zh-CN')
  }
})

vi.mock('../common/Header', () => ({
  Header: () => <div data-testid="mock-header">Header</div>
}))

// Step 3 复用插件中心的目录 store；这里只替换渲染层门面，不改动真实 store
const pluginCenterStoreMock = vi.hoisted(() => ({
  dirInfo: {
    currentPath: 'D:\\FireflyModules',
    currentDir: 'D:\\FireflyModules',
    usedBytes: 512 * 1024 * 1024,
    freeBytes: 80 * 1024 * 1024 * 1024,
    defaultDirNonAscii: false
  },
  dirPhase: 'STABLE',
  dirMigrationProgress: null,
  loadDirInfo: vi.fn().mockResolvedValue(null),
  pickDirectory: vi.fn().mockResolvedValue(null),
  validatePluginDir: vi.fn().mockResolvedValue({ valid: true }),
  changePluginDir: vi.fn().mockResolvedValue({ success: true }),
  subscribeDirMigrationProgress: vi.fn(() => () => undefined)
}))

vi.mock('@stores/plugin-center-store', () => {
  // 向导容器挂载时会直接调用 usePluginCenterStore.getState().loadDirInfo()，
  // 门面必须同时暴露选择器与 getState 两种取用方式，否则挂载即抛 TypeError
  const usePluginCenterStore: any = (selector: any) => selector(pluginCenterStoreMock)
  usePluginCenterStore.getState = () => pluginCenterStoreMock
  return {
    usePluginCenterStore,
    formatPluginErrorMessage: () => '插件操作发生未知异常，请稍后重试。'
  }
})

import { WelcomeWizard } from '../WelcomeWizard'

/**
 * 5 步顺序（用户确认）：
 * ①语言 → ②AI 引擎与智能能力装配 → ③选择插件安装目录 → ④插件怎么装 → ⑤安装与就绪
 */
describe('WelcomeWizard 五步流转测试 (能力 -> 目录 -> 安装方式 -> 安装 + 顶部 stepper)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(window, {
      electronAPI: {
        detectSystemResources: vi.fn().mockResolvedValue({
          totalMemGB: 16,
          totalMemMB: 16384,
          gpuName: 'NVIDIA RTX 4070',
          vramGB: 8,
          isGpuSupported: true,
          storageFreeGB: 50
        }),
        modularResource: {
          install: vi.fn().mockResolvedValue({ id: 'mock', install_state: 'active' }),
          smokeTest: vi.fn().mockResolvedValue({ success: true, latency_ms: 100 }),
          updateState: vi.fn().mockResolvedValue({ id: 'mock', install_state: 'active' }),
          abortAll: vi.fn().mockResolvedValue(true),
          importOfflinePackage: vi.fn().mockResolvedValue(null),
          applyInitialPluginDir: vi.fn().mockResolvedValue({ success: true }),
          enqueueBackgroundInstalls: vi.fn().mockResolvedValue([]),
          onProgress: vi.fn(() => () => undefined)
        },
        llmGateway: { setDesiredMode: vi.fn().mockResolvedValue(true) }
      }
    })
  })

  /** Step 1 -> Step 2（能力装配），并等硬件探测落定 */
  const goToStep2 = async () => {
    fireEvent.click(screen.getByText('继续'))
    await waitFor(() => expect(screen.getByText('AI 引擎与智能能力装配')).toBeDefined())
    await waitFor(() => expect(screen.getByText('16 GB')).toBeDefined())
  }

  /** Step 2 -> Step 3（安装目录） */
  const goToStep3 = async () => {
    fireEvent.click(screen.getByTestId('welcome-step2-next-btn'))
    await waitFor(() => expect(screen.getByText('选择插件安装目录')).toBeDefined())
  }

  /** Step 3 -> Step 4（插件怎么装） */
  const goToStep4 = async () => {
    fireEvent.click(screen.getByTestId('welcome-step3-next-btn'))
    await waitFor(() => expect(screen.getByText('插件怎么装？')).toBeDefined())
  }

  it('初始进入 Step 1 语言选择，顶部始终显示 5 格 stepper 与进度标题', async () => {
    // 容器挂载后会异步探测硬件并 setState；用 act 冲刷 Promise，避免 act(...) 警告
    await act(async () => {
      render(<WelcomeWizard onComplete={vi.fn()} />)
    })

    expect(screen.getByText('欢迎使用 - 初始设置')).toBeDefined()
    const stepper = screen.getByTestId('welcome-stepper')
    expect(stepper).toBeDefined()
    expect(screen.queryByTestId('welcome-stepper-caption')).toBeNull()
    for (let step = 1; step <= 5; step++) {
      expect(screen.getByTestId(`welcome-stepper-item-${step}`)).toBeDefined()
    }
    expect(screen.getByTestId('welcome-stepper-item-1').getAttribute('aria-current')).toBe('step')
    expect(stepper.textContent).toContain('能力装配')
    expect(stepper.textContent).toContain('安装目录')
    expect(stepper.textContent).toContain('插件安装方式')
  })

  it('Step 1 -> Step 2 进入「能力装配」，安装方式页不再排在第二位', async () => {
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()

    expect(screen.queryByText('插件怎么装？')).toBeNull()
    expect(screen.getByTestId('welcome-engine-gemma-card')).toBeDefined()
    expect(screen.getByTestId('welcome-step2-later-method-hint').textContent).toContain(
      '现在还不会下载文件'
    )
    expect(screen.getByTestId('welcome-stepper-item-2').getAttribute('aria-current')).toBe('step')

    fireEvent.click(screen.getByTestId('welcome-step2-back-btn'))
    expect(screen.getByText('欢迎使用 - 初始设置')).toBeDefined()
  })

  it('完整五步正向流转：选择不下盘，安装页才写入，最终按钮才落地首次运行配置', async () => {
    const onComplete = vi.fn()
    const modular = (window as any).electronAPI.modularResource
    render(<WelcomeWizard onComplete={onComplete} />)

    await goToStep2()
    expect(modular.install).not.toHaveBeenCalled()

    // Step 2 -> Step 3：目录页应有足够空间 / SSD 文案
    await goToStep3()
    expect(screen.getByTestId('welcome-step3-space-hint').textContent).toContain('固态硬盘（SSD）')
    expect(modular.install).not.toHaveBeenCalled()
    expect(configMocks.completeSetup).not.toHaveBeenCalled()
    expect(onComplete).not.toHaveBeenCalled()

    // Step 3 -> Step 4：安装方式页排在目录之后
    await goToStep4()
    expect(screen.getByTestId('welcome-method-online-card')).toBeDefined()
    expect(screen.getByTestId('welcome-method-offline-card')).toBeDefined()
    expect(modular.install).not.toHaveBeenCalled()

    // Step 4 -> Step 5：在线方式进入页面即开始下载
    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))
    await waitFor(() => expect(screen.getByTestId('welcome-step5-container')).toBeDefined())
    await waitFor(() => {
      expect(screen.getByText('主检索引擎安装完成，可以开始使用了！')).toBeDefined()
    })
    expect(modular.install).toHaveBeenCalledWith('engine_gemma_unified')
    expect((screen.getByTestId('welcome-enter-app-btn') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('welcome-enter-app-btn').textContent).toContain(
      '开启智能文件管理之旅'
    )
    expect(configMocks.completeSetup).not.toHaveBeenCalled()

    // 最终按钮：点击后才完成向导
    fireEvent.click(screen.getByTestId('welcome-enter-app-btn'))
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    expect(configMocks.completeSetup).toHaveBeenCalledTimes(1)
  })

  it('Step 4 选离线总包 -> Step 5 展示「选择离线安装包」按钮，不自动导入', async () => {
    const modular = (window as any).electronAPI.modularResource
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()
    await goToStep3()
    await goToStep4()

    fireEvent.click(screen.getByTestId('welcome-method-offline-card'))
    expect(screen.getByTestId('welcome-step4-offline-hint')).toBeDefined()

    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('welcome-step5-select-package-card')).toBeDefined()
    )
    expect(screen.getByTestId('welcome-step5-select-package-btn')).toBeDefined()
    expect(modular.importOfflinePackage).not.toHaveBeenCalled()
    expect(modular.install).not.toHaveBeenCalled()
    expect((screen.getByTestId('welcome-enter-app-btn') as HTMLButtonElement).disabled).toBe(true)
  })

  it('跨步骤选择提升到共享状态：Step 2 选轻巧引擎、Step 4 选离线，来回切换不丢失', async () => {
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()
    fireEvent.click(screen.getByTestId('welcome-engine-classic-card'))
    expect(screen.getByTestId('welcome-engine-classic-card').className).toContain('border-primary')

    await goToStep3()
    await goToStep4()
    fireEvent.click(screen.getByTestId('welcome-method-offline-card'))
    expect(screen.getByTestId('welcome-method-offline-card').className).toContain(
      'border-emerald-500'
    )

    // 一路返回到 Step 2 再走回来，两项选择都还在
    fireEvent.click(screen.getByTestId('welcome-step4-back-btn'))
    await waitFor(() => expect(screen.getByText('选择插件安装目录')).toBeDefined())
    fireEvent.click(screen.getByTestId('welcome-step3-back-btn'))
    await waitFor(() => expect(screen.getByText('AI 引擎与智能能力装配')).toBeDefined())
    expect(screen.getByTestId('welcome-engine-classic-card').className).toContain('border-primary')

    await goToStep3()
    await goToStep4()
    expect(screen.getByTestId('welcome-method-offline-card').className).toContain(
      'border-emerald-500'
    )
  })

  it('Step 5 返回 Step 4（安装方式）再进入时保留已就绪态，不重复安装', async () => {
    const modular = (window as any).electronAPI.modularResource
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()
    await goToStep3()
    await goToStep4()
    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))

    await waitFor(() => {
      expect(screen.getByText('主检索引擎安装完成，可以开始使用了！')).toBeDefined()
    })
    const callsAfterFirstRun = modular.install.mock.calls.length
    expect(callsAfterFirstRun).toBeGreaterThan(0)

    fireEvent.click(screen.getByTestId('welcome-step5-back-btn'))
    await waitFor(() => expect(screen.getByText('插件怎么装？')).toBeDefined())
    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))

    await waitFor(() => expect(screen.getByTestId('welcome-step5-container')).toBeDefined())
    expect((screen.getByTestId('welcome-enter-app-btn') as HTMLButtonElement).disabled).toBe(false)
    expect(modular.install.mock.calls.length).toBe(callsAfterFirstRun)
  })

  it('文件大小标签使用主题语义色（明暗模式均可读）', async () => {
    render(<WelcomeWizard initialStep={2} onComplete={vi.fn()} />)

    await waitFor(() => expect(screen.getByText('242.2 MiB')).toBeDefined())
    for (const sizeLabel of ['242.2 MiB', '304.4 MiB']) {
      const classes = screen.getByText(sizeLabel).className.split(/\s+/)
      expect(classes.some(c => /^bg-(muted|card|secondary)/.test(c))).toBe(true)
      expect(classes.some(c => /^text-(foreground|muted-foreground)$/.test(c))).toBe(true)
    }
  })

  it('硬件探测自适应看板：展示内存与显卡，且不再展示多余的生成式条目', async () => {
    const { unmount } = render(<WelcomeWizard initialStep={2} onComplete={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('16 GB')).toBeDefined())
    expect(screen.queryByText('智能起名与总结')).toBeNull()
    expect(screen.queryByText('轻巧办公版（无需独立显卡，低内存占用）')).toBeNull()
    unmount()
    ;(window as any).electronAPI.detectSystemResources.mockResolvedValue({
      totalMemGB: 32,
      totalMemMB: 32768,
      gpuName: 'NVIDIA GeForce RTX 4080',
      vramGB: 16,
      isGpuSupported: true,
      storageFreeGB: 120
    })
    render(<WelcomeWizard initialStep={2} onComplete={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('32 GB')).toBeDefined())
    expect(screen.queryByText('专业深度版（需独立显卡，深度整理）')).toBeNull()
  })

  it('initialStep 支持直接落到 2 / 3 / 4 / 5 任意一页', async () => {
    const cases: Array<[2 | 3 | 4 | 5, string]> = [
      [2, 'AI 引擎与智能能力装配'],
      [3, '选择插件安装目录'],
      [4, '插件怎么装？'],
      [5, '正在为你装好智能文件管理']
    ]

    for (const [step, title] of cases) {
      const { unmount } = render(<WelcomeWizard initialStep={step} onComplete={vi.fn()} />)
      expect(screen.getByText(title)).toBeDefined()
      expect(screen.getByTestId(`welcome-stepper-item-${step}`).getAttribute('aria-current')).toBe(
        'step'
      )
      unmount()
    }
  })
})

/**
 * 选配插件安装契约回归（真实事故：首次安装时用户手动勾选「语音识别与字幕提取」，
 * 进入主界面后其它选配插件都装好了，唯独它没装、插件中心仍显示「下载安装」按钮）。
 *
 * 两条独立根因：
 * 1. 硬件探测回填无条件覆盖用户手动勾选（探测晚于用户操作时，用户意图被静默丢弃，
 *    该插件永远不会进入后台安装队列，且界面无任何提示）；
 * 2. ASR 预选门槛过高（曾写成「内存 ≥ 16GB 且有独显」），而 totalMemGB 是系统可用内存
 *    （16GB 机器实测仅 15.5GB），导致 8G~16GB 的普通电脑一律落选，用户以为「装不了」。
 *    现口径：内存 ≥ 8G 即默认勾选。
 */
describe('WelcomeWizard 选配插件选择保留契约 (语音识别与字幕提取)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(window, {
      electronAPI: {
        detectSystemResources: vi.fn().mockResolvedValue({
          totalMemGB: 16,
          totalMemMB: 16384,
          gpuName: 'NVIDIA RTX 4070',
          vramGB: 8,
          isGpuSupported: true,
          storageFreeGB: 50
        }),
        modularResource: {
          install: vi.fn().mockResolvedValue({ id: 'mock', install_state: 'active' }),
          smokeTest: vi.fn().mockResolvedValue({ success: true, latency_ms: 100 }),
          updateState: vi.fn().mockResolvedValue({ id: 'mock', install_state: 'active' }),
          abortAll: vi.fn().mockResolvedValue(true),
          importOfflinePackage: vi.fn().mockResolvedValue(null),
          applyInitialPluginDir: vi.fn().mockResolvedValue({ success: true }),
          enqueueBackgroundInstalls: vi.fn().mockResolvedValue([]),
          onProgress: vi.fn(() => () => undefined)
        },
        llmGateway: { setDesiredMode: vi.fn().mockResolvedValue(true) }
      }
    })
  })

  /** Step 1 -> Step 2（能力装配） */
  const goToStep2 = async () => {
    fireEvent.click(screen.getByText('继续'))
    await waitFor(() => expect(screen.getByText('AI 引擎与智能能力装配')).toBeDefined())
  }

  const goToStep3 = async () => {
    fireEvent.click(screen.getByTestId('welcome-step2-next-btn'))
    await waitFor(() => expect(screen.getByText('选择插件安装目录')).toBeDefined())
  }

  const goToStep4 = async () => {
    fireEvent.click(screen.getByTestId('welcome-step3-next-btn'))
    await waitFor(() => expect(screen.getByText('插件怎么装？')).toBeDefined())
  }

  it('硬件探测晚于用户操作时，用户手动勾选的语音识别插件必须保留并进入安装队列', async () => {
    let resolveProbe: (value: any) => void = () => {}
    const probePromise = new Promise<any>(resolve => {
      resolveProbe = resolve
    })
    ;(window as any).electronAPI.detectSystemResources = vi.fn(() => probePromise)

    const modular = (window as any).electronAPI.modularResource
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()

    // 低配机器：探针结论是「不推荐语音识别」，用户仍手动勾选
    fireEvent.click(screen.getByTestId('welcome-asr-sensevoice-card'))
    expect(screen.getByTestId('welcome-asr-sensevoice-card').className).toContain(
      'border-emerald-500'
    )

    // 硬件探测此刻才返回：绝不能把用户已勾选的项改回未勾选
    await act(async () => {
      resolveProbe({
        totalMemGB: 3.7,
        totalMemMB: 3900,
        gpuName: '集成显卡 / 普通办公',
        vramGB: 0,
        isGpuSupported: false,
        storageFreeGB: 50
      })
      await probePromise
    })
    expect(screen.getByTestId('welcome-asr-sensevoice-card').className).toContain(
      'border-emerald-500'
    )

    await goToStep3()
    await goToStep4()
    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))
    await waitFor(() => expect(screen.getByTestId('welcome-step5-container')).toBeDefined())
    await waitFor(() => {
      expect(screen.getByText('主检索引擎安装完成，可以开始使用了！')).toBeDefined()
    })

    await waitFor(() => expect(modular.enqueueBackgroundInstalls).toHaveBeenCalled())
    const queuedIds = modular.enqueueBackgroundInstalls.mock.calls[0][0] as string[]
    expect(queuedIds).toContain('asr_sensevoice_onnx')
  })

  it('硬件探测晚于用户操作时，用户手动取消勾选的插件不得被回填重新勾上', async () => {
    let resolveProbe: (value: any) => void = () => {}
    const probePromise = new Promise<any>(resolve => {
      resolveProbe = resolve
    })
    ;(window as any).electronAPI.detectSystemResources = vi.fn(() => probePromise)

    const modular = (window as any).electronAPI.modularResource
    render(<WelcomeWizard onComplete={vi.fn()} />)

    await goToStep2()

    // 用户先勾选再取消：最终意图是「不装」
    fireEvent.click(screen.getByTestId('welcome-asr-sensevoice-card'))
    expect(screen.getByTestId('welcome-asr-sensevoice-card').className).toContain(
      'border-emerald-500'
    )
    fireEvent.click(screen.getByTestId('welcome-asr-sensevoice-card'))
    expect(screen.getByTestId('welcome-asr-sensevoice-card').className).not.toContain(
      'border-emerald-500'
    )

    // 高配机器的探针结论是「推荐语音识别」，但不得覆盖用户已经取消的选择
    await act(async () => {
      resolveProbe({
        totalMemGB: 31.2,
        totalMemMB: 31900,
        gpuName: 'NVIDIA GeForce RTX 4080',
        vramGB: 16,
        isGpuSupported: true,
        storageFreeGB: 120
      })
      await probePromise
    })
    expect(screen.getByTestId('welcome-asr-sensevoice-card').className).not.toContain(
      'border-emerald-500'
    )

    await goToStep3()
    await goToStep4()
    fireEvent.click(screen.getByTestId('welcome-step4-next-btn'))
    await waitFor(() => expect(screen.getByTestId('welcome-step5-container')).toBeDefined())
    await waitFor(() => {
      expect(screen.getByText('主检索引擎安装完成，可以开始使用了！')).toBeDefined()
    })

    await waitFor(() => expect(modular.enqueueBackgroundInstalls).toHaveBeenCalled())
    const queuedIds = modular.enqueueBackgroundInstalls.mock.calls[0][0] as string[]
    expect(queuedIds).not.toContain('asr_sensevoice_onnx')
  })

  it('内存达到 8G 即默认勾选语音识别（8G 机器实测可用内存仅 7.6GB 也要算达标）', async () => {
    ;(window as any).electronAPI.detectSystemResources = vi.fn().mockResolvedValue({
      totalMemGB: 7.6,
      totalMemMB: 7800,
      gpuName: '集成显卡 / 普通办公',
      vramGB: 0,
      isGpuSupported: false,
      storageFreeGB: 50
    })

    render(<WelcomeWizard onComplete={vi.fn()} />)
    await goToStep2()

    await waitFor(() => expect(screen.getByText('7.6 GB')).toBeDefined())
    await waitFor(() =>
      expect(screen.getByTestId('welcome-asr-sensevoice-card').className).toContain(
        'border-emerald-500'
      )
    )
  })

  it('内存不足 8G 的机器不预勾选语音识别（不把重插件推给跑不动的机器）', async () => {
    ;(window as any).electronAPI.detectSystemResources = vi.fn().mockResolvedValue({
      totalMemGB: 3.7,
      totalMemMB: 3900,
      gpuName: '集成显卡 / 普通办公',
      vramGB: 0,
      isGpuSupported: false,
      storageFreeGB: 50
    })

    render(<WelcomeWizard onComplete={vi.fn()} />)
    await goToStep2()

    await waitFor(() => expect(screen.getByText('3.7 GB')).toBeDefined())
    await waitFor(() =>
      expect(screen.getByTestId('welcome-asr-sensevoice-card').className).not.toContain(
        'border-emerald-500'
      )
    )
  })
})
