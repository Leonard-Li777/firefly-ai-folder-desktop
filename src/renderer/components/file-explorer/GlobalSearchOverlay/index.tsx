import React, { useState, useEffect, useRef, useCallback } from 'react'
import { FileItem, WorkspaceDirectory } from '@firefly/types'
import { FileExplorerLayout } from '../FileExplorerLayout'
import type { ViewMode } from '../FileExplorerLayout/types'
import { EmptyState } from '../../common/EmptyState'
import { PAGE_IDS } from '../../../constants/page-ids'
import { useSearchStore } from '../../../stores/search-store'
import { usePreviewOverlayStore } from '../../../stores/preview-overlay-store'
import { MaterialIcon, cn } from '../../../lib/utils'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import {
  logger,
  LogCategory,
  SearchPhase,
  SearchCommit,
  ActiveSearchContext,
  shouldApplySearchCommit,
  createInitialSearchCommit
} from '@firefly/shared'
import { SEARCH_LIST_ROW_HEIGHT } from '../FileList/components/SearchListCard'
import { MiniViewDisplaySettingsPopover } from '../../common/MiniViewDisplaySettingsPopover'
import { PersistentTooltip } from '../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../constants/onboarding-badges'
import { Slider } from '../../ui/slider'
import type { SliderAccent } from '../../ui/slider'

interface GlobalSearchOverlayProps {
  workspaceDirectory: WorkspaceDirectory | null
}

/**
 * 冷态视觉模型加载提示的最长展示时间。
 * 与 desktop 侧 `CLIP_TEXT_TIMEOUT_COLD_MS`（6000ms）对齐 —— 超过这个预算还没等到 phase3，
 * 说明本轮第 5 路已失败/熔断，提示必须静默收掉（搜索界面不弹错误）。
 */
const CLIP_COLD_HINT_TIMEOUT_MS = 6000

/**
 * 语义分析（Phase 2）安全超时熔断阈值。
 */
const SEMANTIC_SEARCH_TIMEOUT_MS = 6000

// 匹配度滑块分区色带：20%~27% 宽泛(琥珀) -> 28%~42% 推荐最优(绿) -> 43%~60% 精准(蓝)。
// 经项目级 Slider 原语（ui/slider.tsx 单一事实源）的 gradient 填充形态消费。
const SIMILARITY_TRACK_GRADIENT =
  'linear-gradient(to right, #f59e0b 0%, #f59e0b 14%, #22c55e 20%, #10b981 55%, #3b82f6 64%, #6366f1 100%)'

