import { useCallback, useMemo } from 'react'
import { DirectoryItem, WorkspaceDirectory } from '@firefly/types'
import { t } from '@app/languages'
import { useAnalysisQueueStore } from '../../../../stores/analysis-queue-store'
import { GRID_MIN_COLUMN_WIDTH } from '../constants'
import { FileListProps, FileListViewMode, FileType, ListItemData, StickyGroupMode } from '../types'
import { FileGroupDescriptor, groupFileListItems } from '../utils/file-grouping'
import { formatDate, isImageFile } from '../utils'
import { formatFileSize, getFileIcon } from '../../FileItem'
import { PageId } from '../../../../constants/page-ids'
import type { OnboardingBadgeConfig } from '../../../../constants/onboarding-badges'
import { computeGridLayout } from '@pro/perf/file-list-layout-math'

/** 缓存自然数字+拼音序 Collator，避免每次排序重复构造 */
let cachedCollatorLocale = ''
let cachedCollator: Intl.Collator | null = null

export function getNaturalCollator(locale?: string): Intl.Collator {
  const rawLocale =
    locale || (typeof navigator !== 'undefined' ? navigator.language : '') || 'zh-CN'
  const effectiveLocale = rawLocale.toLowerCase().startsWith('zh') ? 'zh-CN-u-co-pinyin' : rawLocale
  if (cachedCollator && cachedCollatorLocale === effectiveLocale) {
    return cachedCollator
  }
  cachedCollatorLocale = effectiveLocale
  cachedCollator = new Intl.Collator(effectiveLocale, {
    numeric: true,
    sensitivity: 'base'
  })
  return cachedCollator
}

export interface UseFileListDerivedDataParams {
  files: FileType[]
  directories: DirectoryItem[]
  currentPath: string
  disableClientSort: boolean
  sortBy?: FileListProps['sortBy']
  sortOrder?: FileListProps['sortOrder']
  groupBy?: StickyGroupMode
  smartClusterMap?: ReadonlyMap<string, string>
  smartClusterLoading?: boolean
  isRealDirectory: boolean
  workspaceDirectoryPath?: string
  workspaceDirectories: WorkspaceDirectory[]
  currentWorkspaceDirectory: WorkspaceDirectory | null
  containerSize: { width: number; height: number }
  gridCardWidth: number
  viewMode: FileListViewMode
  selectedFiles: FileType[]
  selectionEnabled: boolean
  shouldShowField: (field: string) => boolean
  showAnalysisStatus: boolean
  columnWidths: Record<string, number>
  isPathEqual: (p1?: string | null, p2?: string | null) => boolean
  normalizeForCache: (path: string) => string
  stripTrailingSlash: (path: string) => string
  isSubPath: (parent: string, child: string) => boolean
}

export interface UseFileListDerivedDataResult {
  items: (DirectoryItem | FileType)[]
  groups: FileGroupDescriptor<DirectoryItem | FileType>[]
  searchListItems: (DirectoryItem | FileType)[]
  effectiveItems: (DirectoryItem | FileType)[]
  targetWorkspace: WorkspaceDirectory | null
  hasActiveIncludeRules: boolean
  hasIncludeRulesMismatch: boolean
  columnCount: number
  getAllFilesInDirectory: (dirPath: string) => (FileType | any)[]
  pathToIndexMap: Map<string, number>
  selectedPathsSet: Set<string>
  activeColumns: string[]
  totalWidth: number
  isAllSelected: boolean
}

/**
 * FileList 衍生数据 Hook：抽离列表排序、工作区包含规则判定、网格/瀑布流列计算与列宽聚合，
 * 完整保留各计算块的 useMemo / useCallback 语义。
 */
