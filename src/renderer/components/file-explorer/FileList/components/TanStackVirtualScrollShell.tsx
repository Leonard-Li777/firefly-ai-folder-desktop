import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import {
  defaultRangeExtractor,
  observeElementRect,
  useVirtualizer,
  type Range,
  type Rect,
  type VirtualItem,
  type Virtualizer
} from '@tanstack/react-virtual'
import type { RowLayout } from '@pro/perf/file-list-layout-math'
import { cn } from '../../../../lib/utils'
import type { VirtualListAlign, VirtualListHandle } from '../types'

/**
 * 异常无界父级防 DoS 熔断上限：
 * 正常有界视口无条件保留完整 startIndex..endIndex；
 * 仅当异常无界父级导致单次挂载行数超过 200 时，围绕当前滚动位置居中截取 <= 200 行。
 */
export const MAX_SAFE_VIRTUAL_ROWS = 200

export interface GridReanchorConfig {
  enabled: boolean
  getItemKeyByIndex: (itemIndex: number) => string | null
  findItemIndexByKey: (key: string) => number
}

export interface TanStackVirtualScrollShellProps {
  rowLayout: RowLayout
  itemCount: number
  estimateSize?: (rowIndex: number) => number
  measureKey: string | number
  overscan: number
  getItemKey: (rowIndex: number) => string | number
  contentWidth?: number
  containerWidth?: number
  listClassName?: string
  initialRect?: { width: number; height: number }
  listRef?: React.Ref<VirtualListHandle>
  outerRef?: React.MutableRefObject<HTMLDivElement | null>
  onScroll?: (scrollTop: number, scrollLeft: number, scrollElement: HTMLElement) => void
  onVerticalScrollbarWidthChange?: (widthPx: number) => void
  onBeforeLayoutReanchor?: () => void
  reanchorConfig?: GridReanchorConfig
  /** Phase 3 预留：吸顶分组头索引（在 200 行熔断裁剪后豁免注入，仍受总量约束） */
  stickyIndexes?: number[]
  /** Phase 3 吸顶分组头虚拟行索引列表（严格升序，由 GroupedRowLayout.groupHeaderRows 提供） */
  stickyGroupHeaderRows?: readonly number[]
  /** Phase 3 吸顶分组头固定高度（px，默认 36） */
  stickyGroupHeaderHeight?: number
  /** Phase 3 吸顶浮层渲染器（当滚动越过分组头时在 Shell 顶部渲染，0 FileList 顶层重渲染） */
  renderStickyOverlay?: (activeGroupRowIndex: number) => React.ReactNode
  /** 是否启用按行 DOM 实测动态行高（如 search-list 卡片折行与展开） */
  dynamicRowHeight?: boolean
  renderItems: (
    virtualItems: VirtualItem[],
    measureElement?: (node: Element | null) => void
  ) => React.ReactNode
}

interface ScrollAnchorSnapshot {
  itemKey: string | null
  fallbackItemIndex: number
  offsetDelta: number
}

export function extractBoundedVirtualRange(
  range: Range,
  rowLayout: RowLayout,
  scrollOffset: number,
  stickyIndexes?: number[],
  hasWarnedRef?: React.MutableRefObject<boolean>
): number[] {
  const span = range.endIndex - range.startIndex + 1
  if (span <= MAX_SAFE_VIRTUAL_ROWS) {
    const base = defaultRangeExtractor(range)
    if (!stickyIndexes || stickyIndexes.length === 0) return base
    const merged = new Set<number>(base)
    for (const idx of stickyIndexes) {
      if (idx >= 0 && idx < range.count) merged.add(idx)
    }
    return Array.from(merged).sort((a, b) => a - b)
  }

  if ((import.meta as any).env?.DEV && hasWarnedRef && !hasWarnedRef.current) {
    hasWarnedRef.current = true
    console.error(
      `[TanStackVirtualScrollShell] Unbounded viewport detected (${span} rows > ${MAX_SAFE_VIRTUAL_ROWS}). Clamping rendered range around scrollOffset=${scrollOffset}.`
    )
  }

  const maxCount = Math.max(0, range.count)
  if (maxCount === 0) return []

  const stickyValid: number[] = []
  if (stickyIndexes && stickyIndexes.length > 0) {
    const seen = new Set<number>()
    for (const idx of stickyIndexes) {
      if (idx >= 0 && idx < maxCount && !seen.has(idx)) {
        seen.add(idx)
        stickyValid.push(idx)
      }
      if (stickyValid.length >= 8) break
    }
  }

  const rowBudget = Math.max(1, MAX_SAFE_VIRTUAL_ROWS - stickyValid.length)
  const centerRow = Math.max(
    range.startIndex,
    Math.min(range.endIndex, rowLayout.rowAt(Math.max(0, scrollOffset)))
  )
  const half = Math.floor(rowBudget / 2)
  let sliceStart = Math.max(0, centerRow - half)
  let sliceEnd = Math.min(maxCount - 1, sliceStart + rowBudget - 1)
  if (sliceEnd - sliceStart + 1 < rowBudget) {
    sliceStart = Math.max(0, sliceEnd - rowBudget + 1)
  }

  const result = new Set<number>(stickyValid)
  for (let i = sliceStart; i <= sliceEnd; i++) {
    result.add(i)
  }
  return Array.from(result).sort((a, b) => a - b)
}

