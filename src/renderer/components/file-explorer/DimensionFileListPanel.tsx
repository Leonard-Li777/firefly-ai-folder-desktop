import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { SelectedTag, FileItem as FileType, UnionMode } from '@firefly/types'
import { FileList } from './FileList'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { MaterialIcon, cn } from '../../lib/utils'
import { t } from '@app/languages'
import { FileExplorerLayout } from './FileExplorerLayout'
import { PageId, PAGE_IDS } from '../../constants/page-ids'
import { EmptyState } from '../common/EmptyState'
import { CardSizePopover } from '../common/CardSizePopover'
import { MiniViewDisplaySettingsPopover } from '../common/MiniViewDisplaySettingsPopover'
import { LogCategory, logger } from '@firefly/shared'
import { toast } from '../common/Toast'
import { useConfigStore } from '../../stores/config-store'
import { makeTagKey } from './dimension-tree-utils'
import { getEditionPolicy } from '@shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '@shared/full-edition-url'
import { getAppRegion } from '../../lib/app-region'
import { openExternalLink } from '../../lib/external-link'

interface DimensionFileListPanelProps {
  // Data source config
  workspaceId?: number | string
  workspaceDirectoryPath?: string
  virtualDirectoryId?: number

  // Selected tags & callbacks
  selectedTags: SelectedTag[]
  isMultiSelectMode: boolean
  removeSelectedTag: (
    dimensionId: number,
    tagValue?: string,
    parentTagValue?: string,
    codePath?: string
  ) => void
  toggleTagSelection: (
    dimensionId: number,
    tagValue: string,
    parentTagValue?: string,
    codePath?: string
  ) => void
  clearSelectedTags: () => void

  // File selection & active preview item callbacks
  activeItem: any | null
  setActiveItem: (item: any | null) => void
  selectedFiles: any[]
  setSelectedFiles: (files: any[]) => void

  // Optional: show organize button (only in AnalyzedDirectory)
  showOrganizeButton?: boolean
  onStartOrganize?: () => void
  isOrganizeMode?: boolean
  onOrganizeSelected?: () => void

  // 刷新触发器：当父级检测到新的分析完成时递增，触发文件列表重新加载
  refreshKey?: number

  // 当前路由路径，用于 keepalive 场景下检测页面重新可见
  currentPath?: string

  // 标签筛选模式：并集或交集
  unionMode?: UnionMode

  // FileExplorerLayout 三分栏相关属性
  showDetailsPanel?: boolean
  showPreviewPanel?: boolean
  onCloseDetailsPanel?: () => void
  onSelectProfileTag?: (tag: import('@firefly/types').DirectoryProfileTopTag) => void
  onFileDeleted?: () => void
  onFileUpdated?: () => void
  workspaceDirectoryType?: 'SPEEDY' | 'PRIVATE'
  pageId?: PageId
  isDetailsUnavailable?: boolean
  /** 筛选加载态变更回调：isPending 为 0ms 即时态（驱动左侧标签小转圈），isDelayedLoading 为延迟态（驱动右侧轻遮罩与顶栏通栏条） */
  onLoadingStateChange?: (state: { isPending: boolean; isDelayedLoading: boolean }) => void
}

const PAGE_SIZE = 100
/** 延迟显示右侧轻遮罩与顶栏通栏 loading 条的阈值（毫秒）：极快查询不闪烁，慢查询明确反馈 */
const LOADING_DELAY_MS = 120
/** 标签筛选结果客户端 LRU 缓存容量：切回已浏览标签时 0ms 瞬切，同时后台静默刷新 */
const FILTER_CACHE_MAX = 40

interface FilterCacheEntry {
  items: FileType[]
  total: number
}

