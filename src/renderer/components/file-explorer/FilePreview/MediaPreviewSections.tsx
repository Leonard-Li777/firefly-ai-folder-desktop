/**
 * 文件预览分类渲染子组件（不支持预览 / 图片 / 音频 / 文本）
 * 大文件模块化拆分：从 FilePreview.tsx 原样迁出
 */

import { logger, LogCategory } from '@firefly/shared'
import React from 'react'
import { Button } from '../../ui/button'
import { EmptyState } from '../../common/EmptyState'
import { MaterialIcon, cn } from '../../../lib/utils'
import { sanitizeStage3SummaryText } from '@firefly/shared'
import { t } from '@app/languages'
import { TTSActionGroup } from '../../common/TTSActionGroup'
import { PersistentTooltip, useSafePathname } from '../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../constants/onboarding-badges'
import type { MediaFitMode } from '../../../stores/preview-overlay-store'
import type { BilingualSubtitleCueView } from '@firefly/types'
import {
  applySubtitleGapBridging,
  resolveActiveBilingualCue,
  wrapSubtitleLineNetflix
} from '../../subtitles/subtitle-display-utils'
import { computeMediaMultimodalSideBySide, MEDIA_LAYOUT_BY_MODE } from './layout-utils'
import { BilingualSubtitleHint } from '../../subtitle/BilingualSubtitleHint'
import { openExternalLink } from '../../../lib/external-link'
import { getEditionPolicy } from '../../../../shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '../../../../shared/full-edition-url'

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
  audioRef: React.Ref<HTMLAudioElement>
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

export interface Stage3SpeechCue {
  startSec: number
  endSec: number
  text: string
  /** 跨语言翻译时保留的原始未翻译字幕，用于双语对照 */
  originalText?: string
  /** ASR 识别出的原始语音语种（如 en / ja / zh） */
  sourceLanguage?: string
}

export interface Stage3TimelineSegment {
  startSec: number
  endSec: number
  summary?: string
  speechText?: string
  speechCues?: Stage3SpeechCue[]
  bgmDescription?: string
  moodTags?: string[]
  cameraMovement?: string[]
  spokenKeywords?: string[]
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
        Boolean(
          seg.summary?.trim() ||
          seg.speechText?.trim() ||
          seg.bgmDescription?.trim() ||
          (Array.isArray(seg.moodTags) &&
            seg.moodTags.some(v => typeof v === 'string' && v.trim())) ||
          (Array.isArray(seg.cameraMovement) &&
            seg.cameraMovement.some(v => typeof v === 'string' && v.trim())) ||
          (Array.isArray(seg.spokenKeywords) &&
            seg.spokenKeywords.some(v => typeof v === 'string' && v.trim()))
        )
    )
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
}

function normalizeStringTags(values?: readonly string[]): string[] {
  if (!Array.isArray(values) || values.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

const NEGATIVE_AUDIO_LEAD_OPEN_RE = /^[（(【\[]\s*/
const NEGATIVE_AUDIO_TAIL_RE = /^[\s，,。.;；:：)）\]】]*$/
const NEGATIVE_AUDIO_NO_PREFIX_RE = /^no\s+/i
const NEGATIVE_AUDIO_PREFIXES = [
  '无', // i18n-disable-line
  '没有', // i18n-disable-line
  '暂无', // i18n-disable-line
  '未检测到', // i18n-disable-line
  '未发现', // i18n-disable-line
  '不存在', // i18n-disable-line
  'none',
  'n/a'
] as const
const NEGATIVE_AUDIO_NO_WORDS = ['bgm', 'music', 'speech', 'dialogue', 'audio', 'sound'] as const
const NEGATIVE_AUDIO_MODIFIERS = ['明显', '清晰', '有效', '背景'] as const // i18n-disable-line
const NEGATIVE_AUDIO_NOUNS = [
  '背景音乐', // i18n-disable-line
  '配乐', // i18n-disable-line
  '音乐', // i18n-disable-line
  'bgm',
  '对话', // i18n-disable-line
  '对白', // i18n-disable-line
  '人声', // i18n-disable-line
  '语音', // i18n-disable-line
  '声音', // i18n-disable-line
  '环境音', // i18n-disable-line
  '音效' // i18n-disable-line
] as const

function matchNegativeAudioPrefix(text: string): string | null {
  const lower = text.toLowerCase()
  for (const prefix of NEGATIVE_AUDIO_PREFIXES) {
    if (lower.startsWith(prefix)) return text.slice(prefix.length)
  }
  const noMatch = NEGATIVE_AUDIO_NO_PREFIX_RE.exec(text)
  if (noMatch) {
    const afterNo = text.slice(noMatch[0].length)
    const afterNoLower = afterNo.toLowerCase()
    for (const word of NEGATIVE_AUDIO_NO_WORDS) {
      if (afterNoLower.startsWith(word)) return afterNo.slice(word.length)
    }
  }
  return null
}

function hasNegativeAudioNounPrefix(text: string): boolean {
  let target = text.toLowerCase()
  for (const mod of NEGATIVE_AUDIO_MODIFIERS) {
    if (target.startsWith(mod)) {
      target = target.slice(mod.length)
      break
    }
  }
  return NEGATIVE_AUDIO_NOUNS.some(noun => target.startsWith(noun))
}

/**
 * 过滤小模型偶发输出的否定占位废话（如“无背景音乐，主要是环境音…”、“(无清晰对话…)”），
 * 有实质描述才保留，纯否定占位直接返回空串以跳过展示。
 */
export function sanitizeStage3AudioField(raw?: string | null): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const body = trimmed.replace(NEGATIVE_AUDIO_LEAD_OPEN_RE, '')
  const rest = matchNegativeAudioPrefix(body)
  if (rest === null) return trimmed
  if (hasNegativeAudioNounPrefix(rest) || NEGATIVE_AUDIO_TAIL_RE.test(rest)) {
    return ''
  }
  return trimmed
}

function defaultFormatSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export interface FollowSubtitleDisplay {
  mode: 'subtitle' | 'summary'
  text: string
  /** 跨语言字幕时的原文字幕（双语对照） */
  originalText?: string
  timestampSec: number
  cueIndex: number
}

/** 两条相邻字幕间隔达到该阈值（秒）时插入画面描述；更短的停顿保持前一句字幕避免闪烁 */
const SUBTITLE_LONG_GAP_SEC = 2.0

interface CueTimeWindow {
  cueIndex: number
  cue: Stage3SpeechCue
  displayStart: number
  displayEnd: number
}

function buildCueWindows(seg: Stage3TimelineSegment): CueTimeWindow[] {
  const rawCues = Array.isArray(seg.speechCues) ? seg.speechCues : []
  const cues = rawCues
    .map(cue => {
      const text = sanitizeStage3AudioField(cue?.text)
      const rawOriginal = sanitizeStage3AudioField(cue?.originalText)
      const originalText = rawOriginal && rawOriginal !== text ? rawOriginal : undefined
      const sourceLanguage =
        typeof cue?.sourceLanguage === 'string' && cue.sourceLanguage.trim()
          ? cue.sourceLanguage.trim()
          : undefined
      return {
        startSec: Number(cue?.startSec),
        endSec: Number(cue?.endSec),
        text,
        ...(originalText ? { originalText } : {}),
        ...(sourceLanguage ? { sourceLanguage } : {})
      }
    })
    .filter(
      cue =>
        cue.text.length > 0 &&
        Number.isFinite(cue.startSec) &&
        Number.isFinite(cue.endSec) &&
        cue.startSec >= 0 &&
        cue.endSec > cue.startSec
    )
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)

  return cues.map((cue, idx) => {
    const nextCue = cues[idx + 1]
    const gapToNext = nextCue ? nextCue.startSec - cue.endSec : Number.POSITIVE_INFINITY
    const displayEnd =
      nextCue && gapToNext > 0 && gapToNext < SUBTITLE_LONG_GAP_SEC ? nextCue.startSec : cue.endSec
    return {
      cueIndex: idx,
      cue,
      displayStart: cue.startSec,
      displayEnd
    }
  })
}

