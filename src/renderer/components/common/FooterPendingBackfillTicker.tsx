/**
 * Footer 待补文件三组计数动态轮播栏 (`FooterPendingBackfillTicker`)
 *
 * 位于 Footer 右侧分析进度区块之后、配置审计区块之前，按 4 秒节奏纵向轮播当前工作目录三组待补文件计数：
 * 1. 长视频分段补全（`videos`）
 * 2. 其它文件待补全（`env`）
 * 3. 影音深度增强（`av_enhance`）
 *
 * 交互：
 * - 鼠标悬停或键盘聚焦时暂停轮播，并在 Tooltip 一次性展示三组待补计数快照；
 * - 点击直达工作目录设置的「待补分析文件」Tab，并自动定位至当前轮播项对应的分组子页。
 *
 * 【i18n 铁律】所有 UI 文案均为静态字面量 `t('...')`，严禁传入变量。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AvEnhanceItem, WorkspaceDirectory } from '@firefly/types'
import { t } from '@app/languages'
import { cn } from '../../lib/utils'
import {
  fetchWorkspacePendingBackfillVideos,
  fetchWorkspaceRecoveryQueue,
  type WorkspaceRuntimeContextSnapshot
} from '../../lib/workspace-policy/workspace-ai-client'
import { useAnalysisQueueStore } from '../../stores/analysis-queue-store'
import { useSettingsStore } from '../../stores/settings-store'
import { prefetchWorkspaceSettingsDialog } from '../../lib/workspace-settings-prefetch'

export type FooterPendingBackfillTargetTab =
  | 'pending_backfill'
  | 'pending_backfill:videos'
  | 'pending_backfill:env'
  | 'pending_backfill:av_enhance'

export interface FooterPendingBackfillTickerProps {
  currentWorkspace: WorkspaceDirectory | null
  runtimeSnapshot: WorkspaceRuntimeContextSnapshot | null
  isQueueRunning?: boolean
  /** 保留可选属性以兼容尚未切换的调用方；点击统一改为定位打开分析队列对应页签 */
  onOpenPendingBackfill?: (targetTab: FooterPendingBackfillTargetTab) => void
}

interface PendingBackfillCounts {
  videos: number
  env: number
  avEnhance: number
}

interface TickerItem {
  id: 'videos' | 'env' | 'av_enhance'
  label: string
  value: string
  toneClass: string
  targetTab: FooterPendingBackfillTargetTab
}

interface AvEnhanceTickerBridge {
  listPendingVideos?: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
  ) => Promise<{ ok: true; items: AvEnhanceItem[] } | { ok: false }>
  onConfigChanged?: (callback: (payload: { workspaceId: string }) => void) => () => void
  onVramRecovered?: (callback: (payload: { workspaceId: string }) => void) => () => void
}

const TICKER_INTERVAL_MS = 4000
const DEFAULT_AV_MAX_DURATION_SEC = 600

function getAvEnhanceBridge(): AvEnhanceTickerBridge | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    electronAPI?: { avEnhance?: AvEnhanceTickerBridge }
    avEnhance?: AvEnhanceTickerBridge
  }
  return win.electronAPI?.avEnhance ?? win.avEnhance ?? null
}

function countPendingAvEnhanceVideos(items: AvEnhanceItem[]): number {
  const files = new Set<string>()
  for (const item of items) {
    if (item.stage2Status !== 'done' || item.stage3Status === 'failed') {
      files.add(item.fileFingerprint)
    }
  }
  return files.size
}

