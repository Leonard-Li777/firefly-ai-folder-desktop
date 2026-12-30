import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from 'react'
import {
  formatDateTimeShort,
  logger,
  LogCategory,
  isCategory,
  FileCategory,
  isPathEqual,
  resolveWorkspaceSwapFileNameDisplay
} from '@firefly/shared'
import { UserTier } from '@firefly/types'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { openExternalLink } from '../../../../lib/external-link'
import { getEditionPolicy } from '../../../../../shared/edition/index'
import { resolveFullEditionWebsiteUrl } from '../../../../../shared/full-edition-url'
import { getAppRegion } from '../../../../lib/app-region'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { SystemFileIcon } from '../../../common/SystemFileIcon'
import { HighlightTextPure } from '../../../common/HighlightText'
import { FileType } from '../types'
import { formatVideoTimestamp } from '../../../../lib/video-preview-utils'
import { PageId } from '../../../../constants/page-ids'
import { useSearchStore } from '../../../../stores/search-store'
import {
  collectActiveSearchTokens,
  getOrganizedSearchTags,
  OrganizedTagItem,
  resolveTagHighlightTokens
} from './search-list-tag-utils'
import { useSettingsStore } from '../../../../stores/settings-store'
import { useTierStore } from '../../../../stores/tier-store'
import { useVirtualDirectoryStore } from '../../../../stores/virtual-directory-store'
import { useVideoFrame, normalizeSeekSec } from '../../hooks/useVideoFrame'
import { floatingVideoPreviewController } from '@pro/perf/floating-video-preview'
import { useFileItemActions } from '../hooks/useFileItemActions'

/**
 * 搜索列表模式专用行高（三行式多模态卡片排版，规格书定高 104px）
 */
export const SEARCH_LIST_ROW_HEIGHT = 104

export interface ProvenanceBadgeDescriptor {
  key: 'wemm_av' | 'stage3_text' | 'gemma_semantic'
  label: string
  icon: string
  className: string
  tooltip: string
}

/**
 * 纯函数解析搜索卡片来源徽标（Spec v1.7.2 §2.1.4）：
 * - 按固定优先级最多展示 2 枚：
 *   1. WeMM 音画召回（`wemmAvRank !== undefined` 且 `wemmAvScore > 0`）
 *   2. Stage 3 分段文本（从 `searchProvenance.stage3TextMatch` 或 `matchedChunks` 派生，严禁显示伪百分比）
 *   3. Gemma 语义召回（兜底有效语义得分）
 * - Hover Tooltip 按行展示分路相似度明细，绝不泄露敏感台词正文。
 */
export function resolveSearchProvenanceBadges(
  item: FileType,
  t: (key: string) => string = s => s
): {
  badges: ProvenanceBadgeDescriptor[]
  stage3Match: {
    kind: 'summary' | 'speech' | 'both'
    startSec: number
    endSec: number
    snippet?: string
  } | null
} {
  const prov = item.searchProvenance
  const stage3Chunk =
    item.matchedChunks?.find(c => c.source === 'stage3_summary' || c.source === 'stage3_speech') ??
    (item.matchedChunk &&
    (item.matchedChunk.source === 'stage3_summary' || item.matchedChunk.source === 'stage3_speech')
      ? item.matchedChunk
      : undefined)

  const stage3Match = prov?.stage3TextMatch
    ? prov.stage3TextMatch
    : stage3Chunk
      ? {
          kind:
            stage3Chunk.stage3Kind ??
            (stage3Chunk.source === 'stage3_summary' ? 'summary' : 'speech'),
          startSec: stage3Chunk.startSec,
          endSec: stage3Chunk.endSec,
          snippet: stage3Chunk.snippet
        }
      : null

  const tooltipLines: string[] = []
  if (typeof prov?.wemmAvScore === 'number' && prov.wemmAvScore > 0) {
    tooltipLines.push(
      `${t('WeMM 音画')}: ${Math.round(Math.min(1, Math.max(0, prov.wemmAvScore)) * 100)}%`
    )
  }
  if (typeof prov?.gemmaScore === 'number' && prov.gemmaScore > 0) {
    tooltipLines.push(
      `${t('Gemma 语义')}: ${Math.round(Math.min(1, Math.max(0, prov.gemmaScore)) * 100)}%`
    )
  }
  if (stage3Match) {
    const kindText =
      stage3Match.kind === 'both'
        ? t('画面+台词')
        : stage3Match.kind === 'speech'
          ? t('分段台词')
          : t('分段画面')
    tooltipLines.push(`${t('内容时间轴')}: ${kindText}`)
  }
  const sharedTooltip = tooltipLines.join('\n') || t('向量语义召回')

  const badges: ProvenanceBadgeDescriptor[] = []

  // 优先级 1：WeMM 音画召回（排名与分数阈值职责拆离）
  if (
    prov?.wemmAvRank !== undefined &&
    typeof prov.wemmAvScore === 'number' &&
    prov.wemmAvScore > 0
  ) {
    const wemmPct = Math.round(Math.min(1, Math.max(0, prov.wemmAvScore)) * 100)
    if (wemmPct > 0) {
      badges.push({
        key: 'wemm_av',
        label: `${t('音画召回')} ${wemmPct}%`,
        icon: 'movie_filter',
        className:
          'text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-950/70 border-teal-200 dark:border-teal-800',
        tooltip: sharedTooltip
      })
    }
  }

  // 优先级 2：Stage 3 分段台词/画面（严禁显示百分比）
  if (stage3Match && badges.length < 2) {
    const stage3Label =
      stage3Match.kind === 'both'
        ? t('画面+台词')
        : stage3Match.kind === 'speech'
          ? t('分段台词')
          : t('分段画面')
    badges.push({
      key: 'stage3_text',
      label: stage3Label,
      icon: stage3Match.kind === 'summary' ? 'subtitles' : 'record_voice_over',
      className:
        'text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/70 border-sky-200 dark:border-sky-800',
      tooltip: sharedTooltip
    })
  }

  // 优先级 3：Gemma 语义召回（仅在仍有空位且无 WeMM 替代或有有效 Gemma 语义分时展示）
  const rawGemmaScore = prov?.gemmaScore ?? item.similarity
  const rawPercent =
    typeof rawGemmaScore === 'number'
      ? Math.round(Math.min(1, Math.max(0, rawGemmaScore)) * 100)
      : null
  const hasValidSimilarity = typeof rawPercent === 'number' && rawPercent > 0
  const isSemantic =
    hasValidSimilarity || (item.matchType === 'semantic' && typeof item.similarity !== 'number')

  const hasWemmBadge = badges.some(b => b.key === 'wemm_av')
  if (!hasWemmBadge && isSemantic && badges.length < 2) {
    badges.push({
      key: 'gemma_semantic',
      label: hasValidSimilarity ? `${t('语义召回')} ${rawPercent}%` : t('语义召回'),
      icon: 'psychology',
      className:
        'text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-950/70 border-violet-200 dark:border-violet-800',
      tooltip: sharedTooltip
    })
  }

  return { badges: badges.slice(0, 2), stage3Match }
}

/**
 * XSS 安全转义：将 snippet 中的 HTML 特殊字符转义后，仅放行受信任的 <mark> 高亮标签，
 * 服务端返回的其它任何标签（如 <script>、<img onerror>）都会被转义为纯文本展示
 */
