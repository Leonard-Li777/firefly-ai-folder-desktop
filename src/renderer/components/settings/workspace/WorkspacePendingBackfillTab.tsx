// @doc-anchor: docs/specs/video-fast-first-slice-and-idle-backfill-spec.md#34-目录设置新增常驻-tab待补分析文件workspacependingbackfilltabtsx
import React, { memo, useEffect, useMemo, useState, useCallback, useRef } from 'react'
import type { WorkspaceDirectory, WorkspacePendingBackfillVideoItem } from '@firefly/types'
import { UserTier } from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../ui/tabs'
import { toast } from '../../common/Toast'
import { VirtualList, type VirtualListRowProps } from '../../common/VirtualList'
import { useAnalysisQueueStore } from '../../../stores/analysis-queue-store'
import { useWorkspaceRuntimeContext } from '../../../stores/workspace-runtime-context-store'
import { useTierStore } from '../../../stores/tier-store'
import {
  fetchWorkspacePendingBackfillVideos,
  startVideoBackfill,
  pauseVideoBackfill,
  prioritizeVideoBackfill,
  retryFailedVideoBackfill,
  fetchWorkspaceRecoveryQueue,
  enqueueWorkspaceRecoveryItems,
  clearWorkspaceRecoveryItems,
  type RecoverableFileItem
} from '../../../lib/workspace-policy/workspace-ai-client'
import { cn } from '../../../lib/utils'
import { AvEnhancePanel, type AvEnhanceTabSummary } from './AvEnhancePanel'

export interface WorkspacePendingBackfillTabProps {
  workspace: WorkspaceDirectory
  isActive?: boolean
  onNavigateTab?: (tabId: 'basic_ai_engine') => void
}

/** 静态徽标常量（严禁进入翻译字典） */
const PRO_BADGE_TEXT = '★ PRO'

/** 虚拟列表行高与默认视口高度常量（固定高度确保万级数据滚动无抖动） */
const VIDEO_ROW_HEIGHT = 106
const ENV_ROW_HEIGHT = 70
const DEFAULT_VIRTUAL_LIST_HEIGHT = 420
const MAX_INLINE_CHIPS = 3

function toSafeSec(sec: unknown): number {
  return typeof sec === 'number' && Number.isFinite(sec) ? Math.max(0, sec) : 0
}

/** 单个待补项展示徽章（同语义缺口码合并为一枚，杜绝同一文案重复渲染） */
interface MissingReasonChip {
  /** 展示语义键：同一键只渲染一枚徽章 */
  key: string
  label: string
  className: string
}

/** 徽章配色台账（按展示语义分组，视觉上区分缺口类型） */
const MISSING_REASON_CHIP_STYLE = {
  ocr: 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border-cyan-500/20',
  ocrUpgrade: 'bg-cyan-600/10 text-cyan-800 dark:text-cyan-300 border-cyan-600/20',
  asr: 'bg-purple-500/10 text-purple-700 dark:text-purple-400 border-purple-500/20',
  cover: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20',
  content: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20',
  visual: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/20',
  nsfw: 'bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/20',
  vector: 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border-indigo-500/20',
  profile: 'bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-500/20',
  video: 'bg-teal-500/10 text-teal-700 dark:text-teal-400 border-teal-500/20',
  thumbnail: 'bg-slate-500/10 text-slate-700 dark:text-slate-400 border-slate-500/20',
  other: 'bg-muted text-muted-foreground border-border/50'
} as const

function makeMissingReasonChip(
  key: keyof typeof MISSING_REASON_CHIP_STYLE,
  label: string
): MissingReasonChip {
  return { key, label, className: MISSING_REASON_CHIP_STYLE[key] }
}

/**
 * 缺口码 → 展示徽章（Egress 反查唯一入口）
 *
 * 内部缺口码 100% 受控（来自 `evaluateRowCompleteness` 与恢复队列扫描），此处只做两件事：
 * 1. 语义归并：同一能力缺口的多个码（如缺失向量 / 向量探活失败）合并为同一展示键；
 * 2. 大白话命名：严禁把内部 code 直接抛给用户，也严禁多条不同缺口共用一个兜底文案
 *    （否则同一文件会并列渲染两枚一模一样的「内容补全」）。
 */
