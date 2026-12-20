import React from 'react'
import { render, renderHook, act, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildVirtualMasonryLayout as proBuildLayout,
  calibrateMasonryExactHeights as proCalibrateExact,
  calibrateMasonryItemHeight as proCalibrate,
  queryVisibleMasonryItems as proQueryVisible,
  queryMasonryItemsInRect as proQueryRect
} from '@pro/perf/virtual-masonry-engine'
import {
  buildVirtualMasonryLayout as stubBuildLayout,
  calibrateMasonryExactHeights as stubCalibrateExact,
  calibrateMasonryItemHeight as stubCalibrate,
  queryVisibleMasonryItems as stubQueryVisible,
  queryMasonryItemsInRect as stubQueryRect
} from '../../../../../shared/pro-stub/perf/virtual-masonry-engine'
import { VirtualMasonryView } from '../components/VirtualMasonryView'
import { useFileListSelection } from '../hooks/useFileListSelection'
import { useFileItemActions, resolveFileItemMeta } from '../hooks/useFileItemActions'
import { resolvePersistedViewMode } from '../../FileExplorerLayout'
import { useDragSelectStore } from '../../../../stores/drag-select-store'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { useLayoutSwitcherStore } from '../../../../stores/layout-switcher-store'
import { LAYOUT_KEYS, PANEL_IDS } from '../../layout-switcher/types'
import { PAGE_IDS } from '../../../../constants/page-ids'