export const FooterPendingBackfillTicker: React.FC<FooterPendingBackfillTickerProps> = ({
  currentWorkspace,
  runtimeSnapshot,
  isQueueRunning = false,
  onOpenPendingBackfill
}) => {
  const workspaceId = currentWorkspace?.id ?? null
  const [activeIndex, setActiveIndex] = useState(0)
  const [isPaused, setIsPaused] = useState(false)
  const [counts, setCounts] = useState<PendingBackfillCounts>({
    videos: 0,
    env: 0,
    avEnhance: 0
  })

  const videoBackfillPendingSlices = useAnalysisQueueStore(
    s => s.snapshot?.videoBackfill?.pendingSliceCount
  )
  const videoBackfillRunning = useAnalysisQueueStore(s => s.snapshot?.videoBackfill?.running)
  const isWorkspaceSettingsOpen = useSettingsStore(s => s.isWorkspaceSettingsOpen)

  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const prevQueueRunningRef = useRef(isQueueRunning)
  const prevSettingsOpenRef = useRef(isWorkspaceSettingsOpen)

  const fallbackVideoCount = runtimeSnapshot?.recoverablePendingVideoCount ?? 0
  const fallbackEnvCount = runtimeSnapshot?.recoverableNonVideoCount ?? 0

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadCounts = useCallback(async () => {
    if (workspaceId == null) {
      setCounts({ videos: 0, env: 0, avEnhance: 0 })
      return
    }
    const seq = ++requestSeqRef.current
    const avBridge = getAvEnhanceBridge()
    const [videoRes, envRes, avRes] = await Promise.all([
      fetchWorkspacePendingBackfillVideos(workspaceId).catch(() => null),
      fetchWorkspaceRecoveryQueue(workspaceId).catch(() => null),
      avBridge?.listPendingVideos
        ? avBridge
            .listPendingVideos(String(workspaceId), {
              maxDurationSec: DEFAULT_AV_MAX_DURATION_SEC
            })
            .catch(() => null)
        : Promise.resolve(null)
    ])

    if (!mountedRef.current || seq !== requestSeqRef.current) return

    const nextVideos = videoRes?.success ? (videoRes.items?.length ?? 0) : fallbackVideoCount
    const nextEnv = envRes?.success
      ? (envRes.items ?? []).filter(it => !it.isPendingVideo).length
      : fallbackEnvCount
    const nextAvEnhance = avRes && avRes.ok ? countPendingAvEnhanceVideos(avRes.items) : 0

    setCounts({
      videos: nextVideos,
      env: nextEnv,
      avEnhance: nextAvEnhance
    })
  }, [workspaceId, fallbackVideoCount, fallbackEnvCount])

  // 工作区切换、运行时上下文更新或后台长视频补全状态变化时刷新三组计数
  useEffect(() => {
    void loadCounts()
  }, [loadCounts, runtimeSnapshot?.contextEpoch, videoBackfillPendingSlices, videoBackfillRunning])

  // 主分析队列结束批次时刷新计数
  useEffect(() => {
    const wasRunning = prevQueueRunningRef.current
    prevQueueRunningRef.current = isQueueRunning
    if (wasRunning && !isQueueRunning) {
      void loadCounts()
    }
  }, [isQueueRunning, loadCounts])

  // 关闭工作区设置弹窗后刷新计数（用户可能在设置页触发或清除了待补列表）
  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current
    prevSettingsOpenRef.current = isWorkspaceSettingsOpen
    if (wasOpen && !isWorkspaceSettingsOpen) {
      void loadCounts()
    }
  }, [isWorkspaceSettingsOpen, loadCounts])

  // 监听影音深度增强配置/显存恢复推送，及时同步第 3 组计数
  useEffect(() => {
    if (workspaceId == null) return
    const avBridge = getAvEnhanceBridge()
    if (!avBridge) return
    const wsIdStr = String(workspaceId)
    const unsubConfig = avBridge.onConfigChanged?.(payload => {
      if (String(payload.workspaceId) === wsIdStr) {
        void loadCounts()
      }
    })
    const unsubVram = avBridge.onVramRecovered?.(payload => {
      if (String(payload.workspaceId) === wsIdStr) {
        void loadCounts()
      }
    })
    return () => {
      unsubConfig?.()
      unsubVram?.()
    }
  }, [workspaceId, loadCounts])

  const items = useMemo<TickerItem[]>(() => {
    if (!currentWorkspace) return []
    return [
      {
        id: 'videos',
        label: t('长视频补全'),
        value: t('{count} 部', { count: counts.videos }),
        toneClass:
          counts.videos > 0
            ? 'text-sky-700 bg-sky-500/10 dark:text-sky-400'
            : 'text-muted-foreground bg-muted/60',
        targetTab: 'pending_backfill:videos'
      },
      {
        id: 'env',
        label: t('其它待补'),
        value: t('{count} 个', { count: counts.env }),
        toneClass:
          counts.env > 0
            ? 'text-blue-700 bg-blue-500/10 dark:text-blue-400'
            : 'text-muted-foreground bg-muted/60',
        targetTab: 'pending_backfill:env'
      },
      {
        id: 'av_enhance',
        label: t('影音增强'),
        value: t('{count} 部', { count: counts.avEnhance }),
        toneClass:
          counts.avEnhance > 0
            ? 'text-amber-700 bg-amber-500/15 dark:text-amber-300'
            : 'text-muted-foreground bg-muted/60',
        targetTab: 'pending_backfill:av_enhance'
      }
    ]
  }, [currentWorkspace, counts.videos, counts.env, counts.avEnhance])

  // 项数变化时安全钳制索引
  useEffect(() => {
    setActiveIndex(prev => (items.length === 0 ? 0 : prev % items.length))
  }, [items.length])

  // 4 秒周期轮播，悬停/聚焦时暂停
  useEffect(() => {
    if (isPaused || items.length <= 1) return
    const timer = window.setInterval(() => {
      setActiveIndex(prev => (prev + 1) % items.length)
    }, TICKER_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [isPaused, items.length])

  const handleOpenQueueTab = (target: FooterPendingBackfillTargetTab) => {
    const tab: 'main' | 'videos' | 'env' | 'av' =
      target === 'pending_backfill:videos'
        ? 'videos'
        : target === 'pending_backfill:env'
          ? 'env'
          : target === 'pending_backfill:av_enhance'
            ? 'av'
            : 'videos'
    const wsIdRaw = currentWorkspace?.id
    const wsId =
      typeof wsIdRaw === 'number' && Number.isFinite(wsIdRaw) && wsIdRaw > 0 ? wsIdRaw : undefined
    const openAndLocate = useAnalysisQueueStore.getState()?.openAndLocateQueue
    if (typeof openAndLocate === 'function') {
      void openAndLocate({ tab, workspaceId: wsId, highlight: false })
      return
    }
    onOpenPendingBackfill?.(target)
  }

  // 无活动工作目录时：静态入口
  if (items.length === 0 || !currentWorkspace) {
    return (
      <button
        type="button"
        data-testid="footer-pending-backfill-ticker"
        onMouseEnter={prefetchWorkspaceSettingsDialog}
        onFocus={prefetchWorkspaceSettingsDialog}
        onClick={() => handleOpenQueueTab('pending_backfill')}
        className="text-xs text-muted-foreground opacity-70 hover:opacity-100 cursor-pointer transition-opacity"
        title={t('点击打开待补分析队列')}
      >
        <span className="font-semibold px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground">
          {t('待补文件')}
        </span>
      </button>
    )
  }

  const currentItem = items[activeIndex % items.length]
  const tooltipText = [
    // i18n-paragraph-ok
    t('待补分析文件：{name}', { name: currentWorkspace.name }),
    `${t('长视频分段补全')}：${t('{count} 部', { count: counts.videos })}`,
    `${t('其它文件待补全')}：${t('{count} 个', { count: counts.env })}`,
    `${t('影音深度增强')}：${t('{count} 部', { count: counts.avEnhance })}`,
    t('点击直达待补分析文件')
  ].join('\n')

  return (
    <button
      type="button"
      data-testid="footer-pending-backfill-ticker"
      data-active-group={currentItem.id}
      onMouseEnter={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onMouseLeave={() => setIsPaused(false)}
      onFocus={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onBlur={() => setIsPaused(false)}
      onClick={() => handleOpenQueueTab(currentItem.targetTab)}
      title={tooltipText}
      className="group inline-flex items-center gap-1.5 text-xs opacity-85 hover:opacity-100 cursor-pointer transition-opacity min-w-0 max-w-[240px] overflow-hidden"
    >
      <span
        key={currentItem.id}
        className={cn(
          'inline-flex flex-1 min-w-0 items-center gap-1 font-semibold px-2 py-0.5 rounded overflow-hidden justify-center whitespace-nowrap transition-all duration-300 animate-in fade-in slide-in-from-bottom-1',
          currentItem.toneClass
        )}
      >
        <span className="opacity-75 font-medium shrink-0 max-w-[110px] truncate">
          {currentItem.label}
        </span>
        <span className="opacity-45 shrink-0">·</span>
        <span className="min-w-0 truncate">{currentItem.value}</span>
      </span>
    </button>
  )
}

export default FooterPendingBackfillTicker
