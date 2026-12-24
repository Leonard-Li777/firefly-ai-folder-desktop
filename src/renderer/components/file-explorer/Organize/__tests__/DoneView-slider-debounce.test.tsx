import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, fireEvent } from '@testing-library/react'
import { useOrganizeStore } from '@/renderer/stores/organize-store'
import { DoneView } from '../components/DoneView'

vi.mock('@app/languages', () => ({
  t: (key: string) => key,
  $t: (key: string) => key,
  i18nScope: { t: (key: string) => key, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (key: string) => key, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (key: string) => key, activeLanguage: 'zh-CN' })
}))

vi.mock('@/renderer/stores/settings-store', () => {
  const mockStore = () => ({ getConfigValue: () => 50 })
  mockStore.getState = () => ({ getConfigValue: () => 50 })
  return { useSettingsStore: mockStore }
})

vi.mock('@/renderer/components/common/SplitPane', () => ({
  SplitPane: ({ sections }: any) => (
    <div>
      {sections.map((s: any) => (
        <div key={s.id}>{s.content}</div>
      ))}
    </div>
  )
}))

vi.mock('@/renderer/components/file-explorer/Organize/components/PlanSidebar', () => ({
  PlanSidebar: () => <div data-testid="plan-sidebar" />
}))

vi.mock('@/renderer/components/file-explorer/Organize/components/VDirTree', () => ({
  VDirTree: () => <div data-testid="vdir-tree" />
}))

