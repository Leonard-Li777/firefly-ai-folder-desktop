import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AnalysisQueueItem } from '@firefly/types/types'
import {
  SettingsCategory,
  type QueueActionScope,
  type WorkspacePendingBackfillVideoItem
} from '@firefly/types'
import { Cpu, Info } from 'lucide-react'
import { LogCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { getEditionPolicy } from '../../../shared/edition/index'
import { HintBanner, HintBannerLink } from '../ui/hint-banner'
import { useAnalysisQueueStore, type QueueTabId } from '../../stores/analysis-queue-store'
import { useSettingsStore } from '../../stores/settings-store'
import { useTierStore } from '../../stores/tier-store'
import { useVirtualDirectoryStore } from '../../stores/virtual-directory-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useSearchStore } from '../../stores/search-store'
import {
  inspectFileFromQueue,
  resolveCurrentRoutePath,
  resolveInspectablePageId,
  useExternalInspectStore
} from '../../stores/external-inspect-store'
import { notifyEnqueueResult } from '../../utils/enqueue-notifier'
import { toast } from '../common/Toast'
import { useSafePathname } from '../common/PersistentTooltip'
import {
  enqueueWorkspaceRecoveryItems,
  fetchWorkspacePendingBackfillVideos,
  fetchWorkspaceRecoveryQueue,
  pauseVideoBackfill,
  prioritizeVideoBackfill,
  retryFailedVideoBackfill,
  startVideoBackfill,
  triggerWorkspaceIncrementalRecovery
} from '../../lib/workspace-policy/workspace-ai-client'
import { QueueTopBar, type QueueTabBadgeState } from './unified-queue/QueueTopBar'
import { MainQueueTabView } from './unified-queue/MainQueueTabView'
import { VideoBackfillTabView } from './unified-queue/VideoBackfillTabView'
import { EnvRecoveryTabView, type EnvRecoveryItem } from './unified-queue/EnvRecoveryTabView'
import { AvEnhanceTabView, type AvEnhanceDisplayItem } from './unified-queue/AvEnhanceTabView'
import {
  UNIFIED_QUEUE_STYLES,
  getMainStageLabel,
  getWorkspaceSwapPref,
  type AvQueueStage,
  type EnvRecoveryFilter,
  type QueueRowSelectHandler
} from './unified-queue/queue-display-helpers'

/** 保留导出以兼容 FooterQueueStatusButton 等调用方 */
export function getStageLabel(
  status: AnalysisQueueItem['status'],
  stage?: number,
  _taskType?: AnalysisQueueItem['taskType']
): string {
  return getMainStageLabel(status, stage)
}

interface AvEnhanceBridge {
  listPendingVideos?: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
  ) => Promise<{ ok: true; items: AvEnhanceDisplayItem[] } | { ok: false }>
  getActiveProgress?: () => Promise<
    | {
        ok: true
        running?: boolean
        currentWave?: AvQueueStage
        current?: { stage?: AvQueueStage } | null
      }
    | { ok: false }
  >
  start?: (
    workspaceId: string,
    filter?: {
      directoryPrefix?: string
      maxDurationSec?: number
      preferredQueue?: AvQueueStage
      preemptRunning?: boolean
    }
  ) => Promise<{ ok: boolean; code?: string; message?: string; error?: string }>
  pause?: (workspaceId: string) => Promise<{ ok: boolean; error?: string }>
  retry?: (workspaceId: string) => Promise<{ ok: boolean; error?: string }>
  prioritize?: (
    workspaceId: string,
    fileFingerprint: string,
    segIndex: number,
    version: number
  ) => Promise<{ ok: boolean; error?: string }>
  skipWorkspace?: (
    workspaceId: string,
    queue: AvQueueStage
  ) => Promise<{ ok: true; skipped: number } | { ok: false; error?: string }>
}

