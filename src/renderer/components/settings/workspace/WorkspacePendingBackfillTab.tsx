// @doc-anchor: docs/specs/unified-analysis-queue-and-pending-settings-refactor-spec.md
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronRight, RefreshCw } from 'lucide-react'
import type { ResolvedWeMMConfig, WeMMModuleId, WorkspaceDirectory } from '@firefly/types'
import { UserTier } from '@firefly/types'
import { LogCategory, logger, resolveWorkspaceAutoIdleBackfillEnabled } from '@firefly/shared'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { Switch } from '../../ui/switch'
import { toast } from '../../common/Toast'
import { cn } from '../../../lib/utils'
import { useAnalysisQueueStore, type QueueTabId } from '../../../stores/analysis-queue-store'
import { useEngineStore } from '../../../stores/engine-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { useSettingsStore } from '../../../stores/settings-store'
import { useTierStore } from '../../../stores/tier-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { useWorkspaceRuntimeContext } from '../../../stores/workspace-runtime-context-store'
import {
  fetchWorkspacePendingBackfillVideos,
  fetchWorkspaceRecoveryQueue,
  submitWorkspacePolicyMutation
} from '../../../lib/workspace-policy/workspace-ai-client'
import {
  STAGE2_MODULE_ID,
  STAGE3_MODULE_ID,
  detectNonWindowsPlatform,
  getModuleManifestBytes
} from './av-enhance-panel-helpers'

export interface WorkspacePendingBackfillTabProps {
  workspace: WorkspaceDirectory
  isActive?: boolean
  initialSubTab?: 'videos' | 'env' | 'av_enhance'
  onNavigateTab?: (tabId: 'basic_ai_engine') => void
  onClose?: () => void
}

/** 静态徽标常量（严禁进入翻译字典） */
const PRO_BADGE_TEXT = '★ PRO'
const DEFAULT_MAX_DURATION_SEC = 86400

type HardwareSupportTier = 'FULL' | 'PARTIAL' | 'UNSUPPORTED'

interface AvEnhanceSummaryItem {
  stage2Status?: string
  stage3Status?: string
}

