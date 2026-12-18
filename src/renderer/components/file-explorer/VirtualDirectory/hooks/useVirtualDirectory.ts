import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useAnalyzedDirectoryStore } from '../../../../stores/analyzed-directory-store'
import { resolveTargetId } from '../../../../lib/virtual-directory-utils'
import { reportRendererStartupMarkAfterPaint } from '../../../../lib/startup-timeline'
import {
  VirtualDirectory as VirtualDirectoryType,
  VirtualDirectoryNode,
  WorkspaceDirectory,
  DimensionGroup,
  SelectedTag,
  UnionMode
} from '@firefly/types'
import { useSearchStore } from '../../../../stores/search-store'
import { useTierStore } from '../../../../stores/tier-store'
import { useNavigate, useLocation } from 'react-router-dom'
import { useVirtualDirectoryStore } from '../../../../stores/virtual-directory-store'
import { sanitizeDirectoryName, getFileNameFromPath, logger, LogCategory } from '@firefly/shared'
import { toast } from '../../../common/Toast'
import { getSelectedTagsFromSet } from '../../dimension-tree-utils'
import { useNavigationHistory } from './useNavigationHistory'
import { useExportPreview } from './useExportPreview'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { PAGE_IDS } from '../../../../constants/page-ids'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { useSettingsStore } from '../../../../stores/settings-store'
import { getUniqueVirtualDirectoryName } from '../utils/vdir-naming-utils'
import { normalizeVirtualDirectoryFile } from '../utils/vdir-file-normalize'
import { useVirtualNavigation } from './useVirtualNavigation'
import { useSearchViewAutoSwitch } from '../../FileList/hooks/useSearchViewAutoSwitch'

const isVirtualDirectoryPath = (pathname: string): boolean =>
  pathname === '/virtual-directory' || pathname.startsWith('/virtual-directory/')