export const sanitizeSnippetHtml = (snippet?: string): string => {
  if (!snippet) return ''
  const escaped = snippet
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
  // 转义后还原受信任的高亮标签
  return escaped.replace(/&lt;mark&gt;/g, '<mark>').replace(/&lt;\/mark&gt;/g, '</mark>')
}

import { toSafeFileUrl, resolveThumbnailUrl } from './thumbnail-url-utils'
export { toSafeFileUrl, resolveThumbnailUrl } from './thumbnail-url-utils'

/**
 * 视频切片微型抽帧帧卡片（标准 16:9 画幅，时间锚定抽帧缩图预览，Hover 提示完整起止时间与相似度）
 */
export const VideoChunkFrame: React.FC<{
  chunk: {
    chunkIndex?: number
    startSec: number
    endSec: number
    repPtsSec?: number
    seekSec?: number
    similarity?: number
    score?: number
    /** 分析期已缓存代表帧路径或 URL（优先复用，缺失时再回落 ffmpeg 抽帧队列） */
    thumbnailPath?: string
    repFramePath?: string
    framePath?: string
  }
  filePath: string
  workspaceDirectoryPath?: string | null
  category?: any
  frameHeight?: number
  onPreviewSeek: (seekSec: number, startSec: number, endSec: number) => void
  onItemSelect?: (e: React.MouseEvent) => void
}> = ({
  chunk,
  filePath,
  workspaceDirectoryPath,
  category,
  frameHeight = 38,
  onPreviewSeek,
  onItemSelect
}) => {
  /** 坏帧渲染失败标记：避免同一坏 data URL 反复重试，回退占位图标 */
  const [imgBroken, setImgBroken] = useState(false)
  const [cachedFrameFailed, setCachedFrameFailed] = useState(false)
  const chunkRef = useRef<HTMLDivElement | null>(null)

  // 缩略图封面严格抽取目标最清晰的 repPtsSec 关键帧，彻底消除切镜黑屏。
  // 这里只做非负有限归一，不套用带片长上限的 clampVideoTime，避免 >1h 视频被截到 3599.9s。
  const rawPreviewSec = chunk.repPtsSec ?? chunk.startSec
  const previewSec = normalizeSeekSec(rawPreviewSec)
  const hoverSeekSec = normalizeSeekSec(chunk.seekSec ?? previewSec)
  const videoUrl = useMemo(() => {
    if (!filePath) return ''
    const base = toSafeFileUrl(filePath)
    return `${base}#t=${hoverSeekSec}`
  }, [filePath, hoverSeekSec])

  // Spec §3.3 / §5.3：优先复用分析期已缓存代表帧，缺失或加载失败时再回落 LIFO 抽帧队列
  const rawCachedRepFrame = chunk.thumbnailPath || chunk.repFramePath || chunk.framePath || ''
  const cachedRepFrameUrl = useMemo(() => {
    if (!rawCachedRepFrame || cachedFrameFailed) return ''
    if (/^(data:|blob:|https?:|ff-thumb:|file:)/i.test(rawCachedRepFrame)) {
      return rawCachedRepFrame
    }
    return resolveThumbnailUrl(rawCachedRepFrame, filePath, workspaceDirectoryPath)
  }, [rawCachedRepFrame, cachedFrameFailed, filePath, workspaceDirectoryPath])

  /**
   * 静止态全面改为轻量静态帧 <img>（不再为每个切片挂载 <video>，避免并发解码器耗尽与句柄泄漏）。
   * 若分析期未缓存代表帧，再通过 LIFO 视口优先抽帧队列 + refCount 引用计数 + 卸载自动取消通道按需取帧。
   */
  const { frameUrl: extractedFrameUrl } = useVideoFrame(filePath, {
    seekSec: previewSec,
    enabled: Boolean(filePath) && !cachedRepFrameUrl,
    resetKey: `${chunk.repPtsSec}|${chunk.startSec}`
  })
  const frameDataUrl = cachedRepFrameUrl || extractedFrameUrl

  // 切换文件或切片行时重置坏帧标记，并在卸载/切换时撤回本节点的悬停视频浮层
  useEffect(() => {
    setImgBroken(false)
    setCachedFrameFailed(false)
    return () => {
      floatingVideoPreviewController.cancelHover(chunkRef.current)
    }
  }, [filePath, chunk.repPtsSec, chunk.startSec, rawCachedRepFrame])

  const handleMouseEnter = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!filePath || !videoUrl) return
    floatingVideoPreviewController.scheduleHover({
      filePath,
      seekSec: hoverSeekSec,
      videoSrc: videoUrl,
      anchorEl: e.currentTarget
    })
  }

  const handleMouseLeave = () => {
    floatingVideoPreviewController.cancelHover(chunkRef.current)
  }

  const chunkPercent =
    typeof chunk.similarity === 'number'
      ? Math.round(Math.min(1, Math.max(0, chunk.similarity)) * 100)
      : typeof chunk.score === 'number'
        ? Math.round(Math.min(1, Math.max(0, chunk.score)) * 100)
        : null

  // 悬浮到单帧上显示精准起止时间与相似度（所有支持的视频格式均已接入应用内预览/流式播放，统一交互）
  const frameTooltip = `${formatVideoTimestamp(chunk.startSec)} - ${formatVideoTimestamp(chunk.endSec)}${
    chunkPercent !== null ? ` (${t('相似度')}: ${chunkPercent}%)` : ''
  }\n${t('单击跳轴预览，双击外部播放器打开')}`

  /** 调用外部播放器精准跳到切片时间点（双击时触发） */
  const launchExternalAtChunk = async () => {
    try {
      const rawCat = category
      const cat = typeof rawCat === 'object' && rawCat !== null ? rawCat.label : rawCat
      const outcome = await window.electronAPI?.utils?.launchExternalDeepLink?.({
        filePath,
        category: cat || 'video',
        seekSeconds: chunk.seekSec ?? chunk.startSec
      })
      if (outcome?.fallbackToDefault) {
        toast.info(t('未检测到支持精准定位的外部应用，已按默认方式打开'))
      }
    } catch (err: unknown) {
      logger.error(LogCategory.RENDERER, '外部深链定位打开失败:', err)
      toast.error(t('打开文件失败'))
    }
  }

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    onItemSelect?.(e)
    onPreviewSeek(chunk.seekSec ?? chunk.startSec, chunk.startSec, chunk.endSec)
  }

  const handleDoubleClick = async (e: React.MouseEvent) => {
    e.stopPropagation()
    await launchExternalAtChunk()
  }

  const frameWidth = Math.round(frameHeight * (16 / 9))
  return (
    <div
      ref={chunkRef}
      data-preview-sec={previewSec}
      style={{ height: `${frameHeight}px`, width: `${frameWidth}px` }}
      className="relative shrink-0 overflow-hidden bg-black/70 rounded border border-border/60 hover:border-primary/90 hover:ring-1 hover:ring-primary/80 transition-all cursor-pointer group/chunk select-none flex items-center justify-center"
      title={frameTooltip}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      {/* 静止态轻量静态帧 <img>（悬停 >200ms 时由全列表唯一 FloatingVideoPreviewHost 接管预览） */}
      {frameDataUrl && !imgBroken ? (
        <img
          src={frameDataUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className="w-full h-full object-cover pointer-events-none group-hover/chunk:scale-105 transition-transform duration-200"
          onError={() => {
            if (cachedRepFrameUrl) {
              // 缓存代表帧加载失败时平滑回退至 ffmpeg 抽帧队列
              logger.warn(LogCategory.RENDERER, '[切片缩图] 分析期代表帧加载失败，回退动态抽帧')
              setCachedFrameFailed(true)
              return
            }
            // WebP 头合法不代表整帧完整；渲染失败时回到 movie 图标且不立即重试同一坏帧
            logger.warn(LogCategory.RENDERER, '[切片缩图] 静态帧渲染失败，回退占位图标')
            setImgBroken(true)
          }}
        />
      ) : (
        <MaterialIcon icon="movie" className="text-muted-foreground/50 text-base" />
      )}

      {/* Hover 遮罩与跳轴播放图标 */}
      <div className="absolute inset-0 bg-black/35 opacity-0 group-hover/chunk:opacity-100 flex items-center justify-center transition-opacity">
        <MaterialIcon icon="play_arrow" className="text-white drop-shadow text-base" />
      </div>

      {/* 底部微型起止时间胶囊（平时隐藏，Hover 时浮现，保持预览画面纯净无遮挡） */}
      <div className="absolute bottom-0.5 right-0.5 rounded bg-black/95 font-mono text-white/95 flex items-center gap-0.5 px-1 py-0.2 text-[9px] shadow-xs border border-white/15 pointer-events-none opacity-0 group-hover/chunk:opacity-100 transition-opacity">
        <span>{`${formatVideoTimestamp(chunk.startSec)} - ${formatVideoTimestamp(chunk.endSec)}`}</span>
        {chunkPercent !== null && (
          <span className="text-violet-300 font-semibold">{`${chunkPercent}%`}</span>
        )}
      </div>
    </div>
  )
}

