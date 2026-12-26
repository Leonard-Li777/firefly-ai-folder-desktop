import React, { useEffect, useRef, useState } from 'react'

import { MaterialIcon, cn } from '../../lib/utils'
import { formatVideoTimestamp, computeHighlightPercent } from '../../lib/video-preview-utils'
import {
  VIDEO_PLAYBACK_RATES,
  formatPlaybackRateLabel,
  normalizeMediaPlaybackRate
} from '../../stores/preview-overlay-store'
import { t } from '@app/languages'

export interface UseVideoControlsVisibilityOptions {
  /** 是否正在播放（暂停时控件常显） */
  playing: boolean
  /** 是否处于全屏播放 */
  fullscreen: boolean
  /** 控件区是否处于交互锁定态（悬停控制条、展开倍速菜单或键盘聚焦） */
  controlsLocked: boolean
  /** 播放中鼠标静止多少毫秒后自动淡出（默认 2500ms） */
  hideDelayMs?: number
}

/**
 * 统一视频播放控件的 hover fade 显隐状态机：
 * - 暂停、控件区交互锁定或菜单展开时常显
 * - 播放中鼠标移入/移动立即淡入，静止 hideDelayMs 后自动淡出；移出立即淡出
 * - 全屏播放且控件已淡出时同步隐藏鼠标指针
 */
export function useVideoControlsVisibility({
  playing,
  fullscreen,
  controlsLocked,
  hideDelayMs = 2500
}: UseVideoControlsVisibilityOptions) {
  const [hovered, setHovered] = useState(false)
  const [idleHidden, setIdleHidden] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearHideTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const scheduleHide = () => {
    clearHideTimer()
    if (!playing || controlsLocked) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setIdleHidden(true)
    }, hideDelayMs)
  }

  useEffect(() => {
    if (!playing || controlsLocked) {
      clearHideTimer()
      setIdleHidden(false)
      return
    }
    if (hovered) {
      setIdleHidden(false)
      scheduleHide()
    } else {
      clearHideTimer()
    }
    return () => clearHideTimer()
  }, [playing, controlsLocked, hovered, hideDelayMs])

  const handleMouseEnter = () => {
    setHovered(true)
    setIdleHidden(false)
    scheduleHide()
  }

  const handleMouseMove = () => {
    if (!hovered) setHovered(true)
    setIdleHidden(false)
    scheduleHide()
  }

  const handleMouseLeave = () => {
    clearHideTimer()
    setHovered(false)
    setIdleHidden(false)
  }

  const controlsVisible = !playing || controlsLocked || (hovered && !idleHidden)
  const hideCursor = fullscreen && playing && !controlsVisible

  return {
    controlsVisible,
    hideCursor,
    handleMouseEnter,
    handleMouseMove,
    handleMouseLeave
  }
}

interface StreamVideoControlsProps {
  currentSec: number
  durationSec: number | null
  playing: boolean
  muted: boolean
  volume: number
  /** 当前播放倍速（默认 1x） */
  playbackRate?: number
  highlightRange?: [number, number]
  /** 已获取字幕的时间区间（秒），在进度轨道内以满高半透明翠绿色块分段叠加渲染，并在进度条右侧展示「字幕区间」图例 */
  subtitleRanges?: ReadonlyArray<[number, number]>
  /** 是否处于全屏播放，决定全屏按钮的图标与提示文案 */
  fullscreen?: boolean
  /** 是否为软解流式播放模式（仅软解模式在进度条末尾展示软解提示图标，默认 true 兼容旧调用） */
  isSoftDecode?: boolean
  /** 快退/快进步长（秒，默认 10s） */
  seekStepSec?: number
  /** 是否以底部浮层模式叠放在视频画面上（配合 hover fade 显隐） */
  overlay?: boolean
  /** 浮层模式下的显隐状态（默认 true） */
  visible?: boolean
  /** 控件区交互态变化回调（悬停控制栏、键盘聚焦或打开倍速菜单时通知外层暂停自动隐藏） */
  onInteractionChange?: (active: boolean) => void
  onTogglePlay: () => void
  onSeek: (targetSec: number) => void
  onToggleMute: () => void
  onVolumeChange: (volume: number) => void
  onPlaybackRateChange?: (rate: number) => void
  /** 实时双语字幕开关状态与切换回调 */
  subtitleEnabled?: boolean
  subtitleLoading?: boolean
  onToggleSubtitle?: () => void
  onToggleFullscreen: () => void
}

