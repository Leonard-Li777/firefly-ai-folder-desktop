// @vitest-environment jsdom
/**
 * WorkspaceSettingsDialog 首次打开性能优化验收测试（AC-1 / AC-2 / AC-3 / HardwareCache）
 * 对应规格书：docs/specs/workspace-settings-dialog-first-open-performance-spec.md
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React, { StrictMode } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { WorkspaceDirectory } from '@firefly/types'

const maintenanceRenderSpy = vi.fn()
const configAuditRenderSpy = vi.fn()
const pluginsRenderSpy = vi.fn()
const basicAiRenderSpy = vi.fn()

vi.mock('@app/languages', () => ({
  t: (key: string) => key,
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('../../common/Toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  useToastStore: { getState: () => ({ addToast: vi.fn() }) }
}))

vi.mock('../workspace/WorkspaceMaintenanceTab', () => ({
  WorkspaceMaintenanceTab: (props: any) => {
    maintenanceRenderSpy(props.workspace?.id)
    return (
      <div data-testid="mock-maintenance-tab">
        <span>maintenance-{props.workspace?.id}</span>
        <button type="button" data-testid="mock-rerun-wizard-btn" onClick={props.onRerunWizard}>
          重新运行向导
        </button>
      </div>
    )
  }
}))

vi.mock('../workspace/WorkspaceSetupWizard', () => ({
  WorkspaceSetupWizard: (props: any) => (
    <div data-testid="mock-setup-wizard">
      <button type="button" data-testid="mock-skip-wizard-btn" onClick={props.onSkip}>
        跳过向导
      </button>
      <button
        type="button"
        data-testid="mock-complete-wizard-btn"
        onClick={() => props.onFinish?.('complete', { schemaVersion: 1, status: 'ready' })}
      >
        立即应用并进入工作目录
      </button>
    </div>
  )
}))

vi.mock('../workspace/WorkspaceConfigAuditTab', () => ({
  WorkspaceConfigAuditTab: (props: any) => {
    configAuditRenderSpy(props.workspace?.id)
    return <div data-testid="mock-config-audit-tab">audit-{props.workspace?.id}</div>
  }
}))

vi.mock('../workspace/WorkspacePluginsTab', () => ({
  WorkspacePluginsTab: (props: any) => {
    pluginsRenderSpy(props.workspaceId)
    return <div data-testid="mock-plugins-tab">plugins-{props.workspaceId}</div>
  }
}))

vi.mock('../workspace/BasicAIEngineTab', () => ({
  BasicAIEngineTab: (props: any) => {
    basicAiRenderSpy(props.workspace?.id)
    return <div data-testid="mock-basic-ai-tab">basic-{props.workspace?.id}</div>
  }
}))

import { WorkspaceSettingsDialog } from '../WorkspaceSettingsDialog'
import { useSettingsStore } from '../../../stores/settings-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { useWorkspaceRuntimeContext } from '../../../stores/workspace-runtime-context-store'
import {
  getCachedHardwareInfo,
  resetHardwareInfoCacheForTest
} from '../../../lib/hardware-info-cache'
import {
  loadWorkspaceSettingsDialog,
  prefetchWorkspaceSettingsDialog,
  resetWorkspaceSettingsPrefetchForTest
} from '../../../lib/workspace-settings-prefetch'
import { LazyMount as ProLazyMount } from '@pro/perf/lazy-mount'
import { LazyMount as StubLazyMount } from '../../../../shared/pro-stub/perf/lazy-mount'

const makeWorkspace = (id: number, name: string): WorkspaceDirectory => ({
  id,
  workspace_id: id,
  path: `D:/mock/${name}`,
  name,
  type: 'SPEEDY',
  recursive: true,
  isActive: true,
  whitelist_patterns: [],
  workspace_config: JSON.stringify({ schemaVersion: 1, status: 'ready' })
})

const makeSnapshotEnvelope = (workspaceId: number, epoch = 1) => ({
  contextEpoch: epoch,
  workspaceId,
  snapshot: {
    isGenerativeAiEnabled: true,
    globalEmbeddingProfile: 'classic_light',
    globalPluginStates: {},
    libreOfficeInstalled: false,
    userTier: 'pro',
    tierReady: true,
    videoInferenceBackend: 'gpu',
    hardwareInfo: null
  }
})

describe('WorkspaceSettingsDialog 首次打开性能优化验收 (AC-1 ~ AC-3)', () => {
  const ws1 = makeWorkspace(1, 'ws1')
  const ws2 = makeWorkspace(2, 'ws2')
  let mockGetSnapshot: ReturnType<typeof vi.fn>
  let mockUnsubscribe: ReturnType<typeof vi.fn>
  let mockOnUpdated: ReturnType<typeof vi.fn>
  let mockGetHardwareInfo: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    useWorkspaceRuntimeContext.getState().reset()
    resetHardwareInfoCacheForTest()
    resetWorkspaceSettingsPrefetchForTest()

    mockUnsubscribe = vi.fn()
    mockOnUpdated = vi.fn(() => mockUnsubscribe)
    mockGetSnapshot = vi.fn(async (wsId?: number | null) => makeSnapshotEnvelope(wsId ?? 1, 5))
    mockGetHardwareInfo = vi.fn().mockResolvedValue({ gpuVendor: 'nvidia', vramGB: 8 })
    ;(window as any).electronAPI = {
      getWorkspaceRuntimeContextSnapshot: mockGetSnapshot,
      onWorkspaceRuntimeContextUpdated: mockOnUpdated,
      getHardwareInfo: mockGetHardwareInfo,
      getAllWorkspaceDirectories: vi.fn().mockResolvedValue([ws1, ws2])
    }

    useVirtualDirectoryStore.setState({
      workspaceDirectories: [ws1, ws2],
      currentWorkspaceDirectory: ws1
    })

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: false,
      targetWorkspaceId: null,
      targetWorkspaceTab: null
    })
  })

  it('AC-1A：Footer 已为工作区 1 建立有效快照后打开弹窗，新增 get-snapshot 调用 = 0、退订 = 0', async () => {
    await useWorkspaceRuntimeContext.getState().initialize(1)
    expect(mockGetSnapshot).toHaveBeenCalledTimes(1)
    mockGetSnapshot.mockClear()
    mockUnsubscribe.mockClear()

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: null,
      targetWorkspaceTab: null
    })

    render(<WorkspaceSettingsDialog />)
    await screen.findByTestId('mock-maintenance-tab')

    expect(mockGetSnapshot).toHaveBeenCalledTimes(0)
    expect(mockUnsubscribe).toHaveBeenCalledTimes(0)
    expect(useWorkspaceRuntimeContext.getState().subscriberRefCount).toBe(2)
  })

  it('AC-1B：Footer 首次拉取在途中时打开弹窗，合并在途请求不重发 IPC、不退订', async () => {
    let resolvePending!: (v: any) => void
    mockGetSnapshot.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePending = resolve
        })
    )

    const footerInitPromise = useWorkspaceRuntimeContext.getState().initialize(1)
    expect(mockGetSnapshot).toHaveBeenCalledTimes(1)

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: null
    })

    render(<WorkspaceSettingsDialog />)
    await screen.findByTestId('mock-maintenance-tab')

    expect(mockGetSnapshot).toHaveBeenCalledTimes(1)
    expect(mockUnsubscribe).toHaveBeenCalledTimes(0)

    await act(async () => {
      resolvePending(makeSnapshotEnvelope(1, 9))
      await footerInitPromise
    })
    expect(useWorkspaceRuntimeContext.getState().snapshot?.contextEpoch).toBe(9)
  })

  it('AC-1C：在工作区 1 打开并关闭后，切至工作区 2 重开弹窗，仅向工作区 2 握手不以旧工作区 1 拆建', async () => {
    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: null
    })
    const { rerender } = render(<WorkspaceSettingsDialog />)
    await screen.findByTestId('mock-maintenance-tab')

    // 关闭弹窗
    await act(async () => {
      useSettingsStore.setState({
        isWorkspaceSettingsOpen: false,
        targetWorkspaceId: null,
        targetWorkspaceTab: null
      })
      rerender(<WorkspaceSettingsDialog />)
    })

    // 模拟 Footer 已切至工作区 2
    useVirtualDirectoryStore.setState({ currentWorkspaceDirectory: ws2 })
    await useWorkspaceRuntimeContext.getState().initialize(2)
    mockGetSnapshot.mockClear()
    mockUnsubscribe.mockClear()

    // 在工作区 2 重开弹窗
    await act(async () => {
      useSettingsStore.setState({
        isWorkspaceSettingsOpen: true,
        targetWorkspaceId: null,
        targetWorkspaceTab: null
      })
      rerender(<WorkspaceSettingsDialog />)
    })
    await screen.findByText('maintenance-2')

    // 绝不以旧工作区 1 拆毁 Footer 的工作区 2 订阅
    expect(mockUnsubscribe).toHaveBeenCalledTimes(0)
    expect(mockGetSnapshot).toHaveBeenCalledTimes(0)
  })

  it('AC-2：定向 config_audit 打开时不挂载 WorkspaceMaintenanceTab；关闭重开后清空历史 visitedTabs', async () => {
    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: 'config_audit'
    })

    const { rerender } = render(<WorkspaceSettingsDialog />)
    await screen.findByTestId('mock-config-audit-tab')
    expect(maintenanceRenderSpy).not.toHaveBeenCalled()
    expect(configAuditRenderSpy).toHaveBeenCalled()

    // 关闭并改以 basic_ai_engine 重开
    configAuditRenderSpy.mockClear()
    await act(async () => {
      useSettingsStore.setState({
        isWorkspaceSettingsOpen: false,
        targetWorkspaceId: null,
        targetWorkspaceTab: null
      })
      rerender(<WorkspaceSettingsDialog />)
    })

    await act(async () => {
      useSettingsStore.setState({
        isWorkspaceSettingsOpen: true,
        targetWorkspaceId: 1,
        targetWorkspaceTab: 'basic_ai_engine'
      })
      rerender(<WorkspaceSettingsDialog />)
    })
    await screen.findByTestId('mock-basic-ai-tab')
    expect(basicAiRenderSpy).toHaveBeenCalled()
    expect(configAuditRenderSpy).not.toHaveBeenCalled()
    expect(maintenanceRenderSpy).not.toHaveBeenCalled()
  })

  it('AC-3：Pro LazyMount 同帧触发 load 且 StrictMode 无告警、关闭粘性保活；开源存根 open=false 不显示 fallback', async () => {
    const loadSpy = vi.fn().mockResolvedValue({
      default: () => <div data-testid="lazy-body">loaded</div>
    })
    let openFlag = false
    const useOpen = () => openFlag

    const { rerender } = render(
      <StrictMode>
        <ProLazyMount
          useOpen={useOpen}
          load={loadSpy}
          fallback={<div data-testid="pro-fallback">loading</div>}
        />
      </StrictMode>
    )
    expect(loadSpy).not.toHaveBeenCalled()

    openFlag = true
    rerender(
      <StrictMode>
        <ProLazyMount
          useOpen={useOpen}
          load={loadSpy}
          fallback={<div data-testid="pro-fallback">loading</div>}
        />
      </StrictMode>
    )
    expect(loadSpy).toHaveBeenCalledTimes(1)
    await screen.findByTestId('lazy-body')

    // 关闭后粘性保活（EQ-4）
    openFlag = false
    rerender(
      <StrictMode>
        <ProLazyMount
          useOpen={useOpen}
          load={loadSpy}
          fallback={<div data-testid="pro-fallback">loading</div>}
        />
      </StrictMode>
    )
    expect(screen.getByTestId('lazy-body')).toBeInTheDocument()

    // 开源存根 open=false 且加载挂起时绝不渲染 fallback 遮罩
    const neverResolvingLoad = vi.fn(() => new Promise<any>(() => {}))
    render(
      <StubLazyMount
        useOpen={() => false}
        load={neverResolvingLoad}
        fallback={<div data-testid="stub-fallback">should-not-show</div>}
      />
    )
    expect(screen.queryByTestId('stub-fallback')).toBeNull()
  })

  it('HardwareInfoCache：成功结果单例复用，失败不缓存且允许重试', async () => {
    mockGetHardwareInfo.mockRejectedValueOnce(new Error('probe busy'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const first = await getCachedHardwareInfo()
    expect(first).toBeNull()
    expect(warnSpy).toHaveBeenCalled()

    const [second, third] = await Promise.all([getCachedHardwareInfo(), getCachedHardwareInfo()])
    expect(second).toEqual({ gpuVendor: 'nvidia', vramGB: 8 })
    expect(third).toEqual({ gpuVendor: 'nvidia', vramGB: 8 })
    // 1 次失败 + 1 次成功（并发去重）
    expect(mockGetHardwareInfo).toHaveBeenCalledTimes(2)

    const fourth = await getCachedHardwareInfo()
    expect(fourth).toEqual({ gpuVendor: 'nvidia', vramGB: 8 })
    expect(mockGetHardwareInfo).toHaveBeenCalledTimes(2)

    warnSpy.mockRestore()
  })

  it('回归锁定：跳过向导后在维护页点击「重新运行向导」能重新进入向导视图', async () => {
    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: 'wizard'
    })

    render(<WorkspaceSettingsDialog />)
    const skipBtn = await screen.findByTestId('mock-skip-wizard-btn')
    fireEvent.click(skipBtn)

    // 跳过向导后进入维护页，点击「重新运行向导」必须重置 isWizardDismissed 并重新展示向导
    const rerunBtn = await screen.findByTestId('mock-rerun-wizard-btn')
    fireEvent.click(rerunBtn)

    expect(await screen.findByTestId('mock-setup-wizard')).toBeInTheDocument()
  })

  it('回归锁定：从已分析页面打开工作流向导并应用完成后，关闭弹窗并跳转真实目录页', async () => {
    const LocationProbe = () => {
      const location = useLocation()
      return <div data-testid="current-route">{location.pathname}</div>
    }

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: 'wizard'
    })

    render(
      <MemoryRouter initialEntries={['/analyzed-directory']}>
        <LocationProbe />
        <WorkspaceSettingsDialog />
      </MemoryRouter>
    )

    expect(screen.getByTestId('current-route').textContent).toBe('/analyzed-directory')

    const completeBtn = await screen.findByTestId('mock-complete-wizard-btn')
    fireEvent.click(completeBtn)

    await waitFor(() => {
      expect(useSettingsStore.getState().isWorkspaceSettingsOpen).toBe(false)
      expect(screen.getByTestId('current-route').textContent).toBe('/real-directory')
    })
  })

  it('WorkspaceSettingsPrefetch：并发调用复用同一 Promise，重置后可重新触发预取', async () => {
    resetWorkspaceSettingsPrefetchForTest()
    const p1 = loadWorkspaceSettingsDialog()
    const p2 = loadWorkspaceSettingsDialog()
    expect(p1).toBe(p2)

    const mod = await p1
    expect(mod.default).toBe(WorkspaceSettingsDialog)

    // 幂等预取不会抛错且命中缓存
    prefetchWorkspaceSettingsDialog()
    expect(loadWorkspaceSettingsDialog()).toBe(p1)

    // 重置后返回新 Promise
    resetWorkspaceSettingsPrefetchForTest()
    const p3 = loadWorkspaceSettingsDialog()
    expect(p3).not.toBe(p1)
    expect((await p3).default).toBe(WorkspaceSettingsDialog)
  })
})