export const GlobalSearchOverlay: React.FC<GlobalSearchOverlayProps> = ({ workspaceDirectory }) => {
  useVoerkaI18n(i18nScope)
  const globalSearchKeyword = useSearchStore(s => s.globalSearchKeyword)
  const clearGlobalSearch = useSearchStore(s => s.clearGlobalSearch)
  const isSearchActive = Boolean(globalSearchKeyword.trim())

  const [searchResults, setSearchResults] = useState<FileItem[]>([])
  const [isLoading, setIsLoading] = useState(false)
  /** 已完成终态结算（数据已置换上屏或请求明确结束）的搜索序号 */
  const [settledSeq, setSettledSeq] = useState<number>(-1)
  const [activeItem, setActiveItem] = useState<FileItem | null>(null)
  const [selectedFiles, setSelectedFiles] = useState<FileItem[]>([])
  const SEARCH_OVERLAY_VIEW_KEY = 'page_view_mode_search_overlay'
  const SEARCH_SIMILARITY_THRESHOLD_KEY = 'search_similarity_threshold'
  // 与主进程 hybrid-search-constants.ts 保持口径一致（DEFAULT=0.30, MIN=0.20, MAX=0.60）
  const DEFAULT_SIMILARITY_PCT = 30
  const MIN_SIMILARITY_PCT = 20
  const MAX_SIMILARITY_PCT = 60
  const OPTIMAL_SIMILARITY_MIN_PCT = 28
  const OPTIMAL_SIMILARITY_MAX_PCT = 42

  const [similarityThresholdPct, setSimilarityThresholdPct] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(SEARCH_SIMILARITY_THRESHOLD_KEY)
      if (raw !== null) {
        const parsed = Number.parseFloat(raw)
        if (Number.isFinite(parsed)) {
          const pct = parsed <= 1 ? Math.round(parsed * 100) : Math.round(parsed)
          return Math.min(MAX_SIMILARITY_PCT, Math.max(MIN_SIMILARITY_PCT, pct))
        }
      }
    } catch (e) {}
    return DEFAULT_SIMILARITY_PCT
  })

  const similarityZone =
    similarityThresholdPct < OPTIMAL_SIMILARITY_MIN_PCT
      ? 'loose'
      : similarityThresholdPct <= OPTIMAL_SIMILARITY_MAX_PCT
        ? 'optimal'
        : 'strict'

  // 20%~60% 区间映射：20%~27% 宽泛(琥珀色) -> 28%~42% 推荐最优(绿色) -> 43%~60% 精准(蓝色)
  // thumb 描边/焦点环主题色经 Slider 原语 accent 枚举消费（ui/slider.tsx 单一事实源）
  const similarityAccent: SliderAccent =
    similarityZone === 'optimal' ? 'emerald' : similarityZone === 'loose' ? 'amber' : 'blue'

  const similarityZoneLabel =
    similarityZone === 'optimal' ? t('推荐') : similarityZone === 'loose' ? t('宽泛') : t('精准')

  const similarityZoneBadgeClass =
    similarityZone === 'optimal'
      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
      : similarityZone === 'loose'
        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'
        : 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30'

  const handleSimilarityChange = useCallback((nextPct: number) => {
    const clamped = Math.min(MAX_SIMILARITY_PCT, Math.max(MIN_SIMILARITY_PCT, Math.round(nextPct)))
    setSimilarityThresholdPct(clamped)
    try {
      localStorage.setItem(SEARCH_SIMILARITY_THRESHOLD_KEY, (clamped / 100).toFixed(2))
    } catch (e) {}
  }, [])

  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    try {
      const saved = localStorage.getItem(SEARCH_OVERLAY_VIEW_KEY)
      if (saved && ['search-list', 'list', 'grid', 'waterfall'].includes(saved)) {
        return saved === 'list' ? 'search-list' : (saved as ViewMode)
      }
    } catch (e) {}
    return 'search-list'
  })
  const viewModeRef = useRef<ViewMode>(viewMode)
  viewModeRef.current = viewMode

  const handleViewModeChange = useCallback((mode: ViewMode) => {
    const targetMode = mode === 'list' ? 'search-list' : mode
    setViewMode(targetMode)
    try {
      localStorage.setItem(SEARCH_OVERLAY_VIEW_KEY, targetMode)
    } catch (e) {}
  }, [])

  // 5 态 SearchCommit 统一状态机 (Spec §3.3)
  const [searchCommit, setSearchCommit] = useState<SearchCommit>(() =>
    createInitialSearchCommit(1, 0, '')
  )
  const searchCommitRef = useRef<SearchCommit>(searchCommit)
  searchCommitRef.current = searchCommit

  // 记录搜索经历的历史相位（用于 DOM 属性与测试断言回溯）
  const [searchHistory, setSearchHistory] = useState<string[]>(['idle'])
  const applyCommit = useCallback((commit: SearchCommit) => {
    searchCommitRef.current = commit
    setSearchCommit(commit)
    setSearchHistory(prev =>
      prev[prev.length - 1] === commit.phase ? prev : [...prev, commit.phase]
    )
  }, [])

  /**
   * 同步冻结当前已上屏搜索结果：
   * - 仅绑定已上屏序号 displayedSeqRef.current（防止新键入递增 seq 瞬间误冻新搜索）
   * - 先写同步 ref（frozenSeqRef / handledPhase2SeqRef / commit.phase='cancelled'）再更新 UI state
   * - 严禁调用 preventDefault / stopPropagation，保障点击与拖拽无损
   */
  const freezeDisplayedResults = useCallback(() => {
    const displayedSeq = displayedSeqRef.current
    if (
      !isSearchActive ||
      displayedSeq <= 0 ||
      searchCommitRef.current.requestId !== displayedSeq ||
      (searchCommitRef.current.phase !== 'lexical' && searchCommitRef.current.phase !== 'vector')
    ) {
      return
    }
    const activeCtx: ActiveSearchContext = {
      requestId: displayedSeq,
      epoch: searchCommitRef.current.requestEpoch
    }
    const cancelledCommit: SearchCommit = {
      ...searchCommitRef.current,
      rev: searchCommitRef.current.rev + 1,
      phase: 'cancelled'
    }
    if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, cancelledCommit)) {
      frozenSeqRef.current = displayedSeq
      handledPhase2SeqRef.current = Math.max(handledPhase2SeqRef.current, displayedSeq)
      if (semanticTimeoutRef.current) {
        clearTimeout(semanticTimeoutRef.current)
        semanticTimeoutRef.current = null
      }
      if (clipHintTimeoutRef.current) {
        clearTimeout(clipHintTimeoutRef.current)
        clipHintTimeoutRef.current = null
      }
      setIsClipColdLoading(false)
      applyCommit(cancelledCommit)
      setIsLoading(false)
      setSettledSeq(displayedSeq)
      useSearchStore.getState().setWemmSearchStatus(activeCtx.epoch, null, true)
    }
  }, [isSearchActive, applyCommit])

  /**
   * pointerdown 捕获阶段立即中断流并锁定 cancelled 终态 (Spec §3.3 / TEST-UI-SEARCH-04)
   * 在鼠标按下瞬时冻结列表重排，防止点击时落点漂移
   */
  const handlePointerDownCapture = useCallback(
    (e: React.PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-path]')) {
        freezeDisplayedResults()
      }
    },
    [freezeDisplayedResults]
  )

  const handleKeyDownCapture = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        freezeDisplayedResults()
      }
    },
    [freezeDisplayedResults]
  )

  const handleContextMenuCapture = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-path]')) {
        freezeDisplayedResults()
      }
    },
    [freezeDisplayedResults]
  )

  /**
   * 冷态视觉模型首次加载提示。
   * 只在 phase2 携带 clipPending 时点亮，phase3 到达或超时后熄灭；
   * 它只影响提示条的显隐，不阻塞、不置灰列表。
   */
  const [isClipColdLoading, setIsClipColdLoading] = useState(false)

  const searchSeqRef = useRef(0)
  /** 已上屏结果所属序号（在 setSearchResults 之前同步写入，供点击冻结精准绑定） */
  const displayedSeqRef = useRef<number>(-1)
  /** 用户交互冻结的序号（同步 ref 单一判定源；新搜索递增 seq 时重置为 -1） */
  const frozenSeqRef = useRef<number>(-1)
  const searchResultsRef = useRef<FileItem[]>([])
  const handledPhase2SeqRef = useRef<number>(-1)
  /** phase3 独立序号守卫 —— 不得复用 handledPhase2SeqRef */
  const handledPhase3SeqRef = useRef<number>(-1)
  const searchDebounceTimerRef = useRef<NodeJS.Timeout | null>(null)
  const semanticTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const clipHintTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const previousActivePageIdRef = useRef<string | null>(null)
  const overlayContainerRef = useRef<HTMLDivElement>(null)

  const isSearchSettled = settledSeq === searchSeqRef.current
  const isTerminalPhase =
    searchCommit.phase === 'fusion' ||
    searchCommit.phase === 'failed' ||
    searchCommit.phase === 'cancelled'

  /**
   * 核心推导（派生加载态）：
   * 搜索激活且未到达终态结算（!isSearchSettled 或 !isTerminalPhase），或显式标记 isLoading，恒为 loading 态！
   * 彻底杜绝组件初次挂载时的首帧 Render Lag、中间过渡帧或任何客户端超时误关暴露假空态。
   */
  const effectiveIsLoading = isSearchActive
    ? !isSearchSettled || !isTerminalPhase || isLoading
    : false

  // 1. 浮层激活与退出时的预览单例状态保护 (State Preservation)
  useEffect(() => {
    if (isSearchActive) {
      if (previousActivePageIdRef.current === null) {
        previousActivePageIdRef.current = usePreviewOverlayStore.getState().activePageId || ''
      }
    } else {
      // 1. 先清理属于搜索浮层的预览单例，防止下次打开浮层时串染
      usePreviewOverlayStore.getState().clearPreview(PAGE_IDS.SEARCH_OVERLAY)
      // 2. 浮层关闭：还原底层活跃页面的预览状态与文件上下文
      if (previousActivePageIdRef.current !== null) {
        const prevId = previousActivePageIdRef.current
        previousActivePageIdRef.current = null
        const prevPageFile = prevId
          ? usePreviewOverlayStore.getState().getPagePreviewFile(prevId)
          : null
        usePreviewOverlayStore.setState({
          activePageId: prevId,
          filePath: prevPageFile?.filePath || '',
          fileName: prevPageFile?.fileName || '',
          extension: prevPageFile?.extension || '',
          currentTime: prevPageFile?.currentTime,
          highlightRange: prevPageFile?.highlightRange
        })
      }
      displayedSeqRef.current = -1
      frozenSeqRef.current = -1
      searchResultsRef.current = []
      setSearchResults([])
      setActiveItem(null)
      setSelectedFiles([])
      setIsLoading(false)
      setSettledSeq(-1)
      setSearchCommit(createInitialSearchCommit(searchCommitRef.current.requestEpoch, 0, ''))
      setSearchHistory(['idle'])
      handledPhase2SeqRef.current = -1
      handledPhase3SeqRef.current = -1
      if (semanticTimeoutRef.current) {
        clearTimeout(semanticTimeoutRef.current)
        semanticTimeoutRef.current = null
      }
      if (clipHintTimeoutRef.current) {
        clearTimeout(clipHintTimeoutRef.current)
        clipHintTimeoutRef.current = null
      }
      setIsClipColdLoading(false)
    }
  }, [isSearchActive])

  // 获取搜索结果列表的实际滚动容器（按选择器优先级查询，避免 DOM 前置的无关 .overflow-y-auto 拦截）
  const getSearchScroller = useCallback((): HTMLElement | null => {
    const root = overlayContainerRef.current
    if (!root) return null
    return (
      root.querySelector<HTMLElement>(
        '[data-scroll-container="virtual-file-list"] .scrollbar-thin'
      ) ?? root.querySelector<HTMLElement>('.scrollbar-thin, .List, .overflow-y-auto')
    )
  }, [])

  // 提取置换前当前可见行首个文件的路径作为滚动锚点 (Scroll Anchor)
  const getFirstVisibleItemPath = useCallback((): string | null => {
    if (!overlayContainerRef.current) return null
    const cardEls = overlayContainerRef.current.querySelectorAll<HTMLElement>('[data-path]')
    if (!cardEls || cardEls.length === 0) return null

    const containerRect = overlayContainerRef.current.getBoundingClientRect()
    for (let i = 0; i < cardEls.length; i++) {
      const rect = cardEls[i].getBoundingClientRect()
      if (rect.bottom > containerRect.top + 50) {
        return cardEls[i].getAttribute('data-path')
      }
    }
    return cardEls[0].getAttribute('data-path')
  }, [])

  // Phase 2 全量置换：保持激活项、多选区重连并防视口跳跃
  const handlePhase2Replace = useCallback(
    (completeItems: FileItem[]) => {
      const scroller = getSearchScroller()
      const currentScrollTop = scroller?.scrollTop ?? 0
      // 仅当用户在 search-list 模式下已主动向下滚动（超过首行高度）时才做锚点保持；
      // 停留在首屏顶部（scrollTop <= 首行高度）时绝不锚定 Phase 1 首项，避免 Phase 2 语义高优结果把视口推到列表中部。
      const shouldAnchorScroll =
        viewModeRef.current === 'search-list' && currentScrollTop > SEARCH_LIST_ROW_HEIGHT
      const anchorPath = shouldAnchorScroll ? getFirstVisibleItemPath() : null

      // 1. 激活项与多选区重连
      setActiveItem(prevActive => {
        if (!prevActive?.path) return null
        return completeItems.find(item => item.path === prevActive.path) || null
      })

      setSelectedFiles(prevSelected => {
        if (!prevSelected.length) return []
        const pathSet = new Set(prevSelected.map(f => f.path))
        return completeItems.filter(item => pathSet.has(item.path))
      })

      // 2. 全量置换结果集
      setSearchResults(completeItems)

      // 3. 滚动锚定防跳跃：仅在用户已向下浏览时定位锚点文件；首屏态保持顶部 0
      if (anchorPath && scroller) {
        const newIndex = completeItems.findIndex(item => item.path === anchorPath)
        if (newIndex >= 0) {
          const targetScrollTop = newIndex * SEARCH_LIST_ROW_HEIGHT
          if (Math.abs(scroller.scrollTop - targetScrollTop) > SEARCH_LIST_ROW_HEIGHT * 2) {
            scroller.scrollTop = targetScrollTop
          }
        }
      }
    },
    [getFirstVisibleItemPath, getSearchScroller]
  )

  /**
   * Phase 3 只追加 (Spec §3.3)
   */
  const appendPhase3Items = useCallback((appendedItems: FileItem[]) => {
    if (!appendedItems.length) return
    setSearchResults(prev => {
      const existingPaths = new Set(prev.map(item => item.path))
      const fresh = appendedItems.filter(item => item && item.path && !existingPaths.has(item.path))
      if (!fresh.length) return prev
      const next = [...prev, ...fresh]
      searchResultsRef.current = next
      return next
    })
  }, [])

  // 2. 多阶段流式推送监听 (Phase 1 字面先行 -> Phase 2 语义置换/收口 -> Phase 3 冷态追加)
  useEffect(() => {
    if (!window.electronAPI?.onSearchProgress) return

    const unsubscribe = window.electronAPI.onSearchProgress(payload => {
      // 通道守卫：仅消费本全局搜索浮层或未指定通道的推流，隔离其他局部搜索
      if (payload.channel && payload.channel !== 'global-overlay') return
      // 仅当前活跃序号允许写回，丢弃过期旧请求推流
      if (payload.seq !== searchSeqRef.current) return

      const activeCtx: ActiveSearchContext = {
        requestId: searchSeqRef.current,
        epoch: searchCommitRef.current.requestEpoch
      }

      if (payload.phase === 'failed') {
        const incoming: SearchCommit = {
          requestEpoch: payload.requestEpoch ?? activeCtx.epoch,
          requestId: payload.seq,
          rev: searchCommitRef.current.rev + 1,
          query: globalSearchKeyword.trim(),
          phase: 'failed',
          lexicalCount: searchResultsRef.current.length,
          vectorCount: 0,
          fusedCount: searchResultsRef.current.length,
          vectorSkipped: false,
          errorCode: payload.errorCode,
          errorMessage: payload.errorMessage
        }
        if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
          applyCommit(incoming)
          setIsLoading(false)
          setSettledSeq(payload.seq)
          useSearchStore
            .getState()
            .setWemmSearchStatus(payload.requestEpoch ?? activeCtx.epoch, null, true)
        }
        return
      }

      if (payload.phase === 'phase1') {
        // 若 Phase 2 已率先到达或处理，丢弃延迟的 Phase 1
        if (handledPhase2SeqRef.current === payload.seq) return

        const hasItems = (payload.items?.length || 0) > 0
        const incoming: SearchCommit = {
          requestEpoch: payload.requestEpoch ?? activeCtx.epoch,
          requestId: payload.seq,
          rev: searchCommitRef.current.rev + 1,
          query: globalSearchKeyword.trim(),
          phase: 'lexical',
          lexicalCount: payload.items?.length || 0,
          vectorCount: 0,
          fusedCount: payload.items?.length || 0,
          vectorSkipped: false
        }

        if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
          const phase1Items = payload.items || []
          // 先写同步 ref 再触发 setState，消除 1 帧微任务竞态窗口
          if (hasItems) {
            displayedSeqRef.current = payload.seq
          }
          searchResultsRef.current = phase1Items
          applyCommit(incoming)
          setSearchResults(phase1Items)
          setIsLoading(!hasItems)
          useSearchStore
            .getState()
            .setWemmSearchStatus(
              payload.requestEpoch ?? activeCtx.epoch,
              payload.wemmSearchStatus,
              false
            )

          if (payload.tokens && payload.tokens.length > 0) {
            useSearchStore.getState().setSearchTokens(payload.tokens)
          }

          if (semanticTimeoutRef.current) {
            clearTimeout(semanticTimeoutRef.current)
            semanticTimeoutRef.current = null
          }
          semanticTimeoutRef.current = setTimeout(() => {
            if (
              searchSeqRef.current === payload.seq &&
              searchCommitRef.current.phase === 'lexical'
            ) {
              logger.warn(
                LogCategory.RENDERER,
                `[GlobalSearchOverlay] Phase 2 语义分析呼吸条超时(${SEMANTIC_SEARCH_TIMEOUT_MS}ms)，就地收口为 fusion`
              )
              const fallbackFusion: SearchCommit = {
                ...searchCommitRef.current,
                rev: searchCommitRef.current.rev + 1,
                phase: 'fusion',
                vectorSkipped: true
              }
              if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, fallbackFusion)) {
                applyCommit(fallbackFusion)
                setIsLoading(false)
                setSettledSeq(payload.seq)
              }
            }
          }, SEMANTIC_SEARCH_TIMEOUT_MS)
        }
      } else if (payload.phase === 'phase2') {
        if (
          frozenSeqRef.current === payload.seq ||
          handledPhase2SeqRef.current >= payload.seq ||
          searchCommitRef.current.phase === 'cancelled'
        ) {
          return
        }
        const incomingItemsCount = (payload.items || []).length
        const hasPendingClip = Boolean(payload.clipPending)

        if (semanticTimeoutRef.current) {
          clearTimeout(semanticTimeoutRef.current)
          semanticTimeoutRef.current = null
        }

        // 若 phase2 先于 phase1 到达（当前仍处于 idle），先补齐 lexical 跃迁以满足单向状态机前置条件
        if (searchCommitRef.current.phase === 'idle') {
          const synthLexical: SearchCommit = {
            requestEpoch: payload.requestEpoch ?? activeCtx.epoch,
            requestId: payload.seq,
            rev: searchCommitRef.current.rev + 1,
            query: globalSearchKeyword.trim(),
            phase: 'lexical',
            lexicalCount: 0,
            vectorCount: 0,
            fusedCount: 0,
            vectorSkipped: false
          }
          if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, synthLexical)) {
            applyCommit(synthLexical)
          }
        }

        // 防死锁确定性映射：热态无 clipPending 时直接跃迁至 fusion 终态！
        const targetPhase: SearchPhase = hasPendingClip ? 'vector' : 'fusion'
        const incoming: SearchCommit = {
          requestEpoch: payload.requestEpoch ?? activeCtx.epoch,
          requestId: payload.seq,
          rev: searchCommitRef.current.rev + 1,
          query: globalSearchKeyword.trim(),
          phase: targetPhase,
          lexicalCount: searchCommitRef.current.lexicalCount,
          vectorCount: incomingItemsCount,
          fusedCount: incomingItemsCount,
          vectorSkipped: false,
          clipPending: hasPendingClip
        }

        if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
          const phase2Items = payload.items || []
          handledPhase2SeqRef.current = payload.seq
          if (incomingItemsCount > 0) {
            displayedSeqRef.current = payload.seq
          }
          searchResultsRef.current = phase2Items
          applyCommit(incoming)

          if (clipHintTimeoutRef.current) {
            clearTimeout(clipHintTimeoutRef.current)
            clipHintTimeoutRef.current = null
          }

          if (hasPendingClip) {
            setIsClipColdLoading(true)
            setIsLoading(true)
            clipHintTimeoutRef.current = setTimeout(() => {
              if (searchSeqRef.current === payload.seq) {
                setIsClipColdLoading(false)
                // 超时后收口为 fusion 终态
                const timeoutFusion: SearchCommit = {
                  ...searchCommitRef.current,
                  rev: searchCommitRef.current.rev + 1,
                  phase: 'fusion',
                  clipPending: false
                }
                if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, timeoutFusion)) {
                  applyCommit(timeoutFusion)
                  setIsLoading(false)
                  setSettledSeq(payload.seq)
                }
              }
            }, CLIP_COLD_HINT_TIMEOUT_MS)
          } else {
            setIsClipColdLoading(false)
            setIsLoading(false)
            setSettledSeq(payload.seq)
          }

          handlePhase2Replace(phase2Items)

          useSearchStore
            .getState()
            .setWemmSearchStatus(
              payload.requestEpoch ?? activeCtx.epoch,
              payload.wemmSearchStatus,
              !hasPendingClip
            )

          if (payload.tokens && payload.tokens.length > 0) {
            useSearchStore.getState().setSearchTokens(payload.tokens)
          }
        }
      } else if (payload.phase === 'phase3') {
        if (
          handledPhase3SeqRef.current >= payload.seq ||
          frozenSeqRef.current === payload.seq ||
          searchCommitRef.current.phase === 'cancelled'
        ) {
          return
        }
        handledPhase3SeqRef.current = payload.seq

        if (clipHintTimeoutRef.current) {
          clearTimeout(clipHintTimeoutRef.current)
          clipHintTimeoutRef.current = null
        }
        setIsClipColdLoading(false)

        const incoming: SearchCommit = {
          requestEpoch: payload.requestEpoch ?? activeCtx.epoch,
          requestId: payload.seq,
          rev: searchCommitRef.current.rev + 1,
          query: globalSearchKeyword.trim(),
          phase: 'fusion',
          lexicalCount: searchCommitRef.current.lexicalCount,
          vectorCount: searchCommitRef.current.vectorCount,
          fusedCount: searchResultsRef.current.length + (payload.items?.length || 0),
          vectorSkipped: false,
          clipPending: false
        }

        if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
          if (payload.items && payload.items.length > 0) {
            displayedSeqRef.current = payload.seq
            appendPhase3Items(payload.items)
          }
          useSearchStore
            .getState()
            .setWemmSearchStatus(
              payload.requestEpoch ?? activeCtx.epoch,
              payload.wemmSearchStatus,
              true
            )
          applyCommit(incoming)
          setIsLoading(false)
          setSettledSeq(payload.seq)
        } else if (
          searchCommitRef.current.phase === 'fusion' &&
          searchCommitRef.current.vectorSkipped &&
          searchCommitRef.current.requestId === payload.seq &&
          payload.items &&
          payload.items.length > 0
        ) {
          // 6000ms 安全熔断仅作用于 phase2：phase3 迟到仍允许追加结果
          displayedSeqRef.current = payload.seq
          appendPhase3Items(payload.items)
          setIsLoading(false)
          setSettledSeq(payload.seq)
        }
      }
    })

    return () => {
      unsubscribe()
      if (semanticTimeoutRef.current) {
        clearTimeout(semanticTimeoutRef.current)
        semanticTimeoutRef.current = null
      }
      if (clipHintTimeoutRef.current) {
        clearTimeout(clipHintTimeoutRef.current)
        clipHintTimeoutRef.current = null
      }
    }
  }, [handlePhase2Replace, appendPhase3Items, globalSearchKeyword])

  // 3. 搜索逻辑：防抖 + 竞态序号锁 + 双阶段全域跨目录检索
  useEffect(() => {
    if (searchDebounceTimerRef.current) {
      clearTimeout(searchDebounceTimerRef.current)
      searchDebounceTimerRef.current = null
    }

    const keyword = globalSearchKeyword.trim()
    if (!keyword) {
      const nextSeq = ++searchSeqRef.current
      displayedSeqRef.current = -1
      frozenSeqRef.current = -1
      searchResultsRef.current = []
      setSettledSeq(nextSeq)
      setSearchResults([])
      handledPhase2SeqRef.current = -1
      handledPhase3SeqRef.current = -1
      setIsLoading(false)
      setSearchCommit(createInitialSearchCommit(searchCommitRef.current.requestEpoch, nextSeq, ''))
      setSearchHistory(['idle'])
      if (semanticTimeoutRef.current) {
        clearTimeout(semanticTimeoutRef.current)
        semanticTimeoutRef.current = null
      }
      if (clipHintTimeoutRef.current) {
        clearTimeout(clipHintTimeoutRef.current)
        clipHintTimeoutRef.current = null
      }
      setIsClipColdLoading(false)
      return
    }

    if (!workspaceDirectory?.path) {
      const nextSeq = ++searchSeqRef.current
      displayedSeqRef.current = -1
      frozenSeqRef.current = -1
      searchResultsRef.current = []
      setSettledSeq(nextSeq)
      setSearchResults([])
      setIsLoading(false)
      setSearchCommit(
        createInitialSearchCommit(searchCommitRef.current.requestEpoch, nextSeq, keyword)
      )
      setSearchHistory(['idle'])
      if (clipHintTimeoutRef.current) {
        clearTimeout(clipHintTimeoutRef.current)
        clipHintTimeoutRef.current = null
      }
      setIsClipColdLoading(false)
      return
    }

    setIsLoading(true)
    const currentSeq = ++searchSeqRef.current
    frozenSeqRef.current = -1
    // 开启新一轮检索时将滚动位置归零，防止上一轮搜索的滚动偏移污染新结果首屏
    const currentScroller = getSearchScroller()
    if (currentScroller && currentScroller.scrollTop > 0) {
      currentScroller.scrollTop = 0
    }
    const activeCtx: ActiveSearchContext = {
      requestId: currentSeq,
      epoch: searchCommitRef.current.requestEpoch
    }
    // 重置当前搜索提交为初始态，开启新一轮检索周期
    setSearchCommit(createInitialSearchCommit(activeCtx.epoch, currentSeq, keyword))
    setSearchHistory(['idle'])

    searchDebounceTimerRef.current = setTimeout(async () => {
      let results: any = null
      try {
        results = await window.electronAPI!.searchWorkspaceFiles(keyword, workspaceDirectory.path, {
          stream: true,
          seq: currentSeq,
          channel: 'global-overlay',
          epoch: activeCtx.epoch,
          similarityThreshold: Number((similarityThresholdPct / 100).toFixed(2))
        })

        // 仅最新一次请求允许写回 State，防止慢响应覆盖快响应
        if (currentSeq === searchSeqRef.current) {
          if (
            frozenSeqRef.current === currentSeq ||
            searchCommitRef.current.phase === 'cancelled'
          ) {
            return
          }
          const hasPendingClip = Boolean((results as any)?.clipPending)
          const itemsCount = results?.length || 0

          if (semanticTimeoutRef.current) {
            clearTimeout(semanticTimeoutRef.current)
            semanticTimeoutRef.current = null
          }

          if (handledPhase2SeqRef.current < currentSeq && frozenSeqRef.current !== currentSeq) {
            handledPhase2SeqRef.current = currentSeq
            const resolvedItems = results || []
            if (resolvedItems.length > 0) {
              displayedSeqRef.current = currentSeq
            }
            searchResultsRef.current = resolvedItems
            handlePhase2Replace(resolvedItems)
            useSearchStore
              .getState()
              .setWemmSearchStatus(
                (results as any)?.requestEpoch ?? activeCtx.epoch,
                (results as any)?.wemmSearchStatus,
                !hasPendingClip
              )
          }

          if (searchCommitRef.current.phase === 'idle') {
            const synthLexical: SearchCommit = {
              requestEpoch: (results as any)?.requestEpoch ?? activeCtx.epoch,
              requestId: currentSeq,
              rev: searchCommitRef.current.rev + 1,
              query: keyword,
              phase: 'lexical',
              lexicalCount: 0,
              vectorCount: 0,
              fusedCount: 0,
              vectorSkipped: false
            }
            if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, synthLexical)) {
              applyCommit(synthLexical)
            }
          }

          const targetPhase: SearchPhase = hasPendingClip ? 'vector' : 'fusion'
          const incoming: SearchCommit = {
            requestEpoch: (results as any)?.requestEpoch ?? activeCtx.epoch,
            requestId: currentSeq,
            rev: searchCommitRef.current.rev + 1,
            query: keyword,
            phase: targetPhase,
            lexicalCount: searchCommitRef.current.lexicalCount,
            vectorCount: itemsCount,
            fusedCount: itemsCount,
            vectorSkipped: false,
            clipPending: hasPendingClip
          }

          if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
            applyCommit(incoming)
          }

          if (hasPendingClip && itemsCount === 0) {
            setIsLoading(true)
            setIsClipColdLoading(true)
            if (clipHintTimeoutRef.current) {
              clearTimeout(clipHintTimeoutRef.current)
            }
            clipHintTimeoutRef.current = setTimeout(() => {
              if (searchSeqRef.current === currentSeq) {
                setIsClipColdLoading(false)
                const timeoutFusion: SearchCommit = {
                  ...searchCommitRef.current,
                  rev: searchCommitRef.current.rev + 1,
                  phase: 'fusion',
                  clipPending: false
                }
                if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, timeoutFusion)) {
                  applyCommit(timeoutFusion)
                  setIsLoading(false)
                  setSettledSeq(currentSeq)
                }
              }
            }, CLIP_COLD_HINT_TIMEOUT_MS)
          } else if (!hasPendingClip) {
            setIsLoading(false)
            setSettledSeq(currentSeq)
          }

          const tokens = (results as any)?.tokens || []
          if (tokens.length > 0) {
            useSearchStore.getState().setSearchTokens(tokens)
          } else if (window.electronAPI?.tokenizeText) {
            window.electronAPI
              .tokenizeText(keyword)
              .then(t => {
                if (currentSeq === searchSeqRef.current && t && t.length > 0) {
                  useSearchStore.getState().setSearchTokens(t)
                }
              })
              .catch(() => {})
          }
          useSearchStore.getState().addSearchHistory(keyword, 'global')
        }
      } catch (error) {
        logger.error(LogCategory.RENDERER, '全域工作空间搜索失败:', error)
        if (currentSeq === searchSeqRef.current) {
          const incoming: SearchCommit = {
            requestEpoch: activeCtx.epoch,
            requestId: currentSeq,
            rev: searchCommitRef.current.rev + 1,
            query: keyword,
            phase: 'failed',
            lexicalCount: searchResultsRef.current.length,
            vectorCount: 0,
            fusedCount: searchResultsRef.current.length,
            vectorSkipped: false,
            errorCode: (error as any)?.code || 'E_SEARCH_FAILED',
            errorMessage: (error as any)?.message || String(error)
          }
          if (shouldApplySearchCommit(activeCtx, searchCommitRef.current, incoming)) {
            applyCommit(incoming)
          }
          setIsLoading(false)
          setSettledSeq(currentSeq)
          useSearchStore.getState().setWemmSearchStatus(activeCtx.epoch, null, true)
        }
      } finally {
        if (currentSeq === searchSeqRef.current) {
          if (!(results as any)?.clipPending && searchCommitRef.current.phase === 'fusion') {
            setIsLoading(false)
            setSettledSeq(currentSeq)
          }
        }
      }
    }, 150)

    return () => {
      searchSeqRef.current++
      if (searchDebounceTimerRef.current) {
        clearTimeout(searchDebounceTimerRef.current)
      }
    }
  }, [
    globalSearchKeyword,
    workspaceDirectory?.path,
    similarityThresholdPct,
    handlePhase2Replace,
    applyCommit,
    getSearchScroller
  ])

  // 4. 键盘事件监听 (Escape 退出)
  useEffect(() => {
    if (!isSearchActive) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        clearGlobalSearch()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isSearchActive, clearGlobalSearch])

  // 用户交互选中/点击项：中断流并锁定 cancelled 终态 (TEST-UI-SEARCH-04)
  const handleFileSelect = useCallback(
    (filesOrItem: FileItem[] | FileItem | null) => {
      freezeDisplayedResults()

      if (Array.isArray(filesOrItem)) {
        setSelectedFiles(filesOrItem)
        setActiveItem(filesOrItem.length === 1 ? filesOrItem[0] : null)
      } else if (filesOrItem) {
        setSelectedFiles([filesOrItem])
        setActiveItem(filesOrItem)
      } else {
        setSelectedFiles([])
        setActiveItem(null)
      }
    },
    [freezeDisplayedResults]
  )

  // 全局搜索浮层未传 onFileDoubleClick，交由 FileList/useFileItemActions 统一路由：
  // 支持预览的文件自动展开预览面板，不支持预览的文件回落系统默认应用打开。

  if (!isSearchActive) {
    return null
  }

  const keyword = globalSearchKeyword.trim()

  return (
    <div
      ref={overlayContainerRef}
      data-testid="global-search-overlay"
      data-search-phase={searchCommit.phase}
      data-search-rev={searchCommit.rev}
      data-search-history={searchHistory.join(',')}
      onPointerDownCapture={handlePointerDownCapture}
      onKeyDownCapture={handleKeyDownCapture}
      onContextMenuCapture={handleContextMenuCapture}
      className={cn(
        'absolute inset-x-0 bottom-0 z-30 bg-background flex flex-col overflow-hidden',
        'animate-in fade-in duration-200'
      )}
      style={{ top: 'var(--app-header-height, 53px)' }}
    >
      {/* 顶部通栏 Loading 条 */}
      <div
        className={cn(
          'absolute top-0 inset-x-0 h-[2px] z-50 pointer-events-none transition-opacity duration-300 overflow-hidden bg-primary/10',
          effectiveIsLoading || searchCommit.phase === 'lexical' || searchCommit.phase === 'vector'
            ? 'opacity-100'
            : 'opacity-0'
        )}
      >
        <div className="h-full w-full bg-gradient-to-r from-transparent via-primary to-transparent animate-indeterminate-bar" />
      </div>

      {/* 冷态视觉模型首次加载提示 */}
      {isClipColdLoading && (
        <div
          data-testid="clip-cold-hint"
          className="flex-shrink-0 flex items-center justify-center gap-1.5 px-3 py-1 border-b border-border/60 bg-violet-500/5 text-[11px] text-violet-600 dark:text-violet-400"
        >
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-violet-500 animate-ping" />
          {t('正在加载视觉搜索模型，相关图片稍后追加…')}
        </div>
      )}

      {/* 异常降级横幅 (TEST-UI-SEARCH-05) */}
      {searchCommit.phase === 'failed' && (
        <div
          data-testid="search-degraded-banner"
          className="flex-shrink-0 flex items-center justify-between px-3 py-1.5 border-b border-amber-500/30 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300"
        >
          <div className="flex items-center gap-1.5">
            <MaterialIcon icon="warning" className="text-amber-500 text-sm" />
            <span>{t('深度语义搜索暂时不可用，已为您展示基础字面匹配结果')}</span>
          </div>
          {searchCommit.errorCode && (
            <span className="font-mono text-[10px] opacity-75">[{searchCommit.errorCode}]</span>
          )}
        </div>
      )}

      {/* 核心三栏同构布局: FileList | SplitPreviewPanel | FileDetailsPanel */}
      <div className="flex-1 overflow-hidden relative">
        {!workspaceDirectory?.path ? (
          <EmptyState
            icon="folder_off"
            title={t('未选择工作目录')}
            description={t('请先在顶部导航栏选择有效的工作目录，即可开始全域混合搜索')}
          />
        ) : (
          <FileExplorerLayout
            files={searchResults}
            directories={[]}
            selectedFiles={selectedFiles}
            activeItem={activeItem}
            onFileSelect={handleFileSelect}
            viewMode={viewMode}
            onViewModeChange={handleViewModeChange}
            pageId={PAGE_IDS.SEARCH_OVERLAY}
            disableClientSort={true}
            isRealDirectory={true}
            showsmartName={true}
            showAnalysisStatus={true}
            isLoading={effectiveIsLoading}
            loadingMode="non-blocking"
            workspaceDirectoryPath={workspaceDirectory?.path}
            workspaceDirectoryType={workspaceDirectory?.type}
            renderToolbar={layoutContext => (
              <div className="flex-shrink-0 border-b border-[var(--surface-band-border)] px-3 py-1.5 flex items-center justify-between bg-[var(--surface-toolbar)] surface-elev-1 dark:shadow-none gap-2 min-h-[44px]">
                {/* 左侧：全域搜索状态与关键词 */}
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <MaterialIcon
                    icon="travel_explore"
                    className="text-primary text-base flex-shrink-0"
                  />
                  <span className="text-muted-foreground whitespace-nowrap text-xs">
                    {t('全域搜索:')}
                  </span>
                  <span className="text-xs font-semibold text-foreground truncate max-w-[120px] sm:max-w-[200px] md:max-w-[320px]">
                    "{keyword}"
                  </span>
                  {(searchCommit.phase === 'lexical' || searchCommit.phase === 'vector') && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-600 dark:text-violet-400 border border-violet-500/20 whitespace-nowrap shrink-0 animate-pulse flex items-center gap-1">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-violet-500 animate-ping" />
                      {t('深度语义对齐中...')}
                    </span>
                  )}
                  {searchResults.length >= 500 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 whitespace-nowrap shrink-0">
                      {t('前 500 项')}
                    </span>
                  )}
                </div>

                {/* 右侧：匹配度滑块 + 视图模式与显示设置 Mini 下拉弹窗 */}
                <div className="flex items-center gap-2 text-foreground dark:text-foreground shrink-0">
                  <div
                    className="flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-muted/50 border border-border/60"
                    title={t(
                      '匹配度调节（绿色 28%~42% 为推荐最优区间，默认 30%）：向左调低可搜出颜色或模糊相关画面，向右调高则结果更精准'
                    )}
                  >
                    <span className="text-[11px] text-muted-foreground whitespace-nowrap">
                      {t('匹配度')}
                    </span>
                    <div className="relative flex items-center w-32 sm:w-40">
                      <PersistentTooltip
                        mode="badge"
                        id={ONBOARDING_BADGES.SEARCH_SIMILARITY_SLIDER.id}
                        step={ONBOARDING_BADGES.SEARCH_SIMILARITY_SLIDER.step}
                        position={ONBOARDING_BADGES.SEARCH_SIMILARITY_SLIDER.position}
                        zIndexClassName={ONBOARDING_BADGES.SEARCH_SIMILARITY_SLIDER.zIndexClassName}
                        allowInSearchOverlay={
                          ONBOARDING_BADGES.SEARCH_SIMILARITY_SLIDER.allowInSearchOverlay
                        }
                        triggerClassName="inline-flex items-center w-full"
                        visible={isSearchActive}
                      >
                        <Slider
                          data-testid="search-similarity-slider"
                          data-zone={similarityZone}
                          min={MIN_SIMILARITY_PCT}
                          max={MAX_SIMILARITY_PCT}
                          step={1}
                          value={similarityThresholdPct}
                          aria-label={t('匹配度')}
                          onChange={handleSimilarityChange}
                          trackFill={{ type: 'gradient', gradient: SIMILARITY_TRACK_GRADIENT }}
                          accent={similarityAccent}
                        />
                      </PersistentTooltip>
                    </div>
                    <span
                      data-testid="search-similarity-value"
                      className={`text-[11px] font-mono tabular-nums w-8 text-right font-medium ${
                        similarityZone === 'optimal'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : similarityZone === 'loose'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-blue-600 dark:text-blue-400'
                      }`}
                    >
                      {similarityThresholdPct}%
                    </span>
                    <span
                      data-testid="search-similarity-zone"
                      className={`text-[10px] px-1 py-[1px] rounded border whitespace-nowrap leading-tight ${similarityZoneBadgeClass}`}
                    >
                      {similarityZoneLabel}
                    </span>
                    {similarityThresholdPct !== DEFAULT_SIMILARITY_PCT && (
                      <button
                        type="button"
                        data-testid="search-similarity-reset"
                        onClick={() => handleSimilarityChange(DEFAULT_SIMILARITY_PCT)}
                        title={t('恢复默认')}
                        className="text-[10px] text-primary hover:underline whitespace-nowrap ml-0.5"
                      >
                        {t('恢复默认')}
                      </button>
                    )}
                  </div>
                  <MiniViewDisplaySettingsPopover
                    viewMode={layoutContext.viewMode}
                    onViewModeChange={newMode => {
                      const effectiveMode = newMode === 'list' ? 'search-list' : newMode
                      layoutContext.setViewMode(effectiveMode)
                      try {
                        localStorage.setItem(SEARCH_OVERLAY_VIEW_KEY, effectiveMode)
                      } catch (e) {}
                    }}
                    gridCardWidth={layoutContext.gridCardWidth}
                    onGridCardWidthChange={layoutContext.setGridCardWidth}
                  />
                </div>
              </div>
            )}
            renderFooter={layoutContext => (
              <div className="px-4 py-1.5 flex items-center text-xs text-muted-foreground shrink-0 border-t border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] min-h-[32px]">
                <MaterialIcon icon="insert_drive_file" className="mr-1.5 text-sm" />
                <span>{t('匹配文件: {count} 个', { count: layoutContext.files.length })}</span>
                <span className="ml-1.5 text-muted-foreground/70 text-[11px] whitespace-nowrap">
                  {t('（包含未分析与已分析文件）')}
                </span>
                {selectedFiles.length > 0 && (
                  <>
                    <span className="mx-2 text-border">|</span>
                    <span className="text-primary font-medium">
                      {t('已选 {count} 项', { count: selectedFiles.length })}
                    </span>
                  </>
                )}
                {layoutContext.files.length >= 500 && (
                  <>
                    <span className="mx-2 text-border">|</span>
                    <span className="text-muted-foreground/70 text-[11px]">
                      {t('提示: 结果已达到最大单次展示上限（500项）')}
                    </span>
                  </>
                )}
              </div>
            )}
            renderEmptyState={layoutContext => (
              <EmptyState
                icon="travel_explore"
                title={t('没有找到匹配的文件')}
                description={t('试试调低右上角的匹配度滑块，或换一个更简短的关键词。')}
              />
            )}
          />
        )}
      </div>
    </div>
  )
}