/**
 * 音频切片轻量 ASR 摘要芯片卡（免内联 Audio 上下文，点击联动侧边栏跳轴预览）
 */
const AudioChunkChip: React.FC<{
  chunk: {
    startSec: number
    endSec: number
    similarity?: number
    score?: number
    text?: string
  }
  filePath: string
  category?: any
  onPreviewSeek: (seekSec: number, startSec: number, endSec: number) => void
  onItemSelect?: (e: React.MouseEvent) => void
}> = ({ chunk, filePath, category, onPreviewSeek, onItemSelect }) => {
  const chunkPercent =
    typeof chunk.similarity === 'number'
      ? Math.round(Math.min(1, Math.max(0, chunk.similarity)) * 100)
      : typeof chunk.score === 'number'
        ? Math.round(Math.min(1, Math.max(0, chunk.score)) * 100)
        : null

  const chipTooltip = `${formatVideoTimestamp(chunk.startSec)} - ${formatVideoTimestamp(chunk.endSec)}${
    chunkPercent !== null ? ` (${t('相似度')}: ${chunkPercent}%)` : ''
  }${chunk.text ? `\nASR: ${chunk.text}` : ''}\n${t('单击跳轴试听，双击外部播放器打开')}`

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    onItemSelect?.(e)
    onPreviewSeek(chunk.startSec, chunk.startSec, chunk.endSec)
  }

  const handleDoubleClick = async (e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      const rawCat = category
      const cat = typeof rawCat === 'object' && rawCat !== null ? rawCat.label : rawCat
      const outcome = await window.electronAPI?.utils?.launchExternalDeepLink?.({
        filePath,
        category: cat || 'audio',
        seekSeconds: chunk.startSec
      })
      if (outcome?.fallbackToDefault) {
        toast.info(t('未检测到支持精准定位的外部应用，已按默认方式打开'))
      }
    } catch (err: unknown) {
      logger.error(LogCategory.RENDERER, '外部音频深链定位打开失败:', err)
      toast.error(t('打开文件失败'))
    }
  }

  return (
    <div
      className="h-[34px] px-2 py-0.5 rounded border border-border/60 bg-muted/30 hover:border-primary/80 hover:bg-muted/50 transition-all flex items-center gap-1.5 shrink-0 max-w-[260px] cursor-pointer select-none group/audio"
      title={chipTooltip}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      <MaterialIcon
        icon="graphic_eq"
        className="text-xs text-primary shrink-0 group-hover/audio:scale-110 transition-transform"
      />
      <span className="font-mono text-[10px] text-muted-foreground/90 shrink-0">
        {`${formatVideoTimestamp(chunk.startSec)} - ${formatVideoTimestamp(chunk.endSec)}`}
      </span>
      {chunkPercent !== null && (
        <span className="text-violet-600 dark:text-violet-300 font-semibold text-[9px] shrink-0">
          {`${chunkPercent}%`}
        </span>
      )}
      {chunk.text && <span className="text-[11px] text-foreground/80 truncate">{chunk.text}</span>}
    </div>
  )
}

/** 折叠态标签栏最大可见行数（超出提供“展开全部”按钮） */
const MAX_COLLAPSED_TAG_ROWS = 2
/** 折叠态切片区最大可见行数（超出提供“展开全部”按钮） */
const MAX_COLLAPSED_WRAP_ROWS = 3
/** 单枚标签高度 18px + 行间距 4px (gap-1) => 2 行总高 40px */
const TAG_ROW_HEIGHT_PX = 18
const TAG_ROW_GAP_PX = 4
const TAGS_MAX_COLLAPSED_HEIGHT =
  MAX_COLLAPSED_TAG_ROWS * TAG_ROW_HEIGHT_PX + (MAX_COLLAPSED_TAG_ROWS - 1) * TAG_ROW_GAP_PX
/** 音频切片芯片高度 34px + 行间距 8px (gap-2) + py-0.5 (4px) => 3 行总高 122px */
const AUDIO_CHUNK_ROW_HEIGHT_PX = 34
const CHUNK_ROW_GAP_PX = 8
const CHUNK_CONTAINER_VPAD_PX = 4
const AUDIO_CHUNKS_MAX_COLLAPSED_HEIGHT =
  MAX_COLLAPSED_WRAP_ROWS * AUDIO_CHUNK_ROW_HEIGHT_PX +
  (MAX_COLLAPSED_WRAP_ROWS - 1) * CHUNK_ROW_GAP_PX +
  CHUNK_CONTAINER_VPAD_PX

interface SearchListCardProps {
  item: FileType
  safeItemName: string
  formatFileSize: (size?: number) => string
  onItemClick: (index: number, e: React.MouseEvent) => void
  onContextMenu: (e: React.MouseEvent, item: FileType) => void
  /** 双击打开：预览或系统默认程序打开（PRD：未分析文件也支持直接打开） */
  onDoubleClick?: () => void
  isSelected?: boolean
  isActive?: boolean
  index: number
  pageId?: PageId
  /** 显式传入搜索关键词（用于单测或外部指定，缺省自动从 search-store 订阅） */
  searchKeyword?: string
  /** 显式传入搜索分词列表（用于单测或外部指定，缺省自动从 search-store 订阅） */
  searchTokens?: string[]
  /** 工作目录绝对路径（用于将缩略图相对路径转换为真实物理路径） */
  workspaceDirectoryPath?: string | null
  /** 卡片基准最小行高（88~220px，默认 104px；内容折行或展开时自动向下撑开） */
  cardHeight?: number
  /** 容器宽度（用于窗口缩放时重新检测标签与切片是否超过 3 行溢出） */
  containerWidth?: number
  /** 是否主副文件名互换显示（true: 真实文件名为主，智能名为辅；false: 智能名为主，真实名为辅） */
  swapFileNameDisplay?: boolean
  /** 是否免费档（由 FileList 顶层透传，避免每张卡片订阅 useTierStore） */
  isFreeTier?: boolean
  /** 选中文件原生拖出回调（由 VirtualRowRenderer 注入） */
  onFileDragStart?: (e: React.DragEvent) => void
}