export const useVirtualDirectory = () => {
  const [virtualDirectories, setVirtualDirectories] = useState<VirtualDirectoryType[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [activeItem, setActiveItem] = useState<any | null>(null)
  const [selectedFileListFiles, setSelectedFileListFiles] = useState<any[]>([])
  const lastSelectedFileRef = useRef<any>(null)
  const [viewMode, setViewMode] = useState<'list' | 'grid' | 'waterfall' | 'search-list'>('grid')
  const [vdirSidebarTab, setVdirSidebarTab] = useState<'directory' | 'dimensions'>('directory')
  const [dimensionGroups, setDimensionGroups] = useState<DimensionGroup[]>([])
  const [pathCountMap, setPathCountMap] = useState<Record<string, number> | undefined>(undefined)
  const [selectedTags, setSelectedTags] = useState<SelectedTag[]>([])
  const [isDimensionLoading, setIsDimensionLoading] = useState(false)
  const dimensionLoadSeqRef = useRef(0)
  const lastDimensionScopeKeyRef = useRef<string | null>(null)
  const lastDimensionTreeRevRef = useRef<number>(0)
  const vdirListSeqRef = useRef(0)
  const treeLoadSeqRef = useRef(0)
  const configLanguage = useSettingsStore(s => s.config.language)
  const { activeLanguage } = useVoerkaI18n(i18nScope)
  const currentLanguage = configLanguage || activeLanguage || 'zh-CN'
  const [filteredFilesByTags, setFilteredFilesByTags] = useState<any[]>([])
  const [isFilteredFilesLoading, setIsFilteredFilesLoading] = useState(false)
  const [vdirMultiSelectMode, setVdirMultiSelectMode] = useState(false)
  const [unionMode, setUnionMode] = useState<UnionMode>('union')
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set())
  const [isFlatMode, setIsFlatMode] = useState(false)

  const setPreviewFile = useCallback((_file: any) => {
    /* No-op: legacy placeholder */
  }, [])

  const handleSelectionChange = useCallback(
    (
      tagsSet: Set<string>,
      reason: 'toggle' | 'selectAll' | 'invert' | 'clear',
      updatedParentTagMap: Map<string, string[]>
    ) => {
      const selectedList = getSelectedTagsFromSet(tagsSet, dimensionGroups, updatedParentTagMap)
      setSelectedTags(selectedList)
    },
    [dimensionGroups]
  )

  const selectionStack = useMemo(() => {
    return selectedTags.map(t => `${t.dimensionId}::${t.parentTagValue || ''}::${t.tagValue}`)
  }, [selectedTags])

  const handleModeChange = useCallback((mode: UnionMode) => {
    setUnionMode(mode)
  }, [])

  const handleTagClick = useCallback((tag: SelectedTag) => {
    setSelectedTags(prev => {
      const isSame =
        prev.length === 1 &&
        prev[0].dimensionId === tag.dimensionId &&
        prev[0].tagValue === tag.tagValue &&
        prev[0].parentTagValue === tag.parentTagValue &&
        prev[0].viaParentCode === tag.viaParentCode &&
        (prev[0].codePath ?? '') === (tag.codePath ?? '')
      return isSame ? [] : [tag]
    })
  }, [])

  const navigate = useNavigate()
  const location = useLocation()
  const pathnameRef = useRef(location.pathname)
  pathnameRef.current = location.pathname
  const cancelFirstListMarkRef = useRef<(() => void) | null>(null)
  const scheduleFirstListPaintedMark = useCallback(() => {
    if (!isVirtualDirectoryPath(pathnameRef.current)) return
    cancelFirstListMarkRef.current?.()
    cancelFirstListMarkRef.current = reportRendererStartupMarkAfterPaint(
      'renderer:first-list-painted'
    )
  }, [])
  useEffect(() => {
    if (!isVirtualDirectoryPath(location.pathname)) {
      cancelFirstListMarkRef.current?.()
      cancelFirstListMarkRef.current = null
    }
  }, [location.pathname])
  useEffect(() => {
    return () => {
      cancelFirstListMarkRef.current?.()
      cancelFirstListMarkRef.current = null
    }
  }, [])
  const isExportMode = location.pathname === '/virtual-directory/export'
  const queryId = useMemo(() => {
    const params = new URLSearchParams(location.search)
    const idStr = params.get('id')
    return idStr ? Number(idStr) : null
  }, [location.search])
  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(s => s.currentWorkspaceDirectory)
  const setCurrentWorkspaceDirectory = useAnalyzedDirectoryStore(
    s => s.setCurrentWorkspaceDirectory
  )
  // R-20：整店订阅改稳定细粒度 selector
  const virtualDirectoryKeyword = useSearchStore(s => s.virtualDirectoryKeyword)
  const setVirtualDirectoryKeyword = useSearchStore(s => s.setVirtualDirectoryKeyword)
  const setAnalyzedDirectoryKeyword = useSearchStore(s => s.setAnalyzedDirectoryKeyword)

  // 搜索关键词非空时自动切换至 search-list 视图，清空后恢复原模式
  useSearchViewAutoSwitch({
    keyword: virtualDirectoryKeyword,
    viewMode,
    setViewMode
  })
  const computed_limits = useTierStore(s => s.computed_limits)
  const entitlements = useTierStore(s => s.entitlements)

  const vdirSlotLimit = useMemo(() => {
    const wsId = currentWorkspaceDirectory?.id
    if (!computed_limits) return 2
    if (wsId !== undefined) {
      return (
        (computed_limits as any).vdir_slot_limit_by_workspace?.[wsId] ??
        computed_limits.vdir_slot_limit ??
        2
      )
    }
    return computed_limits.vdir_slot_limit ?? 2
  }, [computed_limits, currentWorkspaceDirectory?.id])

  const [treeData, setTreeData] = useState<VirtualDirectoryNode[]>([])
  const [selectedNode, setSelectedNode] = useState<VirtualDirectoryNode | null>(null)
  const [rootNode, setRootNode] = useState<VirtualDirectoryNode | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem('vdir_sidebar_collapsed') === 'true'
    } catch {
      return false
    }
  })

  useEffect(() => {
    try {
      localStorage.setItem('vdir_sidebar_collapsed', String(sidebarCollapsed))
    } catch {
      // localStorage 不可用时静默失败
    }
  }, [sidebarCollapsed])

  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const setWorkspaceDirectories = useVirtualDirectoryStore(s => s.setWorkspaceDirectories)

  const [showDirectoryDropdown, setShowDirectoryDropdown] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null!)

  const loadWorkspaceDirectories = useCallback(async () => {
    try {
      const dirs = await window.electronAPI!.getAllWorkspaceDirectories()
      setWorkspaceDirectories(dirs || [])
    } catch (e) {
      logger.error(LogCategory.VIRTUAL_DIRECTORY, '加载工作区目录失败:', e)
    }
  }, [setWorkspaceDirectories])

  useEffect(() => {
    const initWorkspace = async () => {
      if (!currentWorkspaceDirectory?.id || !currentWorkspaceDirectory?.path) {
        try {
          const currentDir = await window.electronAPI!.getCurrentWorkspaceDirectory()
          if (currentDir) {
            setCurrentWorkspaceDirectory(currentDir)
          }
        } catch (e) {
          logger.error(LogCategory.VIRTUAL_DIRECTORY, '初始化获取工作目录失败:', e)
        }
      }
    }
    initWorkspace()
  }, [currentWorkspaceDirectory?.id, currentWorkspaceDirectory?.path, setCurrentWorkspaceDirectory])

  // 切换工作目录时立即清空上一个工作区的虚拟目录、树快照、维度筛选与分栏预览，避免跨工作区界面残留
  const prevWorkspaceRef = useRef<{ id?: number; path?: string } | null | undefined>(undefined)
  const staleSelectedIdRef = useRef<number | null>(null)
  useEffect(() => {
    const isPathEqual = (a?: string, b?: string) => {
      if (!a || !b) return false
      const electronEqual = window.electronAPI?.utils?.isPathEqual
      if (typeof electronEqual === 'function') return electronEqual(a, b)
      const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      return norm(a) === norm(b)
    }
    const isSameWorkspace = (
      a: { id?: number; path?: string } | null,
      b: { id?: number; path?: string } | null
    ) => {
      if (!a && !b) return true
      if (!a || !b) return false
      if (a.path && b.path) return isPathEqual(a.path, b.path)
      if (typeof a.id === 'number' && typeof b.id === 'number') return a.id === b.id
      return false
    }

    const prevWs = prevWorkspaceRef.current
    const nextWs = currentWorkspaceDirectory
      ? { id: currentWorkspaceDirectory.id, path: currentWorkspaceDirectory.path }
      : null
    if (prevWs !== undefined && prevWs !== null && !isSameWorkspace(prevWs, nextWs)) {
      vdirListSeqRef.current += 1
      treeLoadSeqRef.current += 1
      dimensionLoadSeqRef.current += 1
      // 当次 commit 内 selectedId 仍为旧工作区 ID，记录旧值以阻止同 commit 的维度查询携旧 selectedId 串包
      staleSelectedIdRef.current = selectedId
      setVirtualDirectories([])
      setSelectedId(null)
      setTreeData([])
      setRootNode(null)
      setSelectedNode(null)
      setActiveItem(null)
      setSelectedFileListFiles([])
      lastSelectedFileRef.current = null
      setExpandedKeys(new Set())
      lastDimensionScopeKeyRef.current = null
      lastDimensionTreeRevRef.current = 0
      setDimensionGroups([])
      setPathCountMap(undefined)
      setSelectedTags([])
      setFilteredFilesByTags([])
      setIsDimensionLoading(false)
      usePreviewOverlayStore.getState().clearPreview(PAGE_IDS.VIRTUAL_DIRECTORY)
    }
    prevWorkspaceRef.current = nextWs
  }, [currentWorkspaceDirectory?.id, currentWorkspaceDirectory?.path])

  const loadVDirs = useCallback(async () => {
    const seq = ++vdirListSeqRef.current
    const workspaceTarget: number | string | undefined =
      typeof currentWorkspaceDirectory?.id === 'number' && currentWorkspaceDirectory.id > 0
        ? currentWorkspaceDirectory.id
        : currentWorkspaceDirectory?.path || undefined
    if (workspaceTarget !== undefined) {
      try {
        const list = await window.electronAPI.virtualDirectory.list(workspaceTarget)
        if (seq !== vdirListSeqRef.current) return
        staleSelectedIdRef.current = null
        const validList = list || []
        setVirtualDirectories(validList)
        if (validList.length > 0) {
          setSelectedId(prev => {
            if (queryId && validList.some((d: VirtualDirectoryType) => d.id === queryId)) {
              return queryId
            }
            if (prev && validList.some((d: VirtualDirectoryType) => d.id === prev)) {
              return prev
            }
            return validList[0].id
          })
        } else {
          setSelectedId(null)
          scheduleFirstListPaintedMark()
        }
      } catch (e) {
        if (seq !== vdirListSeqRef.current) return
        staleSelectedIdRef.current = null
        logger.error(LogCategory.VIRTUAL_DIRECTORY, '加载虚拟目录列表失败:', e)
        setVirtualDirectories([])
        setSelectedId(null)
        scheduleFirstListPaintedMark()
      }
    } else {
      staleSelectedIdRef.current = null
      setVirtualDirectories([])
      setSelectedId(null)
      scheduleFirstListPaintedMark()
    }
  }, [
    currentWorkspaceDirectory?.id,
    currentWorkspaceDirectory?.path,
    queryId,
    scheduleFirstListPaintedMark
  ])

  const loadTree = useCallback(async () => {
    const seq = ++treeLoadSeqRef.current
    if (!selectedId) {
      setTreeData([])
      setRootNode(null)
      setSelectedNode(null)
      setActiveItem(null)
      setSelectedFileListFiles([])
      lastSelectedFileRef.current = null
      return
    }
    logger.info(
      LogCategory.VIRTUAL_DIRECTORY,
      `[前端] loadTree 开始请求目录快照, selectedId:`,
      selectedId
    )
    try {
      const res = await window.electronAPI.virtualDirectory.getTreeSnapshotAsTree(selectedId)
      if (seq !== treeLoadSeqRef.current) return
      const tree = Array.isArray(res) ? res : res?.tree || []
      setTreeData(tree)
      setRootNode(res?.rootNode || null)
      scheduleFirstListPaintedMark()
    } catch (e) {
      if (seq !== treeLoadSeqRef.current) return
      logger.error(LogCategory.VIRTUAL_DIRECTORY, '[前端] 获取目录树快照失败:', e)
      setTreeData([])
      setRootNode(null)
      scheduleFirstListPaintedMark()
    }
    if (seq !== treeLoadSeqRef.current) return
    setSelectedNode(null)
    setActiveItem(null)
    setSelectedFileListFiles([])
    lastSelectedFileRef.current = null
  }, [selectedId, scheduleFirstListPaintedMark])

  const loadVdirDimensions = useCallback(
    async (options?: { forceRefresh?: boolean }) => {
      const seq = ++dimensionLoadSeqRef.current
      if (!selectedId && !currentWorkspaceDirectory?.path) {
        lastDimensionScopeKeyRef.current = null
        lastDimensionTreeRevRef.current = 0
        setDimensionGroups([])
        setPathCountMap(undefined)
        setIsDimensionLoading(false)
        return
      }
      setIsDimensionLoading(true)
      try {
        const wsId =
          (currentWorkspaceDirectory as any)?.workspace_id ?? (currentWorkspaceDirectory as any)?.id
        const res = await window.electronAPI.analyzedDirectory.getDimensionGroups({
          virtualDirectoryId: selectedId || undefined,
          workspaceDirectoryPath: !selectedId ? currentWorkspaceDirectory?.path : undefined,
          ...(wsId !== undefined ? { workspaceId: wsId } : {}),
          language: currentLanguage,
          removeEmptyTags: false,
          ...(options?.forceRefresh ? { forceRefresh: true } : {})
        })
        if (seq !== dimensionLoadSeqRef.current) return
        lastDimensionScopeKeyRef.current = res.scopeKey ?? null
        lastDimensionTreeRevRef.current = typeof res.treeRev === 'number' ? res.treeRev : 0
        setDimensionGroups(res.groups)
        setPathCountMap(res.pathCountMap)
      } catch (e) {
        if (seq !== dimensionLoadSeqRef.current) return
        logger.error(LogCategory.VIRTUAL_DIRECTORY, '获取虚拟目录维度组失败:', e)
      } finally {
        if (seq === dimensionLoadSeqRef.current) {
          setIsDimensionLoading(false)
        }
      }
    },
    [selectedId, currentWorkspaceDirectory?.path, currentLanguage]
  )

  // 切换虚拟目录时立即清空旧目录的选中态与维度树快照锚点，必须在触发新维度查询的 effect 之前执行
  useEffect(() => {
    dimensionLoadSeqRef.current += 1
    lastDimensionScopeKeyRef.current = null
    lastDimensionTreeRevRef.current = 0
    setSelectedTags([])
    setFilteredFilesByTags([])
    setDimensionGroups([])
    setPathCountMap(undefined)
  }, [selectedId])

  useEffect(() => {
    if (staleSelectedIdRef.current !== null) {
      if (selectedId === staleSelectedIdRef.current) {
        return
      }
      staleSelectedIdRef.current = null
    }
    if ((selectedId || currentWorkspaceDirectory?.path) && vdirSidebarTab === 'dimensions') {
      loadVdirDimensions()
    }
  }, [selectedId, currentWorkspaceDirectory?.path, vdirSidebarTab, loadVdirDimensions])

  // 订阅主进程异步推送的维度树全量/局部补丁（SWR 过期快照后台重建回推），
  // 防止虚拟目录文件变动后命中旧快照并永久冻结在过期的分类维度树上
  useEffect(() => {
    const unsubscribe = window.electronAPI?.analyzedDirectory?.onDimensionGroupsPatched?.(patch => {
      if (!patch || !patch.scopeKey) return
      if (
        !lastDimensionScopeKeyRef.current ||
        patch.scopeKey !== lastDimensionScopeKeyRef.current
      ) {
        return
      }
      if (patch.treeRev < lastDimensionTreeRevRef.current) {
        return
      }
      lastDimensionTreeRevRef.current = patch.treeRev

      if (patch.patchMode === 'pan_groups_only') {
        if (Array.isArray(patch.groups) && patch.groups.length > 0) {
          const patchByCode = new Map<string, any>()
          const patchById = new Map<number, any>()
          for (const pg of patch.groups) {
            if (pg.code) patchByCode.set(pg.code, pg)
            if (typeof pg.id === 'number') patchById.set(pg.id, pg)
          }
          setDimensionGroups(prev =>
            prev.length > 0
              ? prev.map(g => {
                  if (g.code && patchByCode.has(g.code)) return patchByCode.get(g.code)
                  if (typeof g.id === 'number' && patchById.has(g.id)) return patchById.get(g.id)
                  return g
                })
              : patch.groups
          )
        }
      } else if (Array.isArray(patch.groups)) {
        setDimensionGroups(patch.groups)
      }

      if (patch.pathCountMap) {
        setPathCountMap(patch.pathCountMap)
      }
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [])

  useEffect(() => {
    const handleVDirUpdate = (e: any) => {
      loadVDirs()
      if (e?.detail?.vdirId) {
        setSelectedId(e.detail.vdirId)
      }
    }
    window.addEventListener('vdir:updated', handleVDirUpdate)
    return () => {
      window.removeEventListener('vdir:updated', handleVDirUpdate)
    }
  }, [loadVDirs])

  // 跨模式重置：从普通虚拟目录模式进入导出模式时，彻底清空旧选中态，防止历史残留污染导出预览
  const prevIsExportModeRef = useRef(isExportMode)
  useEffect(() => {
    if (prevIsExportModeRef.current !== isExportMode) {
      prevIsExportModeRef.current = isExportMode
      if (isExportMode) {
        setSelectedTags([])
        setFilteredFilesByTags([])
      }
    }
  }, [isExportMode])

  const loadFilteredFilesByTags = useCallback(async () => {
    if (!selectedTags || selectedTags.length === 0) {
      setFilteredFilesByTags([])
      return
    }
    setIsFilteredFilesLoading(true)
    try {
      const result = await window.electronAPI!.analyzedDirectory.getFilteredFiles({
        selectedTags,
        sortBy: 'name',
        sortOrder: 'asc',
        workspaceDirectoryPath: currentWorkspaceDirectory?.path,
        virtualDirectoryId: selectedId || undefined,
        searchKeyword: virtualDirectoryKeyword,
        unionMode
      })
      const mapped = result.map(
        (f: any) =>
          ({
            id: f.id,
            status: f.status,
            path: f.path,
            _rawName: f.name,
            _rawSmartName: f.smartName || f.name,
            name: f.name || f.smartName || getFileNameFromPath(f.path) || 'unknown',
            smartName: f.smartName || f.name,
            size: f.size || 0,
            extension: '.' + (f.path.split('.').pop()?.toLowerCase() || ''),
            isFile: true,
            fileFingerprint: f.fileFingerprint,
            originalPath: f.path,
            qualityScore: f.qualityScore,
            description: f.description,
            tags: f.tags,
            tagCodes: f.tagCodes,
            author: f.author,
            language: f.language,
            analyzedAt: f.analyzedAt
          }) as any
      )
      setFilteredFilesByTags(mapped)
    } catch (e) {
      logger.error(LogCategory.VIRTUAL_DIRECTORY, '按标签加载文件失败:', e)
    } finally {
      setIsFilteredFilesLoading(false)
    }
  }, [
    selectedId,
    selectedTags,
    unionMode,
    virtualDirectoryKeyword,
    currentWorkspaceDirectory?.path
  ])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handleTagsChanged = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (selectedId && vdirSidebarTab === 'dimensions') {
          loadVdirDimensions({ forceRefresh: true })
        }
        if (selectedId && selectedTags.length > 0) {
          loadFilteredFilesByTags()
        }
      }, 150)
    }
    window.addEventListener('tags-updated', handleTagsChanged)
    window.addEventListener('tags:updated', handleTagsChanged)
    window.addEventListener('smartname-updated', handleTagsChanged)
    window.addEventListener('files-updated', handleTagsChanged)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('tags-updated', handleTagsChanged)
      window.removeEventListener('tags:updated', handleTagsChanged)
      window.removeEventListener('smartname-updated', handleTagsChanged)
      window.removeEventListener('files-updated', handleTagsChanged)
    }
  }, [selectedId, vdirSidebarTab, selectedTags.length, loadVdirDimensions, loadFilteredFilesByTags])

  useEffect(() => {
    if (selectedTags.length > 0) {
      const timer = setTimeout(() => {
        loadFilteredFilesByTags()
      }, 150)
      return () => clearTimeout(timer)
    } else {
      setFilteredFilesByTags([])
    }
  }, [selectedTags, unionMode, loadFilteredFilesByTags])

  useEffect(() => {
    loadTree()
  }, [selectedId, loadTree])

  useEffect(() => {
    if (queryId) {
      setSelectedId(queryId)
    }
  }, [queryId])

  useEffect(() => {
    loadVDirs()
  }, [currentWorkspaceDirectory?.id, loadVDirs])

  // 监听增量整理完成事件，自动刷新虚拟目录数据
  useEffect(() => {
    const handleIncrementalUpdated = async () => {
      await loadVDirs()
      // selectedId 在增量整理中未改变（同一虚拟目录），需要显式刷新树快照与分类维度
      await loadTree()
      if (vdirSidebarTab === 'dimensions') {
        await loadVdirDimensions({ forceRefresh: true })
      }
    }
    window.addEventListener('vdir:incremental-updated', handleIncrementalUpdated)
    return () => {
      window.removeEventListener('vdir:incremental-updated', handleIncrementalUpdated)
    }
  }, [loadVDirs, loadTree, vdirSidebarTab, loadVdirDimensions])

  const handleRename = useCallback(
    async (id: number, newName: string) => {
      if (!newName.trim()) {
        toast.error(t('名称不能为空'))
        return
      }
      const sanitized = sanitizeDirectoryName(newName)
      if (!sanitized) {
        toast.error(t('名称包含非法字符'))
        return
      }
      const otherNames = virtualDirectories.filter(vd => vd.id !== id).map(vd => vd.name)
      const finalName = getUniqueVirtualDirectoryName(sanitized, otherNames)

      try {
        await window.electronAPI.virtualDirectory.rename(id, finalName)
        toast.success(t('重命名成功'))
        await loadVDirs()
      } catch (e: any) {
        toast.error(e.message || t('重命名失败'))
      }
    },
    [virtualDirectories, loadVDirs]
  )

  const executeDelete = useCallback(
    async (id: number) => {
      try {
        await window.electronAPI.virtualDirectory.delete(id, { deletePhysical: false })
        toast.success(t('删除成功'))
        window.dispatchEvent(new CustomEvent('vdir:deleted', { detail: { id } }))
        if (selectedId === id) {
          setSelectedId(null)
          setTreeData([])
        }
        await loadVDirs()
      } catch (e) {
        toast.error(t('删除失败'))
      }
    },
    [selectedId, loadVDirs]
  )

  const handleRegenerate = useCallback(
    async (vd: VirtualDirectoryType) => {
      toast.info(t('正在跳转到整理页面...'))
      navigate(`/organize?vdId=${vd.id}&action=regenerate`)
    },
    [navigate]
  )

  const currentVD = useMemo(() => {
    return virtualDirectories.find(d => d.id === selectedId)
  }, [virtualDirectories, selectedId])

  const isVdirActive = useMemo(() => {
    if (!selectedId || virtualDirectories.length === 0) return false
    const idx = virtualDirectories.findIndex(v => v.id === selectedId)
    if (idx === -1) return false
    const vd = virtualDirectories[idx]
    const hasVdirAccess = entitlements?.some(
      (e: any) =>
        e.type === 'access_vdir' && String(e.metadata?.virtual_directory_id) === String(vd.id)
    )
    if (hasVdirAccess) return true
    const unprotectedBefore = virtualDirectories
      .slice(0, idx)
      .filter(
        v =>
          !entitlements?.some(
            (e: any) =>
              e.type === 'access_vdir' && String(e.metadata?.virtual_directory_id) === String(v.id)
          )
      ).length
    return unprotectedBefore < vdirSlotLimit
  }, [selectedId, virtualDirectories, vdirSlotLimit, entitlements])

  const totalFiles = useMemo(() => {
    return treeData.reduce((acc, node) => acc + (node.fileCount || 0), 0)
  }, [treeData])

  /**
   * 收集整个虚拟目录树的所有文件（含各级维度子目录与根目录散文件），
   * 搜索时以此作为独立的扁平搜索空间，结果不受当前所在目录影响。
   * 每个文件附加 pathTags（所在维度路径），便于展示文件归属。
   */
  const collectAllVirtualFiles = useCallback((): any[] => {
    const files: any[] = []
    const walk = (nodes: VirtualDirectoryNode[], pathTags: string[]) => {
      for (const node of nodes) {
        const nodeTags = node.name ? [...pathTags, node.name] : pathTags
        for (const f of node.files || []) {
          files.push({ ...f, pathTags: nodeTags })
        }
        walk(node.subdirectories || [], nodeTags)
      }
    }
    walk(treeData, [])
    if (rootNode?.rootFiles && rootNode.rootFiles.length > 0) {
      files.push(...rootNode.rootFiles.map(f => ({ ...f, pathTags: [] })))
    }
    return files
  }, [treeData, rootNode])

  const fileListFiles = useMemo(() => {
    // 搜索或平铺模式下从整个虚拟目录树收集文件（扁平搜索空间），不受当前所在目录影响
    const isSearching = !!virtualDirectoryKeyword?.trim()
    const sourceFiles =
      isSearching || isFlatMode
        ? collectAllVirtualFiles()
        : selectedNode
          ? selectedNode.files
          : rootNode?.rootFiles || []
    // 与左侧目录树点击共用同一归一化函数，保证两侧 activeItem 形状完全一致（path/extension 不缺失）
    const mapped = sourceFiles.map(f => ({
      ...normalizeVirtualDirectoryFile(f),
      pathTags: isSearching ? f.pathTags : undefined
    }))

    if (isSearching) {
      const keyword = virtualDirectoryKeyword.toLowerCase().trim()
      return mapped.filter(f => {
        const name = f.name?.toLowerCase() || ''
        const smartName = f.smartName?.toLowerCase() || ''
        const originalPath = f.originalPath?.toLowerCase() || ''
        const description = f.description?.toLowerCase() || ''
        const tags = (f.tags || []).some((tag: string) => tag.toLowerCase().includes(keyword))
        return (
          name.includes(keyword) ||
          smartName.includes(keyword) ||
          originalPath.includes(keyword) ||
          description.includes(keyword) ||
          tags
        )
      })
    }
    return mapped
  }, [
    selectedNode,
    rootNode,
    treeData,
    virtualDirectoryKeyword,
    isFlatMode,
    collectAllVirtualFiles
  ])

  const fileListDirectories = useMemo(() => {
    // 搜索或平铺模式下隐藏目录列表，仅展示扁平的文件结果
    if (virtualDirectoryKeyword?.trim() || isFlatMode) {
      return []
    }
    const sourceDirs = selectedNode ? selectedNode.subdirectories : treeData
    const mapped = (sourceDirs || []).map(
      d =>
        ({
          id: `vdir-${d.name}`,
          path: d.name,
          name: d.name,
          parentPath: selectedNode ? selectedNode.name : '',
          isDirectory: true,
          modifiedAt: new Date()
        }) as any
    )

    if (virtualDirectoryKeyword?.trim()) {
      const keyword = virtualDirectoryKeyword.toLowerCase().trim()
      return mapped.filter(d => d.name.toLowerCase().includes(keyword))
    }
    return mapped
  }, [selectedNode, treeData, virtualDirectoryKeyword, isFlatMode])

  const allFiles = useMemo(() => {
    const files: any[] = []
    const collect = (nodes: VirtualDirectoryNode[], pathTags: string[] = []) => {
      for (const node of nodes) {
        const nodeTags = node.name ? [...pathTags, node.name] : pathTags
        for (const f of node.files || []) {
          files.push({ ...f, tags: nodeTags })
        }
        if (node.subdirectories && node.subdirectories.length > 0) {
          collect(node.subdirectories, nodeTags)
        }
      }
    }
    collect(treeData)
    if (rootNode?.rootFiles && rootNode.rootFiles.length > 0) {
      files.push(...rootNode.rootFiles.map(f => ({ ...f, tags: [] })))
    }
    return files
  }, [treeData, rootNode])

  const exportFilesToUse = useMemo(() => {
    if (filteredFilesByTags && filteredFilesByTags.length > 0) {
      return filteredFilesByTags
    }
    // 分类维度模式下，严禁回退到 treeData 产生的虚拟目录物理文件夹名，防止标签命名空间污染
    if (vdirSidebarTab === 'dimensions') {
      return []
    }
    return allFiles
  }, [filteredFilesByTags, allFiles, vdirSidebarTab])

  const {
    options: exportPreviewOptions,
    updateOption,
    previewTree,
    totalFileCount,
    isTooManyTags
  } = useExportPreview(selectedTags, selectionStack, dimensionGroups, exportFilesToUse)

  const [showExportTooltip, setShowExportTooltip] = useState(false)

  useEffect(() => {
    setShowExportTooltip(false)
    const isDismissed =
      localStorage.getItem('tooltip_dismissed_header_export_satisfaction_hint') === 'true'
    if (isDismissed) return

    if (
      isVdirActive &&
      virtualDirectories.length > 0 &&
      selectedId &&
      !isExportMode &&
      vdirSidebarTab === 'dimensions' &&
      selectedTags.length > 0 &&
      previewTree.length > 0
    ) {
      const timer = setTimeout(() => {
        setShowExportTooltip(true)
      }, 800)
      return () => clearTimeout(timer)
    }
  }, [
    isVdirActive,
    virtualDirectories,
    selectedId,
    isExportMode,
    vdirSidebarTab,
    selectedTags,
    previewTree
  ])

  const { virtualBasePath, virtualCurrentPath, handleVirtualNavigate, selectedNodePathChain } =
    useVirtualNavigation({
      currentVD,
      treeData,
      selectedNode,
      setSelectedNode,
      setPreviewFile,
      setActiveItem,
      setSelectedFileListFiles
    })

  useEffect(() => {
    if (!selectedNode || treeData.length === 0) return
    const chain = selectedNodePathChain
    if (chain.length === 0) return
    setExpandedKeys(prev => {
      let changed = false
      const next = new Set(prev)
      for (let i = 0; i < chain.length - 1; i++) {
        const key = `dir-${chain[i].name}`
        if (!next.has(key)) {
          next.add(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [selectedNode, selectedNodePathChain, treeData])

  const {
    currentHistoryIndex,
    navigationTrigger,
    handleBack,
    handleForward,
    handleUp,
    navigationHistory
  } = useNavigationHistory({
    selectedId,
    virtualCurrentPath,
    handleVirtualNavigate
  })

  const handleFileListFileSelect = useCallback(
    (newSelection: any[], isFromCheckbox = false) => {
      const { isPathEqual } = window.electronAPI!.utils

      if (isFromCheckbox) {
        const resolvedSelection = newSelection
          .map(item => {
            const pathStr =
              typeof item === 'string' ? item : (item as any)?.path || (item as any)?.originalPath
            return pathStr
              ? fileListFiles.find(f => f.path && isPathEqual(f.path, pathStr))
              : undefined
          })
          .filter(Boolean)

        setSelectedFileListFiles(resolvedSelection)
        if (resolvedSelection.length > 0) {
          lastSelectedFileRef.current = resolvedSelection[resolvedSelection.length - 1]
          setActiveItem(lastSelectedFileRef.current)
        }
      } else if (newSelection.length > 0) {
        const firstItem = newSelection[0]
        const pathStr =
          typeof firstItem === 'string' ? firstItem : firstItem?.path || firstItem?.originalPath

        const foundFile = pathStr
          ? fileListFiles.find(f => f.path && isPathEqual(f.path, pathStr))
          : undefined
        if (foundFile) {
          if (
            lastSelectedFileRef.current?.path &&
            isPathEqual(lastSelectedFileRef.current.path, foundFile.path)
          ) {
            // 再次点击同一文件 → 取消选中，属性面板回到目录分析模式
            setSelectedFileListFiles([])
            setActiveItem(null)
            lastSelectedFileRef.current = null
          } else {
            setSelectedFileListFiles([foundFile])
            setActiveItem(foundFile)
            lastSelectedFileRef.current = foundFile
          }
          return
        }

        const foundDir = pathStr
          ? fileListDirectories.find(d => (d as any).path && isPathEqual((d as any).path, pathStr))
          : undefined
        if (foundDir) {
          if (
            lastSelectedFileRef.current?.path &&
            isPathEqual(lastSelectedFileRef.current.path, (foundDir as any).path)
          ) {
            // 再次点击同一目录 → 取消选中，属性面板回到目录分析模式
            setSelectedFileListFiles([])
            setActiveItem(null)
            lastSelectedFileRef.current = null
          } else {
            const sourceDirs = selectedNode ? selectedNode.subdirectories : treeData
            const originalNode = sourceDirs?.find(d => d.name === pathStr)
            setSelectedFileListFiles([foundDir])
            setActiveItem(originalNode || foundDir)
            lastSelectedFileRef.current = originalNode || foundDir
          }
        }
      } else {
        setSelectedFileListFiles([])
        // 清空选中文件，属性面板显示目录分析数据
        setActiveItem(null)
        lastSelectedFileRef.current = null
      }
    },
    [fileListFiles, fileListDirectories, selectedNode, treeData]
  )

  /**
   * 原子选中虚拟目录树中的文件节点：
   * 统一收口归一化、父节点定位、FileList 选区、activeItem 与 lastSelectedFileRef，
   * 分栏预览交由 FileExplorerLayout 单一驱动源同步，避免侧边栏与布局层双写竞态。
   */
  const selectVirtualFile = useCallback(
    (fileNode: any, parentNode?: VirtualDirectoryNode | null | 'ROOT') => {
      const needsNormalize = !fileNode?.path || fileNode.isFile !== true || '_rawName' in fileNode
      const normalized = needsNormalize ? normalizeVirtualDirectoryFile(fileNode) : fileNode
      if (parentNode === 'ROOT') {
        setSelectedNode(rootNode)
      } else if (parentNode) {
        setSelectedNode(parentNode)
      }
      setSelectedFileListFiles([normalized])
      setActiveItem(normalized)
      lastSelectedFileRef.current = normalized
    },
    [rootNode]
  )

  /** 原子选中虚拟目录树中的文件夹节点 */
  const selectVirtualDirectory = useCallback((dirNode: VirtualDirectoryNode) => {
    setSelectedNode(dirNode)
    setSelectedFileListFiles([])
    setActiveItem(dirNode)
    lastSelectedFileRef.current = null
  }, [])

  /** 切换侧边栏 Tab 或重置视图时清空文件选区，避免旧文件幽灵残留 */
  const clearVirtualSelection = useCallback((nextActiveItem: any | null = null) => {
    setSelectedFileListFiles([])
    setActiveItem(nextActiveItem)
    lastSelectedFileRef.current = null
  }, [])

  const handleFileListDirectoryChange = useCallback(
    (path: string) => {
      const sourceDirs = selectedNode ? selectedNode.subdirectories : treeData
      const foundSubdir = sourceDirs?.find(d => d.name === path)
      if (foundSubdir) {
        setSelectedNode(foundSubdir)
        setActiveItem(foundSubdir)
        setSelectedFileListFiles([])
        setExpandedKeys(prev => {
          const next = new Set(prev)
          next.add(`dir-${foundSubdir.name}`)
          return next
        })
      }
    },
    [selectedNode, treeData]
  )

  // 与 RealDirectory / AnalyzedDirectory 保持一致：页面预览态未初始化时默认 split。
  // 缺省 false 会让 FileExplorerLayout 的预览同步效应（if (pageId && showPreviewPanel)）永远短路，
  // 表现为点击目录树文件后预览面板无反应，直到点一次 FileList 才把 pageStates 初始化。
  const isSplitView = usePreviewOverlayStore(
    s => (s.pageStates[PAGE_IDS.VIRTUAL_DIRECTORY]?.mode ?? 'split') === 'split'
  )
  const currentWorkspaceDirectoryPath = currentWorkspaceDirectory?.path || null

  return {
    virtualDirectories,
    selectedId,
    setSelectedId,
    activeItem,
    setActiveItem,
    selectedFileListFiles,
    setSelectedFileListFiles,
    lastSelectedFileRef,
    viewMode,
    setViewMode,
    vdirSidebarTab,
    setVdirSidebarTab,
    dimensionGroups,
    pathCountMap,
    selectedTags,
    setSelectedTags,
    isDimensionLoading,
    filteredFilesByTags,
    isFilteredFilesLoading,
    vdirMultiSelectMode,
    setVdirMultiSelectMode,
    unionMode,
    expandedKeys,
    setExpandedKeys,
    handleSelectionChange,
    selectionStack,
    handleModeChange,
    handleTagClick,
    navigate,
    location,
    isExportMode,
    queryId,
    currentWorkspaceDirectory,
    setCurrentWorkspaceDirectory,
    virtualDirectoryKeyword,
    setVirtualDirectoryKeyword,
    setAnalyzedDirectoryKeyword,
    computed_limits,
    entitlements,
    vdirSlotLimit,
    treeData,
    selectedNode,
    setSelectedNode,
    rootNode,
    sidebarCollapsed,
    setSidebarCollapsed,
    workspaceDirectories,
    showDirectoryDropdown,
    setShowDirectoryDropdown,
    dropdownRef,
    loadWorkspaceDirectories,
    loadVDirs,
    loadTree,
    handleRename,
    executeDelete,
    handleRegenerate,
    currentVD,
    isVdirActive,
    totalFiles,
    fileListFiles,
    exportPreviewOptions,
    updateOption,
    previewTree,
    totalFileCount,
    isTooManyTags,
    showExportTooltip,
    setShowExportTooltip,
    handleVirtualNavigate,
    virtualCurrentPath,
    currentHistoryIndex,
    handleBack,
    handleForward,
    handleUp,
    navigationHistory,
    navigationTrigger,
    fileListDirectories,
    handleFileListFileSelect,
    handleFileListDirectoryChange,
    selectVirtualFile,
    selectVirtualDirectory,
    clearVirtualSelection,
    isSplitView,
    currentWorkspaceDirectoryPath,
    virtualBasePath,
    isFlatMode,
    setIsFlatMode
  }
}
