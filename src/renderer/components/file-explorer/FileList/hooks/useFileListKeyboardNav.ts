import { useCallback, useEffect, useRef } from 'react'
import { LogCategory, logger } from '@firefly/shared'
import { DirectoryItem } from '@firefly/types'
import {
  computeGridLayout,
  computeListRowHeight,
  computeSearchListRowHeight,
  computeWaterfallLayout,
  type RowLayout
} from '@pro/perf/file-list-layout-math'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { GRID_MIN_COLUMN_WIDTH } from '../constants'
import { SEARCH_LIST_ROW_HEIGHT } from '../components/SearchListCard'
import { FileType } from '../types'
import {
  ensurePreviewPanelOpen,
  openFileExternally,
  resolveFilePreviewTarget
} from './useFileItemActions'

/** Type-ahead 键盘连打缓冲区超时（ms） */
const TYPE_AHEAD_RESET_MS = 500
/** 拼音首字母缓存上限，防止极端目录内存增长 */
const PINYIN_CACHE_MAX = 5000

type PinyinFn = (
  text: string,
  options?: { pattern?: 'first'; toneType?: 'none'; type?: 'string' }
) => string

let cachedPinyinFn: PinyinFn | null = null
let pinyinLoadPromise: Promise<PinyinFn> | null = null
let pinyinImporter: () => Promise<{ pinyin: PinyinFn }> = () =>
  import('pinyin-pro') as Promise<{ pinyin: PinyinFn }>

function isAsciiChar(ch: string): boolean {
  return ch.length > 0 && ch.charCodeAt(0) <= 0x7f
}

/**
 * 按需动态加载 pinyin-pro 并做模块级 Promise 缓存：
 * - 加载成功缓存函数引用，后续同步命中；
 * - 加载失败清除 Promise 缓存并记录 warn，允许下次按键重试。
 */
export function loadPinyinFn(): Promise<PinyinFn> {
  if (cachedPinyinFn) {
    return Promise.resolve(cachedPinyinFn)
  }
  if (!pinyinLoadPromise) {
    pinyinLoadPromise = pinyinImporter()
      .then(mod => {
        cachedPinyinFn = mod.pinyin
        return mod.pinyin
      })
      .catch(err => {
        pinyinLoadPromise = null
        logger.warn(LogCategory.RENDERER, '[useFileListKeyboardNav] 动态加载 pinyin-pro 失败:', err)
        throw err
      })
  }
  return pinyinLoadPromise
}

/** 仅供单测注入/重置动态加载器状态 */
export function __setPinyinLoaderForTest(importer?: () => Promise<{ pinyin: PinyinFn }>): void {
  cachedPinyinFn = null
  pinyinLoadPromise = null
  pinyinImporter = importer ?? (() => import('pinyin-pro') as Promise<{ pinyin: PinyinFn }>)
}

/** 在分栏模式下，用所选文件触发预览 */
export function tryTriggerSplitPreview(item: FileType | DirectoryItem, pageId?: string): void {
  const state = usePreviewOverlayStore.getState()
  if (!pageId) return
  const pageMode = state.pageStates[pageId]?.mode ?? 'split'
  if (pageMode === 'closed') return
  const { displayName, ext, currentTime, highlightRange } = resolveFilePreviewTarget(
    item as FileType
  )
  state.openPreview(item.path || '', displayName || item.name, ext, pageId, {
    currentTime,
    highlightRange
  })
}

export interface FileListKeyboardNavPropsRef {
  items: (FileType | DirectoryItem)[]
  viewMode: string
  getLatestSelectedFiles: () => FileType[]
  onBack?: () => void
  onUp?: () => void
  onForward?: () => void
  onDirectoryChange?: (path: string) => void
  onFileDoubleClick?: (file: FileType) => void
  gridCardWidth: number
  gridShowFullFileName: boolean
  rowLayout?: RowLayout
}

export interface UseFileListKeyboardNavParams {
  propsRef: React.MutableRefObject<FileListKeyboardNavPropsRef>
  activeItem?: FileType | DirectoryItem | null
  containerSize: { width: number; height: number }
  pageId?: string
  pathToIndexMap?: Map<string, number>
  lastSelectedIndexRef: React.MutableRefObject<number | null>
  isPathEqual: (p1: string, p2: string) => boolean
  normalizeForCache: (path: string) => string
  emitSelection: (
    files: (FileType | DirectoryItem | string)[],
    isFromCheckbox?: boolean,
    isAllSelected?: boolean
  ) => void
  scrollToIndex: (index: number) => void
}

