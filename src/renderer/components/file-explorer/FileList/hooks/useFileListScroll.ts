import { useCallback, useRef } from 'react'
import { ROW_HEIGHT, GRID_ROW_HEIGHT } from '../constants'
import { useDragSelectStore } from '../../../../stores/drag-select-store'
import { floatingVideoPreviewController } from '@pro/perf/floating-video-preview'

interface UseFileListScrollProps {
  items: any[]
  hasMore?: boolean
  onLoadMore?: () => void
  containerSize: { width: number; height: number }
  viewMode?: string
  currentPath?: string
  /** 来自 FileListLayoutMath 的当前真实行高（list / search-list） */
  rowHeight?: number
  /** 来自 FileListLayoutMath 的当前 Grid 列数 */
  gridColumnCount?: number
  /** 来自 FileListLayoutMath 的当前 Grid 行高 */
  gridRowHeight?: number
  /** 拖拽框选激活期间列表滚动时同步重算选区（由 useFileListSelection 提供） */
  onDragScroll?: (scrollTop: number) => void
}

export const useFileListScroll = ({
  items,
  hasMore,
  onLoadMore,
  containerSize,
  rowHeight = ROW_HEIGHT,
  gridColumnCount = 1,
  gridRowHeight = GRID_ROW_HEIGHT,
  onDragScroll
}: UseFileListScrollProps) => {
  // 使用 Ref 承载高频滚动偏移，彻底避免滚动每帧触发 FileList 整树 React Commit
  const scrollOffsetRef = useRef(0)

  const latestRef = useRef({
    itemsLength: items.length,
    hasMore,
    onLoadMore,
    containerSize,
    rowHeight,
    gridColumnCount,
    gridRowHeight,
    onDragScroll
  })
  latestRef.current = {
    itemsLength: items.length,
    hasMore,
    onLoadMore,
    containerSize,
    rowHeight,
    gridColumnCount,
    gridRowHeight,
    onDragScroll
  }

  const getScrollOffset = useCallback(() => scrollOffsetRef.current, [])

  const setScrollOffset = useCallback((offset: number) => {
    scrollOffsetRef.current = Number.isFinite(offset) ? offset : 0
  }, [])

  const handleScroll = useCallback((params: any) => {
    let offset = 0
    let targetEl: HTMLElement | null = null
    if (params) {
      if (typeof params === 'number') {
        offset = params
      } else {
        // 独立提取真实滚动 DOM 元素，避免 scrollTop/scrollOffset 提前命中导致 targetEl 被短路置空
        if (params.scrollElement instanceof HTMLElement || params.scrollElement?.scrollHeight !== undefined) {
          targetEl = params.scrollElement
        } else if (params.currentTarget && params.currentTarget.scrollTop !== undefined) {
          targetEl = params.currentTarget
        } else if (params.target && params.target.scrollTop !== undefined) {
          targetEl = params.target
        }

        if (params.scrollOffset !== undefined) offset = Number(params.scrollOffset)
        else if (params.scrollTop !== undefined) offset = Number(params.scrollTop)
        else if (targetEl && typeof targetEl.scrollTop === 'number') {
          offset = Number(targetEl.scrollTop)
        }
      }
    }
    if (isNaN(offset)) offset = 0
    scrollOffsetRef.current = offset
    // 列表滚动时立即关闭悬停视频浮层，防止覆盖错位并即时释放文件句柄
    floatingVideoPreviewController.hide()

    const {
      hasMore: curHasMore,
      onLoadMore: curOnLoadMore,
      itemsLength,
      containerSize: curSize,
      rowHeight: curRowHeight,
      onDragScroll: curOnDragScroll
    } = latestRef.current

    // 仅在拖拽框选激活时同步通知选区重算与 SelectionBox 更新
    if (useDragSelectStore.getState().isDragging) {
      curOnDragScroll?.(offset)
    }

    if (!curHasMore || !curOnLoadMore) return

    // 如果有真实 DOM 元素，基于真实可滚动高度精准检测触底
    if (targetEl && targetEl.scrollHeight > 0) {
      const remaining = targetEl.scrollHeight - targetEl.scrollTop - targetEl.clientHeight
      if (remaining < 350) {
        curOnLoadMore()
        return
      }
    }

    const totalHeight = itemsLength * Math.max(1, curRowHeight)
    if (offset + curSize.height >= totalHeight - 300) {
      curOnLoadMore()
    }
  }, [])

  const handleGridScroll = useCallback((params: any) => {
    let offset = 0
    let targetEl: HTMLElement | null = null
    if (params) {
      if (typeof params === 'number') {
        offset = params
      } else {
        // 独立提取真实滚动 DOM 元素，确保真实 DOM 精准触底检测与数学兜底双路径均生效
        if (params.scrollElement instanceof HTMLElement || params.scrollElement?.scrollHeight !== undefined) {
          targetEl = params.scrollElement
        } else if (params.currentTarget && params.currentTarget.scrollTop !== undefined) {
          targetEl = params.currentTarget
        } else if (params.target && params.target.scrollTop !== undefined) {
          targetEl = params.target
        }

        if (params.scrollTop !== undefined) offset = Number(params.scrollTop)
        else if (params.scrollOffset !== undefined) offset = Number(params.scrollOffset)
        else if (targetEl && typeof targetEl.scrollTop === 'number') {
          offset = Number(targetEl.scrollTop)
        }
      }
    }
    if (isNaN(offset)) offset = 0
    scrollOffsetRef.current = offset
    // 列表滚动时立即关闭悬停视频浮层，防止覆盖错位并即时释放文件句柄
    floatingVideoPreviewController.hide()

    const {
      hasMore: curHasMore,
      onLoadMore: curOnLoadMore,
      itemsLength,
      containerSize: curSize,
      gridColumnCount: curColumnCount,
      gridRowHeight: curGridRowHeight,
      onDragScroll: curOnDragScroll
    } = latestRef.current

    if (useDragSelectStore.getState().isDragging) {
      curOnDragScroll?.(offset)
    }

    if (!curHasMore || !curOnLoadMore) return

    if (targetEl && targetEl.scrollHeight > 0) {
      const remaining = targetEl.scrollHeight - targetEl.scrollTop - targetEl.clientHeight
      if (remaining < 350) {
        curOnLoadMore()
        return
      }
    }

    const columnCount = Math.max(1, curColumnCount)
    const totalRows = Math.ceil(itemsLength / columnCount)
    const totalHeight = totalRows * Math.max(1, curGridRowHeight)
    if (offset + curSize.height >= totalHeight - 400) {
      curOnLoadMore()
    }
  }, [])

  return {
    scrollOffsetRef,
    getScrollOffset,
    setScrollOffset,
    handleScroll,
    handleGridScroll
  }
}
