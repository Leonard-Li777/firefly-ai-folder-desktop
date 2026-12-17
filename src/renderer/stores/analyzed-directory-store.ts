import { create } from 'zustand'
import { isPathEqual, normalizeForCache } from '@firefly/shared'
import {
  FileItem,
  DirectoryItem,
  WorkspaceDirectory,
  DimensionGroup,
  DimensionTag,
  SelectedTag,
  SavedAnalyzedDirectory,
  AnalysisQueueItem
} from '@firefly/types'

export interface DimensionTreeSnapshot {
  dimensionGroups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  analyzedFilesCount?: number | null
  cachedAt: number
}

const DIMENSION_TREE_CACHE_MAX_ENTRIES = 10

function buildDimensionTreeCacheKey(workspacePath?: string, language = 'zh-CN'): string {
  return `${normalizeForCache(workspacePath || '')}::${language}`
}

interface AnalyzedDirectoryStore {
  // Current workspace directory
  currentWorkspaceDirectory: WorkspaceDirectory | null
  setCurrentWorkspaceDirectory: (directory: WorkspaceDirectory | null, language?: string) => void
  workspaceDirectories: WorkspaceDirectory[]
  setWorkspaceDirectories: (directories: WorkspaceDirectory[]) => void

  // Dimension groups and tags
  dimensionGroups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  setPathCountMap: (map?: Record<string, number>) => void
  setDimensionGroups: (groups: DimensionGroup[]) => void
  dimensionTreeCache: Map<string, DimensionTreeSnapshot>
  lastDimensionTreeCacheKey?: string
  currentLanguage: string
  cacheDimensionTreeSnapshot: (
    workspacePath: string | undefined,
    language: string,
    snapshot: Omit<DimensionTreeSnapshot, 'cachedAt'>
  ) => void
  getCachedDimensionTreeSnapshot: (
    workspacePath: string | undefined,
    language: string
  ) => DimensionTreeSnapshot | undefined
  invalidateDimensionTreeCache: (workspacePath?: string) => void

  // Selected tags for filtering
  selectedTags: SelectedTag[]
  setSelectedTags: (tags: SelectedTag[]) => void
  addSelectedTag: (tag: SelectedTag) => void
  removeSelectedTag: (
    dimensionId: number,
    tagValue?: string,
    parentTagValue?: string,
    codePath?: string
  ) => void
  clearSelectedTags: () => void

  // Filtered files
  filteredFiles: (FileItem | DirectoryItem)[]
  setFilteredFiles: (
    files:
      | (FileItem | DirectoryItem)[]
      | ((prev: (FileItem | DirectoryItem)[]) => (FileItem | DirectoryItem)[])
  ) => void
  totalFilesCount: number
  setTotalFilesCount: (count: number) => void

  // View settings
  sortBy:
    | 'name'
    | 'date'
    | 'size'
    | 'type'
    | 'smartName'
    | 'analysisStatus'
    | 'qualityScore'
    | 'author'
    | 'language'
  sortOrder: 'asc' | 'desc'
  viewMode: 'list' | 'grid' | 'waterfall' | 'search-list'
  setSortBy: (
    sortBy:
      | 'name'
      | 'date'
      | 'size'
      | 'type'
      | 'smartName'
      | 'analysisStatus'
      | 'qualityScore'
      | 'author'
      | 'language'
  ) => void
  setSortOrder: (order: 'asc' | 'desc') => void
  setViewMode: (mode: 'list' | 'grid' | 'waterfall' | 'search-list') => void

  // Saved virtual directories
  savedDirectories: SavedAnalyzedDirectory[]
  setSavedDirectories: (directories: SavedAnalyzedDirectory[]) => void
  addSavedDirectory: (directory: SavedAnalyzedDirectory) => void
  removeSavedDirectory: (id: string) => void
  loadSavedDirectory: (directory: SavedAnalyzedDirectory) => void

  // Loading state
  isLoading: boolean
  setIsLoading: (loading: boolean) => void

  // Selected item for details panel
  selectedItem: FileItem | DirectoryItem | null
  setSelectedItem: (item: FileItem | DirectoryItem | null) => void
  selectedFiles: (FileItem | DirectoryItem)[]
  setSelectedFiles: (files: (FileItem | DirectoryItem)[]) => void
  showDetailsPanel: boolean
  setShowDetailsPanel: (show: boolean) => void

  // New files notification
  hasNewFiles: boolean
  newFilesCount: number
  newAnalyzedPaths: Set<string>
  /** 每次有新完成文件入账时单调递增，供首次自动跳转等订阅方响应 */
  completedNotificationSeq: number
  /** 首次自动跳转后短促高亮顶部 Stepper「已分析」胶囊 */
  highlightAnalyzedStep: boolean
  setHasNewFiles: (hasNew: boolean, count?: number) => void
  setHighlightAnalyzedStep: (highlight: boolean) => void
  incrementNewFilesCount: (items: AnalysisQueueItem[]) => void
}