describe('Ticket 05: Retire Table View, Virtual Masonry Engine & useFileItemActions', () => {
  const isPathEqual = (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase()
  const normalizeForCache = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')

  beforeEach(() => {
    localStorage.clear()
    if (!window.electronAPI) {
      ;(window as any).electronAPI = {}
    }
    window.electronAPI.utils = {
      isPathEqual,
      isSubPath: () => false,
      stripTrailingSlash: (p: string) => p,
      normalizeForCache,
      getPlatform: () => 'win32',
      openFileWithDefaultApp: vi.fn().mockResolvedValue(undefined)
    } as any
    useDragSelectStore.getState().endDrag()
  })

  it('provides valid safe fallback contract in open-source stub virtual-masonry-engine', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      path: `D:/photos/img_${i}.jpg`,
      name: `img_${i}.jpg`,
      width: 1000,
      height: i % 3 === 0 ? 1500 : i % 3 === 1 ? 600 : 1000
    }))

    const params = {
      items,
      containerWidth: 1000,
      columnCount: 4,
      columnWidth: 200,
      gap: 16,
      padding: 16,
      gridShowFullFileName: false
    }

    const proLayout = proBuildLayout(params)
    const stubLayout = stubBuildLayout(params)
    expect(proLayout.itemsByIndex.length).toBe(40)
    expect(stubLayout.itemsByIndex.length).toBe(40)
    expect(proQueryVisible(proLayout, 300, 600, 320).length).toBeGreaterThan(0)
    expect(stubQueryVisible(stubLayout, 300, 600, 320).length).toBeGreaterThan(0)
    expect(proQueryRect(proLayout, { x1: 50, y1: 100, x2: 500, y2: 600 }).length).toBeGreaterThan(0)
    expect(stubQueryRect(stubLayout, { x1: 50, y1: 100, x2: 500, y2: 600 })).toEqual([])
    expect(stubCalibrate(stubLayout, 0, 1000, 2000)).toBeNull()
    expect(stubCalibrateExact(stubLayout, [{ index: 0, height: 300 }], 1)).toBeNull()
  })

  it('eliminates card overlap and restores staggered masonry heights via calibrateMasonryExactHeights', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      path: `D:/p/card_${i}.jpg`,
      name: `card_${i}.jpg`
    }))
    const layout = proBuildLayout({
      items,
      containerWidth: 600,
      columnCount: 2,
      columnWidth: 200,
      gap: 16,
      padding: 16,
      gridShowFullFileName: false
    })

    // 即使高度差 < 15%（例如 240px -> 266px，仅多出 26px，会直接压住 16px 间距的下一张卡），
    // calibrateMasonryExactHeights 仍必须精确推移同列后续卡片，且不同列保持自然参差高度
    const res = proCalibrateExact(layout, [
      { index: 0, height: 266 },
      { index: 1, height: 180 }
    ])
    expect(res).not.toBeNull()
    const next = res!.layout
    expect(next.itemsByIndex[0].height).toBe(266)
    expect(next.itemsByIndex[0].bottom).toBe(266)
    // 同列下一张卡（index 2）top 必须紧接 266 + 16 = 282，绝不重叠
    expect(next.itemsByIndex[2].top).toBe(282)
    // 第 1 列卡（index 1）收缩为 180，其下方卡（index 3）top 为 180 + 16 = 196，形成真实参差瀑布流
    expect(next.itemsByIndex[1].height).toBe(180)
    expect(next.itemsByIndex[3].top).toBe(196)
    expect(next.itemsByIndex[2].top).not.toBe(next.itemsByIndex[3].top)

    // 超高长图（如 1200px，远超 2.85x 估算上限）必须保留完整实测高度，绝不被截断或被下方卡片覆盖
    const tallRes = proCalibrateExact(next, [{ index: 0, height: 1200 }])
    expect(tallRes).not.toBeNull()
    expect(tallRes!.layout.itemsByIndex[0].height).toBe(1200)
    expect(tallRes!.layout.itemsByIndex[0].bottom).toBe(1200)
    expect(tallRes!.layout.itemsByIndex[2].top).toBe(1216)

    // 同 index 连续多次测量按末值归并（回落至原高度返回 null，两次不同新值仅保留末值）
    expect(
      proCalibrateExact(tallRes!.layout, [
        { index: 0, height: 900 },
        { index: 0, height: 1200 }
      ])
    ).toBeNull()
    const dedupRes = proCalibrateExact(tallRes!.layout, [
      { index: 0, height: 900 },
      { index: 0, height: 1050 }
    ])
    expect(dedupRes).not.toBeNull()
    expect(dedupRes!.applied).toEqual([{ index: 0, height: 1050 }])
    expect(dedupRes!.layout.itemsByIndex[2].top).toBe(1066)
  })

  it('clamps scrollTop when switching to a smaller list and cancels stale ResizeObserver rAF on items change', () => {
    const bigItems = Array.from({ length: 200 }, (_, i) => ({
      id: `b-${i}`,
      path: `D:/big/img_${i}.jpg`,
      name: `img_${i}.jpg`,
      extension: 'jpg',
      size: 1024,
      isDirectory: false
    }))
    const smallItems = Array.from({ length: 3 }, (_, i) => ({
      id: `s-${i}`,
      path: `D:/small/doc_${i}.jpg`,
      name: `doc_${i}.jpg`,
      extension: 'jpg',
      size: 512,
      isDirectory: false
    }))

    let roCallback: ResizeObserverCallback | null = null
    const OrigRO = globalThis.ResizeObserver
    const OrigRAF = globalThis.requestAnimationFrame
    const OrigCancelRAF = globalThis.cancelAnimationFrame
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1

    globalThis.ResizeObserver = class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as any
    globalThis.requestAnimationFrame = vi.fn(cb => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    globalThis.cancelAnimationFrame = vi.fn(id => {
      rafQueue.delete(id)
    })

    try {
      const masonryLayoutRef = { current: null as any }
      const baseProps = {
        containerSize: { width: 800, height: 600 },
        gridCardWidth: 200,
        gridShowFullFileName: false,
        selectedPathsSet: new Set<string>(),
        activeItem: null,
        showsmartName: false,
        swapFileNameDisplay: false,
        refreshKey: 0,
        workspaceDirectoryPath: 'D:/big',
        isImageFile: () => false,
        getFileIcon: () => <span />,
        formatFileSize: () => '1 KB',
        normalizeForCache,
        isPathEqual,
        onItemClick: vi.fn(),
        onContextMenu: vi.fn(),
        onDirectoryChange: vi.fn(),
        onFileSelect: vi.fn(),
        getAllFilesInDirectory: () => [],
        selectedFiles: [],
        selectionEnabled: true,
        onScroll: vi.fn(),
        masonryLayoutRef,
        renderEmptyState: () => null
      }

      const { container, rerender } = render(
        <VirtualMasonryView {...baseProps} items={bigItems as any} />
      )

      // 滚动到大目录深处，同时触发一次旧目录的 ResizeObserver 测量（尚未 flush rAF）
      const scroller = container.querySelector('[data-scroll-container="virtual-masonry"]')!
      Object.defineProperty(scroller, 'scrollTop', { value: 12000, writable: true })
      fireEvent.scroll(scroller)

      const fakeCard = document.createElement('div')
      fakeCard.setAttribute('data-masonry-index', '0')
      act(() => {
        roCallback?.(
          [{ target: fakeCard, contentRect: { height: 999 } as DOMRectReadOnly } as any],
          {} as ResizeObserver
        )
      })
      expect(rafQueue.size).toBe(1)

      // 立即切换为仅 3 项的小目录：应取消旧 rAF（不污染新目录高度）且自动夹紧 scrollTop 不出现空白帧
      rerender(<VirtualMasonryView {...baseProps} items={smallItems as any} />)
      expect(rafQueue.size).toBe(0)
      expect(container.querySelectorAll('[data-masonry-index]').length).toBe(3)
      expect(masonryLayoutRef.current.itemsByIndex[0].height).not.toBe(999)
    } finally {
      globalThis.ResizeObserver = OrigRO
      globalThis.requestAnimationFrame = OrigRAF
      globalThis.cancelAnimationFrame = OrigCancelRAF
    }
  })

  it('re-observes mounted cards when baseLayout rebuilds before rAF flushes (e.g. grid->waterfall containerSize sync)', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i}`,
      path: `D:/masonry/photo_${i}.jpg`,
      name: `photo_${i}.jpg`,
      extension: 'jpg',
      size: 1024,
      isDirectory: false
    }))

    let roCallback: ResizeObserverCallback | null = null
    const observedCalls: Element[] = []
    const unobservedCalls: Element[] = []
    const OrigRO = globalThis.ResizeObserver
    const OrigRAF = globalThis.requestAnimationFrame
    const OrigCancelRAF = globalThis.cancelAnimationFrame
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1

    globalThis.ResizeObserver = class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb
      }
      observe(el: Element) {
        observedCalls.push(el)
      }
      unobserve(el: Element) {
        unobservedCalls.push(el)
      }
      disconnect() {}
    } as any
    globalThis.requestAnimationFrame = vi.fn(cb => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    globalThis.cancelAnimationFrame = vi.fn(id => {
      rafQueue.delete(id)
    })

    try {
      const masonryLayoutRef = { current: null as any }
      const baseProps = {
        items: items as any,
        containerSize: { width: 800, height: 600 },
        gridCardWidth: 200,
        gridShowFullFileName: false,
        selectedPathsSet: new Set<string>(),
        activeItem: null,
        showsmartName: false,
        swapFileNameDisplay: false,
        refreshKey: 0,
        workspaceDirectoryPath: 'D:/masonry',
        isImageFile: () => false,
        getFileIcon: () => <span />,
        formatFileSize: () => '1 KB',
        normalizeForCache,
        isPathEqual,
        onItemClick: vi.fn(),
        onContextMenu: vi.fn(),
        onDirectoryChange: vi.fn(),
        onFileSelect: vi.fn(),
        getAllFilesInDirectory: () => [],
        selectedFiles: [],
        selectionEnabled: true,
        onScroll: vi.fn(),
        masonryLayoutRef,
        renderEmptyState: () => null
      }

      const { container, rerender } = render(<VirtualMasonryView {...baseProps} />)
      const mountedCards = Array.from(container.querySelectorAll('[data-masonry-index]'))
      expect(mountedCards.length).toBe(6)

      // 模拟首帧 ResizeObserver 上报了竖图真实高度（420px），但尚未 flush rAF
      act(() => {
        roCallback?.(
          [{ target: mountedCards[0], contentRect: { height: 420 } as DOMRectReadOnly } as any],
          {} as ResizeObserver
        )
      })
      expect(rafQueue.size).toBe(1)

      observedCalls.length = 0
      unobservedCalls.length = 0

      // 模拟 grid 切回 waterfall 后容器宽度微调（例如滚动条出现导致 800 -> 792，列宽仍为 200 未变）
      // baseLayout 重建并取消旧 rAF，同时必须对所有已挂载卡片重新 unobserve -> observe
      rerender(<VirtualMasonryView {...baseProps} containerSize={{ width: 792, height: 600 }} />)
      expect(rafQueue.size).toBe(0)
      expect(unobservedCalls.length).toBe(6)
      expect(observedCalls.length).toBe(6)

      // 重新观测触发后，在下一帧 rAF 成功校准竖图高度，避免与同列下一张卡重叠
      act(() => {
        roCallback?.(
          [{ target: mountedCards[0], contentRect: { height: 420 } as DOMRectReadOnly } as any],
          {} as ResizeObserver
        )
      })
      expect(rafQueue.size).toBe(1)
      act(() => {
        const callbacks = Array.from(rafQueue.values())
        rafQueue.clear()
        callbacks.forEach(cb => cb(16))
      })
      expect(masonryLayoutRef.current.itemsByIndex[0].height).toBe(420)
      const col0 = masonryLayoutRef.current.columns[0]
      expect(col0[1].top).toBe(420 + masonryLayoutRef.current.gap)
    } finally {
      globalThis.ResizeObserver = OrigRO
      globalThis.requestAnimationFrame = OrigRAF
      globalThis.cancelAnimationFrame = OrigCancelRAF
    }
  })

  it('mounts < 80 card DOM nodes for 5,000 items in VirtualMasonryView and updates window on scroll', () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({
      id: `id-${i}`,
      path: `D:/gallery/photo_${i}.jpg`,
      name: `photo_${i}.jpg`,
      extension: 'jpg',
      size: 1024,
      isDirectory: false
    }))
    const masonryLayoutRef = { current: null as any }

    const { container } = render(
      <VirtualMasonryView
        items={items as any}
        containerSize={{ width: 1000, height: 600 }}
        gridCardWidth={200}
        gridShowFullFileName={false}
        selectedPathsSet={new Set()}
        activeItem={null}
        showsmartName={false}
        swapFileNameDisplay={false}
        refreshKey={0}
        workspaceDirectoryPath="D:/gallery"
        isImageFile={() => false}
        getFileIcon={() => <span />}
        formatFileSize={() => '1 KB'}
        normalizeForCache={normalizeForCache}
        isPathEqual={isPathEqual}
        onItemClick={vi.fn()}
        onContextMenu={vi.fn()}
        onDirectoryChange={vi.fn()}
        onFileSelect={vi.fn()}
        getAllFilesInDirectory={() => []}
        selectedFiles={[]}
        selectionEnabled={true}
        onScroll={vi.fn()}
        masonryLayoutRef={masonryLayoutRef}
        renderEmptyState={() => null}
      />
    )

    const initialCards = container.querySelectorAll('[data-masonry-index]')
    expect(initialCards.length).toBeGreaterThan(0)
    expect(initialCards.length).toBeLessThan(80)
    expect(masonryLayoutRef.current).not.toBeNull()
    expect(masonryLayoutRef.current.itemsByIndex.length).toBe(5000)

    // 滚动到中部后仅渲染新窗口卡片且仍远低于 80
    const scroller = container.querySelector('[data-scroll-container="virtual-masonry"]')!
    Object.defineProperty(scroller, 'scrollTop', { value: 25000, writable: true })
    fireEvent.scroll(scroller)

    const scrolledCards = container.querySelectorAll('[data-masonry-index]')
    expect(scrolledCards.length).toBeGreaterThan(0)
    expect(scrolledCards.length).toBeLessThan(80)
    const firstVisibleIndex = Number(scrolledCards[0].getAttribute('data-masonry-index'))
    expect(firstVisibleIndex).toBeGreaterThan(100)
  })

  it('calibrates same-column items only when image natural aspect error exceeds 15%', () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      path: `D:/p/f_${i}.jpg`,
      name: `f_${i}.jpg`
    }))
    const layout = proBuildLayout({
      items,
      containerWidth: 600,
      columnCount: 2,
      columnWidth: 200,
      gap: 16,
      padding: 16,
      gridShowFullFileName: false
    })

    // 1:1 接近估算（误差 <= 15%）应返回 null，不触发重排
    expect(proCalibrate(layout, 0, 1000, 1020)).toBeNull()

    // 竖图 1:2（误差 > 15%）应局部平移同列下方节点，其他列保持不变
    const col0Item0Before = layout.columns[0][0]
    const col0Item1Before = layout.columns[0][1]
    const col1Before = layout.columns[1]

    const calibrated = proCalibrate(layout, col0Item0Before.index, 500, 1000)
    expect(calibrated).not.toBeNull()
    const delta = calibrated!.calibratedHeight - col0Item0Before.height
    expect(delta).toBeGreaterThan(0)
    expect(calibrated!.layout.columns[0][1].top).toBe(col0Item1Before.top + delta)
    expect(calibrated!.layout.columns[1]).toBe(col1Before)
  })

  it('performs waterfall drag selection with zero getBoundingClientRect calls on cards or during scroll-sync', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `w-${i}`,
      path: `D:/wf/file_${i}.jpg`,
      name: `file_${i}.jpg`
    }))

    const layout = proBuildLayout({
      items,
      containerWidth: 1000,
      columnCount: 4,
      columnWidth: 200,
      gap: 16,
      padding: 16,
      gridShowFullFileName: false
    })
    const masonryLayoutRef = { current: layout }
    const mockContainer = document.createElement('div')
    const cardEl = document.createElement('div')
    cardEl.setAttribute('data-index', '0')
    const cardRectSpy = vi.spyOn(cardEl, 'getBoundingClientRect')
    mockContainer.appendChild(cardEl)

    const containerRectSpy = vi.spyOn(mockContainer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => {}
    } as DOMRect)

    const { result } = renderHook(() =>
      useFileListSelection({
        items: items as any,
        selectedFiles: [],
        activeItem: null,
        onFileSelect: vi.fn(),
        viewMode: 'waterfall',
        containerSize: { width: 1000, height: 600 },
        getScrollOffset: () => 0,
        containerRef: { current: mockContainer },
        gridCardWidth: 200,
        masonryLayoutRef
      })
    )

    let rAFCallback: FrameRequestCallback | null = null
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      rAFCallback = cb
      return 1
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rAFCallback = null
    })

    // 1. 触发真实 mousedown + mousemove，覆盖第 0 列与第 1 列首行卡片
    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: layout.offsetLeft + 10,
        clientY: 20,
        target: mockContainer,
        preventDefault: vi.fn()
      } as any)
      window.dispatchEvent(
        new MouseEvent('mousemove', {
          clientX: layout.offsetLeft + 420,
          clientY: 260
        })
      )
      if (rAFCallback) rAFCallback(performance.now())
    })

    // 卡片 DOM 节点全程 0 次 getBoundingClientRect
    expect(cardRectSpy).toHaveBeenCalledTimes(0)

    // 2. 拖拽进行中再次移动与滚动联动重算：容器与卡片均 0 次 getBoundingClientRect
    containerRectSpy.mockClear()
    cardRectSpy.mockClear()
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', {
          clientX: layout.offsetLeft + 425,
          clientY: 265
        })
      )
      if (rAFCallback) rAFCallback(performance.now())
      result.current.syncDragSelectionOnScroll(10)
    })

    expect(containerRectSpy).toHaveBeenCalledTimes(0)
    expect(cardRectSpy).toHaveBeenCalledTimes(0)

    // 应精准命中第 0 列与第 1 列首行卡片
    const selected = useDragSelectStore.getState().dragSelectionPaths
    expect(selected.has('D:/wf/file_0.jpg')).toBe(true)
    expect(selected.has('D:/wf/file_1.jpg')).toBe(true)
    expect(selected.has('D:/wf/file_3.jpg')).toBe(false)

    // 清理监听
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mouseup', {
          clientX: layout.offsetLeft + 425,
          clientY: 265
        })
      )
    })
    rafSpy.mockRestore()
    cancelRafSpy.mockRestore()
  })

  it('migrates persisted localStorage "table" viewMode silently to "list" and rewrites storage', () => {
    const key = 'page_view_mode_real-directory'
    localStorage.setItem(key, 'table')

    const resolved = resolvePersistedViewMode(key, 'grid')
    expect(resolved).toBe('list')
    expect(localStorage.getItem(key)).toBe('list')

    // 合法持久化值保持不变
    localStorage.setItem(key, 'waterfall')
    expect(resolvePersistedViewMode(key, 'grid')).toBe('waterfall')
  })

  it('converges checkbox toggle, unit meta, and external open in useFileItemActions', async () => {
    const onFileSelect = vi.fn()
    const fileItem: any = {
      path: 'D:/docs/archive.unknownext',
      name: 'archive.unknownext',
      extension: 'unknownext',
      status: 1,
      isUnit: true,
      unitType: 'design_project'
    }

    const meta = resolveFileItemMeta(fileItem, fileItem)
    expect(meta.isLost).toBe(false)
    expect(meta.isUnit).toBe(true)
    expect(meta.unitTheme).toBeDefined()

    const { result } = renderHook(() =>
      useFileItemActions({
        item: fileItem,
        fileItem,
        isDirectory: false,
        itemPath: fileItem.path,
        pageId: 'real-directory',
        onFileSelect,
        getLatestSelectedFiles: () => [],
        isPathEqual
      })
    )

    act(() => {
      result.current.handleToggleCheckbox(true)
    })
    expect(onFileSelect).toHaveBeenCalledWith([fileItem], true)

    await act(async () => {
      await result.current.handleDoubleClickItem()
    })
    expect(window.electronAPI!.utils.openFileWithDefaultApp).toHaveBeenCalledWith(fileItem.path)

    // 验证 handlePreviewSeek 能正确写入时间轴并触发 openPreview
    const openPreviewSpy = vi.spyOn(usePreviewOverlayStore.getState(), 'openPreview')
    act(() => {
      result.current.handlePreviewSeek(12.5, 10, 15)
    })
    expect(fileItem.currentTime).toBe(12.5)
    expect(fileItem.highlightRange).toEqual([10, 15])
    expect(openPreviewSpy).toHaveBeenCalled()
    openPreviewSpy.mockRestore()
  })

  it('双击支持预览的文件时，若预览面板处于关闭状态则自动打开预览面板，单击不强弹', async () => {
    const layoutStore = useLayoutSwitcherStore.getState()
    layoutStore.resetAll()
    layoutStore.setPageLayout(PAGE_IDS.REAL_DIRECTORY, LAYOUT_KEYS.LIST_ONLY)
    expect(
      useLayoutSwitcherStore
        .getState()
        .getVisiblePanels(PAGE_IDS.REAL_DIRECTORY)
        .includes(PANEL_IDS.PREVIEW)
    ).toBe(false)

    const previewableFile: any = {
      path: 'D:/docs/demo.png',
      name: 'demo.png',
      extension: 'png',
      status: 1
    }

    const { result } = renderHook(() =>
      useFileItemActions({
        item: previewableFile,
        fileItem: previewableFile,
        isDirectory: false,
        itemPath: previewableFile.path,
        pageId: PAGE_IDS.REAL_DIRECTORY,
        isPathEqual
      })
    )

    // 单击不应强弹已关闭的预览面板
    act(() => {
      result.current.handleSingleClickPreview()
    })
    expect(
      useLayoutSwitcherStore
        .getState()
        .getVisiblePanels(PAGE_IDS.REAL_DIRECTORY)
        .includes(PANEL_IDS.PREVIEW)
    ).toBe(false)

    // 双击支持预览的文件应自动展开预览面板并载入该文件
    await act(async () => {
      await result.current.handleDoubleClickItem()
    })
    expect(
      useLayoutSwitcherStore
        .getState()
        .getVisiblePanels(PAGE_IDS.REAL_DIRECTORY)
        .includes(PANEL_IDS.PREVIEW)
    ).toBe(true)
    expect(usePreviewOverlayStore.getState().filePath).toBe(previewableFile.path)
  })

  it('removes FileListTableView.tsx and RowRenderer.tsx and cleans residual table mode types', () => {
    expect(existsSync(resolve(__dirname, '../components/FileListTableView.tsx'))).toBe(false)
    expect(existsSync(resolve(__dirname, '../components/RowRenderer.tsx'))).toBe(false)
    expect(existsSync(resolve(__dirname, '../components/AnalysisStatusBadge.tsx'))).toBe(true)

    const typesSrc = readFileSync(resolve(__dirname, '../types.ts'), 'utf-8')
    expect(typesSrc).not.toContain("'table'")

    const selectionBoxSrc = readFileSync(
      resolve(__dirname, '../components/SelectionBox.tsx'),
      'utf-8'
    )
    expect(selectionBoxSrc).not.toContain("'table'")
  })
})