export function useFileListDerivedData({
  files,
  directories,
  currentPath,
  disableClientSort,
  sortBy,
  sortOrder,
  groupBy,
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
}: UseFileListDerivedDataParams): UseFileListDerivedDataResult {
  const sortedItems: (DirectoryItem | FileType)[] = useMemo(() => {
    const validFiles = Array.isArray(files) ? files : []
    const validDirs = Array.isArray(directories) ? directories : []
    const dirs = isRealDirectory
      ? validDirs.filter(dir => dir.parentPath === currentPath)
      : validDirs
    const allItems: (DirectoryItem | FileType)[] = [...dirs, ...validFiles]
    if (disableClientSort || !sortBy) return allItems

    // 如果按 analysisStatus 排序，先建立状态 Map，避免在 O(N log N) 次比较中反复 find
    let statusMap: Map<string, string> | null = null
    if (sortBy === 'analysisStatus') {
      statusMap = new Map()
      const queueItems = useAnalysisQueueStore.getState().snapshot.items
      for (const item of queueItems) {
        if (item?.path && item?.status) {
          statusMap.set(item.path, item.status)
        }
      }
    }

    const getStatus = (file: FileType): string => {
      if (statusMap) {
        const s = statusMap.get(file.path)
        if (s) return s
      }
      return file.isAnalyzed ? 'completed' : ''
    }

    // Schwartzian Transform：一次性预提取排序键（O(N)），避免 O(N log N) 次 Date 构造与字符串分配
    const collator = getNaturalCollator()
    const isNumericSort =
      sortBy === 'size' ||
      sortBy === 'modified' ||
      sortBy === 'analyzedAt' ||
      sortBy === 'qualityScore'

    const parseTimestamp = (raw?: string | number | Date): number => {
      if (!raw) return 0
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0
      const ts = Date.parse(String(raw))
      return Number.isNaN(ts) ? 0 : ts
    }

    const decorated = allItems.map((item, idx) => {
      const isDir = 'isDirectory' in item && Boolean(item.isDirectory)
      let numKey = 0
      let strKey = ''

      switch (sortBy) {
        case 'name':
          strKey = item.name || ''
          break
        case 'size':
          numKey = isDir ? 0 : (item as FileType).size || 0
          break
        case 'modified':
          numKey = parseTimestamp(item.modifiedAt)
          break
        case 'analyzedAt': {
          const f = item as any
          numKey = isDir ? 0 : parseTimestamp(f?.lastAnalyzedAt || f?.analyzedAt)
          break
        }
        case 'type':
          strKey = isDir ? '00_dir' : (item as FileType).extension || ''
          break
        case 'smartName':
          strKey = isDir ? item.name || '' : (item as FileType).smartName || item.name || ''
          break
        case 'qualityScore':
          numKey = isDir ? 0 : (item as FileType).qualityScore || 0
          break
        case 'author':
          strKey = isDir ? '' : (item as FileType).author || ''
          break
        case 'language':
          strKey = isDir ? '' : (item as FileType).language || ''
          break
        case 'analysisStatus':
          strKey = isDir ? '' : getStatus(item as FileType)
          break
        default:
          break
      }

      return { item, idx, isDir, numKey, strKey }
    })

    const dirSign = sortOrder === 'asc' ? 1 : -1
    decorated.sort((a, b) => {
      // 1. 文件夹始终优先于文件
      if (a.isDir !== b.isDir) {
        return a.isDir ? -1 : 1
      }
      // 2. 同类按预提排序键比较
      if (isNumericSort) {
        if (a.numKey !== b.numKey) {
          return (a.numKey < b.numKey ? -1 : 1) * dirSign
        }
      } else {
        const cmp = collator.compare(a.strKey, b.strKey)
        if (cmp !== 0) return cmp * dirSign
      }
      return a.idx - b.idx
    })

    return decorated.map(d => d.item)
  }, [directories, files, currentPath, disableClientSort, sortBy, sortOrder, isRealDirectory])

  // 分组聚合（保持组内相对排序不变，waterfall 视图强制不分组）
  const { groupedItems: items, groups } = useMemo(() => {
    const effectiveMode: StickyGroupMode =
      !groupBy || groupBy === 'none' || viewMode === 'waterfall' ? 'none' : groupBy
    if (effectiveMode === 'none') {
      return {
        groupedItems: sortedItems,
        groups: [] as FileGroupDescriptor<DirectoryItem | FileType>[]
      }
    }
    return groupFileListItems(sortedItems, effectiveMode, Date.now(), {
      smartClusterMap,
      smartClusterLoading,
      normalizePath: normalizeForCache
    })
  }, [sortedItems, groupBy, viewMode, smartClusterMap, smartClusterLoading, normalizeForCache])

  // 搜索列表模式下 1:1 对齐物理文件，无需展平多行，卡片第三行以横向画廊呈现多切片
  const searchListItems: (DirectoryItem | FileType)[] = items
  const effectiveItems: (DirectoryItem | FileType)[] = items

  // 匹配当前真实目录对应的工作区配置
  const targetWorkspace = useMemo(() => {
    if (!isRealDirectory) return null
    const searchPath = workspaceDirectoryPath || currentPath
    if (searchPath) {
      const matched = workspaceDirectories.find(
        w =>
          w.path &&
          (isPathEqual(w.path, searchPath) || (isSubPath && isSubPath(w.path, searchPath)))
      )
      if (matched) return matched
    }
    return currentWorkspaceDirectory
  }, [
    isRealDirectory,
    workspaceDirectoryPath,
    currentPath,
    workspaceDirectories,
    currentWorkspaceDirectory,
    isPathEqual,
    isSubPath
  ])

  // 检查当前工作目录是否配置了非空包含规则 (customIncludeRules 或 whitelist_patterns)
  const hasActiveIncludeRules = useMemo(() => {
    if (!isRealDirectory || !targetWorkspace) return false
    // 1. 优先检查 workspace.whitelist_patterns
    let rawWhitelist = targetWorkspace.whitelist_patterns
    if (typeof rawWhitelist === 'string') {
      try {
        rawWhitelist = JSON.parse(rawWhitelist)
      } catch {
        rawWhitelist = []
      }
    }
    if (Array.isArray(rawWhitelist) && rawWhitelist.length > 0) {
      return true
    }

    // 2. 检查 workspace_config.customIncludeRules (直接解析原始 JSON，防 parseWorkspaceConfig 状态降级抹杀)
    if (targetWorkspace.workspace_config) {
      try {
        let rawCfg = targetWorkspace.workspace_config
        if (typeof rawCfg === 'string') {
          rawCfg = JSON.parse(rawCfg)
        }
        const includeRules = (rawCfg as any)?.customIncludeRules
        if (Array.isArray(includeRules) && includeRules.length > 0) {
          return true
        }
      } catch {
        // 安全忽略 JSON 解析异常
      }
    }
    return false
  }, [isRealDirectory, targetWorkspace])

  const hasIncludeRulesMismatch = isRealDirectory && items.length === 0 && hasActiveIncludeRules

  const columnCount = useMemo(() => {
    return computeGridLayout(containerSize.width, gridCardWidth, false, GRID_MIN_COLUMN_WIDTH)
      .columnCount
  }, [containerSize.width, gridCardWidth])

  // 归一化路径 → 列表索引 O(1) 映射表，供键盘导航与焦点滚动使用
  const pathToIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    for (let i = 0; i < items.length; i++) {
      const p = items[i]?.path
      if (p) {
        map.set(normalizeForCache(p), i)
      }
    }
    return map
  }, [items, normalizeForCache])

  // 单次 O(N) 扫描收集目标目录及其所有后代子项，替代原 O(D * N) 队列嵌套 filter
  const getAllFilesInDirectory = useCallback(
    (dirPath: string): (FileType | any)[] => {
      const result: (FileType | any)[] = []
      const cleanRoot = stripTrailingSlash(dirPath)
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        const itemPath = item?.path
        if (!itemPath) continue
        if (isPathEqual(itemPath, cleanRoot) || isSubPath(cleanRoot, itemPath)) {
          result.push(item)
        }
      }
      return result
    },
    [items, isPathEqual, stripTrailingSlash, isSubPath]
  )

  const selectedPathsSet = useMemo(() => {
    const set = new Set<string>()
    if (Array.isArray(selectedFiles)) {
      for (let i = 0; i < selectedFiles.length; i++) {
        const f = selectedFiles[i]
        // 仅以 path 作为归一化键：与列表 item.path 的渲染判定口径保持一致，
        // 避免 id / path 混用导致匹配不到而出现「已全选但复选框未勾选」的假阴性
        const p = typeof f === 'string' ? f : f?.path
        const normalized = p ? normalizeForCache(p) : ''
        if (normalized) set.add(normalized)
      }
    }
    return set
  }, [selectedFiles, normalizeForCache])

  const activeColumns = useMemo(() => {
    const cols = []
    if (selectionEnabled !== false) {
      cols.push('checkbox')
    }
    cols.push('name')
    if (shouldShowField('qualityScore')) cols.push('qualityScore')
    if (shouldShowField('description')) cols.push('description')
    if (shouldShowField('tags')) cols.push('tags')
    if (shouldShowField('author')) cols.push('author')
    if (shouldShowField('language')) cols.push('language')
    if (showAnalysisStatus) cols.push('analysisStatus')
    if (shouldShowField('analyzedAt')) cols.push('analyzedAt')
    cols.push('modified', 'type', 'size')
    return cols
  }, [selectionEnabled, shouldShowField, showAnalysisStatus])

  const totalWidth = useMemo(() => {
    return activeColumns.reduce((sum, col) => sum + (columnWidths[col] || 100), 0)
  }, [activeColumns, columnWidths])

  const isAllSelected = useMemo(() => {
    if (items.length === 0) return false
    return items.every(item => item.path && selectedPathsSet.has(normalizeForCache(item.path)))
  }, [items, selectedPathsSet, normalizeForCache])

  return {
    items,
    groups,
    searchListItems,
    effectiveItems,
    targetWorkspace,
    hasActiveIncludeRules,
    hasIncludeRulesMismatch,
    columnCount,
    getAllFilesInDirectory,
    pathToIndexMap,
    selectedPathsSet,
    activeColumns,
    totalWidth,
    isAllSelected
  }
}

