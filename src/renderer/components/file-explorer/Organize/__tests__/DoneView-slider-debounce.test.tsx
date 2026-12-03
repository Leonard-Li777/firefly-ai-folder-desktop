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
})
