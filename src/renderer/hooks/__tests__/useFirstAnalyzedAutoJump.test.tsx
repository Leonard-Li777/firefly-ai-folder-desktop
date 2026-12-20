import React from 'react'
import { render, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  useFirstAnalyzedAutoJump,
  FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY,
  ANALYZED_BADGE_TOOLTIP_DISMISSED_KEY,
  FIRST_ANALYZED_AUTO_JUMP_DELAY_MS,
  ANALYZED_STEP_HIGHLIGHT_DURATION_MS,
  canTriggerFirstAnalyzedAutoJump
} from '../useFirstAnalyzedAutoJump'
import { useAnalyzedDirectoryStore } from '../../stores/analyzed-directory-store'
import { useSettingsStore } from '../../stores/settings-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useSearchStore } from '../../stores/search-store'
import { useAnalysisQueueStore } from '../../stores/analysis-queue-store'
import { toast } from '../../components/common/Toast'

vi.mock('../../components/common/Toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

interface HarnessProps {
  currentPath?: string
  startupPhase?: string
  isBlockingGateActive?: boolean
  navigate: ReturnType<typeof vi.fn>
}

const TestHarness: React.FC<HarnessProps> = ({
  currentPath = '/real-directory',
  startupPhase = 'ready',
  isBlockingGateActive = false,
  navigate
}) => {
  useFirstAnalyzedAutoJump({
    currentPath,
    startupPhase,
    isBlockingGateActive,
    navigate: navigate as any
  })
  return null
}

describe('useFirstAnalyzedAutoJump', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    vi.clearAllMocks()

    useAnalyzedDirectoryStore.setState({
      hasNewFiles: false,
      newFilesCount: 0,
      newAnalyzedPaths: new Set<string>(),
      completedNotificationSeq: 0,
      highlightAnalyzedStep: false
    })
    useSettingsStore.setState({
      isSystemSettingsOpen: false,
      isWorkspaceSettingsOpen: false
    })
    usePluginCenterStore.setState({
      isOverlayOpen: false
    })
    useSearchStore.setState({
      isSearchOverlayOpen: false
    })
    useAnalysisQueueStore.setState({
      showConfirmModal: false,
      showReconciliationDialog: false
    })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      analyzedDirectory: {
        getAnalyzedFilesCount: vi.fn().mockResolvedValue(0)
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('首个文件分析完成后经短缓冲自动跳转到 /analyzed-directory，触发高亮与可返回 Toast，且仅执行一次', () => {
    const navigate = vi.fn()
    render(<TestHarness navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\a.pdf' } as any])
    })

    // 缓冲期内尚未跳转
    expect(navigate).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/analyzed-directory')
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')
    expect(localStorage.getItem(ANALYZED_BADGE_TOOLTIP_DISMISSED_KEY)).toBe('true')
    expect(useAnalyzedDirectoryStore.getState().hasNewFiles).toBe(false)
    expect(useAnalyzedDirectoryStore.getState().highlightAnalyzedStep).toBe(true)

    // Toast 含「返回真实目录」动作，点击可回退
    expect(toast.info).toHaveBeenCalledTimes(1)
    const toastCall = (toast.info as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(toastCall[0]).toBe('首个文件已分析完成，已为你切换到「已分析」查看结果')
    expect(toastCall[3]?.label).toBe('返回真实目录')
    act(() => {
      toastCall[3].onClick()
    })
    expect(navigate).toHaveBeenLastCalledWith('/real-directory')

    // 高亮 1.5s 后自动复位
    act(() => {
      vi.advanceTimersByTime(ANALYZED_STEP_HIGHLIGHT_DURATION_MS)
    })
    expect(useAnalyzedDirectoryStore.getState().highlightAnalyzedStep).toBe(false)

    // 后续再次有新文件分析完成，不再自动跳转
    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '2', path: 'D:\\b.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS * 2)
    })
    expect(navigate).toHaveBeenCalledTimes(2) // 仅首次自动跳 + 点击 Toast 返回
  })

  it('老用户已有 tooltip_dismissed_header_analyzed_badge_hint 或历史已分析文件时豁免自动跳转', async () => {
    localStorage.setItem(ANALYZED_BADGE_TOOLTIP_DISMISSED_KEY, 'true')
    const navigate = vi.fn()
    render(<TestHarness navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\old.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })
    expect(navigate).not.toHaveBeenCalled()

    // 场景 2：无 tooltip 标记但库内已有历史已分析文件
    localStorage.clear()
    ;(window as any).electronAPI.analyzedDirectory.getAnalyzedFilesCount = vi
      .fn()
      .mockResolvedValue(5)

    render(<TestHarness navigate={navigate} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '2', path: 'D:\\old2.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('用户手动进入过 /analyzed-directory 后不再触发自动跳转', () => {
    const navigate = vi.fn()
    const { rerender } = render(
      <TestHarness currentPath="/analyzed-directory" navigate={navigate} />
    )

    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')

    rerender(<TestHarness currentPath="/real-directory" navigate={navigate} />)
    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\c.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('存在弹窗/浮层遮挡或不在真实目录页时被安全门禁拦截，且不消耗一次性标记', () => {
    const navigate = vi.fn()
    useSettingsStore.setState({ isSystemSettingsOpen: true })
    render(<TestHarness currentPath="/real-directory" navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\d.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(navigate).not.toHaveBeenCalled()
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBeNull()
    expect(
      canTriggerFirstAnalyzedAutoJump({
        currentPath: '/organize',
        startupPhase: 'ready',
        isBlockingGateActive: false,
        isSystemSettingsOpen: false,
        isWorkspaceSettingsOpen: false,
        isPluginCenterOverlayOpen: false,
        isSearchOverlayOpen: false,
        showConfirmModal: false,
        showReconciliationDialog: false
      })
    ).toBe(false)
  })

  it('历史探针晚于首个完成事件返回且 count > sessionNewCount 时取消在途跳转并豁免老用户', async () => {
    let resolveCount!: (v: number) => void
    ;(window as any).electronAPI.analyzedDirectory.getAnalyzedFilesCount = vi.fn(
      () =>
        new Promise<number>(resolve => {
          resolveCount = resolve
        })
    )

    const navigate = vi.fn()
    render(<TestHarness navigate={navigate} />)

    // 在历史探针尚未返回前，先收到 1 个文件完成
    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\race.pdf' } as any])
    })

    // 300ms 后历史探针返回 10（> 本会话新增 1 个）→ 判定为老用户并取消 700ms 跳转
    act(() => {
      vi.advanceTimersByTime(300)
    })
    await act(async () => {
      resolveCount(10)
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('存在任意 aria-modal="true" 弹窗时安全门禁拦截自动跳转', () => {
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)

    try {
      const navigate = vi.fn()
      render(<TestHarness navigate={navigate} />)

      act(() => {
        useAnalyzedDirectoryStore
          .getState()
          .incrementNewFilesCount([{ id: '1', path: 'D:\\modal.pdf' } as any])
      })
      act(() => {
        vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
      })

      expect(navigate).not.toHaveBeenCalled()
    } finally {
      document.body.removeChild(modal)
    }
  })

  it('首个文件在工作目录设置向导打开期间完成时先挂起，向导关闭后自动续跳 /analyzed-directory', () => {
    const navigate = vi.fn()
    useSettingsStore.setState({ isWorkspaceSettingsOpen: true })
    render(<TestHarness currentPath="/real-directory" navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\wizard-first.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    // 弹窗打开期间绝不打断
    expect(navigate).not.toHaveBeenCalled()
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBeNull()

    // 向导弹窗关闭后，无需等待第二个文件完成即可自动续跳
    act(() => {
      useSettingsStore.setState({ isWorkspaceSettingsOpen: false })
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/analyzed-directory')
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')
  })

  it('首个文件在 aria-modal="true" 弹窗关闭动画期间完成，弹窗移除后自动续跳', async () => {
    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)

    const navigate = vi.fn()
    render(<TestHarness currentPath="/real-directory" navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\closing-modal.pdf' } as any])
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })
    expect(navigate).not.toHaveBeenCalled()

    // 模拟 Radix Dialog 关闭动画结束从 DOM 移除
    await act(async () => {
      document.body.removeChild(modal)
      await Promise.resolve()
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/analyzed-directory')
  })

  it('700ms 缓冲期内弹出遮挡浮层时不误跳，浮层关闭后自动续跳且仅执行一次', () => {
    const navigate = vi.fn()
    render(<TestHarness currentPath="/real-directory" navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\buffer-blocked.pdf' } as any])
    })

    // 缓冲期内打开全局搜索浮层
    act(() => {
      vi.advanceTimersByTime(300)
      useSearchStore.setState({ isSearchOverlayOpen: true })
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })
    expect(navigate).not.toHaveBeenCalled()
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBeNull()

    // 关闭搜索浮层后自动续跳
    act(() => {
      useSearchStore.setState({ isSearchOverlayOpen: false })
    })
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
    })

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/analyzed-directory')
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')
  })

  it('挂起等待门禁期间若用户主动访问 /analyzed-directory，取消挂起且返回真实目录后不再误跳', () => {
    const navigate = vi.fn()
    useSettingsStore.setState({ isWorkspaceSettingsOpen: true })
    const { rerender } = render(<TestHarness currentPath="/real-directory" navigate={navigate} />)

    act(() => {
      useAnalyzedDirectoryStore
        .getState()
        .incrementNewFilesCount([{ id: '1', path: 'D:\\manual-visit.pdf' } as any])
    })

    rerender(<TestHarness currentPath="/analyzed-directory" navigate={navigate} />)
    expect(localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY)).toBe('1')

    act(() => {
      useSettingsStore.setState({ isWorkspaceSettingsOpen: false })
    })
    rerender(<TestHarness currentPath="/real-directory" navigate={navigate} />)
    act(() => {
      vi.advanceTimersByTime(FIRST_ANALYZED_AUTO_JUMP_DELAY_MS * 2)
    })

    expect(navigate).not.toHaveBeenCalled()
  })
})