/**
 * 解析当前播放时刻跟随单行条应展示的内容（纯字幕时间区间与句间间隔计算）：
 * - 存在精确时间戳 `speechCues` 且有效音轨时：按每句字幕的 `[startSec, endSec)` 与相邻句间隔计算，
 *   短间隔（`< SUBTITLE_LONG_GAP_SEC`）保持前句避免闪烁；长间隔、首句前、末句后均插入画面描述。
 * - 无逐句时间戳 `speechCues` 时：优先展示当前切片画面描述，仅当画面描述为空时回退至历史 `speechText`。
 */
export function resolveFollowSubtitleDisplay(
  seg: Stage3TimelineSegment | null,
  currentTimeSec: number | undefined,
  hasEffectiveAudio: boolean
): FollowSubtitleDisplay | null {
  if (!seg) return null
  const summaryText = sanitizeStage3SummaryText(seg.summary)
  const fallbackSummary: FollowSubtitleDisplay | null = summaryText
    ? { mode: 'summary', text: summaryText, timestampSec: seg.startSec, cueIndex: -1 }
    : null

  if (!hasEffectiveAudio) {
    return fallbackSummary
  }

  const cueWindows = buildCueWindows(seg)
  if (
    cueWindows.length > 0 &&
    typeof currentTimeSec === 'number' &&
    Number.isFinite(currentTimeSec)
  ) {
    // 纯字幕时间窗口匹配：命中则显示字幕；长间隔、首句前、末句后自动插入画面描述
    let matched: CueTimeWindow | undefined
    for (const w of cueWindows) {
      if (currentTimeSec >= w.displayStart && currentTimeSec < w.displayEnd) {
        matched = w
      }
    }
    if (matched) {
      return {
        mode: 'subtitle',
        text: matched.cue.text,
        ...(matched.cue.originalText ? { originalText: matched.cue.originalText } : {}),
        timestampSec: matched.cue.startSec,
        cueIndex: matched.cueIndex
      }
    }
    return fallbackSummary
  }

  // 无逐句时间戳 speechCues 时优先展示画面描述，避免纯背景音乐/无对话时段被未对齐的整段 speechText 霸占整段；
  // 仅当画面描述为空时才回退至历史 speechText。
  if (fallbackSummary) {
    return fallbackSummary
  }
  const legacySpeech = sanitizeStage3AudioField(seg.speechText)
  if (legacySpeech) {
    return {
      mode: 'subtitle',
      text: legacySpeech,
      timestampSec: seg.startSec,
      cueIndex: -1
    }
  }
  return null
}

