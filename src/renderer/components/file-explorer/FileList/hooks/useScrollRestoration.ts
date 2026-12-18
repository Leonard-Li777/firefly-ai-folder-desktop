import { useCallback, useEffect, useRef } from 'react'
import { LogCategory, logger } from '@firefly/shared'
import { SCROLLER_SELECTOR } from '../constants'
import { FileListViewMode } from '../types'

const MAX_LRU_ENTRIES = 50

export interface ScrollSnapshot {
  scrollTop: number
  activePath: string | null
}

interface UseScrollRestorationParams {
  currentPath: string
  viewMode: FileListViewMode
  sortBy?: string
  sortOrder?: string
  navigationTrigger?: 'push' | 'pop'
  activeItemPath?: string | null
  pathToIndexMap: Map<string, number>
  columnCount: number
  normalizeForCache: (path: string) => string
  getScrollOffset: () => number
  setScrollOffset: (offset: number) => void
  listRef: React.RefObject<any>
  containerRef: React.RefObject<HTMLDivElement | null>
}

/**
 * 单一滚动恢复状态机（LRU 上限 50 路径）：
 * - 同路径下 effectiveItems 增量追加（分页/流式搜索 Phase 2-3）严禁重置滚动位置；
 * - currentPath 切换：离开旧路径时写入 LRU，进入新路径时 pop 恢复历史 scrollTop、push 归零；
 * - sortBy / sortOrder / viewMode 变更：有 activeItem 优先滚至焦点项，否则归零。
 */
