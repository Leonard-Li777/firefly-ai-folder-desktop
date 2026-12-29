import { useCallback, useEffect, useRef } from 'react'
import { LogCategory, logger } from '@firefly/shared'
import { FileType } from '../types'
import { HEADER_HEIGHT, GRID_MIN_COLUMN_WIDTH, SCROLLER_SELECTOR } from '../constants'
import { SEARCH_LIST_ROW_HEIGHT } from '../components/SearchListCard'
import { DirectoryItem } from '@firefly/types'
import { useDragSelectStore } from '../../../../stores/drag-select-store'
import {
  computeGridLayout,
  computeListRowHeight,
  computeSearchListRowHeight,
  type RowLayout
} from '@pro/perf/file-list-layout-math'
import {
  type VirtualMasonryLayout,
  queryMasonryItemsInRect
} from '@pro/perf/virtual-masonry-engine'
import { tryTriggerSplitPreview, useFileListKeyboardNav } from './useFileListKeyboardNav'

/** 框选边缘自动滚动热区高度（px） */
const EDGE_SCROLL_HOTZONE_PX = 36
/** 框选边缘自动滚动单帧最大速度（px/frame） */
const EDGE_SCROLL_MAX_SPEED_PX = 18

/** 比对两个路径 Set 是否相等，避免无变化时生成新引用触发不必要的 store 订阅重算 */
function areSetsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

interface UseFileListSelectionProps {
  items: (FileType | DirectoryItem)[]
  selectedFiles: FileType[]
  getSelectedFiles?: () => FileType[]
  activeItem?: FileType | DirectoryItem | null
  onFileSelect: (files: (FileType | DirectoryItem | string)[], isFromCheckbox?: boolean) => void
  onSelectionIdsChange?: (ids: ReadonlySet<number>, meta?: { isAllSelected?: boolean }) => void
  viewMode: string
  containerSize: { width: number; height: number }
  /** 读取最新滚动偏移的函数（避免依赖 scrollOffset state 导致每帧滚动重渲染） */
  getScrollOffset?: () => number
  /** 兼容历史调用方的静态滚动偏移兜底 */
  scrollOffset?: number
  containerRef: React.RefObject<HTMLDivElement | null>
  onBack?: () => void
  onUp?: () => void
  onForward?: () => void
  onDirectoryChange?: (path: string) => void
  onFileDoubleClick?: (file: FileType) => void
  listRef?: React.RefObject<any>
  pageId?: string
  gridCardWidth?: number
  gridShowFullFileName?: boolean
  /** 归一化路径 → 列表索引映射表，使键盘导航达 O(1) */
  pathToIndexMap?: Map<string, number>
  /** 当前激活视图的 RowLayout 真源（支持分组头跳过与确定变高偏移查询） */
  rowLayout?: RowLayout
  /** 虚拟 Masonry 布局引用，供瀑布流拖拽框选执行零 Reflow 区间相交查询 */
  masonryLayoutRef?: React.RefObject<VirtualMasonryLayout | null>
}

