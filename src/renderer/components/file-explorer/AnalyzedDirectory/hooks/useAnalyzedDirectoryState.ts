import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import {
  WorkspaceDirectory,
  FileItem as FileType,
  SelectedTag,
  DimensionGroup,
  DimensionTag
} from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { performanceTracker } from '../../../../lib/performance-metrics'
import { reportRendererStartupMarkAfterPaint } from '../../../../lib/startup-timeline'
import { toast } from '../../../common/Toast'
import { t } from '@app/languages'
import { useAnalyzedDirectoryStore } from '../../../../stores/analyzed-directory-store'
import { useSettingsStore } from '../../../../stores/settings-store'
import { useModelStore } from '../../../../stores/model-store'
import { useSearchStore } from '../../../../stores/search-store'
import { useAnalysisQueueStore } from '../../../../stores/analysis-queue-store'
import { useSearchViewAutoSwitch } from '../../FileList/hooks/useSearchViewAutoSwitch'

/**
 * 维度组加载超时上限（毫秒）。
 *
 * 与主进程 Omni 分类树单次请求预算（TAXONOMY_TREE_TIMEOUT_MS = 20s，无重试）对齐并留出 5s 渲染/IPC 余量；
 * 冷启动场景会直接命中本地持久化 SWR 快照（< 16ms 返回），仅强制刷新或首次无快照全量构建会等待 Omni。
 */
const DIMENSION_LOAD_TIMEOUT_MS = 25000

/**
 * 为 Promise 追加超时上限：超时后 reject 并回调 onTimeout，
 * 供调用方区分「超时降级」与「真实失败」。
 *
 * 注意：被包裹的 Promise 仍会继续执行，其后续结果由调用方的请求序号机制丢弃。
 */
const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout()
      reject(new Error(`DIMENSION_LOAD_TIMEOUT(${timeoutMs}ms)`))
    }, timeoutMs)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })

/**
 * 虚拟目录状态管理 Hook
 * 处理工作目录、维度组、文件列表的加载和同步逻辑
 */