interface AvEnhanceBridgeLike {
  getResolvedConfig: (
    workspaceId: string
  ) => Promise<{ ok: true; config: ResolvedWeMMConfig } | { ok: false; message?: string }>
  listPendingVideos: (
    workspaceId: string,
    filter?: { directoryPrefix?: string; maxDurationSec?: number }
  ) => Promise<{ ok: true; items: AvEnhanceSummaryItem[] } | { ok: false; message?: string }>
  getActiveProgress?: () => Promise<
    | {
        ok: true
        running: boolean
        workspaceId?: string
        current?: { stage?: string } | null
      }
    | { ok: false }
  >
  clearDegradation?: (workspaceId: string) => Promise<{ ok: true } | { ok: false }>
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

function formatMbToGb(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0.0 GB'
  return `${(mb / 1024).toFixed(1)} GB`
}

function isModuleUpdateAvailable(mod: any): boolean {
  if (!mod) return false
  return (
    mod.auto_upgrade_state === 'update_available' ||
    mod.hasUpdate === true ||
    mod.updateAvailable === true
  )
}

function countIncompleteAvItems(items: AvEnhanceSummaryItem[]): number {
  let count = 0
  for (const item of items) {
    const s2Done = item.stage2Status === 'done' || item.stage2Status === 'skipped'
    const s3Done = item.stage3Status === 'done' || item.stage3Status === 'skipped'
    if (!s2Done || !s3Done) count += 1
  }
  return count
}

interface PluginObservationCardProps {
  testId: string
  title: string
  subtitle: string
  supported: boolean
  installed: boolean
  quarantined: boolean
  connectionText: string
  loadedModelText: string
  vramUsageText: string
  onOpenPluginCenter: () => void
}

const PluginObservationCard: React.FC<PluginObservationCardProps> = ({
  testId,
  title,
  subtitle,
  supported,
  installed,
  quarantined,
  connectionText,
  loadedModelText,
  vramUsageText,
  onOpenPluginCenter
}) => {
  return (
    <div
      data-testid={testId}
      className="p-3.5 rounded-xl border border-border bg-muted/25 flex flex-col gap-3"
    >
      <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-border/70">
        <div className="min-w-0">
          <div className="text-xs font-bold text-foreground">{title}</div>
          <div className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{subtitle}</div>
        </div>
        <div className="shrink-0">
          {!supported ? (
            <span className="inline-flex items-center px-2 py-0.5 rounded bg-card border border-border text-xs text-muted-foreground font-medium whitespace-nowrap">
              {t('硬件不支持')}
            </span>
          ) : !installed ? (
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs font-semibold gap-1 shrink-0"
              onClick={onOpenPluginCenter}
            >
              <span>{t('去插件中心安装')}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </Button>
          ) : (
            <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 text-xs font-semibold whitespace-nowrap">
              {t('已安装')}
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-y-2 gap-x-3 text-xs">
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted-foreground">{t('连接与运行状态')}</span>
          <div className="truncate">
            {!supported ? (
              <span className="text-muted-foreground">{t('不可用')}</span>
            ) : !installed ? (
              <span className="text-muted-foreground">{t('未安装')}</span>
            ) : quarantined ? (
              <span className="text-rose-600 dark:text-rose-400 font-medium">
                {t('连接中断 · 保护暂停')}
              </span>
            ) : (
              <span className="text-foreground font-medium">{connectionText}</span>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted-foreground">{t('健康状态')}</span>
          <div>
            {!supported || !installed ? (
              <span className="text-muted-foreground">—</span>
            ) : quarantined ? (
              <span className="text-rose-600 dark:text-rose-400 font-semibold">
                {t('异常（需重启引擎）')}
              </span>
            ) : (
              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                {t('健康')}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted-foreground">{t('当前加载模型')}</span>
          <div
            className="truncate"
            title={!supported || !installed ? t('未加载') : loadedModelText}
          >
            {!supported || !installed ? (
              <span className="text-muted-foreground">{t('未加载')}</span>
            ) : (
              <span className="text-foreground font-medium">{loadedModelText}</span>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-muted-foreground">{t('显存占用')}</span>
          <div>
            {!supported || !installed || quarantined ? (
              <span className="font-mono text-muted-foreground">{t('0.0 GB（未占用）')}</span>
            ) : (
              <span className="font-mono text-foreground font-medium">{vramUsageText}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 目录设置 · 待补分析文件（纯粹化三卡片架构）
 * - 卡片 1：当前目录待补全概况（三联磁贴直达统一分析队列对应页签）
 * - 卡片 2：空闲时自动补全（目录级 autoIdleBackfillEnabled 开关）
 * - 卡片 3：影音深度增强插件与环境管理（硬件显存三级检测 + 条件横幅 + 双插件 5 维运行态观测）
 */
export const WorkspacePendingBackfillTab: React.FC<WorkspacePendingBackfillTabProps> = ({
  workspace,
  isActive = true,
  onClose
}) => {
  const workspaceIdStr = String(workspace.id)
  const mountedRef = useRef(true)

  const runtimeSnapshot = useWorkspaceRuntimeContext(s => s.snapshot)
  const storeTier = useTierStore(s => s.tier)
  const tierReady = runtimeSnapshot !== null || Boolean(storeTier)
  const isPro = runtimeSnapshot?.isProTier ?? (storeTier ?? UserTier.FREE) !== UserTier.FREE

  const modules = usePluginCenterStore(s => s.modules)
  const loadModules = usePluginCenterStore(s => s.loadModules)
  const engineSnapshot = useEngineStore(s => s.snapshot)

  const [envCount, setEnvCount] = useState(0)
  const [videoCount, setVideoCount] = useState(0)
  const [avPendingCount, setAvPendingCount] = useState(0)
  const [avConfig, setAvConfig] = useState<ResolvedWeMMConfig | null>(null)
  const [avRunning, setAvRunning] = useState(false)
  const [avRunningStage, setAvRunningStage] = useState<'embed' | 'video' | null>(null)
  const [busyRestart, setBusyRestart] = useState(false)

  const rawWorkspaceConfig = workspace.workspace_config ?? (workspace as any)?.config
  const [autoIdleBackfillEnabled, setAutoIdleBackfillEnabled] = useState<boolean>(() =>
    resolveWorkspaceAutoIdleBackfillEnabled(rawWorkspaceConfig)
  )
  const [savingAutoIdle, setSavingAutoIdle] = useState(false)

  useEffect(() => {
    setAutoIdleBackfillEnabled(resolveWorkspaceAutoIdleBackfillEnabled(rawWorkspaceConfig))
  }, [workspace.id, rawWorkspaceConfig])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadData = useCallback(async () => {
    if (workspace?.id == null) return
    const bridge = getAvEnhanceBridge()
    const logLoadWarn = (tag: string) => (err: unknown) => {
      logger.warn(
        LogCategory.RENDERER,
        `[WorkspacePendingBackfillTab] ${tag} 失败 (ws=${workspaceIdStr}):`,
        err
      )
      return null
    }
    try {
      const [videoRes, envRes, cfgRes, avListRes, activeRes] = await Promise.all([
        fetchWorkspacePendingBackfillVideos(workspace.id).catch(
          logLoadWarn('fetchWorkspacePendingBackfillVideos')
        ),
        fetchWorkspaceRecoveryQueue(workspace.id).catch(logLoadWarn('fetchWorkspaceRecoveryQueue')),
        bridge
          ? bridge
              .getResolvedConfig(workspaceIdStr)
              .catch(logLoadWarn('avEnhance.getResolvedConfig'))
          : Promise.resolve(null),
        bridge
          ? bridge
              .listPendingVideos(workspaceIdStr, { maxDurationSec: DEFAULT_MAX_DURATION_SEC })
              .catch(logLoadWarn('avEnhance.listPendingVideos'))
          : Promise.resolve(null),
        bridge && typeof bridge.getActiveProgress === 'function'
          ? bridge.getActiveProgress().catch(logLoadWarn('avEnhance.getActiveProgress'))
          : Promise.resolve(null)
      ])
      if (!mountedRef.current) return

      if (videoRes?.success) {
        setVideoCount(Array.isArray(videoRes.items) ? videoRes.items.length : 0)
      }
      if (envRes?.success) {
        const items = Array.isArray(envRes.items) ? envRes.items : []
        setEnvCount(items.filter(it => !it.isPendingVideo).length)
      }
      if (cfgRes && cfgRes.ok) {
        setAvConfig(cfgRes.config)
      }
      if (avListRes && avListRes.ok) {
        setAvPendingCount(countIncompleteAvItems(avListRes.items || []))
      }
      if (activeRes && activeRes.ok) {
        const activeForWs =
          activeRes.running &&
          (!activeRes.workspaceId || String(activeRes.workspaceId) === workspaceIdStr)
        setAvRunning(activeForWs)
        if (activeForWs) {
          const stage = activeRes.current?.stage
          setAvRunningStage(stage === 'stage3' ? 'video' : stage === 'stage2' ? 'embed' : null)
        } else {
          setAvRunningStage(null)
        }
      }
    } catch {
      // 数据拉取失败时保留当前显示值，避免界面闪烁
    }
  }, [workspace?.id, workspaceIdStr])

  useEffect(() => {
    if (!isActive) return
    void loadData()
    void loadModules?.()
  }, [isActive, loadData, loadModules])

  useEffect(() => {
    const bridge = getAvEnhanceBridge()
    if (!bridge) return
    const unsubConfig = bridge.onConfigChanged?.(payload => {
      if (String(payload.workspaceId) === workspaceIdStr && mountedRef.current) {
        setAvConfig(payload.config)
        void loadData()
      }
    })
    const unsubVram = bridge.onVramRecovered?.(payload => {
      if (String(payload.workspaceId) === workspaceIdStr && mountedRef.current) {
        setAvConfig(payload.config)
        void loadData()
      }
    })
    return () => {
      unsubConfig?.()
      unsubVram?.()
    }
  }, [workspaceIdStr, loadData])

  const closeSettingsModal = useCallback(() => {
    onClose?.()
    void useSettingsStore.getState().closeWorkspaceSettings?.()
  }, [onClose])

  const handleJumpToQueue = useCallback(
    (tab: QueueTabId) => {
      closeSettingsModal()
      void useAnalysisQueueStore.getState().openAndLocateQueue({
        tab,
        workspaceId: workspace.id,
        highlight: false
      })
    },
    [closeSettingsModal, workspace.id]
  )

  const handleOpenPluginCenter = useCallback(() => {
    closeSettingsModal()
    void usePluginCenterStore.getState().openOverlay?.({ focusSlot: 'av_enhance' })
  }, [closeSettingsModal])

  const handleOpenUpgradeDialog = useCallback(() => {
    useTierStore.getState().openUpgradeDialog()
  }, [])

  const handleToggleAutoIdle = useCallback(
    async (next: boolean) => {
      if (workspace.id == null) return
      const prev = autoIdleBackfillEnabled
      setAutoIdleBackfillEnabled(next)
      setSavingAutoIdle(true)
      try {
        const res = await submitWorkspacePolicyMutation(workspace.id, {
          autoIdleBackfillEnabled: next
        } as Parameters<typeof submitWorkspacePolicyMutation>[1])
        if (!res?.success) {
          if (mountedRef.current) setAutoIdleBackfillEnabled(prev)
          toast.error(t('更新空闲自动补全设置失败，请稍后重试'))
        } else {
          const vdStore = useVirtualDirectoryStore.getState()
          const patchConfig = (raw: unknown): Record<string, unknown> => {
            if (typeof raw === 'string') {
              try {
                const parsed = JSON.parse(raw)
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  return { ...(parsed as Record<string, unknown>), autoIdleBackfillEnabled: next }
                }
              } catch {
                // ignore malformed json
              }
            } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              return { ...(raw as Record<string, unknown>), autoIdleBackfillEnabled: next }
            }
            return { autoIdleBackfillEnabled: next }
          }
          const nextCfg = patchConfig(rawWorkspaceConfig)
          if (vdStore.currentWorkspaceDirectory?.id === workspace.id) {
            vdStore.setCurrentWorkspaceDirectory({
              ...vdStore.currentWorkspaceDirectory,
              workspace_config: nextCfg as any
            })
          }
          if (vdStore.workspaceDirectories.some(w => w.id === workspace.id)) {
            vdStore.setWorkspaceDirectories(
              vdStore.workspaceDirectories.map(w =>
                w.id === workspace.id ? { ...w, workspace_config: nextCfg as any } : w
              )
            )
          }
          window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
          toast.success(next ? t('已开启此目录空闲时自动补全') : t('已暂停此目录空闲时自动补全'))
        }
      } catch {
        if (mountedRef.current) setAutoIdleBackfillEnabled(prev)
        toast.error(t('更新空闲自动补全设置失败，请稍后重试'))
      } finally {
        if (mountedRef.current) setSavingAutoIdle(false)
      }
    },
    [autoIdleBackfillEnabled, workspace.id]
  )

  const handleRestartEngine = useCallback(async () => {
    setBusyRestart(true)
    try {
      const eb = (window as any).electronAPI?.engineBridge
      if (typeof eb?.shutdown === 'function') {
        await eb.shutdown().catch(() => {})
      }
      if (typeof eb?.start === 'function') await eb.start()
      else if (typeof eb?.startService === 'function') await eb.startService()
      const bridge = getAvEnhanceBridge()
      if (typeof bridge?.clearDegradation === 'function') {
        await bridge.clearDegradation(workspaceIdStr).catch(() => {})
      }
      if (typeof eb?.getStatus === 'function') {
        await eb.getStatus({ recordFailure: false }).catch(() => {})
      }
      toast.success(t('正在重启本地计算引擎，请稍候片刻'))
      await loadData()
    } finally {
      if (mountedRef.current) setBusyRestart(false)
    }
  }, [workspaceIdStr, loadData])

  const moduleMap = useMemo(() => new Map(modules.map(m => [m.id, m])), [modules])
  const embedMod = moduleMap.get(STAGE2_MODULE_ID as WeMMModuleId)
  const videoMod = moduleMap.get(STAGE3_MODULE_ID as WeMMModuleId)

  const isNonWindows = detectNonWindowsPlatform()
  const physicalVramMb = avConfig?.physicalVramMb ?? 0
  const netVramMb = avConfig?.netVramMb ?? 0

  const hardwareTier: HardwareSupportTier = useMemo(() => {
    if (isNonWindows) return 'UNSUPPORTED'
    if (!avConfig) return 'UNSUPPORTED'
    if (
      avConfig.executionMode === 'unsupported' ||
      !avConfig.pluginRequirements?.canInstall ||
      (physicalVramMb > 0 && physicalVramMb < 6144)
    ) {
      return 'UNSUPPORTED'
    }
    if (avConfig.hardwareTier === 'STAGE2_ONLY' || (physicalVramMb > 0 && physicalVramMb < 8192)) {
      return 'PARTIAL'
    }
    return 'FULL'
  }, [isNonWindows, avConfig, physicalVramMb])

  const embedSupported = hardwareTier === 'FULL' || hardwareTier === 'PARTIAL'
  const videoSupported = hardwareTier === 'FULL'
  const embedInstalled = embedSupported && embedMod?.install_state === 'active'
  const videoInstalled = videoSupported && videoMod?.install_state === 'active'

  const hasPluginUpdate =
    (embedInstalled && isModuleUpdateAvailable(embedMod)) ||
    (videoInstalled && isModuleUpdateAvailable(videoMod))

  const isQuarantined = useMemo(() => {
    const raw = engineSnapshot?.raw as any
    if (raw?.arbiter?.phase === 'quarantined' || raw?.quarantined === true) return true
    if (
      avConfig &&
      hardwareTier !== 'UNSUPPORTED' &&
      avConfig.pluginRequirements?.canStart === false &&
      avConfig.executionMode !== 'paused_vram_busy'
    ) {
      return true
    }
    return false
  }, [engineSnapshot?.raw, avConfig, hardwareTier])

  const embedBytes = getModuleManifestBytes(STAGE2_MODULE_ID, modules)
  const videoBytes = getModuleManifestBytes(STAGE3_MODULE_ID, modules)
  const embedVramMb = embedBytes > 0 ? Math.round(embedBytes / (1024 * 1024)) : 0
  const videoVramMb = videoBytes > 0 ? Math.round(videoBytes / (1024 * 1024)) : 0
  const usedVramMb = useMemo(() => {
    if (isQuarantined) return 0
    let total = 0
    if (embedInstalled) total += embedVramMb
    if (videoInstalled && avRunning && avRunningStage === 'video') {
      total += videoVramMb
    }
    return physicalVramMb > 0 ? Math.min(physicalVramMb, total) : total
  }, [
    isQuarantined,
    embedInstalled,
    videoInstalled,
    avRunning,
    avRunningStage,
    embedVramMb,
    videoVramMb,
    physicalVramMb
  ])

  const usedVramPct =
    physicalVramMb > 0
      ? Math.max(0, Math.min(100, Math.round((usedVramMb / physicalVramMb) * 100)))
      : 0

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-5 gap-4">
      {/* 卡片 1：当前目录待补全概况 */}
      <section
        data-testid="pending-settings-overview-card"
        className="bg-card border border-border rounded-xl p-4 flex flex-col gap-3 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-foreground">{t('当前目录待补全概况')}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t('点击任意磁贴打开分析队列并定位至对应页签查看明细或执行快捷操作')}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            data-testid="open-analysis-queue-btn"
            className="h-8 px-3.5 rounded-lg text-xs font-semibold gap-1 shrink-0"
            onClick={() => handleJumpToQueue('main')}
          >
            <span>{t('打开文件分析队列')}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <button
            type="button"
            data-testid="overview-tile-env"
            onClick={() => handleJumpToQueue('env')}
            className="group p-3 rounded-lg border border-border bg-muted/35 hover:border-primary/50 text-left transition-all cursor-pointer flex items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('1 · 其它文件能力恢复')}</div>
              <div className="text-base font-bold font-mono text-foreground mt-0.5">
                {envCount}{' '}
                <span className="text-xs font-normal text-muted-foreground">{t('个文件')}</span>
              </div>
            </div>
            <span className="inline-flex items-center gap-0.5 text-xs text-primary font-medium shrink-0">
              <span>{t('查看')}</span>
              <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </span>
          </button>

          <button
            type="button"
            data-testid="overview-tile-videos"
            onClick={() => handleJumpToQueue('videos')}
            className="group p-3 rounded-lg border border-border bg-muted/35 hover:border-primary/50 text-left transition-all cursor-pointer flex items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <div className="text-xs text-muted-foreground">{t('2 · 长视频分段补全')}</div>
              <div className="text-base font-bold font-mono text-foreground mt-0.5">
                {videoCount}{' '}
                <span className="text-xs font-normal text-muted-foreground">{t('部待补')}</span>
              </div>
            </div>
            <span className="inline-flex items-center gap-0.5 text-xs text-primary font-medium shrink-0">
              <span>{t('查看')}</span>
              <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </span>
          </button>

          <button
            type="button"
            data-testid="overview-tile-av"
            onClick={() => handleJumpToQueue('av')}
            className="group p-3 rounded-lg border border-amber-500/25 bg-amber-500/5 hover:border-amber-500/50 text-left transition-all cursor-pointer flex items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <div className="text-xs text-amber-700 dark:text-amber-400 font-medium">
                {t('3 · 影音深度增强 · PRO')}
              </div>
              <div className="text-base font-bold font-mono text-foreground mt-0.5">
                {avPendingCount}{' '}
                <span className="text-xs font-normal text-muted-foreground">{t('项未完成')}</span>
              </div>
            </div>
            <span className="inline-flex items-center gap-0.5 text-xs text-amber-700 dark:text-amber-400 font-semibold shrink-0">
              <span>{t('查看')}</span>
              <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
            </span>
          </button>
        </div>
      </section>

      {/* 卡片 2：空闲时自动补全 */}
      <section
        data-testid="pending-settings-auto-idle-card"
        className="bg-card border border-border rounded-xl p-4 flex flex-wrap items-center justify-between gap-4 shadow-xs"
      >
        <div className="max-w-xl min-w-0">
          <h2 className="text-sm font-bold text-foreground">{t('空闲时自动补全')}</h2>
          <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
            {t(
              '自动按顺序补文件分析数据（默认优先级：其它文件能力恢复、长视频分段补全、影音深度增强）'
            )}
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t('关闭后暂停此目录的空闲自动补全，仍可随时手动触发。')}
          </p>
        </div>
        <Switch
          data-testid="auto-idle-backfill-switch"
          checked={autoIdleBackfillEnabled}
          disabled={savingAutoIdle}
          onCheckedChange={checked => void handleToggleAutoIdle(checked)}
          aria-label={t('空闲时自动补全')}
        />
      </section>

      {/* 卡片 3：影音深度增强插件与环境管理 */}
      <section
        data-testid="pending-settings-av-card"
        className="bg-card border border-border rounded-xl p-4 flex flex-col gap-3.5 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-foreground">
              {t('影音深度增强插件与环境管理')}（{PRO_BADGE_TEXT}）
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t('检测当前硬件显存支持范围，查看双插件连接、运行、模型驻留与显存占用状态')}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="open-plugin-center-btn"
            className="h-7 px-2.5 text-xs font-medium gap-1 shrink-0"
            onClick={handleOpenPluginCenter}
          >
            <span>{t('打开插件中心')}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </Button>
        </div>

        {/* 子区 A：硬件与显存支持度检测横栏（全自动，无手动重检按钮） */}
        <div
          data-testid="av-hardware-banner"
          className="p-3.5 rounded-xl bg-[var(--surface-panel-header)] border border-border flex flex-col gap-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="font-bold text-foreground">{t('硬件与显存支持检测：')}</span>
              <span className="font-mono text-muted-foreground">
                {physicalVramMb > 0
                  ? t('总显存 {total}（当前可用 {free}）', {
                      total: formatMbToGb(physicalVramMb),
                      free: formatMbToGb(netVramMb)
                    })
                  : t('自动检测中或暂未识别独立显存')}
              </span>
            </div>
            <span
              data-testid="av-hardware-tier-badge"
              className={cn(
                'px-2.5 py-0.5 rounded-full text-xs font-semibold border shrink-0',
                hardwareTier === 'FULL' &&
                  'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/25',
                hardwareTier === 'PARTIAL' &&
                  'bg-sky-500/12 text-sky-700 dark:text-sky-400 border-sky-500/25',
                hardwareTier === 'UNSUPPORTED' &&
                  'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30'
              )}
            >
              {hardwareTier === 'FULL'
                ? t('完整支持双插件')
                : hardwareTier === 'PARTIAL'
                  ? t('部分支持')
                  : t('当前设备暂不支持')}
            </span>
          </div>

          <div className="text-muted-foreground leading-relaxed">
            {hardwareTier === 'FULL'
              ? t(
                  '≥ 8 GB 显存推荐完整体验：当前显存充足，支持音画联合检索插件与长视频深度理解与分段摘要插件。'
                )
              : hardwareTier === 'PARTIAL'
                ? t(
                    '6–8 GB 兼容模式：当前显存可运行音画联合检索插件；长视频深度理解与分段摘要插件需 8 GB 以上显存。'
                  )
                : t(
                    '< 6 GB 显存不足提示：当前设备暂不支持运行影音深度增强插件（基础文字识别与长视频切片不受影响）。'
                  )}
          </div>

          <div className="flex items-center gap-2.5 pt-1">
            <span className="text-muted-foreground shrink-0">{t('显存总占用：')}</span>
            <div className="flex-1 max-w-xs h-2 rounded-full bg-card border border-border overflow-hidden">
              <div
                className="h-full bg-primary transition-all"
                style={{ width: `${usedVramPct}%` }}
              />
            </div>
            <span className="font-mono text-foreground font-medium">
              {formatMbToGb(usedVramMb)} / {formatMbToGb(physicalVramMb)}
            </span>
          </div>
        </div>

        {/* 子区 B：条件横幅（更新提示 / 保护隔离告警 / 免费版体验提示） */}
        {hasPluginUpdate && (
          <div
            data-testid="av-update-banner"
            className="px-3.5 py-2.5 rounded-lg border border-primary/30 bg-primary/8 text-xs flex flex-wrap items-center justify-between gap-2"
          >
            <span className="text-foreground">
              {t('检测到已安装的影音深度增强插件有新版本可用。')}
            </span>
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs font-semibold gap-1 shrink-0"
              onClick={handleOpenPluginCenter}
            >
              <span>{t('前往插件中心更新')}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        )}

        {isQuarantined && (
          <div
            data-testid="av-enhance-quarantined-alert"
            className="px-3.5 py-2.5 rounded-lg border border-rose-500/35 bg-rose-500/10 text-xs text-rose-700 dark:text-rose-400 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{t('检测到显卡运行通道异常，插件已进入安全保护暂停状态。')}</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyRestart}
              className="h-7 px-3 text-xs font-semibold border-rose-500/35 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 gap-1 shrink-0"
              onClick={() => void handleRestartEngine()}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('重启引擎恢复')}</span>
            </Button>
          </div>
        )}

        {/* 子区 C：双插件 5 维运行态观测双联卡（零下载速度与安装进度条） */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <PluginObservationCard
            testId="av-plugin-card-embed"
            title={t('音画联合检索插件')}
            subtitle={t('支持按画面动作与台词语义联合搜索视频片段')}
            supported={embedSupported}
            installed={embedInstalled}
            quarantined={isQuarantined}
            connectionText={avRunning ? t('已连接 · 正在处理片段') : t('已连接 · 常驻待命')}
            loadedModelText={t('音画联合多模态向量模型（已驻留）')}
            vramUsageText={
              embedVramMb > 0
                ? t('{size}（常驻槽位）', { size: formatMbToGb(embedVramMb) })
                : t('0.0 GB（未占用）')
            }
            onOpenPluginCenter={handleOpenPluginCenter}
          />
          <PluginObservationCard
            testId="av-plugin-card-video"
            title={t('长视频深度理解与分段摘要插件')}
            subtitle={t('自动提炼长视频时间轴章节与分段看点摘要')}
            supported={videoSupported}
            installed={videoInstalled}
            quarantined={isQuarantined}
            connectionText={
              avRunning && avRunningStage === 'video'
                ? t('已连接 · 深度理解中')
                : t('已连接 · 按需唤醒')
            }
            loadedModelText={
              avRunning && avRunningStage === 'video'
                ? t('长视频视觉语言理解模型（已加载）')
                : t('长视频视觉语言理解模型（空闲已释放）')
            }
            vramUsageText={
              avRunning && avRunningStage === 'video'
                ? videoVramMb > 0
                  ? t('{size}（专注槽位）', { size: formatMbToGb(videoVramMb) })
                  : t('运行中（按需分配）')
                : t('0.0 GB（空闲自动释放）')
            }
            onOpenPluginCenter={handleOpenPluginCenter}
          />
        </div>

        {tierReady && !isPro && (
          <div
            data-testid="av-free-tier-banner"
            className="px-3.5 py-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs flex flex-wrap items-center justify-between gap-2"
          >
            <span className="text-amber-800 dark:text-amber-300">
              {t('免费体验版默认增强每部视频前 60%（最长 5 分钟），升级 Pro 解锁整片深度增强。')}
            </span>
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs font-semibold bg-amber-500 hover:bg-amber-600 text-white gap-1 shrink-0"
              onClick={handleOpenUpgradeDialog}
            >
              <span>{t('升级 Pro')}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        )}
      </section>
    </div>
  )
}
