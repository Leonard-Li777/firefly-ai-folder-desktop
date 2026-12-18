import React, { Profiler, useCallback, useMemo, useRef } from 'react'
import { render, renderHook, fireEvent, act } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { createUniformRowLayout } from '@pro/perf/file-list-layout-math'
import {
  extractBoundedVirtualRange,
  MAX_SAFE_VIRTUAL_ROWS
} from '../components/TanStackVirtualScrollShell'
import { TanStackVirtualList } from '../components/TanStackVirtualList'
import { TanStackVirtualGrid } from '../components/TanStackVirtualGrid'
import { useFileListScroll } from '../hooks/useFileListScroll'
import { useScrollRestoration } from '../hooks/useScrollRestoration'
import { useFileListSelection } from '../hooks/useFileListSelection'
import type { VirtualListHandle } from '../types'

function stubScrollerGeometry(
  el: HTMLElement,
  opts: { width: number; height: number; offsetWidth?: number; offsetHeight?: number }
) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: opts.width })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: opts.height })
  Object.defineProperty(el, 'offsetWidth', {
    configurable: true,
    value: opts.offsetWidth ?? opts.width
  })
  Object.defineProperty(el, 'offsetHeight', {
    configurable: true,
    value: opts.offsetHeight ?? opts.height
  })
  el.getBoundingClientRect = () =>
    ({
      width: opts.width,
      height: opts.height,
      top: 0,
      left: 0,
      right: opts.width,
      bottom: opts.height,
      x: 0,
      y: 0,
      toJSON: () => {}
    }) as DOMRect
}

