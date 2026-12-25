import { DEFAULT_COLUMN_WIDTHS, GRID_MIN_COLUMN_WIDTH } from './constants'
import { FileListProps, StickyGroupMode, VirtualListHandle } from './types'
import { GridCell } from './components/GridCell'
import { SEARCH_LIST_ROW_HEIGHT } from './components/SearchListCard'
import { LogCategory, logger } from '@firefly/shared'
import { getEditionPolicy } from '@shared/edition/index'
import { cn } from '../../../lib/utils'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isImageFile } from './utils'
import { formatFileSize, getFileIcon } from '../FileItem'

import { Button } from '../../ui/button'
import { Sliders } from 'lucide-react'
import { ContextMenu } from '../../common/ContextMenu'
import { SelectionBox } from './components/SelectionBox'
import { VirtualRowRenderer } from './components/VirtualRowRenderer'
import { VirtualMasonryView } from './components/VirtualMasonryView'
import {
  FileAdmissionNoticeBar,
  readFileAdmissionNoticeDismissed
} from './components/FileAdmissionNoticeBar'
import { FileListListHeader } from './components/FileListListHeader'
import { EmptyState } from '../../common/EmptyState'
import { Loading } from '../../common/Loading'
import { t } from '@app/languages'
import { useFileDisplaySettings } from '../../../hooks/useFileDisplaySettings'
import { useFileExplorerStore } from '../../../stores/app-store'
import { useFileListContextMenu } from './hooks/useFileListContextMenu'
import { useFileListDerivedData, useFileListItemData } from './hooks/useFileListDerivedData'
import { useFileListSmartCluster } from './hooks/useFileListSmartCluster'
import { useFileListScroll } from './hooks/useFileListScroll'
import { useFileListSelection } from './hooks/useFileListSelection'
import { useScrollRestoration } from './hooks/useScrollRestoration'
import {
  computeGridLayout,
  computeListFontSize,
  computeListRowHeight,
  computeSearchListRowHeight,
  computeSearchListWidth,
  createGroupedRowLayout,
  createUniformRowLayout,
  type GroupedRowLayout,
  type RowLayout
} from '@pro/perf/file-list-layout-math'
import { computeGroupVersion, STICKY_GROUP_HEADER_HEIGHT } from './utils/file-grouping'
import { StickyGroupHeaderRow } from './components/StickyGroupHeaderRow'
import { FloatingSelectionDock } from '@pro/perf/floating-selection-dock'
import { FloatingVideoPreviewHost } from '@pro/perf/floating-video-preview'
import type { VirtualMasonryLayout } from '@pro/perf/virtual-masonry-engine'
import { useAnalysisQueueStore } from '../../../stores/analysis-queue-store'
import { useSearchStore } from '../../../stores/search-store'
import { useSettingsStore } from '../../../stores/settings-store'
import { useTierStore } from '../../../stores/tier-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { UserTier } from '@firefly/types'
import { observeElementResize } from '../../common/SplitPane/resize-state'
import { TanStackVirtualList } from './components/TanStackVirtualList'
import { TanStackVirtualGrid } from './components/TanStackVirtualGrid'

