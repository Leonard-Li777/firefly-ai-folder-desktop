import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@app/languages'
import { LogCategory, logger, shouldCurateCoalescedTag } from '@firefly/shared'
import { cn } from '../../lib/utils'
import { openExternalLink } from '../../lib/external-link'
import { getEditionPolicy } from '../../../shared/edition'
import { resolveFullEditionWebsiteUrl } from '../../../shared/full-edition-url'
import { PersistentTooltip, useSafePathname } from '../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../constants/onboarding-badges'

export type VideoTimelineViewMode = 'curated' | 'timeline' | 'chunks'

export interface AggregatedVideoChunkTag {
  tagCode: string
  tagName: string
  viaParentCode: string | null
  source?: string
  frequency: number
  episodeCount?: number
  maxConfidence: number
  firstStartSec: number
  rawUnionDurationSec?: number
  medianSpanSec?: number
  timestamps: Array<{ chunkIndex: number; startSec: number; endSec: number; confidence: number }>
}

export interface VideoChunkSliceGroup {
  chunkIndex: number
  startSec: number
  endSec: number
  tags: Array<{
    tagCode: string
    tagName: string
    confidence: number
    source?: string
  }>
}

export interface TimelineSliceRepresentativeTag {
  chunkIndex: number
  startSec: number
  endSec: number
  tagCode: string
  tagName: string
  confidence: number
  source?: string
}

function normalizeTagSource(source?: string): string {
  const normalized = (source ?? '').trim().toLowerCase()
  return normalized || 'visual'
}

function getTagSourceSortOrder(source?: string): number {
  const normalized = normalizeTagSource(source)
  if (normalized === 'visual') return 0
  if (normalized === 'decision_text') return 2
  return 1
}

const CURATED_MIN_FREQUENCY = 2
const CURATED_MIN_CONFIDENCE = 0.5
const CURATED_HIGH_CONFIDENCE_BYPASS = 0.78
const CURATED_LIMIT = 12

function computeCuratedScore(tag: AggregatedVideoChunkTag): number {
  const episodes = tag.episodeCount ?? tag.frequency
  return tag.maxConfidence + Math.min(0.4, Math.max(0, episodes - 1) * 0.1)
}

/**
 * 精选视图投影：直接消费 DAO 单点合并结果，不做二次区间合并；
 * 复用 @firefly/shared 的 shouldCurateCoalescedTag 保持精选准入与 DAO 单一事实源一致。
 * 先按综合分挑出 Top N 精选标签，最终按时间切片顺序（firstStartSec 升序）展示。
 */
export function buildCuratedTimelineTags(
  tags: AggregatedVideoChunkTag[]
): AggregatedVideoChunkTag[] {
  if (tags.length === 0) return []
  const qualified = tags.filter(item =>
    shouldCurateCoalescedTag({
      maxConfidence: item.maxConfidence,
      episodeCount: item.episodeCount ?? item.frequency,
      rawUnionDurationSec: item.rawUnionDurationSec,
      medianSpanSec: item.medianSpanSec,
      minFrequency: CURATED_MIN_FREQUENCY,
      minConfidence: CURATED_MIN_CONFIDENCE,
      highConfidenceBypass: CURATED_HIGH_CONFIDENCE_BYPASS
    })
  )
  const source = qualified.length > 0 ? qualified : tags
  return [...source]
    .sort(
      (a, b) => computeCuratedScore(b) - computeCuratedScore(a) || a.firstStartSec - b.firstStartSec
    )
    .slice(0, CURATED_LIMIT)
    .sort(
      (a, b) =>
        a.firstStartSec - b.firstStartSec ||
        computeCuratedScore(b) - computeCuratedScore(a) ||
        a.tagCode.localeCompare(b.tagCode)
    )
}

