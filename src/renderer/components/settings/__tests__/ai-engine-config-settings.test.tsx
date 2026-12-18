// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'

const openUIMock = vi.fn().mockResolvedValue({ ok: true })
const getStatusMock = vi.fn().mockResolvedValue(null)
const startServiceMock = vi.fn().mockResolvedValue({ ok: true })
const stopServiceMock = vi.fn().mockResolvedValue({ ok: true })

if (typeof window !== 'undefined') {
  ;(window as any).electronAPI = {
    engineBridge: {
      getStatus: getStatusMock,
      onStatusChanged: vi.fn(() => () => {}),
      openUI: openUIMock,
      start: vi.fn().mockResolvedValue(true),
      startService: startServiceMock,
      stopService: stopServiceMock,
      shutdown: vi.fn().mockResolvedValue(undefined)
    },
    llmGateway: {
      getSnapshot: vi.fn().mockResolvedValue(null),
      onSnapshotChanged: vi.fn(() => () => {}),
      setDesiredMode: vi.fn().mockResolvedValue(undefined)
    }
  }
}

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str
  })
}))

vi.mock('../../../lib/posthog', () => ({
  captureEvent: vi.fn()
}))

vi.mock('../../../hooks/useLlmGatewaySnapshot', () => ({
  useLlmGatewaySnapshot: () => ({
    snapshot: null,
    refresh: vi.fn()
  })
}))

vi.mock('../VramArbiterMeterCard', () => ({
  VramArbiterMeterCard: () => <div data-testid="mock-vram-card" />
}))

vi.mock('../cloud-model-config-settings', () => ({
  CloudModelConfigSettings: () => <div data-testid="mock-cloud-config" />
}))

vi.mock('../cloud-error-card', () => ({
  CloudErrorCard: () => null
}))

vi.mock('../cpu-engine-dashboard', () => ({
  CpuEngineDashboard: () => <div data-testid="mock-cpu-dashboard" />
}))

import { AIEngineConfigSettings } from '../ai-engine-config-settings'
import { useEngineStore } from '../../../stores/engine-store'
import { useSettingsStore } from '../../../stores/settings-store'

describe('AIEngineConfigSettings - 萤核AI引擎首次无模型初始化引导', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    act(() => {
      useSettingsStore.setState({
        config: {
          aiServiceMode: 'local'
        } as any
      })
      useEngineStore.setState({
        loading: false,
        snapshot: null,
        subscribe: vi.fn(() => () => {})
      })
    })
  })

  it('已连接且 modelCount === 0 且服务未启动时，展示聚焦引导卡、优化文案并自动聚焦主按钮', async () => {
    act(() => {
      useEngineStore.setState({
        loading: false,
        snapshot: {
          connected: true,
          available: true,
          port: 38400,
          modelCount: 0,
          totalModelCount: 27,
          circuitState: 'closed',
          raw: { status: 'stopped' }
        } as any
      })
    })

    render(<AIEngineConfigSettings />)

    // 引导卡与优化文案可见（首要特性 + 4 项次要特性）
    expect(screen.getByTestId('engine-initial-setup-guide')).toBeDefined()
    expect(screen.getByText('配置引擎可解锁')).toBeDefined()
    expect(screen.getByText('更自然且完整的智能文件名和文本、图片描述')).toBeDefined()
    expect(screen.getByText('告别单词拼凑和机械感')).toBeDefined()
    expect(screen.getByText('扩充更多文件标签')).toBeDefined()
    expect(screen.getByText('图片与视觉内容的自然语言深度描述')).toBeDefined()
    expect(screen.getByText('文件质量按专业维度智能评分')).toBeDefined()
    expect(screen.getByText('由文件推导目录树，生成多套文件整理方案')).toBeDefined()
    expect(screen.getByText('已安装模型：0 / 27 个可用')).toBeDefined()

    // 大号主按钮存在且自动获得焦点
    const manageBtn = screen.getByRole('button', { name: /配置萤核AI引擎/ })
    expect(document.activeElement).toBe(manageBtn)

    // 隐藏易误导的顶部「启动服务」按钮及空白 4 格指标
    expect(screen.queryByRole('button', { name: /启动服务/ })).toBeNull()
    expect(screen.queryByText('引擎健康状况')).toBeNull()

    // 点击主按钮打开模型管理面板
    await act(async () => {
      fireEvent.click(manageBtn)
    })
    expect(openUIMock).toHaveBeenCalledWith({ panel: 'models' })
  })

  it('modelCount 尚未拉取（null）时，不误闪初始化引导卡', () => {
    act(() => {
      useEngineStore.setState({
        loading: false,
        snapshot: {
          connected: true,
          available: true,
          port: 38400,
          modelCount: null,
          totalModelCount: null,
          circuitState: 'closed',
          raw: { status: 'stopped' }
        } as any
      })
    })

    render(<AIEngineConfigSettings />)

    expect(screen.queryByTestId('engine-initial-setup-guide')).toBeNull()
    expect(screen.getByText('引擎健康状况')).toBeDefined()
    expect(screen.getByRole('button', { name: /启动服务/ })).toBeDefined()
  })

  it('已安装至少 1 个模型时，正常展示 4 格运行指标与启动服务按钮', () => {
    act(() => {
      useEngineStore.setState({
        loading: false,
        snapshot: {
          connected: true,
          available: true,
          port: 38400,
          backend: 'CUDA',
          modelCount: 2,
          totalModelCount: 27,
          circuitState: 'closed',
          raw: { status: 'stopped' }
        } as any
      })
    })

    render(<AIEngineConfigSettings />)

    expect(screen.queryByTestId('engine-initial-setup-guide')).toBeNull()
    expect(screen.getByText('2 / 27 个可用')).toBeDefined()
    expect(screen.getByRole('button', { name: /启动服务/ })).toBeDefined()
    expect(screen.getByRole('button', { name: /配置萤核AI引擎/ })).toBeDefined()
  })

  it('推理服务已运行（ready）时，即使 modelCount === 0 也不切换回首次初始化引导卡', () => {
    act(() => {
      useEngineStore.setState({
        loading: false,
        snapshot: {
          connected: true,
          available: true,
          port: 38400,
          backend: 'CUDA',
          modelCount: 0,
          totalModelCount: 27,
          circuitState: 'closed',
          raw: { status: 'ready' }
        } as any
      })
    })

    render(<AIEngineConfigSettings />)

    expect(screen.queryByTestId('engine-initial-setup-guide')).toBeNull()
    expect(screen.getByRole('button', { name: /停止服务/ })).toBeDefined()
  })
})
