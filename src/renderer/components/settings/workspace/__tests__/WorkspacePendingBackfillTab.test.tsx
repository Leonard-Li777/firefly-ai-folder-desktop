import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { UserTier } from '@firefly/types'
import { WorkspacePendingBackfillTab } from '../WorkspacePendingBackfillTab'
import { useTierStore } from '../../../../stores/tier-store'

const mockFetchVideos = vi.fn()
const mockFetchRecovery = vi.fn()
const mockSubmitMutation = vi.fn()
const mockOpenAndLocateQueue = vi.fn()
const mockCloseWorkspaceSettings = vi.fn().mockResolvedValue(undefined)
const mockOpenOverlay = vi.fn()
const mockLoadModules = vi.fn()
const mockOpenUpgradeDialog = vi.fn()
const mockGetResolvedConfig = vi.fn()
const mockListPendingVideos = vi.fn()
const mockGetActiveProgress = vi.fn()
const mockClearDegradation = vi.fn().mockResolvedValue({ ok: true })
const mockEngineShutdown = vi.fn().mockResolvedValue(undefined)
const mockEngineStart = vi.fn().mockResolvedValue(undefined)
const mockEngineGetStatus = vi.fn().mockResolvedValue(undefined)

let mockRuntimeContext: {
  snapshot: { isProTier: boolean } | null
} = {
  snapshot: { isProTier: true }
}

let mockPluginModules: any[] = []
let mockEngineSnapshot: any = { raw: {} }

vi.mock('@app/languages', () => {
  const translate = (str: string, params?: Record<string, any>) => {
    if (!params) return str
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
  }
  return {
    default: {},
    t: translate
  }
})

vi.mock('../../../../stores/workspace-runtime-context-store', () => ({
  useWorkspaceRuntimeContext: (selector: any) => selector(mockRuntimeContext)
}))

vi.mock('../../../../stores/tier-store', async () => {
  const { create } = await import('zustand')
  const useMockTierStore = create<{
    tier: string
    openUpgradeDialog: () => void
  }>(() => ({
    tier: 'pro',
    openUpgradeDialog: () => mockOpenUpgradeDialog()
  }))
  return {
    useTierStore: useMockTierStore
  }
})

vi.mock('../../../../stores/analysis-queue-store', () => {
  const state = {
    openAndLocateQueue: (...args: any[]) => mockOpenAndLocateQueue(...args)
  }
  const hook = Object.assign((selector: any) => selector(state), {
    getState: () => state
  })
  return { useAnalysisQueueStore: hook }
})

vi.mock('../../../../stores/settings-store', () => {
  const state = {
    closeWorkspaceSettings: (...args: any[]) => mockCloseWorkspaceSettings(...args)
  }
  const hook = Object.assign((selector: any) => selector(state), {
    getState: () => state
  })
  return { useSettingsStore: hook }
})

vi.mock('../../../../stores/plugin-center-store', () => {
  const getState = () => ({
    modules: mockPluginModules,
    loadModules: (...args: any[]) => mockLoadModules(...args),
    openOverlay: (...args: any[]) => mockOpenOverlay(...args)
  })
  const hook = Object.assign((selector: any) => selector(getState()), {
    getState
  })
  return { usePluginCenterStore: hook }
})

vi.mock('../../../../stores/engine-store', () => ({
  useEngineStore: (selector: any) => selector({ snapshot: mockEngineSnapshot })
}))

vi.mock('../../../../lib/workspace-policy/workspace-ai-client', () => ({
  fetchWorkspacePendingBackfillVideos: (...args: any[]) => mockFetchVideos(...args),
  fetchWorkspaceRecoveryQueue: (...args: any[]) => mockFetchRecovery(...args),
  submitWorkspacePolicyMutation: (...args: any[]) => mockSubmitMutation(...args)
}))

function createResolvedConfig(overrides: Record<string, any> = {}) {
  return {
    hardwareTier: 'FULL_AV',
    executionMode: 'wave_batched_swap',
    isUnifiedMemory: false,
    netVramMb: 9600,
    physicalVramMb: 12288,
    freeRamMb: 16384,
    pluginRequirements: {
      requiredModuleIds: ['wemm-stage2-omni-0.9b', 'wemm-stage3-video-2b'],
      canInstall: true,
      canStart: true,
      estimatedDownloadMb: 6500
    },
    ...overrides
  }
}