function resolveMissingReasonChip(reason: string): MissingReasonChip {
  if (reason === 'pending_video') return makeMissingReasonChip('video', t('长视频后续片段'))
  if (
    reason === 'missing_video_chunks' ||
    reason.startsWith('video_chunk_span_outdated') ||
    reason === 'missing_video_chunk_vectors' ||
    reason === 'video_vector_probe_error' ||
    reason === 'incomplete_video_segments'
  ) {
    return makeMissingReasonChip('video', t('画面深度分析'))
  }
  if (reason === 'missing_image_ocr') return makeMissingReasonChip('ocr', t('图片文字识别'))
  if (reason === 'ocr_model_upgraded') {
    return makeMissingReasonChip('ocrUpgrade', t('文字识别精度升级'))
  }
  if (reason === 'missing_office_cover') return makeMissingReasonChip('cover', t('文档首页封面'))
  if (reason === 'missing_thumbnail') return makeMissingReasonChip('thumbnail', t('缩略图'))
  if (reason === 'missing_document_content') {
    return makeMissingReasonChip('content', t('文档正文提取'))
  }
  if (reason === 'missing_audio_transcript') {
    return makeMissingReasonChip('asr', t('语音转文字'))
  }
  if (reason === 'missing_file_vector' || reason === 'file_vector_probe_error') {
    return makeMissingReasonChip('vector', t('内容索引'))
  }
  if (reason === 'embedding_profile_changed') {
    return makeMissingReasonChip('profile', t('索引版本升级'))
  }
  if (reason === 'missing_visual_tags') {
    return makeMissingReasonChip('visual', t('画面内容识别'))
  }
  if (reason === 'missing_nsfw_perception') {
    return makeMissingReasonChip('nsfw', t('内容安全识别'))
  }
  return makeMissingReasonChip('other', t('内容补全'))
}

/** 单文件徽章列表：按展示语义键去重，同一缺口只出一枚 */
function buildMissingReasonChips(missingReasons: string[]): MissingReasonChip[] {
  const seenKeys = new Set<string>()
  const chips: MissingReasonChip[] = []
  for (const reason of missingReasons) {
    const chip = resolveMissingReasonChip(reason)
    if (seenKeys.has(chip.key)) continue
    seenKeys.add(chip.key)
    chips.push(chip)
  }
  return chips
}

interface VideoRowContext {
  items: WorkspacePendingBackfillVideoItem[]
  running: boolean
  currentFingerprint?: string
  currentCompletedSlices?: number
  currentProgressPct?: number
  isPro: boolean
  busyAction: boolean
  onOpenUpgradeDialog: () => void
  onPrioritizeVideo: (fileFingerprint: string) => void
  onClearVideo: (workspaceFileId: number) => void
}

const VideoBackfillVirtualRow = memo(function VideoBackfillVirtualRow({
  index,
  style,
  data
}: VirtualListRowProps<VideoRowContext>) {
  const v = data.items[index]
  if (!v) return <div style={style} />

  const isCurrent = data.running && data.currentFingerprint === v.fileFingerprint
  const completedSlices =
    isCurrent && data.currentCompletedSlices != null
      ? data.currentCompletedSlices
      : v.completedSlices
  const targetSlices = Math.max(1, v.targetSlices)
  const pct =
    isCurrent && data.currentProgressPct != null
      ? Math.round(data.currentProgressPct)
      : Math.min(100, Math.round((completedSlices / targetSlices) * 100))
  const completedSec = toSafeSec(v.completedDurationSec)
  const targetSec = toSafeSec(v.targetDurationSec)
  const totalSec = toSafeSec(v.totalDurationSec)
  const isShortVideoInSec = totalSec > 0 && totalSec < 60
  const rawCompletedMins = Math.round(completedSec / 60)
  const completedMins =
    completedSec > 0 && rawCompletedMins === 0
      ? Number((completedSec / 60).toFixed(1))
      : rawCompletedMins
  const targetMins = Math.round(targetSec / 60)
  const totalMins = Math.round(totalSec / 60)

  return (
    <div style={style}>
      <div
        className={cn(
          'h-full px-4 py-3 border-b border-[var(--surface-band-border)]/70 flex flex-col justify-between transition-colors overflow-hidden',
          isCurrent ? 'bg-cyan-500/8' : 'hover:bg-muted/35'
        )}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1 flex items-center gap-3">
            {/* 视频缩略图槽位 */}
            <div className="w-12 h-10 rounded-md bg-muted/80 border border-border/60 flex items-center justify-center shrink-0 text-muted-foreground text-sm font-mono">
              ▶
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-foreground truncate">{v.name}</span>
                {isCurrent ? (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 animate-pulse shrink-0">
                    {t('补全中')} {pct}%
                  </span>
                ) : v.failedSlices > 0 ? (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 shrink-0">
                    {t('部分片段失败')} ({v.failedSlices})
                  </span>
                ) : (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground shrink-0">
                    {t('等待空闲补全')}
                  </span>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-2 truncate">
                <span className="truncate">
                  {isShortVideoInSec
                    ? t('已分析 {done} / 目标 {target} 秒（共 {total} 秒）', {
                        done: Math.round(completedSec),
                        target: Math.round(targetSec),
                        total: Math.round(totalSec)
                      })
                    : t('已分析 {done} / 目标 {target} 分钟（共 {total} 分钟）', {
                        done: completedMins,
                        target: targetMins,
                        total: totalMins
                      })}
                </span>
                {!data.isPro && (
                  <span className="text-amber-600/90 dark:text-amber-400/90 font-medium shrink-0">
                    · {t('超出部分未建立索引无法检索')}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* 单卡操作栏（绝无假优先按钮） */}
          <div className="flex items-center gap-2 shrink-0">
            {!data.isPro ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs shrink-0 border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 font-semibold"
                onClick={data.onOpenUpgradeDialog}
              >
                {t('👑 解锁整片分析')}
              </Button>
            ) : !isCurrent ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs shrink-0"
                onClick={() => data.onPrioritizeVideo(v.fileFingerprint)}
              >
                {t('优先补全此文件')}
              </Button>
            ) : null}
            {v.workspaceFileId != null && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 text-xs shrink-0 text-muted-foreground hover:text-foreground"
                disabled={data.busyAction}
                onClick={() => data.onClearVideo(v.workspaceFileId!)}
              >
                {t('不再补全')}
              </Button>
            )}
          </div>
        </div>

        {/* 连续平滑分段进度条 */}
        <div className="h-2 w-full rounded-full bg-muted/80 overflow-hidden flex">
          <div
            className={cn(
              'h-full rounded-full transition-all duration-300',
              isCurrent ? 'bg-cyan-500' : 'bg-emerald-500'
            )}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    </div>
  )
})