export const FileList: React.FC<FileListProps & { onFirstRender?: () => void }> = props => {
  const {
    files,
    directories,
    selectedFiles,
    activeItem,
    onFileSelect,
    getSelectedFiles,
    onDirectoryChange,
    onFileDoubleClick,
    loading = false,
    viewMode = 'list',
    currentPath,
    showAnalysisStatus = true,
    showsmartName = false,
    swapFileNameDisplay = !getEditionPolicy().hasCapability('generative_llm'),
    gridShowFullFileName = false,
    isRealDirectory = false,
    sortBy: propSortBy,
    sortOrder: propSortOrder,
    disableClientSort = false,
    onSortChange,
    workspaceDirectoryPath,
    refreshKey,
    onLoadMore,
    hasMore,
    onBack,
    onForward,
    onUp,
    navigationTrigger,
    onFirstRender,
    selectionEnabled = true,
    pageId,
    forceShowAllFields = false,
    gridCardWidth = 200,
    groupBy: propGroupBy,
    firstItemGuideBadge
  } = props

  const [isFirstRenderComplete, setIsFirstRenderComplete] = useState(false)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  // 提示条关闭状态提升至此：提示条为 absolute 吸底，需让滚动区预留等高 padding，
  // 否则会压住底部横向滚动条；关闭后 padding 自动撤销，恢复满高。
  const [noticeDismissed, setNoticeDismissed] = useState<boolean>(() =>
    readFileAdmissionNoticeDismissed()
  )
  /** 提示条是否实际显示（真实物理目录且用户未关闭）——决定滚动区是否避让 */
  const showNoticeBar = isRealDirectory && !noticeDismissed
  const columnWidthsStorageKey = isRealDirectory
    ? 'file_list_column_widths_real'
    : 'file_list_column_widths_analyzed'
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
    try {
      const raw = localStorage.getItem(columnWidthsStorageKey)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
          return { ...DEFAULT_COLUMN_WIDTHS, ...parsed }
        }
      }
    } catch (error) {
      logger.warn(LogCategory.RENDERER, '[FileList] 读取持久化列宽失败:', error)
    }
    return { ...DEFAULT_COLUMN_WIDTHS }
  })
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<VirtualListHandle | null>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const headerOuterRef = useRef<HTMLDivElement>(null)
  const activeOuterRef = useRef<HTMLDivElement | null>(null)
  const listWrapperRef = useRef<HTMLDivElement>(null)
  const masonryLayoutRef = useRef<VirtualMasonryLayout | null>(null)

  const { isPathEqual, normalizeForCache, stripTrailingSlash, isSubPath } =
    window.electronAPI!.utils
  const { shouldShowField: rawShouldShowField, getFieldLabel } =
    useFileDisplaySettings(isRealDirectory)

  const shouldShowField = useCallback(
    (field: string) => {
      if (
        forceShowAllFields &&
        ['qualityScore', 'description', 'tags', 'author', 'language'].includes(field)
      ) {
        return true
      }
      return rawShouldShowField(field)
    },
    [forceShowAllFields, rawShouldShowField]
  )

  // Hooks 顺序铁律：zustand selector 必须无条件调用。
  // 严禁写成 `propSortBy || useFileExplorerStore(...)` 的短路形式——propSortBy 由「空」变「有值」
  // 时 selector 少调用一次，会抛 "Rendered fewer hooks than expected"，整棵 FileList 被 ErrorBoundary 重建。
  const storeSortBy = useFileExplorerStore(s => s.sortBy)
  const storeSortOrder = useFileExplorerStore(s => s.sortOrder)
  const storeGroupBy = useFileExplorerStore(s => s.groupBy)
  const sortBy = propSortBy || storeSortBy
  const sortOrder = propSortOrder || storeSortOrder
  const activeGroupBy: StickyGroupMode =
    viewMode === 'waterfall' ? 'none' : (propGroupBy ?? storeGroupBy ?? 'none')

  // Phase 3 吸顶分组折叠态（按目录或分组维度切换自动复位）
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    setCollapsedGroupIds(prev => (prev.size === 0 ? prev : new Set()))
  }, [activeGroupBy, currentPath])

  const handleToggleGroupCollapse = useCallback((groupId: string) => {
    setCollapsedGroupIds(prev => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }, [])

  // 订阅工作目录信息用于真实目录排障
  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)

  // 将高频列表行/卡片共用的搜索词、分词与会员档位收敛至 FileList 顶层一次订阅，
  // 经 itemData 透传至 HighlightTextPure / SearchListCardPure，消除单屏上百个重复 store 订阅器
  const userTier = useTierStore(s => s.tier)
  const isFreeTier = (userTier ?? UserTier.FREE) === UserTier.FREE
  const storeGlobalKeyword = useSearchStore(s => s.globalSearchKeyword)
  const storeRealKeyword = useSearchStore(s => s.realDirectoryKeyword)
  const storeAnalyzedKeyword = useSearchStore(s => s.analyzedDirectoryKeyword)
  const storeVirtualKeyword = useSearchStore(s => s.virtualDirectoryKeyword)
  const storeSearchTokens = useSearchStore(s => s.searchTokens)
  const effectiveSearchKeyword =
    storeGlobalKeyword || storeAnalyzedKeyword || storeVirtualKeyword || storeRealKeyword || ''

  const { smartClusterMap, smartClusterLoading } = useFileListSmartCluster({
    activeGroupBy,
    files,
    workspaceDirectoryPath,
    workspaceDirectories,
    currentWorkspaceDirectory,
    isPathEqual,
    isSubPath,
    normalizeForCache
  })

  const {
    items,
    groups,
    searchListItems,
    effectiveItems,
    targetWorkspace,
    hasIncludeRulesMismatch,
    columnCount,
    getAllFilesInDirectory,
    pathToIndexMap,
    selectedPathsSet,
    totalWidth,
    isAllSelected
  } = useFileListDerivedData({
    files,
    directories,
    currentPath,
    disableClientSort,
    sortBy,
    sortOrder,
    groupBy: activeGroupBy,
    smartClusterMap,
    smartClusterLoading,
    isRealDirectory,
    workspaceDirectoryPath,
    workspaceDirectories,
    currentWorkspaceDirectory,
    containerSize,
    gridCardWidth,
    viewMode,
    selectedFiles,
    selectionEnabled,
    shouldShowField,
    showAnalysisStatus,
    columnWidths,
    isPathEqual,
    normalizeForCache,
    stripTrailingSlash,
    isSubPath
  })

  const handleOpenAdmissionRules = useCallback(() => {
    const wsId = targetWorkspace?.id ?? currentWorkspaceDirectory?.id
    if (wsId != null) {
      useSettingsStore.getState().openWorkspaceSettings({
        workspaceId: wsId,
        targetTab: 'ignore_rules'
      })
    }
  }, [targetWorkspace?.id, currentWorkspaceDirectory?.id])

  const renderEmptyState = useCallback(
    (loadingText: string) => {
      if (items.length !== 0) {
        return <EmptyState icon="folder_off" title={loadingText} isLoading={true} />
      }

      if (hasIncludeRulesMismatch) {
        return (
          <EmptyState
            icon="filter_alt"
            title={t('当前没有可显示文件，是否错误设置了文件包含规则？')}
            description={t('当前工作目录已启用文件包含白名单，非白名单内的文件已被自动隐藏。')}
          >
            <Button
              variant="outline"
              size="sm"
              onClick={handleOpenAdmissionRules}
              className="mt-3 gap-2 text-primary border-primary/30 hover:bg-primary/10 shadow-sm font-medium"
            >
              <Sliders className="w-4 h-4 text-primary" />
              {t('立即查看文件准入与包含排除配置')}
            </Button>
          </EmptyState>
        )
      }

      return <EmptyState icon="folder_off" title={t('目录为空')} isLoading={false} />
    },
    [items.length, hasIncludeRulesMismatch, handleOpenAdmissionRules]
  )

  // 提前计算列表、搜索列表与网格动态尺寸（统一来自 FileListLayoutMath 唯一几何真源）
  const listRowHeight = computeListRowHeight(gridCardWidth)
  const listFontSize = computeListFontSize(gridCardWidth)
  const effectiveSearchListWidth = computeSearchListWidth(containerSize.width)
  const effectiveSearchListRowHeight = computeSearchListRowHeight(
    gridCardWidth,
    SEARCH_LIST_ROW_HEIGHT
  )
  const gridMetrics = computeGridLayout(
    containerSize.width,
    gridCardWidth,
    gridShowFullFileName,
    GRID_MIN_COLUMN_WIDTH
  )

  const isGrouped = activeGroupBy !== 'none' && groups.length > 0
  const groupVersion = useMemo(
    () => computeGroupVersion(activeGroupBy, groups, collapsedGroupIds),
    [activeGroupBy, groups, collapsedGroupIds]
  )
  const layoutGroups = useMemo(
    () =>
      isGrouped
        ? groups.map(g => ({
            id: g.id,
            itemCount: g.itemCount,
            collapsed: collapsedGroupIds.has(g.id)
          }))
        : [],
    [isGrouped, groups, collapsedGroupIds]
  )

  // 纯函数 RowLayout 布局映射真源（供 list / search-list / grid 隔离壳与框选共享）
  const listRowLayout = useMemo(
    () =>
      isGrouped
        ? createGroupedRowLayout({
            viewMode: 'list',
            groups: layoutGroups,
            containerWidth: containerSize.width,
            columnCount: 1,
            columnWidth: totalWidth,
            rowHeight: listRowHeight,
            groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
            density: gridCardWidth,
            groupVersion
          })
        : createUniformRowLayout({
            viewMode: 'list',
            itemCount: items.length,
            containerWidth: containerSize.width,
            columnCount: 1,
            columnWidth: totalWidth,
            rowHeight: listRowHeight,
            density: gridCardWidth
          }),
    [
      isGrouped,
      layoutGroups,
      groupVersion,
      items.length,
      containerSize.width,
      totalWidth,
      listRowHeight,
      gridCardWidth
    ]
  )

  const searchListRowLayout = useMemo(
    () =>
      isGrouped
        ? createGroupedRowLayout({
            viewMode: 'search-list',
            groups: layoutGroups,
            containerWidth: containerSize.width,
            columnCount: 1,
            columnWidth: effectiveSearchListWidth || containerSize.width,
            rowHeight: effectiveSearchListRowHeight,
            groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
            density: gridCardWidth,
            groupVersion
          })
        : createUniformRowLayout({
            viewMode: 'search-list',
            itemCount: searchListItems.length,
            containerWidth: containerSize.width,
            columnCount: 1,
            columnWidth: effectiveSearchListWidth || containerSize.width,
            rowHeight: effectiveSearchListRowHeight,
            density: gridCardWidth
          }),
    [
      isGrouped,
      layoutGroups,
      groupVersion,
      searchListItems.length,
      containerSize.width,
      effectiveSearchListWidth,
      effectiveSearchListRowHeight,
      gridCardWidth
    ]
  )

  const gridRowLayout = useMemo(
    () =>
      isGrouped
        ? createGroupedRowLayout({
            viewMode: 'grid',
            groups: layoutGroups,
            containerWidth: containerSize.width,
            columnCount: gridMetrics.columnCount,
            columnWidth: gridMetrics.columnWidth,
            rowHeight: gridMetrics.rowHeight,
            groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
            density: gridCardWidth,
            groupVersion
          })
        : createUniformRowLayout({
            viewMode: 'grid',
            itemCount: items.length,
            containerWidth: containerSize.width,
            columnCount: gridMetrics.columnCount,
            columnWidth: gridMetrics.columnWidth,
            rowHeight: gridMetrics.rowHeight,
            density: gridCardWidth
          }),
    [
      isGrouped,
      layoutGroups,
      groupVersion,
      items.length,
      containerSize.width,
      gridMetrics.columnCount,
      gridMetrics.columnWidth,
      gridMetrics.rowHeight,
      gridCardWidth
    ]
  )

  const activeRowLayout =
    viewMode === 'grid'
      ? gridRowLayout
      : viewMode === 'search-list'
        ? searchListRowLayout
        : listRowLayout

  // 桥接拖拽滚动联动：handleScroll 在拖拽激活时同步通知 useFileListSelection 重算选区，无需 scrollOffset state
  const syncDragScrollRef = useRef<(scrollTop: number) => void>(() => {})
  const handleDragScrollBridge = useCallback((scrollTop: number) => {
    syncDragScrollRef.current(scrollTop)
  }, [])

  const { getScrollOffset, setScrollOffset, handleScroll, handleGridScroll } = useFileListScroll({
    items: effectiveItems,
    hasMore,
    onLoadMore,
    containerSize,
    viewMode,
    currentPath,
    rowHeight: viewMode === 'search-list' ? effectiveSearchListRowHeight : listRowHeight,
    gridColumnCount: gridMetrics.columnCount,
    gridRowHeight: gridMetrics.rowHeight,
    onDragScroll: handleDragScrollBridge
  })

  const { markNextNavigationAsPop } = useScrollRestoration({
    currentPath,
    viewMode,
    sortBy,
    sortOrder,
    groupBy: activeGroupBy,
    navigationTrigger,
    activeItemPath: activeItem?.path ?? null,
    pathToIndexMap,
    columnCount: gridMetrics.columnCount,
    normalizeForCache,
    getScrollOffset,
    setScrollOffset,
    listRef,
    containerRef
  })

  // 拦截 Back/Forward/Up 导航回调，自动为下一次 currentPath 变更标记 pop 恢复语义
  const wrappedOnBack = useCallback(() => {
    if (!onBack) return
    markNextNavigationAsPop()
    onBack()
  }, [onBack, markNextNavigationAsPop])

  const wrappedOnForward = useCallback(() => {
    if (!onForward) return
    markNextNavigationAsPop()
    onForward()
  }, [onForward, markNextNavigationAsPop])

  const wrappedOnUp = useCallback(() => {
    if (!onUp) return
    markNextNavigationAsPop()
    onUp()
  }, [onUp, markNextNavigationAsPop])

  // Ref-based selection data to avoid itemData instability
  const selectedFilesRef = useRef(selectedFiles)
  const onFileSelectRef = useRef(onFileSelect)
  const getSelectedFilesRef = useRef(getSelectedFiles)

  useLayoutEffect(() => {
    selectedFilesRef.current = selectedFiles
    onFileSelectRef.current = onFileSelect
    getSelectedFilesRef.current = getSelectedFiles
  }, [selectedFiles, onFileSelect, getSelectedFiles])

  /** 稳定的 getSelectedFiles 回调，始终指向最新数据 */
  const stableGetSelectedFiles = useCallback(() => {
    if (getSelectedFilesRef.current) return getSelectedFilesRef.current()
    return selectedFilesRef.current
  }, [])

  /** 稳定的 onFileSelect 回调 */
  const stableOnFileSelect = useCallback((files: any[], isFromCheckbox?: boolean) => {
    if (onFileSelectRef.current) onFileSelectRef.current(files, isFromCheckbox)
  }, [])

  const onDirectoryChangeRef = useRef(onDirectoryChange)
  onDirectoryChangeRef.current = onDirectoryChange

  /** 稳定的 onDirectoryChange 回调 */
  const stableOnDirectoryChange = useCallback((path: string) => {
    onDirectoryChangeRef.current?.(path)
  }, [])

  const {
    handleMouseDown,
    handleItemClick,
    handleKeyDown,
    syncDragSelectionOnScroll,
    abortDragSelection
  } = useFileListSelection({
    items: effectiveItems,
    selectedFiles,
    getSelectedFiles: stableGetSelectedFiles,
    activeItem,
    onFileSelect: stableOnFileSelect,
    viewMode,
    containerSize,
    getScrollOffset,
    containerRef,
    onBack: onBack ? wrappedOnBack : undefined,
    onUp: onUp ? wrappedOnUp : undefined,
    onForward: onForward ? wrappedOnForward : undefined,
    onDirectoryChange: stableOnDirectoryChange,
    onFileDoubleClick,
    listRef,
    pageId,
    gridCardWidth,
    gridShowFullFileName,
    pathToIndexMap,
    masonryLayoutRef,
    rowLayout: activeRowLayout
  })

  syncDragScrollRef.current = syncDragSelectionOnScroll

  const {
    contextMenu,
    setContextMenu,
    handleContextMenu,
    contextMenuItems,
    workbenchFiles,
    isOrganizePage,
    navigateToWorkbench,
    handleBatchAnalyzeSelected
  } = useFileListContextMenu({
    selectedFiles,
    onFileSelect: stableOnFileSelect,
    currentPath,
    pageId
  })

  const showAnalysisConfirmModal = useAnalysisQueueStore(s => s.showConfirmModal)
  // O(Q) 单次扫描：复用既有 selectedPathsSet + normalizeForCache，消除多选场景下 O(S * Q) 嵌套比对
  const hasBusySelected = useAnalysisQueueStore(
    useCallback(
      s => {
        if (selectedPathsSet.size <= 1) return false
        const queueItems = s.snapshot.items
        for (let i = 0; i < queueItems.length; i++) {
          const q = queueItems[i]
          if (
            (q.status === 'analyzing' || q.status === 'pending') &&
            q.path &&
            selectedPathsSet.has(normalizeForCache(q.path))
          ) {
            return true
          }
        }
        return false
      },
      [selectedPathsSet, normalizeForCache]
    )
  )

  const handleContainerDragStart = useCallback((e: React.DragEvent) => {
    const target = e.target as HTMLElement | null
    if (target?.closest?.('[data-drag-handle="file"]')) return
    e.preventDefault()
  }, [])

  const showFloatingDock =
    selectionEnabled && selectedFiles.length > 1 && !isOrganizePage && !showAnalysisConfirmModal
  const totalSelectedBytes = showFloatingDock
    ? selectedFiles.reduce((acc, f) => acc + (typeof f.size === 'number' ? f.size : 0), 0)
    : 0
  const floatingDockNode = showFloatingDock ? (
    <FloatingSelectionDock
      selectedCount={selectedFiles.length}
      totalSizeLabel={totalSelectedBytes > 0 ? formatFileSize(totalSelectedBytes) : ''}
      summaryLabel={t('已选择 {count} 个项目', { count: selectedFiles.length })}
      analyzeLabel={t('批量重新分析')}
      renameLabel={t('批量更名')}
      tagLabel={t('批量标签')}
      organizeLabel={t('批量整理')}
      clearLabel={t('清空选择')}
      analyzeDisabled={hasBusySelected}
      workbenchDisabled={workbenchFiles.length === 0}
      offsetBottom={showNoticeBar}
      onAnalyze={handleBatchAnalyzeSelected}
      onBatchRename={() => navigateToWorkbench('batch-rename')}
      onBatchTag={() => navigateToWorkbench('batch-tag')}
      onBatchOrganize={() => navigateToWorkbench('mode-select')}
      onClearSelection={() => stableOnFileSelect([], true)}
    />
  ) : null

  useEffect(() => {
    if (!isFirstRenderComplete && files.length > 0 && !loading && onFirstRender) {
      const timer = setTimeout(() => {
        onFirstRender()
        setIsFirstRenderComplete(true)
      }, 0)
      return () => clearTimeout(timer)
    }
  }, [files, loading, onFirstRender, isFirstRenderComplete])

  useEffect(() => {
    if (loading) setIsFirstRenderComplete(false)
  }, [loading])

  // 依赖必须包含 loading：loading 早返回分支会卸载带 ref 的测量容器，
  // 若不随 loading 重新执行，ResizeObserver 将永久观测已脱离文档的旧节点（尺寸 0×0），
  // 导致 containerSize 卡死为 0 → 有结果仍渲染「没有找到匹配的文件」空态。
  useLayoutEffect(() => {
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize(prev => {
          const w = Math.round(rect.width)
          const h = Math.round(rect.height)
          if (prev.width === w && prev.height === h) return prev
          return { width: w, height: h }
        })
      }
    }
  }, [viewMode, loading])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    return observeElementResize(el, entry => {
      const width = Math.round(entry ? entry.contentRect.width : el.getBoundingClientRect().width)
      const height = Math.round(
        entry ? entry.contentRect.height : el.getBoundingClientRect().height
      )
      setContainerSize(prev => {
        if (prev.width === width && prev.height === height) return prev
        return { width, height }
      })
    })
  }, [viewMode, loading])

  const { itemData, searchListData, gridData } = useFileListItemData({
    effectiveItems,
    selectedFiles,
    selectedPathsSet,
    activeItem,
    stableOnFileSelect,
    stableGetSelectedFiles,
    stableOnDirectoryChange,
    isPathEqual,
    workspaceDirectoryPath,
    normalizeForCache,
    refreshKey,
    showAnalysisStatus,
    showsmartName,
    swapFileNameDisplay,
    gridShowFullFileName,
    getAllFilesInDirectory,
    shouldShowField,
    getFieldLabel,
    handleContextMenu,
    handleItemClick,
    selectionEnabled,
    viewMode,
    columnWidths,
    totalWidth,
    pageId,
    containerWidth: containerSize.width,
    columnCount,
    gridCardWidth,
    listRowHeight,
    listFontSize,
    searchListRowHeight: effectiveSearchListRowHeight,
    effectiveSearchListWidth,
    searchKeyword: effectiveSearchKeyword,
    searchTokens: storeSearchTokens,
    isFreeTier,
    firstItemGuideBadge
  })

  const persistColumnWidths = useCallback(
    (next: Record<string, number>) => {
      try {
        localStorage.setItem(columnWidthsStorageKey, JSON.stringify(next))
      } catch (error) {
        logger.warn(LogCategory.RENDERER, '[FileList] 持久化列宽失败:', error)
      }
    },
    [columnWidthsStorageKey]
  )

  const handleResize = useCallback(
    (column: string, newWidth: number) => {
      setColumnWidths(prev => {
        const next = { ...prev, [column]: newWidth }
        persistColumnWidths(next)
        return next
      })
    },
    [persistColumnWidths]
  )

  const handleResetColumnWidth = useCallback(
    (column: string) => {
      const defaultWidth = (DEFAULT_COLUMN_WIDTHS as Record<string, number>)[column] ?? 100
      setColumnWidths(prev => {
        const next = { ...prev, [column]: defaultWidth }
        persistColumnWidths(next)
        return next
      })
    },
    [persistColumnWidths]
  )

  const handleResetAllColumnWidths = useCallback(() => {
    const next = { ...DEFAULT_COLUMN_WIDTHS }
    setColumnWidths(next)
    persistColumnWidths(next)
  }, [persistColumnWidths])

  const handleToggleSelectGroup = useCallback(
    (groupId: string) => {
      if (selectionEnabled === false) return
      const group = groups.find(g => g.id === groupId)
      if (!group || group.items.length === 0) return

      const currentSelected = stableGetSelectedFiles()
      const currentSet = new Set<string>()
      for (const f of currentSelected) {
        const p = typeof f === 'string' ? f : f?.path
        if (p) currentSet.add(normalizeForCache(p))
      }

      const groupKeys = new Set<string>()
      for (const item of group.items) {
        if (item.path) groupKeys.add(normalizeForCache(item.path))
      }

      const isAllGroupSelected =
        groupKeys.size > 0 && Array.from(groupKeys).every(key => currentSet.has(key))

      if (isAllGroupSelected) {
        const next = currentSelected.filter(f => {
          const p = typeof f === 'string' ? f : f?.path
          return !p || !groupKeys.has(normalizeForCache(p))
        })
        stableOnFileSelect(next, true)
      } else {
        const next: any[] = [...currentSelected]
        for (const item of group.items) {
          const key = item.path ? normalizeForCache(item.path) : ''
          if (key && !currentSet.has(key)) {
            currentSet.add(key)
            next.push(item)
          }
        }
        stableOnFileSelect(next, true)
      }
    },
    [selectionEnabled, groups, stableGetSelectedFiles, stableOnFileSelect, normalizeForCache]
  )

  const renderGroupHeaderForLayout = useCallback(
    (layout: RowLayout, rowIndex: number, style: React.CSSProperties, isStickyPinned?: boolean) => {
      if (!('rowToGroupIndex' in layout)) return null
      const gIdx = (layout as GroupedRowLayout).rowToGroupIndex(rowIndex)
      const group = gIdx >= 0 ? groups[gIdx] : undefined
      if (!group) return null
      const isCollapsed = collapsedGroupIds.has(group.id)
      const isAllGroupSelected =
        group.items.length > 0 &&
        group.items.every(item => item.path && selectedPathsSet.has(normalizeForCache(item.path)))
      return (
        <StickyGroupHeaderRow
          groupId={group.id}
          label={group.label}
          itemCount={group.itemCount}
          isCollapsed={isCollapsed}
          isStickyPinned={isStickyPinned}
          isAllGroupSelected={isAllGroupSelected}
          selectionEnabled={selectionEnabled !== false}
          style={style}
          onToggleCollapse={handleToggleGroupCollapse}
          onToggleSelectGroup={handleToggleSelectGroup}
        />
      )
    },
    [
      groups,
      collapsedGroupIds,
      selectedPathsSet,
      normalizeForCache,
      selectionEnabled,
      handleToggleGroupCollapse,
      handleToggleSelectGroup
    ]
  )

  const renderListGroupHeader = useMemo(
    () =>
      isGrouped
        ? (rowIndex: number, style: React.CSSProperties, isStickyPinned?: boolean) =>
            renderGroupHeaderForLayout(listRowLayout, rowIndex, style, isStickyPinned)
        : undefined,
    [isGrouped, listRowLayout, renderGroupHeaderForLayout]
  )

  const renderSearchListGroupHeader = useMemo(
    () =>
      isGrouped
        ? (rowIndex: number, style: React.CSSProperties, isStickyPinned?: boolean) =>
            renderGroupHeaderForLayout(searchListRowLayout, rowIndex, style, isStickyPinned)
        : undefined,
    [isGrouped, searchListRowLayout, renderGroupHeaderForLayout]
  )

  const renderGridGroupHeader = useMemo(
    () =>
      isGrouped
        ? (rowIndex: number, style: React.CSSProperties, isStickyPinned?: boolean) =>
            renderGroupHeaderForLayout(gridRowLayout, rowIndex, style, isStickyPinned)
        : undefined,
    [isGrouped, gridRowLayout, renderGroupHeaderForLayout]
  )

  const getListItemKey = useCallback(
    (rowIndex: number) => {
      if (isGrouped && listRowLayout.rowKind(rowIndex) === 'group-header') {
        const gIdx =
          'rowToGroupIndex' in listRowLayout
            ? (listRowLayout as GroupedRowLayout).rowToGroupIndex(rowIndex)
            : -1
        const grp = gIdx >= 0 ? groups[gIdx] : undefined
        return grp ? `grp:${grp.id}` : `grp:row:${rowIndex}`
      }
      const itemIdx = isGrouped ? listRowLayout.rowToItem(rowIndex, 0) : rowIndex
      const it = itemIdx >= 0 ? items[itemIdx] : undefined
      if (!it) return `idx:${rowIndex}`
      const prefix = 'isDirectory' in it && it.isDirectory ? 'd' : 'f'
      const stableKey = (it as any).virtualRowKey || it.path
      return stableKey ? `${prefix}:${stableKey}` : `idx:${rowIndex}`
    },
    [isGrouped, listRowLayout, groups, items]
  )

  const getSearchListItemKey = useCallback(
    (rowIndex: number) => {
      if (isGrouped && searchListRowLayout.rowKind(rowIndex) === 'group-header') {
        const gIdx =
          'rowToGroupIndex' in searchListRowLayout
            ? (searchListRowLayout as GroupedRowLayout).rowToGroupIndex(rowIndex)
            : -1
        const grp = gIdx >= 0 ? groups[gIdx] : undefined
        return grp ? `grp:${grp.id}` : `grp:row:${rowIndex}`
      }
      const itemIdx = isGrouped ? searchListRowLayout.rowToItem(rowIndex, 0) : rowIndex
      const it = itemIdx >= 0 ? searchListItems[itemIdx] : undefined
      if (!it) return `idx:${rowIndex}`
      const prefix = 'isDirectory' in it && it.isDirectory ? 'd' : 'f'
      const stableKey = (it as any).virtualRowKey || it.path
      return stableKey ? `${prefix}:${stableKey}` : `idx:${rowIndex}`
    },
    [isGrouped, searchListRowLayout, groups, searchListItems]
  )

  const getGridRowKey = useCallback(
    (rowIndex: number) => {
      const cols = Math.max(1, gridMetrics.columnCount)
      if (isGrouped && gridRowLayout.rowKind(rowIndex) === 'group-header') {
        const gIdx =
          'rowToGroupIndex' in gridRowLayout
            ? (gridRowLayout as GroupedRowLayout).rowToGroupIndex(rowIndex)
            : -1
        const grp = gIdx >= 0 ? groups[gIdx] : undefined
        return grp ? `g:${cols}:grp:${grp.id}` : `g:${cols}:grp:row:${rowIndex}`
      }
      const firstIdx = isGrouped ? gridRowLayout.rowToItem(rowIndex, 0) : rowIndex * cols
      const firstItem = firstIdx >= 0 ? items[firstIdx] : undefined
      const stableKey = (firstItem as any)?.virtualRowKey || firstItem?.path
      return stableKey ? `g:${cols}:${stableKey}` : `g:${cols}:row:${rowIndex}`
    },
    [isGrouped, gridRowLayout, groups, items, gridMetrics.columnCount]
  )

  const gridReanchorConfig = useMemo(
    () => ({
      enabled: true,
      getItemKeyByIndex: (idx: number) => {
        const it = items[idx]
        return it?.path ? normalizeForCache(it.path) : null
      },
      findItemIndexByKey: (key: string) => pathToIndexMap.get(key) ?? -1
    }),
    [items, normalizeForCache, pathToIndexMap]
  )

  // List 视图滚动回调：单向原生 DOM 直写表头 scrollLeft（兼容 RTL 负值禁取绝对值），0 React setState
  const handleListShellScroll = useCallback(
    (scrollTop: number, scrollLeft: number, scrollElement: HTMLElement) => {
      if (headerRef.current) {
        headerRef.current.scrollLeft = scrollLeft
      }
      handleScroll({ scrollTop, scrollOffset: scrollTop, scrollElement })
    },
    [handleScroll]
  )

  const handleSearchListShellScroll = useCallback(
    (scrollTop: number, _scrollLeft: number, scrollElement: HTMLElement) => {
      handleScroll({ scrollTop, scrollOffset: scrollTop, scrollElement })
    },
    [handleScroll]
  )

  const handleGridShellScroll = useCallback(
    (scrollTop: number, _scrollLeft: number, scrollElement: HTMLElement) => {
      handleGridScroll({ scrollTop, scrollOffset: scrollTop, scrollElement })
    },
    [handleGridScroll]
  )

  // 表头外层非滚动条带动态留出垂直滚动条槽宽，保证 headerRef.clientWidth === scroller.clientWidth（0 setState）
  const handleVerticalScrollbarWidthChange = useCallback((widthPx: number) => {
    if (headerOuterRef.current) {
      headerOuterRef.current.style.paddingInlineEnd = widthPx > 0 ? `${widthPx}px` : ''
    }
  }, [])

  // 列表表头初始横滚同步（通过 VirtualListHandle.getScrollElement 单一确定性获取真实滚动容器）
  const hasListViewport = containerSize.height > 40
  useEffect(() => {
    if (viewMode !== 'list' || !hasListViewport) return
    const headerEl = headerRef.current
    const scrollerEl = listRef.current?.getScrollElement?.()
    if (headerEl && scrollerEl) {
      headerEl.scrollLeft = scrollerEl.scrollLeft
    }
  }, [viewMode, totalWidth, hasListViewport])

  const handleHeaderClick = (column: any) => {
    if (onSortChange) {
      const newSortOrder = sortBy === column ? (sortOrder === 'asc' ? 'desc' : 'asc') : 'asc'
      onSortChange(column, newSortOrder)
    } else {
      const { setSortBy, toggleSortOrder } = useFileExplorerStore.getState()
      if (sortBy === column) {
        toggleSortOrder()
      } else {
        setSortBy(column as any)
      }
    }
  }

  // 加载态提前返回必须放在本组件最后一个 Hook（isAllSelected）之后：
  // 任何 return 之前的 Hook 若随 loading 增减调用次数，会触发 "Rendered fewer hooks than expected"。
  if (loading && items.length === 0) {
    return (
      <div
        className="w-full h-full flex flex-col items-center justify-center relative file-list-loading animate-fade-in"
        ref={containerRef}
        key="loading-view"
      >
        <Loading
          type={viewMode === 'search-list' ? 'search' : 'file-list'}
          title={viewMode === 'search-list' ? t('正在搜索...') : t('正在加载文件...')}
          description={
            viewMode === 'search-list'
              ? t('正在检索文件名、标签与深度多模态语义内容...')
              : t('正在读取目录内容与文件元数据...')
          }
        />
      </div>
    )
  }

  // 搜索列表模式：专属搜索卡片视图，挂载于 VirtualRowRenderer 之下，支持万级结果虚拟滚动与触底翻页
  if (viewMode === 'search-list') {
    const listHeight = containerSize.height > 0 ? containerSize.height : 0

    return (
      <div
        className={cn(
          'w-full h-full flex flex-col overflow-hidden focus:outline-none relative animate-fade-in dark:bg-muted/70'
        )}
        key="search-list-view"
        ref={containerRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onDragStart={handleContainerDragStart}
        onClick={e => {
          const target = e.target as HTMLElement
          if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
            containerRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        <SelectionBox viewMode={viewMode} containerRef={containerRef} />
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={contextMenuItems}
            onClose={() => setContextMenu(null)}
          />
        )}

        <div
          className="flex-1 min-h-0 overflow-hidden mr-1.5"
          ref={listWrapperRef}
          data-scroll-container="virtual-file-list"
        >
          {listHeight > 0 && searchListItems.length > 0 ? (
            <TanStackVirtualList
              viewMode="search-list"
              rowLayout={searchListRowLayout}
              rowCount={searchListRowLayout.rowCount}
              itemCount={searchListItems.length}
              measureKey={searchListRowLayout.layoutVersion}
              rowData={searchListData}
              rowComponent={VirtualRowRenderer}
              stickyGroupHeaderRows={
                isGrouped && 'groupHeaderRows' in searchListRowLayout
                  ? (searchListRowLayout as GroupedRowLayout).groupHeaderRows
                  : undefined
              }
              stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
              renderGroupHeader={renderSearchListGroupHeader}
              containerWidth={effectiveSearchListWidth || containerSize.width}
              getItemKey={getSearchListItemKey}
              initialRect={{
                width: effectiveSearchListWidth || containerSize.width,
                height: listHeight
              }}
              listRef={listRef}
              outerRef={activeOuterRef}
              onScroll={handleSearchListShellScroll}
              onBeforeLayoutReanchor={abortDragSelection}
            />
          ) : loading && searchListItems.length === 0 ? (
            <div className="w-full h-full flex flex-col items-center justify-center relative file-list-loading animate-fade-in">
              <Loading
                type="search"
                title={t('正在搜索...')}
                description={t('正在检索文件名、标签与深度多模态语义内容...')}
              />
            </div>
          ) : searchListItems.length === 0 ? (
            <EmptyState
              icon="search_off"
              title={t('没有找到匹配的文件')}
              description={t('未检索到符合条件的文件，请尝试更换关键词')}
            />
          ) : (
            <EmptyState icon="search" title={t('正在准备搜索列表...')} isLoading={true} />
          )}
        </div>
        <FloatingVideoPreviewHost containerRef={containerRef} />
        {floatingDockNode}
      </div>
    )
  }

  if (viewMode === 'waterfall') {
    return (
      <div
        className={cn(
          'flex-1 h-full flex flex-col overflow-hidden dark:bg-muted/70 focus:outline-none relative animate-fade-in',
          showNoticeBar && 'pb-[38px]'
        )}
        key="waterfall-view"
        ref={containerRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onDragStart={handleContainerDragStart}
        onClick={e => {
          const target = e.target as HTMLElement
          if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
            containerRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        <SelectionBox viewMode={viewMode} containerRef={containerRef} />
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={contextMenuItems}
            onClose={() => setContextMenu(null)}
          />
        )}

        <VirtualMasonryView
          items={items}
          containerSize={containerSize}
          gridCardWidth={gridCardWidth}
          gridShowFullFileName={gridShowFullFileName}
          selectedPathsSet={selectedPathsSet}
          activeItem={activeItem}
          showsmartName={showsmartName}
          swapFileNameDisplay={swapFileNameDisplay}
          refreshKey={refreshKey || 0}
          workspaceDirectoryPath={workspaceDirectoryPath || null}
          isImageFile={isImageFile}
          getFileIcon={getFileIcon}
          formatFileSize={formatFileSize}
          normalizeForCache={normalizeForCache}
          isPathEqual={isPathEqual}
          onItemClick={handleItemClick}
          onContextMenu={handleContextMenu}
          onDirectoryChange={onDirectoryChange}
          onFileSelect={stableOnFileSelect}
          onFileDoubleClick={onFileDoubleClick}
          getSelectedFiles={stableGetSelectedFiles}
          getAllFilesInDirectory={getAllFilesInDirectory}
          selectedFiles={selectedFiles}
          selectionEnabled={selectionEnabled}
          pageId={pageId}
          onScroll={handleScroll}
          masonryLayoutRef={masonryLayoutRef}
          renderEmptyState={renderEmptyState}
          firstItemGuideBadge={firstItemGuideBadge}
        />

        <FileAdmissionNoticeBar
          visible={isRealDirectory}
          workspaceId={targetWorkspace?.id ?? currentWorkspaceDirectory?.id}
          onOpenAdmissionRules={handleOpenAdmissionRules}
          dismissed={noticeDismissed}
          onDismissedChange={setNoticeDismissed}
        />
        {floatingDockNode}
      </div>
    )
  }

  if (viewMode === 'grid') {
    const { gridWidth, columnWidth, rowHeight } = gridMetrics

    return (
      <div
        className={cn(
          'flex-1 h-full flex flex-col dark:bg-muted/70 overflow-hidden focus:outline-none relative animate-fade-in',
          showNoticeBar && 'pb-[38px]'
        )}
        key="grid-view"
        ref={containerRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleMouseDown}
        onDragStart={handleContainerDragStart}
        onClick={e => {
          const target = e.target as HTMLElement
          if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
            containerRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            items={contextMenuItems}
            onClose={() => setContextMenu(null)}
          />
        )}
        <SelectionBox viewMode={viewMode} containerRef={containerRef} />
        {items.length === 0 ? (
          renderEmptyState(t('正在准备网格...'))
        ) : containerSize.width > 0 && containerSize.height > 0 ? (
          <div
            className="flex-1 min-h-0 overflow-hidden p-2"
            data-scroll-container="virtual-file-list"
          >
            <TanStackVirtualGrid
              rowLayout={gridRowLayout}
              itemCount={items.length}
              columnCount={columnCount}
              columnWidth={columnWidth}
              rowHeight={rowHeight}
              measureKey={gridRowLayout.layoutVersion}
              gridData={gridData}
              cellComponent={GridCell}
              stickyGroupHeaderRows={
                isGrouped && 'groupHeaderRows' in gridRowLayout
                  ? (gridRowLayout as GroupedRowLayout).groupHeaderRows
                  : undefined
              }
              stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
              renderGroupHeader={renderGridGroupHeader}
              getRowKey={getGridRowKey}
              containerWidth={gridWidth}
              initialRect={{
                width: gridWidth,
                height: Math.max(0, containerSize.height - 16)
              }}
              listRef={listRef}
              outerRef={activeOuterRef}
              onScroll={handleGridShellScroll}
              onBeforeLayoutReanchor={abortDragSelection}
              reanchorConfig={gridReanchorConfig}
            />
          </div>
        ) : (
          renderEmptyState(t('正在准备网格...'))
        )}

        <FileAdmissionNoticeBar
          visible={isRealDirectory}
          workspaceId={targetWorkspace?.id ?? currentWorkspaceDirectory?.id}
          onOpenAdmissionRules={handleOpenAdmissionRules}
          dismissed={noticeDismissed}
          onDismissedChange={setNoticeDismissed}
        />
        {floatingDockNode}
      </div>
    )
  }

  // 默认渲染虚拟化 list 视图（已下线冗余 table 视图，任何非 search-list/waterfall/grid 均兜底至此，杜绝白屏）
  const listHeight = containerSize.height > 40 ? containerSize.height - 40 : 0
  return (
    <div
      className={cn(
        'w-full h-full flex flex-col overflow-hidden focus:outline-none relative animate-fade-in dark:bg-muted/70',
        // 提示条吸底时预留等高空间，避免压住底部横向滚动条
        showNoticeBar && 'pb-[38px]'
      )}
      key="list-view"
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onMouseDown={handleMouseDown}
      onDragStart={handleContainerDragStart}
      onClick={e => {
        const target = e.target as HTMLElement
        if (target.tagName !== 'INPUT' && target.tagName !== 'TEXTAREA') {
          containerRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <SelectionBox viewMode="list" containerRef={containerRef} />
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 表头行 — 独立横向滚动容器，由 Shell 原生 DOM 单向直写同步 */}
      <FileListListHeader
        headerRef={headerRef}
        headerOuterRef={headerOuterRef}
        totalWidth={totalWidth}
        selectionEnabled={selectionEnabled}
        columnWidths={columnWidths}
        isAllSelected={isAllSelected}
        items={items}
        selectedFiles={selectedFiles}
        normalizeForCache={normalizeForCache}
        onFileSelect={onFileSelect}
        onResize={handleResize}
        onResetColumnWidth={handleResetColumnWidth}
        onResetAllColumnWidths={handleResetAllColumnWidths}
        isRealDirectory={isRealDirectory}
        swapFileNameDisplay={swapFileNameDisplay}
        showsmartName={showsmartName}
        shouldShowField={shouldShowField}
        getFieldLabel={getFieldLabel}
        showAnalysisStatus={showAnalysisStatus}
        sortBy={sortBy}
        sortOrder={sortOrder}
        onHeaderClick={handleHeaderClick}
      />

      <div
        className="flex-1 min-h-0 overflow-hidden"
        ref={listWrapperRef}
        data-scroll-container="virtual-file-list"
        style={{
          fontSize: `${listFontSize}px`
        }}
      >
        {items.length === 0 ? (
          renderEmptyState(t('正在准备列表...'))
        ) : listHeight > 0 ? (
          <TanStackVirtualList
            viewMode="list"
            rowLayout={listRowLayout}
            rowCount={listRowLayout.rowCount}
            itemCount={items.length}
            measureKey={listRowLayout.layoutVersion}
            rowData={itemData}
            rowComponent={VirtualRowRenderer}
            stickyGroupHeaderRows={
              isGrouped && 'groupHeaderRows' in listRowLayout
                ? (listRowLayout as GroupedRowLayout).groupHeaderRows
                : undefined
            }
            stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
            renderGroupHeader={renderListGroupHeader}
            contentWidth={totalWidth}
            containerWidth={containerSize.width}
            getItemKey={getListItemKey}
            initialRect={{ width: containerSize.width, height: listHeight }}
            listRef={listRef}
            outerRef={activeOuterRef}
            onScroll={handleListShellScroll}
            onVerticalScrollbarWidthChange={handleVerticalScrollbarWidthChange}
            onBeforeLayoutReanchor={abortDragSelection}
          />
        ) : (
          renderEmptyState(t('正在准备列表...'))
        )}
      </div>

      <FileAdmissionNoticeBar
        visible={isRealDirectory}
        workspaceId={targetWorkspace?.id ?? currentWorkspaceDirectory?.id}
        onOpenAdmissionRules={handleOpenAdmissionRules}
        dismissed={noticeDismissed}
        onDismissedChange={setNoticeDismissed}
      />
      {floatingDockNode}
    </div>
  )
}

export default FileList