export function buildChunkSliceGroups(tags: AggregatedVideoChunkTag[]): VideoChunkSliceGroup[] {
  if (tags.length === 0) return []
  // 按展示秒级时间轴刻度归并，确保同一时间点（如 0:11）的所有标签聚合在同一行且不因跨片置信度漂移拆行或串位
  const sliceMap = new Map<number, VideoChunkSliceGroup>()

  for (const tag of tags) {
    const entries =
      tag.timestamps.length > 0
        ? tag.timestamps
        : [
            {
              chunkIndex: Math.round(tag.firstStartSec),
              startSec: tag.firstStartSec,
              endSec: tag.firstStartSec,
              confidence: tag.maxConfidence
            }
          ]
    for (const ts of entries) {
      const safeStartSec = Number.isFinite(ts.startSec) ? Math.max(0, ts.startSec) : 0
      const bucketSec = Math.floor(safeStartSec)
      let group = sliceMap.get(bucketSec)
      if (!group) {
        group = {
          chunkIndex: ts.chunkIndex,
          startSec: safeStartSec,
          endSec: Number.isFinite(ts.endSec) ? Math.max(safeStartSec, ts.endSec) : safeStartSec,
          tags: []
        }
        sliceMap.set(bucketSec, group)
      } else {
        if (safeStartSec < group.startSec) {
          group.startSec = safeStartSec
        }
        if (Number.isFinite(ts.endSec) && ts.endSec > group.endSec) {
          group.endSec = ts.endSec
        }
        if (ts.chunkIndex < group.chunkIndex) {
          group.chunkIndex = ts.chunkIndex
        }
      }
      const tagSource = normalizeTagSource(tag.source)
      const existingTag = group.tags.find(
        item => item.tagCode === tag.tagCode && normalizeTagSource(item.source) === tagSource
      )
      if (!existingTag) {
        group.tags.push({
          tagCode: tag.tagCode,
          tagName: tag.tagName,
          confidence: ts.confidence,
          source: tagSource
        })
      } else if (ts.confidence > existingTag.confidence) {
        existingTag.confidence = ts.confidence
      }
    }
  }

  return Array.from(sliceMap.values())
    .sort((a, b) => a.startSec - b.startSec || a.chunkIndex - b.chunkIndex)
    .map(group => ({
      ...group,
      tags: [...group.tags].sort(
        (a, b) =>
          getTagSourceSortOrder(a.source) - getTagSourceSortOrder(b.source) ||
          b.confidence - a.confidence ||
          a.tagCode.localeCompare(b.tagCode)
      )
    }))
}

/**
 * 「按时间」视图投影：从每个时间片段中仅选取 1 个代表标签（置信度最高；同置信度按 tagCode 升序确定性破平局），
 * 避免同一时间片段罗列全部标签。
 */
export function buildTimelineRepresentativeTags(
  chunkSlices: VideoChunkSliceGroup[]
): TimelineSliceRepresentativeTag[] {
  const result: TimelineSliceRepresentativeTag[] = []
  for (const slice of chunkSlices) {
    if (!slice.tags || slice.tags.length === 0) continue
    let primary = slice.tags[0]
    for (let i = 1; i < slice.tags.length; i += 1) {
      const candidate = slice.tags[i]
      if (
        candidate.confidence > primary.confidence ||
        (candidate.confidence === primary.confidence &&
          candidate.tagCode.localeCompare(primary.tagCode) < 0)
      ) {
        primary = candidate
      }
    }
    result.push({
      chunkIndex: slice.chunkIndex,
      startSec: slice.startSec,
      endSec: slice.endSec,
      tagCode: primary.tagCode,
      tagName: primary.tagName,
      confidence: primary.confidence,
      source: normalizeTagSource(primary.source)
    })
  }
  return result
}

export type TimelineSliceMatchMode = 'exact' | 'nearest'

/**
 * 在按 startSec 升序排列的时间切片数组中定位当前播放进度命中的唯一切片索引。
 *
 * 前置条件：`slices` 必须按 `startSec` 升序排列。
 * 根因防护：聚合标签的 `timestamps` 经跨片段 episode 合并后，`endSec` 可能跨越后续多个切片；
 * 若逐项独立判断 `startSec <= t < endSec` 或在 `exact` 模式向前扫描更早切片，会导致多高亮或回跳至旧切片。
 * 此处通过二分定位最后一个 `startSec <= currentTimeSec` 的切片，保证任意时刻至多高亮 1 个切片：
 * - `mode === 'exact'`（默认，供「精选」视图使用）：仅校验该最新切片 `currentTimeSec < rawEnd`（不向前回跳旧跨片区间），未精确命中返回 `-1`；
 * - `mode === 'nearest'`（供「按时间」与「全部标签」视图使用）：始终高亮 1 个最能代表当前大致进度的切片——
 *   落在切片间隙或片尾之后时保持高亮最近已过的切片，尚未到达首个切片（`0 <= currentTimeSec < slices[0].startSec`）时高亮首项 `0`。
 */