describe('WorkspacePendingBackfillTab (Ticket 04 三卡片纯粹化)', () => {
  const baseWorkspace = {
    id: 7,
    name: '影视素材库',
    path: 'D:\\media',
    workspace_config: JSON.stringify({ autoIdleBackfillEnabled: true })
  } as any

  beforeEach(() => {
    vi.clearAllMocks()
    ;(useTierStore as any).setState({ tier: UserTier.PRO })
    mockRuntimeContext = { snapshot: { isProTier: true } }
    mockEngineSnapshot = { raw: {} }
    mockPluginModules = [
      {
        id: 'wemm-stage2-omni-0.9b',
        install_state: 'active',
        total_bytes: 1_625_513_024
      },
      {
        id: 'wemm-stage3-video-2b',
        install_state: 'active',
        total_bytes: 5_322_645_088
      }
    ]

    mockFetchVideos.mockResolvedValue({
      success: true,
      items: [{ fileFingerprint: 'fp_1', name: 'vlog_30m.mp4' }]
    })
    mockFetchRecovery.mockResolvedValue({
      success: true,
      items: [
        { workspaceFileId: 101, name: 'doc1.pdf', isPendingVideo: false },
        { workspaceFileId: 102, name: 'doc2.pdf', isPendingVideo: false },
        { workspaceFileId: 103, name: 'vlog_30m.mp4', isPendingVideo: true }
      ]
    })
    mockSubmitMutation.mockResolvedValue({ success: true })
    mockGetResolvedConfig.mockResolvedValue({ ok: true, config: createResolvedConfig() })
    mockListPendingVideos.mockResolvedValue({
      ok: true,
      items: [
        { stage2Status: 'pending', stage3Status: 'pending' },
        { stage2Status: 'done', stage3Status: 'pending' },
        { stage2Status: 'done', stage3Status: 'done' }
      ]
    })
    mockGetActiveProgress.mockResolvedValue({
      ok: true,
      running: false,
      current: null
    })
    ;(window as any).electronAPI = {
      platform: 'win32',
      avEnhance: {
        getResolvedConfig: mockGetResolvedConfig,
        listPendingVideos: mockListPendingVideos,
        getActiveProgress: mockGetActiveProgress,
        clearDegradation: mockClearDegradation
      },
      engineBridge: {
        shutdown: mockEngineShutdown,
        start: mockEngineStart,
        getStatus: mockEngineGetStatus
      }
    }
  })

  it('渲染三张同级卡片并展示实时待补数量，点击磁贴关闭设置弹窗并直达统一队列对应页签', async () => {
    const onClose = vi.fn()
    render(
      <WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} onClose={onClose} />
    )

    await waitFor(() => {
      expect(screen.getByTestId('overview-tile-env').textContent).toContain('2')
      expect(screen.getByTestId('overview-tile-videos').textContent).toContain('1')
      expect(screen.getByTestId('overview-tile-av').textContent).toContain('2')
    })

    expect(screen.getByTestId('pending-settings-overview-card')).toBeTruthy()
    expect(screen.getByTestId('pending-settings-auto-idle-card')).toBeTruthy()
    expect(screen.getByTestId('pending-settings-av-card')).toBeTruthy()

    fireEvent.click(screen.getByTestId('overview-tile-env'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockCloseWorkspaceSettings).toHaveBeenCalledTimes(1)
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'env',
      workspaceId: 7,
      highlight: false
    })

    fireEvent.click(screen.getByTestId('overview-tile-videos'))
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'videos',
      workspaceId: 7,
      highlight: false
    })

    fireEvent.click(screen.getByTestId('overview-tile-av'))
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'av',
      workspaceId: 7,
      highlight: false
    })

    fireEvent.click(screen.getByTestId('open-analysis-queue-btn'))
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'main',
      workspaceId: 7,
      highlight: false
    })
  })

  it('空闲时自动补全开关正确读取默认值并持久化变更，失败时回滚', async () => {
    mockSubmitMutation.mockResolvedValueOnce({ success: true })
    render(<WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} />)

    const toggle = screen.getByTestId('auto-idle-backfill-switch')
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(mockSubmitMutation).toHaveBeenCalledWith(7, { autoIdleBackfillEnabled: false })
      expect(toggle.getAttribute('aria-checked')).toBe('false')
    })

    mockSubmitMutation.mockResolvedValueOnce({ success: false })
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(mockSubmitMutation).toHaveBeenCalledWith(7, { autoIdleBackfillEnabled: true })
      expect(toggle.getAttribute('aria-checked')).toBe('false')
    })
  })

  it('支持显式 workspace_config autoIdleBackfillEnabled=false 初始态', () => {
    const ws = {
      ...baseWorkspace,
      workspace_config: JSON.stringify({ autoIdleBackfillEnabled: false })
    }
    render(<WorkspacePendingBackfillTab workspace={ws} isActive={true} />)
    expect(screen.getByTestId('auto-idle-backfill-switch').getAttribute('aria-checked')).toBe(
      'false'
    )
  })

  it('硬件显存三级自动检测：FULL / PARTIAL / UNSUPPORTED', async () => {
    const { rerender } = render(
      <WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('av-hardware-tier-badge').textContent).toContain('完整支持双插件')
    })

    mockGetResolvedConfig.mockResolvedValue({
      ok: true,
      config: createResolvedConfig({
        hardwareTier: 'STAGE2_ONLY',
        executionMode: 'stage2_only_gpu',
        physicalVramMb: 6144,
        netVramMb: 4400
      })
    })
    rerender(
      <WorkspacePendingBackfillTab workspace={{ ...baseWorkspace, id: 8 }} isActive={true} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('av-hardware-tier-badge').textContent).toContain('部分支持')
      expect(screen.getByTestId('av-plugin-card-video').textContent).toContain('硬件不支持')
    })

    mockGetResolvedConfig.mockResolvedValue({
      ok: true,
      config: createResolvedConfig({
        hardwareTier: 'UNSUPPORTED',
        executionMode: 'unsupported',
        physicalVramMb: 2048,
        netVramMb: 1200,
        pluginRequirements: {
          requiredModuleIds: [],
          canInstall: false,
          canStart: false,
          estimatedDownloadMb: 0
        }
      })
    })
    rerender(
      <WorkspacePendingBackfillTab workspace={{ ...baseWorkspace, id: 9 }} isActive={true} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('av-hardware-tier-badge').textContent).toContain('当前设备暂不支持')
      expect(screen.getByTestId('av-plugin-card-embed').textContent).toContain('硬件不支持')
      expect(screen.getByTestId('av-plugin-card-video').textContent).toContain('硬件不支持')
    })
  })

  it('未安装与有更新均直跳插件中心 av_enhance 槽位并关闭设置弹窗', async () => {
    const onClose = vi.fn()
    mockPluginModules = [
      { id: 'wemm-stage2-omni-0.9b', install_state: 'not_installed' },
      {
        id: 'wemm-stage3-video-2b',
        install_state: 'active',
        auto_upgrade_state: 'update_available'
      }
    ]
    render(
      <WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} onClose={onClose} />
    )

    await waitFor(() => {
      expect(screen.getByTestId('av-update-banner')).toBeTruthy()
      expect(screen.getByTestId('av-plugin-card-embed').textContent).toContain('去插件中心安装')
    })

    fireEvent.click(screen.getByTestId('open-plugin-center-btn'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })

    fireEvent.click(screen.getByRole('button', { name: '前往插件中心更新' }))
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })

    fireEvent.click(screen.getByRole('button', { name: '去插件中心安装' }))
    expect(mockOpenOverlay).toHaveBeenCalledWith({ focusSlot: 'av_enhance' })
  })

  it('免费版与保护隔离告警条件横幅正常渲染与交互', async () => {
    ;(useTierStore as any).setState({ tier: UserTier.FREE })
    mockRuntimeContext = { snapshot: { isProTier: false } }
    mockEngineSnapshot = { raw: { arbiter: { phase: 'quarantined' } } }

    render(<WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} />)

    await waitFor(() => {
      expect(screen.getByTestId('av-free-tier-banner')).toBeTruthy()
      expect(screen.getByTestId('av-enhance-quarantined-alert')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '升级 Pro' }))
    expect(mockOpenUpgradeDialog).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '重启引擎恢复' }))
    await waitFor(() => {
      expect(mockEngineShutdown).toHaveBeenCalledTimes(1)
      expect(mockEngineStart).toHaveBeenCalledTimes(1)
      expect(mockClearDegradation).toHaveBeenCalledWith('7')
    })
  })

  it('反向断言：零文件列表、零内联下载进度条、零文件名开关、零批量治理、零手动重检显存、零黑话、零纯文本箭头', async () => {
    const { container } = render(
      <WorkspacePendingBackfillTab workspace={baseWorkspace} isActive={true} />
    )
    await waitFor(() => {
      expect(screen.getByTestId('av-hardware-tier-badge').textContent).toContain('完整支持双插件')
    })

    const text = container.textContent || ''
    // 零文件列表
    expect(text).not.toContain('vlog_30m.mp4')
    expect(text).not.toContain('doc1.pdf')
    // 零内联下载进度条 / 速度
    expect(text).not.toContain('MB/s')
    expect(text).not.toContain('KB/s')
    expect(text).not.toContain('下载进度')
    // 零文件名优先级开关
    expect(text).not.toContain('原文件名')
    expect(text).not.toContain('智能文件名')
    // 零低频批量治理按钮
    expect(text).not.toContain('清除待补列表')
    expect(text).not.toContain('不再补全')
    // 零手动重检显存按钮
    expect(text).not.toContain('重新检测显存')
    expect(text).not.toContain('重检显存')
    // 零工程黑话
    for (const jargon of [
      'WeMM',
      'ONNX',
      'CUDA',
      'DirectML',
      'GGUF',
      'Q6_K',
      'mmproj',
      'IPC',
      'Stage 2',
      'Stage 3'
    ]) {
      expect(text).not.toContain(jargon)
    }
    // 零纯文本箭头
    expect(text).not.toContain('→')
  })
})