export function useScrollRestoration({
  currentPath,
  viewMode,
  sortBy,
  sortOrder,
  navigationTrigger,
  activeItemPath,
  pathToIndexMap,
  columnCount,
  normalizeForCache,
  getScrollOffset,
  setScrollOffset,
  listRef,
  containerRef
}: UseScrollRestorationParams) {
  const lruRef = useRef<Map<string, ScrollSnapshot>>(new Map())
  const pendingTriggerRef = useRef<'push' | 'pop' | null>(null)
  const prevPathRef = useRef<string>(currentPath)
  const prevViewSortRef = useRef({ viewMode, sortBy, sortOrder })

  const latestRef = useRef({
    activeItemPath,
    pathToIndexMap,
    columnCount,
    normalizeForCache,
    getScrollOffset,
    setScrollOffset,
    navigationTrigger
  })
  latestRef.current = {
    activeItemPath,
    pathToIndexMap,
    columnCount,
    normalizeForCache,
    getScrollOffset,
    setScrollOffset,
    navigationTrigger
  }

  /** 标记下一次 currentPath 切换为回退/前进恢复语义 */
  const markNextNavigationAsPop = useCallback(() => {
    pendingTriggerRef.current = 'pop'
  }, [])

  const applyScrollTop = useCallback(
    (targetTop: number, mode: FileListViewMode) => {
      const safeTop = Math.max(0, Math.round(targetTop))
      latestRef.current.setScrollOffset(safeTop)
      try {
        const list = listRef.current
        if (list) {
          if (mode === 'grid') {
            if (typeof list.scrollTo === 'function') {
              list.scrollTo({ scrollLeft: 0, scrollTop: safeTop })
              return
            }
            if (list.element && typeof list.element.scrollTop === 'number') {
              list.element.scrollTop = safeTop
              return
            }
            if (safeTop === 0 && typeof list.scrollToCell === 'function') {
              list.scrollToCell({ columnIndex: 0, rowIndex: 0 })
              return
            }
            if (safeTop === 0 && typeof list.scrollToItem === 'function') {
              list.scrollToItem({ columnIndex: 0, rowIndex: 0 })
              return
            }
          } else {
            if (typeof list.scrollTo === 'function') {
              list.scrollTo(safeTop)
              return
            }
            if (list.element && typeof list.element.scrollTop === 'number') {
              list.element.scrollTop = safeTop
              return
            }
            if (safeTop === 0 && typeof list.scrollToRow === 'function') {
              list.scrollToRow({ index: 0, align: 'start' })
              return
            }
            if (safeTop === 0 && typeof list.scrollToItem === 'function') {
              list.scrollToItem(0)
              return
            }
          }
        }
        // react-window v2 DOM 滚动容器兜底
        const container = containerRef.current
        if (container) {
          const scrollers = container.querySelectorAll(SCROLLER_SELECTOR)
          const scroller = Array.from(scrollers).find(s => s.scrollHeight >= s.clientHeight) as
            | HTMLElement
            | undefined
          if (scroller && typeof scroller.scrollTop === 'number') {
            scroller.scrollTop = safeTop
          }
        }
      } catch (error) {
        logger.warn(LogCategory.RENDERER, '[useScrollRestoration] 恢复滚动位置失败:', error)
      }
    },
    [listRef, containerRef]
  )

  const scrollToActiveItem = useCallback(
    (mode: FileListViewMode): boolean => {
      const {
        activeItemPath: curActive,
        pathToIndexMap: map,
        normalizeForCache: norm,
        columnCount: cols
      } = latestRef.current
      if (!curActive) return false
      const idx = map.get(norm(curActive))
      if (idx === undefined || idx < 0) return false

      try {
        const list = listRef.current
        if (list) {
          if (mode === 'grid') {
            const safeCols = Math.max(1, cols)
            const columnIndex = idx % safeCols
            const rowIndex = Math.floor(idx / safeCols)
            if (typeof list.scrollToCell === 'function') {
              list.scrollToCell({ columnIndex, rowIndex, columnAlign: 'smart', rowAlign: 'smart' })
              return true
            }
            if (typeof list.scrollToItem === 'function') {
              list.scrollToItem({ columnIndex, rowIndex })
              return true
            }
          } else {
            if (typeof list.scrollToRow === 'function') {
              list.scrollToRow({ index: idx, align: 'smart' })
              return true
            }
            if (typeof list.scrollToItem === 'function') {
              list.scrollToItem(idx)
              return true
            }
          }
        }
      } catch (error) {
        logger.warn(LogCategory.RENDERER, '[useScrollRestoration] 定位焦点项失败:', error)
      }
      return false
    },
    [listRef]
  )

  // 1. 路径切换：保存旧路径快照 + 依据 push/pop 恢复或归零
  useEffect(() => {
    const prevPath = prevPathRef.current
    if (prevPath === currentPath) return

    const {
      normalizeForCache: norm,
      getScrollOffset: readOffset,
      activeItemPath: curActive,
      navigationTrigger: propTrigger
    } = latestRef.current

    // 保存离开路径的滚动快照（LRU 淘汰最久未用）
    if (prevPath) {
      const prevKey = norm(prevPath)
      const map = lruRef.current
      map.delete(prevKey)
      map.set(prevKey, {
        scrollTop: readOffset(),
        activePath: curActive ?? null
      })
      if (map.size > MAX_LRU_ENTRIES) {
        const oldestKey = map.keys().next().value
        if (oldestKey !== undefined) map.delete(oldestKey)
      }
    }

    prevPathRef.current = currentPath
    const trigger = pendingTriggerRef.current ?? propTrigger ?? 'push'
    pendingTriggerRef.current = null

    const nextKey = currentPath ? norm(currentPath) : ''
    const saved = trigger === 'pop' && nextKey ? lruRef.current.get(nextKey) : undefined
    if (saved) {
      // 刷新 LRU 热度并恢复位置
      lruRef.current.delete(nextKey)
      lruRef.current.set(nextKey, saved)
      applyScrollTop(saved.scrollTop, viewMode)
    } else {
      applyScrollTop(0, viewMode)
    }
  }, [currentPath, viewMode, applyScrollTop])

  // 2. 视图或排序切换：有焦点项优先定位焦点，否则归零（严禁依赖 effectiveItems）
  useEffect(() => {
    const prev = prevViewSortRef.current
    if (prev.viewMode === viewMode && prev.sortBy === sortBy && prev.sortOrder === sortOrder) {
      return
    }
    prevViewSortRef.current = { viewMode, sortBy, sortOrder }

    if (!scrollToActiveItem(viewMode)) {
      applyScrollTop(0, viewMode)
    }
  }, [viewMode, sortBy, sortOrder, scrollToActiveItem, applyScrollTop])

  return {
    markNextNavigationAsPop,
    scrollLruMap: lruRef
  }
}
