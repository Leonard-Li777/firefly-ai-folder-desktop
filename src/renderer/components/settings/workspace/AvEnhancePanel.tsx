import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  HardDrive,
  Info,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
  VolumeX,
  X
} from 'lucide-react'
import type {
  AvEnhanceItem,
  ResolvedWeMMConfig,
  WeMMModuleId,
  WorkspaceDirectory
} from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { Badge } from '../../ui/badge'
import { toast } from '../../common/Toast'
import { cn } from '../../../lib/utils'
import { VramArbiterMeterCard } from '../VramArbiterMeterCard'
import { useEngineStore } from '../../../stores/engine-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { useWemmRuntimeStore } from '../../../stores/wemm-runtime-store'
import { useAvEnhanceSetup } from '../../../hooks/useAvEnhanceSetup'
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
  formatSpeed,
  formatSecToTimestamp,
  detectNonWindowsPlatform,
  type AvEnhanceGuideState
} from './av-enhance-panel-helpers'

export {
  resolveAvEnhanceErrorMessage,
  resolveAvEnhanceStageErrorLabel,
  buildPlainLanguageDiagnosticSummary,
  type AvEnhanceGuideState
}

const DEFAULT_MAX_DURATION_SEC = 600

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
  message: string
}

interface AvEnhanceBridgeLike {
  getResolvedConfig: (
    workspaceId: string
  ) => Promise<{ ok: true; config: ResolvedWeMMConfig } | AvEnhanceErrorEnvelope>
  listPendingVideos: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
  ) => Promise<{ ok: true; items: AvEnhanceItem[] } | AvEnhanceErrorEnvelope>
  start: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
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
  searchDegraded = false,
  isQuarantinedOverride,
  onJumpToTimestamp
}) => {
  const workspaceIdStr = String(workspace.id)
  const modules = usePluginCenterStore(s => s.modules)
  const dirInfo = usePluginCenterStore(s => s.dirInfo)
  const loadModules = usePluginCenterStore(s => s.loadModules)
  const loadDirInfo = usePluginCenterStore(s => s.loadDirInfo)
  const subscribeProgress = usePluginCenterStore(s => s.subscribeProgress)
  const engineSnapshot = useEngineStore(s => s.snapshot)
  const {
    states: setupStates,
    install: installSetupModule,
    cancel: cancelSetupModule,
    uninstall: uninstallSetupModule,
    resolveErrorHint: resolveSetupErrorHint
  } = useAvEnhanceSetup(isActive)

  const [config, setConfig] = useState<ResolvedWeMMConfig | null>(null)
  const [items, setItems] = useState<AvEnhanceItem[]>([])
  const [loadingConfig, setLoadingConfig] = useState(false)
  const [directoryPrefix, setDirectoryPrefix] = useState('')
  const [maxDurationSec, setMaxDurationSec] = useState(DEFAULT_MAX_DURATION_SEC)
  const [isRunning, setIsRunning] = useState(false)
  const [isPausing, setIsPausing] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [downloadSessionActive, setDownloadSessionActive] = useState(false)
  const [downloadPaused, setDownloadPaused] = useState(false)
  const [avMoodFilterEnabled, setAvMoodFilterEnabled] = useState(false)
  const mountedRef = useRef(true)
  const pauseRequestedRef = useRef(false)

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
    void loadDirInfo()
    return () => unsub()
  }, [isActive, subscribeProgress, loadModules, loadDirInfo])

  const loadConfigAndItems = useCallback(async () => {
    const bridge = getAvEnhanceBridge()
    if (!bridge) return
    setLoadingConfig(true)
    try {
      const [cfgRes, listRes] = await Promise.all([
        bridge.getResolvedConfig(workspaceIdStr),
        bridge.listPendingVideos(workspaceIdStr, {
          directoryPrefix: directoryPrefix.trim() || undefined,
          maxDurationSec
        })
      ])
      if (!mountedRef.current) return
      if (cfgRes.ok) setConfig(cfgRes.config)
      if (listRes.ok) {
        setItems(listRes.items)
        setIsRunning(
          listRes.items.some(
            it => it.stage2Status === 'processing' || it.stage3Status === 'processing'
          )
        )
      }
    } finally {
      if (mountedRef.current) setLoadingConfig(false)
    }
  }, [workspaceIdStr, directoryPrefix, maxDurationSec])

  useEffect(() => {
    if (isActive) void loadConfigAndItems()
  }, [isActive, loadConfigAndItems])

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

  const requiredModulesStatus = useMemo(
    () =>
      requiredModuleIds.map(id => {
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
          setupErrorCode:
            setup?.phase === 'error' &&
            !((pauseRequestedRef.current || downloadPaused) && setup.errorCode === 'ERR_CANCELLED')
              ? setup.errorCode
              : undefined,
          progress: isSetupRunning
            ? { percentage: setup?.progress ?? 0, speed_bytes_per_sec: 0, is_resumed: false }
            : (mod?.download_progress ?? {
                percentage: 0,
                speed_bytes_per_sec: 0,
                is_resumed: false
              })
        }
      }),
    [requiredModuleIds, moduleMap, modules, setupStates, downloadPaused]
  )

  const totalRequiredBytes = useMemo(
    () => requiredModulesStatus.reduce((sum, m) => sum + m.manifestBytes, 0),
    [requiredModulesStatus]
  )
  const requiredDiskBytes = Math.ceil(totalRequiredBytes * 1.5)
  const freeDiskBytes: number | null =
    typeof dirInfo?.freeBytes === 'number' && Number.isFinite(dirInfo.freeBytes)
      ? dirInfo.freeBytes
      : null
  const hasInsufficientDiskSpace =
    freeDiskBytes !== null && requiredDiskBytes > 0 && freeDiskBytes < requiredDiskBytes

  // 严禁乐观置 active，仅由后端权威状态进入 READY
  const allRequiredActive =
    requiredModulesStatus.length > 0 &&
    requiredModulesStatus.every(m => m.installState === 'active')
  const anyRequiredDownloading =
    requiredModulesStatus.some(m => m.installState === 'downloading') ||
    (downloadSessionActive && !allRequiredActive)

  useEffect(() => {
    if (allRequiredActive && downloadSessionActive) {
      setDownloadSessionActive(false)
      setDownloadPaused(false)
    }
  }, [allRequiredActive, downloadSessionActive])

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

  const effectiveSearchDegraded = searchDegraded || isRunning

  const { pendingVideoCount, remainingSec, hasFailedItems } = useMemo(() => {
    const files = new Set<string>()
    let rem = 0
    let failed = false
    for (const item of items) {
      if (item.stage2Status !== 'done' || item.stage3Status === 'failed')
        files.add(item.fileFingerprint)
      const ratio =
        item.stage2ChunkCount > 0
          ? Math.min(1, item.stage2CommittedChunkCount / item.stage2ChunkCount)
          : item.stage2Status === 'done'
            ? 1
            : 0
      rem += Math.max(0, item.endSec - item.startSec) * (1 - ratio)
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

  const handleInstallAllRequired = useCallback(async () => {
    if (hasInsufficientDiskSpace || isHardwareBlocked) return
    pauseRequestedRef.current = false
    setDownloadSessionActive(true)
    setDownloadPaused(false)
    for (const mod of requiredModulesStatus) {
      if (mod.installState !== 'active') {
        useWemmRuntimeStore
          .getState()
          .consumeSlotError(mod.setupId === 'av_video' ? 'wemm_video' : 'wemm_embed')
        const res = await installSetupModule(mod.setupId)
        if (!res.ok) {
          if (res.errorCode === 'ERR_CANCELLED' && pauseRequestedRef.current) {
            break
          }
          setDownloadSessionActive(false)
          const hint = resolveSetupErrorHint(res.errorCode)
          if (hint) toast.error(hint)
          break
        }
      }
    }
    await loadModules()
  }, [
    hasInsufficientDiskSpace,
    isHardwareBlocked,
    requiredModulesStatus,
    installSetupModule,
    resolveSetupErrorHint,
    loadModules
  ])

  const handlePauseDownload = useCallback(async () => {
    pauseRequestedRef.current = true
    for (const mod of requiredModulesStatus) {
      await cancelSetupModule(mod.setupId)
    }
    setDownloadPaused(true)
    toast.info(t('已暂停组件下载，可随时继续'))
  }, [requiredModulesStatus, cancelSetupModule])

  const handleResumeDownload = useCallback(async () => {
    setDownloadPaused(false)
    await handleInstallAllRequired()
  }, [handleInstallAllRequired])

  const handleCancelDownload = useCallback(async () => {
    pauseRequestedRef.current = false
    for (const mod of requiredModulesStatus) {
      await cancelSetupModule(mod.setupId)
    }
    setDownloadSessionActive(false)
    setDownloadPaused(false)
    await loadModules()
    toast.info(t('已取消本次组件配置'))
  }, [requiredModulesStatus, cancelSetupModule, loadModules])

  const handleStart = useCallback(async () => {
    const bridge = getAvEnhanceBridge()
    if (!bridge) return
    setBusyAction(true)
    try {
      const res = await bridge.start(workspaceIdStr, {
        directoryPrefix: directoryPrefix.trim() || undefined,
        maxDurationSec
      })
      if (res.ok) {
        setIsRunning(true)
        toast.success(t('已开始影音深度增强'))
        await loadConfigAndItems()
      } else {
        toast.error(resolveAvEnhanceErrorMessage(res.message))
      }
    } finally {
      setBusyAction(false)
    }
  }, [workspaceIdStr, directoryPrefix, maxDurationSec, loadConfigAndItems])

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
        } else toast.error(resolveAvEnhanceErrorMessage(res.message))
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const handleClearDegradation = useCallback(
    () =>
      runBusy(async () => {
        const bridge = getAvEnhanceBridge()
        if (!bridge) return
        const res = await bridge.clearDegradation(workspaceIdStr)
        if (res.ok) {
          toast.success(t('已恢复完整增强模式检测'))
          await loadConfigAndItems()
        } else toast.error(resolveAvEnhanceErrorMessage(res.message))
      }),
    [runBusy, workspaceIdStr, loadConfigAndItems]
  )

  const handlePrioritize = useCallback(
    (item: AvEnhanceItem) =>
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
        if (typeof eb?.start === 'function') await eb.start()
        else if (typeof eb?.startService === 'function') await eb.startService()
        toast.success(t('正在重启本地计算引擎，请稍候片刻'))
        await loadConfigAndItems()
      }),
    [runBusy, loadConfigAndItems]
  )

  const handleUninstallStage3Only = useCallback(
    () =>
      runBusy(async () => {
        const res = await uninstallSetupModule('av_video')
        if (res.ok) toast.info(t('已单独卸载原生视频理解组件，音画联合检索能力保持可用'))
        else
          toast.error(
            resolveSetupErrorHint(res.errorCode) || t('影音深度增强操作未能完成，请稍后重试。')
          )
        await loadModules()
        await loadConfigAndItems()
      }),
    [runBusy, uninstallSetupModule, resolveSetupErrorHint, loadModules, loadConfigAndItems]
  )

  const stage3Installed =
    moduleMap.get(STAGE3_MODULE_ID)?.install_state === 'active' ||
    setupStates.av_video?.installState === 'active'
  const stage2Installed =
    moduleMap.get(STAGE2_MODULE_ID)?.install_state === 'active' ||
    setupStates.av_embed?.installState === 'active'

  const handleUninstallAll = useCallback(
    () =>
      runBusy(async () => {
        if (stage3Installed) {
          const res = await uninstallSetupModule('av_video')
          if (!res.ok) {
            toast.error(
              resolveSetupErrorHint(res.errorCode) || t('影音深度增强操作未能完成，请稍后重试。')
            )
            await loadModules()
            await loadConfigAndItems()
            return
          }
        }
        if (stage2Installed) {
          const res = await uninstallSetupModule('av_embed')
          if (!res.ok) {
            toast.error(
              resolveSetupErrorHint(res.errorCode) || t('影音深度增强操作未能完成，请稍后重试。')
            )
            await loadModules()
            await loadConfigAndItems()
            return
          }
        }
        setDrawerOpen(false)
        toast.info(t('已彻底卸载影音深度增强组件，相关空间将在安全清理后释放'))
        await loadModules()
        await loadConfigAndItems()
      }),
    [
      runBusy,
      stage3Installed,
      stage2Installed,
      uninstallSetupModule,
      resolveSetupErrorHint,
      loadModules,
      loadConfigAndItems
    ]
  )

  if (guideState === 'HARDWARE_BLOCKED') {
    return (
      <div
        data-testid="av-enhance-hardware-blocked"
        className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1"
      >
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0 flex-1">
            <div className="text-sm font-semibold text-foreground">
              {t('当前系统暂不支持影音深度增强')}
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {isNonWindows
                ? t(
                    '影音深度增强目前仅支持在具备独立显卡加速能力的 Windows 电脑上运行，当前系统暂未开放此功能。'
                  )
                : t('检测到当前设备的可用显存未达到运行要求，已自动关闭增强功能以避免画面卡顿。')}
            </p>
          </div>
        </div>
        <VramArbiterMeterCard
          compact
          avEnhanceSummary={avHardwareSummary}
          isQuarantined={effectiveQuarantined}
          onRestartEngine={effectiveQuarantined ? () => void handleRestartEngine() : undefined}
        />
      </div>
    )
  }

  if (guideState === 'NOT_INSTALLED') {
    return (
      <div
        data-testid="av-enhance-not-installed"
        className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1"
      >
        <div className="rounded-xl border border-border/80 bg-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-amber-500 shrink-0" />
              <h3 className="text-sm font-bold text-foreground">{t('一键配置影音深度增强')}</h3>
            </div>
            <Badge
              variant="outline"
              data-testid="av-enhance-mode-badge"
              className="text-xs bg-primary/10 text-primary border-primary/25"
            >
              {resolveExecutionModeLabel(config?.executionMode)}
            </Badge>
          </div>

          <p className="text-xs text-muted-foreground leading-relaxed">
            {config?.hardwareTier === 'STAGE2_ONLY'
              ? t(
                  '已根据本机显卡显存自动为您匹配音画联合检索方案，仅需配置轻量化检索组件，无需下载大型视频理解包。'
                )
              : t(
                  '已根据本机显卡性能为您匹配完整增强方案，配置完成后可同时解锁音画联合检索与原生视频深度理解。'
                )}
          </p>

          <div className="space-y-2.5" data-testid="av-enhance-component-checklist">
            {requiredModulesStatus.map(mod => (
              <div
                key={mod.id}
                data-testid={`av-enhance-module-item-${mod.id === STAGE2_MODULE_ID ? 'stage2' : 'stage3'}`}
                className="flex items-start justify-between gap-3 p-3 rounded-lg border border-border/60 bg-muted/20"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-foreground">{mod.name}</div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {mod.description}
                    </div>
                  </div>
                </div>
                <span className="text-xs font-mono text-muted-foreground shrink-0">
                  {formatBytesToGb(mod.manifestBytes)}
                </span>
              </div>
            ))}
          </div>

          <div
            data-testid="av-enhance-disk-precheck"
            className={cn(
              'flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-lg border text-xs',
              hasInsufficientDiskSpace
                ? 'bg-rose-500/10 border-rose-500/35 text-rose-700 dark:text-rose-300'
                : 'bg-muted/25 border-border/50 text-muted-foreground'
            )}
          >
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 shrink-0" />
              <span>
                {t('预计下载 {downloadGb}，需预留至少 {requiredGb} 磁盘空间（含解压缓冲）', {
                  downloadGb: formatBytesToGb(totalRequiredBytes),
                  requiredGb: formatBytesToGb(requiredDiskBytes)
                })}
              </span>
            </div>
            {freeDiskBytes !== null && (
              <span className="font-mono">
                {t('当前可用：{freeGb}', { freeGb: formatBytesToGb(freeDiskBytes) })}
              </span>
            )}
          </div>

          {hasInsufficientDiskSpace && (
            <div className="text-xs text-rose-600 dark:text-rose-400 font-medium">
              {t('磁盘剩余空间不足，请先清理空间后再开始配置。')}
            </div>
          )}

          {requiredModulesStatus.some(m => m.setupErrorCode) && (
            <div
              data-testid="av-enhance-setup-error-banner"
              className="text-xs text-rose-600 dark:text-rose-400 font-medium"
            >
              {resolveSetupErrorHint(
                requiredModulesStatus.find(m => m.setupErrorCode)?.setupErrorCode
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              data-testid="av-enhance-download-btn"
              disabled={hasInsufficientDiskSpace || loadingConfig}
              onClick={() => void handleInstallAllRequired()}
            >
              <Download className="h-3.5 w-3.5 mr-1.5" />
              {requiredModulesStatus.some(m => m.setupErrorCode)
                ? t('重试配置')
                : t('一键配置影音深度增强')}
            </Button>
          </div>
        </div>
        <VramArbiterMeterCard compact avEnhanceSummary={avHardwareSummary} />
      </div>
    )
  }

  if (guideState === 'DOWNLOADING') {
    return (
      <div
        data-testid="av-enhance-downloading"
        className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1"
      >
        <div className="rounded-xl border border-border/80 bg-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-bold text-foreground">
              {downloadPaused ? t('组件配置已暂停') : t('正在下载并校验增强组件')}
            </div>
            <div className="flex items-center gap-2">
              {downloadPaused ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid="av-enhance-resume-download-btn"
                  onClick={() => void handleResumeDownload()}
                >
                  <Play className="h-3.5 w-3.5 mr-1" />
                  {t('继续')}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="av-enhance-pause-download-btn"
                  onClick={() => void handlePauseDownload()}
                >
                  <Pause className="h-3.5 w-3.5 mr-1" />
                  {t('暂停')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="av-enhance-cancel-download-btn"
                onClick={() => void handleCancelDownload()}
              >
                <X className="h-3.5 w-3.5 mr-1" />
                {t('取消')}
              </Button>
            </div>
          </div>

          <div className="space-y-3">
            {requiredModulesStatus.map(mod => {
              const pct =
                mod.installState === 'active'
                  ? 100
                  : Math.max(0, Math.min(100, Math.round(mod.progress.percentage || 0)))
              const speed =
                mod.installState === 'active' || downloadPaused
                  ? 0
                  : Math.max(0, mod.progress.speed_bytes_per_sec || 0)
              return (
                <div
                  key={mod.id}
                  className="p-3 rounded-lg border border-border/60 bg-muted/15 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">{mod.name}</span>
                    <span className="font-mono text-muted-foreground">
                      {mod.installState === 'active'
                        ? t('已就绪')
                        : pct >= 100
                          ? t('校验与准备中…')
                          : speed > 0
                            ? `${pct}% · ${formatSpeed(speed)}`
                            : `${pct}%`}
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-muted/70 overflow-hidden">
                    <div
                      className="h-full bg-primary rounded-full transition-all duration-300"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t('组件下载完成后将自动完成完整性校验并由后台激活，请耐心等待。')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div
      data-testid="av-enhance-ready"
      className="flex-1 min-h-0 flex flex-col gap-3 overflow-hidden relative"
    >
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

      {effectiveSearchDegraded && (
        <div
          data-testid="av-enhance-search-degraded-notice"
          className="shrink-0 flex items-center gap-2 px-3.5 py-2 rounded-lg bg-sky-500/10 border border-sky-500/25 text-sky-700 dark:text-sky-300 text-xs"
        >
          <Info className="h-3.5 w-3.5 shrink-0" />
          <span>{t('深度检索将在本轮增强完成后恢复')}</span>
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
          {config?.degradationReason === 'vram_stage3_disabled' && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] px-2"
              disabled={busyAction}
              onClick={() => void handleClearDegradation()}
            >
              {t('重新检测完整模式')}
            </Button>
          )}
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
              disabled={
                busyAction || effectiveQuarantined || config?.pluginRequirements?.canStart === false
              }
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
        <div
          data-testid="av-enhance-module-drawer"
          className="shrink-0 rounded-xl border border-border bg-card p-4 shadow-sm space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-foreground">{t('影音深度增强组件管理')}</span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 w-6 p-0"
              onClick={() => setDrawerOpen(false)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
          <div className="space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2 py-1 border-b border-border/50">
              <span>{t('音画联合检索组件')}</span>
              <span className="text-muted-foreground">
                {stage2Installed ? t('已安装') : t('未安装')}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 py-1 border-b border-border/50">
              <span>{t('原生视频理解组件')}</span>
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">
                  {stage3Installed ? t('已安装') : t('未安装')}
                </span>
                {stage3Installed && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="av-enhance-uninstall-stage3-btn"
                    className="h-6 text-[11px] px-2"
                    disabled={busyAction}
                    onClick={() => void handleUninstallStage3Only()}
                  >
                    {t('单独卸载视频理解组件')}
                  </Button>
                )}
              </div>
            </div>
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="av-enhance-uninstall-all-btn"
              className="h-7 text-xs"
              disabled={busyAction}
              onClick={() => void handleUninstallAll()}
            >
              <Trash2 className="h-3.5 w-3.5 mr-1" />
              {t('彻底卸载全部增强组件')}
            </Button>
          </div>
        </div>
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
              {t('免费版可完整体验每部视频前 60%（最长 5 分钟）的影音深度增强')}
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
        data-testid="av-enhance-filter-bar"
        className="shrink-0 flex flex-wrap items-center gap-3 px-3 py-2 rounded-lg border border-border/60 bg-muted/15 text-xs"
      >
        <input
          type="text"
          value={directoryPrefix}
          onChange={e => setDirectoryPrefix(e.target.value)}
          placeholder={t('按子目录筛选（可选）')}
          data-testid="av-enhance-dir-filter"
          className="h-7 px-2.5 rounded-md border border-border bg-background text-xs min-w-[160px] flex-1 max-w-[260px]"
        />
        <label className="flex items-center gap-1.5 text-muted-foreground">
          <span>{t('视频时长范围')}</span>
          <select
            value={maxDurationSec}
            onChange={e => setMaxDurationSec(Number(e.target.value))}
            data-testid="av-enhance-duration-filter"
            className="h-7 px-2 rounded-md border border-border bg-background text-xs text-foreground"
          >
            <option value={300}>{t('5 分钟以内')}</option>
            <option value={600}>{t('10 分钟以内（默认）')}</option>
            <option value={1800}>{t('30 分钟以内')}</option>
            <option value={86400}>{t('不限时长')}</option>
          </select>
        </label>
        <label
          className={cn(
            'flex items-center gap-1.5',
            effectiveSearchDegraded ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
          )}
          title={effectiveSearchDegraded ? t('深度检索将在本轮增强完成后恢复') : undefined}
        >
          <input
            type="checkbox"
            data-testid="av-enhance-mood-filter"
            disabled={effectiveSearchDegraded}
            checked={avMoodFilterEnabled}
            onChange={e => setAvMoodFilterEnabled(e.target.checked)}
          />
          <span>{t('按音画氛围筛选')}</span>
        </label>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-[var(--surface-band-border)] bg-card">
        {items.length === 0 ? (
          <div
            data-testid="av-enhance-empty-list"
            className="p-8 text-center space-y-1 text-xs text-muted-foreground"
          >
            <div className="font-semibold text-foreground">
              {t('当前筛选条件下暂无待增强视频。')}
            </div>
            <p>{t('可调整时长范围或子目录筛选条件查看更多视频。')}</p>
          </div>
        ) : (
          <div className="divide-y divide-[var(--surface-band-border)]/70">
            {items.map(item => {
              const totalChunks = Math.max(1, item.stage2ChunkCount)
              const pct =
                item.stage2Status === 'done'
                  ? 100
                  : Math.min(100, Math.round((item.stage2CommittedChunkCount / totalChunks) * 100))
              const isLockedPro =
                !isPro && (item.segIndex > 0 || item.stage2Status === 'locked_pro')
              const noEffectiveAudio = !item.hasAudioStream || !item.hasEffectiveAudio
              const stageErrText =
                item.stage2Status === 'failed'
                  ? resolveAvEnhanceStageErrorLabel(item.stage2ErrorCode)
                  : item.stage3Status === 'failed'
                    ? resolveAvEnhanceStageErrorLabel(item.stage3ErrorCode)
                    : ''
              const latestAnchorSec =
                item.startSec + Math.max(0, item.stage2CommittedChunkCount - 1) * 20

              return (
                <div
                  key={`${item.fileFingerprint}-${item.segIndex}`}
                  data-testid={`av-enhance-row-${item.fileFingerprint}-${item.segIndex}`}
                  className="px-4 py-3 space-y-2 hover:bg-muted/30 transition-colors"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-foreground truncate">
                          {item.fileFingerprint}
                        </span>
                        <span className="text-[11px] font-mono text-muted-foreground">
                          {formatSecToTimestamp(item.startSec)} –{' '}
                          {formatSecToTimestamp(item.endSec)}
                        </span>
                        {item.stage2Status === 'processing' && (
                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-600 dark:text-cyan-400">
                            {t('增强中')} {pct}%
                          </span>
                        )}
                        {item.stage2Status === 'done' && (
                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                            {t('已完成音画索引')}
                          </span>
                        )}
                        {isLockedPro && (
                          <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                            {t('超出体验范围部分暂未建立深度索引')}
                          </span>
                        )}
                      </div>
                      {noEffectiveAudio && (
                        <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                          <VolumeX className="h-3 w-3 shrink-0" />
                          <span>{t('未检测到有效音轨，已跳过音频分析')}</span>
                        </div>
                      )}
                      {stageErrText && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-400">
                          {stageErrText}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {onJumpToTimestamp && item.stage2CommittedChunkCount > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`av-enhance-jump-${item.fileFingerprint}-${item.segIndex}`}
                          className="h-7 text-xs"
                          onClick={() => onJumpToTimestamp(item.fileFingerprint, latestAnchorSec)}
                        >
                          {t('跳转至 {time}', { time: formatSecToTimestamp(latestAnchorSec) })}
                        </Button>
                      )}
                      {isLockedPro ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid={`av-enhance-unlock-${item.fileFingerprint}-${item.segIndex}`}
                          className="h-7 text-xs border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 font-semibold"
                          onClick={onOpenUpgradeDialog}
                        >
                          {t('👑 解锁整片增强')}
                        </Button>
                      ) : item.stage2Status !== 'done' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid={`av-enhance-prioritize-${item.fileFingerprint}-${item.segIndex}`}
                          className="h-7 text-xs"
                          disabled={busyAction}
                          onClick={() => void handlePrioritize(item)}
                        >
                          {t('置顶优先')}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="h-2 w-full rounded-full bg-muted/80 overflow-hidden">
                    <div
                      className={cn(
                        'h-full rounded-full transition-all duration-300',
                        item.stage2Status === 'processing'
                          ? 'bg-cyan-500'
                          : isLockedPro
                            ? 'bg-amber-500/50'
                            : 'bg-emerald-500'
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
