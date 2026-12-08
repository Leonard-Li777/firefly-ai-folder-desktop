import React from 'react'

import { MaterialIcon, cn } from '../../lib/utils'
import { formatVideoTimestamp, computeHighlightPercent } from '../../lib/video-preview-utils'
import { t } from '@app/languages'

interface StreamVideoControlsProps {
  currentSec: number
  durationSec: number | null
  playing: boolean
  muted: boolean
  volume: number
  highlightRange?: [number, number]
  /** 是否处于全屏播放，决定全屏按钮的图标与提示文案 */
  fullscreen?: boolean
  onTogglePlay: () => void
  onSeek: (targetSec: number) => void
  onToggleMute: () => void
  onVolumeChange: (volume: number) => void
  onToggleFullscreen: () => void
}

/** 兼容模式下的受控播放条：只展示大白话文案，不暴露任何编码/封装术语 */
export const StreamVideoControls: React.FC<StreamVideoControlsProps> = ({
  currentSec,
  durationSec,
  playing,
  muted,
  volume,
  highlightRange,
  fullscreen,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onVolumeChange,
  onToggleFullscreen
}) => {
  const canSeek = typeof durationSec === 'number' && durationSec > 0
  const total = canSeek ? (durationSec as number) : 0
  const percent = canSeek ? Math.min(100, Math.max(0, (currentSec / total) * 100)) : 0
  const highlightStyle = (() => {
    if (!canSeek || !highlightRange) return null
    const { left, width } = computeHighlightPercent(highlightRange[0], highlightRange[1], total)
    return { left: `${left}%`, width: `${width}%` }
  })()

  return (
    <div
      className={cn(
        'w-full flex flex-col gap-1.5 bg-muted/50 rounded-lg border border-border/60',
        fullscreen ? 'max-w-none px-4 py-3 bg-background/85' : 'max-w-2xl px-1 py-2'
      )}
    >
      <div className="relative flex items-center h-4">
        {highlightStyle && (
          <div
            className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-1.5 bg-primary/25 rounded-full pointer-events-none"
            style={highlightStyle}
          />
        )}
        <input
          type="range"
          aria-label={t('播放进度')}
          min={0}
          max={canSeek ? total : 0}
          step={0.1}
          value={canSeek ? Math.min(currentSec, total) : 0}
          disabled={!canSeek}
          onChange={e => onSeek(Number(e.target.value))}
          className={cn(
            'relative z-10 w-full h-1.5 accent-primary cursor-pointer',
            !canSeek && 'cursor-not-allowed opacity-50'
          )}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
          <button
            type="button"
            aria-label={playing ? t('暂停') : t('播放')}
            onClick={onTogglePlay}
            className="p-1 rounded hover:text-primary shrink-0"
          >
            <MaterialIcon icon={playing ? 'pause' : 'play_arrow'} className="text-base" />
          </button>
          <span className="font-mono tabular-nums whitespace-nowrap">
            {formatVideoTimestamp(currentSec)}
          </span>
          <span className="whitespace-nowrap">/</span>
          <span className="font-mono tabular-nums whitespace-nowrap">
            {canSeek ? formatVideoTimestamp(total) : '--:--'}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          <button
            type="button"
            aria-label={muted ? t('取消静音') : t('静音')}
            onClick={onToggleMute}
            className="p-1 rounded hover:text-primary shrink-0"
          >
            <MaterialIcon icon={muted ? 'volume_off' : 'volume_up'} className="text-base" />
          </button>
          <input
            type="range"
            aria-label={t('音量')}
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={e => onVolumeChange(Number(e.target.value))}
            className="w-14 sm:w-16 h-1 accent-primary shrink-0"
          />
          {/* 软解提示默认收成图标，hover 才展开文案，给播放条省出空间 */}
          <span className="group relative flex items-center shrink-0">
            <span
              role="img"
              aria-label={t('软解模式播放中')}
              className="p-1 rounded text-muted-foreground cursor-help hover:text-primary"
            >
              <MaterialIcon icon="info" className="text-base" />
            </span>
            <span
              role="tooltip"
              className="pointer-events-none invisible absolute bottom-full left-1/2 z-20 mb-1 -translate-x-1/2 whitespace-nowrap rounded border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground opacity-0 shadow-md transition-opacity duration-150 group-hover:visible group-hover:opacity-100"
            >
              {t('软解模式播放中')}
            </span>
          </span>
          <button
            type="button"
            aria-label={fullscreen ? t('退出全屏') : t('全屏播放')}
            onClick={onToggleFullscreen}
            className="p-1 rounded hover:text-primary shrink-0"
            title={fullscreen ? t('退出全屏') : t('全屏播放')}
          >
            <MaterialIcon
              icon={fullscreen ? 'fullscreen_exit' : 'fullscreen'}
              className="text-base"
            />
          </button>
        </div>
      </div>
      <span className="sr-only">{percent.toFixed(1)}%</span>
    </div>
  )
}
