import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { FileItem } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { useSearchStore } from '../../../stores/search-store'

/** 冷态视觉模型首次加载兜底超时阈值（与 desktop 侧 CLIP_TEXT_TIMEOUT_COLD_MS 6000ms 对齐） */
const CLIP_COLD_TIMEOUT_MS = 6000
/** Spec v1.3 §2.4：跨目录搜索防抖收紧至 150ms */
const REAL_DIRECTORY_SEARCH_DEBOUNCE_MS = 150

export interface UseRealDirectorySearchOptions {
  keyword: string
  workspacePath?: string
  isSearchOverlayOpen: boolean
}

export interface UseRealDirectorySearchResult {
  workspaceSearchResults: FileItem[]
  isRealSearchActive: boolean
  effectiveIsSearchingAllDirs: boolean
  settledSearchSeq: number
  displayedSeqRef: React.MutableRefObject<number>
  frozenSeqRef: React.MutableRefObject<number>
  freezeCurrentResults: () => void
  onResultPointerDownCapture: (e: React.PointerEvent) => void
  onResultKeyDownCapture: (e: React.KeyboardEvent) => void
  onResultContextMenuCapture: (e: React.MouseEvent) => void
}

/**
 * 真实目录跨目录渐进式搜索 Hook（Spec v1.3 §2.4）：
 * - 统一管理 phase1/phase2/phase3 流式推流与 150ms 防抖；
 * - 提供与 GlobalSearchOverlay 同构的 displayedSeqRef / frozenSeqRef 交互冻结机制，
 *   同步守卫 phase2 推流、invoke 返回与 phase3 追加全部三条写入路径；
 * - 保留 isSearchOverlayOpen 双通道隔离守卫，避免全域搜索浮层活跃时双发检索。
 */