/**
 * 零 Store 订阅的搜索卡片纯渲染核心（专供 VirtualRowRenderer 虚拟列表使用）
 */
export const SearchListCardPure = React.memo(
  ({
    item,
    safeItemName,
    formatFileSize,
    onItemClick,
    onContextMenu,
    onDoubleClick,
    isSelected,
    isActive,
    index,
    pageId,
    searchKeyword = '',
    searchTokens = [],
    workspaceDirectoryPath,
    cardHeight,
    containerWidth,
    swapFileNameDisplay = false,
    isFreeTier = true,
    onFileDragStart
  }: SearchListCardProps) => {
    const [isQueueSubmitting, setIsQueueSubmitting] = useState(false)
    const [useFallbackImg, setUseFallbackImg] = useState(false)
    const [imgError, setImgError] = useState(false)
    const [isTagsExpanded, setIsTagsExpanded] = useState(false)
    const [hasTagsOverflow, setHasTagsOverflow] = useState(false)
    const [isChunksExpanded, setIsChunksExpanded] = useState(false)
    const [hasChunksOverflow, setHasChunksOverflow] = useState(false)
    const [observedContentWidth, setObservedContentWidth] = useState(0)
    const contentColRef = useRef<HTMLDivElement | null>(null)
    const tagsContainerRef = useRef<HTMLDivElement | null>(null)
    const chunksContainerRef = useRef<HTMLDivElement | null>(null)

    const effectiveKeyword = searchKeyword
    const effectiveTokens = searchTokens
    const extraHighlightTokens = useMemo(
      () => (item.matchedPinyinCandidate ? [item.matchedPinyinCandidate] : []),
      [item.matchedPinyinCandidate]
    )
    const activeTagHighlightTokens = useMemo(
      () => collectActiveSearchTokens(effectiveTokens, effectiveKeyword, extraHighlightTokens),
      [effectiveTokens, effectiveKeyword, extraHighlightTokens]
    )

    // 标签微胶囊三级梯队编排与泛化过滤（关键词优先 > 融合标签次之 > 其它标签确定性随机；过滤全年龄/已归档）
    const organizedTags = useMemo<OrganizedTagItem[]>(() => {
      return getOrganizedSearchTags({
        tags: item.tags,
        fusedTags: item.fusedTags,
        searchTokens: effectiveTokens,
        searchKeyword: effectiveKeyword,
        extraTokens: extraHighlightTokens,
        seed: item.path || item.fileFingerprint || item.id || ''
      })
    }, [
      item.tags,
      item.fusedTags,
      effectiveTokens,
      effectiveKeyword,
      extraHighlightTokens,
      item.path,
      item.fileFingerprint,
      item.id
    ])

    // 虚拟行复用保护：路径或切片行身份变更时重置图片加载错误与展开状态，防状态穿透
    useEffect(() => {
      setUseFallbackImg(false)
      setImgError(false)
      setIsTagsExpanded(false)
      setIsChunksExpanded(false)
    }, [item.path, item.thumbnailPath, item.virtualRowKey])

    // 独立挂载（未传 containerWidth）时通过宽度级 ResizeObserver 响应父容器缩放（仅追踪宽度，避免高度震荡）
    useEffect(() => {
      if (containerWidth !== undefined || typeof ResizeObserver === 'undefined') return
      const el = contentColRef.current
      if (!el) return
      const observer = new ResizeObserver(entries => {
        const nextWidth = Math.round(entries[0]?.contentRect?.width ?? 0)
        if (nextWidth > 0) {
          setObservedContentWidth(prev => (prev === nextWidth ? prev : nextWidth))
        }
      })
      observer.observe(el)
      return () => observer.disconnect()
    }, [containerWidth])

    const isUnanalyzed = Boolean(item.isUnanalyzed || item.matchType === 'unanalyzed')
    const hasMatchedChunks = Boolean(item.matchedChunks && item.matchedChunks.length > 0)

    // 强类型媒体分类判定（对齐 PRD-0058，严禁自然语言硬编码比对；覆盖扩展名与路径全场景）
    const isImage = Boolean(
      (item.extension && isCategory(item.extension, FileCategory.IMAGE)) ||
      (item.path && isCategory(item.path, FileCategory.IMAGE)) ||
      (item.name && isCategory(item.name, FileCategory.IMAGE)) ||
      (safeItemName && isCategory(safeItemName, FileCategory.IMAGE))
    )
    const isVideo = Boolean(
      (item.extension && isCategory(item.extension, FileCategory.VIDEO)) ||
      (item.path && isCategory(item.path, FileCategory.VIDEO)) ||
      (item.name && isCategory(item.name, FileCategory.VIDEO)) ||
      (safeItemName && isCategory(safeItemName, FileCategory.VIDEO))
    )
    const isAudio = Boolean(
      (item.extension && isCategory(item.extension, FileCategory.AUDIO)) ||
      (item.path && isCategory(item.path, FileCategory.AUDIO)) ||
      (item.name && isCategory(item.name, FileCategory.AUDIO)) ||
      (safeItemName && isCategory(safeItemName, FileCategory.AUDIO))
    )

    // Windows 安全 file:/// 协议与双层图片加载（缩略图优先 + 原始图片平滑回退，防幽灵破损图标）
    const { primaryImageUrl, fallbackImageUrl } = useMemo(() => {
      // 只要具备缩略图，或属于图片媒体，均放行解析图片 URL（视频抽帧/PDF封面/图片等统一展现）
      if (!isImage && !item.thumbnailPath) return { primaryImageUrl: '', fallbackImageUrl: '' }

      const originalUrl = isImage && item.path ? toSafeFileUrl(item.path) : ''
      const thumbUrl = resolveThumbnailUrl(
        item.thumbnailPath,
        item.path,
        workspaceDirectoryPath || (item as any).workspaceDirectoryPath
      )

      return {
        primaryImageUrl: thumbUrl || originalUrl,
        fallbackImageUrl: thumbUrl && originalUrl && thumbUrl !== originalUrl ? originalUrl : ''
      }
    }, [
      isImage,
      item.path,
      item.thumbnailPath,
      workspaceDirectoryPath,
      (item as any).workspaceDirectoryPath
    ])

    const activeImageUrl = !useFallbackImg ? primaryImageUrl : fallbackImageUrl

    const handleImageLoadError = useCallback(() => {
      if (!useFallbackImg && fallbackImageUrl) {
        setUseFallbackImg(true)
      } else {
        setImgError(true)
      }
    }, [useFallbackImg, fallbackImageUrl])

    // 检索来源徽标（WeMM 音画 > Stage 3 分段文本 > Gemma 语义，最多 2 枚）
    const { badges: provenanceBadges, stage3Match } = useMemo(
      () => resolveSearchProvenanceBadges(item, t),
      [item, t]
    )
    const isPrivateItem = Boolean((item as any).isPrivate)

    const isSwapped = Boolean(swapFileNameDisplay)
    const hasDiffSmartName = Boolean(item.smartName) && item.smartName !== safeItemName

    // 主文件名 (Row 1): 真实名为主时取 safeItemName，智能名为主时取 item.smartName || safeItemName
    const primaryName = isSwapped ? safeItemName : item.smartName || safeItemName

    // 辅文件名 (Row 2): 真实名为主时取 item.smartName (若存在不同)，智能名为主时取 safeItemName
    const secondaryName = hasDiffSmartName
      ? isSwapped
        ? item.smartName || ''
        : safeItemName
      : isSwapped
        ? ''
        : safeItemName

    /** 抽帧/音频切片跳轴定位（收敛至 useFileItemActions 统一预览路由） */
    const { handlePreviewSeek } = useFileItemActions({
      item,
      fileItem: item,
      isDirectory: false,
      itemPath: item.path || '',
      pageId,
      logTag: 'SearchListCard'
    })

    /** “立即分析”：将该文件插队至分析队列并给用户提示 */
    const handleAnalyzeNow = useCallback(
      (e: React.MouseEvent) => {
        e.stopPropagation()
        if (!item.path || isQueueSubmitting) return
        const addFn = window.electronAPI?.addToAnalysisQueue
        if (typeof addFn !== 'function') {
          toast.error(t('加入分析队列失败: {message}', { message: 'IPC unavailable' }))
          return
        }

        setIsQueueSubmitting(true)
        Promise.resolve(
          addFn(
            [
              {
                path: item.path,
                name: item.name || primaryName,
                size: item.size || 0,
                type: item.extension || ''
              }
            ],
            false
          )
        )
          .then(() => {
            toast.success(t('已加入分析队列'))
          })
          .catch((err: unknown) => {
            setIsQueueSubmitting(false)
            logger.error(LogCategory.RENDERER, '加入分析队列失败:', err)
            const message =
              err instanceof Error
                ? err.message.replace(/^Error invoking remote method.*?: Error: /, '')
                : String(err)
            toast.error(t('加入分析队列失败: {message}', { message }))
          })
      },
      [item.path, item.name, item.size, item.extension, primaryName, isQueueSubmitting]
    )

    const isRowActive = Boolean(isSelected || isActive)

    /** 切片点击选中守护：若当前卡片尚未被激活才触发 onItemClick，避免触发父级单选 toggle 取消选择 */
    const handleChunkSelect = useCallback(
      (e: React.MouseEvent) => {
        if (!isRowActive) {
          onItemClick(index, e)
        }
      },
      [isRowActive, onItemClick, index]
    )

    // 视频切片合集（排除纯 Stage 3 文本命中切片，避免渲染伪 0% 缩略帧）
    const videoChunks = useMemo(() => {
      const raw = hasMatchedChunks
        ? item.matchedChunks!
        : item.matchedChunk
          ? [item.matchedChunk]
          : []
      return raw.filter(c => c.source !== 'stage3_summary' && c.source !== 'stage3_speech')
    }, [hasMatchedChunks, item.matchedChunks, item.matchedChunk])

    // 音频切片合集（兼容多切片 matchedChunks 与单切片 matchedChunk）
    const audioChunks = useMemo(() => {
      if (hasMatchedChunks) return item.matchedChunks!
      if (item.matchedChunk) return [item.matchedChunk]
      return []
    }, [hasMatchedChunks, item.matchedChunks, item.matchedChunk])

    const effectiveCardHeight = cardHeight && cardHeight >= 80 ? Math.min(220, cardHeight) : 104
    // 左侧缩略图/图标框统一与全局等大（56~140px），保证所有卡片右侧标题列严格左对齐
    const mediaSize = Math.max(56, Math.min(140, Math.round(effectiveCardHeight * 0.65)))
    // 视频抽帧高度：按 16:9 比例等比变大变清晰（基准 38px，最大 80px）
    const chunkFrameHeight = Math.max(
      34,
      Math.min(80, Math.round((effectiveCardHeight - 60) * 0.7))
    )

    // 图片多模态描述内容
    const imageDesc = item.multimodalContent || item.description || ''

    // 视频切片折叠态 3 行上限高度（随 chunkFrameHeight 联动）
    const videoChunksMaxCollapsedHeight =
      MAX_COLLAPSED_WRAP_ROWS * chunkFrameHeight +
      (MAX_COLLAPSED_WRAP_ROWS - 1) * CHUNK_ROW_GAP_PX +
      CHUNK_CONTAINER_VPAD_PX

    // 检测标签栏是否超过 2 行上限（兼容真实 DOM 实测与 jsdom 无布局兜底）
    useLayoutEffect(() => {
      const el = tagsContainerRef.current
      if (!el || organizedTags.length === 0) {
        setHasTagsOverflow(false)
        setIsTagsExpanded(false)
        return
      }
      let overflow = false
      if (el.scrollHeight > 0 && el.clientHeight > 0) {
        overflow = isTagsExpanded
          ? el.scrollHeight > TAGS_MAX_COLLAPSED_HEIGHT + 2
          : el.scrollHeight > el.clientHeight + 2
      } else {
        // jsdom 无布局引擎兜底估算
        const availWidth = Math.max(
          180,
          (containerWidth || observedContentWidth || 720) - mediaSize - 44
        )
        let totalEstWidth = secondaryName ? Math.min(240, secondaryName.length * 7) + 8 : 0
        for (const tagItem of organizedTags) {
          totalEstWidth += Math.min(140, Math.max(36, (tagItem.name.length + 1) * 11 + 14)) + 4
        }
        overflow = Math.ceil(totalEstWidth / availWidth) > MAX_COLLAPSED_TAG_ROWS
      }
      setHasTagsOverflow(overflow)
      if (!overflow && isTagsExpanded) {
        setIsTagsExpanded(false)
      }
    }, [
      organizedTags,
      secondaryName,
      containerWidth,
      observedContentWidth,
      mediaSize,
      isTagsExpanded
    ])

    // 检测视频/音频切片区是否超过 3 行上限（兼容真实 DOM 实测与 jsdom 无布局兜底）
    const showSearchFreeFullSearchPlaceholder =
      getEditionPolicy().getVideoAnalysisCapSec() !== null && isVideo && videoChunks.length > 0
    const activeChunksCount = isVideo
      ? videoChunks.length + (showSearchFreeFullSearchPlaceholder ? 1 : 0)
      : isAudio
        ? audioChunks.length
        : 0
    const chunksMaxCollapsedHeight = isVideo
      ? videoChunksMaxCollapsedHeight
      : AUDIO_CHUNKS_MAX_COLLAPSED_HEIGHT
    useLayoutEffect(() => {
      const el = chunksContainerRef.current
      if (!el || activeChunksCount === 0) {
        setHasChunksOverflow(false)
        setIsChunksExpanded(false)
        return
      }
      let overflow = false
      if (el.scrollHeight > 0 && el.clientHeight > 0) {
        overflow = isChunksExpanded
          ? el.scrollHeight > chunksMaxCollapsedHeight + 2
          : el.scrollHeight > el.clientHeight + 2
      } else {
        // jsdom 无布局引擎兜底估算
        const availWidth = Math.max(
          160,
          (containerWidth || observedContentWidth || 720) - mediaSize - 44
        )
        const itemWidth = isVideo ? Math.round(chunkFrameHeight * (16 / 9)) : 180
        const perRow = Math.max(
          1,
          Math.floor((availWidth + CHUNK_ROW_GAP_PX) / (itemWidth + CHUNK_ROW_GAP_PX))
        )
        overflow = Math.ceil(activeChunksCount / perRow) > MAX_COLLAPSED_WRAP_ROWS
      }
      setHasChunksOverflow(overflow)
      if (!overflow && isChunksExpanded) {
        setIsChunksExpanded(false)
      }
    }, [
      activeChunksCount,
      isVideo,
      chunkFrameHeight,
      chunksMaxCollapsedHeight,
      containerWidth,
      observedContentWidth,
      mediaSize,
      isChunksExpanded
    ])

    return (
      <div
        className={cn(
          'w-full box-border px-4 py-2 flex items-start gap-3 border-b border-border/30 select-none transition-colors duration-150',
          'search-list-card overflow-x-hidden',
          isUnanalyzed && 'bg-amber-500/[0.02] dark:bg-amber-950/10',
          isRowActive
            ? 'bg-primary/10 dark:bg-primary/20 border-l-[3px] border-l-primary pl-[13px]'
            : 'hover:bg-accent/40 dark:hover:bg-accent/30'
        )}
        data-index={index}
        data-path={item.path}
        onClick={e => onItemClick(index, e)}
        onDoubleClick={() => onDoubleClick?.()}
        onContextMenu={e => onContextMenu(e, item)}
      >
        {/* ======================================================== */}
        {/* 左侧：64×64px 媒体缩略图 / 系统分类图标区 */}
        {/* ======================================================== */}
        <div
          style={{ width: `${mediaSize}px`, height: `${mediaSize}px` }}
          className="shrink-0 flex items-center justify-center overflow-hidden rounded-md border border-border/40 bg-muted/20"
          data-drag-handle={isRowActive && onFileDragStart ? 'file' : undefined}
          draggable={Boolean(isRowActive && onFileDragStart)}
          onDragStart={e => {
            if (!isRowActive || !onFileDragStart) return
            onFileDragStart(e)
          }}
        >
          {activeImageUrl && !imgError ? (
            <img
              src={activeImageUrl}
              alt={safeItemName}
              loading="lazy"
              decoding="async"
              className="w-full h-full object-cover transition-transform duration-200 hover:scale-105"
              onError={handleImageLoadError}
            />
          ) : (
            <SystemFileIcon
              path={item.path}
              extension={item.extension}
              iconSize="normal"
              className="w-8 h-8 object-contain"
              fallback={
                <MaterialIcon
                  icon={
                    isAudio ? 'audio_file' : isVideo ? 'movie' : isImage ? 'image' : 'description'
                  }
                  className="text-2xl text-primary"
                />
              }
            />
          )}
        </div>

        {/* ======================================================== */}
        {/* 右侧：弹性三行式信息流（标签与切片支持自动折行，最多 3 行可展开） */}
        {/* ======================================================== */}
        <div ref={contentColRef} className="flex-1 min-w-0 flex flex-col gap-1.5">
          {/* ------------------------------------------------------ */}
          {/* 第一行 (Row 1, 22px)：主文件名 + 双层 Flex 绝对右对齐度量列 */}
          {/* ------------------------------------------------------ */}
          <div className="flex items-center justify-between min-w-0 h-[22px]">
            {/* 左侧：智能文件名 / 原文件名 */}
            <div className="flex items-center gap-1.5 min-w-0 flex-1 mr-2">
              <HighlightTextPure
                text={primaryName}
                tokens={activeTagHighlightTokens}
                className="text-[13px] font-semibold text-foreground tracking-tight truncate max-w-full"
                title={item.path ? `${primaryName}\n${item.path}` : primaryName}
              />
            </div>

            {/* 右侧：双层 Flex 度量区（国际化自适应召回徽标 + 确定宽度时间与大小列） */}
            <div className="flex items-center gap-2 shrink-0 ml-2">
              {/* 1. 语义召回与展开徽标（随国际化语言长度自适应展开，无多余空隙） */}
              <div className="flex items-center gap-1 shrink-0">
                {/* 视频覆盖度胶囊微标 (FIN-05 / FIN-06) */}
                {isVideo &&
                  item.videoCoverage &&
                  item.videoCoverage.totalDurationSec > 0 &&
                  !item.videoCoverage.isFullyCovered &&
                  (() => {
                    const cov = item.videoCoverage!
                    const isShort = cov.totalDurationSec < 60
                    const coverageTitle = !isFreeTier
                      ? t('已完成前 {done} 快速分析，剩余画面（共 {total}）将在空闲时自动补齐', {
                          done: formatVideoTimestamp(cov.coveredDurationSec),
                          total: formatVideoTimestamp(cov.totalDurationSec)
                        })
                      : isShort
                        ? t('免费版已分析前 {done} 秒（60%），升级 Pro 自动补齐完整 {total} 秒', {
                            done: Math.max(1, Math.round(cov.coveredDurationSec)),
                            total: Math.max(1, Math.round(cov.totalDurationSec))
                          })
                        : t('免费版已分析前 {done}，升级 Pro 自动补齐完整 {total} 全片检索', {
                            done: formatVideoTimestamp(cov.coveredDurationSec),
                            total: formatVideoTimestamp(cov.totalDurationSec)
                          })

                    return (
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 text-[10px] font-mono font-medium px-1.5 py-0.5 rounded border cursor-pointer transition-colors shrink-0 whitespace-nowrap shadow-xs',
                          isFreeTier
                            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20'
                            : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20'
                        )}
                        title={coverageTitle}
                        onClick={e => {
                          e.stopPropagation()
                          if (isFreeTier) {
                            useTierStore.getState().openUpgradeDialog()
                            return
                          }
                          const vdState = useVirtualDirectoryStore.getState()
                          const matchedWs = workspaceDirectoryPath
                            ? vdState.workspaceDirectories.find(w =>
                                isPathEqual(w.path, workspaceDirectoryPath)
                              )
                            : undefined
                          const targetWsId = matchedWs?.id ?? vdState.currentWorkspaceDirectory?.id
                          if (targetWsId != null) {
                            void useSettingsStore.getState().openWorkspaceSettings({
                              workspaceId: targetWsId,
                              targetTab: 'pending_backfill'
                            })
                          } else {
                            toast.info(t('后台空闲时将自动补齐剩余视频画面'))
                          }
                        }}
                      >
                        <MaterialIcon
                          icon={isFreeTier ? 'lock' : 'schedule'}
                          className={cn(
                            'text-[11px]',
                            isFreeTier ? 'text-amber-500' : 'text-cyan-500'
                          )}
                        />
                        <span>
                          {`${formatVideoTimestamp(cov.coveredDurationSec)} / ${formatVideoTimestamp(cov.totalDurationSec)}`}
                        </span>
                      </span>
                    )
                  })()}
                {item.matchedPinyinCandidate && (
                  <span
                    className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-950/70 border-purple-200 dark:border-purple-800 shrink-0 whitespace-nowrap"
                    title={t('拼音展开: {cand}', { cand: item.matchedPinyinCandidate })}
                  >
                    <MaterialIcon icon="translate" className="text-[11px]" />
                    <span className="truncate max-w-[90px]">{item.matchedPinyinCandidate}</span>
                  </span>
                )}
                {provenanceBadges.map(badge => (
                  <span
                    key={badge.key}
                    data-testid={`search-provenance-badge-${badge.key}`}
                    className={cn(
                      'inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 whitespace-nowrap',
                      badge.className
                    )}
                    title={badge.tooltip}
                  >
                    <MaterialIcon icon={badge.icon} className="text-[11px]" />
                    <span>{badge.label}</span>
                  </span>
                ))}
              </div>

              {/* 2. 确定宽度度量列 (时间固定 78px 靠左，大小固定 70px 靠右，纵向对齐) */}
              <div className="flex items-center shrink-0 gap-2 font-mono text-[11px]">
                <span
                  className="w-[70px] text-left text-muted-foreground/75 truncate shrink-0"
                  title={item.modifiedAt ? formatDateTimeShort(item.modifiedAt) : undefined}
                >
                  {item.modifiedAt ? formatDateTimeShort(item.modifiedAt) : '-'}
                </span>
                <span className="min-w-[50px] text-right text-foreground/80 font-medium i18n-expand-fit">
                  {formatFileSize(item.size)}
                </span>
              </div>
            </div>
          </div>

          {/* ------------------------------------------------------ */}
          {/* 第二行 (Row 2)：真实文件名 (Hover 显路径) + 可折行标签序列（默认最多 2 行，按钮固定右下角不单独占行） */}
          {/* ------------------------------------------------------ */}
          {(secondaryName || organizedTags.length > 0) && (
            <div className="relative min-w-0">
              <div
                ref={tagsContainerRef}
                className="flex flex-wrap items-center gap-1 min-w-0 overflow-hidden"
                style={isTagsExpanded ? undefined : { maxHeight: `${TAGS_MAX_COLLAPSED_HEIGHT}px` }}
                title={organizedTags.map(t => `#${t.name}`).join(' ')}
              >
                {secondaryName ? (
                  <span
                    className="h-[18px] inline-flex items-center text-[11px] font-mono text-muted-foreground/80 max-w-[240px] truncate shrink-0 mr-1 cursor-default hover:text-foreground transition-colors"
                    title={item.path}
                  >
                    <HighlightTextPure text={secondaryName} tokens={activeTagHighlightTokens} />
                  </span>
                ) : null}

                {/* 标签微胶囊序列（三级梯队排序：关键词命中 > 融合标签 > 其它随机；过滤全年龄/已归档） */}
                {organizedTags.map((tagItem, tIdx) => {
                  const tagHighlightTokens = resolveTagHighlightTokens(
                    tagItem.name,
                    activeTagHighlightTokens,
                    tagItem.isKeywordMatch
                  )
                  return (
                    <HighlightTextPure
                      key={`${tagItem.name}-${tIdx}`}
                      text={`#${tagItem.name}`}
                      tokens={tagHighlightTokens}
                      title={`#${tagItem.name}`}
                      className={cn(
                        'h-[18px] inline-flex items-center text-[10px] leading-none px-1.5 rounded border shrink-0 truncate max-w-[140px]',
                        tagItem.isKeywordMatch
                          ? 'bg-primary/15 text-primary border-primary/35 font-medium'
                          : tagItem.isFused
                            ? 'bg-secondary/80 text-secondary-foreground border-border/50'
                            : 'bg-secondary/45 text-muted-foreground/90 border-border/30'
                      )}
                    />
                  )
                })}
              </div>
              {(hasTagsOverflow || isTagsExpanded) && (
                <button
                  type="button"
                  data-testid="search-card-toggle-tags"
                  className="absolute right-0 bottom-0 z-10 h-[18px] inline-flex items-center gap-0.5 px-1.5 rounded border border-primary/25 bg-background/95 dark:bg-card/95 text-[10px] leading-none font-medium text-primary hover:bg-primary/10 shadow-xs cursor-pointer select-none"
                  onClick={e => {
                    e.stopPropagation()
                    setIsTagsExpanded(prev => !prev)
                  }}
                  onDoubleClick={e => e.stopPropagation()}
                >
                  <span>
                    {isTagsExpanded ? t('收起') : `${t('展开全部')} (${organizedTags.length})`}
                  </span>
                  <MaterialIcon
                    icon={isTagsExpanded ? 'expand_less' : 'expand_more'}
                    className="text-xs"
                  />
                </button>
              )}
            </div>
          )}

          {/* ------------------------------------------------------ */}
          {/* 第三行 (Row 3)：类型化专有内容（紧贴标签行自适应紧凑排布，视频/音频切片自动折行最多 3 行） */}
          {/* ------------------------------------------------------ */}
          <div className="w-full min-w-0">
            {/* 分支 1: 视频微缩抽帧序列（自动折行，默认最多 3 行） */}
            {isVideo && videoChunks.length > 0 ? (
              <div className="relative w-full min-w-0">
                <div
                  ref={chunksContainerRef}
                  data-testid="search-card-video-chunks"
                  className="w-full flex flex-wrap items-start gap-2 py-0.5 overflow-hidden"
                  style={
                    isChunksExpanded
                      ? undefined
                      : { maxHeight: `${videoChunksMaxCollapsedHeight}px` }
                  }
                >
                  {videoChunks.map((chunk, cIdx) => (
                    <VideoChunkFrame
                      key={cIdx}
                      chunk={chunk}
                      filePath={item.path}
                      workspaceDirectoryPath={workspaceDirectoryPath}
                      category={(item as any).category}
                      frameHeight={chunkFrameHeight}
                      onPreviewSeek={handlePreviewSeek}
                      onItemSelect={handleChunkSelect}
                    />
                  ))}
                  {showSearchFreeFullSearchPlaceholder && (
                    <button
                      type="button"
                      data-testid="search-free-full-video-search-placeholder"
                      style={{
                        height: `${chunkFrameHeight}px`,
                        minWidth: `${Math.round(chunkFrameHeight * (16 / 9))}px`
                      }}
                      className="shrink-0 px-2 rounded border border-dashed border-border/60 bg-muted/35 hover:border-primary/60 hover:bg-primary/5 text-[10px] leading-tight text-muted-foreground/75 hover:text-primary flex items-center justify-center text-center transition-colors cursor-pointer select-none"
                      onClick={e => {
                        e.stopPropagation()
                        void openExternalLink(
                          resolveFullEditionWebsiteUrl({
                            region: getAppRegion(),
                            utmMedium: 'upgrade_banner'
                          })
                        )
                      }}
                      onDoubleClick={e => e.stopPropagation()}
                    >
                      <span>{t('需要全片搜索？')}</span>
                    </button>
                  )}
                </div>
                {(hasChunksOverflow || isChunksExpanded) && (
                  <button
                    type="button"
                    data-testid="search-card-toggle-chunks"
                    className="absolute right-0 bottom-0.5 z-10 h-[22px] inline-flex items-center gap-0.5 px-2 rounded-full border border-primary/25 bg-background/95 dark:bg-card/95 text-[11px] leading-none font-medium text-primary hover:bg-primary/10 shadow-sm cursor-pointer select-none"
                    onClick={e => {
                      e.stopPropagation()
                      setIsChunksExpanded(prev => !prev)
                    }}
                    onDoubleClick={e => e.stopPropagation()}
                  >
                    <span>
                      {isChunksExpanded ? t('收起') : `${t('展开全部')} (${videoChunks.length})`}
                    </span>
                    <MaterialIcon
                      icon={isChunksExpanded ? 'expand_less' : 'expand_more'}
                      className="text-xs"
                    />
                  </button>
                )}
                {stage3Match?.snippet && (
                  <p
                    data-testid="search-stage3-snippet"
                    className={cn(
                      'mt-1 text-xs text-foreground/80 leading-snug line-clamp-2 overflow-hidden',
                      isPrivateItem && 'ph-mask'
                    )}
                  >
                    <span className="font-mono text-[11px] text-sky-700 dark:text-sky-300 mr-1.5">
                      [{formatVideoTimestamp(stage3Match.startSec)}]
                    </span>
                    <span>{stage3Match.snippet}</span>
                  </p>
                )}
              </div>
            ) : isAudio && audioChunks.length > 0 ? (
              /* 分支 2: 音频时序 ASR 命名切片芯片序列（自动折行，默认最多 3 行） */
              <div className="relative w-full min-w-0">
                <div
                  ref={chunksContainerRef}
                  data-testid="search-card-audio-chunks"
                  className="w-full flex flex-wrap items-start gap-2 py-0.5 overflow-hidden"
                  style={
                    isChunksExpanded
                      ? undefined
                      : { maxHeight: `${AUDIO_CHUNKS_MAX_COLLAPSED_HEIGHT}px` }
                  }
                >
                  {audioChunks.map((chunk, cIdx) => (
                    <AudioChunkChip
                      key={cIdx}
                      chunk={{
                        ...chunk,
                        text: (chunk as any).text || item.snippet || item.description
                      }}
                      filePath={item.path}
                      category={(item as any).category}
                      onPreviewSeek={handlePreviewSeek}
                      onItemSelect={handleChunkSelect}
                    />
                  ))}
                </div>
                {(hasChunksOverflow || isChunksExpanded) && (
                  <button
                    type="button"
                    data-testid="search-card-toggle-chunks"
                    className="absolute right-0 bottom-0.5 z-10 h-[22px] inline-flex items-center gap-0.5 px-2 rounded-full border border-primary/25 bg-background/95 dark:bg-card/95 text-[11px] leading-none font-medium text-primary hover:bg-primary/10 shadow-sm cursor-pointer select-none"
                    onClick={e => {
                      e.stopPropagation()
                      setIsChunksExpanded(prev => !prev)
                    }}
                    onDoubleClick={e => e.stopPropagation()}
                  >
                    <span>
                      {isChunksExpanded ? t('收起') : `${t('展开全部')} (${audioChunks.length})`}
                    </span>
                    <MaterialIcon
                      icon={isChunksExpanded ? 'expand_less' : 'expand_more'}
                      className="text-xs"
                    />
                  </button>
                )}
              </div>
            ) : isImage && imageDesc ? (
              /* 分支 3: 图片多模态 AI 描述 */
              <div
                className={cn(
                  'text-xs text-foreground/80 overflow-hidden leading-relaxed break-words w-full',
                  effectiveCardHeight > 170
                    ? 'line-clamp-6'
                    : effectiveCardHeight > 135
                      ? 'line-clamp-4'
                      : 'line-clamp-2'
                )}
                title={imageDesc}
              >
                <span className="inline-flex items-center gap-1 text-primary font-medium mr-1.5 select-none">
                  <MaterialIcon icon="auto_awesome" className="text-xs text-violet-500" />
                  {t('AI描述')}:
                </span>
                <HighlightTextPure text={imageDesc} tokens={activeTagHighlightTokens} />
              </div>
            ) : isUnanalyzed ? (
              /* 分支 4: 未分析状态提示与立即分析按钮 */
              <div className="flex items-center gap-2 text-xs text-amber-600 dark:text-amber-400 min-w-0 truncate">
                <span className="truncate">{t('尚未进行 AI 深度分析，命中文件名')}</span>
                <button
                  type="button"
                  disabled={isQueueSubmitting}
                  className="shrink-0 inline-flex items-center gap-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:underline cursor-pointer disabled:opacity-50"
                  onClick={handleAnalyzeNow}
                >
                  <MaterialIcon icon="bolt" className="text-xs" />
                  <span>{isQueueSubmitting ? t('已提交') : t('立即分析')}</span>
                </button>
              </div>
            ) : stage3Match?.snippet ? (
              /* 分支 4.5: Stage 3 分段命中片段（带时间前缀，私有目录施加 ph-mask） */
              <p
                data-testid="search-stage3-snippet"
                className={cn(
                  'text-xs text-foreground/80 leading-snug overflow-hidden',
                  isPrivateItem && 'ph-mask',
                  effectiveCardHeight > 170
                    ? 'line-clamp-6'
                    : effectiveCardHeight > 135
                      ? 'line-clamp-4'
                      : 'line-clamp-2'
                )}
              >
                <span className="font-mono text-[11px] text-sky-700 dark:text-sky-300 mr-1.5">
                  [{formatVideoTimestamp(stage3Match.startSec)}]
                </span>
                <span>{stage3Match.snippet}</span>
              </p>
            ) : item.snippet ? (
              /* 分支 5: 文本富高亮摘要 */
              <p
                className={cn(
                  'text-xs text-foreground/80 leading-snug [&_mark]:bg-amber-300/60 [&_mark]:dark:bg-amber-400/30 [&_mark]:text-amber-950 [&_mark]:dark:text-amber-100 [&_mark]:font-semibold [&_mark]:rounded-sm [&_mark]:px-0.5 overflow-hidden',
                  effectiveCardHeight > 170
                    ? 'line-clamp-6'
                    : effectiveCardHeight > 135
                      ? 'line-clamp-4'
                      : 'line-clamp-2'
                )}
                title={item.snippet.replace(/<[^>]+>/g, '')}
                dangerouslySetInnerHTML={{ __html: sanitizeSnippetHtml(item.snippet) }}
              />
            ) : item.description ? (
              /* 分支 6: 普通文件描述 */
              <p
                className={cn(
                  'text-xs text-foreground/75 leading-snug overflow-hidden',
                  effectiveCardHeight > 170
                    ? 'line-clamp-6'
                    : effectiveCardHeight > 135
                      ? 'line-clamp-4'
                      : 'line-clamp-2'
                )}
                title={item.description}
              >
                <HighlightTextPure text={item.description} tokens={activeTagHighlightTokens} />
              </p>
            ) : (
              /* 分支 7: 兜底路径/格式提示 */
              <span className="text-[11px] text-muted-foreground/60 italic">
                {t('无额外上下文信息')}
              </span>
            )}
          </div>
        </div>
      </div>
    )
  }
)