interface EnvRowContext {
  items: RecoverableFileItem[]
  busyAction: boolean
  onRecoverSingle: (workspaceFileId: number) => void
}

const EnvRecoveryVirtualRow = memo(function EnvRecoveryVirtualRow({
  index,
  style,
  data
}: VirtualListRowProps<EnvRowContext>) {
  const item = data.items[index]
  if (!item) return <div style={style} />

  const chips = buildMissingReasonChips(item.missingReasons)
  const visibleChips = chips.slice(0, MAX_INLINE_CHIPS)
  const overflowChips = chips.slice(MAX_INLINE_CHIPS)
  return (
    <div style={style}>
      <div className="h-full px-4 py-2 border-b border-[var(--surface-band-border)]/70 flex items-center justify-between gap-2 hover:bg-muted/35 transition-colors overflow-hidden">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-foreground truncate">{item.name}</div>
          <div className="text-xs text-muted-foreground truncate">{item.path}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {visibleChips.map(chip => (
            <span
              key={chip.key}
              className={cn(
                'text-xs px-2 py-0.5 rounded-full border font-medium whitespace-nowrap',
                chip.className
              )}
            >
              {chip.label}
            </span>
          ))}
          {overflowChips.length > 0 && (
            <span
              title={overflowChips.map(c => c.label).join('、')}
              className="text-xs px-2 py-0.5 rounded-full border font-medium whitespace-nowrap bg-muted text-muted-foreground border-border/60"
            >
              +{overflowChips.length}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs ml-1 shrink-0"
            disabled={data.busyAction}
            onClick={() => data.onRecoverSingle(item.workspaceFileId)}
          >
            {t('立即补全')}
          </Button>
        </div>
      </div>
    </div>
  )
})

/**
 * 目录设置 · 待补分析文件（方案 A 英雄卡片双栏工作台，Spec v2.1）
 * - 卡片 Tab 1：长视频深度分析（★ PRO 徽章、大字指标、盲区透视与转化闭环）
 * - 卡片 Tab 2：其它文件待补全（能力恢复徽章、大字指标与受控彩色标签）
 */
export const WorkspacePendingBackfillTab: React.FC<WorkspacePendingBackfillTabProps> = ({
  workspace,
  isActive = true,
  onNavigateTab
}) => {
  const videoBackfill = useAnalysisQueueStore(s => s.snapshot?.videoBackfill)
  const mainQueueRunning = useAnalysisQueueStore(s => s.snapshot?.running === true)
  const refreshRuntimeContext = useWorkspaceRuntimeContext(s => s.refresh)
  const runtimeSnapshot = useWorkspaceRuntimeContext(s => s.snapshot)

  // 权威判定会员 Pro 状态：工作区运行时快照优先，回落响应式 tier-store 枚举判定
  const storeTier = useTierStore(s => s.tier)
  const tierReady = runtimeSnapshot !== null || Boolean(storeTier)
  const isPro = runtimeSnapshot?.isProTier ?? (storeTier ?? UserTier.FREE) !== UserTier.FREE

  const [videoItems, setVideoItems] = useState<WorkspacePendingBackfillVideoItem[]>([])
  const [effectiveLimitSec, setEffectiveLimitSec] = useState<number>(300)
  const [envItems, setEnvItems] = useState<RecoverableFileItem[]>([])
  const [avSummary, setAvSummary] = useState<AvEnhanceTabSummary>({
    pendingVideoCount: 0,
    remainingSec: 0,
    guideState: 'NOT_INSTALLED'
  })
  const [loading, setLoading] = useState<boolean>(false)
  const [busyAction, setBusyAction] = useState<boolean>(false)
  const [activeTab, setActiveTab] = useState<'videos' | 'env' | 'av_enhance'>('videos')
  const userSwitchedRef = useRef<boolean>(false)

  const handleTabChange = (val: string) => {
    userSwitchedRef.current = true
    setActiveTab(val as 'videos' | 'env' | 'av_enhance')
  }

  useEffect(() => {
    if (!userSwitchedRef.current) {
      if (videoItems.length === 0 && envItems.length > 0) {
        setActiveTab('env')
      } else if (videoItems.length > 0) {
        setActiveTab('videos')
      }
    }
  }, [videoItems.length, envItems.length])

  const loadData = useCallback(async () => {
    if (workspace?.id == null) return
    setLoading(true)
    try {
      const [videoRes, envRes] = await Promise.all([
        fetchWorkspacePendingBackfillVideos(workspace.id),
        fetchWorkspaceRecoveryQueue(workspace.id)
      ])
      if (videoRes?.success) {
        setVideoItems(videoRes.items || [])
        setEffectiveLimitSec(videoRes.effectiveLimitSec || 300)
      }
      if (envRes?.success) {
        setEnvItems((envRes.items || []).filter(it => !it.isPendingVideo))
      }
    } finally {
      setLoading(false)
    }
  }, [workspace?.id])

  useEffect(() => {
    if (isActive) {
      void loadData()
    }
  }, [isActive, loadData, videoBackfill?.pendingSliceCount, videoBackfill?.running])

  const isBackfillRunning = Boolean(videoBackfill?.running)
  const canStartBackfill = Boolean(videoBackfill?.userPaused || !isBackfillRunning)

  const handleToggleBackfill = async () => {
    setBusyAction(true)
    try {
      if (canStartBackfill) {
        await startVideoBackfill(workspace.id)
        toast.success(t('已恢复后台空闲补全'))
      } else {
        await pauseVideoBackfill()
        toast.info(t('已暂停后台视频补全'))
      }
      await loadData()
    } finally {
      setBusyAction(false)
    }
  }

  const handleRetryAllFailed = async () => {
    if (workspace?.id == null) return
    setBusyAction(true)
    try {
      const res = await retryFailedVideoBackfill(workspace.id)
      if (res.resetCount > 0) {
        toast.success(t('已重置 {count} 个失败片段并开始重新补全', { count: res.resetCount }))
      }
      await loadData()
    } finally {
      setBusyAction(false)
    }
  }

  const handlePrioritizeVideo = useCallback(
    async (fileFingerprint: string) => {
      if (workspace?.id == null) return
      await prioritizeVideoBackfill(workspace.id, fileFingerprint)
      toast.success(t('已设为优先补全'))
      await loadData()
    },
    [workspace?.id, loadData]
  )

  const handleOpenUpgradeDialog = useCallback(() => {
    useTierStore.getState().openUpgradeDialog()
  }, [])

  const handleRecoverEnvItems = useCallback(
    async (ids?: number[]) => {
      if (workspace?.id == null) return
      setBusyAction(true)
      try {
        const res = await enqueueWorkspaceRecoveryItems(workspace.id, ids)
        if (res.success) {
          toast.success(t('已将 {count} 个文件加入分析队列补全内容', { count: res.queued ?? 0 }))
          await loadData()
        }
      } finally {
        setBusyAction(false)
      }
    },
    [workspace?.id, loadData]
  )

  const handleClearAllItems = useCallback(
    async (targetFileIds?: number[]) => {
      if (workspace?.id == null) return
      setBusyAction(true)
      try {
        let ids = targetFileIds
        if (!ids) {
          const idSet = new Set<number>()
          for (const v of videoItems) {
            if (v.workspaceFileId != null) idSet.add(v.workspaceFileId)
          }
          for (const e of envItems) {
            if (e.workspaceFileId != null) idSet.add(e.workspaceFileId)
          }
          ids = Array.from(idSet)
        }
        const res = await clearWorkspaceRecoveryItems(
          workspace.id,
          ids && ids.length > 0 ? ids : undefined
        )
        if (res.success) {
          toast.info(t('已清除待补列表'))
          if (!targetFileIds) {
            setVideoItems([])
            setEnvItems([])
          }
          await loadData()
          await refreshRuntimeContext()
        } else {
          toast.error(res.error || t('清除待补列表失败'))
        }
      } finally {
        setBusyAction(false)
      }
    },
    [workspace?.id, videoItems, envItems, loadData, refreshRuntimeContext]
  )

  const handleClearSingleVideo = useCallback(
    (workspaceFileId: number) => {
      void handleClearAllItems([workspaceFileId])
    },
    [handleClearAllItems]
  )

  const handleRecoverSingleEnv = useCallback(
    (workspaceFileId: number) => {
      void handleRecoverEnvItems([workspaceFileId])
    },
    [handleRecoverEnvItems]
  )

  const { totalFailedSlices, remainingSec } = useMemo(() => {
    let failed = 0
    let rem = 0
    for (const v of videoItems) {
      failed += v.failedSlices
      rem += Math.max(0, toSafeSec(v.targetDurationSec) - toSafeSec(v.completedDurationSec))
    }
    return { totalFailedSlices: failed, remainingSec: rem }
  }, [videoItems])

  const remainingRoundedSec = remainingSec > 0 ? Math.max(1, Math.round(remainingSec)) : 0
  const useSecondsForRemaining = remainingSec > 0 && remainingSec < 60
  const remainingMinutes = remainingSec > 0 ? Math.max(1, Math.round(remainingSec / 60)) : 0

  const avRemainingSec = toSafeSec(avSummary.remainingSec)
  const avRemainingRoundedSec = avRemainingSec > 0 ? Math.max(1, Math.round(avRemainingSec)) : 0
  const avUseSeconds = avRemainingSec > 0 && avRemainingSec < 60
  const avRemainingMinutes = avRemainingSec > 0 ? Math.max(1, Math.round(avRemainingSec / 60)) : 0

  const totalMissingCapabilities = useMemo(
    () => envItems.reduce((sum, e) => sum + buildMissingReasonChips(e.missingReasons).length, 0),
    [envItems]
  )
  const hasVideos = videoItems.length > 0
  const hasEnv = envItems.length > 0

  const videoRowData = useMemo<VideoRowContext>(
    () => ({
      items: videoItems,
      running: Boolean(videoBackfill?.running),
      currentFingerprint: videoBackfill?.current?.fileFingerprint,
      currentCompletedSlices: videoBackfill?.current?.completedSlices,
      currentProgressPct: videoBackfill?.current?.progressPct,
      isPro,
      busyAction,
      onOpenUpgradeDialog: handleOpenUpgradeDialog,
      onPrioritizeVideo: fp => void handlePrioritizeVideo(fp),
      onClearVideo: handleClearSingleVideo
    }),
    [
      videoItems,
      videoBackfill?.running,
      videoBackfill?.current?.fileFingerprint,
      videoBackfill?.current?.completedSlices,
      videoBackfill?.current?.progressPct,
      isPro,
      busyAction,
      handleOpenUpgradeDialog,
      handlePrioritizeVideo,
      handleClearSingleVideo
    ]
  )

  const envRowData = useMemo<EnvRowContext>(
    () => ({
      items: envItems,
      busyAction,
      onRecoverSingle: handleRecoverSingleEnv
    }),
    [envItems, busyAction, handleRecoverSingleEnv]
  )

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-5 gap-4">
      {/* 顶部全局运行状态通知条 */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-xs bg-[var(--surface-panel-header)] rounded-lg px-4 py-2.5 border border-[var(--surface-band-border)] min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <span className="font-medium text-foreground whitespace-nowrap">
            {t('空闲自动补全工作台')}
          </span>
          <span className="text-muted-foreground shrink-0">·</span>
          {videoBackfill?.running ? (
            <span className="text-cyan-600 dark:text-cyan-400 font-medium animate-pulse whitespace-nowrap">
              {t('正在后台补全')}
            </span>
          ) : mainQueueRunning || videoBackfill?.pauseReason === 'main_queue' ? (
            <span className="text-amber-600 dark:text-amber-400 font-medium whitespace-nowrap">
              {t('正在分析新文件，后台补全自动让路中')}
            </span>
          ) : videoBackfill?.pauseReason === 'visual_breaker' ? (
            <span className="text-amber-600 dark:text-amber-400 font-medium">
              {t('画面识别组件暂未就绪，后台补全已暂停')}
            </span>
          ) : videoBackfill?.userPaused ? (
            <span className="text-muted-foreground whitespace-nowrap">
              {t('已手动暂停后台补全')}
            </span>
          ) : (
            <span className="text-muted-foreground whitespace-nowrap">
              {hasVideos ? t('等待空闲补全') : t('暂无待补视频')}
            </span>
          )}
        </div>
        <div
          className="text-muted-foreground text-[11px] leading-relaxed min-w-0"
          title={t('空闲时自动逐段补全；导入新文件时自动暂停让路')}
        >
          {t('空闲时自动逐段补全；导入新文件时自动暂停让路')}
        </div>
      </div>

      {/* 方案 A 英雄卡片式三栏大号 Tab */}
      <Tabs
        value={activeTab}
        onValueChange={handleTabChange}
        className="w-full flex-1 min-h-0 flex flex-col gap-4"
      >
        <TabsList
          data-testid="pending-backfill-hero-grid"
          className="shrink-0 grid grid-cols-1 md:grid-cols-3 gap-4 mb-6 h-auto w-full bg-transparent p-0 border-0"
        >
          {/* 卡 1：长视频分段补全（普惠中性浅蓝徽标） */}
          <TabsTrigger
            value="videos"
            data-testid="pending-backfill-card-videos"
            className={cn(
              'h-auto w-full min-w-0 overflow-hidden whitespace-normal p-4 rounded-xl border flex flex-col items-start justify-start gap-3 text-left transition-all cursor-pointer',
              'border-border/70 hover:border-border/90 bg-card surface-elev-1',
              'data-[state=active]:border-primary data-[state=active]:bg-primary/5 data-[state=active]:ring-2 data-[state=active]:ring-primary/20 data-[state=active]:shadow-xs'
            )}
            onClick={() => handleTabChange('videos')}
          >
            <div className="w-full flex items-center justify-between gap-3 min-w-0">
              <span
                className="text-sm font-bold text-foreground flex items-center gap-2 min-w-0"
                title={t('长视频分段补全')}
              >
                <span className="text-base leading-none shrink-0">🎬</span>
                <span className="truncate">{t('长视频分段补全')}</span>
              </span>
              <span
                data-testid="videos-hero-neutral-badge"
                className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/30 shrink-0 whitespace-nowrap"
              >
                {t('分段补全')}
              </span>
            </div>
            <div className="w-full flex flex-wrap items-baseline gap-x-5 gap-y-1.5 mt-0.5">
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {videoItems.length}
                </span>
                <span className="text-xs text-muted-foreground">{t('部视频')}</span>
              </div>
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {useSecondsForRemaining ? remainingRoundedSec : remainingMinutes}
                </span>
                <span className="text-xs text-muted-foreground">
                  {useSecondsForRemaining ? t('秒待补') : t('分钟待补')}
                </span>
              </div>
            </div>
            <div
              className="w-full text-[11px] text-muted-foreground leading-relaxed line-clamp-2"
              title={t('自动逐段切片建立全文台词与画面索引')}
            >
              {t('自动逐段切片建立全文台词与画面索引')}
            </div>
          </TabsTrigger>

          {/* 卡 2：其它文件待补全 */}
          <TabsTrigger
            value="env"
            data-testid="pending-backfill-card-env"
            className={cn(
              'h-auto w-full min-w-0 overflow-hidden whitespace-normal p-4 rounded-xl border flex flex-col items-start justify-start gap-3 text-left transition-all cursor-pointer',
              'border-border/70 hover:border-border/90 bg-card surface-elev-1',
              'data-[state=active]:border-primary data-[state=active]:bg-primary/5 data-[state=active]:ring-2 data-[state=active]:ring-primary/20 data-[state=active]:shadow-xs'
            )}
            onClick={() => handleTabChange('env')}
          >
            <div className="w-full flex items-center justify-between gap-3 min-w-0">
              <span
                className="text-sm font-bold text-foreground flex items-center gap-2 min-w-0"
                title={t('其它文件待补全')}
              >
                <span className="text-base leading-none shrink-0">📑</span>
                <span className="truncate">{t('其它文件待补全')}</span>
              </span>
              <span
                title={t('能力恢复')}
                className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 border border-blue-500/30 shrink-0 whitespace-nowrap max-w-[42%] truncate"
              >
                {t('能力恢复')}
              </span>
            </div>
            <div className="w-full flex flex-wrap items-baseline gap-x-5 gap-y-1.5 mt-0.5">
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {envItems.length}
                </span>
                <span className="text-xs text-muted-foreground">{t('个文件')}</span>
              </div>
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {totalMissingCapabilities}
                </span>
                <span className="text-xs text-muted-foreground">{t('项能力缺口')}</span>
              </div>
            </div>
            <div
              className="w-full text-[11px] text-muted-foreground leading-relaxed line-clamp-2"
              title={t('文档正文、OCR文字或语音转录缺口')}
            >
              {t('文档正文、OCR文字或语音转录缺口')}
            </div>
          </TabsTrigger>

          {/* 卡 3：★ PRO 影音深度增强 */}
          <TabsTrigger
            value="av_enhance"
            data-testid="pending-backfill-card-av-enhance"
            className={cn(
              'h-auto w-full min-w-0 overflow-hidden whitespace-normal p-4 rounded-xl border flex flex-col items-start justify-start gap-3 text-left transition-all cursor-pointer',
              'border-border/70 hover:border-border/90 bg-card surface-elev-1',
              'data-[state=active]:border-primary data-[state=active]:bg-primary/5 data-[state=active]:ring-2 data-[state=active]:ring-primary/20 data-[state=active]:shadow-xs'
            )}
            onClick={() => handleTabChange('av_enhance')}
          >
            <div className="w-full flex items-center justify-between gap-3 min-w-0">
              <span
                className="text-sm font-bold text-foreground flex items-center gap-2 min-w-0"
                title={t('影音深度增强')}
              >
                <span className="text-base leading-none shrink-0">✨</span>
                <span className="truncate">{t('影音深度增强')}</span>
              </span>
              <span
                data-testid="av-enhance-hero-pro-badge"
                className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0 whitespace-nowrap"
              >
                {PRO_BADGE_TEXT}
              </span>
            </div>
            <div className="w-full flex flex-wrap items-baseline gap-x-5 gap-y-1.5 mt-0.5">
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {avSummary.pendingVideoCount}
                </span>
                <span className="text-xs text-muted-foreground">{t('部待增强')}</span>
              </div>
              <div className="flex items-baseline gap-1.5 min-w-0">
                <span className="text-2xl font-bold font-mono text-foreground shrink-0">
                  {avUseSeconds ? avRemainingRoundedSec : avRemainingMinutes}
                </span>
                <span className="text-xs text-muted-foreground">
                  {avUseSeconds ? t('秒待增强') : t('分钟待增强')}
                </span>
              </div>
            </div>
            <div
              className="w-full text-[11px] text-muted-foreground leading-relaxed line-clamp-2"
              title={t('音画联合语义检索与原生视频深度理解')}
            >
              {t('音画联合语义检索与原生视频深度理解')}
            </div>
          </TabsTrigger>
        </TabsList>

          {/* 选项卡内容 1：长视频 */}
          <TabsContent
            value="videos"
            forceMount
            data-testid="pending-backfill-videos-tab"
            className={cn(
              'flex-1 min-h-0 flex flex-col gap-3 mt-0 focus-visible:outline-none',
              activeTab !== 'videos' && 'hidden'
            )}
          >
            {hasVideos ? (
              <div
                className="flex-1 min-h-0 flex flex-col gap-3"
                data-testid="pending-backfill-video-section"
              >
                {/* 视频操作控制栏 */}
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 bg-[var(--surface-panel-header)] p-3 rounded-lg border border-[var(--surface-band-border)]">
                  <div>
                    <div className="text-xs font-semibold text-foreground">
                      {t('待补全长视频清单')}
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {t('支持优先补全单部视频，或一键重试失败片段')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {!isPro ? (
                      <Button
                        type="button"
                        size="sm"
                        className="bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white font-semibold shadow-xs"
                        onClick={handleOpenUpgradeDialog}
                      >
                        {t('👑 升级 Pro 立即补全')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant={canStartBackfill ? 'default' : 'outline'}
                        disabled={busyAction}
                        onClick={() => void handleToggleBackfill()}
                      >
                        {canStartBackfill ? t('立即补全全部长视频') : t('暂停后台补全')}
                      </Button>
                    )}
                    {isPro && totalFailedSlices > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busyAction}
                        onClick={() => void handleRetryAllFailed()}
                      >
                        {t('重试全部失败片段')} ({totalFailedSlices})
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busyAction}
                      onClick={() => void handleClearAllItems()}
                    >
                      {t('清除待补列表')}
                    </Button>
                  </div>
                </div>

                {/* 免费用户 Pro 权益升级横幅（对齐 UI 定稿 pending-backfill-redesign.html） */}
                {!isPro && (
                  <div
                    data-testid="pending-backfill-free-upgrade-banner"
                    className="shrink-0 rounded-xl border border-amber-500/40 bg-gradient-to-r from-amber-500/15 via-orange-500/5 to-transparent p-4 flex items-center justify-between gap-3 flex-wrap"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-8 h-8 rounded-xl bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center text-base shrink-0 font-bold shadow-xs">
                        👑
                      </div>
                      <div className="text-xs leading-relaxed">
                        <div className="font-bold text-amber-800 dark:text-amber-200 text-sm">
                          {t('免费版已为您完成每个视频前 60%（最长 5 分钟）的画面分析与检索')}
                        </div>
                        <div className="text-muted-foreground mt-0.5">
                          {useSecondsForRemaining
                            ? t(
                                '升级 Pro 可自动补齐剩余 {seconds} 秒画面（无需重头分析），支持整片任意画面秒级检索。',
                                { seconds: remainingRoundedSec }
                              )
                            : t(
                                '升级 Pro 可自动补齐剩余 {minutes} 分钟全量画面（无需重头分析），支持最长 3 小时整部视频任意画面找图。',
                                { minutes: remainingMinutes }
                              )}
                        </div>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 shadow-sm shrink-0"
                      onClick={handleOpenUpgradeDialog}
                    >
                      {t('立即升级 Pro 解锁 →')}
                    </Button>
                  </div>
                )}

                {/* 视频待补全连续列表容器（单卡收口，消除逐行卡片割裂感） */}
                <div className="flex-1 min-h-0 flex flex-col rounded-xl border border-[var(--surface-band-border)] bg-card surface-elev-1 overflow-hidden">
                  <VirtualList
                    data-testid="pending-backfill-video-virtual-list"
                    className="flex-1 min-h-0"
                    defaultHeight={DEFAULT_VIRTUAL_LIST_HEIGHT}
                    rowCount={videoItems.length}
                    rowHeight={VIDEO_ROW_HEIGHT}
                    overscanCount={5}
                    rowData={videoRowData}
                    rowComponent={VideoBackfillVirtualRow}
                  />
                </div>
              </div>
            ) : (
              <div
                data-testid="pending-backfill-video-empty"
                className="rounded-xl border border-dashed border-border/80 p-8 text-center space-y-1 bg-card"
              >
                <div className="text-xs font-semibold text-foreground">
                  {t('当前目录暂无待续跑的长视频片段。')}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t('导入视频后，未完成全片分析的剩余画面会自动在此排队等待补齐。')}
                </p>
              </div>
            )}
          </TabsContent>

          {/* 选项卡内容 2：其它待补全文件 */}
          <TabsContent
            value="env"
            forceMount
            data-testid="pending-backfill-env-tab"
            className={cn(
              'flex-1 min-h-0 flex flex-col gap-3 mt-0 focus-visible:outline-none',
              activeTab !== 'env' && 'hidden'
            )}
          >
            {hasEnv ? (
              <div
                className="flex-1 min-h-0 flex flex-col gap-3"
                data-testid="pending-backfill-env-section"
              >
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 bg-[var(--surface-panel-header)] p-3 rounded-lg border border-[var(--surface-band-border)]">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-foreground">
                      {t('其它待补全文件（能力恢复）')}
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                      {t('补齐图片文字识别、文档封面或语音转文字后，将自动重新整理标签与描述。')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={busyAction}
                      onClick={() =>
                        void handleRecoverEnvItems(envItems.map(i => i.workspaceFileId))
                      }
                    >
                      {t('立即补全全部')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busyAction}
                      onClick={() => void handleClearAllItems()}
                    >
                      {t('清除待补列表')}
                    </Button>
                  </div>
                </div>

                {/* 其它文件待补全连续列表容器（单卡收口，消除逐行卡片割裂感） */}
                <div className="flex-1 min-h-0 flex flex-col rounded-xl border border-[var(--surface-band-border)] bg-card surface-elev-1 overflow-hidden">
                  <VirtualList
                    data-testid="pending-backfill-env-virtual-list"
                    className="flex-1 min-h-0"
                    defaultHeight={DEFAULT_VIRTUAL_LIST_HEIGHT}
                    rowCount={envItems.length}
                    rowHeight={ENV_ROW_HEIGHT}
                    overscanCount={5}
                    rowData={envRowData}
                    rowComponent={EnvRecoveryVirtualRow}
                  />
                </div>
              </div>
            ) : (
              <div
                data-testid="pending-backfill-env-empty"
                className="rounded-xl border border-dashed border-border/80 p-8 text-center space-y-1 bg-card"
              >
                <div className="text-xs font-semibold text-foreground">
                  {t('当前目录暂无其它环境恢复或缺失正文/OCR/转录的待补文件。')}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t(
                    '若环境恢复（如补全模型、安装依赖组件）后发现缺口，会自动在此列出以便一键补齐。'
                  )}
                </p>
              </div>
            )}
          </TabsContent>
          {/* 选项卡内容 3：★ PRO 影音深度增强 */}
          <TabsContent
            value="av_enhance"
            forceMount
            data-testid="pending-backfill-av-enhance-tab"
            className={cn(
              'flex-1 min-h-0 flex flex-col gap-3 mt-0 focus-visible:outline-none',
              activeTab !== 'av_enhance' && 'hidden'
            )}
          >
            <AvEnhancePanel
              workspace={workspace}
              isActive={isActive}
              isPro={isPro}
              tierReady={tierReady}
              onOpenUpgradeDialog={handleOpenUpgradeDialog}
              onSummaryChange={setAvSummary}
            />
          </TabsContent>
        </Tabs>

      {/* 双区全空态（仅当用户未切至影音深度增强且无待补项时提供补充提示） */}
      {!loading && !hasVideos && !hasEnv && activeTab !== 'av_enhance' && (
        <div
          data-testid="pending-backfill-empty"
          className="rounded-xl border border-dashed border-border p-10 text-center space-y-1.5 hidden"
        >
          <div className="text-sm font-semibold text-foreground">
            {t('当前目录所有文件均已按设定标准分析完成，暂无待补全文件。')}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('导入视频后，未完成全片分析的剩余画面会自动出现在这里并在空闲时补齐。')}
          </p>
        </div>
      )}
    </div>
  )
}
