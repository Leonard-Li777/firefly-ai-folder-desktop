import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Info, Pause, Play, RefreshCw, Settings2, Trash2 } from 'lucide-react'
import type { ResolvedWeMMConfig, WeMMModuleId, WorkspaceDirectory } from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { Badge } from '../../ui/badge'
import { toast } from '../../common/Toast'
import { cn } from '../../../lib/utils'
import { VramArbiterMeterCard } from '../VramArbiterMeterCard'
import { useEngineStore } from '../../../stores/engine-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { useSettingsStore } from '../../../stores/settings-store'
import { useAvEnhanceSetup } from '../../../hooks/useAvEnhanceSetup'
import { useAvEnhanceQuotaDisplay } from '../../../utils/av-enhance-quota-display'
import {
  STAGE2_MODULE_ID,
  STAGE3_MODULE_ID,
  toSetupModuleId,
  resolveAvEnhanceErrorMessage,
  resolveAvEnhanceStageErrorLabel,
  resolveExecutionModeLabel,
  buildPlainLanguageDiagnosticSummary,
  resolveModulePlainName,
  resolveModulePlainDescription,
  getModuleManifestBytes,
  formatBytesToGb,
  detectNonWindowsPlatform,
  computeAvEnhanceQueueCounts,
  filterAndSortAvEnhanceItems,
  isItemCompletedForQueue,
  loadClearedCompletedWatermarks,
  saveClearedCompletedWatermark,
  type AvEnhanceGuideState,
  type AvEnhanceQueueKind,
  type AvEnhanceCompletionFilter,
  type AvEnhanceClearedWatermarks
} from './av-enhance-panel-helpers'
import {
  AvEnhanceHardwareBlockedView,
  AvEnhanceNotInstalledView,
  AvEnhanceDownloadingView,
  AvEnhanceVideoItemList,
  AvEnhanceModuleDrawer,
  type AvEnhanceDisplayItem
} from './AvEnhanceSetupViews'

export {
  resolveAvEnhanceErrorMessage,
  resolveAvEnhanceStageErrorLabel,
  buildPlainLanguageDiagnosticSummary,
  type AvEnhanceGuideState
}

const DEFAULT_MAX_DURATION_SEC = 86400

export interface AvEnhanceTabSummary {
  pendingVideoCount: number
  remainingSec: number
  guideState: AvEnhanceGuideState
}

export interface AvEnhancePanelProps {
  workspace: WorkspaceDirectory
  isActive?: boolean
  isPro: boolean
  tierReady: boolean
  onOpenUpgradeDialog: () => void
  onSummaryChange?: (summary: AvEnhanceTabSummary) => void
  platformOverride?: string
  searchDegraded?: boolean
  isQuarantinedOverride?: boolean
  onJumpToTimestamp?: (fileFingerprint: string, anchorSec: number) => void
}

interface AvEnhanceErrorEnvelope {
  ok: false
  code: string
  reason?: string
  holdingWorkspaceId?: string
  topVramConsumers?: Array<{ name: string; vramMb: number }>
  message: string
}

interface AvEnhanceBridgeLike {
  getResolvedConfig: (
    workspaceId: string
  ) => Promise<{ ok: true; config: ResolvedWeMMConfig } | AvEnhanceErrorEnvelope>
  listPendingVideos: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
  ) => Promise<{ ok: true; items: AvEnhanceDisplayItem[] } | AvEnhanceErrorEnvelope>
  getActiveProgress?: () => Promise<
    | {
        ok: true
        running: boolean
        workspaceId?: string
        pendingCount: number
        current: {
          workspaceId: string
          fileFingerprint: string
          fileName: string
          stage: 'stage2' | 'stage3'
          completedChunks: number
          totalChunks: number
          progressPct: number
        } | null
      }
    | AvEnhanceErrorEnvelope
  >
  start: (
    workspaceId: string,
    filter?: {
      directoryPrefix?: string
      maxDurationSec?: number
      preferredQueue?: 'stage2' | 'stage3'
      preemptRunning?: boolean
    }
  ) => Promise<
    | { ok: true; jobId: string; mode: ResolvedWeMMConfig['executionMode']; pendingCount: number }
    | AvEnhanceErrorEnvelope
  >
  pause: (workspaceId: string) => Promise<{ ok: true } | AvEnhanceErrorEnvelope>
  retry: (workspaceId: string) => Promise<{ ok: true } | AvEnhanceErrorEnvelope>
  clearDegradation: (workspaceId: string) => Promise<{ ok: true } | AvEnhanceErrorEnvelope>
  prioritize: (
    workspaceId: string,
    fileFingerprint: string,
    segIndex: number,
    version: number
  ) => Promise<{ ok: true; version: number } | AvEnhanceErrorEnvelope>
  onConfigChanged?: (
    callback: (payload: { workspaceId: string; config: ResolvedWeMMConfig }) => void
  ) => () => void
  onVramRecovered?: (
    callback: (payload: { workspaceId: string; config: ResolvedWeMMConfig }) => void
  ) => () => void
}

