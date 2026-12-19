// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { WorkspaceDirectory } from '@firefly/types'

const { mockFetchVideos, mockFetchRecovery, mockPrefetchSettings, mockOpenAndLocateQueue } =
  vi.hoisted(() => ({
    mockFetchVideos: vi.fn(),
    mockFetchRecovery: vi.fn(),
    mockPrefetchSettings: vi.fn(),
    mockOpenAndLocateQueue: vi.fn()
  }))

vi.mock('@app/languages', () => ({
  t: (text: string, vars?: Record<string, unknown>) => {
    if (!vars) return text
    return text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''))
  }
}))

vi.mock('../../../lib/workspace-policy/workspace-ai-client', () => ({
  fetchWorkspacePendingBackfillVideos: (...args: unknown[]) => mockFetchVideos(...args),
  fetchWorkspaceRecoveryQueue: (...args: unknown[]) => mockFetchRecovery(...args)
}))

vi.mock('../../../lib/workspace-settings-prefetch', () => ({
  prefetchWorkspaceSettingsDialog: () => mockPrefetchSettings()
}))

vi.mock('../../../stores/analysis-queue-store', () => {
  const hook: any = (selector: (s: any) => any) =>
    selector({
      snapshot: {
        videoBackfill: { running: false, pendingSliceCount: 0 }
      }
    })
  hook.getState = () => ({
    openAndLocateQueue: mockOpenAndLocateQueue
  })
  return {
    useAnalysisQueueStore: hook
  }
})

vi.mock('../../../stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      isWorkspaceSettingsOpen: false
    })
}))

import {
  FooterPendingBackfillTicker,
  type FooterPendingBackfillTargetTab
} from '../FooterPendingBackfillTicker'

function makeWorkspace(overrides: Partial<WorkspaceDirectory> = {}): WorkspaceDirectory {
  return {
    id: 7,
    name: '测试工作区',
    path: 'D:\\test-ws',
    ...overrides
  } as WorkspaceDirectory
}

