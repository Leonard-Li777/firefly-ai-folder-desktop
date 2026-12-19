// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import {
  useFileListSmartCluster,
  clearSmartClusterCacheForTest,
  SMART_CLUSTER_DEBOUNCE_MS
} from '../hooks/useFileListSmartCluster'
import type { FileType } from '../types'

function makeFiles(count: number, startId = 1): FileType[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: String(startId + idx),
    fileId: startId + idx,
    workspaceId: 1,
    name: `file-${startId + idx}.txt`,
    path: `F:\\Desktop\\file-${startId + idx}.txt`,
    type: 'file',
    size: 128
  })) as unknown as FileType[]
}

const baseHelpers = {
  workspaceDirectoryPath: 'F:\\Desktop',
  workspaceDirectories: [{ id: 1, path: 'F:\\Desktop', name: 'Desktop' }] as any[],
  currentWorkspaceDirectory: { id: 1, path: 'F:\\Desktop', name: 'Desktop' } as any,
  isPathEqual: (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase(),
  isSubPath: (parent: string, child: string) =>
    child.toLowerCase().startsWith(parent.toLowerCase() + '\\'),
  normalizeForCache: (p: string) => p.replace(/\\/g, '/').toLowerCase()
}

describe('useFileListSmartCluster 防抖与去重回归', () => {
  const mockSmartClusterHac = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    clearSmartClusterCacheForTest()
    mockSmartClusterHac.mockReset()
    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        smartClusterHac: mockSmartClusterHac
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (window as any).electronAPI
  })

  it('短时间内连续多次更新文件列表时应防抖合并为最后一次 IPC 调用', async () => {
    mockSmartClusterHac.mockResolvedValue({
      success: true,
      directories: [
        {
          name: '文档簇',
          files: [{ path: 'F:\\Desktop\\file-1.txt' }, { path: 'F:\\Desktop\\file-5.txt' }]
        }
      ]
    })

    const { result, rerender } = renderHook(
      ({ files }: { files: FileType[] }) =>
        useFileListSmartCluster({
          ...baseHelpers,
          activeGroupBy: 'smart-cluster',
          files
        }),
      { initialProps: { files: makeFiles(3) } }
    )

    expect(result.current.smartClusterLoading).toBe(true)
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(0)

    // 模拟启动阶段 0.5s 内多次 store 同步刷新
    for (const count of [4, 5, 6, 7]) {
      act(() => {
        vi.advanceTimersByTime(80)
      })
      rerender({ files: makeFiles(count) })
      expect(mockSmartClusterHac).toHaveBeenCalledTimes(0)
    }

    // 静默超过防抖窗口后仅触发 1 次 IPC，且携带最新 7 个文件
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })

    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)
    expect(mockSmartClusterHac.mock.calls[0][0].fileIds).toHaveLength(7)
    expect(result.current.smartClusterLoading).toBe(false)
    expect(result.current.smartClusterMap.get('f:/desktop/file-1.txt')).toBe('文档簇')
  })

  it('相同 requestKey 仅变更 files/workspaceDirectories 数组引用时不应重复触发 IPC', async () => {
    mockSmartClusterHac.mockResolvedValue({
      success: true,
      directories: [
        {
          name: '项目簇',
          files: [{ path: 'F:\\Desktop\\file-1.txt' }]
        }
      ]
    })

    const { rerender } = renderHook(
      ({ files, wsDirs }: { files: FileType[]; wsDirs: any[] }) =>
        useFileListSmartCluster({
          ...baseHelpers,
          workspaceDirectories: wsDirs,
          activeGroupBy: 'smart-cluster',
          files
        }),
      {
        initialProps: {
          files: makeFiles(5),
          wsDirs: [{ id: 1, path: 'F:\\Desktop', name: 'Desktop' }]
        }
      }
    )

    // 100ms 后以新引用重新渲染但 requestKey 不变，防抖计时器不应被重置且不会额外触发
    act(() => {
      vi.advanceTimersByTime(100)
    })
    rerender({
      files: makeFiles(5),
      wsDirs: [{ id: 1, path: 'F:\\Desktop', name: 'Desktop' }]
    })

    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS - 100)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)

    // 命中缓存后再换新引用重新渲染，不触发 IPC
    rerender({
      files: makeFiles(5),
      wsDirs: [{ id: 1, path: 'F:\\Desktop', name: 'Desktop' }]
    })
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)
  })

  it('相同 requestKey 的并发在途请求复用同一 Promise，不重复调用 IPC', async () => {
    let resolveIpc!: (v: any) => void
    mockSmartClusterHac.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveIpc = resolve
        })
    )

    const h1 = renderHook(() =>
      useFileListSmartCluster({
        ...baseHelpers,
        activeGroupBy: 'smart-cluster',
        files: makeFiles(4)
      })
    )
    const h2 = renderHook(() =>
      useFileListSmartCluster({
        ...baseHelpers,
        activeGroupBy: 'smart-cluster',
        files: makeFiles(4)
      })
    )

    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveIpc({
        success: true,
        directories: [{ name: '共享簇', files: [{ path: 'F:\\Desktop\\file-1.txt' }] }]
      })
      await Promise.resolve()
    })

    expect(h1.result.current.smartClusterMap.get('f:/desktop/file-1.txt')).toBe('共享簇')
    expect(h2.result.current.smartClusterMap.get('f:/desktop/file-1.txt')).toBe('共享簇')
  })

  it('IPC 失败或返回 success=false 时不写入 5 分钟缓存，后续重试可重新请求', async () => {
    mockSmartClusterHac
      .mockRejectedValueOnce(new Error('transient-ipc-error'))
      .mockResolvedValueOnce({
        success: true,
        directories: [{ name: '恢复簇', files: [{ path: 'F:\\Desktop\\file-1.txt' }] }]
      })

    const h1 = renderHook(() =>
      useFileListSmartCluster({
        ...baseHelpers,
        activeGroupBy: 'smart-cluster',
        files: makeFiles(3)
      })
    )
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)
    expect(h1.result.current.smartClusterMap.size).toBe(0)
    h1.unmount()

    // 再次挂载同批文件：因为失败未被缓存，应重新发起 IPC 并成功拿到结果
    const h2 = renderHook(() =>
      useFileListSmartCluster({
        ...baseHelpers,
        activeGroupBy: 'smart-cluster',
        files: makeFiles(3)
      })
    )
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(2)
    expect(h2.result.current.smartClusterMap.get('f:/desktop/file-1.txt')).toBe('恢复簇')
  })

  it('文件数量与首尾 ID 相同但中间 ID 变化时，requestKey 不碰撞并重新触发聚类', async () => {
    const makeByIds = (ids: number[]): FileType[] =>
      ids.map(id => ({
        id: String(id),
        fileId: id,
        workspaceId: 1,
        name: `file-${id}.txt`,
        path: `F:\\Desktop\\file-${id}.txt`,
        type: 'file',
        size: 128
      })) as unknown as FileType[]

    mockSmartClusterHac
      .mockResolvedValueOnce({
        success: true,
        directories: [{ name: '簇A', files: [{ path: 'F:\\Desktop\\file-3.txt' }] }]
      })
      .mockResolvedValueOnce({
        success: true,
        directories: [{ name: '簇B', files: [{ path: 'F:\\Desktop\\file-5.txt' }] }]
      })

    const { result, rerender } = renderHook(
      ({ files }: { files: FileType[] }) =>
        useFileListSmartCluster({
          ...baseHelpers,
          activeGroupBy: 'smart-cluster',
          files
        }),
      { initialProps: { files: makeByIds([1, 2, 3, 4, 10]) } }
    )

    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(1)
    expect(result.current.smartClusterMap.get('f:/desktop/file-3.txt')).toBe('簇A')

    rerender({ files: makeByIds([1, 2, 5, 6, 10]) })
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(2)
    expect(result.current.smartClusterMap.get('f:/desktop/file-5.txt')).toBe('簇B')
  })

  it('防抖窗口内组件卸载时应清理 timer 且不触发 IPC', async () => {
    const { unmount } = renderHook(() =>
      useFileListSmartCluster({
        ...baseHelpers,
        activeGroupBy: 'smart-cluster',
        files: makeFiles(4)
      })
    )
    act(() => {
      vi.advanceTimersByTime(100)
    })
    unmount()
    await act(async () => {
      vi.advanceTimersByTime(SMART_CLUSTER_DEBOUNCE_MS)
      await Promise.resolve()
    })
    expect(mockSmartClusterHac).toHaveBeenCalledTimes(0)
  })
})