export function useFileListVirtualizer(
  props: Omit<TanStackVirtualScrollShellProps, 'renderItems' | 'listClassName'>
) {
  'use no memo'

  const {
    rowLayout,
    itemCount,
    estimateSize,
    measureKey,
    overscan,
    getItemKey,
    contentWidth,
    containerWidth,
    initialRect,
    listRef,
    outerRef,
    onScroll,
    onVerticalScrollbarWidthChange,
    onBeforeLayoutReanchor,
    reanchorConfig,
    stickyIndexes,
    stickyGroupHeaderRows,
    stickyGroupHeaderHeight = 36,
    dynamicRowHeight = false
  } = props

  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const hasMeasuredRef = useRef(false)
  const pendingMeasureRef = useRef(false)
  const scrollEpochRef = useRef(0)
  const externalScrollSuppressUntilRef = useRef(0)
  const hasWarnedUnboundedRef = useRef(false)
  const prevMeasureKeyRef = useRef<string | number>(measureKey)
  const anchorRef = useRef<ScrollAnchorSnapshot | null>(null)
  const mountedDynamicNodesRef = useRef<Set<Element>>(new Set())

  const [scrollPaddingEnd, setScrollPaddingEnd] = useState(0)

  const latestRef = useRef({
    rowLayout,
    itemCount,
    onScroll,
    onVerticalScrollbarWidthChange,
    onBeforeLayoutReanchor,
    reanchorConfig,
    stickyIndexes,
    dynamicRowHeight
  })
  latestRef.current = {
    rowLayout,
    itemCount,
    onScroll,
    onVerticalScrollbarWidthChange,
    onBeforeLayoutReanchor,
    reanchorConfig,
    stickyIndexes,
    dynamicRowHeight
  }

  const setScrollerNode = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node
      if (outerRef) {
        outerRef.current = node
      }
    },
    [outerRef]
  )

  const remeasureMountedDynamicNodes = useCallback(
    (instance: Virtualizer<HTMLDivElement, Element>) => {
      if (!latestRef.current.dynamicRowHeight) return
      // 先强制同步重建 _flatMeasurements，使其与清空后的 itemSizeCache 对齐到新 estimateSize；
      // 否则紧随其后的 measureElement -> resizeItem 会将实测高度与旧 _flatMeasurements 相减得到 delta === 0，
      // 跳过 itemSizeCache 写入，导致已挂载卡片在分组/布局切换后永久卡在 estimateSize 出现大段空白间距。
      instance.getMeasurements()
      const nodes = mountedDynamicNodesRef.current
      for (const node of Array.from(nodes)) {
        if (!node.isConnected) {
          nodes.delete(node)
          continue
        }
        instance.measureElement(node)
        if (instance.isScrolling) {
          const rawIdx = node.getAttribute('data-index')
          const idx = rawIdx !== null ? Number(rawIdx) : NaN
          const measured = Math.round(node.getBoundingClientRect().height)
          if (Number.isFinite(idx) && measured > 0) {
            instance.resizeItem(idx, measured)
          }
        }
      }
    },
    []
  )

  const observeRect = useCallback(
    (instance: Virtualizer<HTMLDivElement, Element>, cb: (rect: Rect) => void) => {
      const wrappedCb = (rect: Rect) => {
        if (rect.height > 0) {
          hasMeasuredRef.current = true
          if (pendingMeasureRef.current && rect.width > 0) {
            pendingMeasureRef.current = false
            instance.measure()
            remeasureMountedDynamicNodes(instance)
          }
        }
        cb(rect)
      }
      return observeElementRect(instance, wrappedCb)
    },
    [remeasureMountedDynamicNodes]
  )

  const rangeExtractor = useCallback((range: Range) => {
    const currentOffset = scrollerRef.current?.scrollTop ?? 0
    return extractBoundedVirtualRange(
      range,
      latestRef.current.rowLayout,
      currentOffset,
      latestRef.current.stickyIndexes,
      hasWarnedUnboundedRef
    )
  }, [])

  const resolvedEstimateSize = useCallback(
    (rowIndex: number) => {
      if (estimateSize) return estimateSize(rowIndex)
      return latestRef.current.rowLayout.heightAt(rowIndex)
    },
    [estimateSize]
  )

  const measureElementSafe = useCallback((element: Element) => {
    const measured = Math.round(element.getBoundingClientRect().height)
    if (measured > 0) return measured
    const rawIdx = element.getAttribute('data-index')
    const idx = rawIdx !== null ? Number(rawIdx) : NaN
    return Number.isFinite(idx) ? latestRef.current.rowLayout.heightAt(idx) : 0
  }, [])

  const scrollPaddingStart =
    stickyGroupHeaderRows && stickyGroupHeaderRows.length > 0 ? stickyGroupHeaderHeight : 0

  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: rowLayout.rowCount,
    getScrollElement: () => scrollerRef.current,
    estimateSize: resolvedEstimateSize,
    overscan,
    getItemKey,
    useFlushSync: false,
    scrollPaddingStart,
    scrollPaddingEnd,
    initialRect: hasMeasuredRef.current ? undefined : initialRect,
    observeElementRect: observeRect,
    measureElement: dynamicRowHeight ? measureElementSafe : undefined,
    rangeExtractor
  })

  const trackedMeasureElement = useCallback(
    (node: Element | null) => {
      if (node) {
        mountedDynamicNodesRef.current.add(node)
      } else {
        for (const existing of Array.from(mountedDynamicNodesRef.current)) {
          if (!existing.isConnected) {
            mountedDynamicNodesRef.current.delete(existing)
          }
        }
      }
      virtualizer.measureElement(node)
    },
    [virtualizer]
  )

  // 测量水平/垂直滚动条厚度：仅在厚度变化时更新 Shell 局部 scrollPaddingEnd，并直写表头槽宽
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const hScrollbar = Math.max(0, el.offsetHeight - el.clientHeight)
    setScrollPaddingEnd(prev => (prev === hScrollbar ? prev : hScrollbar))
    const vScrollbar = Math.max(0, el.offsetWidth - el.clientWidth)
    latestRef.current.onVerticalScrollbarWidthChange?.(vScrollbar)
  }, [contentWidth, containerWidth, itemCount, measureKey])

  // 仅在 measureKey 变更时同步执行：1) 先中止进行中框选 2) 可见性守卫下重测 3) 同提交 Grid 重锚
  useLayoutEffect(() => {
    if (prevMeasureKeyRef.current === measureKey) return
    prevMeasureKeyRef.current = measureKey

    // Resize 导致列数/行高变化时，先同步中止进行中的拖拽框选会话，再执行测量与重锚
    latestRef.current.onBeforeLayoutReanchor?.()

    const el = scrollerRef.current
    if (!el) return

    const isVisible =
      (el.offsetHeight > 0 && el.offsetWidth > 0) || (el.clientHeight > 0 && el.clientWidth > 0)
    if (isVisible) {
      pendingMeasureRef.current = false
      virtualizer.measure()
      remeasureMountedDynamicNodes(virtualizer)
      // 同步刷新画布高度，确保紧随其后的 scrollTop 写入绝不被旧画布高度静默 clamp
      if (canvasRef.current) {
        canvasRef.current.style.height = `${virtualizer.getTotalSize()}px`
      }
    } else {
      pendingMeasureRef.current = true
    }

    const reanchor = latestRef.current.reanchorConfig
    const anchor = anchorRef.current
    if (reanchor?.enabled && anchor && el.scrollTop > 0 && latestRef.current.itemCount > 0) {
      const curLayout = latestRef.current.rowLayout
      let targetItemIndex = anchor.itemKey ? reanchor.findItemIndexByKey(anchor.itemKey) : -1
      if (targetItemIndex < 0 || targetItemIndex >= latestRef.current.itemCount) {
        targetItemIndex = Math.min(anchor.fallbackItemIndex, latestRef.current.itemCount - 1)
      }
      if (targetItemIndex >= 0) {
        const newRow = curLayout.itemToRow(targetItemIndex)
        if (newRow >= 0) {
          const newRowHeight = Math.max(1, curLayout.heightAt(newRow))
          const clampedDelta = Math.min(anchor.offsetDelta, Math.max(0, newRowHeight - 1))
          const targetOffset = curLayout.offsetAt(newRow) + clampedDelta
          scrollEpochRef.current += 1
          el.scrollTop = targetOffset
          virtualizer.scrollToOffset(targetOffset, { behavior: 'auto' })
        }
      }
    }
  }, [measureKey, virtualizer])

  // 真实滚动容器自挂 passive scroll 监听：直通 onScroll(scrollTop, scrollLeft, scrollElement) 并维护轻量锚点 ref
  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return

    const handleNativeScroll = () => {
      const top = el.scrollTop
      const left = el.scrollLeft

      const reanchor = latestRef.current.reanchorConfig
      if (reanchor?.enabled && latestRef.current.itemCount > 0) {
        const curLayout = latestRef.current.rowLayout
        let anchorRow = curLayout.rowAt(top)
        // 若视口顶行落于分组头，向下探测首个数据行以捕获有效锚点
        let probedFromHeader = false
        while (
          anchorRow >= 0 &&
          anchorRow < curLayout.rowCount &&
          curLayout.rowKind(anchorRow) === 'group-header'
        ) {
          anchorRow += 1
          probedFromHeader = true
        }
        const firstItemIndex =
          anchorRow >= 0 && anchorRow < curLayout.rowCount ? curLayout.rowToItem(anchorRow, 0) : -1
        if (firstItemIndex >= 0) {
          const offsetDelta = probedFromHeader
            ? 0
            : Math.max(0, top - curLayout.offsetAt(anchorRow))
          anchorRef.current = {
            itemKey: reanchor.getItemKeyByIndex(firstItemIndex),
            fallbackItemIndex: firstItemIndex,
            offsetDelta
          }
        }
      }

      latestRef.current.onScroll?.(top, left, el)
    }

    el.addEventListener('scroll', handleNativeScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', handleNativeScroll)
    }
  }, [])

  useImperativeHandle(
    listRef,
    () => ({
      scrollToItem(
        itemIndex: number,
        options?: { align?: VirtualListAlign; behavior?: 'auto' | 'smooth' }
      ) {
        if (performance.now() < externalScrollSuppressUntilRef.current) {
          return
        }
        const curCount = latestRef.current.itemCount
        if (!Number.isFinite(itemIndex) || itemIndex < 0 || itemIndex >= curCount) {
          return
        }
        const curLayout = latestRef.current.rowLayout
        const targetRow = curLayout.itemToRow(itemIndex)
        if (targetRow < 0 || targetRow >= curLayout.rowCount) {
          return
        }
        virtualizer.scrollToIndex(targetRow, {
          align: options?.align ?? 'auto',
          behavior: options?.behavior ?? 'auto'
        })
      },
      scrollToOffset(offset: number, options?: { behavior?: 'auto' | 'smooth' }) {
        if (performance.now() < externalScrollSuppressUntilRef.current) {
          return
        }
        const safeOffset = Math.max(0, Number.isFinite(offset) ? offset : 0)
        virtualizer.scrollToOffset(safeOffset, {
          behavior: options?.behavior ?? 'auto'
        })
      },
      bumpScrollEpoch() {
        scrollEpochRef.current += 1
        // 边缘自动滚动激活期间设置短暂仲裁窗口，屏蔽并发程序化滚动写入防止界面抖动
        externalScrollSuppressUntilRef.current = performance.now() + 80
      },
      getScrollOffset() {
        return scrollerRef.current?.scrollTop ?? virtualizer.scrollOffset ?? 0
      },
      getScrollElement() {
        return scrollerRef.current
      },
      getRowIndexAtOffset(offset: number) {
        const safeOffset = Math.max(0, Number.isFinite(offset) ? offset : 0)
        const cache = virtualizer.measurementsCache
        if (latestRef.current.dynamicRowHeight && cache.length > 0) {
          if (safeOffset >= cache[cache.length - 1].end) {
            return cache.length
          }
          let lo = 0
          let hi = cache.length - 1
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1
            const item = cache[mid]
            if (safeOffset < item.start) {
              hi = mid - 1
            } else if (safeOffset >= item.end) {
              lo = mid + 1
            } else {
              return item.index
            }
          }
          return Math.max(0, Math.min(cache.length, lo))
        }
        return latestRef.current.rowLayout.rowAt(safeOffset)
      },
      measure() {
        virtualizer.measure()
        remeasureMountedDynamicNodes(virtualizer)
      }
    }),
    [virtualizer, remeasureMountedDynamicNodes]
  )

  return {
    virtualizer,
    setScrollerNode,
    canvasRef,
    trackedMeasureElement
  }
}

