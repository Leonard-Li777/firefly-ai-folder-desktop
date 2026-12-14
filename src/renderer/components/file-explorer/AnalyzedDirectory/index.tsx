import { FileItem as FileType, SelectedTag, UnionMode, WorkspaceDirectory } from '@firefly/types'
import { AnalyzedDirectoryProps } from './types'
import { MaterialIcon, cn } from '../../../lib/utils'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '../../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter
} from '../../ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../../ui/alert-dialog'
import { DimensionTreeSidebar } from '../DimensionTreeSidebar'
import { DimensionFileListPanel } from '../DimensionFileListPanel'
import { DirectoryHeader } from '../DirectoryHeader'
import { DirectoryManagementModals } from './components/DirectoryManagementModals'
import { FileDetailsPanel } from '../FileDetailsPanel/index'
import { NoWorkspaceDirectoryMessage } from '../../common/NoWorkspaceDirectoryMessage'
import { QuotaWarningBar } from '../QuotaWarningBar'
import { UtilityModals } from './components/UtilityModals'
import { performanceTracker } from '../../../lib/performance-metrics'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { EmptyState } from '../../common/EmptyState'
import { toast } from '../../common/Toast'
import { useNavigate, useLocation } from 'react-router-dom'
import { useSearchStore } from '../../../stores/search-store'
import { usePreviewOverlayStore } from '../../../stores/preview-overlay-store'
import { useFileExplorerStore } from '../../../stores/app-store'
import { getPreviewRouteType, getExtFromSmartName } from '../../../lib/preview-utils'
import { SplitPreviewPanel } from '../SplitPreviewPanel'
import { SplitPane } from '../../common/SplitPane'
import { useAnalyzedDirectoryFilter } from './hooks/useAnalyzedDirectoryFilter'
import { useAnalyzedDirectoryState } from './hooks/useAnalyzedDirectoryState'
import { useAnalyzedDirectoryStore } from '../../../stores/analyzed-directory-store'
import { PAGE_IDS } from '../../../constants/page-ids'
import { useTierStore } from '../../../stores/tier-store'
import { useSettingsStore } from '../../../stores/settings-store'
import { RestrictedFeatureOverlay } from '../../common/RestrictedFeatureOverlay'
import { getSelectedTagsFromSet } from '../dimension-tree-utils'

/**
 * 虚拟目录组件
 * 提供基于 AI 分析维度的文件浏览和管理功能
 */
