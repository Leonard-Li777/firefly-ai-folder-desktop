import React from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  HardDrive,
  Pause,
  Play,
  Sparkles,
  VolumeX,
  X
} from 'lucide-react'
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
  formatSecToTimestamp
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
  requiredModulesStatus,
  totalRequiredBytes,
  requiredDiskBytes,
  freeDiskBytes,
  hasInsufficientDiskSpace,
  loadingConfig,
  setupActionBusy = false,
  avHardwareSummary,
  resolveSetupErrorHint,
  onInstallAllRequired
}: {
  config: ResolvedWeMMConfig | null
  requiredModulesStatus: AvEnhanceRequiredModuleStatus[]
  totalRequiredBytes: number
  requiredDiskBytes: number
  freeDiskBytes: number | null
  hasInsufficientDiskSpace: boolean
  loadingConfig: boolean
  setupActionBusy?: boolean
  avHardwareSummary: AvEnhanceHardwareSummary | null
  resolveSetupErrorHint: (code: AvEnhanceSetupErrorCode | undefined) => string
  onInstallAllRequired: () => void
}) {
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
                  <div className="text-[11px] text-muted-foreground mt-0.5">{mod.description}</div>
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
            disabled={hasInsufficientDiskSpace || loadingConfig || setupActionBusy}
            onClick={onInstallAllRequired}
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

export function AvEnhanceDownloadingView({
  downloadPaused,
  setupActionBusy = false,
  requiredModulesStatus,
  onResume,
  onPause,
  onCancel
}: {
  downloadPaused: boolean
  setupActionBusy?: boolean
  requiredModulesStatus: AvEnhanceRequiredModuleStatus[]
  onResume: () => void
  onPause: () => void
  onCancel: () => void
}) {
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
                disabled={setupActionBusy}
                onClick={onResume}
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
                disabled={setupActionBusy}
                onClick={onPause}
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
              disabled={setupActionBusy}
              onClick={onCancel}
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

export function AvEnhanceVideoItemList({
  items,
  isPro,
  busyAction,
  onJumpToTimestamp,
  onOpenUpgradeDialog,
  onPrioritize
}: {
  items: AvEnhanceItem[]
  isPro: boolean
  busyAction: boolean
  onJumpToTimestamp?: (fileFingerprint: string, timestampSec: number) => void
  onOpenUpgradeDialog?: () => void
  onPrioritize: (item: AvEnhanceItem) => void
}) {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-[var(--surface-band-border)] bg-card">
      {items.length === 0 ? (
        <div
          data-testid="av-enhance-empty-list"
          className="p-8 text-center space-y-1 text-xs text-muted-foreground"
        >
          <div className="font-semibold text-foreground">{t('当前筛选条件下暂无待增强视频。')}</div>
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
            const isLockedPro = !isPro && (item.segIndex > 0 || item.stage2Status === 'locked_pro')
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
                        {formatSecToTimestamp(item.startSec)} – {formatSecToTimestamp(item.endSec)}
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
  )
}
