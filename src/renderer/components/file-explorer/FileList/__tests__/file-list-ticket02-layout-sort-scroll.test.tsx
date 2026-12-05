import React from 'react'
import { render, renderHook, act, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { useFileListDerivedData } from '../hooks/useFileListDerivedData'
import { useScrollRestoration } from '../hooks/useScrollRestoration'
import { FileListListHeader } from '../components/FileListListHeader'
import { ColumnResizer } from '../components/ColumnResizer'
import {
  computeGridLayout as proComputeGridLayout,
  computeListRowHeight as proComputeListRowHeight,
  computeSearchListRowHeight as proComputeSearchListRowHeight
} from '@pro/perf/file-list-layout-math'
import {
  computeGridLayout as stubComputeGridLayout,
  computeListRowHeight as stubComputeListRowHeight,
  computeSearchListRowHeight as stubComputeSearchListRowHeight
} from '../../../../../shared/pro-stub/perf/file-list-layout-math'

describe('Ticket 02: FileListLayoutMath, ScrollRestoration, Sort & ColumnResizer', () => {
  const isPathEqual = (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase()
  const normalizeForCache = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')
  const stripTrailingSlash = (p: string) => p.replace(/[\\/]+$/, '')
  const isSubPath = (parent: string, child: string) => {
    const p = normalizeForCache(parent)
    const c = normalizeForCache(child)
    return c.startsWith(`${p}/`) || c.startsWith(`${p}\\`)
  }

  beforeEach(() => {
    localStorage.clear()
  })

  it('provides valid safe fallback contract in open-source stub FileListLayoutMath', () => {
    expect(proComputeListRowHeight(200)).toBeGreaterThan(0)
    expect(stubComputeListRowHeight(200)).toBeGreaterThan(0)
    expect(proComputeSearchListRowHeight(140)).toBeGreaterThan(0)
    expect(stubComputeSearchListRowHeight(140)).toBeGreaterThan(0)
    const proGrid = proComputeGridLayout(1200, 200, true)
    const stubGrid = stubComputeGridLayout(1200, 200, true)
    expect(proGrid.columnCount).toBeGreaterThanOrEqual(1)
    expect(stubGrid.columnCount).toBeGreaterThanOrEqual(1)
    expect(stubGrid.rowHeight).toBeGreaterThan(0)
  })

  it('sorts naturally (IMG_2 before IMG_10), supports analyzedAt, and builds pathToIndexMap', () => {
    const files: any[] = [
      { path: 'D:/a/IMG_10.jpg', name: 'IMG_10.jpg', analyzedAt: '2026-01-01T10:00:00Z' },
      { path: 'D:/a/IMG_2.jpg', name: 'IMG_2.jpg', analyzedAt: '2026-01-03T10:00:00Z' },
      { path: 'D:/a/IMG_1.jpg', name: 'IMG_1.jpg', analyzedAt: '2026-01-02T10:00:00Z' }
    ]

    const baseParams: any = {
      files,
      directories: [],
      currentPath: 'D:/a',
      disableClientSort: false,
      sortBy: 'name',
      sortOrder: 'asc',
      isRealDirectory: false,
      workspaceDirectories: [],
      currentWorkspaceDirectory: null,
      containerSize: { width: 1000, height: 600 },
      gridCardWidth: 200,
      viewMode: 'list',
      selectedFiles: [],
      selectionEnabled: true,
      shouldShowField: () => true,
      showAnalysisStatus: true,
      columnWidths: { name: 350 },
      isPathEqual,
      normalizeForCache,
      stripTrailingSlash,
      isSubPath
    }

    const { result, rerender } = renderHook(props => useFileListDerivedData(props), {
      initialProps: baseParams
    })

    expect(result.current.items.map(i => i.name)).toEqual(['IMG_1.jpg', 'IMG_2.jpg', 'IMG_10.jpg'])
    expect(result.current.pathToIndexMap.get('d:/a/img_2.jpg')).toBe(1)

    // 切换为 analyzedAt 降序
    rerender({ ...baseParams, sortBy: 'analyzedAt', sortOrder: 'desc' })
    expect(result.current.items.map(i => i.name)).toEqual(['IMG_2.jpg', 'IMG_1.jpg', 'IMG_10.jpg'])
  })

  it('highlights name column header when sortBy is smartName (non-swapped)', () => {
    const { container } = render(
      <FileListListHeader
        headerRef={{ current: null }}
        totalWidth={800}
        selectionEnabled={false}
        columnWidths={{ name: 350, modified: 180, type: 100, size: 100 }}
        isAllSelected={false}
        items={[]}
        selectedFiles={[]}
        normalizeForCache={normalizeForCache}
        onFileSelect={vi.fn()}
        onResize={vi.fn()}
        swapFileNameDisplay={false}
        showsmartName={true}
        shouldShowField={() => false}
        getFieldLabel={k => k}
        showAnalysisStatus={false}
        sortBy="smartName"
        sortOrder="asc"
        onHeaderClick={vi.fn()}
      />
    )
    const activeHeader = container.querySelector('.text-primary.font-bold')
    expect(activeHeader).not.toBeNull()
  })

  it('preserves scrollTop on incremental items append and restores scrollTop on pop navigation', () => {
    let currentOffset = 420
    const scrollTo = vi.fn((val: any) => {
      currentOffset = typeof val === 'number' ? val : (val?.scrollTop ?? 0)
    })
    const listRef = { current: { scrollTo, scrollToItem: vi.fn() } }
    const containerRef = { current: null }

    const { result, rerender } = renderHook(
      (props: { currentPath: string; navigationTrigger?: 'push' | 'pop'; itemCount: number }) =>
        useScrollRestoration({
          currentPath: props.currentPath,
          viewMode: 'list',
          sortBy: 'name',
          sortOrder: 'asc',
          navigationTrigger: props.navigationTrigger,
          activeItemPath: null,
          pathToIndexMap: new Map(),
          columnCount: 1,
          normalizeForCache,
          getScrollOffset: () => currentOffset,
          setScrollOffset: v => {
            currentOffset = v
          },
          listRef,
          containerRef
        }),
      {
        initialProps: {
          currentPath: 'D:/root',
          itemCount: 50
        } as { currentPath: string; itemCount: number; navigationTrigger?: 'push' | 'pop' }
      }
    )

    // 1. 同路径增量追加分页文件：scrollTop 不得被重置（漂移 === 0px）
    rerender({ currentPath: 'D:/root', itemCount: 100 })
    expect(scrollTo).not.toHaveBeenCalled()
    expect(currentOffset).toBe(420)

    // 2. Push 进入子目录：归零并保存 D:/root 的 420px
    rerender({ currentPath: 'D:/root/sub', navigationTrigger: 'push', itemCount: 20 })
    expect(scrollTo).toHaveBeenLastCalledWith(0)
    expect(currentOffset).toBe(0)

    // 3. Pop 返回上级目录：精准恢复 420px
    act(() => {
      result.current.markNextNavigationAsPop()
    })
    rerender({ currentPath: 'D:/root', itemCount: 100 })
    expect(scrollTo).toHaveBeenLastCalledWith(420)
    expect(currentOffset).toBe(420)
  })

  it('commits ColumnResizer width on mouseup and resets on doubleClick', () => {
    const onResize = vi.fn()
    const onResetWidth = vi.fn()
    const { container } = render(
      <ColumnResizer
        currentWidth={200}
        minWidth={50}
        onResize={onResize}
        onResetWidth={onResetWidth}
      />
    )
    const handle = container.querySelector('.cursor-col-resize')!
    fireEvent.mouseDown(handle, { clientX: 100 })
    fireEvent.mouseMove(document, { clientX: 160 })
    expect(onResize).not.toHaveBeenCalled() // 拖拽中仅更新参考线，不高频触发 onResize
    fireEvent.mouseUp(document, { clientX: 160 })
    expect(onResize).toHaveBeenCalledWith(260)

    fireEvent.doubleClick(handle)
    expect(onResetWidth).toHaveBeenCalledTimes(1)
  })
})
