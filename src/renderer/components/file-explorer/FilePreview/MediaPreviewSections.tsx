/**
 * 文件预览分类渲染子组件（不支持预览 / 图片 / 音频 / 文本）
 * 大文件模块化拆分：从 FilePreview.tsx 原样迁出
 */

import { logger, LogCategory } from '@firefly/shared'
import React from 'react'
import { Button } from '../../ui/button'
import { EmptyState } from '../../common/EmptyState'
import { MaterialIcon, cn } from '../../../lib/utils'
import { t } from '@app/languages'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import type { MediaFitMode } from '../../../stores/preview-overlay-store'
import { computeMediaMultimodalSideBySide, MEDIA_LAYOUT_BY_MODE } from './layout-utils'

export interface UnsupportedPreviewProps {
  fileExt: string
  handleOpenExternal: () => void
  handleShowInFolder: () => void
}

export const UnsupportedPreview: React.FC<UnsupportedPreviewProps> = ({
  fileExt,
  handleOpenExternal,
  handleShowInFolder
}) => {
  return (
    <EmptyState
      icon="visibility_off"
      title={t('当前文件类型（.{ext}）暂不支持预览', { ext: fileExt })}
      description={t(
        '该格式暂无内置预览插件，我们将持续拓展支持的类型。建议您使用外部默认关联程序打开查看。'
      )}
    >
      <div className="flex items-center gap-3">
        <Button
          onClick={handleOpenExternal}
          variant="outline"
          className="font-bold rounded-xl shadow-md"
        >
          <MaterialIcon icon="open_in_new" className="mr-1.5 text-sm" />
          {t('用系统默认程序打开')}
        </Button>
        <Button onClick={handleShowInFolder} variant="outline" className="font-bold rounded-xl">
          <MaterialIcon icon="folder_open" className="mr-1.5 text-sm" />
          {t('在文件夹中定位')}
        </Button>
      </div>
    </EmptyState>
  )
}

export interface ImagePreviewSectionProps {
  containerRef: React.Ref<HTMLDivElement>
  containerSize: { width: number; height: number }
  imageNaturalSize: { width: number; height: number } | null
  setImageNaturalSize: (size: { width: number; height: number } | null) => void
  mediaFitMode: MediaFitMode
  multimodalContent?: string | null
  isPrivate: boolean
  fileUrl: string
  fileName: string
  filePath: string
  verticalMultimodalMaxHeight: number
  maxVerticalMediaHeight: number | undefined
}