export interface UseFileListItemDataParams {
  effectiveItems: (DirectoryItem | FileType)[]
  selectedFiles: FileType[]
  selectedPathsSet: Set<string>
  activeItem?: FileType | DirectoryItem | null
  stableOnFileSelect: (
    files: (FileType | DirectoryItem | string)[],
    isFromCheckbox?: boolean
  ) => void
  stableGetSelectedFiles: () => FileType[]
  stableOnDirectoryChange: (path: string) => void
  isPathEqual: (p1?: string | null, p2?: string | null) => boolean
  workspaceDirectoryPath?: string
  normalizeForCache: (path: string) => string
  refreshKey?: number
  showAnalysisStatus: boolean
  showsmartName: boolean
  swapFileNameDisplay: boolean
  gridShowFullFileName: boolean
  getAllFilesInDirectory: (dirPath: string) => (FileType | DirectoryItem)[]
  shouldShowField: (field: string) => boolean
  getFieldLabel: (field: string) => string
  handleContextMenu: (e: React.MouseEvent, item: FileType | DirectoryItem) => void
  handleItemClick: (index: number, e: React.MouseEvent) => void
  selectionEnabled: boolean
  viewMode: FileListViewMode
  columnWidths: Record<string, number>
  totalWidth: number
  pageId?: PageId
  containerWidth: number
  columnCount: number
  gridCardWidth: number
  listRowHeight: number
  listFontSize: number
  searchListRowHeight: number
  effectiveSearchListWidth: number
  searchKeyword: string
  searchTokens: string[]
  isFreeTier: boolean
  firstItemGuideBadge?: OnboardingBadgeConfig
}