SearchListCardPure.displayName = 'SearchListCardPure'

/**
 * 搜索列表模式专属卡片（兼容外部独立调用与单测的 Store 包装层）
 */
export const SearchListCard = React.memo((props: SearchListCardProps) => {
  const userTier = useTierStore(s => s.tier)
  const storeIsFreeTier = (userTier ?? UserTier.FREE) === UserTier.FREE
  const storeGlobalKeyword = useSearchStore(s => s.globalSearchKeyword)
  const storeRealKeyword = useSearchStore(s => s.realDirectoryKeyword)
  const storeAnalyzedKeyword = useSearchStore(s => s.analyzedDirectoryKeyword)
  const storeVirtualKeyword = useSearchStore(s => s.virtualDirectoryKeyword)
  const storeTokens = useSearchStore(s => s.searchTokens)
  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const storeSwap = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)

  const effectiveKeyword =
    props.searchKeyword !== undefined
      ? props.searchKeyword
      : storeGlobalKeyword || storeAnalyzedKeyword || storeVirtualKeyword || storeRealKeyword || ''
  const effectiveTokens =
    props.searchTokens && props.searchTokens.length > 0 ? props.searchTokens : storeTokens

  return (
    <SearchListCardPure
      {...props}
      searchKeyword={effectiveKeyword}
      searchTokens={effectiveTokens}
      swapFileNameDisplay={props.swapFileNameDisplay ?? storeSwap}
      isFreeTier={props.isFreeTier ?? storeIsFreeTier}
    />
  )
})

SearchListCard.displayName = 'SearchListCard'
