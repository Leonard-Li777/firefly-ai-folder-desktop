// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { AIServiceStatus } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (str: string) => str
}))

vi.mock('@/renderer/components/ui/dialog', () => ({
  Dialog: ({
    open,
    children
  }: {
    open: boolean
    onOpenChange?: (open: boolean) => void
    children: React.ReactNode
  }) => (open ? <div role="dialog">{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/renderer/lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

import { AIServiceErrorDialog } from '@/renderer/components/ai/AIServiceErrorDialog'
import { useAIServiceStore } from '@/renderer/stores/ai-service-store'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore } from '@/renderer/stores/engine-store'

describe('AIServiceErrorDialog 点击查看原因弹窗渲染锁', () => {
  beforeEach(() => {
    useAIServiceStore.setState({
      error: null,
      status: AIServiceStatus.ERROR,
      isErrorDialogOpen: true
    })
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'local',
      lastError: null
    })
    useEngineStore.setState({
      snapshot: null,
      loading: false
    })
  })

  it('storeError 与 lastError 均为空但 open=true 时仍渲染兜底错误弹窗（避免点击无响应）', () => {
    const onOpenSettings = vi.fn()
    const onClose = vi.fn()

    render(<AIServiceErrorDialog open={true} onClose={onClose} onOpenSettings={onOpenSettings} />)

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('错误详情')).toBeTruthy()
    expect(screen.getAllByText('AI服务异常').length).toBeGreaterThan(0)

    const settingsBtn = screen.getByRole('button', { name: /查看设置/ })
    fireEvent.click(settingsBtn)
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('非云端模式下 storeError 与 lastError 为空时回退展示引擎快照中的 lastError', () => {
    useEngineStore.setState({
      snapshot: {
        connected: false,
        lastError: 'CUDA 驱动版本过低导致引擎启动失败'
      },
      loading: false
    })

    render(<AIServiceErrorDialog open={true} onClose={vi.fn()} />)

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(/CUDA 驱动版本过低导致引擎启动失败/)).toBeTruthy()
  })

  it('云端模式下不串入本地引擎快照的 lastError，回退展示通用 AI服务异常', () => {
    useModelStore.setState({
      serviceStatus: AIServiceStatus.ERROR,
      modelMode: 'cloud',
      lastError: null
    })
    useEngineStore.setState({
      snapshot: {
        connected: false,
        lastError: '本地 llama.cpp 端口占用'
      },
      loading: false
    })

    render(<AIServiceErrorDialog open={true} onClose={vi.fn()} />)

    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.queryByText(/本地 llama\.cpp 端口占用/)).toBeNull()
    expect(screen.getAllByText('AI服务异常').length).toBeGreaterThan(0)
  })

  it('open=false 且无错误时不渲染弹窗', () => {
    render(<AIServiceErrorDialog open={false} onClose={vi.fn()} />)

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('非云端模式下 snapshot.lastError 为空但 raw.last_error 有值时，同步展示引擎真实错误并提供「在引擎中查看」', () => {
    useEngineStore.setState({
      snapshot: {
        connected: true,
        lastError: null,
        raw: {
          status: 'error',
          last_error: '未检测到已安装或硬件兼容的计算引擎，请先在引擎管理中下载适配引擎包'
        }
      },
      loading: false
    })

    render(<AIServiceErrorDialog open={true} onClose={vi.fn()} />)

    expect(
      screen.getByText(/未检测到已安装或硬件兼容的计算引擎，请先在引擎管理中下载适配引擎包/)
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: /在引擎中查看/ })).toBeTruthy()
  })

  it('非云端模式下点击「重试启动」会先强制调用 engineBridge.start() 再触发初始化', async () => {
    const startMock = vi.fn().mockResolvedValue(true)
    const initMock = vi.fn().mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      engineBridge: { start: startMock },
      aiService: {
        initialize: initMock,
        getStatus: vi.fn().mockResolvedValue(AIServiceStatus.IDLE),
        getCurrentPhase: vi.fn().mockResolvedValue('runtime'),
        getCapabilities: vi.fn().mockResolvedValue(null)
      }
    }

    render(<AIServiceErrorDialog open={true} onClose={vi.fn()} />)

    const retryBtn = screen.getByRole('button', { name: /重试启动/ })
    fireEvent.click(retryBtn)

    await vi.waitFor(() => {
      expect(startMock).toHaveBeenCalledTimes(1)
      expect(initMock).toHaveBeenCalledTimes(1)
    })
  })

  it('点击「重试启动」但 engineBridge.start() 返回 false 时不关闭弹窗，避免静默吞掉启动失败', async () => {
    const startMock = vi.fn().mockResolvedValue(false)
    const initMock = vi.fn().mockResolvedValue({ success: true })
    const onClose = vi.fn()
    ;(window as any).electronAPI = {
      engineBridge: { start: startMock },
      aiService: {
        initialize: initMock,
        getStatus: vi.fn().mockResolvedValue(AIServiceStatus.ERROR),
        getCurrentPhase: vi.fn().mockResolvedValue('runtime'),
        getCapabilities: vi.fn().mockResolvedValue(null)
      }
    }

    render(<AIServiceErrorDialog open={true} onClose={onClose} />)

    const retryBtn = screen.getByRole('button', { name: /重试启动/ })
    fireEvent.click(retryBtn)

    await vi.waitFor(() => {
      expect(startMock).toHaveBeenCalledTimes(1)
    })
    expect(initMock).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('已有其他操作按钮的可重试错误（如模型加载失败）仍提供「重试启动」按钮', () => {
    useAIServiceStore.setState({
      error: {
        code: 'MODEL_LOAD_FAILED',
        message: '模型加载失败',
        details: 'GGUF 文件损坏或显存不足',
        recoverable: true,
        timestamp: Date.now()
      } as any,
      status: AIServiceStatus.ERROR,
      isErrorDialogOpen: true
    })

    render(<AIServiceErrorDialog open={true} onClose={vi.fn()} onOpenSettings={vi.fn()} />)

    expect(screen.getByRole('button', { name: /重试启动/ })).toBeTruthy()
  })
})