describe('useOrganizeStore 滑块落盘防抖控制器 (AC-9)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useOrganizeStore.getState().resetOrganizeState()
  })

  afterEach(() => {
    useOrganizeStore.getState().cancelPendingReshapeSync()
    vi.useRealTimers()
  })

  it('100ms 内连续 5 次触发 scheduleReshapeSync 仅执行最后一次写库', () => {
    const syncSpy = vi.fn()
    for (let i = 1; i <= 5; i++) {
      const idx = i
      useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy(idx), 300)
      vi.advanceTimersByTime(20)
    }
    expect(syncSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledWith(5)
  })

  it('300ms 窗口内触发 cancelPendingReshapeSync（模拟 handleSave/skipEmptyDirs 切换）彻底取消旧写盘', () => {
    const syncSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy('stale'), 300)
    vi.advanceTimersByTime(100)
    useOrganizeStore.getState().cancelPendingReshapeSync()
    vi.advanceTimersByTime(500)
    expect(syncSpy).not.toHaveBeenCalled()
    // 卸载时 flush 也是 no-op
    useOrganizeStore.getState().flushPendingReshapeSync()
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('未保存直接卸载调用 flushPendingReshapeSync 立即无损落盘且仅执行一次', () => {
    const syncSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(() => syncSpy('latest'), 300)
    vi.advanceTimersByTime(50)
    useOrganizeStore.getState().flushPendingReshapeSync()
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).toHaveBeenCalledWith('latest')
    vi.advanceTimersByTime(500)
    expect(syncSpy).toHaveBeenCalledTimes(1)
  })

  it('AC-9 组件接线: DoneView 卸载时自动 flush 挂起的滑块写盘，切换 skipEmptyDirs 时先 cancel 旧防抖任务', () => {
    const syncIncrementalDirectoryTree = vi.fn().mockResolvedValue(undefined)
    ;(window as any).electronAPI = {
      virtualDirectory: { syncIncrementalDirectoryTree }
    }

    const baseProps: any = {
      draft: { name: '测试方案', strategy: '策略' },
      tree: [
        { name: '财务', parent: null, files: [], subdirectories: [], fileCount: 0, totalSize: 0 }
      ],
      allWorkspaceFiles: [],
      toOrganizeFiles: [],
      currentVDir: { id: 88, name: '测试方案' },
      unmatchedCount: 0,
      hasRescueFailed: false,
      isAutoRescuing: false,
      options: { flattenToRoot: false, skipEmptyDirs: false, allowCreateNew: false },
      setOptions: vi.fn(),
      onBack: vi.fn(),
      onSave: vi.fn(),
      onReset: vi.fn(),
      onRescueUnclassified: vi.fn(),
      onPauseAutoRescue: vi.fn()
    }

    // 1. 切换 skipEmptyDirs 取消挂起防抖
    const staleSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(staleSpy, 300)
    const { getByText, unmount } = render(<DoneView {...baseProps} />)
    const skipEmptyCheckbox = getByText('不生成空目录')
    fireEvent.click(skipEmptyCheckbox)
    vi.advanceTimersByTime(500)
    expect(staleSpy).not.toHaveBeenCalled()

    // 2. 挂起新滑块任务后卸载 DoneView 应立即 flush
    const flushSpy = vi.fn()
    useOrganizeStore.getState().scheduleReshapeSync(flushSpy, 300)
    unmount()
    expect(flushSpy).toHaveBeenCalledTimes(1)
  })

  it('Ticket 04: >3,000 文件拖动滑块仅运行轻量计数（零树拷贝、零 IPC），松手 onValueCommit 才全量重塑并调用 commitVirtualDirectoryDelta，卸载调用 flushVirtualDirectory', async () => {
    const { computeReshapeDirectoryCounts, reshapeDirectoryTree } =
      await import('../utils/reshape-directory-tree')

    const outline: any[] = [
      {
        name: '文档',
        parent: null,
        files: [],
        subdirectories: [
          {
            name: '合同',
            parent: '文档',
            files: [],
            subdirectories: [],
            fileCount: 0,
            totalSize: 0
          }
        ],
        fileCount: 0,
        totalSize: 0
      }
    ]

    const filesMap: Record<number, any> = {}
    const rawMatches: Record<number, any[]> = {}
    for (let i = 1; i <= 3005; i++) {
      filesMap[i] = { id: i, fileId: i, name: `f_${i}.pdf`, size: 10 }
      rawMatches[i] = [{ path: '文档/合同', score: i <= 1500 ? 0.85 : 0.25, isLeaf: true }]
    }

    // 1. 验证 computeReshapeDirectoryCounts 与 reshapeDirectoryTree 100% 同口径
    const counts = computeReshapeDirectoryCounts({
      baseTreeOutline: outline,
      rawMatches,
      filesMap,
      y: 0.5,
      n: 1
    })
    const full = reshapeDirectoryTree({
      baseTreeOutline: outline,
      rawMatches,
      filesMap,
      y: 0.5,
      n: 1
    })
    expect(counts.unclassifiedCount).toBe(full.unclassifiedCount)
    expect(counts.dirCounts['文档/合同']).toBe(full.tree[0].subdirectories[0].fileCount)
    expect(counts.dirCounts['文档']).toBe(full.tree[0].fileCount)

    // 2. DoneView >3,000 文件滑块拖动不触发 commitVirtualDirectoryDelta，松手（pointerUp）触发
    const commitVirtualDirectoryDelta = vi.fn().mockResolvedValue({ success: true })
    const flushVirtualDirectory = vi.fn().mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      virtualDirectory: {
        syncIncrementalDirectoryTree: vi.fn().mockResolvedValue(undefined),
        commitVirtualDirectoryDelta,
        flushVirtualDirectory
      }
    }

    useOrganizeStore.setState({
      draftTree: outline,
      finalTree: full.tree,
      filesMap,
      rawMatches,
      thresholdScore: 0.4,
      maxCandidatesPerFile: 1,
      unmatchedCount: full.unclassifiedCount
    })

    const baseProps: any = {
      draft: { name: '万级测试', strategy: '策略' },
      tree: full.tree,
      allWorkspaceFiles: [],
      toOrganizeFiles: [],
      currentVDir: { id: 99, name: '万级测试' },
      unmatchedCount: full.unclassifiedCount,
      hasRescueFailed: false,
      isAutoRescuing: false,
      options: { flattenToRoot: false, skipEmptyDirs: false, allowCreateNew: false },
      setOptions: vi.fn(),
      onBack: vi.fn(),
      onSave: vi.fn(),
      onReset: vi.fn(),
      onRescueUnclassified: vi.fn(),
      onPauseAutoRescue: vi.fn()
    }

    const { container, unmount } = render(<DoneView {...baseProps} />)
    const sliders = container.querySelectorAll('input[type="range"]')
    expect(sliders.length).toBeGreaterThanOrEqual(1)

    // 拖动期（仅 change）：零 IPC 提交
    fireEvent.change(sliders[0], { target: { value: '0.6' } })
    expect(commitVirtualDirectoryDelta).not.toHaveBeenCalled()

    // 松手提交（pointerUp）：触发全量重塑与 commitVirtualDirectoryDelta
    fireEvent.pointerUp(sliders[0])
    expect(commitVirtualDirectoryDelta).toHaveBeenCalledTimes(1)
    expect(commitVirtualDirectoryDelta).toHaveBeenCalledWith(
      expect.objectContaining({
        virtualDirectoryId: 99,
        files: expect.any(Array),
        replaceFileIds: expect.any(Array)
      })
    )

    // 卸载触发主进程 flushVirtualDirectory
    unmount()
    expect(flushVirtualDirectory).toHaveBeenCalledWith(99)
  })
})
