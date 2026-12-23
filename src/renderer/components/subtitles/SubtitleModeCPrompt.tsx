/**
 * 实时双语字幕播放期大白话引导条 (Ticket 06 / Spec §2.4 & AC-9)
 *
 * 严格约束：
 * - 零工程黑话（严禁出现 RTF/TTFT/VAD/GGUF/llama-server/Mode A/B/C 等）
 * - 全部使用构建期静态字面量 `t('...')`，严禁动态变量入参
 * - `model_missing` / `model_downloading` / `model_corrupted` / `model_aux_file_missing`
 *   仅展示清晰修复/下载进度指引，绝不入队
 */

import React from 'react'
import type { ModeCReason, SubtitleModelReadiness } from '@firefly/types'
import { t } from '@app/languages'
import { Button } from '../ui/button'
import { MaterialIcon, cn } from '../../lib/utils'

export interface SubtitleModeCPromptProps {
  modelReadiness: SubtitleModelReadiness
  modelDownloadProgress?: number
  modeCReason: ModeCReason | null
  needsUserPromptForQueue: boolean
  autoBgExtractEnabled: boolean
  onEnqueueImmediate: () => void
  onEnqueueBackground: () => void
  onDismiss: () => void
  onToggleAutoBgExtract: (enabled: boolean) => void
  onOpenModelSetup?: () => void
  className?: string
}

export const SubtitleModeCPrompt: React.FC<SubtitleModeCPromptProps> = ({
  modelReadiness,
  modelDownloadProgress,
  modeCReason,
  needsUserPromptForQueue,
  autoBgExtractEnabled,
  onEnqueueImmediate,
  onEnqueueBackground,
  onDismiss,
  onToggleAutoBgExtract,
  onOpenModelSetup,
  className
}) => {
  // 1. 模型未就绪/下载中/损坏/缺失辅助文件：仅展示修复或下载进度指引，绝不提供入队入口
  if (modelReadiness !== 'ready') {
    const progressPct =
      typeof modelDownloadProgress === 'number' && Number.isFinite(modelDownloadProgress)
        ? Math.max(0, Math.min(100, Math.round(modelDownloadProgress * 100)))
        : null

    let titleText: string
    let descText: string
    let actionLabel: string | null = null

    if (modelReadiness === 'model_downloading') {
      titleText = t('字幕翻译组件正在下载')
      descText = t('下载完成后即可自动开启双语字幕，请稍候。')
    } else if (modelReadiness === 'model_corrupted') {
      titleText = t('字幕翻译组件文件异常')
      descText = t('检测到本地翻译组件已损坏，需要重新修复后才能生成字幕。')
      actionLabel = t('前往修复组件')
    } else if (modelReadiness === 'model_aux_file_missing') {
      titleText = t('字幕翻译组件缺少必要文件')
      descText = t('部分配套文件尚未就绪，请补全组件后再开启双语字幕。')
      actionLabel = t('前往补全组件')
    } else {
      titleText = t('尚未安装字幕翻译组件')
      descText = t('安装本地翻译组件后，即可为视频生成双语对照字幕。')
      actionLabel = t('前往下载组件')
    }

    return (
      <div
        data-testid="subtitle-model-readiness-banner"
        data-readiness={modelReadiness}
        className={cn(
          'w-full max-w-2xl rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs flex items-center justify-between gap-3',
          className
        )}
      >
        <div className="flex items-start gap-2 min-w-0">
          <MaterialIcon
            icon={modelReadiness === 'model_downloading' ? 'downloading' : 'build_circle'}
            className="text-amber-600 dark:text-amber-400 text-base shrink-0 mt-0.5"
          />
          <div className="min-w-0">
            <div className="font-medium text-foreground">{titleText}</div>
            <div className="text-muted-foreground mt-0.5">
              {descText}
              {progressPct !== null && modelReadiness === 'model_downloading' && (
                <span className="ml-1.5 font-mono tabular-nums">{`${progressPct}%`}</span>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {actionLabel && onOpenModelSetup && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="subtitle-open-model-setup-btn"
              onClick={onOpenModelSetup}
              className="shrink-0 h-7 text-xs"
            >
              {actionLabel}
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            data-testid="subtitle-model-readiness-dismiss-btn"
            aria-label={t('关闭')}
            title={t('关闭')}
            onClick={onDismiss}
            className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <MaterialIcon icon="close" className="text-sm" />
          </Button>
        </div>
      </div>
    )
  }

  // 2. 仅当需要向用户确认入队（设备性能不足以实时翻译且未开启自动后台提取）时展示大白话引导
  if (!needsUserPromptForQueue) {
    return null
  }

  const promptTitle =
    modeCReason === 'resource_pressure'
      ? t('当前设备较繁忙，建议改为离线提取双语字幕')
      : t('当前设备暂不支持边播边译，建议改为队列提取字幕')

  return (
    <div
      data-testid="subtitle-mode-c-prompt"
      className={cn(
        'w-full max-w-2xl rounded-lg border border-border bg-card px-3.5 py-3 text-xs shadow-sm space-y-2.5',
        className
      )}
    >
      <div className="flex items-start gap-2">
        <MaterialIcon icon="subtitles" className="text-primary text-base shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-medium text-foreground">{promptTitle}</div>
          <p className="text-muted-foreground leading-relaxed">
            {t('提前提取完成后，再次播放该视频即可流畅显示完整双语字幕，无需等待。')}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          data-testid="subtitle-prompt-enqueue-immediate"
          onClick={onEnqueueImmediate}
          className="h-7 text-xs"
        >
          {t('加入队列并立即提取')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="subtitle-prompt-enqueue-background"
          onClick={onEnqueueBackground}
          className="h-7 text-xs"
        >
          {t('稍后空闲时提取')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="subtitle-prompt-dismiss"
          onClick={onDismiss}
          className="h-7 text-xs text-muted-foreground"
        >
          {t('暂不提取')}
        </Button>
      </div>

      <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer select-none">
        <input
          type="checkbox"
          data-testid="subtitle-prompt-auto-bg-checkbox"
          checked={autoBgExtractEnabled}
          onChange={e => onToggleAutoBgExtract(e.target.checked)}
          className="rounded border-border"
        />
        <span>{t('以后遇到此类视频自动在空闲时提取字幕')}</span>
      </label>
    </div>
  )
}
