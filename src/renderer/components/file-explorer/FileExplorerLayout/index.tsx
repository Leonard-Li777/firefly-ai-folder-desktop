import React, { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import {
  LogCategory,
  logger,
  getFileNameFromPath,
  resolveWorkspaceSwapFileNameDisplay
} from '@firefly/shared'
import { FileItem, DirectoryItem } from '@firefly/types'
import { FileList } from '../FileList'
import { SEARCH_LIST_ROW_HEIGHT } from '../FileList/components/SearchListCard'
import { FileDetailsPanel } from '../FileDetailsPanel'
import { FilePreviewPanel } from '../FilePreviewPanel'
import { SplitPreviewPanel, UnsupportedPreviewHint } from '../SplitPreviewPanel'
import { isDirectoryLikeItem } from '../utils/item-type'
import { SplitPane } from '../../common/SplitPane'
import { EmptyState } from '../../common/EmptyState'
import { Loading } from '../../common/Loading'
import { PAGE_IDS } from '../../../constants/page-ids'
import { t } from '@app/languages'
import { useSettingsStore } from '../../../stores/settings-store'
import { usePreviewOverlayStore } from '../../../stores/preview-overlay-store'
import { useExternalInspectStore } from '../../../stores/external-inspect-store'
import { getPreviewRouteType, resolvePreviewExtension } from '../../../lib/preview-utils'
import { FileExplorerLayoutProps, ViewMode, FileExplorerLayoutContext } from './types'
import { cn, MaterialIcon } from '../../../lib/utils'
import {
  PANEL_IDS,
  PanelId,
  getLayoutDefinition,
  getPageLayouts,
  isLayoutSwitcherEnabled,
  resolveLayoutProjection,
  dispatchLayoutAnchorPulse
} from '../layout-switcher'
import {
  LayoutPanelFlightOverlay,
  LayoutPanelFlightItem,
  LayoutFlightPanelId,
  LayoutFlightRect,
  LAYOUT_OPEN_DURATION_MS
} from './LayoutPanelFlightOverlay'
import {
  useLayoutSwitcherStore,
  getDirectionalStorageKey
} from '../../../stores/layout-switcher-store'
import { useShallow } from 'zustand/react/shallow'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'

/**
 * 从 localStorage 读取页面持久化的视图模式，并对历史已下线的 `'table'` 值执行一次性静默迁移覆写为 `'list'`。
 */
export function resolvePersistedViewMode(storageKey: string, defaultViewMode: ViewMode): ViewMode {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved === 'table') {
      try {
        localStorage.setItem(storageKey, 'list')
      } catch (writeErr) {
        logger.warn(
          LogCategory.RENDERER,
          '[FileExplorerLayout] 迁移历史 table 视图模式回写失败:',
          writeErr
        )
      }
      return 'list'
    }
    // search-list 为搜索临时态，不从持久化恢复
    if (saved && ['grid', 'list', 'waterfall'].includes(saved)) {
      return saved as ViewMode
    }
  } catch (e) {
    logger.warn(LogCategory.RENDERER, '[FileExplorerLayout] 读取持久化的视图模式失败:', e)
  }
  return defaultViewMode
}

/**
 * 通用文件浏览器布局容器组件 (FileExplorerLayout)
 * 具备支持受控/非受控 viewMode, 单双击选中状态管理, selectionEnabled 显隐控制, 真实目录导航透传, SplitPane 3 区块拆分 (1: 列表+Toolbar 2: 预览 3: 属性)
 */
