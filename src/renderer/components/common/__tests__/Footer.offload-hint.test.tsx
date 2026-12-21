// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { AIServiceStatus } from '@firefly/types'
import { hasTechnicalJargon } from '../footer-display-helpers'
;(globalThis as any).__APP_VERSION__ = '1.0.0'
;(globalThis as any).__BUILD_LABEL__ = ''

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

let mockActiveLanguage = 'zh-CN'

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      const localized = mockActiveLanguage === 'en-US' ? `[en] ${str}` : str
      if (!params) return localized
      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
        localized
      )
    },
    activeLanguage: mockActiveLanguage
  })
}))

vi.mock('@/renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/renderer/components/common/PersistentTooltip', () => ({
  PersistentTooltip: ({
    children,
    content
  }: {
    children: React.ReactNode
    content?: React.ReactNode
  }) => <div data-tooltip-content={typeof content === 'string' ? content : ''}>{children}</div>
}))

vi.mock('@/renderer/components/common/EnergyTransparencyBadge', () => ({
  EnergyTransparencyBadge: () => null
}))

vi.mock('@/renderer/components/common/FooterConfigTicker', () => ({
  FooterConfigTicker: () => null
}))

vi.mock('../EnvRecoveryBanner', () => ({
  EnvRecoveryBanner: () => null
}))

vi.mock('@/renderer/hooks/useLlmGatewaySnapshot', () => ({
  useLlmGatewaySnapshot: () => ({ snapshot: null })
}))

vi.mock('@/renderer/lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

vi.mock('@/renderer/lib/marketing-link', () => ({
  getOfficialSiteOrigin: () => 'https://aifolder.iocn.cn',
  buildOfficialUpdatesUrl: (version?: string | null) =>
    `https://aifolder.iocn.cn/zh-CN/updates${version ? `#v${version}` : ''}`
}))

import { Footer } from '@/renderer/components/common/Footer'
import { useAIServiceStore } from '@/renderer/stores/ai-service-store'
import { useAnalysisQueueStore } from '@/renderer/stores/analysis-queue-store'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore } from '@/renderer/stores/engine-store'
import { useHibernationStore } from '@/renderer/stores/hibernation-store'
import { useConfigStore } from '@/renderer/stores/config-store'