export const TanStackVirtualScrollShell: React.FC<TanStackVirtualScrollShellProps> = props => {
  'use no memo'

  const {
    listClassName,
    contentWidth,
    renderItems,
    renderStickyOverlay,
    stickyGroupHeaderRows,
    stickyGroupHeaderHeight = 36,
    ...hookProps
  } = props
  const { virtualizer, setScrollerNode, canvasRef, trackedMeasureElement } = useFileListVirtualizer(
    {
      ...hookProps,
      contentWidth,
      stickyGroupHeaderRows,
      stickyGroupHeaderHeight
    }
  )
  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()
  const measureElement = hookProps.dynamicRowHeight ? trackedMeasureElement : undefined

  // Phase 3 吸顶分组浮层计算（完全收敛在 Shell 内部，滚动期间 FileList 顶层 0 重渲染）
  let activeStickyGroupRow = -1
  let stickyPushOffset = 0
  if (
    renderStickyOverlay &&
    stickyGroupHeaderRows &&
    stickyGroupHeaderRows.length > 0 &&
    hookProps.rowLayout.rowCount > 0
  ) {
    const scrollOffset = virtualizer.scrollOffset ?? 0
    if (scrollOffset > 0) {
      const cache = virtualizer.measurementsCache
      const getRowStart = (rIdx: number) => cache[rIdx]?.start ?? hookProps.rowLayout.offsetAt(rIdx)
      let lo = 0
      let hi = stickyGroupHeaderRows.length - 1
      let activePos = -1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const start = getRowStart(stickyGroupHeaderRows[mid])
        if (start <= scrollOffset) {
          activePos = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      if (activePos >= 0) {
        activeStickyGroupRow = stickyGroupHeaderRows[activePos]
        if (activePos + 1 < stickyGroupHeaderRows.length) {
          const nextStart = getRowStart(stickyGroupHeaderRows[activePos + 1])
          const distToNext = nextStart - scrollOffset
          if (distToNext < stickyGroupHeaderHeight) {
            stickyPushOffset = Math.max(
              -stickyGroupHeaderHeight,
              distToNext - stickyGroupHeaderHeight
            )
          }
        }
      }
    }
  }

  return (
    <div
      ref={setScrollerNode}
      data-virtual-scroller="true"
      className={cn('scrollbar-thin overflow-y-auto', listClassName)}
      style={{
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        overflowAnchor: 'none'
      }}
    >
      {activeStickyGroupRow >= 0 && renderStickyOverlay && (
        <div
          data-testid="sticky-group-overlay"
          style={{
            position: 'sticky',
            top: 0,
            left: 0,
            zIndex: 20,
            height: 0,
            overflow: 'visible',
            pointerEvents: 'none'
          }}
        >
          <div
            style={{
              height: stickyGroupHeaderHeight,
              transform: stickyPushOffset !== 0 ? `translateY(${stickyPushOffset}px)` : undefined,
              pointerEvents: 'auto'
            }}
          >
            {renderStickyOverlay(activeStickyGroupRow)}
          </div>
        </div>
      )}
      <div
        ref={canvasRef}
        style={{
          position: 'relative',
          height: totalSize,
          ...(contentWidth !== undefined
            ? { minWidth: '100%', width: contentWidth }
            : { width: '100%' })
        }}
      >
        {renderItems(virtualItems, measureElement)}
      </div>
    </div>
  )
}
