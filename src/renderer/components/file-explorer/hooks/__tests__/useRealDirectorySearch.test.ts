// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useRealDirectorySearch } from '../useRealDirectorySearch'
import { useSearchStore } from '../../../../stores/search-store'

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

describe('useRealDirectorySearch (AC-8: 150ms 防抖、全路径冻结与快速切词)', () => {
  let progressCallback: ((payload: any) => void) | null = null
  let invokeResolver: ((val: any) => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    progressCallback = null
    invokeResolver = null
    useSearchStore.setState({ searchTokens: [] })
    ;(window as any).electronAPI = {
      searchWorkspaceFiles: vi.fn(
        () =>
          new Promise(resolve => {
            invokeResolver = resolve
          })
      ),
      onSearchProgress: vi.fn((cb: any) => {
        progressCallback = cb
        return () => {
          progressCallback = null
        }
      })
    }
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('150ms 防抖触发，Phase 1 上屏后用户交互冻结同时拦截 phase2、phase3 与 invoke 返回', async () => {
    const { result, unmount } = renderHook(
      ({ keyword, isSearchOverlayOpen }) =>
        useRealDirectorySearch({
          keyword,
          workspacePath: 'C:\\Work',
          isSearchOverlayOpen
        }),
      {
        initialProps: { keyword: '合同', isSearchOverlayOpen: false }
      }
    )

    // 149ms 尚未触发，150ms 准时触发
    await act(async () => {
      vi.advanceTimersByTime(149)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledTimes(1)
    const seq = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls[0][2].seq

    const phase1Items = [{ id: '1', path: 'C:\\Work\\contract-a.pdf', name: 'contract-a.pdf' }]
    act(() => {
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase1',
        seq,
        items: phase1Items,
        tokens: ['合同']
      })
    })
    expect(result.current.workspaceSearchResults).toEqual(phase1Items)
    const frozenSnapshotRef = result.current.workspaceSearchResults

    // 模拟点击 [data-path] 卡片触发冻结
    const fakeEl = document.createElement('div')
    fakeEl.setAttribute('data-path', 'C:\\Work\\contract-a.pdf')
    act(() => {
      result.current.onResultPointerDownCapture({ target: fakeEl } as any)
    })
    expect(result.current.frozenSeqRef.current).toBe(seq)
    expect(result.current.effectiveIsSearchingAllDirs).toBe(false)

    // 随后推送 phase2、phase3 与 invoke resolve —— 三路径全部被拦截，列表引用保持不变
    act(() => {
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase2',
        seq,
        items: [{ id: '2', path: 'C:\\Work\\other.pdf', name: 'other.pdf' }]
      })
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase3',
        seq,
        items: [{ id: '3', path: 'C:\\Work\\clip.jpg', name: 'clip.jpg' }]
      })
    })
    await act(async () => {
      invokeResolver?.([{ id: '4', path: 'C:\\Work\\invoke.pdf', name: 'invoke.pdf' }])
      await Promise.resolve()
    })

    expect(result.current.workspaceSearchResults).toBe(frozenSnapshotRef)
    expect(result.current.workspaceSearchResults).toEqual(phase1Items)
    unmount()
  })

  it('Phase 1 -> Phase 2 间快速切词：旧 seq 推流与 invoke 均不污染新词，且 isSearchOverlayOpen 时隔离不发搜索', async () => {
    const resolvers: Array<(val: any) => void> = []
    ;(window as any).electronAPI.searchWorkspaceFiles = vi.fn(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve)
        })
    )

    const { result, rerender } = renderHook(
      ({ keyword, isSearchOverlayOpen }) =>
        useRealDirectorySearch({
          keyword,
          workspacePath: 'C:\\Work',
          isSearchOverlayOpen
        }),
      {
        initialProps: { keyword: '旧词', isSearchOverlayOpen: false }
      }
    )

    await act(async () => {
      vi.advanceTimersByTime(150)
    })
    const seq1 = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls[0][2].seq

    act(() => {
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase1',
        seq: seq1,
        items: [{ id: 'old-1', path: 'C:\\Work\\old.txt', name: 'old.txt' }]
      })
    })

    // 快速切换关键词为“新词”
    rerender({ keyword: '新词', isSearchOverlayOpen: false })
    await act(async () => {
      vi.advanceTimersByTime(150)
    })
    const seq2 = (window.electronAPI!.searchWorkspaceFiles as any).mock.calls[1][2].seq
    expect(seq2).toBeGreaterThan(seq1)

    // 旧 seq 的 phase2 与 invoke 返回必须被丢弃
    act(() => {
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase2',
        seq: seq1,
        items: [{ id: 'stale', path: 'C:\\Work\\stale.txt', name: 'stale.txt' }]
      })
    })
    await act(async () => {
      resolvers[0]?.([
        { id: 'stale-invoke', path: 'C:\\Work\\stale-invoke.txt', name: 'stale-invoke.txt' }
      ])
      await Promise.resolve()
    })

    // 新词 phase1 上屏
    const newItems = [{ id: 'new-1', path: 'C:\\Work\\new.txt', name: 'new.txt' }]
    act(() => {
      progressCallback?.({
        channel: 'real-directory',
        phase: 'phase1',
        seq: seq2,
        items: newItems
      })
    })
    expect(result.current.workspaceSearchResults).toEqual(newItems)

    // 全域搜索浮层打开时，不得触发底层搜索且收敛 loading
    rerender({ keyword: '新词2', isSearchOverlayOpen: true })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    expect(window.electronAPI!.searchWorkspaceFiles).toHaveBeenCalledTimes(2)
    expect(result.current.effectiveIsSearchingAllDirs).toBe(false)
  })
})