export interface VideoFollowSubtitleBarProps {
  segments: readonly Stage3TimelineSegment[]
  activeIndex: number
  currentTimeSec?: number
  isPrivate: boolean
  hasEffectiveAudio: boolean
  formatTimestamp?: (sec: number) => string
  /** 实时双语字幕数据源（Ticket 06：与既有 Stage3 segments 共享同一套跟随字幕条，绝不新建第二套组件） */
  subtitleCues?: readonly BilingualSubtitleCueView[]
  /** 受控展开行数（0=隐藏 / 1=单行 / 2=双行），不传时自动回退内部默认状态 */
  expandedLines?: 0 | 1 | 2
  defaultExpandedLines?: 0 | 1 | 2
  onExpandedLinesChange?: (lines: 0 | 1 | 2) => void
  /** 受控双语开关，不传时自动回退内部默认状态 */
  showBilingual?: boolean
  defaultShowBilingual?: boolean
  onShowBilingualChange?: (show: boolean) => void
  /** 无匹配字幕时显示的实时识别状态提示（如正在识别翻译中） */
  statusText?: string | null
  /** 当前发音语种（'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'es' | 'de' | 'ru'） */
  sourceLang?: string
  /** 切换发音语种回调 */
  onSourceLangChange?: (lang: string) => void
}

/**
 * 进度条正下方跟随字幕条（Spec §2.4.1 & Ticket 06 受控化演进）：
 * - 默认展开单行，支持在 单行(1) → 双行(2) → 隐藏(0) 之间循环切换（支持受控 + 默认回退）
 * - 精准展示实时双语字幕或切片描述；实时字幕经渲染层 80ms < gap < 500ms 桥接与 Netflix 折行约束，
 *   静音 ≥ 2.5s 后才回退切片摘要避免闪烁
 * - activeIndex === -1（空隙/末段后）不显示过期字幕
 * - 私有目录严格施加 ph-mask
 */
const SUBTITLE_FONT_SIZE_STORAGE_KEY = 'firefly_video_subtitle_font_size'
const SUBTITLE_STATUS_CAROUSEL_INTERVAL_MS = 4000

export type SubtitleFontSize = 'sm' | 'md' | 'lg'

const SUBTITLE_FONT_SIZE_CLASSES: Record<
  SubtitleFontSize,
  { containerHeight: string; primary: string; secondary: string; summary: string }
> = {
  sm: {
    containerHeight: 'h-12',
    primary: 'text-xs leading-4',
    secondary: 'text-[11px] leading-4',
    summary: 'text-[11px] leading-4'
  },
  md: {
    containerHeight: 'h-[52px]',
    primary: 'text-sm leading-5',
    secondary: 'text-xs leading-4',
    summary: 'text-xs leading-4'
  },
  lg: {
    containerHeight: 'h-[60px]',
    primary: 'text-base leading-6',
    secondary: 'text-sm leading-5',
    summary: 'text-sm leading-5'
  }
}

function readStoredSubtitleFontSize(): SubtitleFontSize {
  try {
    const raw = window.localStorage.getItem(SUBTITLE_FONT_SIZE_STORAGE_KEY)
    if (raw === 'sm' || raw === 'md' || raw === 'lg') return raw
  } catch {
    // 忽略受限环境下的 localStorage 异常
  }
  return 'md'
}