export const useFileListSelection = ({
  items,
  selectedFiles,
  getSelectedFiles,
  activeItem,
  onFileSelect,
  onSelectionIdsChange,
  viewMode,
  containerSize,
  getScrollOffset,
  scrollOffset = 0,
  containerRef,
  onBack,
  onUp,
  onForward,
  onDirectoryChange,
  onFileDoubleClick,
  listRef,
  pageId,
  gridCardWidth = 200,
  gridShowFullFileName = false,
  pathToIndexMap,
  rowLayout,
  masonryLayoutRef
}: UseFileListSelectionProps) => {
  const lastSelectedIndexRef = useRef<number | null>(null)
  const isDraggingRef = useRef(false)
  const abortActiveDragRef = useRef<(() => void) | null>(null)
  const abortDragSelection = useCallback(() => {
    abortActiveDragRef.current?.()
  }, [])
  const currentMousePosRef = useRef({ x: 0, y: 0 })
  const rafRef = useRef<number | null>(null)
  const syncDragSelectionOnScrollRef = useRef<(scrollTop: number) => void>(() => {})

  const { isPathEqual, normalizeForCache } = window.electronAPI!.utils

  // 获取最新的 selectedFiles
  const getLatestSelectedFiles = useCallback(() => {
    if (typeof getSelectedFiles === 'function') return getSelectedFiles()
    return selectedFiles
  }, [getSelectedFiles, selectedFiles])

  // 最新属性 Ref 缓存以避免闭包延迟
  const propsRef = useRef({
    items,
    onFileSelect,
    onSelectionIdsChange,
    getScrollOffset,
    scrollOffset,
    viewMode,
    getLatestSelectedFiles,
    onBack,
    onUp,
    onForward,
    onDirectoryChange,
    onFileDoubleClick,
    gridCardWidth,
    gridShowFullFileName,
    rowLayout
  })

  useEffect(() => {
    propsRef.current = {
      items,
      onFileSelect,
      onSelectionIdsChange,
      getScrollOffset,
      scrollOffset,
      viewMode,
      getLatestSelectedFiles,
      onBack,
      onUp,
      onForward,
      onDirectoryChange,
      onFileDoubleClick,
      gridCardWidth,
      gridShowFullFileName,
      rowLayout
    }
  }, [
    items,
    onFileSelect,
    onSelectionIdsChange,
    getScrollOffset,
    scrollOffset,
    viewMode,
    getLatestSelectedFiles,
    onBack,
    onUp,
    onForward,
    onDirectoryChange,
    onFileDoubleClick,
    gridCardWidth,
    gridShowFullFileName,
    rowLayout
  ])

  const readCurrentScrollOffset = useCallback(() => {
    const fn = propsRef.current.getScrollOffset
    if (typeof fn === 'function') return fn()
    return propsRef.current.scrollOffset
  }, [])

  const emitSelection = useCallback(
    (
      files: (FileType | DirectoryItem | string)[],
      isFromCheckbox?: boolean,
      isAllSelected?: boolean
    ) => {
      propsRef.current.onFileSelect(files, isFromCheckbox)
      if (propsRef.current.onSelectionIdsChange) {
        const idSet = new Set<number>()
        for (const f of files) {
          if (typeof f === 'object' && f !== null) {
            const rawId = Number((f as any).id)
            if (!Number.isNaN(rawId)) idSet.add(rawId)
          } else if (typeof f === 'number') {
            idSet.add(f)
          }
        }
        propsRef.current.onSelectionIdsChange(idSet, { isAllSelected })
      }
    },
    []
  )

  const calculateDragSelection = useCallback(
    (currentDragEnd: { x: number; y: number }) => {
      if (!containerRef.current) return new Set<string>()

      const dragStartAbs = useDragSelectStore.getState().dragStart || { x: 0, y: 0 }
      const x1 = Math.min(dragStartAbs.x, currentDragEnd.x)
      const x2 = Math.max(dragStartAbs.x, currentDragEnd.x)
      const y1 = Math.min(dragStartAbs.y, currentDragEnd.y)
      const y2 = Math.max(dragStartAbs.y, currentDragEnd.y)

      const newlySelectedPaths = new Set<string>()
      const currentViewMode = propsRef.current.viewMode
      const currentItems = propsRef.current.items

      const currentCardWidth = propsRef.current.gridCardWidth || gridCardWidth || 200
      const currentShowFullFileName = propsRef.current.gridShowFullFileName ?? gridShowFullFileName
      const currentRowLayout = propsRef.current.rowLayout

      if (currentViewMode === 'list' || !currentViewMode) {
        if (currentRowLayout && currentRowLayout.rowCount > 0) {
          const adjY1 = y1 - HEADER_HEIGHT
          const adjY2 = y2 - HEADER_HEIGHT
          if (adjY2 >= 0) {
            const startRow = currentRowLayout.rowAt(Math.max(0, adjY1))
            const endRow = currentRowLayout.rowAt(Math.max(0, adjY2))
            for (let r = startRow; r <= endRow; r++) {
              const itemIdx = currentRowLayout.rowToItem(r, 0)
              if (itemIdx < 0) continue
              const item = currentItems[itemIdx]
              if (item?.path) newlySelectedPaths.add(item.path)
            }
          }
        } else {
          const listRowHeight = computeListRowHeight(currentCardWidth)
          const startIdx = Math.max(0, Math.floor((y1 - HEADER_HEIGHT) / listRowHeight))
          const endIdx = Math.min(
            currentItems.length - 1,
            Math.floor((y2 - HEADER_HEIGHT) / listRowHeight)
          )

          for (let i = startIdx; i <= endIdx; i++) {
            const item = currentItems[i]
            if (item?.path) newlySelectedPaths.add(item.path)
          }
        }
      } else if (currentViewMode === 'search-list') {
        // 搜索列表模式：支持可变高卡片与吸顶分组（优先走 VirtualListHandle 的 O(log N) 实测偏移二分，缺省回退基准行高）
        const searchRowHeight = computeSearchListRowHeight(currentCardWidth, SEARCH_LIST_ROW_HEIGHT)
        const lookupRow = listRef?.current?.getRowIndexAtOffset
        const rawStart = lookupRow
          ? lookupRow(y1)
          : currentRowLayout
            ? currentRowLayout.rowAt(y1)
            : Math.floor(y1 / searchRowHeight)
        const rawEnd = lookupRow
          ? lookupRow(y2)
          : currentRowLayout
            ? currentRowLayout.rowAt(y2)
            : Math.floor(y2 / searchRowHeight)
        const maxRowIndex = currentRowLayout
          ? currentRowLayout.rowCount - 1
          : currentItems.length - 1
        const startRow = Math.max(0, rawStart)
        const endRow = Math.min(maxRowIndex, rawEnd)

        for (let r = startRow; r <= endRow; r++) {
          const itemIdx = currentRowLayout ? currentRowLayout.rowToItem(r, 0) : r
          if (itemIdx < 0) continue
          const item = currentItems[itemIdx]
          if (item?.path) newlySelectedPaths.add(item.path)
        }
      } else if (currentViewMode === 'grid') {
        const { columnCount, columnWidth, rowHeight } = computeGridLayout(
          containerSize.width,
          currentCardWidth,
          currentShowFullFileName,
          GRID_MIN_COLUMN_WIDTH
        )
        const offsetLeft = 0

        const adjX1 = Math.max(0, x1 - offsetLeft)
        const adjX2 = Math.max(0, x2 - offsetLeft)
        const startCol = Math.max(0, Math.floor(adjX1 / columnWidth))
        const endCol = Math.min(columnCount - 1, Math.floor(adjX2 / columnWidth))

        if (currentRowLayout && currentRowLayout.rowCount > 0) {
          const startRow = currentRowLayout.rowAt(Math.max(0, y1))
          const endRow = currentRowLayout.rowAt(Math.max(0, y2))
          for (let r = startRow; r <= endRow; r++) {
            if (currentRowLayout.rowKind(r) === 'group-header') continue
            const itemTop = currentRowLayout.offsetAt(r)
            const itemBottom = itemTop + currentRowLayout.heightAt(r)
            if (!(y2 > itemTop && y1 < itemBottom)) continue
            for (let c = startCol; c <= endCol; c++) {
              const index = currentRowLayout.rowToItem(r, c)
              if (index < 0) continue
              const item = currentItems[index]
              if (!item?.path) continue
              const itemLeft = c * columnWidth
              const itemRight = (c + 1) * columnWidth
              if (adjX2 > itemLeft && adjX1 < itemRight) {
                newlySelectedPaths.add(item.path)
              }
            }
          }
        } else {
          const startRow = Math.max(0, Math.floor(y1 / rowHeight))
          const endRow = Math.min(
            Math.ceil(currentItems.length / columnCount) - 1,
            Math.floor(y2 / rowHeight)
          )

          for (let r = startRow; r <= endRow; r++) {
            for (let c = startCol; c <= endCol; c++) {
              const index = r * columnCount + c
              const item = currentItems[index]
              if (!item?.path) continue

              const itemLeft = c * columnWidth
              const itemRight = (c + 1) * columnWidth
              const itemTop = r * rowHeight
              const itemBottom = (r + 1) * rowHeight

              const isOverlapping =
                adjX2 > itemLeft && adjX1 < itemRight && y2 > itemTop && y1 < itemBottom

              if (isOverlapping) {
                newlySelectedPaths.add(item.path)
              }
            }
          }
        }
      } else if (currentViewMode === 'waterfall') {
        const layout = masonryLayoutRef?.current
        if (layout) {
          const hitIndices = queryMasonryItemsInRect(layout, { x1, y1, x2, y2 })
          for (let i = 0; i < hitIndices.length; i++) {
            const item = currentItems[hitIndices[i]]
            if (item?.path) {
              newlySelectedPaths.add(item.path)
            }
          }
        }
      }
      return newlySelectedPaths
    },
    [containerSize.width, containerRef, masonryLayoutRef]
  )

  /**
   * 判断点击坐标是否落在某个可滚动容器的原生垂直/水平滚动条条带上。
   * 若命中滚动条，handleMouseDown 必须立即放行（不得 preventDefault 或进入框选拖拽），
   * 防止点击/拖动滚动条定位时被误判为框选、挂起 is-drag-selecting 或篡改多选状态。
   */
  function isClickOnNativeScrollbar(
    target: HTMLElement | null,
    clientX: number,
    clientY: number,
    boundary: HTMLElement | null
  ): boolean {
    let el: HTMLElement | null = target
    while (el) {
      const hasVerticalScrollbar =
        el.scrollHeight > el.clientHeight && el.offsetWidth > el.clientWidth
      const hasHorizontalScrollbar =
        el.scrollWidth > el.clientWidth && el.offsetHeight > el.clientHeight

      if (hasVerticalScrollbar || hasHorizontalScrollbar) {
        const rect = el.getBoundingClientRect()
        if (hasVerticalScrollbar) {
          const isRtl =
            typeof window !== 'undefined' &&
            typeof window.getComputedStyle === 'function' &&
            window.getComputedStyle(el).direction === 'rtl'
          if (isRtl) {
            const scrollbarWidth = el.offsetWidth - el.clientWidth
            if (clientX >= rect.left && clientX <= rect.left + el.clientLeft + scrollbarWidth) {
              return true
            }
          } else if (
            clientX >= rect.left + el.clientLeft + el.clientWidth &&
            clientX <= rect.right
          ) {
            return true
          }
        }
        if (hasHorizontalScrollbar) {
          if (clientY >= rect.top + el.clientTop + el.clientHeight && clientY <= rect.bottom) {
            return true
          }
        }
      }

      if (el === boundary) break
      el = el.parentElement
    }
    return false
  }

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement
      if (
        ['INPUT', 'BUTTON', 'A', 'LABEL'].includes(target.tagName) ||
        target.closest('button') ||
        target.closest('input') ||
        target.closest('.checkbox-cell') ||
        target.closest('[data-drag-handle="file"]')
      ) {
        return
      }

      // 原生滚动条点击/拖动直接交还浏览器，禁止 preventDefault 与启动框选
      if (isClickOnNativeScrollbar(target, e.clientX, e.clientY, containerRef.current)) {
        return
      }

      // 禁止文本选中，同时保证点击能获得焦点
      e.preventDefault()

      if (target.closest('thead') || target.closest('.header-row')) {
        return
      }

      // 记录初始屏幕坐标，不在此处读取 getBoundingClientRect() 以避免普通单击产生微弱卡顿
      const startClientX = e.clientX
      const startClientY = e.clientY

      isDraggingRef.current = false

      let originalUserSelect: string | null = null
      // 预缓存容器几何边界与滚动容器，在本次拖拽全周期复用，彻底避免每帧 mousemove 触发 getBoundingClientRect() 与强制排版
      let initialRect: DOMRect | null = null
      let cachedScroller: HTMLElement | null = null

      const getDragContext = () => {
        if (!initialRect && containerRef.current) {
          initialRect = containerRef.current.getBoundingClientRect()
        }
        if (!cachedScroller && containerRef.current) {
          const scrollers = containerRef.current.querySelectorAll(SCROLLER_SELECTOR)
          cachedScroller =
            (Array.from(scrollers).find(s => s.scrollHeight > s.clientHeight) as HTMLElement) ||
            null
        }
        return {
          rect: initialRect,
          scroller: cachedScroller
        }
      }

      let latestMoveEvent: MouseEvent | null = null
      let edgeAutoScrollRafId: number | null = null
      let latestClientY = startClientY

      const stopEdgeAutoScroll = () => {
        if (edgeAutoScrollRafId !== null) {
          cancelAnimationFrame(edgeAutoScrollRafId)
          edgeAutoScrollRafId = null
        }
      }

      const stepEdgeAutoScroll = () => {
        edgeAutoScrollRafId = null
        if (!isDraggingRef.current || !containerRef.current) return
        const { rect, scroller } = getDragContext()
        if (!rect || !scroller) return

        const distTop = latestClientY - rect.top
        const distBottom = rect.bottom - latestClientY
        let delta = 0
        if (distTop < EDGE_SCROLL_HOTZONE_PX) {
          const ratio = Math.min(
            1,
            Math.max(0, (EDGE_SCROLL_HOTZONE_PX - distTop) / EDGE_SCROLL_HOTZONE_PX)
          )
          delta = -Math.max(1, Math.round(ratio * EDGE_SCROLL_MAX_SPEED_PX))
        } else if (distBottom < EDGE_SCROLL_HOTZONE_PX) {
          const ratio = Math.min(
            1,
            Math.max(0, (EDGE_SCROLL_HOTZONE_PX - distBottom) / EDGE_SCROLL_HOTZONE_PX)
          )
          delta = Math.max(1, Math.round(ratio * EDGE_SCROLL_MAX_SPEED_PX))
        }

        if (delta === 0) return
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        const nextScroll = Math.max(0, Math.min(maxScroll, scroller.scrollTop + delta))
        if (nextScroll !== scroller.scrollTop) {
          // 边缘自动滚动写入前递增 scrollEpochRef，作废并发的程序化 scrollToItem / scrollToOffset
          listRef?.current?.bumpScrollEpoch?.()
          scroller.scrollTop = nextScroll
          syncDragSelectionOnScrollRef.current(nextScroll)
          edgeAutoScrollRafId = requestAnimationFrame(stepEdgeAutoScroll)
        }
      }

      const maybeScheduleEdgeAutoScroll = (rect: DOMRect) => {
        if (!isDraggingRef.current) return
        const inHotZone =
          latestClientY - rect.top < EDGE_SCROLL_HOTZONE_PX ||
          rect.bottom - latestClientY < EDGE_SCROLL_HOTZONE_PX
        if (inHotZone) {
          if (edgeAutoScrollRafId === null) {
            edgeAutoScrollRafId = requestAnimationFrame(stepEdgeAutoScroll)
          }
        } else {
          stopEdgeAutoScroll()
        }
      }

      const cleanupDragListeners = () => {
        stopEdgeAutoScroll()
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
        window.removeEventListener('pointerup', handleMouseUp)
        window.removeEventListener('pointercancel', handleAbortDrag)
        window.removeEventListener('lostpointercapture', handleAbortDrag)
        window.removeEventListener('dragend', handleAbortDrag)
        window.removeEventListener('contextmenu', handleAbortDrag)
        window.removeEventListener('blur', handleAbortDrag)
        window.removeEventListener('keydown', handleEscapeKey)
        document.removeEventListener('visibilitychange', handleVisibilityChange)
        if (abortActiveDragRef.current === handleAbortDrag) {
          abortActiveDragRef.current = null
        }
        if (originalUserSelect !== null) {
          document.body.style.userSelect = originalUserSelect
          originalUserSelect = null
        }
        containerRef.current?.classList.remove('is-drag-selecting')
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
      }

      const handleMouseMove = (moveEvent: MouseEvent) => {
        latestMoveEvent = moveEvent
        latestClientY = moveEvent.clientY
        // 满帧节流：若当前帧 rAF 调度已在队列中，仅更新最新坐标直接返回，绝不 cancelAnimationFrame 造成防抖断续饿死
        if (rafRef.current !== null) return

        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          const ev = latestMoveEvent
          if (!ev || !containerRef.current) return

          const dx = Math.abs(ev.clientX - startClientX)
          const dy = Math.abs(ev.clientY - startClientY)

          if (dx > 5 || dy > 5) {
            const { rect, scroller } = getDragContext()
            if (!rect) return

            const mx = ev.clientX - rect.left
            const my = ev.clientY - rect.top

            currentMousePosRef.current = { x: mx, y: my }

            const mAbsoluteX = mx
            let mCurrentScroll = readCurrentScrollOffset()
            if (scroller && typeof scroller.scrollTop === 'number') {
              mCurrentScroll = scroller.scrollTop
            }
            const mAbsoluteY = my + mCurrentScroll

            if (!isDraggingRef.current) {
              const startAbsoluteX = startClientX - rect.left
              const startAbsoluteY = startClientY - rect.top + mCurrentScroll
              const dragStartAbs = { x: startAbsoluteX, y: startAbsoluteY }

              isDraggingRef.current = true
              useDragSelectStore.getState().beginDrag(dragStartAbs, mCurrentScroll)

              // 拖选正式触发时应用 userSelect 与 is-drag-selecting，阻断子卡片在移动过程中的深层 DOM 命中测试与 hover 重绘
              originalUserSelect = document.body.style.userSelect
              document.body.style.userSelect = 'none'
              containerRef.current?.classList.add('is-drag-selecting')
            }

            const newDragEnd = { x: mAbsoluteX, y: mAbsoluteY }
            const newlySelected = calculateDragSelection(newDragEnd)
            // 集合比对：若选中内容无变化则复用旧引用，防止 Zustand 每帧唤醒全量订阅函数
            const prevPaths = useDragSelectStore.getState().dragSelectionPaths
            const finalPaths = areSetsEqual(prevPaths, newlySelected) ? prevPaths : newlySelected

            useDragSelectStore.getState().updateDrag(newDragEnd, finalPaths, mCurrentScroll)
            maybeScheduleEdgeAutoScroll(rect)
          }
        })
      }

      const handleMouseUp = (upEvent: MouseEvent) => {
        cleanupDragListeners()

        let finalSelectionPaths = new Set<string>()
        const upDx = Math.abs(upEvent.clientX - startClientX)
        const upDy = Math.abs(upEvent.clientY - startClientY)

        const { rect, scroller } = getDragContext()

        // 快速划动手势保护：若用户位移已超过 5px 但在首帧 rAF 执行前就已松开鼠标，在此精准补齐框选终态
        if (!isDraggingRef.current && (upDx > 5 || upDy > 5) && rect) {
          const mCurrentScroll = scroller ? scroller.scrollTop : readCurrentScrollOffset()
          const dragStartAbs = {
            x: startClientX - rect.left,
            y: startClientY - rect.top + mCurrentScroll
          }
          isDraggingRef.current = true
          useDragSelectStore.getState().beginDrag(dragStartAbs, mCurrentScroll)
        }

        if (isDraggingRef.current && rect) {
          const mx = upEvent.clientX - rect.left
          const my = upEvent.clientY - rect.top
          const mCurrentScroll = scroller ? scroller.scrollTop : readCurrentScrollOffset()

          finalSelectionPaths = calculateDragSelection({ x: mx, y: my + mCurrentScroll })
          useDragSelectStore.getState().endDrag()

          // 拖拽释放时的 click 事件会冒泡到卡片，在捕获阶段吞掉紧随 mouseup 的一次 click
          const suppressClick = (clickEvent: MouseEvent) => {
            clickEvent.preventDefault()
            clickEvent.stopPropagation()
            document.removeEventListener('click', suppressClick, true)
          }
          document.addEventListener('click', suppressClick, true)
          setTimeout(() => {
            document.removeEventListener('click', suppressClick, true)
          }, 0)
        }

        setTimeout(() => {
          isDraggingRef.current = false
        }, 50)

        if (!isDraggingRef.current) return

        const newlySelectedItems = propsRef.current.items.filter(
          item => item.path && finalSelectionPaths.has(item.path)
        )
        const isCtrlOrMeta = upEvent.ctrlKey || upEvent.metaKey

        if (isCtrlOrMeta) {
          if (newlySelectedItems.length > 0) {
            const currentSelected = propsRef.current.getLatestSelectedFiles()
            // O(M + K) Set 去重合并，替代原 O(M * K) 嵌套 some 扫描
            const existingKeys = new Set<string>()
            for (let i = 0; i < currentSelected.length; i++) {
              const p = currentSelected[i]?.path
              if (p) existingKeys.add(normalizeForCache(p))
            }
            const combinedSelection = [...currentSelected]
            for (let i = 0; i < newlySelectedItems.length; i++) {
              const newItem = newlySelectedItems[i]
              const key = newItem?.path ? normalizeForCache(newItem.path) : ''
              if (key && !existingKeys.has(key)) {
                existingKeys.add(key)
                combinedSelection.push(newItem as FileType)
              }
            }
            emitSelection(combinedSelection, true)
          }
        } else {
          emitSelection(newlySelectedItems, true)
        }
      }

      const handleAbortDrag = () => {
        cleanupDragListeners()
        if (isDraggingRef.current || useDragSelectStore.getState().isDragging) {
          useDragSelectStore.getState().endDrag()
          isDraggingRef.current = false
        }
      }

      const handleEscapeKey = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape') {
          handleAbortDrag()
        }
      }

      const handleVisibilityChange = () => {
        if (document.hidden) {
          handleAbortDrag()
        }
      }

      abortActiveDragRef.current = handleAbortDrag
      window.addEventListener('mousemove', handleMouseMove)
      window.addEventListener('mouseup', handleMouseUp)
      window.addEventListener('pointerup', handleMouseUp)
      window.addEventListener('pointercancel', handleAbortDrag)
      window.addEventListener('lostpointercapture', handleAbortDrag)
      window.addEventListener('dragend', handleAbortDrag)
      window.addEventListener('contextmenu', handleAbortDrag)
      window.addEventListener('blur', handleAbortDrag)
      window.addEventListener('keydown', handleEscapeKey)
      document.addEventListener('visibilitychange', handleVisibilityChange)
    },
    [calculateDragSelection, containerSize.width, containerRef, isPathEqual, emitSelection, listRef]
  )

  const handleItemClick = useCallback(
    (index: number, e: React.MouseEvent) => {
      if (isDraggingRef.current) return

      const {
        items: currentItems,
        getLatestSelectedFiles: getCurrentSelection,
        rowLayout: currentRowLayout,
        viewMode: currentViewMode
      } = propsRef.current
      const item = currentItems[index]
      if (!item) return

      const isCtrlOrMeta = e.ctrlKey || e.metaKey
      const isShift = e.shiftKey

      if (isShift && lastSelectedIndexRef.current !== null) {
        const start = Math.min(lastSelectedIndexRef.current, index)
        const end = Math.max(lastSelectedIndexRef.current, index)
        const rangeItems: (FileType | DirectoryItem)[] = []
        for (let idx = start; idx <= end; idx++) {
          if (
            currentRowLayout &&
            currentViewMode !== 'waterfall' &&
            currentRowLayout.itemToRow(idx) < 0
          ) {
            continue
          }
          const candidate = currentItems[idx]
          if (candidate) rangeItems.push(candidate)
        }

        let finalSelection: (FileType | DirectoryItem)[]
        const currentSelected = getCurrentSelection()
        if (isCtrlOrMeta) {
          const existingKeys = new Set<string>()
          for (let i = 0; i < currentSelected.length; i++) {
            const p = currentSelected[i]?.path
            if (p) existingKeys.add(normalizeForCache(p))
          }
          const newSelected = [...currentSelected]
          for (let i = 0; i < rangeItems.length; i++) {
            const rangeItem = rangeItems[i]
            const key = rangeItem?.path ? normalizeForCache(rangeItem.path) : ''
            if (key && !existingKeys.has(key)) {
              existingKeys.add(key)
              newSelected.push(rangeItem as FileType)
            }
          }
          finalSelection = newSelected
        } else {
          finalSelection = rangeItems
        }
        emitSelection(finalSelection, true)
      } else if (isCtrlOrMeta) {
        const currentSelected = getCurrentSelection()
        const isSelected = currentSelected.some(f => isPathEqual(f.path, item.path))
        let newSelected: (FileType | DirectoryItem)[]

        if (isSelected) {
          newSelected = currentSelected.filter(f => !isPathEqual(f.path, item.path))
        } else {
          newSelected = [...currentSelected, item as FileType]
        }

        emitSelection(newSelected, true)
        lastSelectedIndexRef.current = index
      } else {
        emitSelection([item], false)
        lastSelectedIndexRef.current = index
      }
    },
    [isPathEqual]
  )

  const scrollToIndex = useCallback(
    (index: number) => {
      // 整段 DOM 查询 + scrollIntoView 严格门控为仅 waterfall 视图执行，
      // 避免 list/search-list/grid 宽表模式下 overscan 离屏行触发横向跳动
      if (viewMode === 'waterfall') {
        if (containerRef.current) {
          const el = containerRef.current.querySelector(`[data-index="${index}"]`)
          if (el) {
            el.scrollIntoView({ block: 'nearest' })
          }
        }
        return
      }

      if (!listRef?.current) return
      try {
        if (typeof listRef.current.scrollToItem === 'function') {
          listRef.current.scrollToItem(index, { align: 'auto', behavior: 'auto' })
        }
      } catch (err) {
        logger.warn(LogCategory.RENDERER, '[useFileListSelection] scrollToIndex 失败:', err)
      }
    },
    [listRef, viewMode, containerRef]
  )

  const { handleKeyDown } = useFileListKeyboardNav({
    propsRef,
    activeItem,
    containerSize,
    pageId,
    pathToIndexMap,
    lastSelectedIndexRef,
    isPathEqual,
    normalizeForCache,
    emitSelection,
    scrollToIndex
  })

  // 当拖拽期间列表滚动时，由 handleScroll/handleGridScroll 主动调用本函数同步重算选区，
  // 彻底移除对 scrollOffset state 的 useEffect 依赖，实现普通滚动 0 次 FileList 重渲染。
  const syncDragSelectionOnScroll = useCallback(
    (nextScrollTop: number) => {
      const dragState = useDragSelectStore.getState()
      if (!dragState.isDragging || !dragState.dragStart) return

      let currentScroll = Number.isFinite(nextScrollTop) ? nextScrollTop : readCurrentScrollOffset()
      if (containerRef.current) {
        const scrollers = containerRef.current.querySelectorAll(SCROLLER_SELECTOR)
        const scroller = Array.from(scrollers).find(
          s => s.scrollHeight > s.clientHeight
        ) as HTMLElement
        if (scroller && typeof scroller.scrollTop === 'number') {
          currentScroll = scroller.scrollTop
        }
      }

      const absoluteX = currentMousePosRef.current.x
      const absoluteY = currentMousePosRef.current.y + currentScroll
      const newDragEnd = { x: absoluteX, y: absoluteY }

      if (
        newDragEnd.x !== dragState.dragEnd?.x ||
        newDragEnd.y !== dragState.dragEnd?.y ||
        currentScroll !== dragState.currentScroll
      ) {
        const dx = Math.abs(absoluteX - dragState.dragStart.x)
        const dy = Math.abs(absoluteY - dragState.dragStart.y)
        if (dx > 5 || dy > 5) {
          isDraggingRef.current = true
          const newlySelected = calculateDragSelection(newDragEnd)
          const prevPaths = dragState.dragSelectionPaths
          const finalPaths = areSetsEqual(prevPaths, newlySelected) ? prevPaths : newlySelected
          useDragSelectStore.getState().updateDrag(newDragEnd, finalPaths, currentScroll)
        }
      }
    },
    [calculateDragSelection, containerRef, readCurrentScrollOffset]
  )

  syncDragSelectionOnScrollRef.current = syncDragSelectionOnScroll

  return {
    handleMouseDown,
    handleItemClick,
    handleKeyDown,
    syncDragSelectionOnScroll,
    abortDragSelection,
    isDraggingRef
  }
}
