import React from 'react'
import { AlertTriangle, CheckCircle2, ExternalLink, Sparkles, VolumeX, X } from 'lucide-react'
import type { AvEnhanceItem, ResolvedWeMMConfig, WeMMModuleId } from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../../ui/button'
import { Badge } from '../../ui/badge'
import { cn } from '../../../lib/utils'
import { VramArbiterMeterCard, type AvEnhanceHardwareSummary } from '../VramArbiterMeterCard'
import type {
  AvEnhanceModuleId,
  AvEnhanceSetupErrorCode
} from '../../../../electron/runtime-services/ai/av-enhance-setup-lock'
import {
  STAGE2_MODULE_ID,
  resolveAvEnhanceStageErrorLabel,
  resolveExecutionModeLabel,
  formatBytesToGb,
  formatSpeed,
  formatSecToTimestamp,
  isItemCompletedForQueue,
  type AvEnhanceQueueKind,
  type AvEnhanceCompletionFilter
} from './av-enhance-panel-helpers'

export interface AvEnhanceRequiredModuleStatus {
  id: WeMMModuleId
  setupId: AvEnhanceModuleId
  name: string
  description: string
  manifestBytes: number
  installState: string
  setupErrorCode?: AvEnhanceSetupErrorCode
  progress: {
    percentage: number
    speed_bytes_per_sec: number
    is_resumed?: boolean
  }
}

export function AvEnhanceHardwareBlockedView({
  isNonWindows,
  avHardwareSummary,
  effectiveQuarantined,
  onRestartEngine
}: {
  isNonWindows: boolean
  avHardwareSummary: AvEnhanceHardwareSummary | null
  effectiveQuarantined: boolean
  onRestartEngine: () => void
}) {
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
        onRestartEngine={effectiveQuarantined ? onRestartEngine : undefined}
      />
    </div>
  )
}