function getAvEnhanceBridge(): AvEnhanceBridgeLike | null {
  if (typeof window === 'undefined') return null
  const win = window as any
  return (win.electronAPI?.avEnhance ?? win.avEnhance ?? null) as AvEnhanceBridgeLike | null
}

export const AvEnhancePanel: React.FC<AvEnhancePanelProps> = ({
  workspace,
  isActive = true,
  isPro,
  tierReady,
  onOpenUpgradeDialog,
  onSummaryChange,
  platformOverride,
  isQuarantinedOverride,
  onJumpToTimestamp
}) => {
  const workspaceIdStr = String(workspace.id)
  const modules = usePluginCenterStore(s => s.modules)
  const loadModules = usePluginCenterStore(s => s.loadModules)
  const subscribeProgress = usePluginCenterStore(s => s.subscribeProgress)
  const openPluginCenter = usePluginCenterStore(s => s.openOverlay)
  const engineSnapshot = useEngineStore(s => s.snapshot)
  const {
    states: setupStates,
    install: installSetupModule,
    resolveErrorHint: resolveSetupErrorHint
  } = useAvEnhanceSetup(isActive)
  const [updatingRuntime, setUpdatingRuntime] = useState(false)
  const updatingRuntimeRef = useRef(false)

  const [config, setConfig] = useState<ResolvedWeMMConfig | null>(null)
  const avEnhanceQuota = useAvEnhanceQuotaDisplay(config)
  const [items, setItems] = useState<AvEnhanceDisplayItem[]>([])
  const [loadingConfig, setLoadingConfig] = useState(false)
  const [activeQueue, setActiveQueue] = useState<AvEnhanceQueueKind>('stage2')
  const [completionFilter, setCompletionFilter] = useState<AvEnhanceCompletionFilter>('incomplete')
  const [clearedWatermarks, setClearedWatermarks] = useState<AvEnhanceClearedWatermarks>(() =>
    loadClearedCompletedWatermarks(workspaceIdStr)
  )
  const [isRunning, setIsRunning] = useState(false)
  const [runningStage, setRunningStage] = useState<'stage2' | 'stage3' | null>(null)
  const [isPausing, setIsPausing] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const autoExpandedDrawerRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    setClearedWatermarks(loadClearedCompletedWatermarks(workspaceIdStr))
  }, [workspaceIdStr])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!isActive) return
    const unsub = subscribeProgress()
    void loadModules()
    return () => unsub()
  }, [isActive, subscribeProgress, loadModules])

  const handleOpenPluginCenter = useCallback(() => {
    void useSettingsStore.getState().closeWorkspaceSettings()
    void openPluginCenter?.({ focusSlot: 'av_enhance' })
  }, [openPluginCenter])

  const loadConfigAndItems = useCallback(async () => {
    const bridge = getAvEnhanceBridge()
    if (!bridge) return
    setLoadingConfig(true)
    try {
      const [cfgRes, listRes, activeRes] = await Promise.all([
        bridge.getResolvedConfig(workspaceIdStr),
        bridge.listPendingVideos(workspaceIdStr, {
          maxDurationSec: DEFAULT_MAX_DURATION_SEC
        }),
        typeof bridge.getActiveProgress === 'function'
          ? bridge.getActiveProgress().catch(() => null)
          : Promise.resolve(null)
      ])
      if (!mountedRef.current) return
      if (cfgRes.ok) setConfig(cfgRes.config)
      const activeForWorkspace = Boolean(
        activeRes &&
        activeRes.ok &&
        activeRes.running &&
        (!activeRes.workspaceId || String(activeRes.workspaceId) === workspaceIdStr)
      )
      const activeCurrentStage: 'stage2' | 'stage3' | null =
        activeForWorkspace &&
        (activeRes?.current?.stage === 'stage2' || activeRes?.current?.stage === 'stage3')
          ? activeRes.current.stage
          : null
      if (listRes.ok) {
        setItems(listRes.items)
        const stage3Processing = listRes.items.some(it => it.stage3Status === 'processing')
        const stage2Processing = listRes.items.some(it => it.stage2Status === 'processing')
        const runningNow = activeForWorkspace || stage2Processing || stage3Processing
        setIsRunning(runningNow)
        setRunningStage(prev =>
          runningNow
            ? (activeCurrentStage ??
              (stage3Processing ? 'stage3' : stage2Processing ? 'stage2' : prev))
            : null
        )
      } else if (activeForWorkspace) {
        setIsRunning(true)
        setRunningStage(prev => activeCurrentStage ?? prev)
      }
    } finally {
      if (mountedRef.current) setLoadingConfig(false)
    }
  }, [workspaceIdStr])

  useEffect(() => {
    if (isActive) void loadConfigAndItems()
  }, [isActive, loadConfigAndItems])

  useEffect(() => {
    if (!isActive) return
    const timer = window.setInterval(
      () => {
        if (typeof document !== 'undefined' && document.hidden) return
        if (isRunning) {
          void loadConfigAndItems()
          return
        }
        const bridge = getAvEnhanceBridge()
        if (typeof bridge?.getActiveProgress !== 'function') return
        void bridge
          .getActiveProgress()
          .then(res => {
            if (!mountedRef.current || !res || !res.ok || !res.running) return
            if (!res.workspaceId || String(res.workspaceId) === workspaceIdStr) {
              void loadConfigAndItems()
            }
          })
          .catch(() => {})
      },
      isRunning ? 3000 : 4000
    )
    return () => window.clearInterval(timer)
  }, [isActive, isRunning, workspaceIdStr, loadConfigAndItems])

  useEffect(() => {
    const bridge = getAvEnhanceBridge()
    if (!bridge) return
    const unsubConfig = bridge.onConfigChanged?.(payload => {
      if (String(payload.workspaceId) === workspaceIdStr && mountedRef.current) {
        setConfig(payload.config)
        void loadConfigAndItems()
      }
    })
    const unsubVram = bridge.onVramRecovered?.(payload => {
      if (String(payload.workspaceId) === workspaceIdStr && mountedRef.current) {
        setConfig(payload.config)
        toast.success(t('显卡显存已恢复充足，可继续进行影音深度增强'))
        void loadConfigAndItems()
      }
    })
    return () => {
      unsubConfig?.()
      unsubVram?.()
    }
  }, [workspaceIdStr, loadConfigAndItems])

  const isNonWindows = detectNonWindowsPlatform(platformOverride)

  const requiredModuleIds: WeMMModuleId[] = useMemo(() => {
    if (!config || config.hardwareTier === 'STAGE2_ONLY') return [STAGE2_MODULE_ID]
    if (config.pluginRequirements?.requiredModuleIds?.length) {
      return config.pluginRequirements.requiredModuleIds
    }
    return config.stage3?.enabled ? [STAGE2_MODULE_ID, STAGE3_MODULE_ID] : [STAGE2_MODULE_ID]
  }, [config])

  const moduleMap = useMemo(() => new Map(modules.map(m => [m.id, m])), [modules])

  const buildModuleStatus = useCallback(
    (id: WeMMModuleId) => {
      const mod = moduleMap.get(id)
      const setup = setupStates[toSetupModuleId(id)]
      const isSetupRunning =
        setup?.phase === 'waking_engine' ||
        setup?.phase === 'preflight' ||
        setup?.phase === 'downloading_runtime' ||
        setup?.phase === 'downloading_model' ||
        setup?.phase === 'committing'
      const effectiveInstallState =
        setup?.installState === 'active' || mod?.install_state === 'active'
          ? 'active'
          : isSetupRunning
            ? 'downloading'
            : (mod?.install_state ?? setup?.installState ?? 'not_installed')
      const estimatedBytes =
        typeof setup?.estimatedTotalBytes === 'number' && setup.estimatedTotalBytes > 0
          ? setup.estimatedTotalBytes
          : getModuleManifestBytes(id, modules)
      return {
        id,
        setupId: toSetupModuleId(id),
        name: resolveModulePlainName(id),
        description: resolveModulePlainDescription(id),
        manifestBytes: estimatedBytes,
        installState: effectiveInstallState,
        isUpdating: effectiveInstallState === 'active' && isSetupRunning,
        setupErrorCode: setup?.phase === 'error' ? setup.errorCode : undefined,
        progress: isSetupRunning
          ? {
              percentage: setup?.progress ?? 0,
              speed_bytes_per_sec: Math.max(0, Math.round(setup?.speedBytesPerSec ?? 0)),
              is_resumed: false
            }
          : (mod?.download_progress ?? {
              percentage: 0,
              speed_bytes_per_sec: 0,
              is_resumed: false
            })
      }
    },
    [moduleMap, modules, setupStates]
  )

  const requiredModulesStatus = useMemo(
    () => requiredModuleIds.map(buildModuleStatus),
    [requiredModuleIds, buildModuleStatus]
  )
  const allModulesStatus = useMemo(
    () => [STAGE2_MODULE_ID, STAGE3_MODULE_ID].map(buildModuleStatus),
    [buildModuleStatus]
  )

  // 严禁乐观置 active，仅由后端权威状态进入 READY
  const allRequiredActive =
    requiredModulesStatus.length > 0 &&
    requiredModulesStatus.every(m => m.installState === 'active')
  const anyRequiredDownloading = requiredModulesStatus.some(m => m.installState === 'downloading')

  const isHardwareBlocked =
    isNonWindows ||
    Boolean(
      config && (config.executionMode === 'unsupported' || !config.pluginRequirements?.canInstall)
    )

  const guideState: AvEnhanceGuideState = isHardwareBlocked
    ? 'HARDWARE_BLOCKED'
    : anyRequiredDownloading
      ? 'DOWNLOADING'
      : allRequiredActive
        ? 'READY'
        : 'NOT_INSTALLED'

  const effectiveQuarantined = useMemo(() => {
    if (typeof isQuarantinedOverride === 'boolean') return isQuarantinedOverride
    const raw = engineSnapshot?.raw as any
    if (raw?.arbiter?.phase === 'quarantined' || raw?.quarantined === true) return true
    return Boolean(
      config &&
      config.pluginRequirements?.canInstall &&
      !config.pluginRequirements?.canStart &&
      config.executionMode !== 'paused_vram_busy' &&
      config.executionMode !== 'unsupported'
    )
  }, [isQuarantinedOverride, engineSnapshot, config])

  const queueCounts = useMemo(
    () => computeAvEnhanceQueueCounts(items, clearedWatermarks),
    [items, clearedWatermarks]
  )
  const hasStage2Incomplete = queueCounts.stage2.incomplete > 0
  const hasStage3Incomplete = queueCounts.stage3.incomplete > 0
  const hasAnyIncomplete = hasStage2Incomplete || hasStage3Incomplete
  const effectiveRunningStage: 'stage2' | 'stage3' | null = isRunning
    ? (runningStage ??
      (queueCounts.stage3.running ? 'stage3' : queueCounts.stage2.running ? 'stage2' : null))
    : null
  const activeQueueCounts = activeQueue === 'stage2' ? queueCounts.stage2 : queueCounts.stage3
  const activeClearedBeforeTs =
    activeQueue === 'stage2' ? clearedWatermarks.stage2 : clearedWatermarks.stage3
  const visibleItems = useMemo(
    () =>
      filterAndSortAvEnhanceItems(
        items,
        activeQueue,
        completionFilter,
        isPro,
        activeClearedBeforeTs
      ),
    [items, activeQueue, completionFilter, isPro, activeClearedBeforeTs]
  )

  const handleClearCompleted = useCallback(() => {
    let maxTs = Date.now()
    for (const item of items) {
      if (isItemCompletedForQueue(item, activeQueue) && (item.updatedAt ?? 0) > maxTs) {
        maxTs = item.updatedAt
      }
    }
    saveClearedCompletedWatermark(workspaceIdStr, activeQueue, maxTs)
    setClearedWatermarks(prev => ({
      ...prev,
      [activeQueue]: maxTs
    }))
    toast.info(t('已清理当前队列已完成记录（不会重新分析）'))
  }, [items, activeQueue, workspaceIdStr])

  const { pendingVideoCount, remainingSec, hasFailedItems } = useMemo(() => {
    const files = new Set<string>()
    let rem = 0
    let failed = false
    for (const item of items) {
      const stage2Incomplete = !isItemCompletedForQueue(item, 'stage2')
      const stage3Incomplete = !isItemCompletedForQueue(item, 'stage3')
      if (stage2Incomplete || stage3Incomplete) {
        files.add(item.fileFingerprint)
      }
      const segDuration = Math.max(0, item.endSec - item.startSec)
      if (stage2Incomplete) {
        const ratio =
          item.stage2ChunkCount > 0
            ? Math.min(1, item.stage2CommittedChunkCount / item.stage2ChunkCount)
            : 0
        rem += segDuration * (1 - ratio)
      } else if (stage3Incomplete) {
        rem += segDuration
      }
      if (item.stage2Status === 'failed' || item.stage3Status === 'failed') failed = true
    }
    return { pendingVideoCount: files.size, remainingSec: rem, hasFailedItems: failed }
  }, [items])

  useEffect(() => {
    onSummaryChange?.({ pendingVideoCount, remainingSec, guideState })
  }, [onSummaryChange, pendingVideoCount, remainingSec, guideState])

  const avHardwareSummary = config
    ? {
        hardwareTier: config.hardwareTier,
        executionMode: config.executionMode,
        netVramMb: config.netVramMb,
        physicalVramMb: config.physicalVramMb,
        isUnifiedMemory: config.isUnifiedMemory
      }
    : null

  const handleStart = useCallback(
    async (preferredQueue?: 'stage2' | 'stage3') => {
      const bridge = getAvEnhanceBridge()
      if (!bridge) return
      const stage2Ready =
        moduleMap.get(STAGE2_MODULE_ID)?.install_state === 'active' ||
        setupStates.av_embed?.installState === 'active'
      const stage3Ready =
        moduleMap.get(STAGE3_MODULE_ID)?.install_state === 'active' ||
        setupStates.av_video?.installState === 'active'
      const effectivePreferredQueue =
        preferredQueue ?? (!hasStage2Incomplete && hasStage3Incomplete ? 'stage3' : undefined)
      if (effectivePreferredQueue === 'stage3' && !stage3Ready) {
        setDrawerOpen(true)
        toast.warning(t('尚未安装长视频深度理解组件，请先前往「插件中心」完成安装。'))
        return
      }
      if (!stage2Ready) {
        setDrawerOpen(true)
        toast.warning(t('尚未安装音画联合检索组件，请先前往「插件中心」完成安装。'))
        return
      }
      if (effectivePreferredQueue) {
        setActiveQueue(effectivePreferredQueue)
      }
      setBusyAction(true)
      try {
        const res = await bridge.start(workspaceIdStr, {
          maxDurationSec: DEFAULT_MAX_DURATION_SEC,
          ...(effectivePreferredQueue
            ? {
                preferredQueue: effectivePreferredQueue,
                ...(preferredQueue ? { preemptRunning: true } : {})
              }
            : {})
        })
        if (res.ok) {
          setIsRunning(true)
          setRunningStage(
            preferredQueue ??
              (hasStage2Incomplete ? 'stage2' : hasStage3Incomplete ? 'stage3' : null)
          )
          toast.success(
            preferredQueue === 'stage3'
              ? t('已优先开始长视频深度理解与分段摘要')
              : preferredQueue === 'stage2'
                ? t('已优先开始音画联合检索')
                : t('已开始影音深度增强')
          )
          await loadConfigAndItems()
        } else {
          if (res.code === 'ERR_MODULE_MISSING') setDrawerOpen(true)
          toast.error(resolveAvEnhanceErrorMessage(res.message, res.topVramConsumers))
          if (res.code === 'ERR_VRAM_BUSY') {
            await loadConfigAndItems()
          }
        }
      } finally {
        setBusyAction(false)
      }
    },
    [
      workspaceIdStr,
      loadConfigAndItems,
      moduleMap,
      setupStates,
      hasStage2Incomplete,
      hasStage3Incomplete
    ]
  )

  const runBusy = useCallback(async (fn: () => Promise<void>) => {
    setBusyAction(true)
    try {
      await fn()
    } finally {
      setBusyAction(false)
    }
  }, [])

  const handlePause = useCallback(
    () =>
      runBusy(async () => {
        const bridge = getAvEnhanceBridge()
        if (!bridge) return
        setIsPausing(true)
        try {
          const res = await bridge.pause(workspaceIdStr)
          if (res.ok) {
            setIsRunning(false)
            setRunningStage(null)
            toast.info(t('已暂停影音深度增强，已处理的片段进度已保留'))
            await loadConfigAndItems()
          } else toast.error(resolveAvEnhanceErrorMessage(res.message))
        } finally {
          setIsPausing(false)
        }
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const handleRetry = useCallback(
    () =>
      runBusy(async () => {
        const bridge = getAvEnhanceBridge()
        if (!bridge) return
        const res = await bridge.retry(workspaceIdStr)
        if (res.ok) {
          toast.success(t('已重新启动影音深度增强'))
          await loadConfigAndItems()
        } else toast.error(resolveAvEnhanceErrorMessage(res.message, res.topVramConsumers))
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const handlePrioritize = useCallback(
    (item: AvEnhanceDisplayItem) =>
      runBusy(async () => {
        const bridge = getAvEnhanceBridge()
        if (!bridge) return
        const res = await bridge.prioritize(
          workspaceIdStr,
          item.fileFingerprint,
          item.segIndex,
          item.version
        )
        if (res.ok) {
          toast.success(t('已置顶优先增强此视频'))
          await loadConfigAndItems()
        } else {
          toast.error(resolveAvEnhanceErrorMessage(res.message))
          if (res.code === 'ERR_STALE_VERSION') await loadConfigAndItems()
        }
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const handleRestartEngine = useCallback(
    () =>
      runBusy(async () => {
        const eb = (window as any).electronAPI?.engineBridge
        // 先真正关闭正在运行的引擎进程，清除引擎侧内存中的保护隔离态；
        // 仅调 eb.start() 在引擎存活时会直接复用旧进程，不会真正重启。
        if (typeof eb?.shutdown === 'function') {
          await eb.shutdown().catch(() => {})
        }
        if (typeof eb?.start === 'function') await eb.start()
        else if (typeof eb?.startService === 'function') await eb.startService()
        // 同步清除桌面端编排器本地残留的 gpuSlotQuarantined 标志，避免 Banner 卡死
        const bridge = getAvEnhanceBridge()
        if (typeof bridge?.clearDegradation === 'function') {
          await bridge.clearDegradation(workspaceIdStr).catch(() => {})
        }
        if (typeof eb?.getStatus === 'function') {
          await eb.getStatus({ recordFailure: false }).catch(() => {})
        }
        toast.success(t('正在重启本地计算引擎，请稍候片刻'))
        await loadConfigAndItems()
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const stage3Installed =
    moduleMap.get(STAGE3_MODULE_ID)?.install_state === 'active' ||
    setupStates.av_video?.installState === 'active'
  const stage2Installed =
    moduleMap.get(STAGE2_MODULE_ID)?.install_state === 'active' ||
    setupStates.av_embed?.installState === 'active'

  const isSetupPhaseRunning = (phase?: string) =>
    phase === 'waking_engine' ||
    phase === 'preflight' ||
    phase === 'downloading_runtime' ||
    phase === 'downloading_model' ||
    phase === 'committing'
  const stage2Downloading = isSetupPhaseRunning(setupStates.av_embed?.phase)
  const stage3Downloading = isSetupPhaseRunning(setupStates.av_video?.phase)

  useEffect(() => {
    if (
      guideState === 'READY' &&
      (!stage2Installed || !stage3Installed) &&
      !autoExpandedDrawerRef.current
    ) {
      autoExpandedDrawerRef.current = true
      setDrawerOpen(true)
    }
  }, [guideState, stage2Installed, stage3Installed])

  const updatableModules = useMemo(() => {
    const ids: Array<'av_embed' | 'av_video'> = ['av_embed', 'av_video']
    return ids.filter(id => {
      const s = setupStates[id]
      if (!s || s.installState !== 'active' || !s.runtimeUpdateAvailable) return false
      return !isSetupPhaseRunning(s.phase) && s.phase !== 'uninstalling'
    })
  }, [setupStates])

  const latestRuntimeVersionLabel = useMemo(() => {
    for (const id of updatableModules) {
      const v = setupStates[id]?.latestRuntimeVersion
      if (v) return v
    }
    return ''
  }, [updatableModules, setupStates])

  const runtimeUpdateButtonLabel = useMemo(() => {
    if (!updatingRuntime) return t('立即更新')
    for (const id of updatableModules) {
      const st = setupStates[id]
      if (!st) continue
      if (st.phase === 'committing') return t('正在切换版本…')
      if (st.phase === 'downloading_runtime' && st.progress > 0 && st.progress < 100) {
        return t('下载中 {percent}%', { percent: Math.round(st.progress) })
      }
    }
    return t('正在更新…')
  }, [updatingRuntime, updatableModules, setupStates])

  const handleUpdateRuntimeComponents = useCallback(async () => {
    if (updatingRuntimeRef.current || updatableModules.length === 0) return
    updatingRuntimeRef.current = true
    setUpdatingRuntime(true)
    let anySucceeded = false
    try {
      for (const id of updatableModules) {
        const res = await installSetupModule(id)
        if (!res.ok) {
          if (res.errorCode !== 'ERR_CANCELLED' && mountedRef.current) {
            toast.error(resolveSetupErrorHint(res.errorCode))
          }
          if (anySucceeded && mountedRef.current) {
            await loadModules().catch(() => {})
          }
          return
        }
        anySucceeded = true
      }
      if (mountedRef.current) {
        await loadModules().catch(() => {})
        await loadConfigAndItems().catch(() => {})
        toast.success(t('影音增强运行组件已更新完成'))
      }
    } catch {
      if (mountedRef.current) {
        toast.error(resolveSetupErrorHint(undefined))
        if (anySucceeded) {
          await loadModules().catch(() => {})
        }
      }
    } finally {
      updatingRuntimeRef.current = false
      if (mountedRef.current) {
        setUpdatingRuntime(false)
      }
    }
  }, [updatableModules, installSetupModule, resolveSetupErrorHint, loadModules, loadConfigAndItems])

  if (guideState === 'HARDWARE_BLOCKED') {
    return (
      <AvEnhanceHardwareBlockedView
        isNonWindows={isNonWindows}
        avHardwareSummary={avHardwareSummary}
        effectiveQuarantined={effectiveQuarantined}
        onRestartEngine={() => void handleRestartEngine()}
      />
    )
  }

  if (guideState === 'NOT_INSTALLED') {
    return (
      <AvEnhanceNotInstalledView
        config={config}
        allModulesStatus={allModulesStatus}
        avHardwareSummary={avHardwareSummary}
        onOpenPluginCenter={handleOpenPluginCenter}
      />
    )
  }

  const isDownloadingState = guideState === 'DOWNLOADING'
  const showDownloadingBanner =
    isDownloadingState || stage2Downloading || stage3Downloading || updatingRuntime

  return (
    <div
      data-testid={isDownloadingState ? 'av-enhance-downloading-shell' : 'av-enhance-ready'}
      className="flex-1 min-h-0 flex flex-col gap-3 overflow-hidden relative"
    >
      {showDownloadingBanner ? (
        <AvEnhanceDownloadingView
          allModulesStatus={allModulesStatus}
          onOpenPluginCenter={handleOpenPluginCenter}
        />
      ) : updatableModules.length > 0 ? (
        <div
          data-testid="av-enhance-runtime-update-banner"
          className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Info className="h-3.5 w-3.5 shrink-0" />
            <span>
              {latestRuntimeVersionLabel
                ? t('检测到影音增强运行组件新版本（{version}），更新无需重新下载模型。', {
                    version: latestRuntimeVersionLabel
                  })
                : t('检测到影音增强运行组件有新版本，更新无需重新下载模型。')}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="av-enhance-runtime-update-btn"
            disabled={updatingRuntime || busyAction}
            className="h-7 text-xs border-amber-500/40 text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 shrink-0"
            onClick={() => void handleUpdateRuntimeComponents()}
          >
            <RefreshCw className={cn('h-3.5 w-3.5 mr-1', updatingRuntime && 'animate-spin')} />
            {runtimeUpdateButtonLabel}
          </Button>
        </div>
      ) : null}
      {effectiveQuarantined && (
        <div
          data-testid="av-enhance-quarantined-alert"
          className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-rose-500/10 border border-rose-500/35 text-rose-700 dark:text-rose-300 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {t('显卡加速通道当前处于保护隔离状态，影音深度增强已暂停，请重启引擎后恢复。')}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="av-enhance-restart-engine-btn"
            disabled={busyAction}
            className="h-7 text-xs border-rose-500/40 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 shrink-0"
            onClick={() => void handleRestartEngine()}
          >
            <RefreshCw className="h-3.5 w-3.5 mr-1" />
            {t('重启引擎')}
          </Button>
        </div>
      )}

      <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 bg-[var(--surface-panel-header)] p-3 rounded-lg border border-[var(--surface-band-border)]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Badge
            variant="outline"
            data-testid="av-enhance-ready-mode-badge"
            className="text-xs bg-primary/10 text-primary border-primary/25"
          >
            {resolveExecutionModeLabel(config?.executionMode)}
          </Badge>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {isRunning ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="av-enhance-pause-btn"
              disabled={busyAction || isPausing}
              onClick={() => void handlePause()}
            >
              <Pause className="h-3.5 w-3.5 mr-1" />
              {isPausing ? t('正在暂停…') : t('暂停增强')}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              data-testid="av-enhance-start-btn"
              disabled={busyAction || effectiveQuarantined || !hasAnyIncomplete}
              onClick={() => void handleStart()}
            >
              <Play className="h-3.5 w-3.5 mr-1" />
              {t('开始深度增强')}
            </Button>
          )}
          {(config?.executionMode === 'paused_vram_busy' || hasFailedItems) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="av-enhance-retry-btn"
              disabled={busyAction || effectiveQuarantined}
              onClick={() => void handleRetry()}
            >
              <RefreshCw className="h-3.5 w-3.5 mr-1" />
              {t('重试')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="av-enhance-manage-modules-btn"
            onClick={() => setDrawerOpen(prev => !prev)}
          >
            <Settings2 className="h-3.5 w-3.5 mr-1" />
            {t('组件管理')}
          </Button>
        </div>
      </div>

      {isPausing && (
        <div
          data-testid="av-enhance-pausing-status"
          className="shrink-0 text-xs text-amber-600 dark:text-amber-400 px-3 py-1.5 rounded-md bg-amber-500/10 border border-amber-500/25"
        >
          {t('正在暂停… 请稍候当前片段安全落盘')}
        </div>
      )}

      {drawerOpen && (
        <AvEnhanceModuleDrawer
          stage2Installed={stage2Installed}
          stage3Installed={stage3Installed}
          stage2Downloading={stage2Downloading}
          stage3Downloading={stage3Downloading}
          stage2ProgressPct={Math.max(
            0,
            Math.min(100, Math.round(setupStates.av_embed?.progress ?? 0))
          )}
          stage3ProgressPct={Math.max(
            0,
            Math.min(100, Math.round(setupStates.av_video?.progress ?? 0))
          )}
          stage2SpeedBytesPerSec={Math.max(
            0,
            Math.round(setupStates.av_embed?.speedBytesPerSec ?? 0)
          )}
          stage3SpeedBytesPerSec={Math.max(
            0,
            Math.round(setupStates.av_video?.speedBytesPerSec ?? 0)
          )}
          onClose={() => setDrawerOpen(false)}
          onOpenPluginCenter={handleOpenPluginCenter}
        />
      )}

      {!tierReady ? (
        <div
          data-testid="av-enhance-tier-skeleton"
          className="shrink-0 h-14 rounded-xl bg-muted/50 animate-pulse border border-border/40"
        />
      ) : !isPro ? (
        <div
          data-testid="av-enhance-free-upgrade-banner"
          className="shrink-0 rounded-xl border border-amber-500/40 bg-gradient-to-r from-amber-500/15 via-orange-500/5 to-transparent p-3.5 flex items-center justify-between gap-3 flex-wrap"
        >
          <div className="text-xs leading-relaxed min-w-0 flex-1">
            <div className="font-bold text-amber-800 dark:text-amber-200">
              {t('免费版可完整体验每部视频前 {percent}%（最长 {minutes} 分钟）的影音深度增强', {
                percent: avEnhanceQuota.freeCapPercent,
                minutes: avEnhanceQuota.freeMaxMinutes
              })}
            </div>
            <div className="text-muted-foreground mt-0.5">
              {t('升级 Pro 后自动解锁整部视频深度增强，无需重头分析即可补齐剩余片段。')}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            data-testid="av-enhance-banner-upgrade-btn"
            className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 shrink-0"
            onClick={onOpenUpgradeDialog}
          >
            {t('立即升级 Pro 解锁 →')}
          </Button>
        </div>
      ) : null}

      <div
        data-testid="av-enhance-queue-toolbar"
        className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border border-border/60 bg-muted/20 text-xs"
      >
        <div
          data-testid="av-enhance-queue-tabs"
          className="inline-flex flex-wrap items-center gap-1 rounded-md bg-muted/70 p-0.5 border border-border/50"
          role="tablist"
        >
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded transition-colors pr-1',
              activeQueue === 'stage2' ? 'bg-background shadow-sm' : ''
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeQueue === 'stage2'}
              data-testid="av-enhance-queue-stage2"
              onClick={() => setActiveQueue('stage2')}
              className={cn(
                'inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded text-xs font-medium transition-colors',
                activeQueue === 'stage2'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {effectiveRunningStage === 'stage2' && (
                <span className="h-1.5 w-1.5 rounded-full bg-cyan-500 animate-pulse shrink-0" />
              )}
              <span>{t('音画联合检索')}</span>
              <span className="text-[11px] font-mono text-muted-foreground">
                {queueCounts.stage2.incomplete}/{queueCounts.stage2.total}
              </span>
            </button>
            <button
              type="button"
              data-testid="av-enhance-start-stage2-btn"
              disabled={
                busyAction ||
                effectiveQuarantined ||
                effectiveRunningStage === 'stage2' ||
                !hasStage2Incomplete
              }
              onClick={() => void handleStart('stage2')}
              title={t('优先运行音画联合检索队列')}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium border border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <Play className="h-2.5 w-2.5" />
              {t('开始')}
            </button>
          </div>
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded transition-colors pr-1',
              activeQueue === 'stage3' ? 'bg-background shadow-sm' : ''
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeQueue === 'stage3'}
              data-testid="av-enhance-queue-stage3"
              onClick={() => setActiveQueue('stage3')}
              className={cn(
                'inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded text-xs font-medium transition-colors',
                activeQueue === 'stage3'
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {effectiveRunningStage === 'stage3' && (
                <span className="h-1.5 w-1.5 rounded-full bg-cyan-500 animate-pulse shrink-0" />
              )}
              <span>{t('长视频深度理解与分段摘要')}</span>
              <span className="text-[11px] font-mono text-muted-foreground">
                {queueCounts.stage3.incomplete}/{queueCounts.stage3.total}
              </span>
            </button>
            <button
              type="button"
              data-testid="av-enhance-start-stage3-btn"
              disabled={
                busyAction ||
                effectiveQuarantined ||
                effectiveRunningStage === 'stage3' ||
                !hasStage3Incomplete
              }
              onClick={() => void handleStart('stage3')}
              title={t('优先运行长视频深度理解与分段摘要队列')}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium border border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              <Play className="h-2.5 w-2.5" />
              {t('开始')}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div
            data-testid="av-enhance-completion-filter"
            className="inline-flex items-center rounded-md bg-muted/70 p-0.5 border border-border/50"
          >
            <button
              type="button"
              data-testid="av-enhance-filter-incomplete"
              onClick={() => setCompletionFilter('incomplete')}
              className={cn(
                'px-2.5 py-1 rounded text-xs font-medium transition-colors',
                completionFilter === 'incomplete'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('未完成')} ({activeQueueCounts.incomplete})
            </button>
            <button
              type="button"
              data-testid="av-enhance-filter-completed"
              onClick={() => setCompletionFilter('completed')}
              className={cn(
                'px-2.5 py-1 rounded text-xs font-medium transition-colors',
                completionFilter === 'completed'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('已完成')} ({activeQueueCounts.completed})
            </button>
            <button
              type="button"
              data-testid="av-enhance-filter-all"
              onClick={() => setCompletionFilter('all')}
              className={cn(
                'px-2.5 py-1 rounded text-xs font-medium transition-colors',
                completionFilter === 'all'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('全部')} ({activeQueueCounts.total})
            </button>
          </div>
          {activeQueueCounts.completed > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="av-enhance-clear-completed-btn"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={handleClearCompleted}
            >
              <Trash2 className="h-3.5 w-3.5 mr-1" />
              {t('清理已完成')}
            </Button>
          )}
        </div>
      </div>

      <AvEnhanceVideoItemList
        items={visibleItems}
        queue={activeQueue}
        completionFilter={completionFilter}
        isPro={isPro}
        busyAction={busyAction}
        onJumpToTimestamp={onJumpToTimestamp}
        onOpenUpgradeDialog={onOpenUpgradeDialog}
        onPrioritize={item => void handlePrioritize(item)}
      />
    </div>
  )
}