describe('Footer 低速/半卸载零黑话提示与术语防泄漏', () => {
  beforeEach(() => {
    mockActiveLanguage = 'zh-CN'
    window.localStorage.clear()
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'local', analysisMode: 'quick_name' } as any
    })
    useAIServiceStore.setState({
      error: null,
      status: AIServiceStatus.RUNNING,
      isErrorDialogOpen: false
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.RUNNING,
      modelMode: 'local',
      lastError: null,
      modelName: 'qwen3-8b'
    })
    useEngineStore.setState({
      snapshot: null,
      loading: false,
      subscribe: () => () => {}
    } as any)
    useHibernationStore.setState({ snapshot: null } as any)
    useAnalysisQueueStore.setState({ snapshot: null } as any)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('hasTechnicalJargon 拦截 n_gpu_layers / Step B1 / tok/s / AbortError 等底层黑话，放行人话提示', () => {
    expect(hasTechnicalJargon('n_gpu_layers=12')).toBe(true)
    expect(hasTechnicalJargon('触发 Step B1 回落')).toBe(true)
    expect(hasTechnicalJargon('生成速率 1.4 tok/s')).toBe(true)
    expect(hasTechnicalJargon('AbortError: REQUEST_TIMEOUT')).toBe(true)
    expect(hasTechnicalJargon('partial offload mode')).toBe(true)

    expect(hasTechnicalJargon('省显存慢速运行')).toBe(false)
    expect(hasTechnicalJargon('处理器慢速运行')).toBe(false)
    expect(hasTechnicalJargon('请关闭占用显存的软件')).toBe(false)
    expect(
      hasTechnicalJargon(
        '当前显卡内存较紧张，模型正在省显存慢速运行，单个文件分析会比平时慢一些；系统已自动放宽等待时长，如需提速可在模型管理中切换更轻量的模型。'
      )
    ).toBe(false)
  })

  it('本地引擎 ready 且 n_gpu_layers=12（partial）时展示「省显存慢速运行」零黑话徽章', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelName: 'qwen3-8b',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: {
          status: 'ready',
          runtime_params: { ctx_size: 4096, n_gpu_layers: 12 }
        }
      }
    })

    render(<Footer />)

    const badge = screen.getByTestId('footer-offload-slow-badge')
    expect(badge.getAttribute('data-offload-mode')).toBe('partial')
    expect(badge.textContent).toContain('省显存慢速运行')
    expect(hasTechnicalJargon(badge.textContent || '')).toBe(false)
  })

  it('本地引擎 ready 且 n_gpu_layers=0（cpu）时展示「处理器慢速运行」零黑话徽章', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cpu',
        modelName: 'qwen3-8b',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: {
          status: 'ready',
          runtime_params: { ctx_size: 4096, n_gpu_layers: 0 }
        }
      }
    })

    render(<Footer />)

    const badge = screen.getByTestId('footer-offload-slow-badge')
    expect(badge.getAttribute('data-offload-mode')).toBe('cpu')
    expect(badge.textContent).toContain('处理器慢速运行')
    expect(hasTechnicalJargon(badge.textContent || '')).toBe(false)
  })

  it('全量卸载（n_gpu_layers=-1）或非就绪态（stopped）不展示慢速提示徽章', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelName: 'qwen3-8b',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: {
          status: 'ready',
          runtime_params: { ctx_size: 4096, n_gpu_layers: -1 }
        }
      }
    })

    const { rerender } = render(<Footer />)
    expect(screen.queryByTestId('footer-offload-slow-badge')).toBeNull()

    act(() => {
      useEngineStore.setState({
        snapshot: {
          connected: true,
          available: true,
          backend: 'cuda',
          modelName: 'qwen3-8b',
          modelCount: 1,
          hasInstalledEngines: true,
          setupState: 'ready',
          raw: {
            status: 'stopped',
            runtime_params: { ctx_size: 4096, n_gpu_layers: 12 }
          }
        }
      })
    })
    rerender(<Footer />)
    expect(screen.queryByTestId('footer-offload-slow-badge')).toBeNull()
  })

  it('界面语言切换（activeLanguage 变更）时慢速提示徽章文案实时刷新', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cuda',
        modelName: 'qwen3-8b',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: {
          status: 'ready',
          runtime_params: { ctx_size: 4096, n_gpu_layers: 12 }
        }
      }
    })

    const { rerender } = render(<Footer />)
    expect(screen.getByTestId('footer-offload-slow-badge').textContent).toContain('省显存慢速运行')

    mockActiveLanguage = 'en-US'
    rerender(<Footer />)
    expect(screen.getByTestId('footer-offload-slow-badge').textContent).toContain(
      '[en] 省显存慢速运行'
    )
  })

  it('慢速运行徽章按 4 秒节奏轮播「请关闭占用显存的软件」，悬停暂停、移出恢复', () => {
    vi.useFakeTimers()
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        backend: 'cpu',
        modelName: 'qwen3-8b',
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: {
          status: 'ready',
          runtime_params: { ctx_size: 4096, n_gpu_layers: 0 }
        }
      }
    })

    const { rerender } = render(<Footer />)
    const badge = screen.getByTestId('footer-offload-slow-badge')

    expect(badge.getAttribute('data-active-slide')).toBe('status')
    expect(badge.textContent).toContain('处理器慢速运行')

    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(badge.getAttribute('data-active-slide')).toBe('action')
    expect(badge.textContent).toContain('请关闭占用显存的软件')
    expect(hasTechnicalJargon(badge.textContent || '')).toBe(false)

    // 悬停暂停轮播
    fireEvent.mouseEnter(badge)
    act(() => {
      vi.advanceTimersByTime(8000)
    })
    expect(badge.getAttribute('data-active-slide')).toBe('action')
    expect(badge.textContent).toContain('请关闭占用显存的软件')

    // 切语言时当前轮播文案同样实时刷新
    mockActiveLanguage = 'en-US'
    rerender(<Footer />)
    expect(badge.textContent).toContain('[en] 请关闭占用显存的软件')

    // 移出恢复轮播，4 秒后切回主状态文案
    fireEvent.mouseLeave(badge)
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(badge.getAttribute('data-active-slide')).toBe('status')
    expect(badge.textContent).toContain('[en] 处理器慢速运行')
  })
})