function buildFilterCacheKey(params: {
  workspaceId?: number | string
  workspaceDirectoryPath?: string
  virtualDirectoryId?: number
  sortBy: string
  sortOrder: string
  unionMode: string
  selectedTags: SelectedTag[]
}): string {
  const tagPart = params.selectedTags
    .map(
      t =>
        `${t.dimensionId}|${t.code || ''}|${t.codePath || ''}|${t.tagValue}|${t.isLifted ? '1' : '0'}`
    )
    .join(',')
  return `${params.workspaceId ?? ''}|${params.workspaceDirectoryPath || ''}|${params.virtualDirectoryId ?? ''}|${params.sortBy}|${params.sortOrder}|${params.unionMode}|${tagPart}`
}

export const DimensionFileListPanel: React.FC<DimensionFileListPanelProps> = ({
  workspaceId,
  workspaceDirectoryPath,
  virtualDirectoryId,
  selectedTags,
  isMultiSelectMode,
  removeSelectedTag,
  toggleTagSelection,
  clearSelectedTags,
  activeItem,
  setActiveItem,
  selectedFiles,
  setSelectedFiles,
  showOrganizeButton = false,
  onStartOrganize,
  isOrganizeMode = false,
  onOrganizeSelected,
  refreshKey = 0,
  currentPath,
  unionMode = 'union',
  showDetailsPanel = true,
  showPreviewPanel = false,
  onCloseDetailsPanel,
  onSelectProfileTag,
  onFileDeleted,
  onFileUpdated,
  workspaceDirectoryType,
  pageId = PAGE_IDS.ANALYZED_DIRECTORY,
  isDetailsUnavailable = false,
  onLoadingStateChange
}) => {
  const editionPolicy = getEditionPolicy()
  const hasOrganize = editionPolicy.hasCapability('organize')
  const batchOrganizeUpgradeSlot = editionPolicy.resolveUpgradeSlot('file_list_batch_organize')
  const [filteredFiles, setFilteredFiles] = useState<FileType[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [sortBy, setSortBy] = useState<'name' | 'size' | 'modified' | 'qualityScore'>('modified')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')
  const [totalFilesCount, setTotalFilesCount] = useState(0)
  const [viewMode, setViewMode] = useState<'list' | 'grid' | 'waterfall'>('grid')

  const loadingMoreRef = useRef(false)
  const requestSeqRef = useRef(0)
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const filterCacheRef = useRef<Map<string, FilterCacheEntry>>(new Map())
  const prevRefreshKeyRef = useRef(refreshKey)
  const filteredFilesRef = useRef<FileType[]>([])
  filteredFilesRef.current = filteredFiles
  const onLoadingStateChangeRef = useRef(onLoadingStateChange)
  onLoadingStateChangeRef.current = onLoadingStateChange
  const lastEmittedLoadingRef = useRef<{ isPending: boolean; isDelayedLoading: boolean }>({
    isPending: false,
    isDelayedLoading: false
  })

  const emitLoadingState = useCallback((isPending: boolean, isDelayedLoading: boolean) => {
    const prev = lastEmittedLoadingRef.current
    if (prev.isPending === isPending && prev.isDelayedLoading === isDelayedLoading) return
    lastEmittedLoadingRef.current = { isPending, isDelayedLoading }
    onLoadingStateChangeRef.current?.({ isPending, isDelayedLoading })
  }, [])

  const updateConfigValue = useConfigStore(state => state.updateConfigValue)
  const config = useConfigStore(state => state.config)

  useEffect(() => {
    if (config?.DEFAULT_VIEW) {
      setViewMode(config.DEFAULT_VIEW as any)
    }
  }, [config?.DEFAULT_VIEW])

  useEffect(() => {
    return () => {
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current)
        loadingTimerRef.current = null
      }
      emitLoadingState(false, false)
    }
  }, [emitLoadingState])

  const loadFilteredFiles = useCallback(
    async (isLoadMore = false, bypassCache = false) => {
      if (isLoadMore) {
        if (loadingMoreRef.current) return
        loadingMoreRef.current = true
      }

      const seq = ++requestSeqRef.current
      const cacheKey = buildFilterCacheKey({
        workspaceId,
        workspaceDirectoryPath,
        virtualDirectoryId,
        sortBy,
        sortOrder,
        unionMode,
        selectedTags
      })

      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current)
        loadingTimerRef.current = null
      }

      let hitCache = false
      if (!isLoadMore && !bypassCache) {
        const cached = filterCacheRef.current.get(cacheKey)
        if (cached) {
          hitCache = true
          // LRU 刷新位置
          filterCacheRef.current.delete(cacheKey)
          filterCacheRef.current.set(cacheKey, cached)
          setFilteredFiles(cached.items)
          setTotalFilesCount(cached.total)
          setIsLoading(false)
          emitLoadingState(false, false)
        }
      }

      try {
        const currentCount = filteredFilesRef.current.length
        if (isLoadMore) {
          setIsLoadingMore(true)
        } else if (!hitCache) {
          // 未命中缓存时：0ms 立即通知外层（驱动左侧标签小转圈），超过 120ms 再展示右侧轻遮罩与顶栏通栏条
          setIsLoading(false)
          emitLoadingState(true, false)
          loadingTimerRef.current = setTimeout(() => {
            if (seq === requestSeqRef.current) {
              setIsLoading(true)
              emitLoadingState(true, true)
            }
          }, LOADING_DELAY_MS)
        }

        const currentOffset = isLoadMore ? currentCount : 0

        const result = await window.electronAPI!.analyzedDirectory.getFilteredFilesPaged({
          selectedTags,
          sortBy: sortBy === 'modified' ? 'modifiedAt' : sortBy,
          sortOrder,
          workspaceId,
          workspaceDirectoryPath,
          virtualDirectoryId,
          limit: PAGE_SIZE,
          offset: currentOffset,
          unionMode
        })

        // 丢弃已被后续点击取代的过期请求，防快速连点标签结果串台
        if (seq !== requestSeqRef.current) return

        const items = result.items || []
        const total = result.total || 0

        if (isLoadMore) {
          setFilteredFiles(prev => [...prev, ...items])
        } else {
          // 写入 LRU 缓存
          if (filterCacheRef.current.size >= FILTER_CACHE_MAX) {
            const oldestKey = filterCacheRef.current.keys().next().value
            if (oldestKey !== undefined) filterCacheRef.current.delete(oldestKey)
          }
          filterCacheRef.current.set(cacheKey, { items, total })
          setFilteredFiles(items)
        }
        setTotalFilesCount(total)
      } catch (error) {
        if (seq === requestSeqRef.current) {
          logger.error(LogCategory.VIRTUAL_DIRECTORY, '加载已过滤文件失败:', error)
          toast.error(t('加载文件列表失败，请重试'))
        }
      } finally {
        if (isLoadMore) {
          loadingMoreRef.current = false
          setIsLoadingMore(false)
        }
        if (seq === requestSeqRef.current) {
          if (loadingTimerRef.current) {
            clearTimeout(loadingTimerRef.current)
            loadingTimerRef.current = null
          }
          setIsLoading(false)
          emitLoadingState(false, false)
        }
      }
    },
    [
      selectedTags,
      sortBy,
      sortOrder,
      workspaceId,
      workspaceDirectoryPath,
      virtualDirectoryId,
      unionMode,
      emitLoadingState
    ]
  )

  // 合并原本重复的两个 useEffect，避免每次点击标签连续发起 2 次相同 IPC
  useEffect(() => {
    const refreshChanged = prevRefreshKeyRef.current !== refreshKey
    prevRefreshKeyRef.current = refreshKey
    if (refreshChanged) {
      filterCacheRef.current.clear()
    }
    if (
      !currentPath ||
      currentPath === '/analyzed-directory' ||
      currentPath === '/virtual-directory' ||
      currentPath === '/organize'
    ) {
      loadFilteredFiles(false, refreshChanged)
    }
  }, [refreshKey, currentPath, loadFilteredFiles])

  // 监听全局标签/智能文件名/文件变动事件，失效缓存并自动刷新列表
  useEffect(() => {
    const handleGlobalUpdate = () => {
      filterCacheRef.current.clear()
      loadFilteredFiles(false, true)
    }
    window.addEventListener('tags-updated', handleGlobalUpdate)
    window.addEventListener('tags:updated', handleGlobalUpdate)
    window.addEventListener('smartname-updated', handleGlobalUpdate)
    window.addEventListener('files-updated', handleGlobalUpdate)
    return () => {
      window.removeEventListener('tags-updated', handleGlobalUpdate)
      window.removeEventListener('tags:updated', handleGlobalUpdate)
      window.removeEventListener('smartname-updated', handleGlobalUpdate)
      window.removeEventListener('files-updated', handleGlobalUpdate)
    }
  }, [loadFilteredFiles])

  const handleLoadMore = useCallback(() => {
    if (!loadingMoreRef.current && filteredFilesRef.current.length < totalFilesCount) {
      loadFilteredFiles(true)
    }
  }, [totalFilesCount, loadFilteredFiles])

  // 选区有效投影自愈状态机 (Spec §3.2.6 & ISS-01)
  // 过滤条件变更时自动收敛选区，严禁将不可见孤儿文件下推至后续批量动作
  useEffect(() => {
    if (!selectedFiles || selectedFiles.length === 0) return
    const visiblePathSet = new Set(filteredFiles.map(f => f.path).filter(Boolean))
    const hasOrphans = selectedFiles.some(f => !visiblePathSet.has(f.path))
    if (hasOrphans) {
      const reconciled = selectedFiles.filter(f => visiblePathSet.has(f.path))
      setSelectedFiles(reconciled)
    }
  }, [filteredFiles, selectedFiles, setSelectedFiles])

  const handleSortChange = useCallback((newSortBy: string, newSortOrder: 'asc' | 'desc') => {
    setSortBy(newSortBy === 'modified' ? 'modified' : (newSortBy as any))
    setSortOrder(newSortOrder)
  }, [])

  const lastSelectedItemRef = useRef<any>(null)
  const selectedFilesRef = useRef<any[]>(selectedFiles)
  selectedFilesRef.current = selectedFiles

  const handleFileSelect = useCallback(
    (newSelection: any[], isFromCheckbox = false) => {
      const normalize =
        window.electronAPI?.utils?.normalizeForCache ||
        ((p: string) => p.toLowerCase().replace(/[\\/]+$/, ''))

      // 建立 O(1) 查找 Map，避免 O(N^2) 嵌套查找
      const fileMap = new Map<string, FileType>()
      filteredFiles.forEach(f => {
        if (f?.path) fileMap.set(normalize(f.path), f)
      })

      if (isFromCheckbox) {
        // 当前页数据查找表（用于把路径/字符串还原为完整文件对象）
        const pageMap = new Map<string, FileType>()
        filteredFiles.forEach(f => {
          if (f?.path) pageMap.set(normalize(f.path), f)
        })
        // 全量选中项查找表：使用 selectedFilesRef 避免闭包过期，与既有多页选中项合并而非整体覆盖
        const selectedMap = new Map<string, FileType>()
        selectedFilesRef.current.forEach(f => {
          const p = typeof f === 'string' ? f : f?.path
          if (p) selectedMap.set(normalize(p), f as FileType)
        })

        const resolvedSelection: FileType[] = []
        for (const item of newSelection) {
          if (item && typeof item === 'object' && 'path' in item) {
            resolvedSelection.push(item as FileType)
            continue
          }
          const pathStr = typeof item === 'string' ? item : item?.path
          if (!pathStr) continue
          const found = fileMap.get(normalize(pathStr)) || pageMap.get(normalize(pathStr))
          if (found) resolvedSelection.push(found)
        }

        // 以「当前页最新勾选结果」为基准，合并保留其它页已选中的文件
        const resolvedPaths = new Set(resolvedSelection.map(f => normalize(f?.path)))
        const pagePaths = new Set(filteredFiles.map(f => normalize(f?.path)))
        const mergedSelection = [...resolvedSelection]
        selectedMap.forEach((file, key) => {
          if (!pagePaths.has(key) && !resolvedPaths.has(key)) {
            mergedSelection.push(file)
          }
        })

        setSelectedFiles(mergedSelection)
        // 多选/全选时不强行修改 activeItem 触发单文件深度预览
        if (newSelection.length === 1) {
          const single = mergedSelection.find(f => resolvedPaths.has(normalize(f?.path)))
          lastSelectedItemRef.current = single || mergedSelection[0]
          setActiveItem(single || mergedSelection[0])
        } else if (newSelection.length === 0) {
          lastSelectedItemRef.current = null
          setActiveItem(null)
        }
      } else if (newSelection.length > 0) {
        const first = newSelection[0]
        const pathStr = typeof first === 'string' ? first : first?.path
        const found =
          first && typeof first === 'object' && 'path' in first
            ? (first as FileType)
            : pathStr
              ? fileMap.get(normalize(pathStr))
              : undefined
        if (found) {
          const { isPathEqual } = window.electronAPI!.utils
          if (
            lastSelectedItemRef.current &&
            isPathEqual(lastSelectedItemRef.current.path, found.path)
          ) {
            setSelectedFiles([])
            setActiveItem(null)
            lastSelectedItemRef.current = null
          } else {
            setSelectedFiles([found])
            setActiveItem(found)
            lastSelectedItemRef.current = found
          }
        }
      } else {
        setSelectedFiles([])
        setActiveItem(null)
        lastSelectedItemRef.current = null
      }
    },
    [filteredFiles, setSelectedFiles, setActiveItem]
  )

  const getSelectedFiles = useCallback(() => selectedFiles, [selectedFiles])

  /** 统一路径归一化：Windows 大小写不敏感 + 去除尾部斜杠，保证选中态匹配口径一致 */
  const normalizePathForCompare = useCallback((p?: string | null) => {
    if (!p) return ''
    const normalize =
      window.electronAPI?.utils?.normalizeForCache ||
      ((v: string) => v.toLowerCase().replace(/[\\/]+$/, ''))
    return normalize(p)
  }, [])

  /** 已选中文件的路径集合（用于列表渲染层判断勾选态，避免与分页子集口径不一致） */
  const selectedPathsSet = useMemo(() => {
    const set = new Set<string>()
    for (const f of selectedFiles) {
      const p = typeof f === 'string' ? f : f?.path
      const normalized = normalizePathForCompare(p)
      if (normalized) set.add(normalized)
    }
    return set
  }, [selectedFiles, normalizePathForCompare])

  // 全选状态判断：仅以「当前已加载页」为基准判定，与复选框实际可见范围保持一致
  const isAllVisibleItemsSelected = useMemo(() => {
    if (filteredFiles.length === 0) return false
    return filteredFiles.every(
      f => f?.path && selectedPathsSet.has(normalizePathForCompare(f.path))
    )
  }, [filteredFiles, selectedPathsSet, normalizePathForCompare])

  /**
   * 分页状态：供底部状态栏展示「第几页 / 共几页」。
   *
   * 背景：列表采用虚拟滚动 + 分页加载，全文「全选」只作用于已加载的页，
   * 而 footer 原先只显示文件总数，导致用户误以为已全选全部文件。
   * 同时展示总页数与当前页，让「全选的实际覆盖范围」一目了然。
   */
  const paginationInfo = useMemo(() => {
    const totalPages = Math.max(1, Math.ceil(totalFilesCount / PAGE_SIZE))
    const loadedPages = Math.max(0, Math.ceil(filteredFiles.length / PAGE_SIZE))
    // 已加载页数不应超过总页数（加载过程中的瞬时状态可能略大）
    const currentPage = Math.min(Math.max(1, loadedPages), totalPages)
    return {
      totalPages,
      currentPage,
      /** 是否仍有未加载的数据（决定是否提示「已加载 x / 共 y」） */
      hasUnloaded: filteredFiles.length < totalFilesCount
    }
  }, [totalFilesCount, filteredFiles.length])

  /**
   * 全选/取消全选（作用于当前已加载页）
   * - 取消：从全量选中项中剔除当前页文件，保留其它页已选中的文件
   * - 全选：将当前页文件并入全量选中项，避免覆盖掉其它页已选中的文件
   */
  const handleToggleSelectAll = useCallback(() => {
    if (isAllVisibleItemsSelected) {
      const pagePaths = new Set(filteredFiles.map(f => normalizePathForCompare(f?.path)))
      setSelectedFiles(
        selectedFiles.filter(
          f => !pagePaths.has(normalizePathForCompare(typeof f === 'string' ? f : f?.path))
        )
      )
    } else {
      const merged = [...selectedFiles]
      const existing = new Set(
        selectedFiles.map(f => normalizePathForCompare(typeof f === 'string' ? f : f?.path))
      )
      for (const f of filteredFiles) {
        const normalized = normalizePathForCompare(f?.path)
        if (normalized && !existing.has(normalized)) {
          merged.push(f)
          existing.add(normalized)
        }
      }
      setSelectedFiles(merged)
    }
  }, [
    isAllVisibleItemsSelected,
    filteredFiles,
    selectedFiles,
    setSelectedFiles,
    normalizePathForCompare
  ])

  return (
    <div className="flex-1 h-full relative overflow-hidden flex flex-col bg-[var(--surface-list)]">
      <FileExplorerLayout
        files={filteredFiles}
        directories={[]}
        isLoading={isLoading}
        selectionEnabled={isOrganizeMode}
        viewMode={viewMode}
        onViewModeChange={async newMode => {
          setViewMode(newMode as any)
          await updateConfigValue('DEFAULT_VIEW', newMode)
        }}
        selectedFiles={selectedFiles}
        activeItem={activeItem}
        onFileSelect={(filesOrItem, isFromCheckbox) =>
          handleFileSelect(Array.isArray(filesOrItem) ? filesOrItem : [filesOrItem], isFromCheckbox)
        }
        getSelectedFiles={getSelectedFiles}
        hasMore={filteredFiles.length < totalFilesCount}
        onLoadMore={handleLoadMore}
        sortBy={sortBy === 'modified' ? 'modified' : sortBy}
        sortOrder={sortOrder}
        disableClientSort={true}
        onSortChange={handleSortChange}
        showsmartName={true}
        showAnalysisStatus={false}
        showDetailsPanel={showDetailsPanel}
        showPreviewPanel={showPreviewPanel}
        onCloseDetailsPanel={onCloseDetailsPanel}
        onSelectTag={onSelectProfileTag}
        onFileDeleted={onFileDeleted}
        onFileUpdated={onFileUpdated}
        workspaceDirectoryPath={workspaceDirectoryPath}
        workspaceDirectoryType={workspaceDirectoryType}
        currentPath={currentPath}
        pageId={pageId}
        isDetailsUnavailable={isDetailsUnavailable}
        refreshKey={refreshKey}
        renderToolbar={layoutContext => (
          <div className="px-3 py-1.5 border-b border-[var(--surface-band-border)] bg-[var(--surface-toolbar)] surface-elev-1 dark:shadow-none flex items-center flex-nowrap flex-shrink-0 h-[44px] overflow-hidden">
            <div className="flex items-center space-x-2 text-foreground font-semibold text-xs flex-1 min-w-0 overflow-hidden mr-2">
              <div
                className={cn(
                  'flex items-center space-x-2 min-w-0 overflow-x-auto custom-scrollbar-hide pb-0.5'
                )}
              >
                {!isMultiSelectMode ? (
                  selectedTags.length === 0 ? (
                    <span className="text-muted-foreground truncate whitespace-nowrap">
                      {t('所有已分析文件')}
                    </span>
                  ) : (
                    <span className="bg-primary/10 border border-primary rounded-2xl px-2 py-0.5 flex items-center flex-shrink-0 text-primary font-medium text-xs whitespace-nowrap">
                      {selectedTags[0].tagValue}
                      <button
                        className="ml-2 hover:bg-primary/20 rounded-full p-0.5 cursor-pointer min-w-0 inline-flex items-center justify-center shrink-0"
                        onClick={() =>
                          removeSelectedTag(
                            selectedTags[0].dimensionId,
                            selectedTags[0].tagValue,
                            selectedTags[0].parentTagValue,
                            selectedTags[0].codePath
                          )
                        }
                      >
                        <MaterialIcon icon="close" className="text-xs" />
                      </button>
                    </span>
                  )
                ) : selectedTags.length === 0 ? (
                  <span
                    className="text-muted-foreground italic flex items-center text-xs min-w-0 whitespace-nowrap"
                    title={t('请在左侧勾选标签...')}
                  >
                    <MaterialIcon
                      icon="drag_indicator"
                      className="text-xs mr-1 shrink-0 animate-pulse"
                    />
                    <span className="truncate">{t('请在左侧勾选标签...')}</span>
                  </span>
                ) : (
                  <div className="flex items-center space-x-1.5 overflow-x-auto no-scrollbar">
                    {(() => {
                      const seen = new Set<string>()
                      return selectedTags.slice(0, 15).map((tag, idx) => {
                        const rawKey =
                          makeTagKey(
                            tag.dimensionId,
                            tag.tagValue,
                            tag.parentTagValue,
                            tag.viaParentCode,
                            tag.isLifted,
                            tag.codePath,
                            tag.hostScopeCode
                          ) || `${tag.dimensionId}::${tag.parentTagValue || ''}::${tag.tagValue}`
                        const itemKey = seen.has(rawKey) ? `${rawKey}__dup_${idx}` : rawKey
                        seen.add(rawKey)
                        return (
                          <span
                            key={itemKey}
                            className="bg-primary/10 border border-primary/30 rounded-md px-2 py-0.5 flex items-center flex-shrink-0 text-primary text-xs font-medium"
                          >
                            <span className="text-[10px] opacity-60 mr-1">
                              {tag.dimensionName}:
                            </span>
                            {tag.tagValue}
                            <button
                              className="ml-1.5 opacity-40 hover:opacity-100 cursor-pointer min-w-0 p-0 inline-flex items-center justify-center shrink-0"
                              onClick={() =>
                                toggleTagSelection(
                                  tag.dimensionId,
                                  tag.tagValue,
                                  tag.parentTagValue,
                                  tag.codePath
                                )
                              }
                            >
                              <MaterialIcon icon="close" className="text-[12px]" />
                            </button>
                          </span>
                        )
                      })
                    })()}
                    {selectedTags.length > 15 && (
                      <span className="bg-primary/15 text-primary text-xs font-bold px-2 py-0.5 rounded-md flex-shrink-0">
                        +{selectedTags.length - 15}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center space-x-2 text-foreground ml-auto flex-shrink-0">
              {/* 视图模式与显示设置 Mini 下拉弹窗 */}
              <MiniViewDisplaySettingsPopover
                viewMode={layoutContext.viewMode}
                onViewModeChange={layoutContext.setViewMode}
                gridCardWidth={layoutContext.gridCardWidth}
                onGridCardWidthChange={layoutContext.setGridCardWidth}
                enableOnboardingBadges={true}
              />

              {isOrganizeMode ? (
                <>
                  <label className="flex items-center gap-2 px-2 py-1 rounded hover:bg-accent/20 cursor-pointer transition-colors">
                    <Checkbox
                      checked={isAllVisibleItemsSelected}
                      onCheckedChange={handleToggleSelectAll}
                    />
                    <span className="text-xs font-medium select-none">{t('全选')}</span>
                  </label>
                  {hasOrganize && (
                    <Button
                      variant="default"
                      size="sm"
                      className="ml-2 cursor-pointer text-xs h-8 gap-1 font-bold shadow-xs i18n-expand-fit"
                      onClick={onOrganizeSelected}
                    >
                      <MaterialIcon icon="auto_fix_normal" className="text-sm" />
                      <span>
                        {selectedFiles.length > 0
                          ? t('批量整理 ({count})', { count: selectedFiles.length })
                          : t('批量整理')}
                      </span>
                    </Button>
                  )}
                </>
              ) : (
                hasOrganize &&
                showOrganizeButton &&
                onStartOrganize && (
                  <Button
                    variant="default"
                    size="sm"
                    className="ml-2 cursor-pointer text-xs h-8 gap-1 font-bold shadow-xs i18n-expand-fit"
                    onClick={onStartOrganize}
                  >
                    <MaterialIcon icon="auto_fix_high" className="text-sm mr-0.5" />
                    {t('批量整理')}
                  </Button>
                )
              )}
            </div>
          </div>
        )}
        renderFooter={() => (
          <div className="px-4 py-1.5 flex items-center text-xs text-muted-foreground shrink-0 border-t border-border/40 min-h-[32px] gap-x-3">
            <span className="flex items-center">
              <MaterialIcon icon="insert_drive_file" className="mr-1.5 text-sm" />
              {/* 已加载数 / 总数：虚拟滚动下「全选」只作用于已加载页，
                  必须让总数与已加载数同时可见，否则用户会误以为全选了全部文件 */}
              {paginationInfo.hasUnloaded
                ? t('已加载 {loaded} / 共 {total} 个文件', {
                    loaded: filteredFiles.length,
                    total: totalFilesCount
                  })
                : t('{count} 个文件', { count: totalFilesCount })}
            </span>

            {/* 当前页数：明确「全选」实际覆盖的范围 */}
            {totalFilesCount > PAGE_SIZE && (
              <span className="flex items-center">
                <MaterialIcon icon="description" className="mr-1.5 text-sm" />
                <span className="font-mono">
                  {t('第 {current} / {total} 页', {
                    current: paginationInfo.currentPage,
                    total: paginationInfo.totalPages
                  })}
                </span>
              </span>
            )}

            {/* 已选中数量：仅在勾选能力开启且确有选中项时展示，避免长期占用底部空间。
                勾选能力与 FileExplorerLayout 的 selectionEnabled 保持一致
                （多选模式与整理模式均需开启复选框列） */}
            {(isOrganizeMode || isMultiSelectMode) && selectedFiles.length > 0 && (
              <span className="flex items-center text-primary font-medium">
                <MaterialIcon icon="check_circle" className="mr-1.5 text-sm" />
                {t('已选中 {count} 个文件', { count: selectedFiles.length })}
              </span>
            )}

            {isLoadingMore && (
              <span className="inline-block animate-spin rounded-full h-3 w-3 border-t-2 border-primary"></span>
            )}

            {batchOrganizeUpgradeSlot && pageId === PAGE_IDS.ANALYZED_DIRECTORY && (
              <button
                type="button"
                data-testid="search-free-organize-cta"
                onClick={() =>
                  void openExternalLink(
                    resolveFullEditionWebsiteUrl({
                      region: getAppRegion(),
                      utmMedium: 'upgrade_banner'
                    })
                  )
                }
                className="ml-auto text-[11px] text-muted-foreground/75 hover:text-primary hover:underline transition-colors cursor-pointer shrink-0"
                title={t('点击前往萤核官网了解完整版')}
              >
                {t('需要整理？')}
              </button>
            )}
          </div>
        )}
      />
    </div>
  )
}
