import { useEffect, useRef } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import { t } from '@app/languages'
import { toast } from '../components/common/Toast'
import {
  dismissTooltipPermanently,
  isTooltipDismissed
} from '../components/common/PersistentTooltip'
import { useAnalyzedDirectoryStore } from '../stores/analyzed-directory-store'
import { useSettingsStore } from '../stores/settings-store'
import { usePluginCenterStore } from '../stores/plugin-center-store'
import { useSearchStore } from '../stores/search-store'
import { useAnalysisQueueStore } from '../stores/analysis-queue-store'

/** 首次分析完成自动跳转「已分析」页面的一次性持久化标记 */
export const FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY = 'ff_first_analyzed_auto_jump_done'
/** 既有「已分析」徽标气泡 ID（老用户豁免与同步关闭复用 PersistentTooltip 统一契约） */
export const ANALYZED_BADGE_TOOLTIP_ID = 'header_analyzed_badge_hint'
/** 既有「已分析」徽标气泡的已读持久化键（保留导出兼容测试断言） */
export const ANALYZED_BADGE_TOOLTIP_DISMISSED_KEY = `tooltip_dismissed_${ANALYZED_BADGE_TOOLTIP_ID}`
/** 首个文件分析完成后执行跳转前的短缓冲时长（ms） */
export const FIRST_ANALYZED_AUTO_JUMP_DELAY_MS = 700
/** 自动跳转后顶部 Stepper「已分析」胶囊高亮时长（ms） */
export const ANALYZED_STEP_HIGHLIGHT_DURATION_MS = 1500

export interface FirstAnalyzedAutoJumpGateContext {
  currentPath: string
  startupPhase: string
  isBlockingGateActive: boolean
  isSystemSettingsOpen: boolean
  isWorkspaceSettingsOpen: boolean
  isPluginCenterOverlayOpen: boolean
  isSearchOverlayOpen: boolean
  showConfirmModal: boolean
  showReconciliationDialog: boolean
  hasOpenModalDialog?: boolean
}

function normalizeRoutePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed || '/'
}

function hasVisibleModalDialog(): boolean {
  if (typeof document === 'undefined') return false
  const candidates = document.querySelectorAll('[aria-modal="true"], dialog[open]')
  for (const el of Array.from(candidates)) {
    if (el.hasAttribute('hidden') || el.getAttribute('data-state') === 'closed') continue
    const htmlEl = el as HTMLElement & { checkVisibility?: () => boolean }
    if (typeof htmlEl.checkVisibility === 'function' && !htmlEl.checkVisibility()) continue
    return true
  }
  return false
}

/**
 * 判断是否已经完成（或应豁免）首次分析完成自动跳转
 */
export function isFirstAnalyzedAutoJumpDone(): boolean {
  try {
    if (localStorage.getItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY) === '1') {
      return true
    }
    // 老用户已点击或关闭过「已分析」气泡，直接视为已知晓入口并豁免自动跳转
    if (isTooltipDismissed(ANALYZED_BADGE_TOOLTIP_ID)) {
      return true
    }
  } catch {
    // localStorage 不可用时保守视为已完成，避免循环误跳
    return true
  }
  return false
}

/**
 * 持久化标记首次自动跳转已完成（同步写入，防并发重复触发）
 */
export function markFirstAnalyzedAutoJumpDone(): void {
  try {
    localStorage.setItem(FIRST_ANALYZED_AUTO_JUMP_STORAGE_KEY, '1')
  } catch {
    // 忽略受限存储环境异常
  }
}

/**
 * 防打断安全门禁：仅在真实目录页且无全局弹窗/浮层遮挡时放行自动跳转
 */
export function canTriggerFirstAnalyzedAutoJump(ctx: FirstAnalyzedAutoJumpGateContext): boolean {
  if (ctx.startupPhase !== 'ready') return false
  if (ctx.isBlockingGateActive) return false
  const normalizedPath = normalizeRoutePath(ctx.currentPath)
  if (normalizedPath !== '/' && normalizedPath !== '/real-directory') return false
  if (ctx.isSystemSettingsOpen || ctx.isWorkspaceSettingsOpen) return false
  if (ctx.isPluginCenterOverlayOpen) return false
  if (ctx.isSearchOverlayOpen) return false
  if (ctx.showConfirmModal || ctx.showReconciliationDialog) return false
  if (ctx.hasOpenModalDialog) return false
  return true
}

