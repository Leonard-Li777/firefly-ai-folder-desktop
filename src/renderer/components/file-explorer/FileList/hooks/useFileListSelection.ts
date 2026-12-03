import { useCallback, useEffect, useRef } from 'react'
import { pinyin } from 'pinyin-pro'
import { LogCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { FileType } from '../types'
import { HEADER_HEIGHT, GRID_MIN_COLUMN_WIDTH, SCROLLER_SELECTOR } from '../constants'
import { SEARCH_LIST_ROW_HEIGHT } from '../components/SearchListCard'
import { DirectoryItem } from '@firefly/types'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { useDragSelectStore } from '../../../../stores/drag-select-store'
import { getPreviewRouteType, resolvePreviewExtension } from '../../../../lib/preview-utils'
import { PAGE_IDS } from '../../../../constants/page-ids'
import {
  computeGridLayout,
  computeListRowHeight,
  computeSearchListRowHeight,
  computeWaterfallLayout
} from '@pro/perf/file-list-layout-math'

/** 框选边缘自动滚动热区高度（px） */
const EDGE_SCROLL_HOTZONE_PX = 36
/** 框选边缘自动滚动单帧最大速度（px/frame） */
const EDGE_SCROLL_MAX_SPEED_PX = 18
/** Type-ahead 键盘连打缓冲区超时（ms） */
const TYPE_AHEAD_RESET_MS = 500
/** 拼音首字母缓存上限，防止极端目录内存增长 */
const PINYIN_CACHE_MAX = 5000

/** 比对两个路径 Set 是否相等，避免无变化时生成新引用触发不必要的 store 订阅重算 */
function areSetsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

// 在分栏模式下，用所选文件触发预览
function tryTriggerSplitPreview(item: FileType | DirectoryItem, pageId?: string): void {
  const state = usePreviewOverlayStore.getState()
  if (!pageId) return
  const pageMode = state.pageStates[pageId]?.mode ?? 'split'
  if (pageMode === 'closed') return
  const ext = (item as any).extension || item.path?.split('.').pop() || ''
  const targetCurrentTime = (item as any).currentTime ?? (item as any).matchedChunk?.startSec
  const targetHighlightRange =
    (item as any).highlightRange ??
    ((item as any).matchedChunk
      ? [(item as any).matchedChunk.startSec, (item as any).matchedChunk.endSec]
      : undefined)
  state.openPreview(item.path || '', item.name, ext, pageId, {
    currentTime: targetCurrentTime,
    highlightRange: targetHighlightRange
  })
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
  pathToIndexMap
}: UseFileListSelectionProps) => {
  const lastSelectedIndexRef = useRef<number | null>(null)
  const isDraggingRef = useRef(false)
  const currentMousePosRef = useRef({ x: 0, y: 0 })
  const rafRef = useRef<number | null>(null)
  const typeAheadBufferRef = useRef('')
  const typeAheadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pinyinCacheRef = useRef<Map<string, string>>(new Map())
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
    gridShowFullFileName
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
      gridShowFullFileName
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
    gridShowFullFileName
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

      if (currentViewMode === 'list' || currentViewMode === 'table' || !currentViewMode) {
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
      } else if (currentViewMode === 'search-list') {
        // 搜索列表模式：专属三行式卡片定高渲染 (88~220px，缺省 SEARCH_LIST_ROW_HEIGHT 104px)，无表头偏移
        const searchRowHeight = computeSearchListRowHeight(currentCardWidth, SEARCH_LIST_ROW_HEIGHT)
        const startIdx = Math.max(0, Math.floor(y1 / searchRowHeight))
        const endIdx = Math.min(currentItems.length - 1, Math.floor(y2 / searchRowHeight))

        for (let i = startIdx; i <= endIdx; i++) {
          const item = currentItems[i]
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
        const startRow = Math.max(0, Math.floor(y1 / rowHeight))
        const endRow = Math.min(
          Math.ceil(currentItems.length / columnCount) - 1,
          Math.floor(y2 / rowHeight)
        )
        const startCol = Math.max(0, Math.floor(adjX1 / columnWidth))
        const endCol = Math.min(columnCount - 1, Math.floor(adjX2 / columnWidth))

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
      } else if (currentViewMode === 'waterfall') {
        const containerRect = containerRef.current.getBoundingClientRect()
        const elements = containerRef.current.querySelectorAll('[data-index]')

        let currentScroll = 0
        const scrollers = containerRef.current.querySelectorAll(SCROLLER_SELECTOR)
        const scroller = Array.from(scrollers).find(
          s => s.scrollHeight > s.clientHeight
        ) as HTMLElement
        if (scroller && typeof scroller.scrollTop === 'number') {
          currentScroll = scroller.scrollTop
        }

        elements.forEach(el => {
          const rect = el.getBoundingClientRect()
          const itemLeft = rect.left - containerRect.left
          const itemTop = rect.top - containerRect.top + currentScroll
          const itemRight = itemLeft + rect.width
          const itemBottom = itemTop + rect.height

          const isOverlapping =
            x2 > itemLeft + 10 && x1 < itemRight - 10 && y2 > itemTop + 10 && y1 < itemBottom - 10

          if (isOverlapping) {
            const indexStr = el.getAttribute('data-index')
            if (indexStr) {
              const idx = parseInt(indexStr, 10)
              if (currentItems[idx] && currentItems[idx].path) {
                newlySelectedPaths.add(currentItems[idx].path)
              }
            }
          }
        })
      }
      return newlySelectedPaths
    },
    [containerSize.width, containerRef]
  )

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
        stopEdgeAutoScroll()
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
        window.removeEventListener('blur', handleWindowBlur)

        if (originalUserSelect !== null) {
          document.body.style.userSelect = originalUserSelect
        }
        containerRef.current?.classList.remove('is-drag-selecting')

        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }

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

      const handleWindowBlur = () => {
        stopEdgeAutoScroll()
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
        window.removeEventListener('blur', handleWindowBlur)
        if (originalUserSelect !== null) {
          document.body.style.userSelect = originalUserSelect
        }
        containerRef.current?.classList.remove('is-drag-selecting')
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
        if (isDraggingRef.current) {
          useDragSelectStore.getState().endDrag()
          isDraggingRef.current = false
        }
      }

      window.addEventListener('mousemove', handleMouseMove)
      window.addEventListener('mouseup', handleMouseUp)
      window.addEventListener('blur', handleWindowBlur)
    },
    [calculateDragSelection, containerSize.width, containerRef, isPathEqual, emitSelection]
  )

  const handleItemClick = useCallback(
    (index: number, e: React.MouseEvent) => {
      if (isDraggingRef.current) return

      const {
        items: currentItems,
        onFileSelect: currentOnFileSelect,
        getLatestSelectedFiles: getCurrentSelection
      } = propsRef.current
      const item = currentItems[index]
      if (!item) return

      const isCtrlOrMeta = e.ctrlKey || e.metaKey
      const isShift = e.shiftKey

      if (isShift && lastSelectedIndexRef.current !== null) {
        const start = Math.min(lastSelectedIndexRef.current, index)
        const end = Math.max(lastSelectedIndexRef.current, index)
        const rangeItems = currentItems.slice(start, end + 1)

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
      if (containerRef.current) {
        const el = containerRef.current.querySelector(`[data-index="${index}"]`)
        if (el) {
          el.scrollIntoView({ block: 'nearest' })
          return
        }
      }

      if (!listRef?.current) return
      try {
        if (viewMode === 'grid') {
          const { columnCount } = computeGridLayout(
            containerSize.width,
            gridCardWidth,
            gridShowFullFileName,
            GRID_MIN_COLUMN_WIDTH
          )
          const rowIndex = Math.floor(index / columnCount)
          const columnIndex = index % columnCount
          if (typeof listRef.current.scrollToItem === 'function') {
            listRef.current.scrollToItem({ columnIndex, rowIndex })
          }
        } else {
          if (typeof listRef.current.scrollToItem === 'function') {
            listRef.current.scrollToItem(index)
          }
        }
      } catch (err) {
        logger.warn(LogCategory.RENDERER, '[useFileListSelection] scrollToIndex 失败:', err)
      }
    },
    [listRef, viewMode, containerSize.width, containerRef]
  )

  const getPinyinInitials = useCallback((text: string): string => {
    if (!text) return ''
    const cache = pinyinCacheRef.current
    const cached = cache.get(text)
    if (cached !== undefined) return cached
    let initials = ''
    try {
      initials = pinyin(text, { pattern: 'first', toneType: 'none', type: 'string' })
        .replace(/\s+/g, '')
        .toLowerCase()
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[useFileListSelection] pinyin 转换失败:', err)
      initials = text.toLowerCase()
    }
    if (cache.size >= PINYIN_CACHE_MAX) {
      cache.clear()
    }
    cache.set(text, initials)
    return initials
  }, [])

  useEffect(() => {
    return () => {
      if (typeAheadTimerRef.current) {
        clearTimeout(typeAheadTimerRef.current)
        typeAheadTimerRef.current = null
      }
    }
  }, [])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const {
        items: currentItems,
        onBack: currentOnBack,
        onUp: currentOnUp,
        onForward: currentOnForward,
        onDirectoryChange: currentOnDirectoryChange,
        onFileDoubleClick: currentOnFileDoubleClick,
        viewMode: currentViewMode,
        gridCardWidth: currentCardWidth,
        gridShowFullFileName: currentShowFullFileName
      } = propsRef.current
      const target = e.target as HTMLElement
      const isInput =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable

      if (isInput) return

      const resolveActiveIndex = () => {
        if (!activeItem?.path) return -1
        if (pathToIndexMap) {
          const mapped = pathToIndexMap.get(normalizeForCache(activeItem.path))
          if (mapped !== undefined) return mapped
        }
        return currentItems.findIndex(item => isPathEqual(item.path, activeItem.path))
      }

      if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        // Ctrl+A 仅作用于当前已加载项，并与既有多页选中项合并，避免覆盖其它页选择
        const normalize =
          window.electronAPI?.utils?.normalizeForCache ||
          ((p: string) => p.toLowerCase().replace(/[\\/]+$/, ''))
        const currentSelected = getLatestSelectedFiles()
        const selectedKeys = new Set(currentSelected.map(f => (f?.path ? normalize(f.path) : '')))
        const merged = [...currentSelected]
        for (const item of currentItems) {
          if (!item.path) continue
          const key = normalize(item.path)
          if (!selectedKeys.has(key)) {
            merged.push(item as FileType)
            selectedKeys.add(key)
          }
        }
        emitSelection(merged, true, true)
        return
      }

      if (e.key === 'Escape') {
        const previewState = usePreviewOverlayStore.getState()
        if (previewState.isQuickLookActive) {
          e.preventDefault()
          previewState.closePreview(pageId || previewState.activePageId || undefined)
          return
        }
        emitSelection([], true, false)
        return
      }

      if (e.key === 'Backspace') {
        e.preventDefault()
        currentOnBack?.()
        return
      }

      if (e.altKey) {
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          currentOnUp?.()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          currentOnBack?.()
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          currentOnForward?.()
        }
        return
      }

      if (currentItems.length === 0) return

      // Space: 全局单实例 QuickLook 快速预览（纯内存态，不污染持久化 mode）
      if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        const activeIndex = resolveActiveIndex()
        const targetItem = activeIndex >= 0 ? currentItems[activeIndex] : currentItems[0]
        if (!targetItem?.path) return
        const isDir = 'isDirectory' in targetItem && Boolean(targetItem.isDirectory)
        if (isDir) return

        const ext = resolvePreviewExtension({
          filePath: targetItem.path,
          extension: (targetItem as any).extension,
          fileName: (targetItem as any).smartName || targetItem.name || ''
        })
        const previewState = usePreviewOverlayStore.getState()
        const effectivePageId = pageId || previewState.activePageId || PAGE_IDS.REAL_DIRECTORY
        const targetCurrentTime =
          (targetItem as any).currentTime ?? (targetItem as any).matchedChunk?.startSec
        const targetHighlightRange =
          (targetItem as any).highlightRange ??
          ((targetItem as any).matchedChunk
            ? [(targetItem as any).matchedChunk.startSec, (targetItem as any).matchedChunk.endSec]
            : undefined)
        previewState.toggleQuickLook(
          {
            filePath: targetItem.path,
            fileName: (targetItem as any).smartName || targetItem.name || '',
            extension: ext,
            currentTime: targetCurrentTime,
            highlightRange: targetHighlightRange
          },
          effectivePageId
        )
        return
      }

      // Enter: 进入目录或打开文件
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        const activeIndex = resolveActiveIndex()
        const targetItem = activeIndex >= 0 ? currentItems[activeIndex] : activeItem
        if (!targetItem?.path) return
        const isDir = 'isDirectory' in targetItem && Boolean(targetItem.isDirectory)
        if (isDir) {
          currentOnDirectoryChange?.(targetItem.path)
          return
        }
        if (typeof currentOnFileDoubleClick === 'function') {
          currentOnFileDoubleClick(targetItem as FileType)
          return
        }
        const ext = resolvePreviewExtension({
          filePath: targetItem.path,
          extension: (targetItem as any).extension,
          fileName: (targetItem as any).smartName || targetItem.name || ''
        })
        const routeType = getPreviewRouteType(ext)
        if (routeType !== 'unsupported') {
          const previewState = usePreviewOverlayStore.getState()
          const effectivePageId = pageId || previewState.activePageId || PAGE_IDS.REAL_DIRECTORY
          previewState.openPreview(
            targetItem.path,
            (targetItem as any).smartName || targetItem.name || '',
            ext,
            effectivePageId,
            {
              currentTime:
                (targetItem as any).currentTime ?? (targetItem as any).matchedChunk?.startSec,
              highlightRange:
                (targetItem as any).highlightRange ??
                ((targetItem as any).matchedChunk
                  ? [
                      (targetItem as any).matchedChunk.startSec,
                      (targetItem as any).matchedChunk.endSec
                    ]
                  : undefined)
            }
          )
        } else {
          window.electronAPI?.utils?.openFileWithDefaultApp(targetItem.path).catch((err: Error) => {
            logger.error(LogCategory.RENDERER, '打开文件失败:', err)
            toast.error(t('打开文件失败'))
          })
        }
        return
      }

      // 方向键 / Home / End / PageUp / PageDown（支持 Shift 连续扩展选区，Grid 边界禁止循环回绕）
      const isNavKey =
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown'

      if (isNavKey) {
        e.preventDefault()
        const activeIndex = resolveActiveIndex()
        const isGridOrWaterfall = currentViewMode === 'grid' || currentViewMode === 'waterfall'

        let columnCount = 1
        let rowHeight = computeListRowHeight(currentCardWidth)
        if (currentViewMode === 'grid') {
          const metrics = computeGridLayout(
            containerSize.width,
            currentCardWidth,
            currentShowFullFileName,
            GRID_MIN_COLUMN_WIDTH
          )
          columnCount = metrics.columnCount
          rowHeight = metrics.rowHeight
        } else if (currentViewMode === 'waterfall') {
          columnCount = computeWaterfallLayout(containerSize.width, currentCardWidth).columnCount
          rowHeight = Math.max(120, currentCardWidth)
        } else if (currentViewMode === 'search-list') {
          rowHeight = computeSearchListRowHeight(currentCardWidth, SEARCH_LIST_ROW_HEIGHT)
        }

        const visibleRows = Math.max(
          1,
          Math.floor((containerSize.height || rowHeight * 5) / rowHeight)
        )
        const pageStep = visibleRows * columnCount

        let nextIndex = activeIndex

        if (activeIndex === -1) {
          nextIndex = e.key === 'End' ? currentItems.length - 1 : 0
        } else if (e.key === 'Home') {
          nextIndex = 0
        } else if (e.key === 'End') {
          nextIndex = currentItems.length - 1
        } else if (e.key === 'PageUp') {
          nextIndex = Math.max(0, activeIndex - pageStep)
        } else if (e.key === 'PageDown') {
          nextIndex = Math.min(currentItems.length - 1, activeIndex + pageStep)
        } else if (isGridOrWaterfall) {
          const r = Math.floor(activeIndex / columnCount)
          const c = activeIndex % columnCount
          if (e.key === 'ArrowLeft') {
            nextIndex = Math.max(0, activeIndex - 1)
          } else if (e.key === 'ArrowRight') {
            nextIndex = Math.min(currentItems.length - 1, activeIndex + 1)
          } else if (e.key === 'ArrowUp') {
            // 顶部边界禁止回绕至最后一行
            nextIndex = r > 0 ? (r - 1) * columnCount + c : activeIndex
          } else if (e.key === 'ArrowDown') {
            const candidate = (r + 1) * columnCount + c
            nextIndex = candidate < currentItems.length ? candidate : activeIndex
          }
        } else {
          if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            nextIndex = Math.max(0, activeIndex - 1)
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            nextIndex = Math.min(currentItems.length - 1, activeIndex + 1)
          }
        }

        const nextItem = currentItems[nextIndex]
        if (!nextItem) return

        if (e.shiftKey) {
          const anchor = lastSelectedIndexRef.current ?? (activeIndex >= 0 ? activeIndex : 0)
          if (lastSelectedIndexRef.current === null) {
            lastSelectedIndexRef.current = anchor
          }
          const start = Math.min(anchor, nextIndex)
          const end = Math.max(anchor, nextIndex)
          const rangeItems = currentItems.slice(start, end + 1)
          emitSelection(rangeItems, true)
          scrollToIndex(nextIndex)
        } else {
          emitSelection([nextItem], false)
          lastSelectedIndexRef.current = nextIndex
          scrollToIndex(nextIndex)
          tryTriggerSplitPreview(nextItem, pageId)
        }
        return
      }

      // Type-ahead（500ms 连打缓冲 + pinyin-pro 拼音首字母惰性匹配）
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && e.key !== ' ') {
        const char = e.key.toLowerCase()
        typeAheadBufferRef.current += char
        if (typeAheadTimerRef.current) {
          clearTimeout(typeAheadTimerRef.current)
        }
        typeAheadTimerRef.current = setTimeout(() => {
          typeAheadBufferRef.current = ''
          typeAheadTimerRef.current = null
        }, TYPE_AHEAD_RESET_MS)

        const query = typeAheadBufferRef.current
        const activeIndex = resolveActiveIndex()
        const startIdx =
          query.length === 1 && activeIndex >= 0
            ? (activeIndex + 1) % currentItems.length
            : Math.max(0, activeIndex)

        let matchedIndex = -1
        for (let offset = 0; offset < currentItems.length; offset++) {
          const idx = (startIdx + offset) % currentItems.length
          const candidate = currentItems[idx]
          if (!candidate) continue
          const rawName = (candidate.name || '').toLowerCase()
          const smartName = ((candidate as any).smartName || '').toLowerCase()
          if (
            rawName.startsWith(query) ||
            (smartName && smartName.startsWith(query)) ||
            getPinyinInitials(candidate.name || '').startsWith(query) ||
            ((candidate as any).smartName &&
              getPinyinInitials((candidate as any).smartName).startsWith(query))
          ) {
            matchedIndex = idx
            break
          }
        }

        if (matchedIndex !== -1) {
          e.preventDefault()
          const matchedItem = currentItems[matchedIndex]
          emitSelection([matchedItem], false)
          lastSelectedIndexRef.current = matchedIndex
          scrollToIndex(matchedIndex)
          tryTriggerSplitPreview(matchedItem, pageId)
        }
      }
    },
    [
      activeItem,
      isPathEqual,
      normalizeForCache,
      pathToIndexMap,
      scrollToIndex,
      containerSize.width,
      containerSize.height,
      pageId,
      getPinyinInitials,
      getLatestSelectedFiles,
      emitSelection
    ]
  )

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
    isDraggingRef
  }
}