export const FileExplorerLayout: React.FC<FileExplorerLayoutProps> = ({
  files,
  directories = [],
  selectionEnabled = true,
  viewMode: externalViewMode,
  onViewModeChange,
  selectedFileIds,
  selectedFiles: externalSelectedFiles,
  activeItem: externalActiveItem = null,
  pageId,
  isDetailsUnavailable = false,
  onFileSelect: externalOnFileSelect,
  onFileDoubleClick,
  onSelectionChange,
  onDirectoryChange,
  onBack,
  onForward,
  onUp,
  navigationTrigger,
  workspaceDirectoryPath,
  workspaceDirectoryType,
  currentPath,
  isRealDirectory = false,
  refreshKey,
  onFileDeleted,
  onFileUpdated,
  onCloseDetailsPanel,
  onSelectTag,
  showDetailsPanel = true,
  showPreviewPanel = false,
  defaultViewMode = 'grid',
  renderToolbar,
  renderFooter,
  renderEmptyState,
  isLoading = false,
  loadingMode = 'blocking',
  hasMore,
  onLoadMore,
  sortBy,
  sortOrder,
  disableClientSort,
  onSortChange,
  showsmartName,
  swapFileNameDisplay: propSwapFileNameDisplay,
  showAnalysisStatus,
  firstItemGuideBadge,
  getSelectedFiles: externalGetSelectedFiles,
  className,
  id
}) => {
  const showMissingFiles =
    useSettingsStore(s => s.getConfigValue<boolean>('SHOW_MISSING_FILES')) ?? true
  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const storeSwap = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)
  const swapFileNameDisplay = propSwapFileNameDisplay ?? storeSwap
  const gridShowFullFileName =
    useSettingsStore(s => s.getConfigValue<boolean>('GRID_SHOW_FULL_FILE_NAME')) ?? false

  const displayFiles = useMemo(() => {
    if (showMissingFiles) return files
    return files.filter(f => (f as any).status !== 0)
  }, [files, showMissingFiles])

  // 分页面隔离持久化 viewMode 与 gridCardWidth
  const pageViewModeKey = pageId ? `page_view_mode_${pageId}` : 'page_view_mode_default'

  const [internalViewMode, setInternalViewMode] = useState<ViewMode>(() => {
    if (externalViewMode !== undefined) return externalViewMode
    return resolvePersistedViewMode(pageViewModeKey, defaultViewMode)
  })

  const [internalActiveItem, setInternalActiveItem] = useState<FileItem | DirectoryItem | null>(
    null
  )
  const [internalSelectedFiles, setInternalSelectedFiles] = useState<FileItem[]>([])

  // 支持受控/非受控 viewMode
  const currentViewMode = externalViewMode !== undefined ? externalViewMode : internalViewMode

  const handleViewModeChange = useCallback(
    (mode: ViewMode) => {
      setInternalViewMode(mode)
      try {
        localStorage.setItem(pageViewModeKey, mode)
      } catch (e) {
        logger.warn(LogCategory.RENDERER, '[FileExplorerLayout] 持久化视图模式失败:', e)
      }
      if (onViewModeChange) {
        onViewModeChange(mode)
      }
    },
    [onViewModeChange, pageViewModeKey]
  )

  // 优先级：优先使用外部传入的 activeItem，若无则使用内部选中的 activeItem
  const activeItem = externalActiveItem !== undefined ? externalActiveItem : internalActiveItem

  // 布局切换引擎核心状态 (SSOT)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const targetPageId = pageId || PAGE_IDS.REAL_DIRECTORY
  const isSearchOverlay = targetPageId === PAGE_IDS.SEARCH_OVERLAY
  const effectiveWorkspaceId = isSearchOverlay
    ? null
    : (currentWorkspaceDirectory?.workspace_id ?? currentWorkspaceDirectory?.id)
  const effectiveWorkspaceConfig = isSearchOverlay
    ? null
    : currentWorkspaceDirectory?.workspace_config

  const layoutKey = useLayoutSwitcherStore(s =>
    s.getEffectiveLayout(targetPageId, effectiveWorkspaceId, effectiveWorkspaceConfig)
  )
  const customPanels = useLayoutSwitcherStore(
    useShallow(s =>
      s.getVisiblePanels(targetPageId, effectiveWorkspaceId, effectiveWorkspaceConfig)
    )
  )
  const layoutDef = useMemo(() => getLayoutDefinition(layoutKey), [layoutKey])
  const closePanel = useLayoutSwitcherStore(s => s.closePanel)

  const unavailableSet = useMemo(() => {
    const set = new Set<PanelId>()
    // 1. 属性面板禁用：外部声明不可用、显式传入 showDetailsPanel === false、或页面能力未开放该面板
    const pageAllowsDetails = getPageLayouts(targetPageId).some(k =>
      getLayoutDefinition(k).panels.includes(PANEL_IDS.DETAILS)
    )
    if (isDetailsUnavailable || showDetailsPanel === false || !pageAllowsDetails) {
      set.add(PANEL_IDS.DETAILS)
    }

    // 2. 预览面板禁用：页面能力未开放预览面板，或在非切换器页面显式传入 showPreviewPanel === false
    const pageAllowsPreview = getPageLayouts(targetPageId).some(k =>
      getLayoutDefinition(k).panels.includes(PANEL_IDS.PREVIEW)
    )
    if (
      !pageAllowsPreview ||
      (showPreviewPanel === false && !isLayoutSwitcherEnabled(targetPageId))
    ) {
      set.add(PANEL_IDS.PREVIEW)
    }
    return set
  }, [isDetailsUnavailable, showDetailsPanel, showPreviewPanel, targetPageId])

  // 跨目录外部检视联动（如分析队列点击文件）：仅在支持预览或属性面板的页面生效，整理页等直接忽略
  const supportsExternalInspect =
    !unavailableSet.has(PANEL_IDS.DETAILS) || !unavailableSet.has(PANEL_IDS.PREVIEW)
  const externalInspectEntry = useExternalInspectStore(s =>
    supportsExternalInspect ? (s.entriesByPage[targetPageId] ?? null) : null
  )
  const effectiveActiveItem = externalInspectEntry?.item ?? activeItem
  const detailsWorkspaceDirectoryPath =
    externalInspectEntry?.workspaceDirectoryPath ?? workspaceDirectoryPath

  const containerRef = useRef<HTMLDivElement>(null)
  const previewSlotRef = useRef<HTMLDivElement | null>(null)
  const detailsSlotRef = useRef<HTMLDivElement | null>(null)
  const lastPanelRectsRef = useRef<Record<LayoutFlightPanelId, LayoutFlightRect | null>>({
    preview: null,
    details: null
  })
  const flightSeqRef = useRef(0)
  const [flights, setFlights] = useState<LayoutPanelFlightItem[]>([])
  const handleFlightComplete = useCallback((id: number) => {
    setFlights(prev => prev.filter(item => item.id !== id))
  }, [])

  // 恒定两级树槽位投影推导：
  // 严格尊重用户点选的布局与显隐意图，不在小屏下强制折叠隐藏属性面板或预览面板，
  // 由用户自主决定关闭哪一个面板。
  const projection = useMemo(() => {
    const effectivePanels = customPanels.filter(p => !unavailableSet.has(p))
    return resolveLayoutProjection(layoutDef, effectivePanels, unavailableSet)
  }, [layoutDef, unavailableSet, customPanels])

  const previewVisible = !projection.collapsed.preview
  const detailsVisible = !projection.collapsed.details

  // 持续记录预览/属性面板的视口几何，确保关闭瞬间能从精确位置飞入顶部布局按钮组
  useLayoutEffect(() => {
    const captureRect = (panelId: LayoutFlightPanelId, el: HTMLDivElement | null) => {
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        lastPanelRectsRef.current[panelId] = {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height
        }
      }
    }

    captureRect('preview', previewSlotRef.current)
    captureRect('details', detailsSlotRef.current)

    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      captureRect('preview', previewSlotRef.current)
      captureRect('details', detailsSlotRef.current)
    })
    if (previewSlotRef.current) ro.observe(previewSlotRef.current)
    if (detailsSlotRef.current) ro.observe(detailsSlotRef.current)
    return () => ro.disconnect()
  }, [previewVisible, detailsVisible, layoutKey])

  const prevFlightStateRef = useRef({
    pageId: targetPageId,
    workspaceId: effectiveWorkspaceId,
    previewVisible,
    detailsVisible
  })

  // 同页同工作区下预览/属性面板显隐切换时，播放从顶部布局按钮组飞入/飞出的动效
  useLayoutEffect(() => {
    const prev = prevFlightStateRef.current
    prevFlightStateRef.current = {
      pageId: targetPageId,
      workspaceId: effectiveWorkspaceId,
      previewVisible,
      detailsVisible
    }

    if (prev.pageId !== targetPageId || prev.workspaceId !== effectiveWorkspaceId) {
      setFlights([])
      return
    }

    const transitions: Array<{ panelId: LayoutFlightPanelId; direction: 'open' | 'close' }> = []
    if (prev.previewVisible !== previewVisible) {
      transitions.push({ panelId: 'preview', direction: previewVisible ? 'open' : 'close' })
    }
    if (prev.detailsVisible !== detailsVisible) {
      transitions.push({ panelId: 'details', direction: detailsVisible ? 'open' : 'close' })
    }

    if (transitions.length === 0) return

    const fallbackContainerRect = containerRef.current?.getBoundingClientRect()
    const nextFlights: LayoutPanelFlightItem[] = []
    const revealAnims: Animation[] = []
    let hasOpen = false

    for (const { panelId, direction } of transitions) {
      const slotEl = panelId === 'preview' ? previewSlotRef.current : detailsSlotRef.current
      let rect: LayoutFlightRect | null = null

      if (direction === 'open') {
        hasOpen = true
        const measured = slotEl?.getBoundingClientRect()
        if (measured && (measured.width > 0 || measured.height > 0)) {
          rect = {
            top: measured.top,
            left: measured.left,
            width: measured.width,
            height: measured.height
          }
          lastPanelRectsRef.current[panelId] = rect
        }
        if (slotEl && typeof slotEl.animate === 'function') {
          revealAnims.push(
            slotEl.animate([{ opacity: 0 }, { offset: 0.45, opacity: 0.25 }, { opacity: 1 }], {
              duration: LAYOUT_OPEN_DURATION_MS,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
            })
          )
        }
      } else {
        rect = lastPanelRectsRef.current[panelId]
      }

      if (!rect) {
        rect = {
          top: fallbackContainerRect?.top ?? 120,
          left: fallbackContainerRect?.left ?? 320,
          width: fallbackContainerRect?.width
            ? Math.max(240, fallbackContainerRect.width * 0.35)
            : 360,
          height: fallbackContainerRect?.height || 480
        }
      }

      flightSeqRef.current += 1
      nextFlights.push({
        id: flightSeqRef.current,
        panelId,
        direction,
        rect
      })
    }

    if (hasOpen) {
      dispatchLayoutAnchorPulse('open')
    }

    setFlights(current => {
      const replacedIds = new Set(nextFlights.map(item => item.panelId))
      return [...current.filter(item => !replacedIds.has(item.panelId)), ...nextFlights]
    })

    return () => {
      revealAnims.forEach(anim => anim.cancel())
    }
  }, [targetPageId, effectiveWorkspaceId, previewVisible, detailsVisible])

  // 伴随区物理最小尺寸：使用紧凑下限，确保小屏三栏同显时各面板（含关闭按钮）均不被裁切溢出
  const companionMinSize = useMemo(() => {
    if (projection.collapsed.companion) return 0
    if (projection.primaryDirection === 'horizontal') {
      if (projection.companionDirection === 'horizontal') {
        const activeCount =
          (!projection.collapsed.preview ? 1 : 0) + (!projection.collapsed.details ? 1 : 0)
        return activeCount * 180
      }
      return 180
    }
    if (projection.companionDirection === 'vertical') {
      const activeCount =
        (!projection.collapsed.preview ? 1 : 0) + (!projection.collapsed.details ? 1 : 0)
      return activeCount * 120
    }
    return 120
  }, [projection])

  // 优先级：优先使用外部传入的 selectedFiles；若无则根据 selectedFileIds 计算；若均无则使用内部状态
  const selectedFiles = useMemo(() => {
    if (externalSelectedFiles !== undefined) {
      return (externalSelectedFiles || []) as FileItem[]
    }
    if (selectedFileIds !== undefined) {
      if (!selectedFileIds.length) return []
      const idSet = new Set(selectedFileIds)
      const matchedFiles = files.filter(f => idSet.has(f.id) || idSet.has(f.path))
      const matchedDirs = directories.filter(d => d.path && idSet.has(d.path))
      return [...matchedDirs, ...matchedFiles] as FileItem[]
    }
    return internalSelectedFiles
  }, [externalSelectedFiles, selectedFileIds, files, directories, internalSelectedFiles])

  // 受控模式下，外部 activeItem 是权威来源：其变化时同步内部 active 状态并退出跨目录外部检视
  const prevExternalActiveItemRef = useRef(externalActiveItem)
  useEffect(() => {
    if (externalActiveItem !== undefined) {
      setInternalActiveItem(externalActiveItem || null)
      if (prevExternalActiveItemRef.current !== externalActiveItem) {
        prevExternalActiveItemRef.current = externalActiveItem
        if (supportsExternalInspect) {
          useExternalInspectStore.getState().clearInspectOnPage(targetPageId)
        }
      }
    }
  }, [externalActiveItem, supportsExternalInspect, targetPageId])

  const handleFileSelect = useCallback(
    (filesOrItem: any, isFromCheckbox?: boolean) => {
      if (supportsExternalInspect) {
        useExternalInspectStore.getState().clearInspectOnPage(targetPageId)
      }
      let selectedList: any[] = []
      if (Array.isArray(filesOrItem)) {
        selectedList = filesOrItem
      } else if (filesOrItem) {
        selectedList = [filesOrItem]
      }

      // 非勾选框触发的单选：若该文件已在选中列表中，执行取消选中
      if (!isFromCheckbox && selectedList.length === 1) {
        const clickedItem = selectedList[0]
        const clickedId =
          typeof clickedItem === 'string' ? clickedItem : clickedItem?.path || clickedItem?.id
        const isAlreadySelected = selectedFiles.some(
          f => f.path === clickedId || String(f.id) === clickedId
        )

        if (isAlreadySelected) {
          setInternalSelectedFiles([])
          setInternalActiveItem(null)

          if (onSelectionChange) {
            onSelectionChange([])
          }
          if (externalOnFileSelect) {
            externalOnFileSelect([], isFromCheckbox)
          }
          return
        }
      }

      if (selectedList.length === 1) {
        const item = selectedList[0]
        setInternalActiveItem(typeof item === 'object' ? item : null)
      } else if (selectedList.length === 0) {
        setInternalActiveItem(null)
      }

      // 将 string 转换为实际对象（如果需要）
      const resolvedList: FileItem[] = selectedList.map(item => {
        if (typeof item === 'object') return item as FileItem
        const found = files.find(f => f.path === item || String(f.id) === item)
        if (found) return found
        const foundDir = directories.find(d => d.path === item)
        if (foundDir) return foundDir as any
        return { path: item, name: item.split(/[\\/]/).pop() || item } as any
      })

      setInternalSelectedFiles(resolvedList)

      if (onSelectionChange) {
        onSelectionChange(resolvedList)
      }

      if (externalOnFileSelect) {
        externalOnFileSelect(filesOrItem, isFromCheckbox)
      }
    },
    [
      externalOnFileSelect,
      onSelectionChange,
      selectedFiles,
      files,
      directories,
      supportsExternalInspect,
      targetPageId
    ]
  )

  const currentFile = useMemo(() => {
    const item = effectiveActiveItem || (selectedFiles.length === 1 ? selectedFiles[0] : null)
    if (item && !isDirectoryLikeItem(item)) {
      return item as FileItem
    }
    return null
  }, [effectiveActiveItem, selectedFiles])

  // 与下方分栏预览同步 effect 严格同源（仅消费 effectiveActiveItem，不经 currentFile 回退 selectedFiles[0]），
  // 防止切 Tab 或切虚拟目录后残留旧不可预览文件卡片。
  const unsupportedPreviewFile = useMemo<UnsupportedPreviewHint | null>(() => {
    const item = effectiveActiveItem
    if (!item || isDirectoryLikeItem(item)) return null
    const filePath = (item as any).originalPath || item.path
    if (!filePath) return null
    const fileName = (item as any).smartName || item.name || getFileNameFromPath(filePath) || ''
    const ext = resolvePreviewExtension({
      filePath,
      extension: (item as any).extension,
      fileName
    })
    if (getPreviewRouteType(ext) !== 'unsupported') return null
    return {
      filePath,
      fileName,
      extension: ext
    }
  }, [effectiveActiveItem])

  const getSelectedFiles = useCallback((): FileItem[] => {
    if (externalGetSelectedFiles) return externalGetSelectedFiles()
    return selectedFiles
  }, [externalGetSelectedFiles, selectedFiles])

  const prevEffectiveActiveItemRef = useRef<FileItem | DirectoryItem | null | undefined>(
    effectiveActiveItem
  )

  // 分栏预览同步：仅在明确激活具体单文件时触发预览，避免多选/全选时触发不必要的深度预览加载；
  // 当支持预览面板的页面由“有选中项”变为“取消选中”时，即使未显式传 showPreviewPanel 也同步清空预览，防止音视频后台继续播放
  useEffect(() => {
    const hadActiveItem = Boolean(prevEffectiveActiveItemRef.current)
    prevEffectiveActiveItemRef.current = effectiveActiveItem

    if (!pageId) return

    const canSyncPreview = showPreviewPanel
    const didDeselectWithPreviewAvailable =
      !showPreviewPanel &&
      !unavailableSet.has(PANEL_IDS.PREVIEW) &&
      hadActiveItem &&
      !effectiveActiveItem

    if (!canSyncPreview && !didDeselectWithPreviewAvailable) return

    const splitState = usePreviewOverlayStore.getState()
    const pageMode = splitState.pageStates[pageId]?.mode ?? 'split'
    if (pageMode !== 'split') return

    const hasPagePreview =
      Boolean(splitState.pageStates[pageId]?.filePath) ||
      (splitState.activePageId === pageId && Boolean(splitState.filePath))

    if (didDeselectWithPreviewAvailable) {
      if (hasPagePreview) {
        splitState.clearPreview(pageId)
      }
      return
    }

    const item = effectiveActiveItem
    if (item && (item.path || (item as any).originalPath) && !isDirectoryLikeItem(item)) {
      const filePath = (item as any).originalPath || item.path
      const fileName = (item as any).smartName || item.name || getFileNameFromPath(filePath) || ''
      const ext = resolvePreviewExtension({
        filePath,
        extension: (item as any).extension,
        fileName
      })
      const routeType = getPreviewRouteType(ext)
      if (routeType !== 'unsupported') {
        const targetCurrentTime = (item as any).currentTime ?? (item as any).matchedChunk?.startSec
        const targetHighlightRange =
          (item as any).highlightRange ??
          ((item as any).matchedChunk
            ? [(item as any).matchedChunk.startSec, (item as any).matchedChunk.endSec]
            : undefined)

        if (
          splitState.filePath !== filePath ||
          splitState.activePageId !== pageId ||
          splitState.currentTime !== targetCurrentTime
        ) {
          splitState.openPreview(filePath, fileName, ext, pageId, {
            currentTime: targetCurrentTime,
            highlightRange: targetHighlightRange
          })
        }
      } else if (hasPagePreview) {
        splitState.clearPreview(pageId)
      }
    } else if (hasPagePreview) {
      splitState.clearPreview(pageId)
    }
  }, [pageId, showPreviewPanel, unavailableSet, effectiveActiveItem])

  // 针对每页 & 每种视图模式单独保存卡片尺寸 (如: page_card_width_real-directory_grid)
  const pageCardWidthKey = pageId
    ? `page_card_width_${pageId}_${currentViewMode}`
    : `page_card_width_default_${currentViewMode}`

  const [gridCardWidth, setGridCardWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(pageCardWidthKey)
      if (saved) return Number(saved)
      // 若当前视图未单独配置过，搜索列表专属默认高度为 SEARCH_LIST_ROW_HEIGHT (104px)
      if (currentViewMode === 'search-list') return SEARCH_LIST_ROW_HEIGHT
      // 其它视图尝试使用通用的全局上一次配置
      const globalSaved = localStorage.getItem('file_explorer_grid_card_width')
      return globalSaved ? Number(globalSaved) : 120
    } catch (e) {
      logger.warn(LogCategory.RENDERER, '[FileExplorerLayout] 读取卡片尺寸配置失败:', e)
      return currentViewMode === 'search-list' ? SEARCH_LIST_ROW_HEIGHT : 120
    }
  })

  // 当切换视图模式或切换页面时，同步刷新读入该页面+该视图对应的卡片大小
  useEffect(() => {
    try {
      const saved = localStorage.getItem(pageCardWidthKey)
      if (saved) {
        setGridCardWidth(Number(saved))
      } else if (currentViewMode === 'search-list') {
        setGridCardWidth(SEARCH_LIST_ROW_HEIGHT)
      } else {
        const globalSaved = localStorage.getItem('file_explorer_grid_card_width')
        setGridCardWidth(globalSaved ? Number(globalSaved) : 120)
      }
    } catch (e) {
      logger.warn(LogCategory.RENDERER, '[FileExplorerLayout] 同步卡片尺寸配置失败:', e)
    }
  }, [pageCardWidthKey, currentViewMode])

  const handleGridCardWidthChange = useCallback(
    (newWidth: number) => {
      setGridCardWidth(newWidth)
      try {
        localStorage.setItem(pageCardWidthKey, String(newWidth))
        if (currentViewMode !== 'search-list') {
          localStorage.setItem('file_explorer_grid_card_width', String(newWidth))
        }
      } catch (e) {
        logger.warn(LogCategory.RENDERER, '[FileExplorerLayout] 持久化卡片尺寸失败:', e)
      }
    },
    [pageCardWidthKey, currentViewMode]
  )

  const layoutContext: FileExplorerLayoutContext = useMemo(
    () => ({
      viewMode: currentViewMode,
      setViewMode: handleViewModeChange,
      gridCardWidth,
      setGridCardWidth: handleGridCardWidthChange,
      selectedFiles,
      activeItem,
      totalCount: displayFiles.length + directories.length,
      files: displayFiles,
      directories
    }),
    [
      currentViewMode,
      handleViewModeChange,
      gridCardWidth,
      handleGridCardWidthChange,
      selectedFiles,
      activeItem,
      displayFiles,
      directories
    ]
  )

  return (
    <div
      ref={containerRef}
      id={id}
      className={cn(
        // 列表内容区改用独立表面令牌：亮色为纯白卡片面（比灰面 Toolbar 更亮），暗色沿用原 --background
        'flex flex-col h-full w-full overflow-hidden select-none bg-[var(--surface-list)]',
        className
      )}
    >
      <SplitPane
        direction={projection.primaryDirection}
        rawKey={true}
        storageKey={getDirectionalStorageKey(targetPageId, 'primary', projection.primaryDirection)}
        sections={[
          {
            id: 'file-list-main',
            type: 'flex' as const,
            defaultSize: layoutDef.primaryDefaultSize ?? 1.5,
            minSize: projection.primaryDirection === 'horizontal' ? 200 : 120,
            content: (
              <div
                data-testid="file-list-main"
                className="flex-1 flex flex-col h-full min-w-0 overflow-hidden relative"
              >
                {/* 1. 工具栏插槽 (renderToolbar) - 仅限定在第一个区块 (FileList 关联宽度) */}
                {renderToolbar && (
                  <div className="flex-shrink-0 border-b border-border bg-card">
                    {renderToolbar(layoutContext)}
                  </div>
                )}

                {/* 文件列表区域 */}
                <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden relative">
                  {isLoading && displayFiles.length === 0 && directories.length === 0 ? (
                    <Loading
                      type={
                        currentViewMode === 'search-list' || pageId === PAGE_IDS.SEARCH_OVERLAY
                          ? 'search'
                          : 'file-list'
                      }
                      title={
                        currentViewMode === 'search-list' || pageId === PAGE_IDS.SEARCH_OVERLAY
                          ? t('正在搜索...')
                          : t('正在加载文件...')
                      }
                      description={
                        currentViewMode === 'search-list' || pageId === PAGE_IDS.SEARCH_OVERLAY
                          ? t('正在检索文件名、标签与深度多模态语义内容...')
                          : t('正在读取目录内容与文件元数据...')
                      }
                    />
                  ) : displayFiles.length === 0 && directories.length === 0 && renderEmptyState ? (
                    renderEmptyState(layoutContext)
                  ) : displayFiles.length === 0 &&
                    directories.length === 0 &&
                    (pageId === PAGE_IDS.ANALYZED_DIRECTORY ||
                      pageId === PAGE_IDS.VIRTUAL_DIRECTORY) ? (
                    <EmptyState
                      icon="manage_search"
                      title={t('在此维度中未找到文件')}
                      description={t('当前维度标签下暂无匹配文件，请选择其他维度分类。')}
                    />
                  ) : (
                    <>
                      <FileList
                        files={displayFiles}
                        directories={directories}
                        loading={
                          isLoading &&
                          (loadingMode !== 'non-blocking' ||
                            (currentViewMode === 'search-list'
                              ? displayFiles.length === 0
                              : displayFiles.length === 0 && directories.length === 0))
                        }
                        selectionEnabled={selectionEnabled}
                        selectedFiles={selectedFiles}
                        activeItem={activeItem}
                        viewMode={currentViewMode}
                        onFileSelect={handleFileSelect}
                        onFileDoubleClick={onFileDoubleClick}
                        onDirectoryChange={onDirectoryChange || (() => {})}
                        currentPath={currentPath || ''}
                        isRealDirectory={isRealDirectory}
                        workspaceDirectoryPath={workspaceDirectoryPath}
                        refreshKey={refreshKey}
                        onBack={onBack}
                        onForward={onForward}
                        onUp={onUp}
                        navigationTrigger={navigationTrigger}
                        pageId={pageId}
                        gridCardWidth={gridCardWidth}
                        getSelectedFiles={externalGetSelectedFiles || getSelectedFiles}
                        hasMore={hasMore}
                        onLoadMore={onLoadMore}
                        sortBy={sortBy as any}
                        sortOrder={sortOrder}
                        disableClientSort={disableClientSort}
                        onSortChange={onSortChange}
                        showsmartName={showsmartName}
                        swapFileNameDisplay={swapFileNameDisplay}
                        gridShowFullFileName={gridShowFullFileName}
                        showAnalysisStatus={showAnalysisStatus}
                        firstItemGuideBadge={firstItemGuideBadge}
                      />
                      {/* 已有列表数据但正在切换筛选/刷新时的轻遮罩：保留旧列表防跳动，同时拦截误点击；流式搜索 non-blocking 模式严禁渲染 */}
                      {isLoading && loadingMode !== 'non-blocking' && (
                        <div
                          data-testid="file-list-loading-overlay"
                          aria-busy="true"
                          className="absolute inset-0 z-20 bg-background/45 backdrop-blur-[0.5px] transition-opacity duration-150 cursor-wait"
                        />
                      )}
                    </>
                  )}
                </div>

                {/* 状态栏插槽 (renderFooter) */}
                {renderFooter && (
                  <div className="flex-shrink-0 border-t border-border bg-card text-xs text-muted-foreground">
                    {renderFooter(layoutContext)}
                  </div>
                )}
              </div>
            )
          },
          {
            id: 'companion',
            type: 'flex' as const,
            defaultSize:
              projection.primaryDirection === projection.companionDirection &&
              !projection.collapsed.preview &&
              !projection.collapsed.details
                ? 2
                : 1,
            minSize: companionMinSize,
            collapsed: projection.collapsed.companion,
            collapsedSize: 0,
            content: (
              <SplitPane
                direction={projection.companionDirection}
                rawKey={true}
                storageKey={getDirectionalStorageKey(
                  targetPageId,
                  'companion',
                  projection.companionDirection
                )}
                sections={[
                  {
                    id: 'preview',
                    type: 'flex' as const,
                    defaultSize: layoutDef.companionDefaultSize ?? 1,
                    minSize: projection.companionDirection === 'horizontal' ? 180 : 120,
                    collapsed: projection.collapsed.preview,
                    collapsedSize: 0,
                    content: projection.collapsed.preview ? null : (
                      <div
                        ref={previewSlotRef}
                        data-testid="file-preview-slot"
                        className="h-full w-full relative flex flex-col overflow-hidden min-w-0 flex-1"
                      >
                        <SplitPreviewPanel
                          pageId={targetPageId}
                          unsupportedFile={unsupportedPreviewFile}
                          onClose={() =>
                            closePanel(
                              targetPageId,
                              PANEL_IDS.PREVIEW,
                              effectiveWorkspaceId,
                              effectiveWorkspaceConfig
                            )
                          }
                        />
                      </div>
                    )
                  },
                  {
                    id: 'details',
                    type: 'flex' as const,
                    defaultSize: 1,
                    minSize: projection.companionDirection === 'horizontal' ? 180 : 120,
                    collapsed: projection.collapsed.details,
                    collapsedSize: 0,
                    content: projection.collapsed.details ? null : (
                      <div
                        ref={detailsSlotRef}
                        data-testid="file-details-slot"
                        className="h-full w-full relative flex flex-col overflow-hidden min-w-0 flex-1"
                      >
                        <FileDetailsPanel
                          pageId={targetPageId}
                          item={
                            effectiveActiveItem ||
                            (selectedFiles.length > 0 ? selectedFiles[0] : undefined)
                          }
                          workspaceDirectoryPath={detailsWorkspaceDirectoryPath}
                          workspaceDirectoryType={workspaceDirectoryType}
                          currentDirectoryPath={
                            isRealDirectory ? currentPath : detailsWorkspaceDirectoryPath
                          }
                          onClose={() => {
                            closePanel(
                              targetPageId,
                              PANEL_IDS.DETAILS,
                              effectiveWorkspaceId,
                              effectiveWorkspaceConfig
                            )
                            onCloseDetailsPanel?.()
                          }}
                          onFileDeleted={onFileDeleted}
                          onFileUpdated={onFileUpdated}
                          onSelectTag={onSelectTag}
                          showPreview={true}
                          previewCollapsed={projection.collapsed.preview}
                        />
                      </div>
                    )
                  }
                ]}
              />
            )
          }
        ]}
      />
      <LayoutPanelFlightOverlay flights={flights} onFlightComplete={handleFlightComplete} />
    </div>
  )
}