export const ImagePreviewSection: React.FC<ImagePreviewSectionProps> = ({
  containerRef,
  containerSize,
  imageNaturalSize,
  setImageNaturalSize,
  mediaFitMode,
  multimodalContent,
  isPrivate,
  fileUrl,
  fileName,
  filePath,
  verticalMultimodalMaxHeight,
  maxVerticalMediaHeight
}) => {
  const mediaLayout = MEDIA_LAYOUT_BY_MODE[mediaFitMode]
  const isSideBySide = computeMediaMultimodalSideBySide({
    containerWidth: containerSize.width,
    containerHeight: containerSize.height,
    naturalWidth: imageNaturalSize?.width,
    naturalHeight: imageNaturalSize?.height,
    mediaFitMode,
    hasMultimodalContent: Boolean(multimodalContent)
  })

  const innerClasses =
    isSideBySide === true
      ? 'flex-1 min-h-0 min-w-0 w-full flex flex-row items-stretch justify-center gap-4'
      : isSideBySide === false
        ? 'my-auto max-h-full min-h-0 min-w-0 w-full flex flex-col items-center justify-center gap-3'
        : mediaLayout.inner

  const bodyClasses =
    isSideBySide === true
      ? 'flex-1 min-h-0 min-w-0 w-full h-full flex flex-col items-center justify-center overflow-hidden gap-2'
      : isSideBySide === false
        ? 'min-h-0 max-h-full max-w-full flex flex-col items-center justify-center gap-2 shrink'
        : mediaLayout.body

  const multimodalBoxClasses =
    isSideBySide === true
      ? 'w-72 sm:w-80 max-w-[42%] h-full flex flex-col overflow-hidden px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0'
      : isSideBySide === false
        ? 'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 flex flex-col overflow-hidden'
        : mediaLayout.multimodalBox

  return (
    <div ref={containerRef} className={mediaLayout.outer}>
      <div
        data-testid="preview-media-inner"
        data-layout-direction={
          isSideBySide === true ? 'row' : isSideBySide === false ? 'col' : 'auto'
        }
        className={innerClasses}
      >
        {/* 预览内容的正文区 */}
        <div className={cn(bodyClasses, isPrivate && 'ph-no-capture')}>
          <img
            src={fileUrl}
            alt={fileName}
            className={mediaLayout.mediaElement}
            style={
              !isSideBySide && maxVerticalMediaHeight
                ? { maxHeight: `${maxVerticalMediaHeight}px` }
                : undefined
            }
            onLoad={e => {
              const { naturalWidth, naturalHeight } = e.currentTarget
              if (naturalWidth && naturalHeight) {
                setImageNaturalSize({ width: naturalWidth, height: naturalHeight })
              }
            }}
          />
        </div>
        {/* 多模态描述文本区 */}
        {multimodalContent && (
          <div
            data-testid="preview-multimodal-box"
            className={cn(multimodalBoxClasses, isPrivate && 'ph-mask')}
            style={!isSideBySide ? { maxHeight: `${verticalMultimodalMaxHeight}px` } : undefined}
          >
            <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5 shrink-0">
              <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
              <TTSActionGroup
                text={multimodalContent}
                textId={`image-multimodal-${filePath}`}
                filePath={filePath}
                fieldName="multimodalContent"
                defaultFileName={`${fileName}-description.wav`}
                compact
              />
            </div>
            <p
              className={cn(
                'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1',
                isPrivate && 'ph-mask'
              )}
            >
              {multimodalContent}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

export interface AudioPreviewSectionProps {
  audioRef: React.RefObject<HTMLAudioElement | null>
  fileUrl: string
  isPrivate: boolean
  isMediaMuted: boolean
  handleAudioPlay: (e: React.SyntheticEvent<HTMLAudioElement>) => void
  handleAudioVolumeChange: (e: React.SyntheticEvent<HTMLAudioElement>) => void
  multimodalContent?: string | null
}

export const AudioPreviewSection: React.FC<AudioPreviewSectionProps> = ({
  audioRef,
  fileUrl,
  isPrivate,
  isMediaMuted,
  handleAudioPlay,
  handleAudioVolumeChange,
  multimodalContent
}) => {
  return (
    <div className="h-full w-full overflow-y-auto p-4 flex flex-col items-center preview-scrollbar">
      <div className="my-auto flex flex-col items-center gap-4 max-w-full w-full">
        {/* 预览内容的正文区 */}
        <div
          className={cn(
            'flex flex-col items-center gap-2 max-w-md w-full shrink-0',
            isPrivate && 'ph-no-capture'
          )}
        >
          <MaterialIcon icon="audiotrack" className="text-8xl text-primary mb-2 shrink-0" />
          <audio
            ref={audioRef}
            src={fileUrl}
            controls
            muted={isMediaMuted}
            onPlay={handleAudioPlay}
            onVolumeChange={handleAudioVolumeChange}
            className="w-full shrink-0"
          >
            {t('您的浏览器不支持音频播放')}
          </audio>
        </div>
        {/* 多模态描述文本区 */}
        {multimodalContent && (
          <div
            className={cn(
              'w-full max-w-2xl px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 h-auto',
              isPrivate && 'ph-mask'
            )}
          >
            <p className="text-[11px] text-muted-foreground mb-1 font-medium">{t('多模态描述')}</p>
            <p
              className={cn(
                'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed',
                isPrivate && 'ph-mask'
              )}
            >
              {multimodalContent}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

export interface TextPreviewSectionProps {
  textContent: string
  isTruncated: boolean
  fileSize: number
  isPrivate: boolean
  formatSize: (bytes: number) => string
  handleOpenExternal: () => void
}

export const TextPreviewSection: React.FC<TextPreviewSectionProps> = ({
  textContent,
  isTruncated,
  fileSize,
  isPrivate,
  formatSize,
  handleOpenExternal
}) => {
  return (
    <div className="h-full flex flex-col overflow-hidden">
      {isTruncated && (
        <div className="flex items-center justify-between px-6 py-2.5 bg-amber-500/10 border-b border-amber-500/20 text-[11px] text-amber-700 font-medium shrink-0">
          <div className="flex items-center min-w-0">
            <MaterialIcon icon="warning" className="mr-2 text-sm text-amber-600 animate-bounce" />
            <span className="truncate">
              {t('当前文本文件体积较大（{size}），为保证流畅度系统已截断展示前 100,000 字。', {
                size: formatSize(fileSize)
              })}
            </span>
          </div>
          <button
            onClick={handleOpenExternal}
            className="px-3 py-1 bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors shadow-sm font-bold ml-3 shrink-0"
          >
            {t('打开完整文件')}
          </button>
        </div>
      )}
      {/* 预览内容的正文区（文件名与 TTS 朗读胶囊已由外层 PreviewToolbar 统一常驻承载，此处不再重复渲染） */}
      <div className={cn('flex-1 overflow-auto p-4 bg-muted/20', isPrivate && 'ph-no-capture')}>
        <pre className="text-[15px] whitespace-pre-wrap break-words text-foreground/90 dark:text-foreground/70 leading-8 tracking-wide font-sans selection:bg-primary/20">
          {textContent}
        </pre>
      </div>
    </div>
  )
}

export interface VideoDecodeFallbackProps {
  mediaLayout: { decodeFailedWrapper: string; mediaElement: string }
  staticFrameUrl: string | null
  staticFrameBroken: boolean
  setStaticFrameBroken: (broken: boolean) => void
  fileName: string
  isSideBySide: boolean | null
  maxVerticalMediaHeight: number | undefined
  handleExternalSeek: () => void
}

export const VideoDecodeFallback: React.FC<VideoDecodeFallbackProps> = ({
  mediaLayout,
  staticFrameUrl,
  staticFrameBroken,
  setStaticFrameBroken,
  fileName,
  isSideBySide,
  maxVerticalMediaHeight,
  handleExternalSeek
}) => (
  <div className={mediaLayout.decodeFailedWrapper}>
    {staticFrameUrl && !staticFrameBroken ? (
      <img
        src={staticFrameUrl}
        alt={fileName}
        className={mediaLayout.mediaElement}
        style={
          !isSideBySide && maxVerticalMediaHeight
            ? { maxHeight: `${maxVerticalMediaHeight}px` }
            : undefined
        }
        onError={() => {
          // WebP 头合法不代表整帧完整；渲染失败时回退占位图标且不立即重试同一坏帧
          logger.warn(LogCategory.RENDERER, '[视频预览] 静态帧渲染失败，回退占位图标')
          setStaticFrameBroken(true)
        }}
      />
    ) : (
      <div className="w-72 h-40 flex items-center justify-center bg-muted/40 rounded shrink-0">
        <MaterialIcon icon="movie" className="text-5xl text-muted-foreground/50" />
      </div>
    )}
    <div className="flex flex-col items-center gap-2 text-center shrink-0">
      <p className="text-xs text-muted-foreground">
        {t('无法在应用内播放此文件，可尝试在外部播放器中打开查看。')}
      </p>
      <Button onClick={handleExternalSeek} variant="outline" className="font-bold rounded-xl">
        <MaterialIcon icon="play_arrow" className="mr-1.5 text-sm" />
        {t('在外部播放器播放此片段')}
      </Button>
    </div>
  </div>
)

export interface Stage3TimelineSegment {
  startSec: number
  endSec: number
  summary?: string
  speechText?: string
  bgmDescription?: string
  moodTags?: string[]
  cameraMovement?: string[]
}

export interface Stage3TimelineSummary {
  hasEffectiveAudio: boolean
  segments: Stage3TimelineSegment[]
}

export type AvTimelineViewMode = 'follow' | 'transcript'
export type AvTimelineTrackFilter = 'all' | 'visual' | 'speech'

/**
 * 二分查找当前播放时间命中的 Stage 3 分段索引（Spec §2.4.1）：
 * - 前提：segments 已按 startSec 升序排列
 * - 定位 startSec <= t 的最后一段后，必须二次校验 t < seg.endSec
 * - 空隙、t === endSec 或超出末段均返回 -1，绝不高亮旧段或展示过期字幕
 */
export function findActiveStage3SegmentIndex(
  segments: readonly Stage3TimelineSegment[],
  currentTimeSec: number | undefined
): number {
  if (!Array.isArray(segments) || segments.length === 0) return -1
  if (
    typeof currentTimeSec !== 'number' ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < 0
  ) {
    return -1
  }
  let lo = 0
  let hi = segments.length - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].startSec <= currentTimeSec) {
      candidate = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (candidate < 0) return -1
  const seg = segments[candidate]
  return currentTimeSec < seg.endSec ? candidate : -1
}

export function normalizeSortedStage3Segments(
  summary?: Stage3TimelineSummary | null
): Stage3TimelineSegment[] {
  if (!summary || !Array.isArray(summary.segments) || summary.segments.length === 0) {
    return []
  }
  return [...summary.segments]
    .filter(
      seg =>
        seg &&
        Number.isFinite(seg.startSec) &&
        Number.isFinite(seg.endSec) &&
        seg.endSec > seg.startSec &&
        Boolean(seg.summary?.trim() || seg.speechText?.trim())
    )
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
}

function defaultFormatSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export interface VideoFollowSubtitleBarProps {
  segments: readonly Stage3TimelineSegment[]
  activeIndex: number
  isPrivate: boolean
  hasEffectiveAudio: boolean
  formatTimestamp?: (sec: number) => string
}

/**
 * 进度条正下方跟随字幕条（Spec §2.4.1）：
 * - 默认折叠，支持展开单/双行预览
 * - activeIndex === -1（空隙/末段后）不显示过期字幕
 * - 私有目录严格施加 ph-mask
 */
export const VideoFollowSubtitleBar: React.FC<VideoFollowSubtitleBarProps> = ({
  segments,
  activeIndex,
  isPrivate,
  hasEffectiveAudio,
  formatTimestamp = defaultFormatSec
}) => {
  const [expandedLines, setExpandedLines] = React.useState<0 | 1 | 2>(0)
  if (segments.length === 0) return null

  const activeSeg = activeIndex >= 0 && activeIndex < segments.length ? segments[activeIndex] : null
  const activeText = activeSeg
    ? (hasEffectiveAudio ? activeSeg.speechText?.trim() : '') || activeSeg.summary?.trim() || ''
    : ''

  return (
    <div
      data-testid="video-follow-subtitle-bar"
      data-expanded-lines={expandedLines}
      className={cn(
        'w-full max-w-2xl shrink-0 px-2.5 py-1 bg-muted/50 rounded-md border border-border/50 text-xs flex items-start gap-2',
        isPrivate && 'ph-mask'
      )}
    >
      <button
        type="button"
        data-testid="video-follow-subtitle-toggle"
        onClick={() => setExpandedLines(prev => (prev === 0 ? 1 : prev === 1 ? 2 : 0))}
        className="shrink-0 inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-primary transition-colors pt-0.5"
        title={t('切换跟随字幕展开行数')}
      >
        <MaterialIcon icon="subtitles" className="text-[13px]" />
        <span>{expandedLines === 0 ? t('字幕') : expandedLines === 1 ? t('单行') : t('双行')}</span>
      </button>
      {expandedLines > 0 && (
        <div
          data-testid="video-follow-subtitle-text"
          className={cn(
            'flex-1 min-w-0 text-foreground/85 leading-snug',
            expandedLines === 1 ? 'line-clamp-1' : 'line-clamp-2',
            isPrivate && 'ph-mask'
          )}
        >
          {activeSeg && activeText ? (
            <>
              <span className="font-mono text-[10px] text-primary mr-1.5 tabular-nums">
                [{formatTimestamp(activeSeg.startSec)}]
              </span>
              <span>{activeText}</span>
            </>
          ) : (
            <span className="text-muted-foreground/60">{t('当前时段无字幕')}</span>
          )}
        </div>
      )}
    </div>
  )
}

export interface VideoMultimodalBoxProps {
  multimodalContent?: string | null
  avStage3Summary?: Stage3TimelineSummary | null
  currentTimeSec?: number
  onJumpToTime?: (sec: number) => void
  formatTimestamp?: (sec: number) => string
  multimodalBoxClasses: string
  isPrivate: boolean
  isSideBySide: boolean | null
  verticalMultimodalMaxHeight: number
  filePath: string
  fileName: string
}

export const VideoMultimodalBox: React.FC<VideoMultimodalBoxProps> = ({
  multimodalContent,
  avStage3Summary,
  currentTimeSec,
  onJumpToTime,
  formatTimestamp = defaultFormatSec,
  multimodalBoxClasses,
  isPrivate,
  isSideBySide,
  verticalMultimodalMaxHeight,
  filePath,
  fileName
}) => {
  const sortedSegments = React.useMemo(
    () => normalizeSortedStage3Segments(avStage3Summary),
    [avStage3Summary]
  )
  const hasStage3Segments = sortedSegments.length > 0
  const hasAnySpeechText = React.useMemo(
    () => sortedSegments.some(s => Boolean(s.speechText?.trim())),
    [sortedSegments]
  )
  const hasEffectiveAudio = avStage3Summary?.hasEffectiveAudio !== false && hasAnySpeechText

  const [viewMode, setViewMode] = React.useState<AvTimelineViewMode>('follow')
  const [trackFilter, setTrackFilter] = React.useState<AvTimelineTrackFilter>('all')
  const listRef = React.useRef<HTMLDivElement | null>(null)
  const userScrollPauseUntilRef = React.useRef<number>(0)

  // 无有效语音时如果停留在 speech 筛选则回落至 all
  React.useEffect(() => {
    if (!hasEffectiveAudio && trackFilter === 'speech') {
      setTrackFilter('all')
    }
  }, [hasEffectiveAudio, trackFilter])

  const activeSegmentIndex = React.useMemo(
    () => (hasStage3Segments ? findActiveStage3SegmentIndex(sortedSegments, currentTimeSec) : -1),
    [hasStage3Segments, sortedSegments, currentTimeSec]
  )

  // 全文模式自动滚动到当前段，用户手动滚动后暂停自动滚动 4 秒
  React.useEffect(() => {
    if (!hasStage3Segments || viewMode !== 'transcript' || activeSegmentIndex < 0) return
    if (Date.now() < userScrollPauseUntilRef.current) return
    const container = listRef.current
    if (!container) return
    const el = container.querySelector(
      `[data-segment-index="${activeSegmentIndex}"]`
    ) as HTMLElement | null
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [hasStage3Segments, viewMode, activeSegmentIndex])

  if (!hasStage3Segments) {
    if (!multimodalContent) return null
    return (
      <div
        data-testid="preview-multimodal-box"
        className={cn(multimodalBoxClasses, isPrivate && 'ph-mask')}
        style={!isSideBySide ? { maxHeight: `${verticalMultimodalMaxHeight}px` } : undefined}
      >
        <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5 shrink-0">
          <p className="text-[11px] text-muted-foreground font-medium">{t('多模态描述')}</p>
          <TTSActionGroup
            text={multimodalContent}
            textId={`video-multimodal-${filePath}`}
            filePath={filePath}
            fieldName="multimodalContent"
            defaultFileName={`${fileName}-description.wav`}
            compact
          />
        </div>
        <p
          className={cn(
            'text-xs text-foreground/80 whitespace-pre-wrap break-words leading-relaxed flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1',
            isPrivate && 'ph-mask'
          )}
        >
          {multimodalContent}
        </p>
      </div>
    )
  }

  return (
    <div
      data-testid="preview-multimodal-box"
      data-av-timeline="true"
      className={cn(multimodalBoxClasses, isPrivate && 'ph-mask')}
      style={!isSideBySide ? { maxHeight: `${verticalMultimodalMaxHeight}px` } : undefined}
    >
      <div className="flex items-center justify-between flex-wrap gap-1.5 mb-1.5 shrink-0">
        <div className="flex items-center gap-1 text-[11px] text-muted-foreground font-medium">
          <MaterialIcon icon="movie_filter" className="text-[13px] text-violet-500" />
          <span>{t('影音时间轴')}</span>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <div className="inline-flex items-center rounded bg-background/60 border border-border/50 p-0.5 text-[10px]">
            <button
              type="button"
              data-testid="av-timeline-mode-follow"
              aria-pressed={viewMode === 'follow'}
              onClick={() => setViewMode('follow')}
              className={cn(
                'px-1.5 py-0.5 rounded transition-colors',
                viewMode === 'follow'
                  ? 'bg-primary/15 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('跟随')}
            </button>
            <button
              type="button"
              data-testid="av-timeline-mode-transcript"
              aria-pressed={viewMode === 'transcript'}
              onClick={() => setViewMode('transcript')}
              className={cn(
                'px-1.5 py-0.5 rounded transition-colors',
                viewMode === 'transcript'
                  ? 'bg-primary/15 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('全文')}
            </button>
          </div>
          <div className="inline-flex items-center rounded bg-background/60 border border-border/50 p-0.5 text-[10px]">
            <button
              type="button"
              data-testid="av-timeline-track-all"
              aria-pressed={trackFilter === 'all'}
              onClick={() => setTrackFilter('all')}
              className={cn(
                'px-1.5 py-0.5 rounded transition-colors',
                trackFilter === 'all'
                  ? 'bg-primary/15 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('全部')}
            </button>
            <button
              type="button"
              data-testid="av-timeline-track-visual"
              aria-pressed={trackFilter === 'visual'}
              onClick={() => setTrackFilter('visual')}
              className={cn(
                'px-1.5 py-0.5 rounded transition-colors',
                trackFilter === 'visual'
                  ? 'bg-primary/15 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('画面')}
            </button>
            {hasEffectiveAudio && (
              <button
                type="button"
                data-testid="av-timeline-track-speech"
                aria-pressed={trackFilter === 'speech'}
                onClick={() => setTrackFilter('speech')}
                className={cn(
                  'px-1.5 py-0.5 rounded transition-colors',
                  trackFilter === 'speech'
                    ? 'bg-primary/15 text-primary font-medium'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('语音')}
              </button>
            )}
          </div>
        </div>
      </div>

      <div
        ref={listRef}
        data-testid="av-timeline-segment-list"
        onWheel={() => {
          userScrollPauseUntilRef.current = Date.now() + 4000
        }}
        className={cn(
          'flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1 space-y-1.5',
          isPrivate && 'ph-mask'
        )}
      >
        {(() => {
          const entries =
            viewMode === 'follow'
              ? activeSegmentIndex >= 0
                ? [{ seg: sortedSegments[activeSegmentIndex], idx: activeSegmentIndex }]
                : []
              : sortedSegments.map((seg, idx) => ({ seg, idx }))

          const rendered = entries
            .map(({ seg, idx }) => {
              const isActive = idx === activeSegmentIndex
              const showVisual =
                (trackFilter === 'all' || trackFilter === 'visual') && Boolean(seg.summary?.trim())
              const showSpeech =
                hasEffectiveAudio &&
                (trackFilter === 'all' || trackFilter === 'speech') &&
                Boolean(seg.speechText?.trim())
              if (!showVisual && !showSpeech) return null

              return (
                <button
                  key={`${seg.startSec}-${seg.endSec}-${idx}`}
                  type="button"
                  data-testid={`av-timeline-segment-${idx}`}
                  data-segment-index={idx}
                  data-active={isActive ? 'true' : undefined}
                  onClick={() => onJumpToTime?.(seg.startSec)}
                  className={cn(
                    'w-full text-left rounded-md px-2 py-1.5 border transition-colors text-xs space-y-0.5 cursor-pointer',
                    isActive
                      ? 'bg-primary/10 border-primary/45 ring-1 ring-primary/25'
                      : 'bg-background/50 border-border/40 hover:bg-muted/70'
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
                    <span
                      className={cn(
                        isActive ? 'text-primary font-semibold' : 'text-muted-foreground'
                      )}
                    >
                      {formatTimestamp(seg.startSec)} - {formatTimestamp(seg.endSec)}
                    </span>
                  </div>
                  {showVisual && (
                    <p
                      className={cn(
                        'text-foreground/90 leading-snug break-words',
                        isPrivate && 'ph-mask'
                      )}
                    >
                      {seg.summary}
                    </p>
                  )}
                  {showSpeech && (
                    <p
                      className={cn(
                        'text-[11px] text-muted-foreground leading-snug break-words',
                        isPrivate && 'ph-mask'
                      )}
                    >
                      <span className="font-medium text-sky-700 dark:text-sky-300 mr-1">
                        {t('语音')}:
                      </span>
                      {seg.speechText}
                    </p>
                  )}
                </button>
              )
            })
            .filter(Boolean)

          if (rendered.length === 0) {
            return (
              <div
                data-testid="av-timeline-follow-empty"
                className="text-[11px] text-muted-foreground px-2 py-2 text-center"
              >
                {t('当前时间点暂无分段摘要')}
              </div>
            )
          }

          return rendered
        })()}
      </div>
    </div>
  )
}