export function findActiveTimelineSliceIndex(
  slices: ReadonlyArray<{ startSec: number; endSec: number }>,
  currentTimeSec?: number,
  mode: TimelineSliceMatchMode = 'exact'
): number {
  if (
    typeof currentTimeSec !== 'number' ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < 0 ||
    slices.length === 0
  ) {
    return -1
  }
  let lo = 0
  let hi = slices.length - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (slices[mid].startSec <= currentTimeSec) {
      candidate = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (mode === 'nearest') {
    return candidate >= 0 ? candidate : 0
  }
  if (candidate < 0) return -1
  const slice = slices[candidate]
  const rawEnd = slice.endSec > slice.startSec ? slice.endSec : slice.startSec + 1
  return currentTimeSec < rawEnd ? candidate : -1
}

/**
 * 在「精选」视图中，根据精确命中的当前切片选出至多 1 个高亮标签：
 * - 未精确命中任何切片时返回 `null`（精选标签跨度大，不做空档兜底）；
 * - 若调用方传入 `preferredTagCode`（如用户刚点击的精选标签）且该标签存在于当前切片及精选集合中，优先高亮它以防“点 A 亮 B”；
 * - 否则在当前切片命中的精选标签中，优先选展示时间戳（`firstStartSec`）与当前切片同秒的标签，
 *   再按当前切片内置信度降序（非有限值按 `-Infinity` 兜底）、`tagCode` 码点升序确定性破平局，保证任意时刻至多高亮 1 个标签。
 */
export function findActiveCuratedTagCode(
  curatedTags: ReadonlyArray<Pick<AggregatedVideoChunkTag, 'tagCode' | 'firstStartSec'>>,
  activeSlice?: VideoChunkSliceGroup | null,
  preferredTagCode?: string | null
): string | null {
  if (!activeSlice || activeSlice.tags.length === 0 || curatedTags.length === 0) {
    return null
  }
  const curatedByCode = new Map(curatedTags.map(tag => [tag.tagCode, tag]))
  if (
    preferredTagCode &&
    curatedByCode.has(preferredTagCode) &&
    activeSlice.tags.some(sliceTag => sliceTag.tagCode === preferredTagCode)
  ) {
    return preferredTagCode
  }
  const activeBucketSec = Math.floor(activeSlice.startSec)
  let best: { tagCode: string; matchesBucket: boolean; confidence: number } | null = null

  for (const sliceTag of activeSlice.tags) {
    const curated = curatedByCode.get(sliceTag.tagCode)
    if (!curated) continue
    const matchesBucket = Math.floor(curated.firstStartSec) === activeBucketSec
    const confidence = Number.isFinite(sliceTag.confidence) ? sliceTag.confidence : -Infinity
    if (
      !best ||
      (matchesBucket && !best.matchesBucket) ||
      (matchesBucket === best.matchesBucket &&
        (confidence > best.confidence ||
          (confidence === best.confidence && sliceTag.tagCode < best.tagCode)))
    ) {
      best = { tagCode: sliceTag.tagCode, matchesBucket, confidence }
    }
  }
  return best?.tagCode ?? null
}

interface VideoChunkTagTimelineProps {
  filePath: string
  formatTimestamp: (sec: number) => string
  onJumpToTime: (sec: number) => void
  /** 是否处于私有目录：开启时施加 ph-mask 防止标签文本被埋点采集 */
  isPrivate?: boolean
  /** 节流后的当前播放进度（秒），用于高亮当前命中的时间胶囊 */
  currentTimeSec?: number
  /** 当前视频播放倍速，用于高倍速下切换即时滚动跟随，避免平滑滚动滞后 */
  playbackRate?: number
  /** 自适应布局容器附加样式 */
  className?: string
  /** 自适应布局动态内联样式（如竖排 maxHeight） */
  style?: React.CSSProperties
  /** 标签有无状态变化回调，供父容器驱动左右/上下自适应分栏 */
  onTagsVisibilityChange?: (hasTags: boolean) => void
  /** Tab 切换模式下隐藏内部标题，避免与外层 Tab 标题重复 */
  hideTitle?: boolean
  /** Tab 切换模式下由外层注入的一级 Tab 导航，与右侧二级分段器同行合体 */
  headerLeading?: React.ReactNode
  /** 当前面板在 Tab 切换模式下是否处于可见激活态（非 Tab 模式默认 true） */
  isPanelActive?: boolean
}

/**
 * 视频时间轴切片视觉标签跳轴胶囊栏 (#93)
 *
 * 读取 `file_chunk_tags` 频次阈值聚合结果，点击胶囊即跳轴至该画面标签对应时间戳；
 * 重复点击同一跨片高频标签可按时间顺序依次跳转各出现片段。
 */
export const VideoChunkTagTimeline: React.FC<VideoChunkTagTimelineProps> = ({
  filePath,
  formatTimestamp,
  onJumpToTime,
  isPrivate = false,
  currentTimeSec,
  playbackRate = 1,
  className,
  style,
  onTagsVisibilityChange,
  hideTitle = false,
  headerLeading,
  isPanelActive = true
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const pathname = useSafePathname()
  const isAnalyzedDirectory = pathname === '/analyzed-directory'
  const [tags, setTags] = useState<AggregatedVideoChunkTag[]>([])
  const [viewMode, setViewMode] = useState<VideoTimelineViewMode>('timeline')
  const [preferredCuratedSelection, setPreferredCuratedSelection] = useState<{
    tagCode: string
    sliceBucketSec: number
  } | null>(null)
  const cycleIndexByTagRef = useRef<Map<string, number>>(new Map())
  const onVisibilityChangeRef = useRef(onTagsVisibilityChange)
  onVisibilityChangeRef.current = onTagsVisibilityChange
  const requestSeqRef = useRef(0)
  const isMountedRef = useRef(true)
  const lastSeenStatusRef = useRef<string | null>(null)
  const seenTerminalDeltaKeysRef = useRef<Set<string>>(new Set())
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const userScrollPauseUntilRef = useRef<number>(0)
  const playbackRateRef = useRef<number>(playbackRate)
  playbackRateRef.current = playbackRate

  const curatedTags = useMemo(() => buildCuratedTimelineTags(tags), [tags])
  const chunkSlices = useMemo(() => buildChunkSliceGroups(tags), [tags])
  const timelineSliceTags = useMemo(
    () => buildTimelineRepresentativeTags(chunkSlices),
    [chunkSlices]
  )
  // 「全部标签」与「按时间」采用持续进度高亮（始终高亮 1 项以标明当前大致进度）
  const activeChunkSliceIndex = useMemo(
    () => findActiveTimelineSliceIndex(chunkSlices, currentTimeSec, 'nearest'),
    [chunkSlices, currentTimeSec]
  )
  const activeTimelineSliceIndex = useMemo(
    () => findActiveTimelineSliceIndex(timelineSliceTags, currentTimeSec, 'nearest'),
    [timelineSliceTags, currentTimeSec]
  )
  // 「精选」视图删减了大量切片、时间跨度较大，保持精确区间命中且至多高亮 1 个标签
  const exactActiveChunkSliceIndex = useMemo(
    () => findActiveTimelineSliceIndex(chunkSlices, currentTimeSec, 'exact'),
    [chunkSlices, currentTimeSec]
  )
  const activeCuratedTagCode = useMemo(() => {
    if (exactActiveChunkSliceIndex < 0) return null
    const activeSlice = chunkSlices[exactActiveChunkSliceIndex]
    const preferredTagCode =
      preferredCuratedSelection &&
      activeSlice &&
      Math.floor(activeSlice.startSec) === preferredCuratedSelection.sliceBucketSec
        ? preferredCuratedSelection.tagCode
        : null
    return findActiveCuratedTagCode(curatedTags, activeSlice, preferredTagCode)
  }, [curatedTags, chunkSlices, exactActiveChunkSliceIndex, preferredCuratedSelection])

  // 跟随视频播放进度自动滚动至当前高亮的标签/切片（含用户滚轮 4s 暂停保护，高倍速 >=2x 使用即时滚动防滞后）
  const activeScrollKey =
    viewMode === 'chunks'
      ? activeChunkSliceIndex >= 0
        ? `chunks:${activeChunkSliceIndex}`
        : null
      : viewMode === 'timeline'
        ? activeTimelineSliceIndex >= 0
          ? `timeline:${activeTimelineSliceIndex}`
          : null
        : activeCuratedTagCode
          ? `curated:${activeCuratedTagCode}`
          : null

  useEffect(() => {
    if (!activeScrollKey) return
    if (Date.now() < userScrollPauseUntilRef.current) return
    const container = scrollContainerRef.current
    if (!container) return
    const activeEl = container.querySelector('[data-active="true"]') as HTMLElement | null
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({
        block: 'nearest',
        behavior: playbackRateRef.current >= 2 ? 'auto' : 'smooth'
      })
    }
  }, [activeScrollKey])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
    }
  }, [])

  const fetchTags = useCallback(
    (resetBeforeFetch: boolean) => {
      const seq = ++requestSeqRef.current
      if (resetBeforeFetch) {
        cycleIndexByTagRef.current.clear()
        setPreferredCuratedSelection(null)
        // 切换文件或语言前立即清空旧标签并同步父级隐藏态，防止跨视频切换串味
        setTags([])
        onVisibilityChangeRef.current?.(false)
      }
      const fetcher = window.electronAPI?.getVideoChunkTagsByFilePath
      if (typeof fetcher !== 'function' || !filePath) {
        return
      }
      void Promise.resolve(fetcher(filePath, undefined, activeLanguage))
        .then((res: AggregatedVideoChunkTag[] | undefined) => {
          if (!isMountedRef.current || seq !== requestSeqRef.current) return
          const nextTags = Array.isArray(res)
            ? [...res]
                .filter(tag => typeof tag?.tagName === 'string' && tag.tagName.trim() !== '')
                .sort(
                  (a, b) => a.firstStartSec - b.firstStartSec || b.maxConfidence - a.maxConfidence
                )
            : []
          setTags(nextTags)
          // 在异步落定后直接同步父级可见性，彻底免疫 React 自动批处理与父子 effect 执行时序竞争
          onVisibilityChangeRef.current?.(nextTags.length > 0)
        })
        .catch(err => {
          if (!isMountedRef.current || seq !== requestSeqRef.current) return
          if (resetBeforeFetch) {
            setTags([])
            onVisibilityChangeRef.current?.(false)
          }
          logger.debug(LogCategory.RENDERER, '[VideoChunkTagTimeline] 获取视频切片标签跳过:', err)
        })
    },
    [filePath, activeLanguage]
  )

  // 尾沿防抖静默刷新：合并同批次多条 completed 增量与高频全局更新事件，防止冗余 IPC 与请求饥饿
  const scheduleSilentRefresh = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current)
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      fetchTags(false)
    }, 200)
  }, [fetchTags])

  // 1. 切换文件或语言时清空旧状态并拉取
  useEffect(() => {
    lastSeenStatusRef.current = null
    seenTerminalDeltaKeysRef.current.clear()
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
    fetchTags(true)
    return () => {
      // 递增序号使在途旧请求结果失效，并清理挂起的防抖定时器
      requestSeqRef.current += 1
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [fetchTags])

  // 2. 监听分析队列完成事件（与 useFileMultimodalContent 同源双轨 terminalDeltas），
  // 解决视频正在预览期间分析或分段补全完毕后，时间轴标签不会自动刷出的问题
  useEffect(() => {
    if (!filePath || !window.electronAPI?.onAnalysisQueueUpdated) return

    const cleanup = window.electronAPI.onAnalysisQueueUpdated((rawPayload: any) => {
      const isPathEqual = window.electronAPI?.utils?.isPathEqual
      const isDualTrack = Boolean(
        rawPayload &&
        typeof rawPayload === 'object' &&
        ('snapshot' in rawPayload || 'terminalDeltas' in rawPayload || 'kind' in rawPayload)
      )
      const snapshot = isDualTrack ? rawPayload.snapshot : rawPayload
      const terminalDeltas: any[] =
        rawPayload && typeof rawPayload === 'object' && Array.isArray(rawPayload.terminalDeltas)
          ? rawPayload.terminalDeltas
          : []

      let handledByDelta = false
      let shouldRefreshFromDelta = false
      for (const delta of terminalDeltas) {
        const matched =
          delta?.path && (isPathEqual ? isPathEqual(delta.path, filePath) : delta.path === filePath)
        if (!matched) continue
        const dedupeKey = `${delta.id}:${delta.status}:${delta.updatedAt}`
        if (seenTerminalDeltaKeysRef.current.has(dedupeKey)) continue
        if (seenTerminalDeltaKeysRef.current.size >= 500) {
          seenTerminalDeltaKeysRef.current.clear()
        }
        seenTerminalDeltaKeysRef.current.add(dedupeKey)
        if (delta.status === 'completed') {
          handledByDelta = true
          shouldRefreshFromDelta = true
          lastSeenStatusRef.current = 'completed'
        } else {
          lastSeenStatusRef.current = delta.status
        }
      }
      if (shouldRefreshFromDelta) {
        scheduleSilentRefresh()
      }
      if (handledByDelta) return

      const items = snapshot?.items || []
      const queueItem = items.find((i: any) =>
        i?.path && isPathEqual ? isPathEqual(i.path, filePath) : i?.path === filePath
      )
      if (queueItem) {
        if (
          !isDualTrack &&
          queueItem.status === 'completed' &&
          lastSeenStatusRef.current !== 'completed'
        ) {
          lastSeenStatusRef.current = 'completed'
          scheduleSilentRefresh()
        } else {
          lastSeenStatusRef.current = queueItem.status
        }
      }
    })

    return () => {
      cleanup?.()
    }
  }, [filePath, scheduleSilentRefresh])

  // 3. 监听全局文件数据更新事件（如 files-updated / smartname-updated）以同步后台分段补全与重分析结果
  useEffect(() => {
    if (!filePath) return
    const handleUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ filePath?: string; path?: string } | undefined>)
        ?.detail
      const eventPath = detail?.filePath || detail?.path
      if (typeof eventPath === 'string' && eventPath.length > 0) {
        const isPathEqual = window.electronAPI?.utils?.isPathEqual
        const matched = isPathEqual ? isPathEqual(eventPath, filePath) : eventPath === filePath
        if (!matched) return
      }
      scheduleSilentRefresh()
    }
    window.addEventListener('files-updated', handleUpdate)
    window.addEventListener('smartname-updated', handleUpdate)
    return () => {
      window.removeEventListener('files-updated', handleUpdate)
      window.removeEventListener('smartname-updated', handleUpdate)
    }
  }, [filePath, scheduleSilentRefresh])

  if (tags.length === 0) return null

  const handleTagClick = (tag: AggregatedVideoChunkTag) => {
    const list = tag.timestamps.length > 0 ? tag.timestamps : [{ startSec: tag.firstStartSec }]
    const prevIdx = cycleIndexByTagRef.current.get(tag.tagCode) ?? -1
    const nextIdx = (prevIdx + 1) % list.length
    cycleIndexByTagRef.current.set(tag.tagCode, nextIdx)
    const targetSec = list[nextIdx].startSec
    setPreferredCuratedSelection({
      tagCode: tag.tagCode,
      sliceBucketSec: Math.floor(Number.isFinite(targetSec) ? Math.max(0, targetSec) : 0)
    })
    onJumpToTime(targetSec)
  }

  const modeTabs: Array<{ id: VideoTimelineViewMode; label: string }> = [
    { id: 'curated', label: t('精选') },
    { id: 'timeline', label: t('按时间') },
    { id: 'chunks', label: t('全部标签') }
  ]

  return (
    <div
      data-testid="video-chunk-tag-timeline"
      className={cn(
        'w-full max-w-2xl flex flex-col gap-1.5 overflow-hidden',
        isPrivate && 'ph-mask',
        className
      )}
      style={style}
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
          <div className="text-xs text-foreground/90 font-semibold flex items-center gap-1.5 shrink-0">
            <span className="material-icons text-[14px] text-primary">local_offer</span>
            {t('标签时间轴')}
          </div>
        ) : null}
        <div
          role="tablist"
          aria-label={t('标签时间轴展示模式')}
          className="inline-flex items-center p-0.5 rounded-md bg-muted/70 border border-border/50 text-[11px] shrink-0 ml-auto"
        >
          {modeTabs.map(tab => {
            const active = viewMode === tab.id
            const tabButton = (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`video-timeline-tab-${tab.id}`}
                onClick={() => setViewMode(tab.id)}
                className={cn(
                  'px-2 py-0.5 rounded-[4px] transition-all cursor-pointer',
                  active
                    ? 'bg-background text-foreground font-medium shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {tab.label}
              </button>
            )

            if (tab.id === 'chunks') {
              return (
                <PersistentTooltip
                  key={tab.id}
                  mode="badge"
                  id={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_ALL_TAGS.id}
                  step={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_ALL_TAGS.step}
                  position={ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_ALL_TAGS.position}
                  visible={isAnalyzedDirectory && isPanelActive}
                >
                  {tabButton}
                </PersistentTooltip>
              )
            }

            return tabButton
          })}
        </div>
      </div>

      {viewMode === 'chunks' ? (
        <div
          ref={scrollContainerRef}
          data-testid="video-timeline-chunks-view"
          onWheel={() => {
            userScrollPauseUntilRef.current = Date.now() + 4000
          }}
          className="flex flex-col gap-1.5 flex-1 min-h-0 overflow-y-auto preview-scrollbar"
        >
          {chunkSlices.map((slice, sliceIdx) => {
            const isSliceActive = sliceIdx === activeChunkSliceIndex
            return (
              <div
                key={`${slice.chunkIndex}-${slice.startSec}`}
                data-testid={`video-timeline-slice-${slice.chunkIndex}`}
                data-active={isSliceActive ? 'true' : undefined}
                className={cn(
                  'flex items-start gap-1.5 text-[11px] rounded px-1 py-0.5 transition-colors',
                  isSliceActive && 'bg-primary/10'
                )}
              >
                <button
                  type="button"
                  onClick={() => onJumpToTime(slice.startSec)}
                  className={cn(
                    'shrink-0 font-mono text-[10px] hover:text-primary pt-0.5 tabular-nums transition-colors',
                    isSliceActive ? 'text-primary font-semibold' : 'text-muted-foreground'
                  )}
                  title={t('点击跳转到该画面出现的时间点')}
                >
                  {formatTimestamp(slice.startSec)}：
                </button>
                <div className="flex flex-wrap items-center gap-1 min-w-0">
                  {slice.tags.map(tag => {
                    const tagSource = normalizeTagSource(tag.source)
                    const isDecisionText = tagSource === 'decision_text'
                    return (
                      <button
                        key={`${slice.chunkIndex}-${tagSource}-${tag.tagCode}`}
                        type="button"
                        data-source={tagSource}
                        onClick={() => onJumpToTime(slice.startSec)}
                        className={cn(
                          'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px] border transition-colors',
                          isSliceActive
                            ? 'bg-primary/15 text-primary border-primary/40 font-medium'
                            : 'bg-background/80 hover:bg-primary/10 hover:text-primary border-border/60'
                        )}
                        title={t('点击跳转到该画面出现的时间点')}
                      >
                        <span className={cn(isPrivate && 'ph-mask')}>{tag.tagName}</span>
                        {isDecisionText && (
                          <span
                            data-testid="video-tag-source-badge-decision-text"
                            className="text-[9px] px-1 rounded bg-muted text-muted-foreground leading-tight"
                          >
                            {t('文本')}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
          {!getEditionPolicy().hasCapability('generative_llm') && (
            <div className="pt-1 px-1 text-[11px] select-none">
              <button
                type="button"
                data-testid="search-free-full-timeline-tags-cta"
                onClick={() => {
                  void openExternalLink(
                    resolveFullEditionWebsiteUrl({ utmMedium: 'upgrade_banner' })
                  )
                }}
                className="text-muted-foreground/55 hover:text-primary hover:underline underline-offset-2 transition-colors cursor-pointer"
              >
                {t('需要全时间轴标签？')}
              </button>
            </div>
          )}
        </div>
      ) : viewMode === 'timeline' ? (
        <div
          ref={scrollContainerRef}
          onWheel={() => {
            userScrollPauseUntilRef.current = Date.now() + 4000
          }}
          className="flex flex-wrap items-center content-start gap-1.5 flex-1 min-h-0 overflow-y-auto preview-scrollbar"
        >
          {timelineSliceTags.map((item, itemIdx) => {
            const isItemActive = itemIdx === activeTimelineSliceIndex
            const itemSource = normalizeTagSource(item.source)
            const isDecisionText = itemSource === 'decision_text'
            return (
              <button
                key={`${item.chunkIndex}-${item.startSec}-${itemSource}-${item.tagCode}`}
                type="button"
                data-source={itemSource}
                data-active={isItemActive ? 'true' : undefined}
                onClick={() => onJumpToTime(item.startSec)}
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border transition-colors',
                  isItemActive
                    ? 'bg-primary/15 text-primary border-primary/50 font-medium'
                    : 'bg-background/80 hover:bg-primary/10 hover:text-primary border-border/60'
                )}
                title={t('点击跳转到该画面出现的时间点')}
              >
                <span
                  className={cn(
                    'font-mono text-[10px] tabular-nums',
                    isItemActive ? 'text-primary' : 'text-muted-foreground'
                  )}
                >
                  {formatTimestamp(item.startSec)}
                </span>
                <span className={cn(isPrivate && 'ph-mask')}>{item.tagName}</span>
                {isDecisionText && (
                  <span
                    data-testid="video-tag-source-badge-decision-text"
                    className="text-[9px] px-1 rounded bg-muted text-muted-foreground leading-tight"
                  >
                    {t('文本')}
                  </span>
                )}
              </button>
            )
          })}
          {!getEditionPolicy().hasCapability('generative_llm') && (
            <button
              type="button"
              data-testid="search-free-full-timeline-tags-cta"
              onClick={() => {
                void openExternalLink(resolveFullEditionWebsiteUrl({ utmMedium: 'upgrade_banner' }))
              }}
              className="px-1 py-0.5 text-[11px] text-muted-foreground/55 hover:text-primary hover:underline underline-offset-2 transition-colors cursor-pointer select-none"
            >
              {t('需要全时间轴标签？')}
            </button>
          )}
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          onWheel={() => {
            userScrollPauseUntilRef.current = Date.now() + 4000
          }}
          className="flex flex-wrap items-center content-start gap-1.5 flex-1 min-h-0 overflow-y-auto preview-scrollbar"
        >
          {curatedTags.map(tag => {
            const tagSource = normalizeTagSource(tag.source)
            const isDecisionText = tagSource === 'decision_text'
            const isTagActive = tag.tagCode === activeCuratedTagCode
            return (
              <button
                key={`${tagSource}-${tag.tagCode}`}
                type="button"
                data-source={tagSource}
                data-active={isTagActive ? 'true' : undefined}
                onClick={() => handleTagClick(tag)}
                className={cn(
                  'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] border transition-colors',
                  isTagActive
                    ? 'bg-primary/15 text-primary border-primary/50 font-medium'
                    : 'bg-background/80 hover:bg-primary/10 hover:text-primary border-border/60'
                )}
                title={t('点击跳转到该画面出现的时间点')}
              >
                <span
                  className={cn(
                    'font-mono text-[10px] tabular-nums',
                    isTagActive ? 'text-primary' : 'text-muted-foreground'
                  )}
                >
                  {formatTimestamp(tag.firstStartSec)}
                </span>
                <span className={cn(isPrivate && 'ph-mask')}>{tag.tagName}</span>
                {isDecisionText && (
                  <span
                    data-testid="video-tag-source-badge-decision-text"
                    className="text-[9px] px-1 rounded bg-muted text-muted-foreground leading-tight"
                  >
                    {t('文本')}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
