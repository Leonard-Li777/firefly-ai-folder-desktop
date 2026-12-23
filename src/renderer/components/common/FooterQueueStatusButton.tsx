import React, { useEffect, useRef, useState } from 'react'
import { parseWorkspaceConfig, type WorkspaceDirectory } from '@firefly/types'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { useAnalysisQueueStore } from '@/renderer/stores/analysis-queue-store'
import { useVirtualDirectoryStore } from '@/renderer/stores/virtual-directory-store'
import { useAnalyzedDirectoryStore } from '@/renderer/stores/analyzed-directory-store'
import { getStageLabel } from '@/renderer/components/analysis/AnalysisQueueContent'
import { LogCategory, logger, resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { PersistentTooltip, useSafePathname, useTooltipDismissed } from './PersistentTooltip'
import { ONBOARDING_BADGES } from '@/renderer/constants/onboarding-badges'

/** Footer 分析队列状态按钮 DOM 锚点属性（供分栏开关飞入/飞出动画定位） */
export const FOOTER_QUEUE_ANCHOR_ATTR = 'footer-queue-status'
export const FOOTER_QUEUE_ANCHOR_SELECTOR = `[data-queue-anchor="${FOOTER_QUEUE_ANCHOR_ATTR}"]`
export const QUEUE_ANCHOR_PULSE_EVENT = 'firefly:queue-anchor-pulse'

export function dispatchQueueAnchorPulse(direction: 'open' | 'close'): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<{ direction: 'open' | 'close' }>(QUEUE_ANCHOR_PULSE_EVENT, {
      detail: { direction }
    })
  )
}

/**
 * stage2 进度条目标值：非简单模式下，把视频切片完成比例（done/total）线性映射进
 * 进度条的 [0.01, 0.25] 区间，使 Footer 在长视频 stage2 内部随切片平滑推进，
 * 而非卡死在阶段起始的固定值；无切片信息时回退到阶段起始值。
 * 背景：stage2 耗时是其它 stage 的数倍，切片多时原来一直停在 0.25 不动。
 */
export function stage2BarTarget(isSimpleMode: boolean, done?: number, total?: number): number {
  if (isSimpleMode) return 0.98
  const min = 0.01
  const max = 0.25
  if (typeof done !== 'number' || typeof total !== 'number' || total <= 0 || done <= 0) {
    return min
  }
  const ratio = Math.max(0, Math.min(1, done / total))
  return min + (max - min) * ratio
}

export interface FooterAnalyzingItem {
  id: number
  progress?: number
  name: string
  smartName?: string
  workspaceId?: number
  stage: number
  videoCompletedSlices?: number
  videoTotalSlices?: number
}

export interface FooterAvEnhanceProgress {
  running: boolean
  workspaceId?: string
  currentWave?: 'stage2' | 'stage3'
  pendingCount: number
  current: {
    workspaceId: string
    fileFingerprint: string
    fileName: string
    smartName?: string
    stage: 'stage2' | 'stage3'
    completedChunks: number
    totalChunks: number
    progressPct: number
  } | null
}

export interface FooterQueueStatusButtonProps {
  analyzing: FooterAnalyzingItem | null
  waiting: number
  isPaused: boolean
  isQueueRunning?: boolean
  lifecyclePhase?: string
  warmupHintCode?: string | null
  videoBackfill?: {
    running?: boolean
    userPaused?: boolean
    pauseReason?: 'user' | 'visual_breaker' | 'main_queue'
    pendingVideoCount?: number
    current?: {
      fileFingerprint?: string
      workspaceId?: number
      workspaceName?: string
      fileName: string
      completedSlices: number
      targetSlices: number
      progressPct: number
    }
  } | null
  avEnhance?: FooterAvEnhanceProgress | null
  runningWorkspace: WorkspaceDirectory | null
  currentWorkspaceDirectory: WorkspaceDirectory | null
  workspaceDirectories: WorkspaceDirectory[]
  globalAnalysisMode?: string
  resolveEffectiveAnalysisMode: (
    workspaceConfigRaw?: Parameters<typeof parseWorkspaceConfig>[0]
  ) => string
  onToggleQueue: () => void
}

/**
 * Footer 右侧分析队列状态与实时进度条按钮子组件
 *
 * 独立托管队列进度动画（animScale / 800ms 完成态滞留）、后台长视频切片补全进度条，
 * 以及点击自动跳转至正在分析的工作区并展开队列抽屉。
 */