export const useAnalyzedDirectoryStore = create<AnalyzedDirectoryStore>((set, get) => ({
  // Initial state
  currentWorkspaceDirectory: null,
  workspaceDirectories: [],
  dimensionGroups: [],
  pathCountMap: undefined,
  dimensionTreeCache: new Map<string, DimensionTreeSnapshot>(),
  lastDimensionTreeCacheKey: undefined,
  currentLanguage: 'zh-CN',
  setPathCountMap: map => set({ pathCountMap: map }),
  selectedTags: [],
  filteredFiles: [],
  totalFilesCount: 0,
  sortBy: 'name',
  sortOrder: 'asc',
  viewMode: 'list',
  savedDirectories: [],
  isLoading: false,
  selectedItem: null,
  selectedFiles: [],
  showDetailsPanel: true,
  hasNewFiles: false,
  newFilesCount: 0,
  newAnalyzedPaths: new Set<string>(),
  completedNotificationSeq: 0,
  highlightAnalyzedStep: false,

  // Current workspace directory
  setCurrentWorkspaceDirectory: (directory, language) => {
    const prev = get().currentWorkspaceDirectory
    // 判断是否真正切换到不同工作目录（路径比较遵循 AGENTS.md 禁止归一化红线，统一走 shared isPathEqual）
    const isSwitching = !isPathEqual(prev?.path, directory?.path)

    if (isSwitching) {
      const {
        dimensionGroups,
        pathCountMap,
        dimensionTreeCache,
        lastDimensionTreeCacheKey,
        currentLanguage
      } = get()
      // 切换前将上一目录非空维度树回写快照缓存
      if (prev?.path && dimensionGroups.length > 0 && lastDimensionTreeCacheKey) {
        const nextCache = new Map(dimensionTreeCache)
        const existingPrev = nextCache.get(lastDimensionTreeCacheKey)
        nextCache.delete(lastDimensionTreeCacheKey)
        nextCache.set(lastDimensionTreeCacheKey, {
          dimensionGroups,
          pathCountMap,
          analyzedFilesCount: existingPrev?.analyzedFilesCount,
          cachedAt: Date.now()
        })
        if (nextCache.size > DIMENSION_TREE_CACHE_MAX_ENTRIES) {
          const oldestKey = nextCache.keys().next().value
          if (oldestKey !== undefined) nextCache.delete(oldestKey)
        }
        set({ dimensionTreeCache: nextCache })
      }

      // 切换目录：仅精确匹配目标语言快照，禁止跨语言 fallback 导致错误语种闪烁
      const targetLanguage = language || currentLanguage
      let restoredGroups: DimensionGroup[] = []
      let restoredPathCountMap: Record<string, number> | undefined = undefined
      if (directory?.path) {
        const preferredKey = buildDimensionTreeCacheKey(directory.path, targetLanguage)
        const matched = get().dimensionTreeCache.get(preferredKey)
        if (matched) {
          restoredGroups = matched.dimensionGroups
          restoredPathCountMap = matched.pathCountMap
        }
      }

      set({
        currentWorkspaceDirectory: directory,
        selectedTags: [],
        filteredFiles: [],
        totalFilesCount: 0,
        hasNewFiles: false,
        newFilesCount: 0,
        newAnalyzedPaths: new Set<string>(),
        dimensionGroups: restoredGroups,
        pathCountMap: restoredPathCountMap,
        selectedItem: null,
        selectedFiles: []
      })
    } else {
      // 同目录刷新（如 loadWorkspaceDirectories 轮询回调）：仅更新目录对象引用，保留用户当前选中预览与新分析提示状态
      set({
        currentWorkspaceDirectory: directory,
        selectedTags: [],
        filteredFiles: [],
        totalFilesCount: 0
      })
    }
  },

  setWorkspaceDirectories: directories => set({ workspaceDirectories: directories }),

  // Dimension groups
  setDimensionGroups: groups => set({ dimensionGroups: groups }),
  cacheDimensionTreeSnapshot: (workspacePath, language, snapshot) => {
    const key = buildDimensionTreeCacheKey(workspacePath, language)
    const nextCache = new Map(get().dimensionTreeCache)
    nextCache.delete(key)
    nextCache.set(key, {
      ...snapshot,
      cachedAt: Date.now()
    })
    if (nextCache.size > DIMENSION_TREE_CACHE_MAX_ENTRIES) {
      const oldestKey = nextCache.keys().next().value
      if (oldestKey !== undefined) nextCache.delete(oldestKey)
    }
    set({
      dimensionTreeCache: nextCache,
      lastDimensionTreeCacheKey: key,
      currentLanguage: language
    })
  },
  getCachedDimensionTreeSnapshot: (workspacePath, language) => {
    const key = buildDimensionTreeCacheKey(workspacePath, language)
    return get().dimensionTreeCache.get(key)
  },
  invalidateDimensionTreeCache: workspacePath => {
    const { dimensionTreeCache: prevCache, lastDimensionTreeCacheKey } = get()
    if (!workspacePath) {
      if (prevCache.size > 0 || lastDimensionTreeCacheKey !== undefined) {
        set({ dimensionTreeCache: new Map(), lastDimensionTreeCacheKey: undefined })
      }
      return
    }
    const prefix = `${normalizeForCache(workspacePath)}::`
    let changed = false
    const nextCache = new Map(prevCache)
    for (const key of nextCache.keys()) {
      if (key.startsWith(prefix)) {
        nextCache.delete(key)
        changed = true
      }
    }
    const clearLastKey = lastDimensionTreeCacheKey?.startsWith(prefix)
    if (changed || clearLastKey) {
      set({
        dimensionTreeCache: nextCache,
        ...(clearLastKey ? { lastDimensionTreeCacheKey: undefined } : {})
      })
    }
  },

  // Selected tags management
  setSelectedTags: tags => set({ selectedTags: tags }),
  addSelectedTag: tag => {
    const { selectedTags } = get()
    // Check if tag already exists (same dimensionId, tagValue and parentTagValue)
    const exists = selectedTags.some(
      t =>
        t.dimensionId === tag.dimensionId &&
        t.tagValue === tag.tagValue &&
        t.parentTagValue === tag.parentTagValue
    )
    if (!exists) {
      set({ selectedTags: [...selectedTags, tag] })
    }
  },

  removeSelectedTag: (
    dimensionId: number,
    tagValue?: string,
    parentTagValue?: string,
    codePath?: string
  ) => {
    const { selectedTags } = get()
    if (tagValue) {
      // Remove specific tag from dimension (match on parentTagValue too)
      // codePath 分支消歧（多父维度同名叶子跨分支串选防护）：携带时精确比对分支链，
      // 未携带（旧调用）维持原三字段口径，保证向后兼容
      const filtered = selectedTags.filter(
        t =>
          !(
            t.dimensionId === dimensionId &&
            t.tagValue === tagValue &&
            t.parentTagValue === parentTagValue &&
            (!codePath || !t.codePath || t.codePath === codePath)
          )
      )
      set({ selectedTags: filtered })
    } else {
      // Remove all tags from dimension (legacy behavior for backward compatibility)
      const filtered = selectedTags.filter(t => t.dimensionId !== dimensionId)
      set({ selectedTags: filtered })
    }
  },

  clearSelectedTags: () => set({ selectedTags: [] }),

  // Filtered files
  setFilteredFiles: filesOrFn => {
    if (typeof filesOrFn === 'function') {
      set(state => ({ filteredFiles: filesOrFn(state.filteredFiles) }))
    } else {
      set({ filteredFiles: filesOrFn })
    }
  },
  setTotalFilesCount: count => set({ totalFilesCount: count }),

  // View settings
  setSortBy: sortBy => set({ sortBy }),
  setSortOrder: order => set({ sortOrder: order }),
  setViewMode: mode => set({ viewMode: mode }),

  // Saved directories
  setSavedDirectories: directories => set({ savedDirectories: directories }),

  addSavedDirectory: directory => {
    const { savedDirectories } = get()
    set({ savedDirectories: [...savedDirectories, directory] })
  },

  removeSavedDirectory: id => {
    const { savedDirectories } = get()
    set({ savedDirectories: savedDirectories.filter(d => d.id !== id) })
  },

  loadSavedDirectory: directory => {
    set({
      selectedTags: directory.filter.selectedTags,
      sortBy: directory.filter.sortBy,
      sortOrder: directory.filter.sortOrder,
      viewMode: directory.filter.viewMode
    })
  },

  // Loading state
  setIsLoading: loading => set({ isLoading: loading }),

  // Selected item
  setSelectedItem: item => set({ selectedItem: item }),
  setSelectedFiles: files => set({ selectedFiles: files }),
  setShowDetailsPanel: show => set({ showDetailsPanel: show }),

  // New files notification
  setHasNewFiles: (hasNew, count) =>
    set({
      hasNewFiles: hasNew,
      newFilesCount: hasNew ? (count !== undefined ? count : get().newFilesCount) : 0,
      newAnalyzedPaths: hasNew ? get().newAnalyzedPaths : new Set<string>()
    }),
  setHighlightAnalyzedStep: highlight => set({ highlightAnalyzedStep: highlight }),
  incrementNewFilesCount: items => {
    const { newAnalyzedPaths, completedNotificationSeq } = get()
    const newPaths = new Set(newAnalyzedPaths)
    let added = false

    items.forEach(item => {
      if (item.path && !newPaths.has(item.path)) {
        newPaths.add(item.path)
        added = true
      }
    })

    if (added) {
      set({
        hasNewFiles: true,
        newAnalyzedPaths: newPaths,
        newFilesCount: newPaths.size,
        completedNotificationSeq: completedNotificationSeq + 1
      })
    }
  }
}))