export interface UseFirstAnalyzedAutoJumpOptions {
  currentPath: string
  startupPhase: string
  isBlockingGateActive: boolean
  navigate: NavigateFunction
}

/**
 * 新用户首次完成单个文件分析后，短缓冲自动跳转到「已分析」页面，
 * 并通过顶部 Stepper 短促高亮与可一键返回 Toast 建立入口认知闭环。
 */
export function useFirstAnalyzedAutoJump({
  currentPath,
  startupPhase,
  isBlockingGateActive,
  navigate
}: UseFirstAnalyzedAutoJumpOptions): void {
  const completedNotificationSeq = useAnalyzedDirectoryStore(s => s.completedNotificationSeq)

  const latestContextRef = useRef({
    currentPath,
    startupPhase,
    isBlockingGateActive,
    navigate
  })
  latestContextRef.current = {
    currentPath,
    startupPhase,
    isBlockingGateActive,
    navigate
  }

  const prevSeqRef = useRef(completedNotificationSeq)
  const hasSeenCompletionRef = useRef(false)
  const pendingJumpRef = useRef(false)
  const inFlightRef = useRef(false)
  const hasProbedHistoricalRef = useRef(false)
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gateCleanupRef = useRef<(() => void) | null>(null)
  const tryScheduleAutoJumpRef = useRef<() => void>(() => {})

  const detachGateWatchers = () => {
    if (gateCleanupRef.current) {
      gateCleanupRef.current()
      gateCleanupRef.current = null
    }
  }

  const cancelPendingJump = () => {
    pendingJumpRef.current = false
    detachGateWatchers()
    if (jumpTimerRef.current !== null) {
      clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = null
    }
    inFlightRef.current = false
  }

  const readCurrentGateContext = (): FirstAnalyzedAutoJumpGateContext => {
    const settingsState = useSettingsStore.getState()
    const pluginState = usePluginCenterStore.getState()
    const searchState = useSearchStore.getState()
    const queueState = useAnalysisQueueStore.getState()
    const hasOpenModalDialog = hasVisibleModalDialog()
    return {
      currentPath: latestContextRef.current.currentPath,
      startupPhase: latestContextRef.current.startupPhase,
      isBlockingGateActive: latestContextRef.current.isBlockingGateActive,
      isSystemSettingsOpen: settingsState.isSystemSettingsOpen,
      isWorkspaceSettingsOpen: settingsState.isWorkspaceSettingsOpen,
      isPluginCenterOverlayOpen: pluginState.isOverlayOpen,
      isSearchOverlayOpen: searchState.isSearchOverlayOpen,
      showConfirmModal: queueState.showConfirmModal,
      showReconciliationDialog: queueState.showReconciliationDialog,
      hasOpenModalDialog
    }
  }

  const attachGateWatchers = () => {
    if (gateCleanupRef.current) return
    const onGateMayHaveCleared = () => {
      tryScheduleAutoJumpRef.current()
    }
    const unsubSettings = useSettingsStore.subscribe(onGateMayHaveCleared)
    const unsubPlugin = usePluginCenterStore.subscribe(onGateMayHaveCleared)
    const unsubSearch = useSearchStore.subscribe(onGateMayHaveCleared)
    const unsubQueue = useAnalysisQueueStore.subscribe(onGateMayHaveCleared)
    let observer: MutationObserver | null = null
    if (
      typeof MutationObserver !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.body
    ) {
      observer = new MutationObserver(onGateMayHaveCleared)
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-modal', 'open', 'hidden', 'data-state', 'style', 'class']
      })
    }
    gateCleanupRef.current = () => {
      unsubSettings()
      unsubPlugin()
      unsubSearch()
      unsubQueue()
      observer?.disconnect()
    }
  }

  tryScheduleAutoJumpRef.current = () => {
    if (!pendingJumpRef.current || inFlightRef.current) return
    if (isFirstAnalyzedAutoJumpDone()) {
      cancelPendingJump()
      return
    }

    if (!canTriggerFirstAnalyzedAutoJump(readCurrentGateContext())) {
      // 安全门禁暂未放行（例如工作目录配置向导/确认弹窗尚未关闭或处于关闭动画中）：
      // 保留一次性待跳意图并监听门禁解除，避免首个文件完成信号被永久丢弃
      attachGateWatchers()
      return
    }

    detachGateWatchers()
    inFlightRef.current = true
    jumpTimerRef.current = setTimeout(() => {
      jumpTimerRef.current = null
      inFlightRef.current = false

      if (isFirstAnalyzedAutoJumpDone()) {
        cancelPendingJump()
        return
      }
      if (!canTriggerFirstAnalyzedAutoJump(readCurrentGateContext())) {
        if (pendingJumpRef.current) {
          attachGateWatchers()
        }
        return
      }

      pendingJumpRef.current = false
      // 跳转前同步落盘，并通过 PersistentTooltip 统一契约关闭旧气泡，彻底杜绝并发或二次触发
      markFirstAnalyzedAutoJumpDone()
      dismissTooltipPermanently(ANALYZED_BADGE_TOOLTIP_ID)

      const analyzedStore = useAnalyzedDirectoryStore.getState()
      analyzedStore.setHasNewFiles(false)
      analyzedStore.setHighlightAnalyzedStep(true)

      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current)
      }
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        useAnalyzedDirectoryStore.getState().setHighlightAnalyzedStep(false)
      }, ANALYZED_STEP_HIGHLIGHT_DURATION_MS)

      const nav = latestContextRef.current.navigate
      nav('/analyzed-directory')

      toast.info(
        t('首个文件已分析完成，已为你切换到「已分析」查看结果'),
        5000,
        'first-analyzed-auto-jump',
        {
          label: t('返回真实目录'),
          onClick: () => {
            latestContextRef.current.navigate('/real-directory')
          }
        }
      )
    }, FIRST_ANALYZED_AUTO_JUMP_DELAY_MS)
  }

  // 1. 用户主动访问「已分析」页面（含子路径）即视为已知晓入口，永久标记完成
  useEffect(() => {
    const normalizedPath = normalizeRoutePath(currentPath)
    if (
      normalizedPath === '/analyzed-directory' ||
      normalizedPath.startsWith('/analyzed-directory/')
    ) {
      markFirstAnalyzedAutoJumpDone()
      cancelPendingJump()
      return
    }
    if (pendingJumpRef.current) {
      tryScheduleAutoJumpRef.current()
    }
  }, [currentPath, startupPhase, isBlockingGateActive])

  // 2. 老用户存量豁免：冷启动进入 ready 后单次探测本地是否已有历史已分析文件
  useEffect(() => {
    if (startupPhase !== 'ready') return
    if (hasProbedHistoricalRef.current) return
    hasProbedHistoricalRef.current = true

    if (isFirstAnalyzedAutoJumpDone()) return
    const getCount = window.electronAPI?.analyzedDirectory?.getAnalyzedFilesCount
    if (typeof getCount !== 'function') return

    let cancelled = false
    void Promise.resolve(getCount())
      .then(count => {
        if (cancelled) return
        if (typeof count !== 'number' || count <= 0) return
        // 若尚无本会话新完成文件，或总数大于本会话新完成文件数，均说明存在历史已分析文件（老用户）
        const sessionNewCount = useAnalyzedDirectoryStore.getState().newFilesCount
        const hasHistoricalFiles = !hasSeenCompletionRef.current || count > sessionNewCount
        if (hasHistoricalFiles) {
          markFirstAnalyzedAutoJumpDone()
          cancelPendingJump()
        }
      })
      .catch(() => {
        // 探测失败不阻断正常流程
      })

    return () => {
      cancelled = true
    }
  }, [startupPhase])

  // 3. 卸载时清理定时器、门禁监听并复位高亮态
  useEffect(() => {
    return () => {
      cancelPendingJump()
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
        useAnalyzedDirectoryStore.getState().setHighlightAnalyzedStep(false)
      }
    }
  }, [])

  // 4. 监听首个文件分析完成增量信号，经安全门禁与短缓冲后执行一次性跳转
  useEffect(() => {
    if (completedNotificationSeq <= prevSeqRef.current) return
    prevSeqRef.current = completedNotificationSeq
    hasSeenCompletionRef.current = true

    if (isFirstAnalyzedAutoJumpDone() || inFlightRef.current) return

    pendingJumpRef.current = true
    tryScheduleAutoJumpRef.current()
  }, [completedNotificationSeq])
}
