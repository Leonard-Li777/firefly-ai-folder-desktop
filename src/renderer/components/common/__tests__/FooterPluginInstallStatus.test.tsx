// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return str.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('@app/languages', () => ({
  default: { activeLanguage: 'zh-CN' },
  t: (str: string) => str
}))

vi.mock('@/renderer/lib/utils', () => ({
  MaterialIcon: ({ icon, className }: any) => (
    <span data-testid={`icon-${icon}`} className={className} />
  )
}))

import { FooterPluginInstallStatus } from '../FooterPluginInstallStatus'
import { usePluginCenterStore, type PluginModuleItem } from '@/renderer/stores/plugin-center-store'

function makeModule(overrides: Partial<PluginModuleItem> = {}): PluginModuleItem {
  return {
    id: 'plugin_ocr_basic',
    name: '文字识别插件',
    description: 'OCR',
    version: '1.0.0',
    size_bytes: 1024,
    capability_slot: 'ocr',
    category: 'document',
    is_builtin: true,
    install_state: 'not_installed',
    is_active: false,
    is_running: false,
    is_crashed: false,
    error_message: null,
    download_progress: null,
    ...overrides
  } as PluginModuleItem
}

describe('FooterPluginInstallStatus (#4 后台选配插件安装状态轻量指示器)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePluginCenterStore.getState().resetForTest()
    usePluginCenterStore.setState({ modules: [] })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    delete (window as any).electronAPI
  })

  it('无后台安装任务且无失败插件时静默不渲染', () => {
    usePluginCenterStore.setState({
      modules: [makeModule({ install_state: 'active', is_active: true })]
    })
    const { container } = render(<FooterPluginInstallStatus />)
    expect(container.innerHTML).toBe('')
  })

  it('单个插件后台下载中展示进度胶囊，点击打开插件中心', () => {
    const openOverlaySpy = vi.fn().mockResolvedValue(undefined)
    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'plugin_asr',
          name: '语音转文字',
          install_state: 'downloading',
          download_progress: { percentage: 42, speed_bytes_per_sec: 1024, is_resumed: false }
        })
      ],
      openOverlay: openOverlaySpy
    })

    render(<FooterPluginInstallStatus />)
    const pill = screen.getByTestId('footer-plugin-install-status')
    expect(pill.textContent).toContain('正在安装插件 42%')
    expect(pill.getAttribute('title')).toContain('语音转文字')

    fireEvent.click(pill)
    expect(openOverlaySpy).toHaveBeenCalledTimes(1)
  })

  it('多个插件并发后台安装时汇总数量与平均进度', () => {
    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'plugin_a',
          name: '插件A',
          install_state: 'downloading',
          download_progress: { percentage: 20, speed_bytes_per_sec: 0, is_resumed: false }
        }),
        makeModule({
          id: 'plugin_b',
          name: '插件B',
          install_state: 'downloading',
          download_progress: { percentage: 80, speed_bytes_per_sec: 0, is_resumed: false }
        })
      ]
    })

    render(<FooterPluginInstallStatus />)
    const pill = screen.getByTestId('footer-plugin-install-status')
    expect(pill.textContent).toContain('正在安装 2 个插件 50%')
  })

  it('后台安装完成后短暂展示就绪提示，5 秒后自动收起', () => {
    vi.useFakeTimers()
    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'plugin_ocr',
          install_state: 'downloading',
          download_progress: { percentage: 90, speed_bytes_per_sec: 0, is_resumed: false }
        })
      ]
    })

    const { rerender } = render(<FooterPluginInstallStatus />)
    expect(screen.getByTestId('footer-plugin-install-status')).toBeDefined()

    act(() => {
      usePluginCenterStore.setState({
        modules: [makeModule({ id: 'plugin_ocr', install_state: 'active', is_active: true })]
      })
    })
    rerender(<FooterPluginInstallStatus />)

    expect(screen.getByTestId('footer-plugin-install-done').textContent).toContain('插件已安装就绪')

    act(() => {
      vi.advanceTimersByTime(5100)
    })
    expect(screen.queryByTestId('footer-plugin-install-done')).toBeNull()
  })

  it('后台安装失败时展示可点击重试与可收起的警示胶囊', () => {
    const openOverlaySpy = vi.fn().mockResolvedValue(undefined)
    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'plugin_tts',
          name: '语音播报',
          install_state: 'error',
          error_message: '网络中断'
        })
      ],
      openOverlay: openOverlaySpy
    })

    render(<FooterPluginInstallStatus />)
    const errorPill = screen.getByTestId('footer-plugin-install-error')
    expect(errorPill.textContent).toContain('插件安装未完成')

    fireEvent.click(screen.getByTestId('footer-plugin-install-error-btn'))
    expect(openOverlaySpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('footer-plugin-install-error-dismiss'))
    expect(screen.queryByTestId('footer-plugin-install-error')).toBeNull()
  })

  it('subscribeProgress 引用计数去重：多次订阅仅注册一次 IPC 监听并在全部释放后退订', () => {
    const rawUnsub = vi.fn()
    const onProgress = vi.fn(() => rawUnsub)
    Object.assign(window, {
      electronAPI: {
        modularResource: { onProgress }
      }
    })

    const unsub1 = usePluginCenterStore.getState().subscribeProgress()
    const unsub2 = usePluginCenterStore.getState().subscribeProgress()
    expect(onProgress).toHaveBeenCalledTimes(1)

    unsub1()
    expect(rawUnsub).not.toHaveBeenCalled()

    unsub2()
    expect(rawUnsub).toHaveBeenCalledTimes(1)
  })

  it('影音深度增强（AvEnhance）下载进度实时同步到 Footer，且 loadModules 刷新不会回退为 0%', async () => {
    let setupListener: ((next: any) => void) | null = null
    const rawAvUnsub = vi.fn()
    let daoInstallState: 'downloading' | 'active' | 'not_installed' = 'downloading'
    const listMock = vi.fn().mockImplementation(async () => [
      {
        id: 'wemm-stage2-omni-0.9b',
        name: '影音深度检索模型',
        install_state: daoInstallState,
        download_progress:
          daoInstallState === 'downloading'
            ? { percentage: 0, speed_bytes_per_sec: 0, is_resumed: false }
            : undefined
      }
    ])

    Object.assign(window, {
      electronAPI: {
        modularResource: {
          list: listMock,
          onProgress: vi.fn(() => vi.fn())
        },
        avEnhance: {
          getSetupState: vi.fn().mockResolvedValue({ ok: true, states: {} }),
          onSetupStateChanged: vi.fn((cb: any) => {
            setupListener = cb
            return rawAvUnsub
          })
        }
      }
    })

    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'wemm-stage2-omni-0.9b',
          name: '影音深度检索模型',
          install_state: 'downloading',
          download_progress: undefined
        })
      ]
    })

    const { unmount } = render(<FooterPluginInstallStatus />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 0%'
    )

    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'downloading_model',
        progress: 64,
        speedBytesPerSec: 11219763,
        installState: 'downloading',
        updatedAtMs: Date.now()
      })
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 64%'
    )

    // 模拟打开插件中心触发 loadModules()，即使 DAO 返回 0% 也必须保留 64%
    await act(async () => {
      await usePluginCenterStore.getState().loadModules()
    })
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 64%'
    )

    // 下载完成后过渡到「插件已安装就绪」
    daoInstallState = 'active'
    await act(async () => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'completed',
        progress: 100,
        speedBytesPerSec: 0,
        installState: 'active',
        updatedAtMs: Date.now() + 100
      })
      await Promise.resolve()
    })
    expect(screen.getByTestId('footer-plugin-install-done').textContent).toContain('插件已安装就绪')

    // 后续卸载后 loadModules() 不得被已完成的旧缓存覆盖回 active
    daoInstallState = 'not_installed'
    await act(async () => {
      await usePluginCenterStore.getState().loadModules()
    })
    expect(
      usePluginCenterStore.getState().modules.find(m => m.id === 'wemm-stage2-omni-0.9b')
        ?.install_state
    ).toBe('not_installed')

    unmount()
    expect(rawAvUnsub).toHaveBeenCalledTimes(1)
  })

  it('挂载时通过 avEnhance.getSetupState 补全正在进行的影音插件下载百分比', async () => {
    Object.assign(window, {
      electronAPI: {
        avEnhance: {
          getSetupState: vi.fn().mockResolvedValue({
            ok: true,
            states: {
              av_video: {
                moduleId: 'av_video',
                phase: 'downloading_model',
                progress: 37,
                speedBytesPerSec: 5242880,
                installState: 'downloading',
                updatedAtMs: 1000
              }
            }
          }),
          onSetupStateChanged: vi.fn(() => vi.fn())
        }
      }
    })

    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'wemm-stage3-video-2b',
          name: '视频理解深度增强',
          install_state: 'not_installed',
          download_progress: undefined
        })
      ]
    })

    render(<FooterPluginInstallStatus />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 37%'
    )
  })

  it('中途取消下载不误弹「插件已安装就绪」，NaN 进度安全钳制为 0%，且 scope=installed 下仍可展示影音进度', async () => {
    let setupListener: ((next: any) => void) | null = null
    Object.assign(window, {
      electronAPI: {
        avEnhance: {
          getSetupState: vi.fn().mockResolvedValue({ ok: true, states: {} }),
          onSetupStateChanged: vi.fn((cb: any) => {
            setupListener = cb
            return vi.fn()
          })
        }
      }
    })

    // 模拟 scope === 'installed' 时 modules 中尚未包含 wemm-stage2-omni-0.9b
    usePluginCenterStore.setState({
      scope: 'installed',
      modules: [makeModule({ id: 'plugin_regular', install_state: 'active', is_active: true })]
    })

    render(<FooterPluginInstallStatus />)
    await act(async () => {
      await Promise.resolve()
    })

    // NaN / Infinity 进度安全钳制为 0%
    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'downloading_model',
        progress: Number.NaN,
        speedBytesPerSec: Number.POSITIVE_INFINITY,
        installState: 'downloading',
        updatedAtMs: 100
      })
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 0%'
    )
    const mod = usePluginCenterStore.getState().modules.find(m => m.id === 'wemm-stage2-omni-0.9b')
    expect(mod?.download_progress?.percentage).toBe(0)
    expect(mod?.download_progress?.speed_bytes_per_sec).toBe(0)

    // 正常推进到 52%
    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'downloading_model',
        progress: 52,
        speedBytesPerSec: 1024,
        installState: 'downloading',
        updatedAtMs: 200
      })
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装插件 52%'
    )

    // 中途取消 -> idle + not_installed，不得弹出「插件已安装就绪」
    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'idle',
        progress: 0,
        speedBytesPerSec: 0,
        installState: 'not_installed',
        updatedAtMs: 300
      })
    })
    expect(screen.queryByTestId('footer-plugin-install-status')).toBeNull()
    expect(screen.queryByTestId('footer-plugin-install-done')).toBeNull()
  })

  it('5 秒就绪提示期间若出现新错误并被收起，就绪提示不会复活常驻；混合插件并发进度正确取均值', async () => {
    vi.useFakeTimers()
    let setupListener: ((next: any) => void) | null = null
    Object.assign(window, {
      electronAPI: {
        avEnhance: {
          getSetupState: vi.fn().mockResolvedValue({ ok: true, states: {} }),
          onSetupStateChanged: vi.fn((cb: any) => {
            setupListener = cb
            return vi.fn()
          })
        }
      }
    })

    usePluginCenterStore.setState({
      modules: [
        makeModule({
          id: 'plugin_asr',
          name: '语音识别',
          install_state: 'downloading',
          download_progress: { percentage: 20, speed_bytes_per_sec: 0, is_resumed: false }
        }),
        makeModule({
          id: 'wemm-stage2-omni-0.9b',
          name: '影音深度检索模型',
          install_state: 'not_installed',
          download_progress: undefined
        })
      ]
    })

    render(<FooterPluginInstallStatus />)
    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'downloading_model',
        progress: 80,
        speedBytesPerSec: 2048,
        installState: 'downloading',
        updatedAtMs: 100
      })
    })
    expect(screen.getByTestId('footer-plugin-install-status').textContent).toContain(
      '正在安装 2 个插件 50%'
    )

    // 全部完成 -> 显示就绪提示
    act(() => {
      usePluginCenterStore.setState({
        modules: [
          makeModule({ id: 'plugin_asr', install_state: 'active', is_active: true }),
          makeModule({ id: 'wemm-stage2-omni-0.9b', install_state: 'active', is_active: true })
        ]
      })
    })
    expect(screen.getByTestId('footer-plugin-install-done')).toBeDefined()

    // 5 秒内出现错误 -> 就绪提示应立即清除，收起错误胶囊后不得复活
    act(() => {
      setupListener?.({
        moduleId: 'av_embed',
        phase: 'error',
        errorCode: 'ERR_NETWORK',
        installState: 'error',
        updatedAtMs: 200
      })
    })
    expect(screen.queryByTestId('footer-plugin-install-done')).toBeNull()
    expect(screen.getByTestId('footer-plugin-install-error')).toBeDefined()

    fireEvent.click(screen.getByTestId('footer-plugin-install-error-dismiss'))
    expect(screen.queryByTestId('footer-plugin-install-error')).toBeNull()
    expect(screen.queryByTestId('footer-plugin-install-done')).toBeNull()
  })
})