export const VideoFollowSubtitleBar: React.FC<VideoFollowSubtitleBarProps> = ({
  segments,
  activeIndex,
  currentTimeSec,
  isPrivate,
  hasEffectiveAudio,
  subtitleCues,
  expandedLines: controlledExpandedLines,
  defaultExpandedLines = 1,
  onExpandedLinesChange,
  showBilingual: controlledShowBilingual,
  defaultShowBilingual = true,
  onShowBilingualChange,
  statusText,
  sourceLang = 'auto',
  onSourceLangChange
}) => {
  const [internalExpandedLines, setInternalExpandedLines] = React.useState<0 | 1 | 2>(
    defaultExpandedLines
  )
  const [internalShowBilingual, setInternalShowBilingual] =
    React.useState<boolean>(defaultShowBilingual)
  const [fontSize, setFontSize] = React.useState<SubtitleFontSize>(readStoredSubtitleFontSize)

  const handleFontSizeChange = React.useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value
    if (next !== 'sm' && next !== 'md' && next !== 'lg') return
    setFontSize(next)
    try {
      window.localStorage.setItem(SUBTITLE_FONT_SIZE_STORAGE_KEY, next)
    } catch {
      // 忽略持久化异常
    }
  }, [])

  const fontClasses = SUBTITLE_FONT_SIZE_CLASSES[fontSize]

  const expandedLines = controlledExpandedLines ?? internalExpandedLines
  const showBilingual = controlledShowBilingual ?? internalShowBilingual

  const handleCycleExpandedLines = React.useCallback(() => {
    const next: 0 | 1 | 2 = expandedLines === 1 ? 2 : expandedLines === 2 ? 0 : 1
    if (controlledExpandedLines === undefined) {
      setInternalExpandedLines(next)
    }
    onExpandedLinesChange?.(next)
  }, [controlledExpandedLines, expandedLines, onExpandedLinesChange])

  const handleToggleBilingual = React.useCallback(() => {
    const next = !showBilingual
    if (controlledShowBilingual === undefined) {
      setInternalShowBilingual(next)
    }
    onShowBilingualChange?.(next)
  }, [controlledShowBilingual, showBilingual, onShowBilingualChange])

  const bridgedSubtitleCues = React.useMemo(
    () => (subtitleCues && subtitleCues.length > 0 ? applySubtitleGapBridging(subtitleCues) : []),
    [subtitleCues]
  )

  const hasBilingualCues = React.useMemo(() => {
    if (
      bridgedSubtitleCues.some(
        cue =>
          cue.srcText.trim().length > 0 &&
          cue.tgtText.trim().length > 0 &&
          cue.srcText.trim() !== cue.tgtText.trim()
      )
    ) {
      return true
    }
    return segments.some(
      seg =>
        Array.isArray(seg.speechCues) &&
        seg.speechCues.some(
          cue =>
            typeof cue?.originalText === 'string' &&
            cue.originalText.trim().length > 0 &&
            cue.originalText.trim() !== String(cue?.text ?? '').trim()
        )
    )
  }, [bridgedSubtitleCues, segments])

  const activeSeg = activeIndex >= 0 && activeIndex < segments.length ? segments[activeIndex] : null
  let display: FollowSubtitleDisplay | null = null

  if (
    bridgedSubtitleCues.length > 0 &&
    typeof currentTimeSec === 'number' &&
    Number.isFinite(currentTimeSec)
  ) {
    const resolved = resolveActiveBilingualCue({
      cues: bridgedSubtitleCues,
      currentTimeSec,
      summaryText: activeSeg ? sanitizeStage3SummaryText(activeSeg.summary) : null,
      summaryTimestampSec: activeSeg?.startSec ?? currentTimeSec
    })
    if (resolved.kind === 'cue') {
      const primaryRaw = resolved.cue.tgtText.trim() || resolved.cue.srcText.trim()
      const secondaryRaw =
        resolved.cue.tgtText.trim() && resolved.cue.srcText.trim() !== resolved.cue.tgtText.trim()
          ? resolved.cue.srcText.trim()
          : undefined
      const willShowBilingual = showBilingual && Boolean(secondaryRaw)
      // 仅在「单语 + 两行展开模式」下启用 Netflix 两行手动换行；
      // 单行模式或双语模式（每行均为 line-clamp-1）不插入 `\n`，避免 whitespace-pre-line 在第 9~10 字处提前截断
      const primaryDisplay =
        expandedLines === 2 && !willShowBilingual
          ? wrapSubtitleLineNetflix(primaryRaw).join('\n')
          : primaryRaw.replace(/\s+/g, ' ').trim()
      const secondaryDisplay = secondaryRaw ? secondaryRaw.replace(/\s+/g, ' ').trim() : undefined
      display = {
        mode: 'subtitle',
        text: primaryDisplay,
        ...(secondaryDisplay ? { originalText: secondaryDisplay } : {}),
        timestampSec: resolved.cue.displayStartMs / 1000,
        cueIndex: 0
      }
    } else if (resolved.kind === 'summary') {
      display = {
        mode: 'summary',
        text: resolved.text,
        timestampSec: resolved.timestampSec,
        cueIndex: -1
      }
    }
  } else {
    display = resolveFollowSubtitleDisplay(activeSeg, currentTimeSec, hasEffectiveAudio)
  }

  const statusMessages = React.useMemo(() => {
    if (!statusText) return [] as string[]
    const items = [statusText]
    if (onSourceLangChange) {
      items.push(t('视频原语言自动识别不正确？请在浮动字幕工具栏修改语言'))
    }
    return items
  }, [statusText, onSourceLangChange])

  const isStatusCarouselActive = expandedLines > 0 && !display && statusMessages.length > 1
  const [statusCarouselIndex, setStatusCarouselIndex] = React.useState(0)

  React.useEffect(() => {
    setStatusCarouselIndex(0)
    if (!isStatusCarouselActive) return
    const timer = window.setInterval(() => {
      setStatusCarouselIndex(prev => (prev + 1) % statusMessages.length)
    }, SUBTITLE_STATUS_CAROUSEL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [isStatusCarouselActive, statusMessages.length, statusText])

  const activeStatusText =
    statusMessages.length > 0 ? statusMessages[statusCarouselIndex % statusMessages.length] : null

  const showOriginalLine =
    display?.mode === 'subtitle' && showBilingual && Boolean(display.originalText)
  const subtitleTooltip =
    display && showOriginalLine && display.originalText
      ? `${display.text}\n${display.originalText}`
      : display?.text

  const controlBtnBase =
    'h-6 px-1.5 rounded inline-flex items-center justify-center gap-1 text-[11px] border transition-colors cursor-pointer select-none'
  const controlBtnInactive =
    'bg-transparent text-muted-foreground border-transparent hover:bg-muted/80 hover:text-foreground'
  const controlBtnActive =
    'bg-primary/12 text-primary border-primary/25 hover:bg-primary/20 font-medium'
  const toggleIcon =
    expandedLines === 0 ? 'subtitles_off' : expandedLines === 2 ? 'closed_caption' : 'subtitles'
  const toggleTitle =
    expandedLines === 0 ? t('显示字幕') : expandedLines === 1 ? t('展开两行字幕') : t('关闭字幕')

  const isSummaryMode = display?.mode === 'summary'

  return (
    <div
      data-testid="video-follow-subtitle-bar"
      data-expanded-lines={expandedLines}
      data-display-mode={display?.mode ?? 'empty'}
      data-font-size={fontSize}
      className={cn(
        'group relative w-full max-w-2xl shrink-0 px-3 py-1.5 rounded-md border flex items-center overflow-hidden transition-colors',
        isSummaryMode
          ? 'bg-amber-500/[0.06] dark:bg-amber-400/[0.07] border-dashed border-amber-500/30 dark:border-amber-400/25'
          : 'bg-muted/45 border-border/50',
        fontClasses.containerHeight,
        isPrivate && 'ph-mask'
      )}
    >
      {/* Hover 浮层控件栏：默认隐藏不占位，悬停或聚焦时浮于字幕区块之上 */}
      <div
        data-testid="video-follow-subtitle-controls"
        className={cn(
          'absolute right-1.5 top-1/2 -translate-y-1/2 z-10 inline-flex items-center gap-1 px-1 py-0.5 rounded-md',
          'bg-background/90 backdrop-blur-sm border border-border/70 shadow-sm',
          'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto transition-opacity duration-150'
        )}
      >
        <button
          type="button"
          data-testid="video-follow-subtitle-toggle"
          data-toggle-icon={toggleIcon}
          onClick={handleCycleExpandedLines}
          className={cn(controlBtnBase, expandedLines > 0 ? controlBtnActive : controlBtnInactive)}
          title={toggleTitle}
          aria-label={toggleTitle}
        >
          <MaterialIcon icon={toggleIcon} className="text-[14px]" />
        </button>
        {hasBilingualCues && expandedLines > 0 && (
          <button
            type="button"
            data-testid="video-follow-subtitle-bilingual-toggle"
            data-bilingual-active={showBilingual ? 'true' : 'false'}
            data-bilingual-icon={showBilingual ? 'translate' : 'short_text'}
            onClick={handleToggleBilingual}
            className={cn(controlBtnBase, showBilingual ? controlBtnActive : controlBtnInactive)}
            title={showBilingual ? t('点击仅显示译文字幕') : t('点击显示双语对照字幕')}
          >
            <MaterialIcon
              icon={showBilingual ? 'translate' : 'short_text'}
              className="text-[14px]"
            />
            <span>{showBilingual ? t('双语') : t('译文')}</span>
          </button>
        )}
        {expandedLines > 0 && onSourceLangChange && (
          <label className={cn(controlBtnBase, controlBtnInactive, 'pr-1')} title={t('原声语言')}>
            <MaterialIcon icon="record_voice_over" className="text-[14px] pointer-events-none" />
            <span className="whitespace-nowrap">{t('原声语言')}</span>
            <select
              data-testid="video-follow-subtitle-source-lang"
              value={sourceLang}
              onChange={e => onSourceLangChange(e.target.value)}
              aria-label={t('原声语言')}
              className="bg-transparent text-[11px] text-current focus:outline-none cursor-pointer"
            >
              <option value="auto">{t('自动')}</option>
              <option value="zh">{t('中文')}</option>
              <option value="en">{t('英语')}</option>
              <option value="ja">{t('日语')}</option>
              <option value="ko">{t('韩语')}</option>
            </select>
          </label>
        )}
        {expandedLines > 0 && (
          <label
            className={cn(controlBtnBase, controlBtnInactive, 'pr-1')}
            title={t('字幕字体大小')}
          >
            <MaterialIcon icon="format_size" className="text-[14px] pointer-events-none" />
            <select
              data-testid="video-follow-subtitle-font-size"
              value={fontSize}
              onChange={handleFontSizeChange}
              aria-label={t('字幕字体大小')}
              className="bg-transparent text-[11px] text-current focus:outline-none cursor-pointer"
            >
              <option value="sm">{t('小')}</option>
              <option value="md">{t('中')}</option>
              <option value="lg">{t('大')}</option>
            </select>
          </label>
        )}
        {expandedLines > 0 && (
          <BilingualSubtitleHint
            videoLanguage={sourceLang && sourceLang !== 'auto' ? sourceLang : undefined}
            uiLanguage={typeof navigator !== 'undefined' ? navigator.language : undefined}
            onOpenExternal={url => {
              void openExternalLink(url)
            }}
            className="text-[11px] text-primary hover:underline px-1 whitespace-nowrap"
          />
        )}
      </div>

      {expandedLines > 0 ? (
        <div
          data-testid="video-follow-subtitle-text"
          title={subtitleTooltip}
          className={cn(
            'w-full h-full min-w-0 flex flex-col justify-center whitespace-pre-line overflow-hidden',
            isSummaryMode
              ? cn(fontClasses.summary, 'font-normal italic text-muted-foreground')
              : cn(fontClasses.primary, 'text-foreground font-medium'),
            isPrivate && 'ph-mask'
          )}
        >
          {display ? (
            showOriginalLine && display.originalText ? (
              <div className="space-y-0.5">
                <div className="line-clamp-1">
                  <span>{display.text}</span>
                </div>
                <div
                  data-testid="video-follow-subtitle-original"
                  className={cn(
                    'line-clamp-1',
                    fontClasses.secondary,
                    'font-normal text-muted-foreground'
                  )}
                >
                  {display.originalText}
                </div>
              </div>
            ) : isSummaryMode ? (
              <div
                className={cn(
                  'flex gap-1.5 min-w-0',
                  expandedLines === 2 ? 'items-start' : 'items-center'
                )}
              >
                <span
                  data-testid="video-follow-subtitle-summary-badge"
                  className="inline-flex items-center gap-0.5 shrink-0 px-1.5 py-0.5 rounded text-[10px] leading-none font-medium not-italic bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/25 select-none"
                >
                  <MaterialIcon icon="movie" className="text-[11px]" />
                  <span>{t('画面')}</span>
                </span>
                <span
                  className={cn(
                    'min-w-0 flex-1',
                    expandedLines === 2 ? 'line-clamp-2' : 'line-clamp-1'
                  )}
                >
                  {display.text}
                </span>
              </div>
            ) : (
              <div className={expandedLines === 2 ? 'line-clamp-2' : 'line-clamp-1'}>
                <span>{display.text}</span>
              </div>
            )
          ) : activeStatusText ? (
            <div
              key={`${statusCarouselIndex}-${activeStatusText}`}
              data-testid="video-follow-subtitle-status"
              title={activeStatusText}
              className="w-full line-clamp-1 text-right text-xs font-normal text-muted-foreground/35 select-none transition-all duration-300 animate-in fade-in slide-in-from-bottom-1"
            >
              {activeStatusText}
            </div>
          ) : !getEditionPolicy().hasCapability('subtitle_bilingual') ? (
            <div className="w-full line-clamp-1 text-left text-xs font-normal select-none">
              <button
                type="button"
                data-testid="search-free-bilingual-subtitle-cta"
                onClick={() => {
                  void openExternalLink(
                    resolveFullEditionWebsiteUrl({ utmMedium: 'bilingual_subtitle_hint' })
                  )
                }}
                className="inline-flex items-center gap-0.5 text-muted-foreground/55 hover:text-primary hover:underline underline-offset-2 transition-colors cursor-pointer"
              >
                <span>{t('需要双语字幕？')}</span>
              </button>
            </div>
          ) : (
            <div className="w-full line-clamp-1 text-right text-xs font-normal text-muted-foreground/35 select-none">
              {t('当前时段无字幕')}
            </div>
          )}
        </div>
      ) : (
        <div className="w-full h-full flex items-center text-xs text-muted-foreground/60 select-none">
          {t('已隐藏，点击展开')}
        </div>
      )}
    </div>
  )
}

export interface VideoMultimodalBoxProps {
  avStage3Summary?: Stage3TimelineSummary | null
  currentTimeSec?: number
  /** 当前视频播放倍速，高倍速 (>=2x) 下切换即时滚动跟随避免滞后 */
  playbackRate?: number
  onJumpToTime?: (sec: number) => void
  formatTimestamp?: (sec: number) => string
  isPrivate: boolean
  isSideBySide: boolean | null
  verticalMultimodalMaxHeight?: number
  /** Tab 切换模式下隐藏内部标题，避免与外层 Tab 标题重复 */
  hideTitle?: boolean
  /** Tab 切换模式下由外层注入的一级 Tab 导航，与右侧二级控件同行合体以提升层次与空间利用率 */
  headerLeading?: React.ReactNode
  /** 外层附加样式（如 Tab 切换隐藏或顶部分隔线） */
  className?: string
  /** 当前面板在 Tab 切换模式下是否处于可见激活态（非 Tab 模式默认 true） */
  isPanelActive?: boolean
}

export const VideoMultimodalBox: React.FC<VideoMultimodalBoxProps> = ({
  avStage3Summary,
  currentTimeSec,
  playbackRate = 1,
  onJumpToTime,
  formatTimestamp = defaultFormatSec,
  isPrivate,
  isSideBySide,
  verticalMultimodalMaxHeight,
  hideTitle = false,
  headerLeading,
  className,
  isPanelActive = true
}) => {
  const pathname = useSafePathname()
  const isAnalyzedDirectory = pathname === '/analyzed-directory'
  const sortedSegments = React.useMemo(
    () => normalizeSortedStage3Segments(avStage3Summary),
    [avStage3Summary]
  )
  const hasStage3Segments = sortedSegments.length > 0
  const hasAnySpeechText = React.useMemo(
    () => sortedSegments.some(s => Boolean(sanitizeStage3AudioField(s.speechText))),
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

  const playbackRateRef = React.useRef<number>(playbackRate)
  playbackRateRef.current = playbackRate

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
      el.scrollIntoView({
        block: 'nearest',
        behavior: playbackRateRef.current >= 2 ? 'auto' : 'smooth'
      })
    }
  }, [hasStage3Segments, viewMode, activeSegmentIndex])

  if (!hasStage3Segments) {
    return null
  }

  return (
    <div
      data-testid="preview-multimodal-box"
      data-av-timeline="true"
      className={cn(
        'w-full flex flex-col gap-1.5 overflow-hidden',
        isSideBySide === true
          ? 'flex-1 min-h-0'
          : isSideBySide === false
            ? verticalMultimodalMaxHeight !== undefined
              ? 'shrink-0'
              : 'flex-1 min-h-0'
            : 'shrink-0 @[600px]/preview:flex-1 @[600px]/preview:min-h-0',
        isPrivate && 'ph-mask',
        className
      )}
      style={
        !isSideBySide && verticalMultimodalMaxHeight !== undefined
          ? { maxHeight: `${verticalMultimodalMaxHeight}px` }
          : undefined
      }
    >
      <div
        className={cn(
          'flex items-center flex-wrap gap-x-2.5 gap-y-1.5 shrink-0 border-b pb-1.5',
          headerLeading ? 'border-border/60 justify-between' : 'border-border/40',
          !headerLeading && (hideTitle ? 'justify-end' : 'justify-between')
        )}
      >
        {headerLeading ? (
          headerLeading
        ) : !hideTitle ? (
          <div className="flex items-center gap-1.5 text-xs text-foreground/90 font-semibold shrink-0">
            <MaterialIcon icon="movie_filter" className="text-[14px] text-violet-500" />
            <span>{t('内容时间轴')}</span>
          </div>
        ) : null}
        <div className="flex items-center gap-1.5 flex-wrap ml-auto">
          <div
            role="group"
            aria-label={t('展示模式')}
            className="inline-flex items-center p-0.5 rounded-md bg-muted/70 border border-border/50 text-[11px]"
          >
            <button
              type="button"
              data-testid="av-timeline-mode-follow"
              aria-pressed={viewMode === 'follow'}
              onClick={() => setViewMode('follow')}
              className={cn(
                'px-2 py-0.5 rounded-[4px] transition-all cursor-pointer',
                viewMode === 'follow'
                  ? 'bg-background text-foreground font-medium shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('跟随')}
            </button>
            <PersistentTooltip
              mode="badge"
              id={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_FULLTEXT.id}
              step={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_FULLTEXT.step}
              position={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_FULLTEXT.position}
              visible={isAnalyzedDirectory && isPanelActive}
            >
              <button
                type="button"
                data-testid="av-timeline-mode-transcript"
                aria-pressed={viewMode === 'transcript'}
                onClick={() => setViewMode('transcript')}
                className={cn(
                  'px-2 py-0.5 rounded-[4px] transition-all cursor-pointer',
                  viewMode === 'transcript'
                    ? 'bg-background text-foreground font-medium shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t('全文')}
              </button>
            </PersistentTooltip>
          </div>
          <div
            role="group"
            aria-label={t('内容筛选')}
            className="inline-flex items-center gap-0.5 text-[11px]"
          >
            <button
              type="button"
              data-testid="av-timeline-track-all"
              aria-pressed={trackFilter === 'all'}
              onClick={() => setTrackFilter('all')}
              className={cn(
                'px-1.5 py-0.5 rounded transition-colors cursor-pointer',
                trackFilter === 'all'
                  ? 'bg-primary/12 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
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
                'px-1.5 py-0.5 rounded transition-colors cursor-pointer',
                trackFilter === 'visual'
                  ? 'bg-primary/12 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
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
                  'px-1.5 py-0.5 rounded transition-colors cursor-pointer',
                  trackFilter === 'speech'
                    ? 'bg-primary/12 text-primary font-medium'
                    : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'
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
          'flex-1 min-h-0 overflow-y-auto preview-scrollbar pr-1 space-y-1',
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
              const moodTags = normalizeStringTags(seg.moodTags)
              const cameraMovement = normalizeStringTags(seg.cameraMovement)
              const summaryText = sanitizeStage3SummaryText(seg.summary)
              const spokenKeywords = normalizeStringTags(seg.spokenKeywords)
              const speechText = sanitizeStage3AudioField(seg.speechText)
              const cueWindows = hasEffectiveAudio ? buildCueWindows(seg) : []
              const hasSpeechCues = cueWindows.length > 0
              const bgmText = sanitizeStage3AudioField(seg.bgmDescription)

              const showVisual =
                (trackFilter === 'all' || trackFilter === 'visual') && Boolean(summaryText)
              const showSpeech =
                hasEffectiveAudio &&
                (trackFilter === 'all' || trackFilter === 'speech') &&
                (hasSpeechCues || Boolean(speechText))
              const showBgm =
                (trackFilter === 'all' || trackFilter === 'speech') && Boolean(bgmText)
              const showMoods =
                (trackFilter === 'all' || trackFilter === 'visual') && moodTags.length > 0
              const showCamera =
                (trackFilter === 'all' || trackFilter === 'visual') && cameraMovement.length > 0
              const showKeywords =
                (trackFilter === 'all' ||
                  trackFilter === 'speech' ||
                  (trackFilter === 'visual' && !hasEffectiveAudio)) &&
                spokenKeywords.length > 0

              if (
                !showVisual &&
                !showSpeech &&
                !showBgm &&
                !showMoods &&
                !showCamera &&
                !showKeywords
              ) {
                return null
              }

              return (
                <button
                  key={`${seg.startSec}-${seg.endSec}-${idx}`}
                  type="button"
                  data-testid={`av-timeline-segment-${idx}`}
                  data-segment-index={idx}
                  data-active={isActive ? 'true' : undefined}
                  onClick={() => onJumpToTime?.(seg.startSec)}
                  className={cn(
                    'w-full text-left rounded-md border px-2 py-1.5 transition-all text-xs space-y-1.5 cursor-pointer',
                    isActive
                      ? 'bg-primary/[0.07] border-primary/30 shadow-2xs'
                      : 'border-transparent hover:bg-muted/45 hover:border-border/50'
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
                    <span
                      className={cn(
                        'inline-flex items-center px-1.5 py-0.5 rounded',
                        isActive
                          ? 'bg-primary/15 text-primary font-semibold'
                          : 'bg-muted/60 text-muted-foreground'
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
                      {summaryText}
                    </p>
                  )}
                  {showSpeech &&
                    (hasSpeechCues ? (
                      <div
                        data-testid={`av-timeline-segment-cues-${idx}`}
                        className={cn('space-y-1', isPrivate && 'ph-mask')}
                      >
                        <div className="text-[10px] font-medium text-sky-700 dark:text-sky-300">
                          {t('语音')} ({cueWindows.length})
                        </div>
                        <div className="space-y-0.5 pl-1 border-l-2 border-sky-500/25">
                          {cueWindows.map(w => {
                            const isCueActive =
                              isActive &&
                              typeof currentTimeSec === 'number' &&
                              currentTimeSec >= w.displayStart &&
                              currentTimeSec < w.displayEnd
                            return (
                              <div
                                key={`${w.cue.startSec}-${w.cueIndex}`}
                                role="button"
                                tabIndex={0}
                                data-testid={`av-timeline-cue-${idx}-${w.cueIndex}`}
                                data-cue-active={isCueActive ? 'true' : undefined}
                                onClick={e => {
                                  e.stopPropagation()
                                  onJumpToTime?.(w.cue.startSec)
                                }}
                                onKeyDown={e => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    e.stopPropagation()
                                    onJumpToTime?.(w.cue.startSec)
                                  }
                                }}
                                className={cn(
                                  'text-[11px] leading-snug break-words rounded px-1.5 py-0.5 transition-colors cursor-pointer',
                                  isCueActive
                                    ? 'bg-sky-500/15 text-foreground font-medium'
                                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                                )}
                              >
                                <span className="font-mono text-[10px] text-sky-700 dark:text-sky-300 mr-1.5 tabular-nums">
                                  [{formatTimestamp(w.cue.startSec)}]
                                </span>
                                <span>{w.cue.text}</span>
                                {w.cue.originalText && (
                                  <div
                                    data-testid={`av-timeline-cue-original-${idx}-${w.cueIndex}`}
                                    className="text-[10px] font-normal text-muted-foreground/80 pl-1 mt-0.5 leading-snug"
                                  >
                                    {w.cue.originalText}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ) : (
                      <p
                        className={cn(
                          'text-[11px] text-muted-foreground leading-snug break-words',
                          isPrivate && 'ph-mask'
                        )}
                      >
                        <span className="font-medium text-sky-700 dark:text-sky-300 mr-1">
                          {t('语音')}:
                        </span>
                        {speechText}
                      </p>
                    ))}
                  {showBgm && (
                    <p
                      data-testid="av-timeline-segment-bgm"
                      className={cn(
                        'text-[11px] text-muted-foreground leading-snug break-words flex items-start gap-1',
                        isPrivate && 'ph-mask'
                      )}
                    >
                      <MaterialIcon
                        icon="music_note"
                        className="text-[12px] text-amber-600 dark:text-amber-400 shrink-0 mt-0.5"
                      />
                      <span>
                        <span className="font-medium text-amber-700 dark:text-amber-300 mr-1">
                          {t('音乐/环境')}:
                        </span>
                        {bgmText}
                      </span>
                    </p>
                  )}
                  {(showMoods || showCamera || showKeywords) && (
                    <div
                      data-testid="av-timeline-segment-meta"
                      className="flex flex-wrap items-center gap-1.5 pt-0.5"
                    >
                      {showMoods && (
                        <span
                          data-testid="av-timeline-segment-mood"
                          title={t('氛围/情绪')}
                          className={cn(
                            'inline-flex items-baseline gap-0.5 px-2 py-0.5 rounded-md text-[11px] leading-snug border border-violet-500/20 bg-violet-500/[0.08] text-violet-700 dark:text-violet-300',
                            isPrivate && 'ph-mask'
                          )}
                        >
                          <span className="font-semibold text-violet-600 dark:text-violet-300 shrink-0">
                            {t('氛围')}：
                          </span>
                          <span>{moodTags.join('、')}</span>
                        </span>
                      )}
                      {showCamera && (
                        <span
                          data-testid="av-timeline-segment-camera"
                          title={t('运镜')}
                          className={cn(
                            'inline-flex items-baseline gap-0.5 px-2 py-0.5 rounded-md text-[11px] leading-snug border border-emerald-500/20 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300',
                            isPrivate && 'ph-mask'
                          )}
                        >
                          <span className="font-semibold text-emerald-600 dark:text-emerald-300 shrink-0">
                            {t('运镜')}：
                          </span>
                          <span>{cameraMovement.join('、')}</span>
                        </span>
                      )}
                      {showKeywords && (
                        <span
                          data-testid="av-timeline-segment-keyword"
                          title={t('标签')}
                          className={cn(
                            'inline-flex items-baseline gap-0.5 px-2 py-0.5 rounded-md text-[11px] leading-snug border border-sky-500/20 bg-sky-500/[0.08] text-sky-700 dark:text-sky-300',
                            isPrivate && 'ph-mask'
                          )}
                        >
                          <span className="font-semibold text-sky-600 dark:text-sky-300 shrink-0">
                            {t('标签')}：
                          </span>
                          <span>{spokenKeywords.join('、')}</span>
                        </span>
                      )}
                    </div>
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

export interface VideoTimelinePrimaryTabsProps {
  activeTab: 'av' | 'tags'
  onSelectTab: (tab: 'av' | 'tags') => void
}

/**
 * 一级时间轴 Tab 栏（内容时间轴 / 标签时间轴）
 * 采用清晰的下划线导航样式，嵌入当前激活面板的顶部工具栏左侧，与右侧二级控制区共享同一行空间。
 */
export const VideoTimelinePrimaryTabs: React.FC<VideoTimelinePrimaryTabsProps> = ({
  activeTab,
  onSelectTab
}) => {
  const pathname = useSafePathname()
  const isAnalyzedDirectory = pathname === '/analyzed-directory'

  return (
    <div
      role="tablist"
      aria-label={t('视频时间轴切换')}
      data-testid="video-timelines-tab-bar"
      className="inline-flex items-center gap-3.5 shrink-0 -mb-[7px]"
    >
      <PersistentTooltip
        mode="badge"
        id={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_AV_TAB.id}
        step={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_AV_TAB.step}
        position={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_AV_TAB.position}
        visible={isAnalyzedDirectory}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'av'}
          data-testid="video-timelines-tab-av"
          onClick={() => onSelectTab('av')}
          className={cn(
            'inline-flex items-center gap-1.5 pb-1.5 border-b-2 text-xs transition-colors cursor-pointer',
            activeTab === 'av'
              ? 'border-primary text-foreground font-semibold'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          <MaterialIcon
            icon="movie_filter"
            className={cn('text-[14px]', activeTab === 'av' ? 'text-violet-500' : 'opacity-70')}
          />
          <span>{t('内容时间轴')}</span>
        </button>
      </PersistentTooltip>
      <PersistentTooltip
        mode="badge"
        id={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_TAGS_TAB.id}
        step={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_TAGS_TAB.step}
        position={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_TAGS_TAB.position}
        visible={isAnalyzedDirectory}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'tags'}
          data-testid="video-timelines-tab-tags"
          onClick={() => onSelectTab('tags')}
          className={cn(
            'inline-flex items-center gap-1.5 pb-1.5 border-b-2 text-xs transition-colors cursor-pointer',
            activeTab === 'tags'
              ? 'border-primary text-foreground font-semibold'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          <MaterialIcon
            icon="local_offer"
            className={cn('text-[14px]', activeTab === 'tags' ? 'text-primary' : 'opacity-70')}
          />
          <span>{t('标签时间轴')}</span>
        </button>
      </PersistentTooltip>
    </div>
  )
}
