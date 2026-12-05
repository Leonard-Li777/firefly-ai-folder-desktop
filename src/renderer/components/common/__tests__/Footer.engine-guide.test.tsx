// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { AIErrorType, AIServiceStatus } from '@firefly/types'

;(globalThis as any).__APP_VERSION__ = '1.0.0'
;(globalThis as any).__BUILD_LABEL__ = ''

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str,
    activeLanguage: 'zh-CN'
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
  PersistentTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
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
  getOfficialSiteOrigin: () => 'https://example.com'
}))

import { Footer } from '@/renderer/components/common/Footer'
import { useAIServiceStore } from '@/renderer/stores/ai-service-store'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore } from '@/renderer/stores/engine-store'
import { useConfigStore } from '@/renderer/stores/config-store'

describe('Footer 首次使用生成式引擎引导与单槽位互斥渲染', () => {
  beforeEach(() => {
    window.localStorage.clear()
    useConfigStore.setState({
      config: { AI_SERVICE_MODE: 'local', analysisMode: 'quick_name' } as any
    })
    useAIServiceStore.setState({
      error: null,
      status: AIServiceStatus.STOPPED,
      isErrorDialogOpen: false
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.STOPPED,
      modelMode: 'local',
      lastError: null,
      modelName: null
    })
    useEngineStore.setState({
      snapshot: null,
      loading: false,
      subscribe: () => () => {}
    } as any)
  })

  it('生产首次态（offline + 含 GGUF 报错的 SERVER_START_FAILED）仅渲染 1 条温和引导，不暴露 GGUF 与红字报错', () => {
    const rawGgufError =
      '当前模型存储目录下未检测到任何 GGUF 模型文件，请先在模型管理中下载模型'

    useAIServiceStore.setState({
      status: AIServiceStatus.ERROR,
      error: {
        type: 'runtime',
        code: AIErrorType.SERVER_START_FAILED,
        message: rawGgufError,
        details: rawGgufError,
        suggestions: [],
        canRetry: true,
        canSwitchModel: true,
        autoRecovery: false
      }
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'local',
      lastError: rawGgufError
    })
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: true,
        modelCount: null,
        hasInstalledEngines: null,
        setupState: 'offline',
        lastError: rawGgufError,
        lastErrorCode: AIErrorType.MODEL_NOT_FOUND
      }
    })

    const { container } = render(<Footer />)

    const slot = screen.getByTestId('footer-secondary-banner-slot')
    expect(slot.children.length).toBeLessThanOrEqual(1)
    expect(screen.getByTestId('engine-guide-bar')).toBeTruthy()
    expect(screen.getByTestId('footer-enable-engine-cta')).toBeTruthy()
    expect(screen.getByTestId('footer-dismiss-engine-guide')).toBeTruthy()
    expect(container.textContent).not.toMatch(/GGUF/i)
    expect(container.textContent).not.toContain('点击查看原因')

    // 点击「知道了」后立即收起 CTA 与副行引导
    fireEvent.click(screen.getByTestId('footer-dismiss-engine-guide'))
    expect(screen.queryByTestId('footer-enable-engine-cta')).toBeNull()
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(slot.children.length).toBe(0)
  })

  it('未安装引擎二进制（needs_binary）展示「立即安装」与 engine-initial-setup-bar，且单槽位子节点 <= 1', () => {
    useEngineStore.setState({
      snapshot: {
        connected: false,
        available: false,
        modelCount: null,
        hasInstalledEngines: null,
        setupState: 'needs_binary',
        lastError: null,
        lastErrorCode: null
      }
    })

    const { container } = render(<Footer />)

    const slot = screen.getByTestId('footer-secondary-banner-slot')
    expect(slot.children.length).toBe(1)
    expect(screen.getByTestId('engine-initial-setup-bar')).toBeTruthy()
    expect(screen.getByTestId('footer-enable-engine-cta').textContent).toContain('立即安装')
    expect(container.textContent).not.toMatch(/GGUF/i)
  })

  it('已配置态（ready）发生真实显存错误时正常展示红字错误且不叠加引导条', () => {
    useAIServiceStore.setState({
      status: AIServiceStatus.ERROR,
      error: {
        type: 'memory',
        code: AIErrorType.INSUFFICIENT_VRAM,
        message: '显存不足，无法加载模型',
        suggestions: [],
        canRetry: true,
        canSwitchModel: true,
        autoRecovery: false
      }
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'local',
      lastError: '显存不足，无法加载模型'
    })
    useEngineStore.setState({
      snapshot: {
        connected: true,
        available: true,
        modelCount: 1,
        hasInstalledEngines: true,
        setupState: 'ready',
        raw: { status: 'error' },
        lastErrorCode: AIErrorType.INSUFFICIENT_VRAM
      }
    })

    const { container } = render(<Footer />)

    const slot = screen.getByTestId('footer-secondary-banner-slot')
    expect(slot.children.length).toBe(1)
    expect(screen.queryByTestId('engine-guide-bar')).toBeNull()
    expect(screen.queryByTestId('engine-initial-setup-bar')).toBeNull()
    expect(screen.queryByTestId('footer-enable-engine-cta')).toBeNull()
    expect(container.textContent).toContain('点击查看原因')
  })
})