export const AnalyzedDirectory: React.FC<AnalyzedDirectoryProps> = () => {
  useVoerkaI18n(i18nScope)
  const navigate = useNavigate()
  const location = useLocation()
  const currentPath = location.pathname
  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(s => s.currentWorkspaceDirectory)
  const setCurrentWorkspaceDirectory = useAnalyzedDirectoryStore(
    s => s.setCurrentWorkspaceDirectory
  )
  const dimensionGroups = useAnalyzedDirectoryStore(s => s.dimensionGroups)
  const pathCountMap = useAnalyzedDirectoryStore(s => s.pathCountMap)
  const selectedTags = useAnalyzedDirectoryStore(s => s.selectedTags)
  const setSelectedTags = useAnalyzedDirectoryStore(s => s.setSelectedTags)
  const addSelectedTag = useAnalyzedDirectoryStore(s => s.addSelectedTag)
  const removeSelectedTag = useAnalyzedDirectoryStore(s => s.removeSelectedTag)
  const clearSelectedTags = useAnalyzedDirectoryStore(s => s.clearSelectedTags)
  const filteredFiles = useAnalyzedDirectoryStore(s => s.filteredFiles)
  const savedDirectories = useAnalyzedDirectoryStore(s => s.savedDirectories)
  const setSavedDirectories = useAnalyzedDirectoryStore(s => s.setSavedDirectories)
  const isLoading = useAnalyzedDirectoryStore(s => s.isLoading)
  const [tagFilterLoading, setTagFilterLoading] = useState({
    isPending: false,
    isDelayedLoading: false
  })
  const selectedItem = useAnalyzedDirectoryStore(s => s.selectedItem)
  const setSelectedItem = useAnalyzedDirectoryStore(s => s.setSelectedItem)
  const showDetailsPanel = useAnalyzedDirectoryStore(s => s.showDetailsPanel)
  const setShowDetailsPanel = useAnalyzedDirectoryStore(s => s.setShowDetailsPanel)

  // R-20：整店订阅改稳定细粒度 selector（action 引用稳定）
  const setAnalyzedDirectoryKeyword = useSearchStore(s => s.setAnalyzedDirectoryKeyword)

  // Manage local states - isOrganizeMode: true = 整理模式, false = 浏览模式(默认)
  const [isOrganizeMode, setIsOrganizeMode] = useState(() => {
    // 从路由状态中读取初始模式（从虚拟目录点击+创建时传入）
    return (location.state as any)?.startInOrganizeMode === true
  })
  // 多选模式：独立控制维度标签的多选行为
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false)
  // 标签筛选模式：并集或交集
  const [unionMode, setUnionMode] = useState<UnionMode>('union')
  const [selectedFiles, setSelectedFilesBase] = useState<FileType[]>([])
  // 用 ref 保存最新的 selectedFiles，同步更新避免连续点击时 ref 过时
  const selectedFilesRef = useRef(selectedFiles)
  const setSelectedFiles = useCallback((files: FileType[]) => {
    selectedFilesRef.current = files
    setSelectedFilesBase(files)
  }, [])
  const [showManageModal, setShowManageModal] = useState(false)
  const [editingAnalyzedDirectoryId, setEditingAnalyzedDirectoryId] = useState<string | null>(null)
  const [editingDirectoryName, setEditingDirectoryName] = useState('')
  const [showThresholdDialog, setShowThresholdDialog] = useState(false)
  const [showGenerateAnalyzedDirDialog, setShowGenerateAnalyzedDirDialog] = useState(false)
  const [showBatchDeleteDialog, setShowBatchDeleteDialog] = useState(false)
  const [isDeletingBatchTags, setIsDeletingBatchTags] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  const handleConfirmGenerateAnalyzedDirectories = useCallback(async (options: any) => {
    setShowGenerateAnalyzedDirDialog(false)
    toast.success(t('已分析目录已生成'))
  }, [])

  const dropdownRef = useRef<HTMLDivElement>(null!)

  const showEmptyTags = useSettingsStore(s => s.getConfigValue<boolean>('SHOW_EMPTY_TAGS')) ?? false

  // Initialize modular hooks
  const state = useAnalyzedDirectoryState(
    isMultiSelectMode,
    clearSelectedTags,
    addSelectedTag,
    unionMode,
    () => setRefreshKey(k => k + 1)
  )

  const {
    analyzedFilesCount,
    loadDimensionGroups,
    loadFilteredFiles,
    loadWorkspaceDirectories,
    machineId,
    setMachineId,
    modelMode,
    serviceStatus,
    workspaceDirectories,
    showDirectoryDropdown,
    setShowDirectoryDropdown,
    isDimensionLoading,
    lastSingleTag,
    analyzedDirectoryKeyword,
    sortBy,
    sortOrder
  } = state

  const pageStates = usePreviewOverlayStore(s => s.pageStates)
  const isSplitView = (pageStates[PAGE_IDS.ANALYZED_DIRECTORY]?.mode ?? 'split') === 'split'

  // 当路由切回已分析页面或选中项发生变化时，自动刷新/恢复属于当前页面的预览
  useEffect(() => {
    if (currentPath === '/analyzed-directory') {
      const splitState = usePreviewOverlayStore.getState()
      const pageMode = splitState.pageStates[PAGE_IDS.ANALYZED_DIRECTORY]?.mode ?? 'split'
      if (pageMode === 'split') {
        if (
          selectedItem &&
          selectedItem.path &&
          !('isDirectory' in selectedItem && (selectedItem as any).isDirectory)
        ) {
          const fileItem = selectedItem as FileType
          const ext =
            fileItem.extension ||
            getExtFromSmartName(fileItem.smartName || fileItem.name) ||
            fileItem.path.split('.').pop() ||
            ''
          const routeType = getPreviewRouteType(ext)
          if (routeType !== 'unsupported') {
            if (
              (splitState.activePageId === '' ||
                splitState.activePageId === PAGE_IDS.ANALYZED_DIRECTORY) &&
              splitState.filePath !== fileItem.path
            ) {
              splitState.openPreview(
                fileItem.path,
                fileItem.smartName || fileItem.name,
                ext,
                PAGE_IDS.ANALYZED_DIRECTORY
              )
            }
          } else if (
            splitState.activePageId === PAGE_IDS.ANALYZED_DIRECTORY &&
            splitState.filePath
          ) {
            splitState.clearPreview(PAGE_IDS.ANALYZED_DIRECTORY)
          }
        } else if (splitState.activePageId === PAGE_IDS.ANALYZED_DIRECTORY && splitState.filePath) {
          splitState.clearPreview(PAGE_IDS.ANALYZED_DIRECTORY)
        }
      }
    }
  }, [currentPath, selectedItem])

  const computed_limits = useTierStore(s => s.computed_limits)
  const fetchProfile = useTierStore(s => s.fetchProfile)

  const isWorkspaceActive = useMemo(() => {
    if (!currentWorkspaceDirectory || !workspaceDirectories.length) return true
    const type = currentWorkspaceDirectory.type
    if (type !== 'SPEEDY' && type !== 'PRIVATE') return true

    const sameTypeDirs = workspaceDirectories.filter(d => d.type === type)
    const { isPathEqual } = window.electronAPI!.utils
    const index = sameTypeDirs.findIndex(
      d =>
        d.path &&
        currentWorkspaceDirectory.path &&
        isPathEqual(d.path, currentWorkspaceDirectory.path)
    )
    if (index === -1) return true

    const limit =
      type === 'SPEEDY'
        ? (computed_limits?.speedy_dir_slot_limit ?? 1)
        : (computed_limits?.private_dir_slot_limit ?? 1)

    if (index < limit) return true

    return false
  }, [currentWorkspaceDirectory, workspaceDirectories, computed_limits])

  const organize = useAnalyzedDirectoryFilter(
    currentWorkspaceDirectory,
    selectedFiles,
    modelMode || 'local',
    serviceStatus,
    analyzedFilesCount,
    savedDirectories,
    async () => {
      if (!currentWorkspaceDirectory?.path) return
      const saved = await window.electronAPI!.analyzedDirectory.getSavedDirectories(
        currentWorkspaceDirectory.path
      )
      setSavedDirectories(saved)
    },
    loadFilteredFiles
  )

  const {
    showEmptyFolderCleanupDialog,
    setShowEmptyFolderCleanupDialog,
    emptyFolderScanPath,
    setEmptyFolderScanPath
  } = organize

  /**
   * 只清除 react-router 写入的用户态路由载荷（usr），保留 history.state 的其它字段。
   * 直接 history.replaceState({}, '') 会抹掉整个 state 对象，
   * 导致后续跳转（如 /organize）读取 location.state 时拿不到 selectedFileIds。
   */
  const clearRouteUserState = useCallback(() => {
    try {
      const currentState = window.history.state
      if (currentState && typeof currentState === 'object') {
        window.history.replaceState({ ...currentState, usr: null }, '')
      } else {
        window.history.replaceState({ usr: null }, '')
      }
    } catch {
      // history 不可用时静默失败
    }
  }, [])

  // 监听路由状态变化，当传入 startInOrganizeMode 时进入整理模式并清理单次路由载荷
  useEffect(() => {
    if (location.state?.startInOrganizeMode) {
      setIsOrganizeMode(true)
      clearRouteUserState()
    }
  }, [clearRouteUserState, location.state])

  // 整理模式与多选模式联动：进入整理模式自动开启多选，退出时自动关闭
  useEffect(() => {
    if (isOrganizeMode) {
      setIsMultiSelectMode(true)
    } else {
      setIsMultiSelectMode(false)
    }
  }, [isOrganizeMode])

  // 当搜索关键字变化时，清理不在结果中的已选中项。
  // 注意：filteredFiles 是「分页加载」的子集（每页 100 条），不能作为全量基准去裁剪选中项，
  // 否则跨页勾选会被误清空。仅在搜索关键字真正变化时，用全量查询结果做一次裁剪。
  const prevSearchKeywordRef = useRef(analyzedDirectoryKeyword)
  useEffect(() => {
    const keywordChanged = prevSearchKeywordRef.current !== analyzedDirectoryKeyword
    prevSearchKeywordRef.current = analyzedDirectoryKeyword

    if (!keywordChanged) return
    if (selectedFilesRef.current.length === 0) return

    // 搜索关键字清空时，视为回到全量视图，保留已有选择，不做任何裁剪
    if (!analyzedDirectoryKeyword || !analyzedDirectoryKeyword.trim()) return

    let cancelled = false
    const pruneByKeyword = async () => {
      try {
        const { getPlatform } = window.electronAPI!.utils
        const isWin = getPlatform() === 'win32'
        const normalize = (p?: string) => (p ? (isWin ? p.toLowerCase() : p) : '')

        const result = await window.electronAPI!.analyzedDirectory.getFilteredFilesPaged({
          selectedTags,
          sortBy,
          sortOrder,
          workspaceId:
            (currentWorkspaceDirectory as any)?.workspace_id ?? currentWorkspaceDirectory?.id,
          workspaceDirectoryPath: currentWorkspaceDirectory?.path,
          searchKeyword: analyzedDirectoryKeyword,
          limit: 10000,
          offset: 0,
          unionMode
        })
        if (cancelled) return

        const pathSet = new Set(
          (result.items || []).map((item: { path?: string }) => normalize(item.path))
        )
        const current = selectedFilesRef.current
        const newSelected = current.filter(sf => pathSet.has(normalize(sf.path)))
        if (newSelected.length !== current.length) setSelectedFiles(newSelected)
      } catch (e) {
        // 裁剪失败时保持现状，避免误清空用户已选文件
      }
    }
    pruneByKeyword()

    return () => {
      cancelled = true
    }
  }, [
    analyzedDirectoryKeyword,
    selectedTags,
    sortBy,
    sortOrder,
    unionMode,
    currentWorkspaceDirectory?.path,
    setSelectedFiles
  ])

  // Handlers
  const handleTagClick = useCallback(
    (tag: SelectedTag) => {
      const isSame =
        selectedTags.length === 1 &&
        selectedTags[0].dimensionId === tag.dimensionId &&
        selectedTags[0].tagValue === tag.tagValue &&
        selectedTags[0].parentTagValue === tag.parentTagValue &&
        selectedTags[0].viaParentCode === tag.viaParentCode &&
        (selectedTags[0].codePath ?? '') === (tag.codePath ?? '')
      clearSelectedTags()
      if (!isSame) {
        addSelectedTag(tag)
      }
    },
    [selectedTags, clearSelectedTags, addSelectedTag]
  )

  const handleToggleTagFromPanel = useCallback(
    (dimId: number, val: string, parentVal?: string, codePath?: string) => {
      removeSelectedTag(dimId, val, parentVal, codePath)
    },
    [removeSelectedTag]
  )

  const handleSortChange = useCallback((b: any, o: any) => {
    // Logic handled inside DimensionFileListPanel or store
  }, [])

  const handleFirstRender = useCallback(() => {
    performanceTracker.end('Component Mount to Initial Render')
    performanceTracker.end('Total Switch Time (Real to Analyzed)')
    performanceTracker.logReport('Switch to Analyzed Directory')
  }, [])

  const selectionStack = useMemo(() => {
    return selectedTags.map(t => `${t.dimensionId}::${t.parentTagValue || ''}::${t.tagValue}`)
  }, [selectedTags])

  const handleSelectionChange = useCallback(
    (
      tagsSet: Set<string>,
      reason: 'toggle' | 'selectAll' | 'invert' | 'clear',
      updatedParentTagMap: Map<string, string[]>
    ) => {
      const selectedList = getSelectedTagsFromSet(tagsSet, dimensionGroups, updatedParentTagMap)
      setSelectedTags(selectedList)
    },
    [dimensionGroups, setSelectedTags]
  )

  const handleModeChange = useCallback((mode: UnionMode) => {
    setUnionMode(mode)
  }, [])

  const handleExecuteBatchDeleteTags = useCallback(async () => {
    if (selectedTags.length === 0) return
    setIsDeletingBatchTags(true)
    let deletedCount = 0
    try {
      const deleteFn =
        window.electronAPI?.deleteTagGlobally ||
        (window.electronAPI as any)?.organizeBatch?.deleteTagGlobally
      if (!deleteFn) {
        toast.error(t('批量删除标签失败：接口不可用'))
        return
      }

      const results = await Promise.allSettled(
        selectedTags.map(tag =>
          deleteFn(tag.dimensionId, tag.tagValue, {
            code: tag.code,
            codePath: tag.codePath,
            codePaths: tag.codePaths,
            viaParentCode: tag.viaParentCode
          })
        )
      )
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value === true) {
          deletedCount++
        }
      }

      if (deletedCount > 0) {
        toast.success(t('已成功删除 {count} 个勾选的标签', { count: deletedCount }))
        clearSelectedTags()
        setShowBatchDeleteDialog(false)
        // 广播标签变更事件并刷新分类维度树与文件列表
        window.dispatchEvent(new CustomEvent('tags-updated'))
        window.dispatchEvent(new CustomEvent('tags:updated'))
        if (currentWorkspaceDirectory) {
          await loadDimensionGroups()
          await loadFilteredFiles()
        }
      } else {
        toast.error(t('未能删除所选标签，请刷新分类维度树后重试'))
      }
    } catch (error: any) {
      toast.error(error?.message || t('批量删除标签失败'))
    } finally {
      setIsDeletingBatchTags(false)
    }
  }, [
    selectedTags,
    clearSelectedTags,
    currentWorkspaceDirectory,
    loadDimensionGroups,
    loadFilteredFiles
  ])

  return (
    <div className="flex-1 flex flex-col overflow-hidden animate-in fade-in duration-300 slide-in-from-bottom-1">
      <DirectoryHeader
        currentWorkspaceDirectory={currentWorkspaceDirectory}
        workspaceDirectories={workspaceDirectories}
        showDirectoryDropdown={showDirectoryDropdown}
        isRealDirectory={false}
        onToggleDirectoryDropdown={forceState =>
          setShowDirectoryDropdown(forceState !== undefined ? forceState : !showDirectoryDropdown)
        }
        onSelectWorkspaceDirectory={async d => {
          await window.electronAPI!.setCurrentWorkspaceDirectory(d.path)
          setCurrentWorkspaceDirectory(d)
          setShowDirectoryDropdown(false)
        }}
        onAddWorkspaceDirectory={async type => {
          const res = await window.electronAPI!.utils.showOpenDialog({
            properties: ['openDirectory']
          })
          if (!res.canceled && res.filePaths.length > 0) {
            const p = res.filePaths[0]
            const n = p.split(/[\\/]/).pop() || p
            const newDir: WorkspaceDirectory = {
              path: p,
              name: n,
              type,
              recursive: true,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date()
            }
            try {
              await window.electronAPI!.addWorkspaceDirectory(newDir)
              await loadWorkspaceDirectories()
              const { isPathEqual } = window.electronAPI!.utils
              const allDirs = await window.electronAPI!.getAllWorkspaceDirectories()
              const official = allDirs.find(d => isPathEqual(d.path, p))
              const target = official || newDir
              await window.electronAPI!.setCurrentWorkspaceDirectory(target.path)
              setCurrentWorkspaceDirectory(target)
              useFileExplorerStore.getState().setFiles([])
              useFileExplorerStore.getState().setDirectories([])
              useFileExplorerStore.getState().setSelectedFiles([])
              navigate('/real-directory')
              if (target?.id) {
                useSettingsStore.getState().openWorkspaceSettings({
                  workspaceId: target.id,
                  targetTab: 'wizard'
                })
              }
            } catch (e: any) {
              toast.error(e?.message || t('添加工作目录失败'))
            }
          }
        }}
        dropdownRef={dropdownRef}
        isLoading={isLoading || isDimensionLoading || tagFilterLoading.isDelayedLoading}
        onSearch={kw => {
          if (selectedTags.length > 0) clearSelectedTags()
          setAnalyzedDirectoryKeyword(kw)
        }}
        layoutPageId={PAGE_IDS.ANALYZED_DIRECTORY}
      />

      {currentWorkspaceDirectory ? (
        <div className="flex flex-1 flex-col overflow-hidden relative">
          <QuotaWarningBar
            currentWorkspaceDirectory={currentWorkspaceDirectory}
            machineId={machineId}
            setMachineId={setMachineId}
          />
          {/* 整理模式提示条 */}
          {isOrganizeMode && (
            <div className="bg-primary/10 border-b border-primary/30 px-4 py-1.5 flex items-center justify-between gap-3">
              <span className="text-xs text-primary font-medium i18n-wrap-text">
                {t(
                  '当前为整理模式，请勾选或框选文件加入待整理文件列表（点选文件支持 Ctrl 和 Shift ）'
                )}
              </span>
              <button
                onClick={() => setIsOrganizeMode(false)}
                className="text-xs text-primary hover:text-primary/80 underline font-medium cursor-pointer i18n-expand-fit"
              >
                {t('退出整理模式')}
              </button>
            </div>
          )}
          <SplitPane
            direction="horizontal"
            storageKey="analyzed-directory"
            sections={[
              {
                id: 'dimension-tree',
                type: 'pixel' as const,
                defaultSize: 230,
                minSize: 100,
                content: (
                  <aside
                    className={
                      'flex-shrink-0 border-r border-[var(--surface-band-border)] bg-[var(--surface-sidebar)] flex flex-col h-full relative overflow-hidden'
                    }
                  >
                    {/* 侧边栏头部 - 始终固定显示 */}
                    <div className="px-3 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] flex items-center justify-between flex-shrink-0 h-[44px] gap-1.5">
                      {!isMultiSelectMode ? (
                        <span
                          className="font-semibold text-sm text-foreground flex items-center gap-1.5 min-w-0 flex-1"
                          title={t('分类维度')}
                        >
                          <MaterialIcon icon="category" className="text-primary text-sm shrink-0" />
                          <span className="truncate i18n-truncate">{t('分类维度')}</span>
                        </span>
                      ) : (
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={selectedTags.length === 0 || isDeletingBatchTags}
                          onClick={() => setShowBatchDeleteDialog(true)}
                          title={t('批量删除标签')}
                          className="h-7 px-2 text-xs font-semibold flex items-center gap-1 min-w-0 flex-1 overflow-hidden animate-in fade-in duration-150"
                        >
                          <MaterialIcon icon="delete" className="text-xs shrink-0" />
                          <span className="truncate i18n-truncate">{t('批量删除标签')}</span>
                          {selectedTags.length > 0 && (
                            <span className="bg-black/20 text-destructive-foreground px-1.5 py-0.2 rounded-full text-[10px] font-bold shrink-0">
                              {selectedTags.length}
                            </span>
                          )}
                        </Button>
                      )}

                      {/* 多选开关 - 独立控制维度标签的多选行为 */}
                      <div className="flex items-center space-x-2 shrink-0">
                        <span className="text-[11px] text-muted-foreground">{t('多选')}</span>
                        <button
                          role="switch"
                          aria-checked={isMultiSelectMode}
                          onClick={() => {
                            const next = !isMultiSelectMode
                            setIsMultiSelectMode(next)
                            clearSelectedTags()
                          }}
                          className={cn(
                            'relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none',
                            isMultiSelectMode ? 'bg-primary' : 'bg-muted-foreground/30'
                          )}
                          disabled={(analyzedFilesCount || 0) === 0 && !isMultiSelectMode}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'pointer-events-none inline-block h-4 w-4 transform rounded-full bg-background shadow ring-0 transition duration-200 ease-in-out',
                              isMultiSelectMode ? 'translate-x-4' : 'translate-x-0'
                            )}
                          />
                        </button>
                      </div>
                    </div>
                    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                      {/*
                        已确认「零已分析文件」（analyzedFilesCount === 0）时不再进入加载分支：
                        此时维度树必然为空，若仍按 isDimensionLoading 转圈，会因主进程等待 Omni
                        引擎冷启动（探活最长 40s）而长时间停在"加载中"。直接落到"暂无数据"。
                      */}
                      {isDimensionLoading &&
                      dimensionGroups.length === 0 &&
                      analyzedFilesCount !== 0 ? (
                        <div className="text-center py-8">
                          <div className="inline-block animate-spin rounded-full h-8 w-8 border-t-2 border-primary mb-2"></div>
                          <p>{t('加载中...')}</p>
                        </div>
                      ) : dimensionGroups.length === 0 ? (
                        <div className="text-center py-8">{t('暂无数据')}</div>
                      ) : (
                        <DimensionTreeSidebar
                          dimensionGroups={dimensionGroups}
                          pathCountMap={pathCountMap}
                          showEmptyTags={showEmptyTags}
                          isExportMode={isMultiSelectMode}
                          showSelectAll={isMultiSelectMode}
                          storageKey="analyzedDir"
                          workspacePath={currentWorkspaceDirectory?.path}
                          workspaceId={currentWorkspaceDirectory?.id}
                          onClusterOverrideApplied={() => {
                            void loadDimensionGroups()
                          }}
                          onSelectionChange={handleSelectionChange}
                          onModeChange={handleModeChange}
                          onTagClick={handleTagClick}
                          initialUnionMode={unionMode}
                          isFiltering={tagFilterLoading.isPending}
                        />
                      )}
                    </div>
                  </aside>
                )
              },
              {
                id: 'file-list',
                type: 'flex' as const,
                defaultSize: isSplitView ? 2 : 1,
                minSize: 200,
                content: (
                  <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                    {analyzedFilesCount === 0 ? (
                      <div className="flex-1 flex flex-col justify-center items-center">
                        <EmptyState
                          title={t('暂无已分析文件')}
                          description={t('当前工作目录还没有AI分析过的文件。')}
                        >
                          {/* 步骤提示卡片 */}
                          <div className="w-full max-w-lg mt-7 mb-7 space-y-2 text-left">
                            <div className="flex items-center gap-3 p-2.5 rounded-lg bg-muted/40 dark:bg-muted/20 border border-border/40 dark:border-border/30">
                              <div className="flex-shrink-0 w-5 h-5 rounded-full bg-primary/15 dark:bg-primary/20 flex items-center justify-center mt-0.5">
                                <span className="text-[9px] font-black text-primary">1</span>
                              </div>
                              <p className="text-xs text-muted-foreground leading-snug">
                                {t('切换到真实目录，找到要分析的文件')}
                              </p>
                            </div>
                            <div className="flex items-center gap-3 p-2.5 rounded-lg bg-muted/40 dark:bg-muted/20 border border-border/40 dark:border-border/30">
                              <div className="flex-shrink-0 w-5 h-5 rounded-full bg-primary/15 dark:bg-primary/20 flex items-center justify-center mt-0.5">
                                <span className="text-[9px] font-black text-primary">2</span>
                              </div>
                              <p className="text-xs text-muted-foreground leading-snug">
                                {t('选择文件或目录并点击"立即分析"，将文件加入AI analysis队列')}
                              </p>
                            </div>
                          </div>

                          {/* 行动按钮 */}
                          <Button
                            variant="default"
                            onClick={() => navigate('/real-directory')}
                            className="group shadow-sm hover:shadow-md hover:shadow-primary/20 transition-all duration-300 cursor-pointer flex items-center gap-1.5 px-5"
                          >
                            <MaterialIcon icon="folder_open" className="text-sm" />
                            <span>{t('前往真实目录')}</span>
                            <MaterialIcon
                              icon="arrow_forward"
                              className="text-sm transition-transform group-hover:translate-x-0.5"
                            />
                          </Button>
                        </EmptyState>
                      </div>
                    ) : (
                      <DimensionFileListPanel
                        workspaceId={
                          (currentWorkspaceDirectory as any)?.workspace_id ??
                          currentWorkspaceDirectory?.id
                        }
                        workspaceDirectoryPath={currentWorkspaceDirectory?.path}
                        selectedTags={selectedTags}
                        isMultiSelectMode={isMultiSelectMode || isOrganizeMode}
                        onLoadingStateChange={setTagFilterLoading}
                        removeSelectedTag={removeSelectedTag}
                        toggleTagSelection={handleToggleTagFromPanel}
                        clearSelectedTags={clearSelectedTags}
                        activeItem={selectedItem}
                        setActiveItem={setSelectedItem}
                        selectedFiles={selectedFiles}
                        setSelectedFiles={setSelectedFiles}
                        showOrganizeButton={!isOrganizeMode && !isMultiSelectMode}
                        onStartOrganize={() => setIsOrganizeMode(true)}
                        // 多选模式与整理模式均需开启复选框列，保证标签多选与文件勾选能力一致
                        isOrganizeMode={isOrganizeMode || isMultiSelectMode}
                        onOrganizeSelected={() => {
                          if (selectedFiles.length === 0) {
                            toast.warning(t('至少勾选一个文件'))
                            return
                          }
                          // 同时携带 id 与 path：整理页优先按 id 匹配，缺失时回退 path 匹配
                          const stateParams = {
                            selectedFileIds: selectedFiles.map(f => f.id),
                            selectedFilePaths: selectedFiles.map(f => f.path),
                            initialStage: 'root-mode-select'
                          }
                          navigate('/organize', { state: stateParams })
                        }}
                        refreshKey={refreshKey}
                        currentPath={currentPath}
                        unionMode={unionMode}
                        showDetailsPanel={showDetailsPanel}
                        showPreviewPanel={isSplitView}
                        onCloseDetailsPanel={() => setShowDetailsPanel(false)}
                        onSelectProfileTag={tag => {
                          // 优先按 (code, viaParentCode) 匹配 dimensionGroups 节点补齐 dimensionId，缺 codePath 时以 tag.codePath 补齐
                          let matchedDimensionId = 0
                          let matchedCodePath = tag.codePath
                          const searchNodes = (nodes: any[], dimId: number): boolean => {
                            for (const node of nodes || []) {
                              if (
                                node?.code === tag.tagCode &&
                                (!tag.viaParentCode || node?.viaParentCode === tag.viaParentCode)
                              ) {
                                matchedDimensionId = dimId
                                matchedCodePath = node.codePath || tag.codePath
                                return true
                              }
                              if (node?.children?.length && searchNodes(node.children, dimId)) {
                                return true
                              }
                            }
                            return false
                          }
                          for (const group of dimensionGroups || []) {
                            const dimId = Number(
                              (group as any)?.id ?? (group as any)?.dimensionId ?? 0
                            )
                            if (
                              searchNodes(
                                (group as any)?.tags || (group as any)?.children || [],
                                dimId
                              )
                            ) {
                              break
                            }
                          }
                          handleToggleTagFromPanel(
                            matchedDimensionId,
                            tag.displayName,
                            tag.viaParentCode,
                            matchedCodePath
                          )
                        }}
                        onFileDeleted={() => {
                          loadFilteredFiles()
                          loadDimensionGroups()
                        }}
                        onFileUpdated={() => {
                          loadFilteredFiles()
                          loadDimensionGroups()
                        }}
                        workspaceDirectoryType={currentWorkspaceDirectory?.type as any}
                        pageId={PAGE_IDS.ANALYZED_DIRECTORY}
                      />
                    )}
                  </div>
                )
              }
            ]}
          />
          {!isWorkspaceActive && (
            <RestrictedFeatureOverlay
              type={(currentWorkspaceDirectory.type || 'SPEEDY') as 'SPEEDY' | 'PRIVATE'}
              targetName={currentWorkspaceDirectory.name}
              targetId={currentWorkspaceDirectory.id!}
              onSuccess={() => {
                fetchProfile()
                window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
              }}
            />
          )}
        </div>
      ) : (
        <NoWorkspaceDirectoryMessage
          onAddWorkspaceDirectory={async type => {
            const res = await window.electronAPI!.utils.showOpenDialog({
              properties: ['openDirectory']
            })
            if (!res.canceled && res.filePaths.length > 0) {
              const p = res.filePaths[0]
              const n = p.split(/[\\/]/).pop() || p
              try {
                await window.electronAPI!.addWorkspaceDirectory({
                  path: p,
                  name: n,
                  type,
                  recursive: true,
                  isActive: true,
                  createdAt: new Date(),
                  updatedAt: new Date()
                })
                await loadWorkspaceDirectories()
                const { isPathEqual } = window.electronAPI!.utils
                const allDirs = await window.electronAPI!.getAllWorkspaceDirectories()
                const official = allDirs.find(d => isPathEqual(d.path, p))
                if (official) {
                  await window.electronAPI!.setCurrentWorkspaceDirectory(official.path)
                  setCurrentWorkspaceDirectory(official)
                  useFileExplorerStore.getState().setFiles([])
                  useFileExplorerStore.getState().setDirectories([])
                  useFileExplorerStore.getState().setSelectedFiles([])
                }
                navigate('/real-directory')
                if (official?.id) {
                  useSettingsStore.getState().openWorkspaceSettings({
                    workspaceId: official.id,
                    targetTab: 'wizard'
                  })
                }
              } catch (e: any) {
                toast.error(e?.message || t('添加工作目录失败'))
              }
            }
          }}
        />
      )}

      <DirectoryManagementModals
        showManageModal={showManageModal}
        setShowManageModal={setShowManageModal}
        savedDirectories={savedDirectories}
        editingAnalyzedDirectoryId={editingAnalyzedDirectoryId}
        editingDirectoryName={editingDirectoryName}
        setEditingDirectoryName={setEditingDirectoryName}
        handleSaveEdit={async id => {
          if (!editingDirectoryName.trim()) return
          await window.electronAPI!.analyzedDirectory.renameDirectory(id, editingDirectoryName)
          const s = await window.electronAPI!.analyzedDirectory.getSavedDirectories(
            currentWorkspaceDirectory?.path
          )
          setSavedDirectories(s)
          setEditingAnalyzedDirectoryId(null)
          setEditingDirectoryName('')
        }}
        handleCancelEdit={() => {
          setEditingAnalyzedDirectoryId(null)
          setEditingDirectoryName('')
        }}
        handleStartEdit={dir => {
          setEditingAnalyzedDirectoryId(dir.id)
          setEditingDirectoryName(dir.name)
        }}
        handleDeleteDirectory={async id => {
          await window.electronAPI!.analyzedDirectory.deleteDirectory(
            id,
            currentWorkspaceDirectory?.path
          )
          const s = await window.electronAPI!.analyzedDirectory.getSavedDirectories(
            currentWorkspaceDirectory?.path
          )
          setSavedDirectories(s)
        }}
      />

      <UtilityModals
        currentWorkspaceDirectory={currentWorkspaceDirectory}
        selectedTags={selectedTags}
        dimensionGroups={dimensionGroups}
        selectionStack={selectionStack}
        showEmptyFolderCleanupDialog={showEmptyFolderCleanupDialog}
        setShowEmptyFolderCleanupDialog={setShowEmptyFolderCleanupDialog}
        emptyFolderScanPath={emptyFolderScanPath}
        setEmptyFolderScanPath={setEmptyFolderScanPath}
        showGenerateAnalyzedDirDialog={showGenerateAnalyzedDirDialog}
        setShowGenerateAnalyzedDirDialog={setShowGenerateAnalyzedDirDialog}
        handleConfirmGenerateAnalyzedDirectories={handleConfirmGenerateAnalyzedDirectories}
      />

      <Dialog open={showThresholdDialog} onOpenChange={setShowThresholdDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('文件数量较多')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="text-sm text-muted-foreground leading-relaxed">
            {t(
              '当前已分析文件较多（共 {count} 个），整理耗时可能较长，是否开启选择模式手动挑选文件进行整理？',
              { count: filteredFiles.length }
            )}
          </DialogDescription>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setShowThresholdDialog(false)
                navigate('/organize')
              }}
            >
              {t('否，直接整理全部')}
            </Button>
            <Button
              onClick={() => {
                setShowThresholdDialog(false)
                setIsOrganizeMode(true)
              }}
            >
              {t('是，开启选择模式')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 批量删除标签确认弹窗 */}
      <AlertDialog open={showBatchDeleteDialog} onOpenChange={setShowBatchDeleteDialog}>
        <AlertDialogContent className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-destructive">
              <MaterialIcon icon="warning" className="text-lg" />
              {t('批量删除标签确认')}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="text-sm text-muted-foreground space-y-2 pt-2">
                <p className="font-medium text-foreground">
                  {t('确定要删除选中的 {count} 个标签吗？', { count: selectedTags.length })}
                </p>
                <p className="text-xs text-muted-foreground/80">
                  {t('此操作将永久删除所选标签并清理所有文件的关联关系，不可撤销。')}
                </p>
                <div className="max-h-32 overflow-y-auto p-2 bg-muted/50 rounded border border-border/40 text-xs flex flex-wrap gap-1.5 mt-2">
                  {selectedTags.map((tag, idx) => (
                    <span
                      key={`${tag.dimensionId}-${tag.tagValue}-${tag.codePath || tag.code || idx}`}
                      className="px-1.5 py-0.5 bg-background rounded border border-border/60 text-foreground text-[11px]"
                    >
                      {tag.tagValue}
                    </span>
                  ))}
                </div>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="mt-4 flex items-center justify-end gap-2">
            <AlertDialogCancel asChild>
              <Button variant="outline" disabled={isDeletingBatchTags}>
                {t('取消')}
              </Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                onClick={handleExecuteBatchDeleteTags}
                disabled={isDeletingBatchTags}
                className="dark:text-foreground"
              >
                {isDeletingBatchTags ? (
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block animate-spin rounded-full h-3.5 w-3.5 border-2 border-current border-t-transparent" />
                    {t('删除中...')}
                  </span>
                ) : (
                  t('确认删除')
                )}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default AnalyzedDirectory