export function useRealDirectorySearch({
  keyword,
  workspacePath,
  isSearchOverlayOpen
}: UseRealDirectorySearchOptions): UseRealDirectorySearchResult {
  const [workspaceSearchResults, setWorkspaceSearchResults] = useState<FileItem[]>([])
  const [isSearchingAllDirs, setIsSearchingAllDirs] = useState(false)
  /** 已完成终态结算的跨目录搜索序号 */
  const [settledSearchSeq, setSettledSearchSeq] = useState<number>(-1)

  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchSeqRef = useRef<number>(0)
  const displayedSeqRef = useRef<number>(-1)
  const frozenSeqRef = useRef<number>(-1)
  const resultsCountRef = useRef<number>(0)
  const isWaitingPhase3Ref = useRef(false)
  const handledPhase2SeqRef = useRef<number>(-1)
  const handledPhase3SeqRef = useRef<number>(-1)
  const clipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearClipTimeout = useCallback(() => {
    if (clipTimeoutRef.current) {
      clearTimeout(clipTimeoutRef.current)
      clipTimeoutRef.current = null
    }
  }, [])

  const freezeCurrentResults = useCallback(() => {
    const displayedSeq = displayedSeqRef.current
    if (displayedSeq <= 0 || displayedSeq !== searchSeqRef.current) return
    if (frozenSeqRef.current === displayedSeq) return
    if (resultsCountRef.current === 0) return

    const hasPendingUpdate =
      handledPhase2SeqRef.current < displayedSeq ||
      handledPhase3SeqRef.current < displayedSeq ||
      isWaitingPhase3Ref.current
    if (!hasPendingUpdate) return

    frozenSeqRef.current = displayedSeq
    handledPhase2SeqRef.current = displayedSeq
    handledPhase3SeqRef.current = displayedSeq
    isWaitingPhase3Ref.current = false
    clearClipTimeout()
    setIsSearchingAllDirs(false)
    setSettledSearchSeq(displayedSeq)
  }, [clearClipTimeout])

  const onResultPointerDownCapture = useCallback(
    (e: React.PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('[data-path]')) {
        freezeCurrentResults()
      }
    },
    [freezeCurrentResults]
  )

  const onResultKeyDownCapture = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === ' ' || e.key === 'Enter') {
        freezeCurrentResults()
      }
    },
    [freezeCurrentResults]
  )

  const onResultContextMenuCapture = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.('[data-path]')) {
        freezeCurrentResults()
      }
    },
    [freezeCurrentResults]
  )

  // 监听后端两阶段渐进式搜索推流：Phase 1 毫秒级字面命中秒级上屏，Phase 2 语义向量平滑更新，Phase 3 冷态追加
  useEffect(() => {
    if (!window.electronAPI?.onSearchProgress) return

    const unsubscribe = window.electronAPI.onSearchProgress(payload => {
      // 通道守卫：仅消费本真实目录通道或未指定通道的推流，隔离全域搜索浮层推流
      if (payload.channel && payload.channel !== 'real-directory') return
      // 丢弃旧序号过时推流，杜绝乱序竞态
      if (payload.seq !== searchSeqRef.current) return

      if (payload.phase === 'phase1') {
        if (handledPhase2SeqRef.current >= payload.seq || frozenSeqRef.current === payload.seq) {
          return
        }
        if (Array.isArray(payload.tokens) && payload.tokens.length > 0) {
          useSearchStore.getState().setSearchTokens(payload.tokens)
        }
        const items = (payload.items || []) as FileItem[]
        resultsCountRef.current = items.length
        displayedSeqRef.current = payload.seq
        setWorkspaceSearchResults(items)
      } else if (payload.phase === 'phase2') {
        if (frozenSeqRef.current === payload.seq) {
          isWaitingPhase3Ref.current = false
          clearClipTimeout()
          setIsSearchingAllDirs(false)
          setSettledSearchSeq(payload.seq)
          return
        }
        if (handledPhase2SeqRef.current >= payload.seq) return
        handledPhase2SeqRef.current = payload.seq

        const incomingItems = (payload.items || []) as FileItem[]
        const incomingItemsCount = incomingItems.length
        const hasPendingClip = Boolean(payload.clipPending)

        if (incomingItemsCount === 0 && hasPendingClip) {
          isWaitingPhase3Ref.current = true
          setIsSearchingAllDirs(true)
          clearClipTimeout()
          clipTimeoutRef.current = setTimeout(() => {
            if (searchSeqRef.current === payload.seq && isWaitingPhase3Ref.current) {
              isWaitingPhase3Ref.current = false
              setIsSearchingAllDirs(false)
              setSettledSearchSeq(payload.seq)
            }
          }, CLIP_COLD_TIMEOUT_MS)
        } else if (!hasPendingClip) {
          isWaitingPhase3Ref.current = false
          clearClipTimeout()
        }

        if (Array.isArray(payload.tokens) && payload.tokens.length > 0) {
          useSearchStore.getState().setSearchTokens(payload.tokens)
        }
        resultsCountRef.current = incomingItemsCount
        displayedSeqRef.current = payload.seq
        setWorkspaceSearchResults(incomingItems)
        if (!hasPendingClip || incomingItemsCount > 0) {
          setIsSearchingAllDirs(false)
          setSettledSearchSeq(payload.seq)
        }
      } else if (payload.phase === 'phase3') {
        if (frozenSeqRef.current === payload.seq) {
          clearClipTimeout()
          isWaitingPhase3Ref.current = false
          setIsSearchingAllDirs(false)
          setSettledSearchSeq(payload.seq)
          return
        }
        if (handledPhase3SeqRef.current >= payload.seq) return
        handledPhase3SeqRef.current = payload.seq
        clearClipTimeout()
        isWaitingPhase3Ref.current = false

        // 工单 13：冷态 CLIP 追加 —— 只把列表里没有的 path 补到尾部。
        // 先把数据追加到列表，确保数据已上屏，再收回 Loading 态，杜绝空态闪烁
        if (payload.items && payload.items.length > 0) {
          setWorkspaceSearchResults(prev => {
            const incoming = (payload.items || []) as FileItem[]
            if (!incoming.length) return prev
            const existingPaths = new Set(prev.map(item => item?.path).filter(Boolean))
            const fresh = incoming.filter(item => item?.path && !existingPaths.has(item.path))
            if (!fresh.length) return prev
            const next = [...prev, ...fresh]
            resultsCountRef.current = next.length
            displayedSeqRef.current = payload.seq
            return next
          })
        }
        setIsSearchingAllDirs(false)
        setSettledSearchSeq(payload.seq)
      }
    })

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      }
      clearClipTimeout()
    }
  }, [clearClipTimeout])

  // 跨目录搜索：关键词变化时，搜索当前工作空间所有子目录
  useEffect(() => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current)
      searchDebounceRef.current = null
    }

    const trimmedKeyword = keyword.trim()
    if (!trimmedKeyword || !workspacePath) {
      const nextSeq = ++searchSeqRef.current
      displayedSeqRef.current = -1
      frozenSeqRef.current = -1
      resultsCountRef.current = 0
      setSettledSearchSeq(nextSeq)
      setWorkspaceSearchResults([])
      if (!isSearchOverlayOpen) useSearchStore.getState().setSearchTokens([])
      isWaitingPhase3Ref.current = false
      handledPhase2SeqRef.current = -1
      handledPhase3SeqRef.current = -1
      clearClipTimeout()
      setIsSearchingAllDirs(false)
      return
    }

    // 全域搜索浮层活跃时由 GlobalSearchOverlay 主导搜索，避免底层 RealDirectory 同步双发搜索与 match-passages；
    // 同步推进序号结算并清理残留定时器，防止切换浮层时 effectiveIsSearchingAllDirs 卡在 loading 态
    if (isSearchOverlayOpen) {
      const nextSeq = ++searchSeqRef.current
      frozenSeqRef.current = -1
      setSettledSearchSeq(nextSeq)
      isWaitingPhase3Ref.current = false
      handledPhase2SeqRef.current = -1
      handledPhase3SeqRef.current = -1
      clearClipTimeout()
      setIsSearchingAllDirs(false)
      return
    }

    // Spec v1.4 §2.4：发起新搜索前清空旧 searchTokens，消除旧词残留高亮窗口期
    useSearchStore.getState().setSearchTokens([])
    setIsSearchingAllDirs(true)
    const currentSeq = ++searchSeqRef.current
    frozenSeqRef.current = -1
    displayedSeqRef.current = -1
    isWaitingPhase3Ref.current = false

    searchDebounceRef.current = setTimeout(async () => {
      let results: any = null
      try {
        results = await window.electronAPI!.searchWorkspaceFiles(trimmedKeyword, workspacePath, {
          stream: true,
          seq: currentSeq,
          channel: 'real-directory'
        })
        // 校验序号，防止过时请求覆盖
        if (currentSeq === searchSeqRef.current) {
          if (frozenSeqRef.current === currentSeq) {
            isWaitingPhase3Ref.current = false
            clearClipTimeout()
            setIsSearchingAllDirs(false)
            setSettledSearchSeq(currentSeq)
            return
          }

          const hasPendingClip = Boolean((results as any)?.clipPending)
          const itemsCount = results?.length || 0

          if (handledPhase2SeqRef.current < currentSeq) {
            handledPhase2SeqRef.current = currentSeq
            const nextItems = Array.isArray(results) ? (results as FileItem[]) : []
            resultsCountRef.current = nextItems.length
            displayedSeqRef.current = currentSeq
            setWorkspaceSearchResults(nextItems)
          }

          if (hasPendingClip && itemsCount === 0) {
            isWaitingPhase3Ref.current = true
            setIsSearchingAllDirs(true)
            clearClipTimeout()
            clipTimeoutRef.current = setTimeout(() => {
              if (searchSeqRef.current === currentSeq && isWaitingPhase3Ref.current) {
                isWaitingPhase3Ref.current = false
                setIsSearchingAllDirs(false)
                setSettledSearchSeq(currentSeq)
              }
            }, CLIP_COLD_TIMEOUT_MS)
          } else if (!isWaitingPhase3Ref.current) {
            setIsSearchingAllDirs(false)
            setSettledSearchSeq(currentSeq)
          }
        }
      } catch (error) {
        if (currentSeq === searchSeqRef.current) {
          logger.error(LogCategory.RENDERER, '跨目录搜索失败:', error)
          if (frozenSeqRef.current !== currentSeq) {
            resultsCountRef.current = 0
            setWorkspaceSearchResults([])
          }
          isWaitingPhase3Ref.current = false
          setIsSearchingAllDirs(false)
          setSettledSearchSeq(currentSeq)
        }
      } finally {
        if (currentSeq === searchSeqRef.current) {
          if (!isWaitingPhase3Ref.current && !(results as any)?.clipPending) {
            setIsSearchingAllDirs(false)
            setSettledSearchSeq(currentSeq)
          }
        }
      }
    }, REAL_DIRECTORY_SEARCH_DEBOUNCE_MS)

    return () => {
      searchSeqRef.current++
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current)
        searchDebounceRef.current = null
      }
      clearClipTimeout()
    }
  }, [keyword, workspacePath, isSearchOverlayOpen, clearClipTimeout])

  const isRealSearchActive = Boolean(keyword.trim())
  const isRealSearchSettled = settledSearchSeq === searchSeqRef.current
  const effectiveIsSearchingAllDirs = isRealSearchActive
    ? !isRealSearchSettled || isSearchingAllDirs
    : false

  return {
    workspaceSearchResults,
    isRealSearchActive,
    effectiveIsSearchingAllDirs,
    settledSearchSeq,
    displayedSeqRef,
    frozenSeqRef,
    freezeCurrentResults,
    onResultPointerDownCapture,
    onResultKeyDownCapture,
    onResultContextMenuCapture
  }
}