describe('FooterPendingBackfillTicker', () => {
  const mockListPendingAvVideos = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()

    mockFetchVideos.mockResolvedValue({
      success: true,
      items: [{ fileFingerprint: 'v1' }, { fileFingerprint: 'v2' }]
    })
    mockFetchRecovery.mockResolvedValue({
      success: true,
      items: [
        { workspaceFileId: 1, isPendingVideo: false },
        { workspaceFileId: 2, isPendingVideo: false },
        { workspaceFileId: 3, isPendingVideo: false },
        // 待续跑长视频项应被过滤，避免与第 1 组重复计数
        { workspaceFileId: 4, isPendingVideo: true }
      ]
    })
    mockListPendingAvVideos.mockResolvedValue({
      ok: true,
      items: [
        // 同文件两段去重为 1 部待增强视频
        { fileFingerprint: 'av1', stage2Status: 'pending', stage3Status: 'pending' },
        { fileFingerprint: 'av1', stage2Status: 'processing', stage3Status: 'pending' },
        // stage2 已完成且 stage3 未失败，不计入待增强
        { fileFingerprint: 'av2', stage2Status: 'done', stage3Status: 'done' },
        // stage3 失败仍计入待增强
        { fileFingerprint: 'av3', stage2Status: 'done', stage3Status: 'failed' }
      ]
    })
    ;(window as any).electronAPI = {
      avEnhance: {
        listPendingVideos: mockListPendingAvVideos
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (window as any).electronAPI
  })

  it('无活动工作区时渲染静态「待补文件」入口，点击展开分析队列 videos 页签', () => {
    const onOpen = vi.fn()
    render(
      <FooterPendingBackfillTicker
        currentWorkspace={null}
        runtimeSnapshot={null}
        onOpenPendingBackfill={onOpen}
      />
    )

    const btn = screen.getByTestId('footer-pending-backfill-ticker')
    expect(btn.textContent).toContain('待补文件')

    fireEvent.click(btn)
    expect(mockOpenAndLocateQueue).toHaveBeenCalledWith({
      tab: 'videos',
      workspaceId: undefined,
      highlight: false
    })
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('拉取三组计数并按 4 秒节奏轮播，点击各分组展开分析队列对应 Tab 且不打开设置弹窗', async () => {
    const onOpen = vi.fn<(tab: FooterPendingBackfillTargetTab) => void>()
    render(
      <FooterPendingBackfillTicker
        currentWorkspace={makeWorkspace()}
        runtimeSnapshot={{ contextEpoch: 1 } as any}
        onOpenPendingBackfill={onOpen}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const btn = screen.getByTestId('footer-pending-backfill-ticker')
    // 第 1 组：长视频补全 · 2 部
    expect(btn.getAttribute('data-active-group')).toBe('videos')
    expect(btn.textContent).toContain('长视频补全')
    expect(btn.textContent).toContain('2 部')
    expect(btn.title).toContain('长视频分段补全：2 部')
    expect(btn.title).toContain('其它文件待补全：3 个')
    expect(btn.title).toContain('影音深度增强：2 部')

    fireEvent.click(btn)
    expect(mockOpenAndLocateQueue).toHaveBeenLastCalledWith({
      tab: 'videos',
      workspaceId: 7,
      highlight: false
    })
    expect(onOpen).not.toHaveBeenCalled()

    // 4 秒后切到第 2 组：其它待补 · 3 个
    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-group')).toBe('env')
    expect(btn.textContent).toContain('其它待补')
    expect(btn.textContent).toContain('3 个')

    fireEvent.click(btn)
    expect(mockOpenAndLocateQueue).toHaveBeenLastCalledWith({
      tab: 'env',
      workspaceId: 7,
      highlight: false
    })
    expect(onOpen).not.toHaveBeenCalled()

    // 再过 4 秒切到第 3 组：影音增强 · 2 部
    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-group')).toBe('av_enhance')
    expect(btn.textContent).toContain('影音增强')
    expect(btn.textContent).toContain('2 部')

    fireEvent.click(btn)
    expect(mockOpenAndLocateQueue).toHaveBeenLastCalledWith({
      tab: 'av',
      workspaceId: 7,
      highlight: false
    })
    expect(onOpen).not.toHaveBeenCalled()

    // 再过 4 秒循环回第 1 组
    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-group')).toBe('videos')
  })

  it('鼠标悬停时暂停轮播并预加载设置弹窗，移出后恢复轮播', async () => {
    render(
      <FooterPendingBackfillTicker
        currentWorkspace={makeWorkspace()}
        runtimeSnapshot={{ contextEpoch: 1 } as any}
        onOpenPendingBackfill={vi.fn()}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const btn = screen.getByTestId('footer-pending-backfill-ticker')
    expect(btn.getAttribute('data-active-group')).toBe('videos')

    fireEvent.mouseEnter(btn)
    expect(mockPrefetchSettings).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(8000)
    })
    expect(btn.getAttribute('data-active-group')).toBe('videos')

    fireEvent.mouseLeave(btn)
    await act(async () => {
      vi.advanceTimersByTime(4000)
    })
    expect(btn.getAttribute('data-active-group')).toBe('env')
  })

  it('明细通道失败时回退使用 runtimeSnapshot 计数，且主队列结束批次后自动刷新', async () => {
    mockFetchVideos.mockResolvedValueOnce({ success: false, items: [] })
    mockFetchRecovery.mockResolvedValueOnce({ success: false, items: [] })
    mockListPendingAvVideos.mockResolvedValueOnce({ ok: false })

    const { rerender } = render(
      <FooterPendingBackfillTicker
        currentWorkspace={makeWorkspace()}
        runtimeSnapshot={
          {
            contextEpoch: 1,
            recoverablePendingVideoCount: 5,
            recoverableNonVideoCount: 4
          } as any
        }
        isQueueRunning={true}
        onOpenPendingBackfill={vi.fn()}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const btn = screen.getByTestId('footer-pending-backfill-ticker')
    expect(btn.textContent).toContain('5 部')
    expect(btn.title).toContain('其它文件待补全：4 个')
    expect(btn.title).toContain('影音深度增强：0 部')

    // 主队列结束批次（true -> false）后重新拉取三组计数
    mockFetchVideos.mockResolvedValueOnce({ success: true, items: [{ fileFingerprint: 'v1' }] })
    mockFetchRecovery.mockResolvedValueOnce({ success: true, items: [] })
    mockListPendingAvVideos.mockResolvedValueOnce({ ok: true, items: [] })

    rerender(
      <FooterPendingBackfillTicker
        currentWorkspace={makeWorkspace()}
        runtimeSnapshot={
          {
            contextEpoch: 1,
            recoverablePendingVideoCount: 5,
            recoverableNonVideoCount: 4
          } as any
        }
        isQueueRunning={false}
        onOpenPendingBackfill={vi.fn()}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(btn.textContent).toContain('1 部')
    expect(btn.title).toContain('其它文件待补全：0 个')
  })
})