export function AvEnhanceNotInstalledView({
  config,
  allModulesStatus,
  avHardwareSummary,
  onOpenPluginCenter
}: {
  config: ResolvedWeMMConfig | null
  allModulesStatus: AvEnhanceRequiredModuleStatus[]
  avHardwareSummary: AvEnhanceHardwareSummary | null
  onOpenPluginCenter: () => void
}) {
  const isStage2Only = config?.hardwareTier === 'STAGE2_ONLY'
  return (
    <div
      data-testid="av-enhance-not-installed"
      className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1"
    >
      <div className="rounded-xl border border-border/80 bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-amber-500 shrink-0" />
            <h3 className="text-sm font-bold text-foreground">{t('影音深度增强组件状态')}</h3>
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
          {t(
            '尚未完成所需增强组件安装。组件的下载、安装与卸载均在「插件中心 → 影音深度增强」中统一管理。'
          )}
        </p>

        <div className="space-y-2.5" data-testid="av-enhance-component-checklist">
          {allModulesStatus.map(mod => {
            const isStage2 = mod.id === STAGE2_MODULE_ID
            const isOptional = !isStage2 && isStage2Only
            const pct = Math.max(0, Math.min(100, Math.round(mod.progress.percentage || 0)))
            const speed = Math.max(0, mod.progress.speed_bytes_per_sec || 0)
            return (
              <div
                key={mod.id}
                data-testid={`av-enhance-module-item-${isStage2 ? 'stage2' : 'stage3'}`}
                className="flex items-start justify-between gap-3 p-3 rounded-lg border border-border/60 bg-muted/20"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <CheckCircle2
                    className={cn(
                      'h-4 w-4 shrink-0 mt-0.5',
                      mod.installState === 'active'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-muted-foreground/50'
                    )}
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        {isStage2 ? mod.name : t('长视频深度理解与分段摘要')}
                      </span>
                      {isOptional && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {t('可选扩展')}
                        </Badge>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {mod.description}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-xs font-mono text-muted-foreground">
                    {formatBytesToGb(mod.manifestBytes)}
                  </span>
                  <Badge
                    variant={mod.installState === 'active' ? 'secondary' : 'outline'}
                    className="text-[11px] font-mono"
                  >
                    {mod.installState === 'active'
                      ? t('已安装')
                      : mod.installState === 'downloading'
                        ? `${pct}%${speed > 0 ? ` · ${formatSpeed(speed)}` : ''}`
                        : t('未安装')}
                  </Badge>
                </div>
              </div>
            )
          })}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            data-testid="av-enhance-open-plugin-center-btn"
            onClick={onOpenPluginCenter}
          >
            <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
            {t('前往插件中心安装')}
          </Button>
        </div>
      </div>
      <VramArbiterMeterCard compact avEnhanceSummary={avHardwareSummary} />
    </div>
  )
}

export function AvEnhanceDownloadingView({
  allModulesStatus,
  onOpenPluginCenter
}: {
  allModulesStatus: AvEnhanceRequiredModuleStatus[]
  onOpenPluginCenter: () => void
}) {
  return (
    <div
      data-testid="av-enhance-downloading"
      className="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto pr-1"
    >
      <div className="rounded-xl border border-border/80 bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-bold text-foreground">
            {t('正在插件中心下载并校验增强组件')}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="av-enhance-open-plugin-center-btn"
            onClick={onOpenPluginCenter}
          >
            <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
            {t('前往插件中心查看')}
          </Button>
        </div>

        <div className="space-y-3">
          {allModulesStatus.map(mod => {
            const isStage2 = mod.id === STAGE2_MODULE_ID
            const pct =
              mod.installState === 'active'
                ? 100
                : Math.max(0, Math.min(100, Math.round(mod.progress.percentage || 0)))
            const speed =
              mod.installState === 'active' ? 0 : Math.max(0, mod.progress.speed_bytes_per_sec || 0)
            return (
              <div
                key={mod.id}
                className="p-3 rounded-lg border border-border/60 bg-muted/15 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-foreground">
                    {isStage2 ? mod.name : t('长视频深度理解与分段摘要')}
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {mod.installState === 'active'
                      ? t('已就绪')
                      : mod.installState !== 'downloading'
                        ? t('未安装')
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
          {t('组件下载完成后将自动完成完整性校验并激活，请耐心等待。')}
        </p>
      </div>
    </div>
  )
}

export interface AvEnhanceDisplayItem extends AvEnhanceItem {
  smartName?: string | null
  fileName?: string | null
  filePath?: string | null
}

export function AvEnhanceVideoItemList({
  items,
  queue = 'stage2',
  completionFilter = 'incomplete',
  isPro,
  busyAction,
  onJumpToTimestamp,
  onOpenUpgradeDialog,
  onPrioritize
}: {
  items: AvEnhanceDisplayItem[]
  queue?: AvEnhanceQueueKind
  completionFilter?: AvEnhanceCompletionFilter
  isPro: boolean
  busyAction: boolean
  onJumpToTimestamp?: (fileFingerprint: string, timestampSec: number) => void
  onOpenUpgradeDialog?: () => void
  onPrioritize: (item: AvEnhanceDisplayItem) => void
}) {
  const emptyTitle =
    completionFilter === 'completed'
      ? t('当前队列暂无已完成视频。')
      : completionFilter === 'incomplete'
        ? t('当前队列暂无未完成视频。')
        : t('当前筛选条件下暂无待增强视频。')

  let queueOrder = 0

  return (
    <div className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-[var(--surface-band-border)] bg-card">
      {items.length === 0 ? (
        <div
          data-testid="av-enhance-empty-list"
          className="p-8 text-center space-y-1 text-xs text-muted-foreground"
        >
          <div className="font-semibold text-foreground">{emptyTitle}</div>
          <p>{t('可切换完成状态、时长范围或子目录筛选条件查看更多视频。')}</p>
        </div>
      ) : (
        <div className="divide-y divide-[var(--surface-band-border)]/70">
          {items.map(item => {
            const isStage2Queue = queue === 'stage2'
            const isCompleted = isItemCompletedForQueue(item, queue)
            const totalChunks = Math.max(1, item.stage2ChunkCount)
            const stage2Pct =
              item.stage2Status === 'done'
                ? 100
                : Math.min(100, Math.round((item.stage2CommittedChunkCount / totalChunks) * 100))
            const isProcessing = isStage2Queue
              ? item.stage2Status === 'processing'
              : item.stage3Status === 'processing'
            const isDone = isStage2Queue
              ? item.stage2Status === 'done'
              : item.stage3Status === 'done'
            const isSkipped = isStage2Queue
              ? item.stage2Status === 'skipped'
              : item.stage3Status === 'skipped'
            const isFailed = isStage2Queue
              ? item.stage2Status === 'failed'
              : item.stage3Status === 'failed'
            const pct = isStage2Queue
              ? stage2Pct
              : isDone || isSkipped
                ? 100
                : isProcessing
                  ? 50
                  : 0
            const isLockedPro =
              !isPro &&
              (item.segIndex > 0 ||
                item.stage2Status === 'locked_pro' ||
                item.stage3Status === 'locked_pro')
            const noEffectiveAudio = !item.hasAudioStream || !item.hasEffectiveAudio
            const stageErrText = isStage2Queue
              ? item.stage2Status === 'failed'
                ? resolveAvEnhanceStageErrorLabel(item.stage2ErrorCode)
                : ''
              : item.stage3Status === 'failed'
                ? resolveAvEnhanceStageErrorLabel(item.stage3ErrorCode)
                : item.stage2Status === 'failed'
                  ? resolveAvEnhanceStageErrorLabel(item.stage2ErrorCode)
                  : ''
            const latestAnchorSec =
              item.startSec + Math.max(0, item.stage2CommittedChunkCount - 1) * 20
            const smartName = item.smartName?.trim() || ''
            const fileName = item.fileName?.trim() || ''
            const primaryDisplayName = smartName || fileName || item.fileFingerprint
            const showRealFileName = Boolean(smartName && fileName && smartName !== fileName)
            const fullPathTitle =
              item.filePath?.trim() || fileName || smartName || item.fileFingerprint

            if (!isCompleted && !isLockedPro) {
              queueOrder += 1
            }
            const showOrderBadge = !isCompleted && !isLockedPro

            return (
              <div
                key={`${item.fileFingerprint}-${item.segIndex}`}
                data-testid={`av-enhance-row-${item.fileFingerprint}-${item.segIndex}`}
                className={cn(
                  'px-4 py-3 space-y-2 transition-colors',
                  isProcessing ? 'bg-cyan-500/8' : 'hover:bg-muted/30'
                )}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {showOrderBadge && (
                        <span
                          data-testid={`av-enhance-order-${item.fileFingerprint}-${item.segIndex}`}
                          className={cn(
                            'text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded shrink-0',
                            isProcessing
                              ? 'bg-cyan-500/20 text-cyan-700 dark:text-cyan-300'
                              : 'bg-muted text-muted-foreground'
                          )}
                        >
                          #{queueOrder}
                        </span>
                      )}
                      <span
                        data-testid={`av-enhance-title-${item.fileFingerprint}-${item.segIndex}`}
                        className="inline-block min-w-0 max-w-full text-xs font-semibold text-foreground truncate"
                        title={fullPathTitle}
                      >
                        {primaryDisplayName}
                      </span>
                      <span className="text-[11px] font-mono text-muted-foreground">
                        {formatSecToTimestamp(item.startSec)} – {formatSecToTimestamp(item.endSec)}
                      </span>
                      {isStage2Queue ? (
                        <>
                          {item.stage2Status === 'processing' && (
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 animate-pulse">
                              {t('增强中')} {pct}%
                            </span>
                          )}
                          {item.stage2Status === 'done' && (
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                              {t('已完成音画索引')}
                            </span>
                          )}
                          {item.stage2Status === 'skipped' && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                              {t('已跳过')}
                            </span>
                          )}
                          {item.stage2Status === 'pending' && !isLockedPro && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                              {item.priority > 0 ? t('优先排队中') : t('排队中')}
                            </span>
                          )}
                        </>
                      ) : (
                        <>
                          {item.stage3Status === 'processing' && (
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 animate-pulse">
                              {t('深度理解中')}
                            </span>
                          )}
                          {item.stage3Status === 'done' && (
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                              {t('已完成深度理解')}
                            </span>
                          )}
                          {item.stage3Status === 'skipped' && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                              {t('已跳过')}
                            </span>
                          )}
                          {item.stage3Status === 'pending' &&
                            !isLockedPro &&
                            (item.stage2Status === 'done' ? (
                              <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300">
                                {item.priority > 0 ? t('优先待理解') : t('排队待理解')}
                              </span>
                            ) : (
                              <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                                {t('等待音画索引完成')}
                              </span>
                            ))}
                        </>
                      )}
                      {isFailed && (
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400">
                          {t('处理失败')}
                        </span>
                      )}
                      {isLockedPro && (
                        <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                          {t('超出体验范围部分暂未建立深度索引')}
                        </span>
                      )}
                    </div>
                    {showRealFileName && (
                      <div
                        data-testid={`av-enhance-real-name-${item.fileFingerprint}-${item.segIndex}`}
                        className="text-[11px] text-muted-foreground truncate"
                        title={fullPathTitle}
                      >
                        {fileName}
                      </div>
                    )}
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
                    ) : !isCompleted && !isProcessing ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`av-enhance-prioritize-${item.fileFingerprint}-${item.segIndex}`}
                        className="h-7 text-xs"
                        disabled={busyAction}
                        onClick={() => onPrioritize(item)}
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
                      isProcessing
                        ? 'bg-cyan-500 animate-pulse'
                        : isLockedPro
                          ? 'bg-amber-500/50'
                          : isFailed
                            ? 'bg-rose-500/60'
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
  )
}

export function AvEnhanceModuleDrawer({
  stage2Installed,
  stage3Installed,
  stage2Downloading,
  stage3Downloading,
  stage2ProgressPct,
  stage3ProgressPct,
  stage2SpeedBytesPerSec = 0,
  stage3SpeedBytesPerSec = 0,
  onClose,
  onOpenPluginCenter
}: {
  stage2Installed: boolean
  stage3Installed: boolean
  stage2Downloading: boolean
  stage3Downloading: boolean
  stage2ProgressPct: number
  stage3ProgressPct: number
  stage2SpeedBytesPerSec?: number
  stage3SpeedBytesPerSec?: number
  onClose: () => void
  onOpenPluginCenter: () => void
}) {
  const hasMissingComponent = !stage2Installed || !stage3Installed

  return (
    <div
      data-testid="av-enhance-module-drawer"
      className="shrink-0 rounded-xl border border-border bg-card p-4 shadow-sm space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-foreground">{t('影音深度增强组件状态')}</span>
        <Button type="button" size="sm" variant="ghost" className="h-6 w-6 p-0" onClick={onClose}>
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      {hasMissingComponent && (
        <div
          data-testid="av-enhance-missing-component-hint"
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed"
        >
          {t(
            '检测到仍有未安装的增强组件，可前往「插件中心 → 影音深度增强」进行下载、安装或卸载管理。'
          )}
        </div>
      )}
      <div className="space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2 py-1 border-b border-border/50">
          <span>{t('音画联合检索组件')}</span>
          <span className="text-muted-foreground font-mono">
            {stage2Downloading
              ? `${t('正在安装（{percent}%）', { percent: stage2ProgressPct })}${
                  stage2SpeedBytesPerSec > 0 ? ` · ${formatSpeed(stage2SpeedBytesPerSec)}` : ''
                }`
              : stage2Installed
                ? t('已安装')
                : t('未安装')}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 py-1 border-b border-border/50">
          <span>{t('长视频深度理解与分段摘要')}</span>
          <span className="text-muted-foreground font-mono">
            {stage3Downloading
              ? `${t('正在安装（{percent}%）', { percent: stage3ProgressPct })}${
                  stage3SpeedBytesPerSec > 0 ? ` · ${formatSpeed(stage3SpeedBytesPerSec)}` : ''
                }`
              : stage3Installed
                ? t('已安装')
                : t('未安装')}
          </span>
        </div>
      </div>
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="av-enhance-open-plugin-center-btn"
          className="h-7 text-xs"
          onClick={onOpenPluginCenter}
        >
          <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
          {t('前往插件中心管理')}
        </Button>
      </div>
    </div>
  )
}