function getAvBridge(): AvEnhanceBridge | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    electronAPI?: { avEnhance?: AvEnhanceBridge }
    avEnhance?: AvEnhanceBridge
  }
  return win.electronAPI?.avEnhance ?? win.avEnhance ?? null
}

export interface AnalysisQueueContentProps {
  mode?: 'split' | 'window' | 'modal'
  onClose?: () => void
  onHeaderMouseDown?: (e: React.MouseEvent) => void
}

export function AnalysisQueueContent({
  mode = 'split',
  onClose,
  onHeaderMouseDown
}: AnalysisQueueContentProps) {
  const snapshot = useAnalysisQueueStore(s => s.snapshot)
  const activeTab = useAnalysisQueueStore(s => s.activeTab)
  const setActiveTab = useAnalysisQueueStore(s => s.setActiveTab)
  const queueWorkspaceId = useAnalysisQueueStore(s => s.queueWorkspaceId)
  const setQueueWorkspaceId = useAnalysisQueueStore(s => s.setQueueWorkspaceId)
  const locatedTarget = useAnalysisQueueStore(s => s.locatedTarget)
  const consumeLocatedTarget = useAnalysisQueueStore(s => s.consumeLocatedTarget)
  const viewMode = useAnalysisQueueStore(s => s.viewMode)
  const setViewMode = useAnalysisQueueStore(s => s.setViewMode)
  const isSplitOpen = useAnalysisQueueStore(s => s.isSplitOpen)
  const setIsSplitOpen = useAnalysisQueueStore(s => s.setIsSplitOpen)
  const showModal = useAnalysisQueueStore(s => s.showModal)
  const reconciliationCountByWorkspace = useAnalysisQueueStore(
    s => s.reconciliationCountByWorkspace
  )
  const triggerExtensionReconciliationCheck = useAnalysisQueueStore(
    s => s.triggerExtensionReconciliationCheck
  )
  const setShowModal = useAnalysisQueueStore(s => s.setShowModal)
  const isSplitMinimized = useAnalysisQueueStore(s => s.isSplitMinimized)
  const setIsSplitMinimized = useAnalysisQueueStore(s => s.setIsSplitMinimized)
  const start = useAnalysisQueueStore(s => s.start)
  const pause = useAnalysisQueueStore(s => s.pause)
  const retryFailed = useAnalysisQueueStore(s => s.retryFailed)
  const clearPending = useAnalysisQueueStore(s => s.clearPending)
  const clearAll = useAnalysisQueueStore(s => s.clearAll)

  const currentWs = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const [wsConfigVersion, setWsConfigVersion] = useState(0)

  // 订阅工作目录配置更新事件，按 queueWorkspaceId 热刷新 swapFileNameDisplay
  useEffect(() => {
    const onWsUpdated = () => setWsConfigVersion(v => v + 1)
    window.addEventListener('workspace-directories-updated', onWsUpdated)
    return () => window.removeEventListener('workspace-directories-updated', onWsUpdated)
  }, [])

  const effectiveWorkspace = useMemo(() => {
    void wsConfigVersion
    const targetId = queueWorkspaceId ?? currentWs?.id
    if (targetId == null) return currentWs ?? null
    return workspaceDirectories.find(w => String(w.id) === String(targetId)) ?? currentWs ?? null
  }, [queueWorkspaceId, currentWs, workspaceDirectories, wsConfigVersion])

  const effectiveWsId = effectiveWorkspace?.id
  const swapFileNameDisplay = useMemo(
    () => getWorkspaceSwapPref(effectiveWorkspace?.workspace_config),
    [effectiveWorkspace?.workspace_config]
  )

  const storeRoutePath = useExternalInspectStore(s => s.currentRoutePath)
  const [windowRoutePath, setWindowRoutePath] = useState<string>(() => resolveCurrentRoutePath())
  useEffect(() => {
    const syncRoute = () => setWindowRoutePath(resolveCurrentRoutePath())
    window.addEventListener('hashchange', syncRoute)
    window.addEventListener('popstate', syncRoute)
    return () => {
      window.removeEventListener('hashchange', syncRoute)
      window.removeEventListener('popstate', syncRoute)
    }
  }, [])
  const routePath = storeRoutePath ?? windowRoutePath

  const isPluginCenterOpen = usePluginCenterStore(s => s.isOverlayOpen)
  const globalSearchKeyword = useSearchStore(s => s.globalSearchKeyword)
  const activeInspectPageId = useMemo(
    () =>
      resolveInspectablePageId({
        mode,
        pathname: routePath,
        isPluginCenterOpen,
        isGlobalSearchOpen: Boolean(globalSearchKeyword.trim())
      }),
    [mode, routePath, isPluginCenterOpen, globalSearchKeyword]
  )

  const selectedFilePath = useExternalInspectStore(s =>
    activeInspectPageId ? (s.entriesByPage[activeInspectPageId]?.item?.path ?? null) : null
  )

  const handleSelectQueueFile = useCallback<QueueRowSelectHandler>(
    (target, options) => {
      inspectFileFromQueue({
        path: target.path,
        name: target.name,
        smartName: target.smartName,
        id: target.id,
        workspaceDirectoryPath: effectiveWorkspace?.path,
        mode,
        pathname: routePath,
        openPreviewPanel: options?.openPreviewPanel
      })
    },
    [effectiveWorkspace?.path, mode, routePath]
  )

  const rowSelectHandler = activeInspectPageId ? handleSelectQueueFile : undefined

  const analysisMode = useSettingsStore(s => {
    if (!getEditionPolicy().hasCapability('generative_llm')) return 'simple'
    const isAdvancedAi = (s.config?.aiServiceMode ?? 'local') !== 'disabled'
    if (!isAdvancedAi) return 'simple'
    return (s.getConfigValue<string>('ANALYSIS_MODE') as string) ?? 'full'
  })

  const { items, running } = snapshot
  const isCurrentWsRunning =
    running &&
    effectiveWsId !== undefined &&
    snapshot.activeRunningWorkspaceId !== undefined &&
    String(snapshot.activeRunningWorkspaceId) === String(effectiveWsId)

  // CPU 提示横幅状态
  const [isCpuHintDismissed, setIsCpuHintDismissed] = useState(() => {
    try {
      return localStorage.getItem('analysis_queue_cpu_hint_dismissed') === '1'
    } catch {
      return false
    }
  })
  const [isCpuHintHidden, setIsCpuHintHidden] = useState(false)

  const handleDismissCpuHint = () => {
    setIsCpuHintDismissed(true)
    try {
      localStorage.setItem('analysis_queue_cpu_hint_dismissed', '1')
    } catch {
      // ignore
    }
  }

  // 三类待补队列数据（按 effectiveWsId 拉取）
  const [videoItems, setVideoItems] = useState<WorkspacePendingBackfillVideoItem[]>([])
  const [envItems, setEnvItems] = useState<EnvRecoveryItem[]>([])
  const [avItems, setAvItems] = useState<AvEnhanceDisplayItem[]>([])
  const [avRunning, setAvRunning] = useState(false)
  const [avRunningStage, setAvRunningStage] = useState<AvQueueStage | null>(null)
  const [avStartingStage, setAvStartingStage] = useState<AvQueueStage | null>(null)

  const reloadSeqRef = useRef(0)
  const lastSubQueueWsIdRef = useRef<number | undefined>(undefined)

  const reloadSubQueues = useCallback(async () => {
    const seq = ++reloadSeqRef.current
    if (effectiveWsId == null) {
      setVideoItems([])
      setEnvItems([])
      setAvItems([])
      setAvRunning(false)
      setAvRunningStage(null)
      return
    }
    const avBridge = getAvBridge()
    const logReloadWarn = (tag: string) => (err: unknown) => {
      logger.warn(
        LogCategory.RENDERER,
        `[AnalysisQueueContent] ${tag} 失败 (ws=${effectiveWsId}):`,
        err
      )
      return null
    }
    const [videoRes, envRes, avRes, avProg] = await Promise.all([
      fetchWorkspacePendingBackfillVideos(effectiveWsId).catch(
        logReloadWarn('fetchWorkspacePendingBackfillVideos')
      ),
      fetchWorkspaceRecoveryQueue(effectiveWsId).catch(
        logReloadWarn('fetchWorkspaceRecoveryQueue')
      ),
      avBridge?.listPendingVideos
        ? avBridge
            .listPendingVideos(String(effectiveWsId), { maxDurationSec: 86400 })
            .catch(logReloadWarn('avEnhance.listPendingVideos'))
        : Promise.resolve(null),
      avBridge?.getActiveProgress
        ? avBridge.getActiveProgress().catch(logReloadWarn('avEnhance.getActiveProgress'))
        : Promise.resolve(null)
    ])
    if (seq !== reloadSeqRef.current) return
    if (videoRes?.success) setVideoItems(videoRes.items ?? [])
    if (envRes?.success) {
      setEnvItems(((envRes.items ?? []) as EnvRecoveryItem[]).filter(it => !it.isPendingVideo))
    }
    if (avRes && avRes.ok) setAvItems(avRes.items ?? [])
    if (avProg && avProg.ok) {
      const isRunning = Boolean(avProg.running)
      setAvRunning(isRunning)
      if (!isRunning) {
        setAvRunningStage(null)
      } else {
        const activeStage = avProg.current?.stage ?? avProg.currentWave
        if (activeStage === 'stage2' || activeStage === 'stage3') {
          setAvRunningStage(activeStage)
        }
      }
    }
  }, [effectiveWsId])

  useEffect(() => {
    if (!avRunning || activeTab !== 'av') return
    const timer = setInterval(() => {
      void reloadSubQueues()
    }, 2000)
    return () => clearInterval(timer)
  }, [avRunning, activeTab, reloadSubQueues])

  useEffect(() => {
    // 切换工作目录时立即清空旧目录的子队列缓存，防止跨目录定位误匹配旧数据提前消费 locatedTarget
    if (lastSubQueueWsIdRef.current !== effectiveWsId) {
      lastSubQueueWsIdRef.current = effectiveWsId
      setVideoItems([])
      setEnvItems([])
      setAvItems([])
    }
    void reloadSubQueues()
  }, [
    effectiveWsId,
    reloadSubQueues,
    snapshot.videoBackfill?.running,
    snapshot.videoBackfill?.pendingSliceCount
  ])

  const tabBadges = useMemo<Record<QueueTabId, QueueTabBadgeState>>(() => {
    const mainUnfinished = items.filter(i => i.status !== 'completed').length
    const mainFailed = items.some(i => i.status === 'failed')
    const videoFailed = videoItems.some(
      i => (i.failedSlices ?? 0) > 0 || (i as any).status === 'failed' || Boolean((i as any).failed)
    )
    const avUnfinished = new Set(
      avItems
        .filter(i => {
          const s2Done = i.stage2Status === 'done' || i.stage2Status === 'skipped'
          const s3Done = i.stage3Status === 'done' || i.stage3Status === 'skipped'
          return !s2Done || !s3Done
        })
        .map(i => i.fileFingerprint)
    ).size
    const avFailed = avItems.some(i => i.stage2Status === 'failed' || i.stage3Status === 'failed')
    return {
      main: { count: mainUnfinished, running: isCurrentWsRunning, hasFailed: mainFailed },
      videos: {
        count: videoItems.length,
        running: Boolean(snapshot.videoBackfill?.running),
        hasFailed: videoFailed
      },
      env: { count: envItems.length, running: false },
      av: { count: avUnfinished, running: avRunning, hasFailed: avFailed }
    }
  }, [
    items,
    isCurrentWsRunning,
    videoItems,
    snapshot.videoBackfill?.running,
    envItems,
    avItems,
    avRunning
  ])

  const handleClose = () => {
    if (onClose) {
      onClose()
      return
    }
    if (mode === 'window') {
      window.electronAPI?.queueWindowControl?.('close')
    } else if (mode === 'split') {
      setIsSplitOpen(false)
    } else {
      setShowModal(false)
    }
  }

  const handleDeleteMainItem = useCallback((id: number) => {
    void useAnalysisQueueStore.getState().deleteItem(id)
  }, [])

  const handleRetryMainItem = useCallback(async (item: AnalysisQueueItem) => {
    const res = await useAnalysisQueueStore
      .getState()
      .addItems([{ path: item.path, name: item.name, size: item.size, type: item.type }], true)
    if (res?.blockedCount > 0 && res?.addedCount === 0 && res?.updatedCount === 0) {
      notifyEnqueueResult(res)
    }
  }, [])

  const handleClearMainScoped = useCallback(
    (scope: QueueActionScope) => {
      if (scope.statusScope === 'pending') {
        void clearPending(scope)
      } else {
        void clearAll(scope)
      }
    },
    [clearPending, clearAll]
  )

  const handleClearVideos = useCallback(
    async (scope: 'all' | 'failed' = 'all') => {
      if (effectiveWsId == null) return
      await window.electronAPI?.skipWorkspaceVideoBackfill?.(effectiveWsId, scope)
      await reloadSubQueues()
    },
    [effectiveWsId, reloadSubQueues]
  )

  const handleClearEnv = useCallback(
    async (filter: EnvRecoveryFilter) => {
      if (effectiveWsId == null) return
      await window.electronAPI?.skipWorkspaceRecoveryFiles?.(effectiveWsId, filter)
      await reloadSubQueues()
    },
    [effectiveWsId, reloadSubQueues]
  )

  const handleClearAv = useCallback(
    async (queue: AvQueueStage) => {
      if (effectiveWsId == null) return
      const avBridge = getAvBridge()
      if (!avBridge?.skipWorkspace) return
      const res = await avBridge.skipWorkspace(String(effectiveWsId), queue)
      if (res && !res.ok) {
        toast.error(res.error || t('清空失败'))
      }
      await reloadSubQueues()
    },
    [effectiveWsId, reloadSubQueues]
  )

  const videoBackfillPauseReason = snapshot.videoBackfill?.pauseReason
  const isVideoBackfillYielding =
    videoBackfillPauseReason === 'main_queue' ||
    (running && Boolean(snapshot.videoBackfill && snapshot.videoBackfill.pendingVideoCount > 0))
  const [isYieldBannerDismissed, setIsYieldBannerDismissed] = useState(false)
  const prevYieldPauseReasonRef = useRef(videoBackfillPauseReason)

  // 当 pauseReason 离开 main_queue 或不再处于让路状态时重置关闭态，避免后续重新让路时永久不提示
  useEffect(() => {
    const leftMainQueue =
      prevYieldPauseReasonRef.current === 'main_queue' && videoBackfillPauseReason !== 'main_queue'
    prevYieldPauseReasonRef.current = videoBackfillPauseReason
    if (!isVideoBackfillYielding || leftMainQueue) {
      setIsYieldBannerDismissed(false)
    }
  }, [isVideoBackfillYielding, videoBackfillPauseReason])

  // 切换工作区时重置让路提示条关闭态
  useEffect(() => {
    setIsYieldBannerDismissed(false)
  }, [effectiveWsId])

  const handleDismissYieldBanner = useCallback(() => {
    setIsYieldBannerDismissed(true)
  }, [])

  const showYieldBanner = isVideoBackfillYielding && !isYieldBannerDismissed
  const reconciliationCount =
    effectiveWsId != null ? (reconciliationCountByWorkspace[effectiveWsId] ?? 0) : 0
  const handleCheckReconciliation = useCallback(() => {
    if (effectiveWsId != null) {
      void triggerExtensionReconciliationCheck(effectiveWsId, { notifyIfEmpty: true })
    }
  }, [effectiveWsId, triggerExtensionReconciliationCheck])
  const pathname = useSafePathname()
  const showCloseOnboardingBadge =
    pathname === '/analyzed-directory' &&
    ((mode === 'split' && isSplitOpen && !isSplitMinimized) || (mode === 'modal' && showModal))

  return (
    <div className="flex flex-col h-full w-full bg-background text-foreground overflow-hidden">
      <style>{UNIFIED_QUEUE_STYLES}</style>

      {/* 第一层：沉降轨道顶栏 */}
      <QueueTopBar
        mode={mode}
        viewMode={viewMode}
        isSplitMinimized={isSplitMinimized}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        workspaces={workspaceDirectories}
        effectiveWorkspace={effectiveWorkspace}
        activeRunningWorkspaceId={snapshot.activeRunningWorkspaceId}
        tabBadges={tabBadges}
        onSelectWorkspace={wsId => setQueueWorkspaceId(wsId)}
        onOpenEngineSettings={() =>
          useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
            workspaceId: effectiveWsId,
            targetTab: 'basic_ai_engine'
          })
        }
        onToggleViewMode={() => setViewMode(viewMode === 'split' ? 'window' : 'split')}
        onToggleMinimize={() => setIsSplitMinimized(!isSplitMinimized)}
        onClose={handleClose}
        onHeaderMouseDown={onHeaderMouseDown}
        showCloseOnboardingBadge={showCloseOnboardingBadge}
        reconciliationCount={reconciliationCount}
        onCheckReconciliation={effectiveWsId != null ? handleCheckReconciliation : undefined}
      />

      {!isSplitMinimized && (
        <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {/* 第二层：CPU 性能警告条（复用 HintBanner） */}
          {running && !isCpuHintDismissed && !isCpuHintHidden && (
            <HintBanner
              icon={<Cpu className="w-3.5 h-3.5" />}
              title={
                !getEditionPolicy().hasCapability('generative_llm')
                  ? t(
                      '文件分析运行期间会持续占用 CPU，若搜索出现卡顿，可暂停分析队列把算力让给当前操作'
                    )
                  : t(
                      '文件分析运行期间会持续占用 CPU，若搜索、语音合成、文件整理、文件清理出现卡顿，可暂停分析队列把算力让给当前操作'
                    )
              }
              className="shrink-0 border-b border-amber-500/20"
              actions={
                <HintBannerLink onClick={handleDismissCpuHint}>{t('知道了')}</HintBannerLink>
              }
              onClose={() => setIsCpuHintHidden(true)}
            >
              {!getEditionPolicy().hasCapability('generative_llm')
                ? t(
                    '文件分析运行期间会持续占用 CPU，若搜索出现卡顿，可暂停分析队列把算力让给当前操作'
                  )
                : t(
                    '文件分析运行期间会持续占用 CPU，若搜索、语音合成、文件整理、文件清理出现卡顿，可暂停分析队列把算力让给当前操作'
                  )}
            </HintBanner>
          )}

          {/* 第二层：单行让路提示条（复用 HintBanner，可关闭；萤核千寻无长视频补全，隐藏） */}
          {getEditionPolicy().hasCapability('pending_backfill') && showYieldBanner && (
            <HintBanner
              testId="queue-yield-banner"
              role="status"
              tone="info"
              icon={<Info className="w-3.5 h-3.5" />}
              title={t('新文件分析中，长视频补全自动让路')}
              className="shrink-0 border-b border-sky-500/20"
              actions={
                <HintBannerLink tone="info" onClick={handleDismissYieldBanner}>
                  {t('知道了')}
                </HintBannerLink>
              }
              onClose={handleDismissYieldBanner}
              closeTitle={t('关闭')}
            >
              {t('新文件分析中，长视频补全自动让路')}
            </HintBanner>
          )}

          {/* 第三层：4 个内聚子页签视图 */}
          {activeTab === 'main' && (
            <MainQueueTabView
              items={items}
              running={running}
              isCurrentWsRunning={isCurrentWsRunning}
              analysisMode={analysisMode}
              workspaceId={effectiveWsId}
              swapFileNameDisplay={swapFileNameDisplay}
              locatedTarget={locatedTarget}
              onConsumeLocatedTarget={() => void consumeLocatedTarget()}
              onStart={() => void start(effectiveWsId)}
              onPause={() => void pause(effectiveWsId)}
              onRetryFailed={scope => void retryFailed(scope)}
              onClearScoped={handleClearMainScoped}
              onRetryItem={handleRetryMainItem}
              onDeleteItem={handleDeleteMainItem}
              selectedFilePath={selectedFilePath}
              onSelectFile={rowSelectHandler}
            />
          )}

          {activeTab === 'videos' && (
            <VideoBackfillTabView
              items={videoItems}
              running={Boolean(snapshot.videoBackfill?.running)}
              activeFileFingerprint={
                (snapshot.videoBackfill as any)?.currentFileFingerprint ??
                (snapshot.videoBackfill as any)?.current?.fileFingerprint ??
                null
              }
              userPaused={snapshot.videoBackfill?.userPaused}
              pauseReason={snapshot.videoBackfill?.pauseReason}
              workspaceId={effectiveWsId}
              swapFileNameDisplay={swapFileNameDisplay}
              locatedTarget={locatedTarget}
              onConsumeLocatedTarget={() => void consumeLocatedTarget()}
              onStart={() => void startVideoBackfill(effectiveWsId).then(() => reloadSubQueues())}
              onPause={() => void pauseVideoBackfill().then(() => reloadSubQueues())}
              onRetryFailed={() => {
                if (effectiveWsId != null) {
                  void retryFailedVideoBackfill(effectiveWsId).then(() => reloadSubQueues())
                }
              }}
              onClearAll={scope => void handleClearVideos(scope)}
              onPrioritize={fp => {
                if (effectiveWsId != null) {
                  void prioritizeVideoBackfill(effectiveWsId, fp).then(() => reloadSubQueues())
                }
              }}
              selectedFilePath={selectedFilePath}
              onSelectFile={rowSelectHandler}
            />
          )}

          {activeTab === 'env' && (
            <EnvRecoveryTabView
              items={envItems}
              workspaceId={effectiveWsId}
              swapFileNameDisplay={swapFileNameDisplay}
              locatedTarget={locatedTarget}
              onConsumeLocatedTarget={() => void consumeLocatedTarget()}
              onStartRecovery={() => {
                if (effectiveWsId != null) {
                  void triggerWorkspaceIncrementalRecovery(effectiveWsId).then(() =>
                    reloadSubQueues()
                  )
                }
              }}
              onRetryFailed={() => {
                if (effectiveWsId != null) {
                  void triggerWorkspaceIncrementalRecovery(effectiveWsId).then(() =>
                    reloadSubQueues()
                  )
                }
              }}
              onEnqueueItem={workspaceFileId => {
                if (effectiveWsId != null) {
                  void enqueueWorkspaceRecoveryItems(effectiveWsId, [workspaceFileId]).then(() =>
                    reloadSubQueues()
                  )
                }
              }}
              onClearFilter={f => void handleClearEnv(f)}
              selectedFilePath={selectedFilePath}
              onSelectFile={rowSelectHandler}
            />
          )}

          {activeTab === 'av' && (
            <AvEnhanceTabView
              items={avItems}
              running={avRunning}
              runningStage={avRunningStage}
              startingStage={avStartingStage}
              workspaceId={effectiveWsId}
              swapFileNameDisplay={swapFileNameDisplay}
              locatedTarget={locatedTarget}
              onConsumeLocatedTarget={() => void consumeLocatedTarget()}
              onStart={stage => {
                if (effectiveWsId == null || avStartingStage != null) return
                const bridge = getAvBridge()
                if (!bridge?.start) return
                setAvStartingStage(stage)
                void bridge
                  .start(String(effectiveWsId), {
                    preferredQueue: stage,
                    preemptRunning: true
                  })
                  .then(res => {
                    if (res && res.ok) {
                      setAvRunning(true)
                      setAvRunningStage(stage)
                    } else if (res && !res.ok) {
                      if (
                        res.code === 'ERR_VRAM_BUSY' ||
                        res.message === 'av_enhance.error.stage3_vram_insufficient'
                      ) {
                        toast.warning(
                          stage === 'stage3'
                            ? t('当前显存不足，无法启动阶段 2 长视频深度理解')
                            : t('当前显存紧张，暂无法启动影音增强')
                        )
                      } else if (res.code === 'ERR_ENGINE_BUSY') {
                        const heldByOtherWorkspace =
                          typeof res.holdingWorkspaceId === 'string' &&
                          res.holdingWorkspaceId.length > 0 &&
                          res.holdingWorkspaceId !== String(effectiveWsId)
                        const heldBySubtitle =
                          typeof res.reason === 'string' &&
                          res.reason.includes('subtitle_p0_realtime')
                        toast.warning(
                          heldByOtherWorkspace
                            ? t('当前有其他工作区正在执行影音增强，请稍后再试')
                            : heldBySubtitle
                              ? t('实时字幕正在占用本地引擎，请稍后再试')
                              : t('系统繁忙，请稍后再试')
                        )
                      } else if (res.code === 'ERR_JOB_ALREADY_RUNNING') {
                        toast.info(t('当前工作区影音增强已在运行中'))
                      } else {
                        toast.error(
                          stage === 'stage3'
                            ? t('启动阶段 2 失败，请稍后重试')
                            : t('启动阶段 1 失败，请稍后重试')
                        )
                      }
                    }
                    return reloadSubQueues()
                  })
                  .catch(err => {
                    logger.warn(LogCategory.RENDERER, '[AnalysisQueueContent] AV 启动失败:', err)
                  })
                  .finally(() => {
                    setAvStartingStage(prev => (prev === stage ? null : prev))
                  })
              }}
              onPause={() => {
                if (effectiveWsId != null) {
                  void getAvBridge()
                    ?.pause?.(String(effectiveWsId))
                    .then(res => {
                      if (res && res.ok) {
                        setAvRunning(false)
                        setAvRunningStage(null)
                      }
                      return reloadSubQueues()
                    })
                }
              }}
              onRetryFailed={() => {
                if (effectiveWsId != null) {
                  void getAvBridge()
                    ?.retry?.(String(effectiveWsId))
                    .then(() => reloadSubQueues())
                }
              }}
              onPrioritize={(fp, segIndex, version) => {
                if (effectiveWsId != null) {
                  void getAvBridge()
                    ?.prioritize?.(String(effectiveWsId), fp, segIndex, version)
                    .then(() => reloadSubQueues())
                }
              }}
              onOpenUpgrade={() => {
                useTierStore.getState().openUpgradeDialog()
              }}
              onClearQueue={queue => void handleClearAv(queue)}
              onOpenPluginSettings={() => {
                void useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                  workspaceId: effectiveWsId,
                  targetTab: 'pending_backfill:av_enhance'
                })
              }}
              selectedFilePath={selectedFilePath}
              onSelectFile={rowSelectHandler}
            />
          )}
        </div>
      )}
    </div>
  )
}
