// @vitest-environment jsdom
// @oss-thin-shell: OSS 公开 UI 交互测试，验证免费会员打开设置自动滚动并高亮聚焦删除工作目录区块的渲染契约
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { SettingsCategory, WorkspaceDirectory } from '@firefly/types'

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string) => key,
    activeLanguage: 'zh-CN',
    changeLanguage: vi.fn()
  })
}))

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

vi.mock('../../tier/PaymentFlowDialog', () => ({
  PaymentFlowDialog: () => null
}))

import { RestrictedFeatureOverlay } from '../../common/RestrictedFeatureOverlay'
import { WorkspaceMaintenanceTab } from '../workspace/WorkspaceMaintenanceTab'
import { WorkspaceSettingsDialog } from '../WorkspaceSettingsDialog'
import { useSettingsStore } from '../../../stores/settings-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { useWorkspaceRuntimeContext } from '../../../stores/workspace-runtime-context-store'

const mockWorkspace: WorkspaceDirectory = {
  id: 7,
  workspace_id: 7,
  path: 'D:\\mock\\work-folder',
  name: 'work-folder',
  type: 'SPEEDY',
  recursive: true,
  isActive: true,
  whitelist_patterns: [],
  workspace_config: JSON.stringify({
    schemaVersion: 1,
    status: 'ready',
    customExcludeRules: []
  })
}

describe('免费会员打开设置自动滚动并高亮聚焦删除工作目录区块', () => {
  const originalOpenSettings = useSettingsStore.getState().openSettings

  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({
      isOpen: false,
      isSystemSettingsOpen: false,
      isWorkspaceSettingsOpen: false,
      targetWorkspaceId: null,
      targetWorkspaceTab: null,
      openSettings: originalOpenSettings
    })
    useVirtualDirectoryStore.setState({
      workspaceDirectories: [mockWorkspace],
      currentWorkspaceDirectory: mockWorkspace
    })
    useWorkspaceRuntimeContext.setState({
      snapshot: null,
      initialize: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined)
    } as any)

    window.electronAPI = {
      getLocalWorkflows: vi.fn().mockResolvedValue([]),
      getAllWorkspaceDirectories: vi.fn().mockResolvedValue([mockWorkspace]),
      getHardwareInfo: vi.fn().mockResolvedValue(null),
      aiService: {
        setConfigReloadSuspended: vi.fn().mockResolvedValue(undefined)
      },
      workflow: {
        getAllWorkflows: vi.fn().mockResolvedValue([])
      }
    } as any
  })

  afterEach(() => {
    vi.useRealTimers()
    useSettingsStore.setState({ openSettings: originalOpenSettings })
  })

  it('RestrictedFeatureOverlay 点击「打开设置」时携带 maintenance:remove_workspace 子路由', () => {
    const openSettingsSpy = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ openSettings: openSettingsSpy })

    render(
      <RestrictedFeatureOverlay
        type="SPEEDY"
        targetName="work-folder"
        targetId={7}
        workspaceId={7}
        onSuccess={vi.fn()}
      />
    )

    fireEvent.click(screen.getByText('打开设置'))
    expect(openSettingsSpy).toHaveBeenCalledTimes(1)
    expect(openSettingsSpy).toHaveBeenCalledWith(SettingsCategory.WORKSPACE_CONFIG, {
      workspaceId: 7,
      targetTab: 'maintenance:remove_workspace'
    })
  })

  it('WorkspaceMaintenanceTab 命中 remove_workspace 时平滑滚动并高亮聚焦，1.8s 后淡去并在 500ms 后恢复原有过渡类与完成回调', () => {
    vi.useFakeTimers()
    const scrollIntoViewMock = vi.fn()
    const onHighlightComplete = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0)
      return 1
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      const { container } = render(
        <WorkspaceMaintenanceTab
          workspace={mockWorkspace}
          onRerunWizard={vi.fn()}
          highlightedFieldKey="remove_workspace"
          highlightSeq={1}
          isActive={true}
          onHighlightComplete={onHighlightComplete}
        />
      )

      const removeCard = container.querySelector(
        '[data-audit-field="remove_workspace"]'
      ) as HTMLElement
      expect(removeCard).toBeTruthy()
      expect(scrollIntoViewMock).toHaveBeenCalledWith({
        behavior: 'smooth',
        block: 'center'
      })
      // 聚焦态：挂载聚焦环与临时 500ms 全属性过渡，且不破坏危险卡片原有底色与圆角
      expect(removeCard.classList.contains('ring-2')).toBe(true)
      expect(removeCard.classList.contains('ring-primary/70')).toBe(true)
      expect(removeCard.classList.contains('bg-primary/5')).toBe(false)
      expect(removeCard.classList.contains('rounded-xl')).toBe(false)
      expect(removeCard.classList.contains('transition-all')).toBe(true)
      expect(removeCard.classList.contains('duration-500')).toBe(true)
      expect(removeCard.classList.contains('transition-colors')).toBe(false)

      // 1.8 秒后移除高亮视觉类开始淡去，过渡期间仍保留 transition-all duration-500
      act(() => {
        vi.advanceTimersByTime(1800)
      })
      expect(removeCard.classList.contains('ring-2')).toBe(false)
      expect(removeCard.classList.contains('ring-primary/70')).toBe(false)
      expect(removeCard.classList.contains('focus-highlight-flash-destructive')).toBe(false)
      expect(removeCard.classList.contains('transition-all')).toBe(true)
      expect(removeCard.classList.contains('duration-500')).toBe(true)
      expect(onHighlightComplete).not.toHaveBeenCalled()

      // 再过 500ms 过渡结束后，回收临时过渡类并恢复卡片原有 transition-colors，同时触发完成回调
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(removeCard.classList.contains('transition-all')).toBe(false)
      expect(removeCard.classList.contains('duration-500')).toBe(false)
      expect(removeCard.classList.contains('transition-colors')).toBe(true)
      expect(onHighlightComplete).toHaveBeenCalledTimes(1)
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('WorkspaceSettingsDialog 通过 maintenance:remove_workspace 打开时自动定位到移除目录卡片并触发滚动聚焦', async () => {
    const scrollIntoViewMock = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0)
      return 1
    })

    try {
      useSettingsStore.setState({
        isOpen: true,
        isWorkspaceSettingsOpen: true,
        targetWorkspaceId: 7,
        targetWorkspaceTab: 'maintenance:remove_workspace'
      })

      render(<WorkspaceSettingsDialog />)

      const removeCard = await waitFor(() => {
        const el = document.querySelector('[data-audit-field="remove_workspace"]') as HTMLElement
        expect(el).toBeTruthy()
        return el
      })

      await waitFor(() => {
        expect(scrollIntoViewMock).toHaveBeenCalledWith({
          behavior: 'smooth',
          block: 'center'
        })
        expect(removeCard.classList.contains('ring-2')).toBe(true)
        expect(removeCard.classList.contains('focus-highlight-flash-destructive')).toBe(true)
      })
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView
      rafSpy.mockRestore()
    }
  })
})