export interface UseFileListItemDataResult {
  itemData: ListItemData
  searchListData: ListItemData
  gridData: ListItemData & { columnCount: number; columnWidth: number }
}

/**
 * FileList 列表与网格数据载荷装配 Hook：完整保留 itemData / gridData 的 useMemo 语义，
 * 确保 react-window 行/单元格 Memo Bailout 稳定性。
 */
export function useFileListItemData({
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
  containerWidth,
  columnCount,
  gridCardWidth,
  listRowHeight,
  listFontSize,
  searchListRowHeight,
  effectiveSearchListWidth,
  searchKeyword,
  searchTokens,
  isFreeTier,
  firstItemGuideBadge
}: UseFileListItemDataParams): UseFileListItemDataResult {
  const itemData: ListItemData = useMemo(
    () => ({
      items: effectiveItems,
      selectedFiles,
      selectedPathsSet,
      activeItem,
      onFileSelect: stableOnFileSelect,
      getSelectedFiles: stableGetSelectedFiles,
      onDirectoryChange: stableOnDirectoryChange,
      getFileIcon,
      formatFileSize,
      formatDate,
      isPathEqual,
      workspaceDirectoryPath: workspaceDirectoryPath || null,
      normalizeForCache,
      refreshKey: refreshKey || 0,
      showAnalysisStatus,
      showsmartName,
      swapFileNameDisplay,
      gridShowFullFileName,
      isImageFile,
      getAllFilesInDirectory,
      shouldShowField,
      getFieldLabel,
      onContextMenu: handleContextMenu,
      onItemClick: handleItemClick,
      selectionEnabled,
      viewMode,
      t,
      columnWidths,
      totalWidth,
      pageId,
      containerWidth,
      listRowHeight,
      listFontSize,
      searchKeyword,
      searchTokens,
      isFreeTier,
      firstItemGuideBadge
    }),
    [
      effectiveItems,
      selectedFiles,
      selectedPathsSet,
      activeItem,
      stableOnFileSelect,
      stableGetSelectedFiles,
      stableOnDirectoryChange,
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
      isPathEqual,
      selectionEnabled,
      viewMode,
      columnWidths,
      totalWidth,
      pageId,
      containerWidth,
      listRowHeight,
      listFontSize,
      searchKeyword,
      searchTokens,
      isFreeTier,
      firstItemGuideBadge
    ]
  )

  const searchListData: ListItemData = useMemo(
    () => ({
      ...itemData,
      viewMode: 'search-list',
      containerWidth: effectiveSearchListWidth,
      searchListRowHeight
    }),
    [itemData, effectiveSearchListWidth, searchListRowHeight]
  )

  const gridData = useMemo(
    () => ({
      ...itemData,
      columnCount,
      columnWidth:
        containerWidth > 0
          ? Math.min(
              gridCardWidth || GRID_MIN_COLUMN_WIDTH || 160,
              Math.max(0, containerWidth - 24) / Math.max(1, columnCount)
            )
          : gridCardWidth || GRID_MIN_COLUMN_WIDTH || 160
    }),
    [itemData, columnCount, containerWidth, gridCardWidth]
  )

  return { itemData, searchListData, gridData }
}