export const useAnalyzedDirectoryState = (
  isExportMode: boolean,
  clearSelectedTags: () => void,
  addSelectedTag: (tag: SelectedTag) => void,
  unionMode: 'union' | 'intersection' = 'union',
  onAnalysisComplete?: () => void
) => {
  const navigate = useNavigate()
  const location = useLocation()
  const currentPath = location.pathname
  const currentPathRef = useRef(currentPath)
  currentPathRef.current = currentPath
  const cancelFirstListMarkRef = useRef<(() => void) | null>(null)
  const scheduleFirstListPaintedMark = useCallback(() => {
    if (currentPathRef.current !== '/analyzed-directory') return
    cancelFirstListMarkRef.current?.()
    cancelFirstListMarkRef.current = reportRendererStartupMarkAfterPaint(
      'renderer:first-list-painted'
    )
  }, [])
  useEffect(() => {
    if (currentPath !== '/analyzed-directory') {
      cancelFirstListMarkRef.current?.()
      cancelFirstListMarkRef.current = null
    }
  }, [currentPath])
  useEffect(() => {
    return () => {
      cancelFirstListMarkRef.current?.()
      cancelFirstListMarkRef.current = null
    }
  }, [])
  // R-20：整店订阅改稳定细粒度 selector，无关 store 字段更新不再触发本页重渲染
  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(s => s.currentWorkspaceDirectory)
  const setCurrentWorkspaceDirectory = useAnalyzedDirectoryStore(
    s => s.setCurrentWorkspaceDirectory
  )
  const dimensionGroups = useAnalyzedDirectoryStore(s => s.dimensionGroups)
  const setDimensionGroups = useAnalyzedDirectoryStore(s => s.setDimensionGroups)
  const setPathCountMap = useAnalyzedDirectoryStore(s => s.setPathCountMap)
  const cacheDimensionTreeSnapshot = useAnalyzedDirectoryStore(s => s.cacheDimensionTreeSnapshot)
  const getCachedDimensionTreeSnapshot = useAnalyzedDirectoryStore(
    s => s.getCachedDimensionTreeSnapshot
  )
  const invalidateDimensionTreeCache = useAnalyzedDirectoryStore(
    s => s.invalidateDimensionTreeCache
  )
  const selectedTags = useAnalyzedDirectoryStore(s => s.selectedTags)
  const filteredFiles = useAnalyzedDirectoryStore(s => s.filteredFiles)
  const setFilteredFiles = useAnalyzedDirectoryStore(s => s.setFilteredFiles)
  const sortBy = useAnalyzedDirectoryStore(s => s.sortBy)
  const sortOrder = useAnalyzedDirectoryStore(s => s.sortOrder)
  const viewMode = useAnalyzedDirectoryStore(s => s.viewMode)
  const setSortBy = useAnalyzedDirectoryStore(s => s.setSortBy)
  const setSortOrder = useAnalyzedDirectoryStore(s => s.setSortOrder)
  const setViewMode = useAnalyzedDirectoryStore(s => s.setViewMode)
  const setSavedDirectories = useAnalyzedDirectoryStore(s => s.setSavedDirectories)
  const isLoading = useAnalyzedDirectoryStore(s => s.isLoading)
  const setIsLoading = useAnalyzedDirectoryStore(s => s.setIsLoading)
  const selectedItem = useAnalyzedDirectoryStore(s => s.selectedItem)
  const setSelectedItem = useAnalyzedDirectoryStore(s => s.setSelectedItem)
  const showDetailsPanel = useAnalyzedDirectoryStore(s => s.showDetailsPanel)
  const setShowDetailsPanel = useAnalyzedDirectoryStore(s => s.setShowDetailsPanel)
  const totalFilesCount = useAnalyzedDirectoryStore(s => s.totalFilesCount)
  const setTotalFilesCount = useAnalyzedDirectoryStore(s => s.setTotalFilesCount)
  const workspaceDirectories = useAnalyzedDirectoryStore(s => s.workspaceDirectories)
  const setWorkspaceDirectories = useAnalyzedDirectoryStore(s => s.setWorkspaceDirectories)

  const config = useSettingsStore(s => s.config)
  const getConfigValue = useSettingsStore(s => s.getConfigValue)
  const updateConfigValue = useSettingsStore(s => s.updateConfigValue)
  const serviceStatus = useModelStore(s => s.serviceStatus)
  const modelMode = useModelStore(s => s.modelMode)
  const analyzedDirectoryKeyword = useSearchStore(s => s.analyzedDirectoryKeyword)
  const setAnalyzedDirectoryKeyword = useSearchStore(s => s.setAnalyzedDirectoryKeyword)

  // 搜索关键词非空时自动切换至 search-list 视图，清空后恢复原模式
  useSearchViewAutoSwitch({
    keyword: analyzedDirectoryKeyword,
    viewMode,
    setViewMode
  })

  const [isDimensionLoading, setIsDimensionLoading] = useState(false)
  const [showDirectoryDropdown, setShowDirectoryDropdown] = useState(false)
  const [analyzedFilesCount, setAnalyzedFilesCount] = useState<number | null>(null)
  const [offset, setOffset] = useState(0)
  const [machineId, setMachineId] = useState('')

  const prevWorkspacePathRef = useRef<string | undefined>(undefined)
  const prevRoutePathRef = useRef<string | undefined>(currentPath)
  const lastResponseScopeKeyRef = useRef<string | null>(null)
  const lastTreeRevRef = useRef<number>(0)
  const lastSourceQualityRef = useRef<'omni_full' | 'sqlite_fallback' | undefined>(undefined)
  const lastIsRevalidatingRef = useRef<boolean>(false)
  const isPerformanceTrackingStarted = useRef(false)
  const isFirstLoadRef = useRef(true)
  const lastCompletedIds = useRef<Set<number>>(new Set())
  const refreshTimer = useRef<NodeJS.Timeout | null>(null)
  const [lastSingleTag, setLastSingleTag] = useState<SelectedTag | null>(null)
  /** 维度组请求序号：并发/过期请求不得覆盖最新一次加载的 loading 与数据状态 */
  const dimensionLoadSeqRef = useRef(0)
  /** 下次无参调用 loadDimensionGroups 时强制后台穿透刷新（供分析队列完成防抖复用） */
  const forceNextDimensionRefreshRef = useRef(false)
  /** 上一次观测到的 Omni 引擎运行态，用于识别「未就绪 → 运行中」的跃迁并补取受控维度树 */
  const omniRunningRef = useRef<boolean | null>(null)

  // Load initial data
  useEffect(() => {
    if (!isPerformanceTrackingStarted.current) {
      performanceTracker.clear()
      performanceTracker.start('Total Switch Time (Real to Virtual)')
      performanceTracker.start('Component Mount to Initial Render')
      isPerformanceTrackingStarted.current = true
    }
    loadWorkspaceDirectories()
  }, [])

  // R-21：分析队列完成检测由渲染期整店订阅改为 useEffect 内 subscribe 静默比对，
  // 队列进度推送不再触发已分析目录整页重渲染；加载器经 ref 取最新闭包，避免冻结旧状态。
  const refreshLoadersRef = useRef<{
    loadFilteredFiles: () => void
    loadDimensionGroups: () => void
    onAnalysisComplete?: () => void
  } | null>(null)

  useEffect(() => {
    const detectNewCompletion = (items: Array<{ id: number; status: string }>) => {
      const currentCompletedIds = new Set<number>()
      for (const item of items) {
        if (item.status === 'completed') currentCompletedIds.add(item.id)
      }

      let hasNewCompletion = false
      for (const id of currentCompletedIds) {
        if (!lastCompletedIds.current.has(id)) {
          hasNewCompletion = true
          break
        }
      }

      if (hasNewCompletion) {
        // 立即更新已知完成 ID 集合，防止防抖等待期间后续队列推送重复触发误判
        lastCompletedIds.current = currentCompletedIds

        logger.info(LogCategory.RENDERER, `[虚拟目录] 检测到项目分析完成，准备刷新数据...`)
        if (refreshTimer.current) clearTimeout(refreshTimer.current)

        refreshTimer.current = setTimeout(() => {
          invalidateDimensionTreeCache(
            useAnalyzedDirectoryStore.getState().currentWorkspaceDirectory?.path
          )
          forceNextDimensionRefreshRef.current = true
          refreshLoadersRef.current?.loadFilteredFiles()
          refreshLoadersRef.current?.loadDimensionGroups()
          refreshTimer.current = null
          refreshLoadersRef.current?.onAnalysisComplete?.()
        }, 1500)
      } else if (currentCompletedIds.size !== lastCompletedIds.current.size) {
        lastCompletedIds.current = currentCompletedIds
      }
    }

    // 挂载守卫（C4）：注册 subscribe 后立即对当前 getState() 执行一次初始检测，
    // 防完成态早于 effect 挂载达成而漏刷
    detectNewCompletion(useAnalysisQueueStore.getState().snapshot.items)

    const unsubscribe = useAnalysisQueueStore.subscribe((state, prevState) => {
      if (state.snapshot.items !== prevState.snapshot.items) {
        detectNewCompletion(state.snapshot.items)
      }
    })

    // StrictMode 双调用幂等清理：取消订阅并撤销未决防抖
    return () => {
      unsubscribe()
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current)
        refreshTimer.current = null
      }
    }
  }, [])

  // 仅在搜索关键词/排序变更时刷新 store 侧文件列表；
  // 标签筛选（selectedTags / unionMode）已由 DimensionFileListPanel 独立承载并带 LRU 缓存，
  // 避免每次点击标签触发双重 getFilteredFilesPaged IPC 与整页双次 isLoading 重渲染。
  useEffect(() => {
    if (analyzedDirectoryKeyword.trim()) {
      loadFilteredFiles()
    }
  }, [sortBy, sortOrder, analyzedDirectoryKeyword])

  // Reload data when workspace directory or language changes
  useEffect(() => {
    // 切换工作区或语言时立即重置补丁竞态守卫 Ref，严防旧工作区在途 Stage 2 补丁污染新视图
    lastResponseScopeKeyRef.current = null
    lastTreeRevRef.current = 0
    lastSourceQualityRef.current = undefined
    lastIsRevalidatingRef.current = false

    if (currentWorkspaceDirectory) {
      const currentLang = config.language || 'zh-CN'
      const cached = getCachedDimensionTreeSnapshot(currentWorkspaceDirectory.path, currentLang)
      if (cached && cached.dimensionGroups.length > 0) {
        // SWR：命中本地快照先秒开展示，后台静默校验是否有更新
        setDimensionGroups(cached.dimensionGroups)
        setPathCountMap(cached.pathCountMap)
        setAnalyzedFilesCount(cached.analyzedFilesCount ?? null)
        void loadDimensionGroups({ background: true })
      } else {
        setAnalyzedFilesCount(null)
        void loadDimensionGroups()
      }
      isFirstLoadRef.current = true

      prevWorkspacePathRef.current = currentWorkspaceDirectory.path

      if (selectedTags.length > 0) {
        clearSelectedTags()
      } else {
        loadFilteredFiles()
      }
    } else {
      setDimensionGroups([])
      setAnalyzedFilesCount(0)
      setFilteredFiles([])
      scheduleFirstListPaintedMark()
    }
  }, [currentWorkspaceDirectory, config.language])

  // 监听工作目录更新事件
  useEffect(() => {
    const unsubscribe = window.electronAPI!.onWorkspaceDirectoriesUpdated?.(() => {
      logger.info(LogCategory.RENDERER, '工作目录已更新，重新加载...')
      loadWorkspaceDirectories()
      if (currentWorkspaceDirectory) {
        invalidateDimensionTreeCache(currentWorkspaceDirectory.path)
        void loadDimensionGroups({ background: true, forceRefresh: true })
        loadFilteredFiles()
      }
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [currentWorkspaceDirectory])

  // 监听工作目录重置事件
  useEffect(() => {
    const handleWorkspaceReset = () => {
      logger.info(LogCategory.RENDERER, '收到工作目录重置事件，清空状态并重新加载...')
      lastResponseScopeKeyRef.current = null
      lastTreeRevRef.current = 0
      lastSourceQualityRef.current = undefined
      lastIsRevalidatingRef.current = false
      clearSelectedTags()
      invalidateDimensionTreeCache(currentWorkspaceDirectory?.path)
      setDimensionGroups([])
      setFilteredFiles([])
      setAnalyzedFilesCount(0)
      if (currentWorkspaceDirectory) {
        void loadDimensionGroups({ forceRefresh: true })
        loadFilteredFiles()
      }
    }
    window.addEventListener('workspace-reset', handleWorkspaceReset)
    return () => {
      window.removeEventListener('workspace-reset', handleWorkspaceReset)
    }
  }, [currentWorkspaceDirectory])

  // 监听忽略规则变更事件
  useEffect(() => {
    const unsubscribe = window.electronAPI!.onIgnoreRulesChanged?.(() => {
      logger.info(LogCategory.RENDERER, '忽略规则已变更，自动刷新列表...')
      invalidateDimensionTreeCache(currentWorkspaceDirectory?.path)
      void loadDimensionGroups({ background: true, forceRefresh: true })
      loadFilteredFiles()
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [currentWorkspaceDirectory])

  // 监听路由从其他页面切回已分析页面时自动刷新（仅在路由真正发生切入跃迁时触发，彻底消除首次挂载与页内切换工作区的双发）
  useEffect(() => {
    const prevRoute = prevRoutePathRef.current
    prevRoutePathRef.current = currentPath
    if (
      currentPath === '/analyzed-directory' &&
      prevRoute !== '/analyzed-directory' &&
      currentWorkspaceDirectory
    ) {
      const hasTree = useAnalyzedDirectoryStore.getState().dimensionGroups.length > 0
      void loadDimensionGroups({ background: hasTree })
      loadFilteredFiles()
    }
  }, [currentPath, currentWorkspaceDirectory])

  // 订阅主进程异步推送的维度树局部/全量补丁（两段水合 Stage 2 与持久化 SWR 后台重建统一通道）
  useEffect(() => {
    const unsubscribe = window.electronAPI?.analyzedDirectory?.onDimensionGroupsPatched?.(patch => {
      if (!patch || !patch.scopeKey) return
      // 严格竞态守卫：未收到当前工作区权威 scopeKey 前（null）或 scopeKey 不匹配一律丢弃
      if (!lastResponseScopeKeyRef.current || patch.scopeKey !== lastResponseScopeKeyRef.current) {
        return
      }
      if (patch.treeRev < lastTreeRevRef.current) {
        return
      }
      // 质量防回退护栏：绝不允许 sqlite_fallback 扁平降级补丁覆盖当前已展示的 omni_full 完整树
      const currentGroupsBeforePatch = useAnalyzedDirectoryStore.getState().dimensionGroups
      if (
        patch.sourceQuality === 'sqlite_fallback' &&
        lastSourceQualityRef.current === 'omni_full' &&
        currentGroupsBeforePatch.length > 0
      ) {
        logger.warn(
          LogCategory.RENDERER,
          '[已分析目录] 拦截 sqlite_fallback 补丁覆写已有 omni_full 维度树'
        )
        return
      }
      lastTreeRevRef.current = patch.treeRev
      lastSourceQualityRef.current = patch.sourceQuality ?? 'omni_full'
      lastIsRevalidatingRef.current = false

      if (patch.patchMode === 'pan_groups_only') {
        const currentGroups = useAnalyzedDirectoryStore.getState().dimensionGroups
        if (currentGroups.length > 0 && Array.isArray(patch.groups) && patch.groups.length > 0) {
          const patchByCode = new Map<string, any>()
          const patchById = new Map<number, any>()
          for (const pg of patch.groups) {
            if (pg.code) patchByCode.set(pg.code, pg)
            if (typeof pg.id === 'number') patchById.set(pg.id, pg)
          }
          const merged = currentGroups.map(g => {
            if (g.code && patchByCode.has(g.code)) return patchByCode.get(g.code)
            if (typeof g.id === 'number' && patchById.has(g.id)) return patchById.get(g.id)
            return g
          })
          setDimensionGroups(merged)
        } else if (Array.isArray(patch.groups)) {
          setDimensionGroups(patch.groups)
        }
      } else if (Array.isArray(patch.groups)) {
        setDimensionGroups(patch.groups)
      }

      if (patch.pathCountMap) {
        setPathCountMap(patch.pathCountMap)
      }
      if (typeof patch.analyzedFilesCount === 'number') {
        setAnalyzedFilesCount(patch.analyzedFilesCount)
      }
      if (currentWorkspaceDirectory?.path) {
        const currentLang = config.language || 'zh-CN'
        const latestState = useAnalyzedDirectoryStore.getState()
        cacheDimensionTreeSnapshot(currentWorkspaceDirectory.path, currentLang, {
          dimensionGroups: latestState.dimensionGroups,
          pathCountMap: latestState.pathCountMap,
          analyzedFilesCount:
            typeof patch.analyzedFilesCount === 'number'
              ? patch.analyzedFilesCount
              : (analyzedFilesCount ?? undefined)
        })
      }
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [currentWorkspaceDirectory, config.language])

  // 监听全局标签/智能文件名变更事件（如批量更名、批量打标保存/全局删除标签后自动刷新）；
  // 防抖合并同时派发的 'tags-updated' / 'tags:updated' 等多路广播，避免同一保存动作触发多次全树重建
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handleTagsChanged = () => {
      if (!currentWorkspaceDirectory) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        invalidateDimensionTreeCache(currentWorkspaceDirectory.path)
        void loadDimensionGroups({ background: true, forceRefresh: true })
        loadFilteredFiles()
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
  }, [currentWorkspaceDirectory])

  // 监听基础 AI 引擎（Omni）「未就绪 → 运行中」跃迁：
  // 冷启动期间受控分类树可能先降级走 SQLite 回退路径（仅含少量残缺标签），引擎首次就绪后立即补取完整受控维度树；
  // 判定条件用 `wasRunning !== true`（覆盖初始态 null → true 以及 false → true），防止首条事件即为 running=true 时漏补拉。
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onOmniStatusChanged?.(status => {
      const wasRunning = omniRunningRef.current
      omniRunningRef.current = status.running
      if (wasRunning !== true && status.running && currentWorkspaceDirectory) {
        // 若冷启动已渲染完整且无需重建的持久化 SWR 快照（omni_full && !isRevalidating），跳过冗余全量重建
        if (lastSourceQualityRef.current === 'omni_full' && !lastIsRevalidatingRef.current) {
          logger.debug(
            LogCategory.RENDERER,
            '[已分析目录] 当前已渲染最新 omni_full 快照，跳过冗余 Omni 就绪全量重建'
          )
          return
        }
        logger.info(LogCategory.RENDERER, '[已分析目录] Omni 引擎已就绪，重新加载受控分类维度树')
        invalidateDimensionTreeCache(currentWorkspaceDirectory.path)
        void loadDimensionGroups({ background: true, forceRefresh: true })
      }
    })
    return () => {
      if (unsubscribe) unsubscribe()
    }
  }, [currentWorkspaceDirectory])

  // 记录非勾选模式下的单选状态
  useEffect(() => {
    if (!isExportMode) {
      if (selectedTags.length === 1) {
        setLastSingleTag(selectedTags[0])
      } else if (selectedTags.length === 0) {
        setLastSingleTag(null)
      }
    }
  }, [selectedTags, isExportMode])

  const loadWorkspaceDirectories = async () => {
    const perfKey = 'Load Workspace Directories (Renderer)'
    performanceTracker.start(perfKey)
    try {
      const [mId, directories, current] = await Promise.all([
        (async () => {
          try {
            const start = performance.now()
            const result = await window.electronAPI!.getMachineId()
            performanceTracker.record('IPC: getMachineId', performance.now() - start)
            return result
          } catch (e) {
            logger.error(LogCategory.RENDERER, 'Failed to get machine ID:', e)
            return ''
          }
        })(),
        (async () => {
          const start = performance.now()
          const result = await window.electronAPI!.getAllWorkspaceDirectories()
          performanceTracker.record('IPC: getAllWorkspaceDirectories', performance.now() - start)
          return result
        })(),
        (async () => {
          const start = performance.now()
          const result = await window.electronAPI!.getCurrentWorkspaceDirectory()
          performanceTracker.record('IPC: getCurrentWorkspaceDirectory', performance.now() - start)
          return result
        })()
      ])

      setMachineId(mId)
      setWorkspaceDirectories(directories)

      const { isPathEqual } = window.electronAPI!.utils
      const currentInStore = useAnalyzedDirectoryStore.getState().currentWorkspaceDirectory
      const foundInList = directories.find(d => isPathEqual(d.path, currentInStore?.path))

      const currentLang = config.language || 'zh-CN'
      if (!currentInStore || !foundInList) {
        setCurrentWorkspaceDirectory(current, currentLang)
      } else {
        setCurrentWorkspaceDirectory(foundInList, currentLang)
      }
    } catch (error) {
      logger.error(LogCategory.RENDERER, 'Failed to load workspace directories:', error)
      toast.error(t('加载工作目录失败'))
    } finally {
      performanceTracker.end(perfKey)
    }
  }

  const loadDimensionGroups = async (options?: {
    background?: boolean
    forceRefresh?: boolean
  }) => {
    const perfKey = 'Load Dimension Groups (Renderer)'
    const seq = ++dimensionLoadSeqRef.current
    performanceTracker.start(perfKey)
    let timedOut = false
    const consumeForceNext = forceNextDimensionRefreshRef.current
    forceNextDimensionRefreshRef.current = false
    const effectiveForceRefresh = Boolean(options?.forceRefresh || consumeForceNext)
    const hasExistingTree = useAnalyzedDirectoryStore.getState().dimensionGroups.length > 0
    const isBackgroundRefresh = Boolean(
      (options?.background || consumeForceNext) && hasExistingTree
    )
    const currentLang = config.language || 'zh-CN'
    try {
      // 若此前有前台加载正在转圈，切入后台静默刷新时需同步归位 loading，防止被取消的前台请求遗留卡死转圈
      setIsDimensionLoading(!isBackgroundRefresh)

      const selectedTagList = selectedTags.map(tag => ({
        dimensionId: tag.dimensionId,
        tagValue: tag.tagValue
      }))

      const wsId =
        (currentWorkspaceDirectory as any)?.workspace_id ?? (currentWorkspaceDirectory as any)?.id

      const response = await withTimeout(
        (async () => {
          const start = performance.now()
          const result = await window.electronAPI!.analyzedDirectory.getDimensionGroups({
            workspaceDirectoryPath: currentWorkspaceDirectory?.path,
            ...(wsId !== undefined ? { workspaceId: wsId } : {}),
            language: currentLang,
            removeEmptyTags: true,
            forceRefresh: effectiveForceRefresh
          })
          performanceTracker.record('IPC: getDimensionGroups', performance.now() - start)
          return result
        })(),
        DIMENSION_LOAD_TIMEOUT_MS,
        () => {
          timedOut = true
        }
      )

      // 已被更新的一次加载取代：丢弃过期结果，避免旧数据覆盖新状态
      if (seq !== dimensionLoadSeqRef.current) return

      // 若响应已随快照/主路径携带同源 analyzedFilesCount，直接消费（0 额外 IPC 拖尾）；否则兼容回退单查
      let count: number
      if (typeof response.analyzedFilesCount === 'number') {
        count = response.analyzedFilesCount
      } else {
        const startCount = performance.now()
        count = await window.electronAPI!.analyzedDirectory.getAnalyzedFilesCount(
          currentWorkspaceDirectory?.path
        )
        performanceTracker.record('IPC: getAnalyzedFilesCount', performance.now() - startCount)
        if (seq !== dimensionLoadSeqRef.current) return
      }

      const prevScopeKey = lastResponseScopeKeyRef.current
      const prevSourceQuality = lastSourceQualityRef.current
      const currentGroupsNow = useAnalyzedDirectoryStore.getState().dimensionGroups
      const isSameScopeDowngrade =
        response.sourceQuality === 'sqlite_fallback' &&
        prevSourceQuality === 'omni_full' &&
        currentGroupsNow.length > 0 &&
        count > 0 &&
        (!prevScopeKey || !response.scopeKey || prevScopeKey === response.scopeKey)

      if (isSameScopeDowngrade) {
        logger.warn(
          LogCategory.RENDERER,
          '[已分析目录] 本次刷新退化为 sqlite_fallback，保留当前 omni_full 维度树不塌缩，仅同步文件计数'
        )
        setAnalyzedFilesCount(count)
        return
      }

      if (response.scopeKey) {
        lastResponseScopeKeyRef.current = response.scopeKey
      }
      if (typeof response.treeRev === 'number') {
        lastTreeRevRef.current = response.treeRev
      }
      lastSourceQualityRef.current = response.sourceQuality
      lastIsRevalidatingRef.current = Boolean(response.isRevalidating)

      const groups = response.groups
      if (response.performance) {
        performanceTracker.record('Dimension DB Query', response.performance.dbQueryTime, {
          process: 'Main'
        })
        performanceTracker.record('Dimension Total Logic', response.performance.totalTime, {
          process: 'Main'
        })
      }

      setDimensionGroups(groups)
      setPathCountMap(response.pathCountMap)
      setAnalyzedFilesCount(count)
      if (count === 0) {
        scheduleFirstListPaintedMark()
      }
      if (currentWorkspaceDirectory?.path) {
        cacheDimensionTreeSnapshot(currentWorkspaceDirectory.path, currentLang, {
          dimensionGroups: groups,
          pathCountMap: response.pathCountMap,
          analyzedFilesCount: count
        })
      }
    } catch (error) {
      if (seq !== dimensionLoadSeqRef.current) return
      if (timedOut) {
        // 超时属可观测降级（禁止静默吞异常）：记录 warn 并放开 loading，
        // 引擎就绪后会由 omni:status-changed 监听自动重取受控维度树。
        // 刻意不改写 analyzedFilesCount —— 超时无法证明"零已分析文件"，
        // 误置 0 会让右侧文件区错显"暂无已分析文件"空状态。
        logger.warn(
          LogCategory.RENDERER,
          `[已分析目录] 维度分组加载超时（>${DIMENSION_LOAD_TIMEOUT_MS}ms），本次降级为空维度，等待引擎就绪后自动重试`
        )
      } else {
        logger.error(LogCategory.RENDERER, 'Failed to load dimension groups:', error)
        toast.error(t('加载维度分组失败'))
        setAnalyzedFilesCount(0)
        scheduleFirstListPaintedMark()
      }
    } finally {
      // 仅最新一次请求有权结束 loading，避免并发请求互相踩踏
      if (seq === dimensionLoadSeqRef.current) setIsDimensionLoading(false)
      performanceTracker.end(perfKey)
    }
  }

  const loadFilteredFiles = async (isLoadMore = false) => {
    const perfKey = 'Load Filtered Files (Renderer)'
    performanceTracker.start(perfKey)
    try {
      if (isLoading) return

      setIsLoading(true)
      const currentOffset = isLoadMore ? offset + 100 : 0

      const result = await window.electronAPI!.analyzedDirectory.getFilteredFilesPaged({
        selectedTags,
        sortBy,
        sortOrder,
        workspaceId:
          (currentWorkspaceDirectory as any)?.workspace_id ?? currentWorkspaceDirectory?.id,
        workspaceDirectoryPath: currentWorkspaceDirectory?.path,
        searchKeyword: analyzedDirectoryKeyword,
        limit: 100,
        offset: currentOffset,
        unionMode
      })

      if (isLoadMore) {
        setFilteredFiles([...filteredFiles, ...(result.items || [])])
        setOffset(currentOffset)
      } else {
        setFilteredFiles(result.items || [])
        setOffset(0)
        if (isFirstLoadRef.current && (result.items || []).length > 0) {
          setSelectedItem(result.items[0] as FileType)
          isFirstLoadRef.current = false
        }
      }
      setTotalFilesCount(result.total || 0)
      if (!isLoadMore) {
        scheduleFirstListPaintedMark()
      }
    } catch (error) {
      logger.error(LogCategory.RENDERER, 'Failed to load filtered files:', error)
      toast.error(t('加载文件列表失败'))
      if (!isLoadMore) {
        scheduleFirstListPaintedMark()
      }
    } finally {
      setIsLoading(false)
      performanceTracker.end(perfKey)
    }
  }

  // R-21：每次渲染刷新加载器引用，供 subscribe 防抖回调取最新闭包（避免冻结旧 store 快照）
  refreshLoadersRef.current = { loadFilteredFiles, loadDimensionGroups, onAnalysisComplete }

  return {
    navigate,
    currentWorkspaceDirectory,
    setCurrentWorkspaceDirectory,
    dimensionGroups,
    selectedTags,
    filteredFiles,
    setFilteredFiles,
    sortBy,
    sortOrder,
    viewMode,
    setSortBy,
    setSortOrder,
    setViewMode,
    setSavedDirectories,
    isLoading,
    setIsLoading,
    selectedItem,
    setSelectedItem,
    showDetailsPanel,
    setShowDetailsPanel,
    totalFilesCount,
    setTotalFilesCount,
    config,
    getConfigValue,
    updateConfigValue,
    serviceStatus,
    modelMode,
    analyzedDirectoryKeyword,
    setAnalyzedDirectoryKeyword,
    workspaceDirectories,
    isDimensionLoading,
    showDirectoryDropdown,
    setShowDirectoryDropdown,
    analyzedFilesCount,
    machineId,
    setMachineId,
    loadFilteredFiles,
    loadDimensionGroups,
    loadWorkspaceDirectories,
    lastSingleTag
  }
}