export function FooterQueueStatusButton({
  analyzing,
  waiting,
  isPaused,
  isQueueRunning = false,
  lifecyclePhase,
  warmupHintCode,
  videoBackfill,
  avEnhance,
  runningWorkspace,
  currentWorkspaceDirectory,
  workspaceDirectories,
  globalAnalysisMode,
  resolveEffectiveAnalysisMode,
  onToggleQueue
}: FooterQueueStatusButtonProps) {
  const { t } = useVoerkaI18n(i18nScope)
  const isQueueAnalyzing = analyzing !== null
  const queueViewMode = useAnalysisQueueStore(s => s.viewMode)
  const isQueueSplitOpen = useAnalysisQueueStore(s => s.isSplitOpen)
  const isQueueModalOpen = useAnalysisQueueStore(s => s.showModal)
  const isQueuePanelExpanded = (queueViewMode === 'split' && isQueueSplitOpen) || isQueueModalOpen
  const isQueueCloseDismissed = useTooltipDismissed(ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.id)
  const pathname = useSafePathname()
  const showQueueFooterOnboardingBadge =
    pathname === '/analyzed-directory' && isQueueCloseDismissed && !isQueuePanelExpanded

  const [displayedProgress, setDisplayedProgress] = useState(0)
  const [animScale, setAnimScale] = useState(0)
  const [enableTransition, setEnableTransition] = useState(true)
  const [anchorPulse, setAnchorPulse] = useState<'open' | 'close' | null>(null)
  const [displayItem, setDisplayItem] = useState<{
    id: number
    name: string
    workspaceName?: string
    workspaceId?: number
    stage?: number
  } | null>(null)

  const [avEnhanceScale, setAvEnhanceScale] = useState(0)
  const [avEnhanceTransition, setAvEnhanceTransition] = useState(true)
  const lastAvEnhanceKeyRef = useRef<string | null>(null)
  const lastAvEnhanceScaleRef = useRef<number>(0)

  const [backfillScale, setBackfillScale] = useState(0)
  const [backfillTransition, setBackfillTransition] = useState(true)
  const lastBackfillFpRef = useRef<string | null>(null)
  const lastBackfillScaleRef = useRef<number>(0)

  const lastIdRef = useRef<number | null>(null)
  const closeSeqRef = useRef(0)

  // 监听队列面板飞入/飞出事件，对 Footer 按钮触发一次引导性高亮脉冲
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handlePulse = (event: Event) => {
      const direction = (event as CustomEvent<{ direction?: 'open' | 'close' }>).detail?.direction
      setAnchorPulse(direction === 'open' ? 'open' : 'close')
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        setAnchorPulse(null)
        timer = null
      }, 650)
    }
    window.addEventListener(QUEUE_ANCHOR_PULSE_EVENT, handlePulse)
    return () => {
      window.removeEventListener(QUEUE_ANCHOR_PULSE_EVENT, handlePulse)
      if (timer) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (isPaused) {
      // 队列已暂停：立即清理展示状态与进度条，不走 100% 完成过渡动画
      if (lastIdRef.current !== null || displayItem !== null) {
        lastIdRef.current = null
        setDisplayItem(null)
        setEnableTransition(false)
        setDisplayedProgress(0)
        setAnimScale(0)
      }
      return
    }
    if (analyzing) {
      const progress = analyzing.progress || 0
      const isNewItem = analyzing.id !== lastIdRef.current
      setDisplayedProgress(progress)

      if (isNewItem) {
        lastIdRef.current = analyzing.id
        setDisplayItem({
          id: analyzing.id,
          name: analyzing.name,
          workspaceName: runningWorkspace?.name,
          workspaceId: analyzing.workspaceId,
          stage: analyzing.stage
        })

        // 新文件进入：先瞬时设置该阶段的物理起始点（禁用过渡，消除上个文件的100%残影）
        // 使用当前正在分析的工作区有效模式，消除全局 config.analysisMode 旁路
        const mode = resolveEffectiveAnalysisMode(runningWorkspace?.workspace_config)
        const isSimpleMode = mode === 'simple' || mode === 'sample'
        const isQuickMode = mode === 'quick_name'

        const initialScale =
          analyzing.stage === 4
            ? isQuickMode
              ? 0.25
              : 0.55
            : analyzing.stage === 3
              ? isQuickMode
                ? 0.25
                : 0.2
              : analyzing.stage === 2
                ? 0.01
                : 0
        setEnableTransition(false)
        setAnimScale(initialScale)

        // 下一微任务开启缓动，向阶段目标平滑逼近
        const rAF = requestAnimationFrame(() => {
          setEnableTransition(true)
          const target =
            analyzing.stage === 4
              ? 0.94
              : analyzing.stage === 3
                ? isQuickMode
                  ? 0.94
                  : 0.55
                : analyzing.stage === 2
                  ? stage2BarTarget(
                      isSimpleMode,
                      analyzing.videoCompletedSlices,
                      analyzing.videoTotalSlices
                    )
                  : 0.01
          setAnimScale(target)
        })
        return () => cancelAnimationFrame(rAF)
      } else {
        if (
          displayItem &&
          (displayItem.stage !== analyzing.stage ||
            (runningWorkspace?.name && !displayItem.workspaceName))
        ) {
          setDisplayItem(prev =>
            prev
              ? {
                  ...prev,
                  stage: analyzing.stage,
                  workspaceName: runningWorkspace?.name || prev.workspaceName
                }
              : null
          )
        }

        // 同一文件的阶段推进
        setEnableTransition(true)
        const mode = globalAnalysisMode
        const isSimpleMode = mode === 'simple' || mode === 'sample'
        const isQuickMode = mode === 'quick_name'

        if (analyzing.stage === 4) {
          setAnimScale(0.94)
        } else if (analyzing.stage === 3) {
          setAnimScale(isQuickMode ? 0.94 : 0.55)
        } else if (analyzing.stage === 2) {
          // 视频切片进度映射进 stage2 区间，使 Footer 随切片平滑推进而非卡死在 0.25
          setAnimScale(
            stage2BarTarget(
              isSimpleMode,
              analyzing.videoCompletedSlices,
              analyzing.videoTotalSlices
            )
          )
        } else {
          setAnimScale(0.01)
        }
      }
    } else if (lastIdRef.current !== null) {
      // 任务在后端已结束，显示 100% 并在短暂展示后彻底清空
      setDisplayedProgress(100)
      setEnableTransition(true)
      setAnimScale(1)
      const timer = setTimeout(() => {
        const currentSnap = useAnalysisQueueStore.getState().snapshot
        const currentAnalyzing =
          currentSnap.currentAnalyzingItem &&
          currentSnap.currentAnalyzingItem.status === 'analyzing'
            ? currentSnap.currentAnalyzingItem
            : null
        if (
          currentSnap.status === 'paused' ||
          (!currentAnalyzing && !currentSnap.items.find(i => i.status === 'analyzing'))
        ) {
          setDisplayItem(null)
          lastIdRef.current = null
          setDisplayedProgress(0)
          setAnimScale(0)
        }
      }, 800)
      return () => clearTimeout(timer)
    }
  }, [
    isPaused,
    analyzing?.progress,
    analyzing?.id,
    analyzing?.stage,
    // 视频切片进度变化需触发重算，让 Footer 在 stage2 内部随切片平滑推进（而非卡死在阶段起始值）
    analyzing?.videoCompletedSlices,
    analyzing?.videoTotalSlices,
    analyzing === null,
    runningWorkspace?.name
  ])

  // 主队列已暂停时忽略残留 displayItem / analyzing，确保后台视频补全可正常接管展示与点击跳转；
  // 运行态下需等主队列 displayItem（含 800ms 完成态滞留）与 analyzing 均为空时再切入后台视频补全态，
  // 使用独立 backfillScale + 0.4s 缓动，避免与主队列 animScale / 800ms 定时器冲突闪烁。
  const activeDisplayItem = isPaused ? undefined : displayItem
  const activeAnalyzing = isPaused ? undefined : analyzing
  const activeQueueRunning = !isPaused && isQueueRunning
  const backfillCurrent =
    !activeDisplayItem &&
    !activeAnalyzing &&
    !activeQueueRunning &&
    videoBackfill?.running &&
    videoBackfill.current
      ? videoBackfill.current
      : undefined
  const backfillWorkspaceName =
    backfillCurrent?.workspaceName ||
    (backfillCurrent?.workspaceId != null
      ? workspaceDirectories.find(w => String(w.id) === String(backfillCurrent.workspaceId))?.name
      : undefined)
  const backfillTargetScale = backfillCurrent
    ? backfillCurrent.targetSlices > 0
      ? Math.max(0.01, Math.min(0.98, backfillCurrent.progressPct / 100))
      : 0.01
    : 0

  useEffect(() => {
    if (!backfillCurrent) {
      if (lastBackfillFpRef.current !== null || lastBackfillScaleRef.current !== 0) {
        lastBackfillFpRef.current = null
        lastBackfillScaleRef.current = 0
        setBackfillTransition(false)
        setBackfillScale(0)
      }
      return
    }
    const backfillKey = backfillCurrent.fileFingerprint ?? backfillCurrent.fileName
    const isSameFile = lastBackfillFpRef.current === backfillKey
    if (isSameFile) {
      const next = Math.max(lastBackfillScaleRef.current, backfillTargetScale)
      lastBackfillScaleRef.current = next
      setBackfillTransition(true)
      setBackfillScale(next)
      return
    }
    lastBackfillFpRef.current = backfillKey
    lastBackfillScaleRef.current = backfillTargetScale
    setBackfillTransition(false)
    setBackfillScale(backfillTargetScale)
    const rAF = requestAnimationFrame(() => setBackfillTransition(true))
    return () => cancelAnimationFrame(rAF)
  }, [
    backfillCurrent?.fileFingerprint,
    backfillCurrent?.fileName,
    backfillTargetScale,
    Boolean(backfillCurrent)
  ])

  const avEnhanceActive =
    !activeDisplayItem &&
    !activeAnalyzing &&
    !activeQueueRunning &&
    !backfillCurrent &&
    Boolean(avEnhance?.running)
  const avEnhanceCurrent = avEnhanceActive ? (avEnhance?.current ?? undefined) : undefined
  const avEnhanceStage: 'stage2' | 'stage3' =
    avEnhanceCurrent?.stage ?? avEnhance?.currentWave ?? 'stage2'
  const isAvStage2 = avEnhanceStage === 'stage3'
  const avEnhanceWorkspaceIdRaw = avEnhanceCurrent?.workspaceId ?? avEnhance?.workspaceId
  const avEnhanceWorkspaceName =
    avEnhanceWorkspaceIdRaw != null
      ? workspaceDirectories.find(w => String(w.id) === String(avEnhanceWorkspaceIdRaw))?.name
      : undefined
  const avEnhanceTargetScale = avEnhanceCurrent
    ? Math.max(0.05, Math.min(0.98, avEnhanceCurrent.progressPct / 100))
    : avEnhanceActive
      ? 0.05
      : 0

  // 音画增强进度条平滑防抖：
  // 1) 同文件同阶段单调不回退；
  // 2) 切片切换间隙 current 短暂为 null 时保持当前进度，绝不闪退回 0.05 从头来；
  // 3) 切换至新文件时先关闭过渡一帧落位再恢复缓动，消除倒退回弹感。
  useEffect(() => {
    if (!avEnhanceActive) {
      if (lastAvEnhanceKeyRef.current !== null || lastAvEnhanceScaleRef.current !== 0) {
        lastAvEnhanceKeyRef.current = null
        lastAvEnhanceScaleRef.current = 0
        setAvEnhanceTransition(false)
        setAvEnhanceScale(0)
      }
      return
    }
    if (!avEnhanceCurrent) {
      // 切片间隙保持既有位置；仅首次尚未收到任何任务时落在 0.05
      if (lastAvEnhanceScaleRef.current === 0) {
        lastAvEnhanceScaleRef.current = 0.05
        setAvEnhanceTransition(true)
        setAvEnhanceScale(0.05)
      }
      return
    }
    const nextKey = `${avEnhanceCurrent.fileFingerprint}:${avEnhanceCurrent.stage}`
    const isSameTask = lastAvEnhanceKeyRef.current === nextKey
    if (isSameTask) {
      const next = Math.max(lastAvEnhanceScaleRef.current, avEnhanceTargetScale)
      lastAvEnhanceScaleRef.current = next
      setAvEnhanceTransition(true)
      setAvEnhanceScale(next)
      return
    }
    const prevScale = lastAvEnhanceScaleRef.current
    lastAvEnhanceKeyRef.current = nextKey
    lastAvEnhanceScaleRef.current = avEnhanceTargetScale
    if (prevScale > avEnhanceTargetScale) {
      setAvEnhanceTransition(false)
      setAvEnhanceScale(avEnhanceTargetScale)
      const rAF = requestAnimationFrame(() => setAvEnhanceTransition(true))
      return () => cancelAnimationFrame(rAF)
    }
    setAvEnhanceTransition(true)
    setAvEnhanceScale(avEnhanceTargetScale)
  }, [
    avEnhanceActive,
    avEnhanceCurrent?.fileFingerprint,
    avEnhanceCurrent?.stage,
    avEnhanceTargetScale
  ])

  const resolveRunningFileName = (
    ws: WorkspaceDirectory | null | undefined,
    realName: string,
    smartName?: string
  ): string => {
    const cleanReal = (realName || '').trim()
    const cleanSmart = (smartName || '').trim()
    if (!cleanSmart) return cleanReal
    let swap = false
    try {
      swap = resolveWorkspaceSwapFileNameDisplay(ws?.workspace_config)
    } catch {
      swap = false
    }
    return swap ? cleanReal || cleanSmart : cleanSmart || cleanReal
  }

  const closeAnalysisQueue = () => {
    const state = useAnalysisQueueStore.getState?.()
    // 关闭内嵌模式（底部分栏面板与弹窗）
    state?.setIsSplitOpen?.(false)
    state?.setShowModal?.(false)
    state?.setIsSplitMinimized?.(false)
    // 关闭独立窗口模式
    if (
      typeof window !== 'undefined' &&
      typeof window.electronAPI?.closeQueueWindow === 'function'
    ) {
      void Promise.resolve(window.electronAPI.closeQueueWindow()).catch(err => {
        logger.warn(LogCategory.RENDERER, '分析队列按钮：关闭独立分析队列窗口失败', err)
      })
    }
  }

  const runOpenAndLocate = (
    openAndLocate: (
      payload: Parameters<
        ReturnType<typeof useAnalysisQueueStore.getState>['openAndLocateQueue']
      >[0]
    ) => Promise<void> | void,
    payload: Parameters<ReturnType<typeof useAnalysisQueueStore.getState>['openAndLocateQueue']>[0],
    onError: (err: unknown) => void
  ) => {
    const closeSeqAtClick = closeSeqRef.current
    void Promise.resolve(openAndLocate(payload))
      .then(() => {
        // 若单击触发的异步打开/定位 IPC 在双击关闭之后才完成，重新执行关闭以防队列被重新拉起
        if (closeSeqRef.current > closeSeqAtClick) {
          closeAnalysisQueue()
        }
      })
      .catch(onError)
  }

  const handleQueueButtonDoubleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    closeSeqRef.current += 1
    closeAnalysisQueue()
  }

  const handleQueueButtonClick = async (event?: React.MouseEvent<HTMLButtonElement>) => {
    // 浏览器双击会触发 click(detail=1) -> click(detail=2) -> dblclick，忽略第 2 次 click
    if (event && event.detail > 1) {
      return
    }
    if (avEnhanceActive) {
      const rawId = avEnhanceWorkspaceIdRaw
      const parsedWsId = rawId != null ? Number(rawId) : NaN
      const validWsId = Number.isFinite(parsedWsId) && parsedWsId > 0 ? parsedWsId : undefined
      const openAndLocate = useAnalysisQueueStore.getState()?.openAndLocateQueue
      if (typeof openAndLocate === 'function') {
        runOpenAndLocate(
          openAndLocate,
          {
            tab: 'av',
            avStage: avEnhanceStage,
            workspaceId: validWsId,
            fileFingerprint: avEnhanceCurrent?.fileFingerprint,
            highlight: true
          },
          err => {
            logger.warn(LogCategory.RENDERER, '分析队列按钮：定位影音增强页签失败', err)
          }
        )
        return
      }
      onToggleQueue()
      return
    }
    try {
      if (activeDisplayItem) {
        const parsedWsId =
          activeDisplayItem.workspaceId != null ? Number(activeDisplayItem.workspaceId) : NaN
        const validWsId = Number.isFinite(parsedWsId) && parsedWsId > 0 ? parsedWsId : undefined
        const openAndLocate = useAnalysisQueueStore.getState()?.openAndLocateQueue
        if (typeof openAndLocate === 'function') {
          runOpenAndLocate(
            openAndLocate,
            {
              tab: 'main',
              workspaceId: validWsId,
              itemId: activeDisplayItem.id,
              highlight: true
            },
            err => {
              logger.warn(LogCategory.RENDERER, '分析队列按钮：定位主队列分析项失败', err)
            }
          )
          return
        }
      }
      if (backfillCurrent) {
        const parsedWsId =
          backfillCurrent.workspaceId != null ? Number(backfillCurrent.workspaceId) : NaN
        const validWsId = Number.isFinite(parsedWsId) && parsedWsId > 0 ? parsedWsId : undefined
        const openAndLocate = useAnalysisQueueStore.getState()?.openAndLocateQueue
        if (typeof openAndLocate === 'function') {
          runOpenAndLocate(
            openAndLocate,
            {
              tab: 'videos',
              workspaceId: validWsId,
              fileFingerprint: backfillCurrent.fileFingerprint,
              highlight: true
            },
            err => {
              logger.warn(LogCategory.RENDERER, '分析队列按钮：定位视频补全页签失败', err)
            }
          )
          return
        }
      }
    } catch (e) {
      logger.error(LogCategory.RENDERER, '分析队列按钮：定位工作区失败', e)
    }
    onToggleQueue()
  }

  const displayedMainFileName = displayItem
    ? resolveRunningFileName(
        runningWorkspace ||
          (displayItem.workspaceId != null
            ? workspaceDirectories.find(w => String(w.id) === String(displayItem.workspaceId))
            : null),
        displayItem.name,
        analyzing?.id === displayItem.id ? analyzing?.smartName : undefined
      )
    : ''
  const displayedBackfillFileName = backfillCurrent
    ? resolveRunningFileName(
        backfillCurrent.workspaceId != null
          ? workspaceDirectories.find(w => String(w.id) === String(backfillCurrent.workspaceId))
          : null,
        backfillCurrent.fileName,
        (backfillCurrent as { smartName?: string }).smartName
      )
    : ''
  const displayedAvFileName = avEnhanceCurrent
    ? resolveRunningFileName(
        avEnhanceWorkspaceIdRaw != null
          ? workspaceDirectories.find(w => String(w.id) === String(avEnhanceWorkspaceIdRaw))
          : null,
        avEnhanceCurrent.fileName,
        avEnhanceCurrent.smartName
      )
    : ''

  const queueTooltip =
    !isPaused && displayItem
      ? t('查看分析队列 - 当前: {ws}{name}', {
          ws: displayItem.workspaceName ? `【${displayItem.workspaceName}】` : '',
          name: displayItem.name
        })
      : backfillCurrent
        ? `${t('视频分析：已完成 {done}/{total} 个片段', {
            done: backfillCurrent.completedSlices,
            total: backfillCurrent.targetSlices
          })} · ${t('导入新文件会自动暂停让路')}`
        : avEnhanceCurrent
          ? `${
              avEnhanceCurrent.stage === 'stage3' ? t('视频理解') : t('音画增强')
            }: ${avEnhanceWorkspaceName ? `【${avEnhanceWorkspaceName}】` : ''}${avEnhanceCurrent.fileName} (${avEnhanceCurrent.completedChunks}/${avEnhanceCurrent.totalChunks})`
          : avEnhanceActive
            ? t('音画增强中')
            : t('查看分析队列 - {count} 个文件等待中', { count: waiting })

  return (
    <PersistentTooltip
      mode="badge"
      id={ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.id}
      step={ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.step}
      position={ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.position}
      zIndexClassName={ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.zIndexClassName}
      visible={showQueueFooterOnboardingBadge}
    >
      <button
        data-queue-anchor={FOOTER_QUEUE_ANCHOR_ATTR}
        data-anchor-pulse={anchorPulse ?? undefined}
        className={`relative overflow-hidden rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer transition-all duration-300 border shadow-xs flex items-center group ${
          anchorPulse
            ? 'border-primary/70 bg-primary/15 dark:bg-primary/20 ring-2 ring-primary/60 scale-[1.04] shadow-[0_0_14px_rgba(59,130,246,0.35)]'
            : 'border-border/60 bg-muted/30 hover:bg-muted/60 hover:border-primary/40 dark:border-border/40 dark:bg-card/40 dark:hover:bg-muted/40'
        }`}
        onClick={handleQueueButtonClick}
        onDoubleClick={handleQueueButtonDoubleClick}
        title={`${queueTooltip} · ${t('双击关闭队列')}`}
      >
        {/* 背景进度条层：主队列自适应进度条 / 独立视频补全进度条（互不干扰） */}
        {!isPaused && displayItem ? (
          <div
            className="absolute inset-0 rounded-lg pointer-events-none overflow-hidden ph-no-capture"
            style={{
              transform: `scaleX(${animScale})`,
              transformOrigin: 'left',
              transition: !enableTransition
                ? 'none'
                : displayedProgress >= 100
                  ? 'transform 0.35s cubic-bezier(0.2, 0.8, 0.2, 1)'
                  : displayItem.stage === 1
                    ? 'transform 0.15s ease-out'
                    : displayItem.stage === 2
                      ? globalAnalysisMode === 'simple' || globalAnalysisMode === 'sample'
                        ? 'transform 3.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
                        : 'transform 5.0s cubic-bezier(0.05, 0.7, 0.15, 1)'
                      : displayItem.stage === 3
                        ? 'transform 3.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
                        : 'transform 5.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
            }}
          >
            {/* 进度底色：自适应明暗的双色渐变 */}
            <div className="absolute inset-0 bg-gradient-to-r from-blue-500/15 via-sky-500/20 to-blue-600/20 dark:from-blue-600/25 dark:via-indigo-500/30 dark:to-sky-400/30" />

            {/* AI 思考中流光扫描动效 */}
            <div
              className="absolute inset-0 pointer-events-none opacity-70 dark:opacity-80"
              style={{
                background:
                  'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(186,230,253,0.3) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)',
                backgroundSize: '800px 100%',
                animation: 'shimmer 2.4s infinite ease-in-out'
              }}
            />

            {/* 头部先导光标线 */}
            <div className="absolute top-0 right-0 bottom-0 w-[2px] bg-gradient-to-b from-sky-400/50 via-sky-400/90 to-sky-400/50 dark:from-sky-300/60 dark:via-white/90 dark:to-sky-300/60 shadow-[0_0_6px_rgba(56,189,248,0.5)]" />
          </div>
        ) : backfillCurrent ? (
          <div
            data-testid="footer-video-backfill-bar"
            className="absolute inset-0 rounded-lg pointer-events-none overflow-hidden ph-no-capture"
            style={{
              transform: `scaleX(${backfillScale})`,
              transformOrigin: 'left',
              transition: backfillTransition
                ? 'transform 0.45s cubic-bezier(0.22, 1, 0.36, 1)'
                : 'none'
            }}
          >
            <div className="absolute inset-0 bg-gradient-to-r from-cyan-500/15 via-sky-500/20 to-cyan-600/20 dark:from-cyan-600/25 dark:via-sky-500/30 dark:to-cyan-400/30" />
            <div
              className="absolute inset-0 pointer-events-none opacity-70 dark:opacity-80"
              style={{
                background:
                  'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(165,243,252,0.3) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)',
                backgroundSize: '800px 100%',
                animation: 'shimmer 2.4s infinite ease-in-out'
              }}
            />
            <div className="absolute top-0 right-0 bottom-0 w-[2px] bg-gradient-to-b from-cyan-400/50 via-cyan-400/90 to-cyan-400/50" />
          </div>
        ) : avEnhanceActive ? (
          <div
            data-testid="footer-av-enhance-bar"
            data-stage={avEnhanceStage}
            className="absolute inset-0 rounded-lg pointer-events-none overflow-hidden ph-no-capture"
            style={{
              transform: `scaleX(${avEnhanceScale})`,
              transformOrigin: 'left',
              transition: avEnhanceTransition
                ? 'transform 0.45s cubic-bezier(0.22, 1, 0.36, 1)'
                : 'none'
            }}
          >
            <div
              className={`absolute inset-0 bg-gradient-to-r ${
                isAvStage2
                  ? 'from-violet-500/15 via-violet-500/22 to-violet-600/22 dark:from-violet-500/25 dark:via-violet-400/30 dark:to-violet-400/32'
                  : 'from-sky-500/15 via-sky-500/22 to-sky-600/22 dark:from-sky-500/25 dark:via-sky-400/30 dark:to-sky-400/32'
              }`}
            />
            <div
              className="absolute inset-0 pointer-events-none opacity-70 dark:opacity-80"
              style={{
                backgroundImage: isAvStage2
                  ? 'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(221,214,254,0.34) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)'
                  : 'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(186,230,253,0.32) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)',
                backgroundSize: '800px 100%',
                animation: 'shimmer 2.4s infinite ease-in-out'
              }}
            />
            <div
              className={`absolute top-0 right-0 bottom-0 w-[2px] bg-gradient-to-b ${
                isAvStage2
                  ? 'from-violet-400/50 via-violet-400/90 to-violet-400/50 dark:from-violet-300/60 dark:via-violet-200/90 dark:to-violet-300/60'
                  : 'from-sky-400/50 via-sky-400/90 to-sky-400/50 dark:from-sky-300/60 dark:via-sky-200/90 dark:to-sky-300/60'
              }`}
            />
          </div>
        ) : null}

        {/* 前景文字内容 */}
        <span className="relative z-10 text-foreground dark:text-foreground flex items-center gap-1.5">
          {/* 状态指示小圆点 */}
          <span
            className={`inline-block w-1.5 h-1.5 rounded-full transition-colors ${
              !isPaused && (displayItem || activeQueueRunning || lifecyclePhase === 'warming_up')
                ? 'bg-blue-500 dark:bg-sky-400 animate-pulse shadow-[0_0_6px_rgba(59,130,246,0.6)]'
                : backfillCurrent
                  ? 'bg-cyan-500 dark:bg-cyan-400 animate-pulse shadow-[0_0_6px_rgba(6,182,212,0.6)]'
                  : avEnhanceActive
                    ? isAvStage2
                      ? 'bg-violet-500 dark:bg-violet-400 animate-pulse shadow-[0_0_6px_rgba(139,92,246,0.6)]'
                      : 'bg-sky-500 dark:bg-sky-400 animate-pulse shadow-[0_0_6px_rgba(14,165,233,0.6)]'
                    : 'bg-muted-foreground/40'
            }`}
          />

          {!isPaused && displayItem ? (
            <>
              <span className="text-blue-600 dark:text-sky-400 font-semibold tracking-tight">
                {getStageLabel('analyzing', displayItem.stage)}:
              </span>
              <span className="max-w-[220px] truncate text-foreground/90 font-medium">
                {displayItem.workspaceName ? `【${displayItem.workspaceName}】` : ''}
                {displayedMainFileName}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('等待: {count}', { count: waiting })}
              </span>
            </>
          ) : !isPaused && !isQueueAnalyzing && lifecyclePhase === 'warming_up' ? (
            <>
              <span className="text-blue-600 dark:text-sky-400 font-semibold tracking-tight animate-pulse">
                {warmupHintCode === 'loading_models'
                  ? t('正在加载识别模型，首次准备稍慢…')
                  : t('正在准备分析引擎，完成后自动开始')}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('等待: {count}', { count: waiting })}
              </span>
            </>
          ) : activeQueueRunning ? (
            <>
              <span className="text-blue-600 dark:text-sky-400 font-semibold tracking-tight animate-pulse">
                {t('分析中')}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('等待: {count}', { count: waiting })}
              </span>
            </>
          ) : backfillCurrent ? (
            <>
              <span className="text-cyan-600 dark:text-cyan-400 font-semibold tracking-tight">
                {t('视频补全')} ({backfillCurrent.completedSlices}/{backfillCurrent.targetSlices}):
              </span>
              <span className="max-w-[220px] truncate text-foreground/90 font-medium">
                {backfillWorkspaceName ? `【${backfillWorkspaceName}】` : ''}
                {displayedBackfillFileName}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('待补: {count}', { count: videoBackfill?.pendingVideoCount ?? 0 })}
              </span>
            </>
          ) : avEnhanceCurrent ? (
            <>
              <span
                className={`font-semibold tracking-tight ${
                  isAvStage2
                    ? 'text-violet-700 dark:text-violet-300'
                    : 'text-sky-700 dark:text-sky-300'
                }`}
              >
                {isAvStage2
                  ? avEnhanceCurrent.totalChunks > 0
                    ? `${t('视频理解')} (${avEnhanceCurrent.completedChunks}/${avEnhanceCurrent.totalChunks}):`
                    : `${t('视频理解')}:`
                  : `${t('音画增强')} (${avEnhanceCurrent.completedChunks}/${avEnhanceCurrent.totalChunks}):`}
              </span>
              <span className="max-w-[220px] truncate text-foreground/90 font-medium">
                {avEnhanceWorkspaceName ? `【${avEnhanceWorkspaceName}】` : ''}
                {displayedAvFileName}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('待增强: {count}', { count: avEnhance?.pendingCount ?? 0 })}
              </span>
            </>
          ) : avEnhanceActive ? (
            <>
              <span
                className={`font-semibold tracking-tight animate-pulse ${
                  isAvStage2
                    ? 'text-violet-700 dark:text-violet-300'
                    : 'text-sky-700 dark:text-sky-300'
                }`}
              >
                {isAvStage2 ? t('视频理解中') : t('音画增强中')}
              </span>
              <span className="text-muted-foreground/40">·</span>
              <span className="text-muted-foreground font-normal">
                {t('待增强: {count}', { count: avEnhance?.pendingCount ?? 0 })}
              </span>
            </>
          ) : isPaused ? (
            <span className="text-yellow-500 font-medium">{t('队列暂停')}</span>
          ) : (
            <>
              <span className="text-muted-foreground font-medium">{t('空闲')}</span>
              <span className="text-muted-foreground/40">·</span>
              <span
                className="text-muted-foreground font-normal"
                title={
                  videoBackfill?.pauseReason === 'visual_breaker'
                    ? t('画面识别组件暂未就绪，后台补全已暂停')
                    : videoBackfill?.userPaused
                      ? t('已手动暂停后台补全')
                      : undefined
                }
              >
                {(videoBackfill?.pendingVideoCount ?? 0) > 0 &&
                videoBackfill?.pauseReason === 'visual_breaker'
                  ? t('识别组件未就绪: {count}', { count: videoBackfill.pendingVideoCount })
                  : videoBackfill?.userPaused && (videoBackfill?.pendingVideoCount ?? 0) > 0
                    ? t('待补已暂停: {count}', { count: videoBackfill.pendingVideoCount })
                    : t('等待: {count}', { count: waiting })}
              </span>
            </>
          )}
        </span>
      </button>
    </PersistentTooltip>
  )
}