/**
 * FileList 键盘导航与快捷键 Hook（从 useFileListSelection 拆分）：
 * 承载 Ctrl/Cmd+A、Backspace/Alt+方向导航、Space QuickLook、Enter 打开、
 * 方向键 / Home / End / PageUp / PageDown（含 Shift 扩选）与拼音 Type-ahead 定位。
 */
export function useFileListKeyboardNav({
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
}: UseFileListKeyboardNavParams) {
  const typeAheadBufferRef = useRef('')
  const typeAheadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pinyinCacheRef = useRef<Map<string, string>>(new Map())
  const pendingNonAsciiCharRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  const getPinyinInitials = useCallback((text: string, pinyinFn: PinyinFn | null): string => {
    if (!text || !pinyinFn) return ''
    const cached = pinyinCacheRef.current.get(text)
    if (cached !== undefined) return cached
    let initials = ''
    try {
      initials = pinyinFn(text, { pattern: 'first', toneType: 'none', type: 'string' })
        .replace(/\s+/g, '')
        .toLowerCase()
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[useFileListKeyboardNav] pinyin 转换失败:', err)
      initials = text.toLowerCase()
    }
    if (pinyinCacheRef.current.size >= PINYIN_CACHE_MAX) {
      pinyinCacheRef.current.clear()
    }
    pinyinCacheRef.current.set(text, initials)
    return initials
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingNonAsciiCharRef.current = null
      if (typeAheadTimerRef.current) {
        clearTimeout(typeAheadTimerRef.current)
        typeAheadTimerRef.current = null
      }
    }
  }, [])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (['INPUT', 'TEXTAREA'].includes(target.tagName) || target.isContentEditable) return

      const {
        items: currentItems,
        viewMode: currentViewMode,
        onBack: currentOnBack,
        onUp: currentOnUp,
        onForward: currentOnForward,
        onDirectoryChange: currentOnDirectoryChange,
        onFileDoubleClick: currentOnFileDoubleClick,
        gridCardWidth: currentCardWidth,
        gridShowFullFileName: currentShowFullFileName,
        getLatestSelectedFiles
      } = propsRef.current

      const resolveActiveIndex = (): number => {
        if (!activeItem?.path) return -1
        if (pathToIndexMap) {
          const mapped = pathToIndexMap.get(normalizeForCache(activeItem.path))
          if (mapped !== undefined) return mapped
        }
        return currentItems.findIndex(item => item.path && isPathEqual(item.path, activeItem.path))
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        // Ctrl+A 仅作用于当前已加载项，并与既有多页选中项合并，避免覆盖其它页选择
        const currentSelected = getLatestSelectedFiles()
        const selectedKeys = new Set(
          currentSelected.map(f => (f?.path ? normalizeForCache(f.path) : ''))
        )
        const merged = [...currentSelected]
        for (const item of currentItems) {
          if (!item.path) continue
          const key = normalizeForCache(item.path)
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
      // Spec §4.1 边界契约：目录或 pageId 缺失（回退 activePageId 仍为空）时安全跳过不抛错
      if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        const activeIndex = resolveActiveIndex()
        const targetItem = activeIndex >= 0 ? currentItems[activeIndex] : currentItems[0]
        if (!targetItem?.path) return
        const isDir = 'isDirectory' in targetItem && Boolean(targetItem.isDirectory)
        if (isDir) return

        const previewState = usePreviewOverlayStore.getState()
        const effectivePageId = pageId || previewState.activePageId
        if (!effectivePageId) return

        const { displayName, ext, currentTime, highlightRange } = resolveFilePreviewTarget(
          targetItem as FileType
        )
        previewState.toggleQuickLook(
          {
            filePath: targetItem.path,
            fileName: displayName,
            extension: ext,
            currentTime,
            highlightRange
          },
          effectivePageId
        )
        return
      }

      // Enter: 进入目录或打开文件（复用 useFileItemActions 统一预览路由与外部打开）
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
        const { displayName, ext, routeType, currentTime, highlightRange } =
          resolveFilePreviewTarget(targetItem as FileType)
        if (routeType !== 'unsupported') {
          const previewState = usePreviewOverlayStore.getState()
          const effectivePageId = pageId || previewState.activePageId
          if (!effectivePageId) return
          previewState.openPreview(targetItem.path, displayName, ext, effectivePageId, {
            currentTime,
            highlightRange
          })
          if (usePreviewOverlayStore.getState().previewMode !== 'fullscreen') {
            ensurePreviewPanelOpen(effectivePageId)
          }
        } else {
          void openFileExternally(targetItem.path)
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
        const currentRowLayout =
          currentViewMode !== 'waterfall' ? propsRef.current.rowLayout : undefined
        const isVisibleItem = (idx: number): boolean =>
          idx >= 0 &&
          idx < currentItems.length &&
          (!currentRowLayout || currentRowLayout.itemToRow(idx) >= 0)
        const findNearestVisible = (from: number, step: 1 | -1): number => {
          const clamped = Math.max(0, Math.min(currentItems.length - 1, from))
          for (let i = clamped; i >= 0 && i < currentItems.length; i += step) {
            if (isVisibleItem(i)) return i
          }
          for (let i = clamped; i >= 0 && i < currentItems.length; i -= step) {
            if (isVisibleItem(i)) return i
          }
          return -1
        }

        let nextIndex = activeIndex

        if (activeIndex === -1) {
          nextIndex =
            e.key === 'End'
              ? findNearestVisible(currentItems.length - 1, -1)
              : findNearestVisible(0, 1)
        } else if (e.key === 'Home') {
          nextIndex = findNearestVisible(0, 1)
        } else if (e.key === 'End') {
          nextIndex = findNearestVisible(currentItems.length - 1, -1)
        } else if (e.key === 'PageUp') {
          nextIndex = findNearestVisible(Math.max(0, activeIndex - pageStep), -1)
        } else if (e.key === 'PageDown') {
          nextIndex = findNearestVisible(
            Math.min(currentItems.length - 1, activeIndex + pageStep),
            1
          )
        } else if (isGridOrWaterfall) {
          if (currentRowLayout && currentViewMode === 'grid') {
            const curRow = currentRowLayout.itemToRow(activeIndex)
            const curCol = currentRowLayout.itemToColumn(activeIndex)
            if (e.key === 'ArrowLeft') {
              nextIndex = findNearestVisible(Math.max(0, activeIndex - 1), -1)
            } else if (e.key === 'ArrowRight') {
              nextIndex = findNearestVisible(Math.min(currentItems.length - 1, activeIndex + 1), 1)
            } else if (curRow >= 0 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
              const dir = e.key === 'ArrowUp' ? -1 : 1
              let targetRow = curRow + dir
              while (
                targetRow >= 0 &&
                targetRow < currentRowLayout.rowCount &&
                currentRowLayout.rowKind(targetRow) !== 'items'
              ) {
                targetRow += dir
              }
              if (targetRow >= 0 && targetRow < currentRowLayout.rowCount) {
                let candidate = currentRowLayout.rowToItem(targetRow, Math.max(0, curCol))
                if (candidate < 0) {
                  for (let c = columnCount - 1; c >= 0; c--) {
                    candidate = currentRowLayout.rowToItem(targetRow, c)
                    if (candidate >= 0) break
                  }
                }
                nextIndex = candidate >= 0 ? candidate : activeIndex
              }
            }
          } else {
            const r = Math.floor(activeIndex / columnCount)
            const c = activeIndex % columnCount
            if (e.key === 'ArrowLeft') {
              nextIndex = Math.max(0, activeIndex - 1)
            } else if (e.key === 'ArrowRight') {
              nextIndex = Math.min(currentItems.length - 1, activeIndex + 1)
            } else if (e.key === 'ArrowUp') {
              nextIndex = r > 0 ? (r - 1) * columnCount + c : activeIndex
            } else if (e.key === 'ArrowDown') {
              const candidate = (r + 1) * columnCount + c
              nextIndex = candidate < currentItems.length ? candidate : activeIndex
            }
          }
        } else {
          if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            nextIndex = findNearestVisible(Math.max(0, activeIndex - 1), -1)
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            nextIndex = findNearestVisible(Math.min(currentItems.length - 1, activeIndex + 1), 1)
          }
        }

        const nextItem = nextIndex >= 0 ? currentItems[nextIndex] : undefined
        if (!nextItem) return

        if (e.shiftKey) {
          const anchor = lastSelectedIndexRef.current ?? (activeIndex >= 0 ? activeIndex : 0)
          if (lastSelectedIndexRef.current === null) {
            lastSelectedIndexRef.current = anchor
          }
          const start = Math.min(anchor, nextIndex)
          const end = Math.max(anchor, nextIndex)
          const rangeItems: (FileType | DirectoryItem)[] = []
          for (let idx = start; idx <= end; idx++) {
            if (!isVisibleItem(idx)) continue
            const candidate = currentItems[idx]
            if (candidate) rangeItems.push(candidate)
          }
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

      // Type-ahead（500ms 连打缓冲 + 首次非 ASCII 按键按需动态加载 pinyin-pro，不阻塞 ASCII 按键）
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && e.key !== ' ') {
        const char = e.key.toLowerCase()
        const runTypeAheadMatch = (
          query: string,
          pinyinFn: PinyinFn | null,
          itemsToSearch: (FileType | DirectoryItem)[]
        ): boolean => {
          if (itemsToSearch.length === 0) return false
          const activeIndex = resolveActiveIndex()
          const startIdx =
            query.length === 1 && activeIndex >= 0
              ? (activeIndex + 1) % itemsToSearch.length
              : Math.max(0, activeIndex)

          const queryInitials =
            pinyinFn && !isAsciiChar(query) ? getPinyinInitials(query, pinyinFn) : ''
          let matchedIndex = -1
          for (let offset = 0; offset < itemsToSearch.length; offset++) {
            const idx = (startIdx + offset) % itemsToSearch.length
            const candidate = itemsToSearch[idx]
            if (!candidate) continue
            const rawName = (candidate.name || '').toLowerCase()
            const smartName = ((candidate as any).smartName || '').toLowerCase()
            const nameInitials = pinyinFn ? getPinyinInitials(candidate.name || '', pinyinFn) : ''
            const smartInitials =
              pinyinFn && (candidate as any).smartName
                ? getPinyinInitials((candidate as any).smartName, pinyinFn)
                : ''
            if (
              rawName.startsWith(query) ||
              (smartName && smartName.startsWith(query)) ||
              (nameInitials && nameInitials.startsWith(query)) ||
              (smartInitials && smartInitials.startsWith(query)) ||
              (queryInitials &&
                ((nameInitials && nameInitials.startsWith(queryInitials)) ||
                  (smartInitials && smartInitials.startsWith(queryInitials))))
            ) {
              matchedIndex = idx
              break
            }
          }

          if (matchedIndex !== -1) {
            const matchedItem = itemsToSearch[matchedIndex]
            emitSelection([matchedItem], false)
            lastSelectedIndexRef.current = matchedIndex
            scrollToIndex(matchedIndex)
            tryTriggerSplitPreview(matchedItem, pageId)
            return true
          }
          return false
        }

        // 非 ASCII 按键且 pinyin-pro 尚未就绪：暂存首个非 ASCII 按键，异步加载后重放，不阻塞后续 ASCII 按键
        if (!isAsciiChar(char) && !cachedPinyinFn) {
          if (pendingNonAsciiCharRef.current === null) {
            pendingNonAsciiCharRef.current = char
          }
          void loadPinyinFn()
            .then(fn => {
              if (!mountedRef.current) return
              const pending = pendingNonAsciiCharRef.current
              pendingNonAsciiCharRef.current = null
              if (pending) {
                runTypeAheadMatch(pending, fn, propsRef.current.items)
              }
            })
            .catch(() => {
              pendingNonAsciiCharRef.current = null
            })
          return
        }

        typeAheadBufferRef.current += char
        if (typeAheadTimerRef.current) {
          clearTimeout(typeAheadTimerRef.current)
        }
        typeAheadTimerRef.current = setTimeout(() => {
          typeAheadBufferRef.current = ''
          typeAheadTimerRef.current = null
        }, TYPE_AHEAD_RESET_MS)

        const matched = runTypeAheadMatch(typeAheadBufferRef.current, cachedPinyinFn, currentItems)
        if (matched) {
          e.preventDefault()
        } else if (
          !cachedPinyinFn &&
          currentItems.some(
            item =>
              /[^\x00-\x7f]/.test(item?.name || '') ||
              /[^\x00-\x7f]/.test((item as any)?.smartName || '')
          )
        ) {
          // ASCII 字母未命中英文前缀且列表存在非 ASCII 项（如中文文件名）时，按需加载 pinyin-pro 并在就绪后重放
          const replayQuery = typeAheadBufferRef.current
          if (pendingNonAsciiCharRef.current === null) {
            pendingNonAsciiCharRef.current = replayQuery
          }
          void loadPinyinFn()
            .then(fn => {
              if (!mountedRef.current) return
              const pending = pendingNonAsciiCharRef.current
              pendingNonAsciiCharRef.current = null
              if (pending) {
                runTypeAheadMatch(pending, fn, propsRef.current.items)
              }
            })
            .catch(() => {
              pendingNonAsciiCharRef.current = null
            })
        }
      }
    },
    [
      propsRef,
      activeItem,
      isPathEqual,
      normalizeForCache,
      pathToIndexMap,
      scrollToIndex,
      containerSize.width,
      containerSize.height,
      pageId,
      lastSelectedIndexRef,
      getPinyinInitials,
      emitSelection
    ]
  )

  return { handleKeyDown }
}