describe('FileList TanStack Virtual Migration Acceptance Suite', () => {
  const isPathEqual = (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase()
  const normalizeForCache = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')

  beforeEach(() => {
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
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('guarantees 0 top-level parent re-renders, >=1 shell commits, real DOM row switch, and 0 React 19 flushSync warnings during scrolling', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const origGetRect = Element.prototype.getBoundingClientRect
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-virtual-scroller') === 'true' ? 400 : 0
      }
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 0
      }
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-virtual-scroller') === 'true' ? 400 : 0
      }
    })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 0
      }
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      if (this.getAttribute?.('data-virtual-scroller') === 'true') {
        return {
          width: 800,
          height: 400,
          top: 0,
          left: 0,
          right: 800,
          bottom: 400,
          x: 0,
          y: 0,
          toJSON: () => {}
        } as DOMRect
      }
      return origGetRect.call(this)
    })

    const restoreProto = () => {
      if (origOffsetHeight)
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
      if (origOffsetWidth)
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
      if (origClientHeight)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      if (origClientWidth)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
    }

    let parentRenderCount = 0
    let shellCommitCount = 0
    const rowCount = 1000
    const rowHeight = 40

    const TestRow = React.memo(
      ({ index, style }: { index: number; style: React.CSSProperties; data: any }) => (
        <div data-testid={`vrow-${index}`} data-row-index={index} style={style}>
          Row {index}
        </div>
      )
    )

    function Host() {
      parentRenderCount += 1
      const rowLayout = useMemo(
        () =>
          createUniformRowLayout({
            viewMode: 'list',
            itemCount: rowCount,
            containerWidth: 800,
            columnCount: 1,
            columnWidth: 1200,
            rowHeight,
            density: 200
          }),
        []
      )
      const getItemKey = useCallback((idx: number) => `f:/item-${idx}`, [])
      const rowData = useMemo(() => ({}), [])
      const handleScroll = useCallback(() => {
        // 严禁在滚动热路径写顶层 setState
      }, [])

      return (
        <div style={{ height: 400, width: 800 }}>
          <Profiler
            id="tanstack-shell"
            onRender={() => {
              shellCommitCount += 1
            }}
          >
            <TanStackVirtualList
              viewMode="list"
              rowLayout={rowLayout}
              rowCount={rowCount}
              measureKey={rowLayout.layoutVersion}
              rowData={rowData}
              rowComponent={TestRow}
              contentWidth={1200}
              containerWidth={800}
              getItemKey={getItemKey}
              initialRect={{ width: 800, height: 400 }}
              onScroll={handleScroll}
            />
          </Profiler>
        </div>
      )
    }

    const { container } = render(<Host />)
    const scroller = container.querySelector('[data-virtual-scroller="true"]') as HTMLElement
    expect(scroller).not.toBeNull()
    expect(scroller.style.overflowY).toBe('auto')
    expect(scroller.style.overflowAnchor).toBe('none')

    stubScrollerGeometry(scroller, { width: 800, height: 400 })

    const mountedBefore = Array.from(container.querySelectorAll('[data-row-index]')).map(el =>
      Number(el.getAttribute('data-row-index'))
    )
    expect(mountedBefore.length).toBeGreaterThan(0)
    expect(mountedBefore).toContain(0)

    const parentCountBeforeScroll = parentRenderCount
    const shellCommitBeforeScroll = shellCommitCount

    act(() => {
      scroller.scrollTop = 2000
      fireEvent.scroll(scroller)
    })

    const mountedAfter = Array.from(container.querySelectorAll('[data-row-index]')).map(el =>
      Number(el.getAttribute('data-row-index'))
    )

    // 三联断言：① 顶层渲染计数增量 === 0；② Shell Profiler Commit 增量 >= 1；③ DOM 挂载行索引真实切换
    expect(parentRenderCount - parentCountBeforeScroll).toBe(0)
    expect(shellCommitCount - shellCommitBeforeScroll).toBeGreaterThanOrEqual(1)
    expect(mountedAfter).not.toEqual(mountedBefore)
    expect(mountedAfter).toContain(50)
    expect(mountedAfter).not.toContain(0)

    // React 19 运行时零 flushSync 警告
    const allLogs = [...errorSpy.mock.calls, ...warnSpy.mock.calls].flat().join(' ')
    expect(allLogs.toLowerCase()).not.toContain('flushsync')
    restoreProto()
  })

  it('enforces 200-row circuit breaker under unbounded parent while preserving all visible rows in bounded viewports', () => {
    const layout = createUniformRowLayout({
      viewMode: 'list',
      itemCount: 5000,
      containerWidth: 800,
      columnCount: 1,
      columnWidth: 800,
      rowHeight: 40,
      density: 200
    })

    // 正常有界视口：完整保留 startIndex..endIndex + overscan
    const normal = extractBoundedVirtualRange(
      { startIndex: 10, endIndex: 35, overscan: 5, count: 5000 },
      layout,
      400
    )
    expect(normal[0]).toBe(5)
    expect(normal[normal.length - 1]).toBe(40)

    // 异常无界父级：超过 200 行时居中截取 <= 200 行，且吸顶头豁免仍受总量 200 约束
    const warnedRef = { current: false }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const clamped = extractBoundedVirtualRange(
      { startIndex: 0, endIndex: 4999, overscan: 10, count: 5000 },
      layout,
      40000, // row 1000
      [0, 500],
      warnedRef
    )
    expect(clamped.length).toBeLessThanOrEqual(MAX_SAFE_VIRTUAL_ROWS)
    expect(clamped).toContain(1000)
    expect(clamped).toContain(0)
    expect(clamped).toContain(500)
    expect(errSpy).toHaveBeenCalledTimes(1)
  })

  it('extracts targetEl independently in useFileListScroll for both real DOM bottom detection and math fallback', () => {
    const onLoadMore = vi.fn()
    const items = Array.from({ length: 100 }, (_, i) => ({ path: `D:\\f-${i}.txt` }))

    const { result } = renderHook(() =>
      useFileListScroll({
        items,
        hasMore: true,
        onLoadMore,
        containerSize: { width: 800, height: 400 },
        viewMode: 'list',
        currentPath: 'D:\\',
        rowHeight: 40,
        gridColumnCount: 4,
        gridRowHeight: 200
      })
    )

    // 1) 真实 DOM 精准触底：即使同时传入 scrollTop，也必须提取 scrollElement 并命中触底
    const fakeEl = document.createElement('div')
    Object.defineProperty(fakeEl, 'scrollHeight', { value: 2000 })
    Object.defineProperty(fakeEl, 'clientHeight', { value: 400 })
    fakeEl.scrollTop = 1400 // remaining = 200 < 350 -> 触发 onLoadMore（而数学公式 totalHeight=4000 尚未触底）
    act(() => {
      result.current.handleScroll({ scrollTop: 1400, scrollOffset: 1400, scrollElement: fakeEl })
    })
    expect(onLoadMore).toHaveBeenCalledTimes(1)

    // 2) 数学兜底：无 scrollElement 时依赖 offset + containerHeight >= totalHeight - 300
    onLoadMore.mockClear()
    act(() => {
      result.current.handleScroll({ scrollTop: 3400 })
    })
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it('prioritizes scrollToOffset and numeric scrollToItem in useScrollRestoration', () => {
    const scrollToOffset = vi.fn()
    const scrollTo = vi.fn()
    const scrollToItem = vi.fn()
    const listRef = {
      current: {
        scrollToOffset,
        scrollTo,
        scrollToItem,
        bumpScrollEpoch: vi.fn(),
        getScrollOffset: () => 0,
        getScrollElement: () => null,
        measure: vi.fn()
      } as any
    }
    const containerRef = { current: document.createElement('div') }
    let currentOffset = 480

    const { rerender } = renderHook(
      ({ path, viewMode, trigger, activeItemPath }: any) =>
        useScrollRestoration({
          currentPath: path,
          viewMode,
          sortBy: 'name',
          sortOrder: 'asc',
          navigationTrigger: trigger,
          activeItemPath,
          pathToIndexMap: new Map([
            ['d:\\dir-a\\file-10.txt', 10],
            ['d:\\dir-b\\file-2.txt', 2]
          ]),
          columnCount: 4,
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
          path: 'D:\\dir-a',
          viewMode: 'list' as const,
          trigger: 'push' as const,
          activeItemPath: 'D:\\dir-a\\file-10.txt'
        }
      }
    )

    // 导航至 dir-b（push 归零 -> 必首调 scrollToOffset(0) 而非 scrollTo）
    rerender({
      path: 'D:\\dir-b',
      viewMode: 'list',
      trigger: 'push',
      activeItemPath: 'D:\\dir-b\\file-2.txt'
    })
    expect(scrollToOffset).toHaveBeenCalledWith(0, { behavior: 'auto' })
    expect(scrollTo).not.toHaveBeenCalled()

    // 视图切为 grid -> scrollToActiveItem 必须调用数字索引 scrollToItem(2, { align: 'auto', behavior: 'auto' })
    rerender({
      path: 'D:\\dir-b',
      viewMode: 'grid',
      trigger: 'push',
      activeItemPath: 'D:\\dir-b\\file-2.txt'
    })
    expect(scrollToItem).toHaveBeenCalledWith(2, { align: 'auto', behavior: 'auto' })
  })

  it('strictly gates scrollIntoView to waterfall only and routes list/grid keyboard nav to scrollToItem', () => {
    const scrollIntoViewSpy = vi.fn()
    const scrollToItemSpy = vi.fn()

    const container = document.createElement('div')
    const itemEl = document.createElement('div')
    itemEl.setAttribute('data-index', '1')
    itemEl.scrollIntoView = scrollIntoViewSpy
    container.appendChild(itemEl)

    const items = [
      { path: 'D:\\a.txt', name: 'a.txt' },
      { path: 'D:\\b.txt', name: 'b.txt' }
    ] as any[]

    // 1) list 视图：即使 DOM 存在 [data-index="1"]，也绝不调用 scrollIntoView
    const listHook = renderHook(() =>
      useFileListSelection({
        items,
        selectedFiles: [items[0]],
        activeItem: items[0],
        onFileSelect: vi.fn(),
        viewMode: 'list',
        containerSize: { width: 800, height: 400 },
        getScrollOffset: () => 0,
        containerRef: { current: container },
        listRef: { current: { scrollToItem: scrollToItemSpy } }
      })
    )

    act(() => {
      listHook.result.current.handleKeyDown({
        key: 'ArrowDown',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: container,
        preventDefault: vi.fn()
      } as any)
    })

    expect(scrollIntoViewSpy).not.toHaveBeenCalled()
    expect(scrollToItemSpy).toHaveBeenCalledWith(1, { align: 'auto', behavior: 'auto' })

    // 2) waterfall 视图：保留 scrollIntoView({ block: 'nearest' }) 行为
    scrollIntoViewSpy.mockClear()
    scrollToItemSpy.mockClear()
    const waterfallHook = renderHook(() =>
      useFileListSelection({
        items,
        selectedFiles: [items[0]],
        activeItem: items[0],
        onFileSelect: vi.fn(),
        viewMode: 'waterfall',
        containerSize: { width: 800, height: 400 },
        getScrollOffset: () => 0,
        containerRef: { current: container },
        listRef: { current: { scrollToItem: scrollToItemSpy } }
      })
    )

    act(() => {
      waterfallHook.result.current.handleKeyDown({
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: container,
        preventDefault: vi.fn()
      } as any)
    })

    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollToItemSpy).not.toHaveBeenCalled()
  })

  it('aborts active drag-select before re-anchoring Grid on columnCount change without old-height clamp', () => {
    const eventsOrder: string[] = []
    const itemCount = 120
    const items = Array.from({ length: itemCount }, (_, i) => ({
      path: `D:\\g\\img-${i}.jpg`,
      name: `img-${i}.jpg`
    }))
    const pathMap = new Map(items.map((it, idx) => [normalizeForCache(it.path), idx]))

    const TestCell = React.memo(
      ({
        rowIndex,
        columnIndex,
        style
      }: {
        rowIndex: number
        columnIndex: number
        style: React.CSSProperties
        data: any
      }) => <div data-cell={`${rowIndex}-${columnIndex}`} style={style} />
    )

    function GridHost({ cols, rowHeight }: { cols: number; rowHeight: number }) {
      const rowLayout = useMemo(
        () =>
          createUniformRowLayout({
            viewMode: 'grid',
            itemCount,
            containerWidth: cols * 200 + 48,
            columnCount: cols,
            columnWidth: 200,
            rowHeight,
            density: 200
          }),
        [cols, rowHeight]
      )
      const listRef = useRef<VirtualListHandle | null>(null)
      const getRowKey = useCallback(
        (r: number) => `g:${cols}:${items[r * cols]?.path ?? r}`,
        [cols]
      )
      const reanchorConfig = useMemo(
        () => ({
          enabled: true,
          getItemKeyByIndex: (idx: number) =>
            items[idx]?.path ? normalizeForCache(items[idx].path) : null,
          findItemIndexByKey: (key: string) => {
            eventsOrder.push('reanchor')
            return pathMap.get(key) ?? -1
          }
        }),
        []
      )

      return (
        <div style={{ height: 400, width: cols * 200 }}>
          <TanStackVirtualGrid
            rowLayout={rowLayout}
            itemCount={itemCount}
            columnCount={cols}
            columnWidth={200}
            rowHeight={rowHeight}
            measureKey={rowLayout.layoutVersion}
            gridData={{ items }}
            cellComponent={TestCell}
            getRowKey={getRowKey}
            initialRect={{ width: cols * 200, height: 400 }}
            listRef={listRef}
            onBeforeLayoutReanchor={() => {
              eventsOrder.push('abort-drag')
            }}
            reanchorConfig={reanchorConfig}
          />
        </div>
      )
    }

    const { container, rerender } = render(<GridHost cols={4} rowHeight={200} />)
    const scroller = container.querySelector('[data-virtual-scroller="true"]') as HTMLElement
    stubScrollerGeometry(scroller, { width: 800, height: 400 })

    // 滚动到第 10 行（item 40）+ 30px 偏移 -> scrollTop = 2030
    act(() => {
      scroller.scrollTop = 2030
      fireEvent.scroll(scroller)
    })

    // 列数从 4 变为 2（item 40 变为第 20 行 -> 预期 offset = 20 * 200 + 30 = 4030）
    act(() => {
      rerender(<GridHost cols={2} rowHeight={200} />)
    })

    expect(eventsOrder[0]).toBe('abort-drag')
    expect(eventsOrder).toContain('reanchor')
    expect(scroller.scrollTop).toBe(4030)
  })

  it('preserves RTL negative scrollLeft and reports vertical scrollbar gutter width cleanly', () => {
    const onScrollSpy = vi.fn()
    const onGutterSpy = vi.fn()
    const rowLayout = createUniformRowLayout({
      viewMode: 'list',
      itemCount: 50,
      containerWidth: 600,
      columnCount: 1,
      columnWidth: 1200,
      rowHeight: 40,
      density: 200
    })

    const TestRow = ({ index, style }: any) => <div style={style}>{index}</div>

    const { container, rerender } = render(
      <TanStackVirtualList
        viewMode="list"
        rowLayout={rowLayout}
        rowCount={50}
        measureKey={rowLayout.layoutVersion}
        rowData={{}}
        rowComponent={TestRow}
        contentWidth={1200}
        containerWidth={600}
        getItemKey={i => `f:${i}`}
        initialRect={{ width: 600, height: 300 }}
        onScroll={onScrollSpy}
        onVerticalScrollbarWidthChange={onGutterSpy}
      />
    )

    const scroller = container.querySelector('[data-virtual-scroller="true"]') as HTMLElement
    // 模拟 12px 垂直滚动条槽宽
    stubScrollerGeometry(scroller, { width: 588, height: 300, offsetWidth: 600, offsetHeight: 300 })

    rerender(
      <TanStackVirtualList
        viewMode="list"
        rowLayout={rowLayout}
        rowCount={50}
        measureKey={rowLayout.layoutVersion}
        rowData={{}}
        rowComponent={TestRow}
        contentWidth={1201}
        containerWidth={600}
        getItemKey={i => `f:${i}`}
        initialRect={{ width: 600, height: 300 }}
        onScroll={onScrollSpy}
        onVerticalScrollbarWidthChange={onGutterSpy}
      />
    )
    expect(onGutterSpy).toHaveBeenCalledWith(12)

    // 模拟 RTL 负值 scrollLeft：严禁取绝对值
    Object.defineProperty(scroller, 'scrollLeft', {
      configurable: true,
      writable: true,
      value: -180
    })
    act(() => {
      fireEvent.scroll(scroller)
    })
    expect(onScrollSpy).toHaveBeenCalledWith(0, -180, scroller)
  })

  it('enables dynamicRowHeight with measureRef and getRowIndexAtOffset in search-list mode', () => {
    const rowLayout = createUniformRowLayout({
      viewMode: 'search-list',
      itemCount: 20,
      containerWidth: 720,
      columnCount: 1,
      columnWidth: 720,
      rowHeight: 104,
      density: 180
    })

    const observedStyles: React.CSSProperties[] = []
    let sawMeasureRef = false
    const DynamicRow = ({ index, style, measureRef }: any) => {
      observedStyles.push(style)
      if (typeof measureRef === 'function') sawMeasureRef = true
      return (
        <div ref={measureRef} data-index={index} style={style}>
          card-{index}
        </div>
      )
    }

    const listRef = React.createRef<VirtualListHandle>()
    render(
      <TanStackVirtualList
        viewMode="search-list"
        rowLayout={rowLayout}
        rowCount={20}
        measureKey={rowLayout.layoutVersion}
        rowData={{}}
        rowComponent={DynamicRow}
        containerWidth={720}
        getItemKey={i => `s:${i}`}
        initialRect={{ width: 720, height: 400 }}
        listRef={listRef}
      />
    )

    expect(sawMeasureRef).toBe(true)
    expect(observedStyles.length).toBeGreaterThan(0)
    // 动态行高模式下不锁死 style.height，让卡片按折行与展开内容自然撑开
    expect(observedStyles[0].height).toBeUndefined()
    expect(listRef.current?.getRowIndexAtOffset?.(0)).toBe(0)
    expect(listRef.current?.getRowIndexAtOffset?.(250)).toBe(2)
    // 末行下方空白区域应返回越界哨兵 rowCount，防止框选空白处误选末行
    expect(listRef.current?.getRowIndexAtOffset?.(20 * 104 + 50)).toBe(20)
  })
})