/** 统一视频播放控制条（兼容原生播放与软解流式播放，支持快进/快退、倍速、全屏与 hover fade 浮层模式） */
export const StreamVideoControls: React.FC<StreamVideoControlsProps> = ({
  currentSec,
  durationSec,
  playing,
  muted,
  volume,
  playbackRate = 1,
  highlightRange,
  subtitleRanges,
  fullscreen,
  isSoftDecode = true,
  seekStepSec = 10,
  overlay = false,
  visible = true,
  onInteractionChange,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onVolumeChange,
  onPlaybackRateChange,
  subtitleEnabled = false,
  subtitleLoading = false,
  onToggleSubtitle,
  onToggleFullscreen
}) => {
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false)
  const [controlsHovered, setControlsHovered] = useState(false)
  const [controlsFocused, setControlsFocused] = useState(false)
  const speedMenuRef = useRef<HTMLDivElement>(null)
  const safeRate = normalizeMediaPlaybackRate(playbackRate)

  useEffect(() => {
    onInteractionChange?.(controlsHovered || controlsFocused || speedMenuOpen)
  }, [controlsHovered, controlsFocused, speedMenuOpen, onInteractionChange])

  useEffect(() => {
    return () => {
      onInteractionChange?.(false)
    }
  }, [onInteractionChange])

  useEffect(() => {
    if (!speedMenuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (speedMenuRef.current && !speedMenuRef.current.contains(e.target as Node)) {
        setSpeedMenuOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setSpeedMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [speedMenuOpen])
  const canSeek = typeof durationSec === 'number' && durationSec > 0
  const total = canSeek ? (durationSec as number) : 0
  const percent = canSeek ? Math.min(100, Math.max(0, (currentSec / total) * 100)) : 0
  const highlightStyle = (() => {
    if (!canSeek || !highlightRange) return null
    const { left, width } = computeHighlightPercent(highlightRange[0], highlightRange[1], total)
    return { left: `${left}%`, width: `${width}%` }
  })()

  const subtitleSegments = (() => {
    if (!canSeek || !Array.isArray(subtitleRanges) || subtitleRanges.length === 0) return []
    const segments: Array<{ startSec: number; endSec: number; leftPct: number; widthPct: number }> =
      []
    for (const range of subtitleRanges) {
      if (!Array.isArray(range) || range.length < 2) continue
      const rawStart = range[0]
      const rawEnd = range[1]
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue
      const startSec = Math.max(0, Math.min(total, rawStart))
      const endSec = Math.max(0, Math.min(total, rawEnd))
      if (endSec <= startSec) continue
      const leftPct = (startSec / total) * 100
      const rawWidthPct = ((endSec - startSec) / total) * 100
      const widthPct = Math.min(100 - leftPct, Math.max(0.4, rawWidthPct))
      if (widthPct <= 0) continue
      segments.push({ startSec, endSec, leftPct, widthPct })
    }
    return segments
  })()

  const safeStep = Number.isFinite(seekStepSec) && seekStepSec > 0 ? seekStepSec : 10
  const handleSeekBy = (deltaSec: number) => {
    if (!canSeek) return
    const nextSec = Math.min(total, Math.max(0, currentSec + deltaSec))
    onSeek(nextSec)
  }

  const iconBtnClass = overlay
    ? 'p-1 rounded text-white/90 hover:text-white hover:bg-white/15 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
    : 'p-1 rounded hover:text-primary disabled:opacity-40 disabled:cursor-not-allowed shrink-0'

  return (
    <div
      data-testid="video-controls-bar"
      data-visible={visible ? 'true' : 'false'}
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()}
      onMouseEnter={() => setControlsHovered(true)}
      onMouseLeave={() => setControlsHovered(false)}
      onFocus={e => {
        try {
          if (e.target instanceof HTMLElement && e.target.matches(':focus-visible')) {
            setControlsFocused(true)
          }
        } catch {
          // 兼容不支持 :focus-visible 选择器的测试环境
        }
      }}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setControlsFocused(false)
        }
      }}
      className={cn(
        'w-full flex flex-col gap-1.5',
        overlay
          ? cn(
              'absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/85 via-black/55 to-transparent text-white/90 transition-opacity duration-200 ease-out',
              fullscreen ? 'px-5 pt-8 pb-4' : 'px-3 pt-6 pb-2.5',
              visible ? 'opacity-100' : 'opacity-0 pointer-events-none'
            )
          : cn(
              'bg-muted/50 rounded-lg border border-border/60',
              fullscreen ? 'max-w-none px-4 py-3 bg-background/85' : 'max-w-2xl px-1 py-2'
            )
      )}
    >
      <div className="flex items-center gap-1.5" data-testid="stream-progress-row">
        <div className="group/progress relative flex-1 min-w-0 flex items-center h-4">
          {/* 自定义三色叠加进度轨道：底层未播轨 → 中层蓝色已播轨 → 满高半透明翠绿字幕区间层 → 顶层圆形滑块 */}
          <div
            data-testid="video-progress-track"
            aria-hidden="true"
            className={cn(
              'pointer-events-none relative w-full h-1.5 rounded-full overflow-hidden',
              overlay
                ? 'bg-neutral-950/55 ring-1 ring-white/25'
                : 'bg-foreground/15 ring-1 ring-border/60',
              !canSeek && 'opacity-50'
            )}
          >
            {highlightStyle && (
              <div
                className={cn(
                  'absolute inset-y-0 rounded-full',
                  overlay ? 'bg-primary/45' : 'bg-primary/25'
                )}
                style={highlightStyle}
              />
            )}
            <div
              data-testid="video-progress-played"
              className="absolute inset-y-0 left-0 rounded-full bg-primary"
              style={{ width: `${percent}%` }}
            />
            {subtitleSegments.length > 0 && (
              <div
                data-testid="video-subtitle-ranges"
                className="pointer-events-none absolute inset-0 z-10"
              >
                {subtitleSegments.map((seg, idx) => (
                  <div
                    key={`${seg.startSec}-${seg.endSec}-${idx}`}
                    data-testid="video-subtitle-range-segment"
                    data-start-sec={seg.startSec}
                    data-end-sec={seg.endSec}
                    className={cn(
                      'absolute inset-y-0 rounded-[1px]',
                      overlay ? 'bg-emerald-400/65' : 'bg-emerald-500/55'
                    )}
                    style={{ left: `${seg.leftPct}%`, width: `${seg.widthPct}%` }}
                  />
                ))}
              </div>
            )}
          </div>
          {/* 顶层透明原生 range 保留完整拖拽、点击定位、无障碍与键盘交互 */}
          <input
            type="range"
            data-testid="video-progress-slider"
            aria-label={t('播放进度')}
            min={0}
            max={canSeek ? total : 0}
            step={0.1}
            value={canSeek ? Math.min(currentSec, total) : 0}
            disabled={!canSeek}
            onKeyDown={e => {
              if (e.ctrlKey || e.metaKey || e.altKey) return
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                e.stopPropagation()
                handleSeekBy(e.key === 'ArrowLeft' ? -safeStep : safeStep)
              }
            }}
            onChange={e => onSeek(Number(e.target.value))}
            className={cn(
              'peer absolute inset-0 z-30 w-full h-full opacity-0 cursor-pointer',
              !canSeek && 'cursor-not-allowed'
            )}
          />
          {/* 自定义播放头圆点置于字幕线段之上（z-20），避免线段压在圆点上方 */}
          {canSeek && (
            <div
              data-testid="video-progress-thumb"
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute top-1/2 -translate-y-1/2 z-20 h-3.5 w-3.5 rounded-full bg-primary shadow-sm ring-2 transition-transform duration-100 group-hover/progress:scale-110 peer-focus-visible:ring-offset-1 peer-focus-visible:ring-offset-black/60',
                overlay ? 'ring-white/90' : 'ring-background'
              )}
              style={{ left: `calc(${percent}% - ${(percent / 100) * 14}px)` }}
            />
          )}
        </div>
        {/* 字幕区间图例：开启字幕或存在字幕区间时显示在进度条右侧 */}
        {(subtitleEnabled || subtitleSegments.length > 0) && (
          <span
            data-testid="video-subtitle-range-legend"
            className={cn(
              'inline-flex items-center gap-1 shrink-0 text-[10px] leading-none select-none whitespace-nowrap',
              overlay ? 'text-white/80' : 'text-muted-foreground'
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'inline-block h-1.5 w-2.5 rounded-full',
                overlay ? 'bg-emerald-400/80' : 'bg-emerald-500/75'
              )}
            />
            <span>{t('字幕区间')}</span>
          </span>
        )}
        {/* 软解提示图标仅在软解模式展示，置于进度条末尾，hover / focus 展开说明文案 */}
        {isSoftDecode && (
          <span
            className="group relative flex items-center shrink-0"
            data-testid="stream-soft-decode-hint"
          >
            <span
              role="img"
              tabIndex={0}
              aria-label={t('软解模式播放中')}
              className={cn(
                'p-0.5 rounded cursor-help focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary flex items-center',
                overlay
                  ? 'text-white/80 hover:text-white'
                  : 'text-muted-foreground hover:text-primary'
              )}
            >
              <MaterialIcon icon="info" className="text-base" />
            </span>
            <span
              role="tooltip"
              className="pointer-events-none invisible absolute bottom-full right-0 z-30 mb-1 whitespace-nowrap rounded border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground opacity-0 shadow-md transition-opacity duration-150 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
            >
              {t('软解模式播放中')}
            </span>
          </span>
        )}
      </div>
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs',
          overlay ? 'text-white/90' : 'text-muted-foreground'
        )}
      >
        <div className="flex items-center gap-1 shrink-0 whitespace-nowrap">
          <button
            type="button"
            data-testid="video-play-toggle"
            aria-label={playing ? t('暂停') : t('播放')}
            title={playing ? t('暂停') : t('播放')}
            onClick={onTogglePlay}
            className={iconBtnClass}
          >
            <MaterialIcon icon={playing ? 'pause' : 'play_arrow'} className="text-base" />
          </button>
          <button
            type="button"
            data-testid="video-seek-backward"
            aria-label={t('快退 10 秒')}
            title={t('快退 10 秒')}
            disabled={!canSeek}
            onClick={() => handleSeekBy(-safeStep)}
            className={iconBtnClass}
          >
            <MaterialIcon icon="replay_10" className="text-base" />
          </button>
          <button
            type="button"
            data-testid="video-seek-forward"
            aria-label={t('快进 10 秒')}
            title={t('快进 10 秒')}
            disabled={!canSeek}
            onClick={() => handleSeekBy(safeStep)}
            className={iconBtnClass}
          >
            <MaterialIcon icon="forward_10" className="text-base" />
          </button>
          <span className="font-mono tabular-nums whitespace-nowrap ml-0.5">
            {formatVideoTimestamp(currentSec)}
          </span>
          <span className="whitespace-nowrap opacity-70">/</span>
          <span className="font-mono tabular-nums whitespace-nowrap opacity-85">
            {canSeek ? formatVideoTimestamp(total) : '--:--'}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          <button
            type="button"
            aria-label={muted ? t('取消静音') : t('静音')}
            title={muted ? t('取消静音') : t('静音')}
            onClick={onToggleMute}
            className={iconBtnClass}
          >
            <MaterialIcon icon={muted ? 'volume_off' : 'volume_up'} className="text-base" />
          </button>
          <input
            type="range"
            data-testid="video-volume-slider"
            aria-label={t('音量')}
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onKeyDown={e => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.stopPropagation()
              }
            }}
            onChange={e => onVolumeChange(Number(e.target.value))}
            className="w-14 sm:w-16 h-1 accent-primary shrink-0 cursor-pointer"
          />
          {onPlaybackRateChange && (
            <div ref={speedMenuRef} className="relative flex items-center shrink-0">
              <button
                type="button"
                data-testid="stream-playback-rate-toggle"
                data-playback-rate={safeRate}
                aria-haspopup="menu"
                aria-expanded={speedMenuOpen}
                aria-label={t('播放倍速')}
                title={t('播放倍速')}
                onClick={() => setSpeedMenuOpen(prev => !prev)}
                className={cn(
                  'px-1.5 py-0.5 rounded font-mono text-[11px] tabular-nums transition-colors shrink-0',
                  overlay
                    ? safeRate !== 1
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-white/90 hover:text-white hover:bg-white/15'
                    : safeRate !== 1
                      ? 'bg-primary/15 text-primary font-medium'
                      : 'hover:text-primary hover:bg-muted/80'
                )}
              >
                {formatPlaybackRateLabel(safeRate)}
              </button>
              {speedMenuOpen && (
                <div
                  role="menu"
                  data-testid="stream-playback-rate-menu"
                  className="absolute bottom-full right-0 mb-1.5 z-30 min-w-[68px] rounded-md border border-border bg-popover text-popover-foreground p-1 shadow-md text-xs flex flex-col gap-0.5"
                >
                  {VIDEO_PLAYBACK_RATES.map(rate => {
                    const active = Math.abs(safeRate - rate) < 0.001
                    return (
                      <button
                        key={rate}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        data-testid={`stream-playback-rate-option-${rate}`}
                        onClick={() => {
                          onPlaybackRateChange(rate)
                          setSpeedMenuOpen(false)
                        }}
                        className={cn(
                          'w-full px-2 py-1 text-center font-mono text-[11px] tabular-nums rounded-sm hover:bg-accent transition-colors cursor-pointer',
                          active && 'bg-primary/15 text-primary font-semibold'
                        )}
                      >
                        {formatPlaybackRateLabel(rate)}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          {onToggleSubtitle && (
            <button
              type="button"
              data-testid="video-realtime-subtitle-toggle"
              data-subtitle-active={subtitleEnabled ? 'true' : 'false'}
              aria-pressed={subtitleEnabled}
              aria-label={subtitleEnabled ? t('关闭实时双语字幕') : t('开启实时双语字幕')}
              title={subtitleEnabled ? t('关闭实时双语字幕') : t('开启实时双语字幕')}
              onClick={onToggleSubtitle}
              className={cn(
                iconBtnClass,
                subtitleEnabled &&
                  (overlay
                    ? 'text-primary bg-white/15 hover:bg-white/25'
                    : 'text-primary bg-primary/15 hover:bg-primary/20')
              )}
            >
              <MaterialIcon
                icon={subtitleLoading && subtitleEnabled ? 'hourglass_top' : 'closed_caption'}
                className={cn('text-base', subtitleLoading && subtitleEnabled && 'animate-pulse')}
              />
            </button>
          )}
          <button
            type="button"
            data-testid="video-fullscreen-toggle"
            aria-label={fullscreen ? t('退出全屏') : t('全屏播放')}
            onClick={onToggleFullscreen}
            className={iconBtnClass}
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
