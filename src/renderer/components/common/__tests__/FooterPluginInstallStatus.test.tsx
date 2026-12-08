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
})
