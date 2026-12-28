import {
  FileCategory,
  getFileCategory,
  logger,
  LogCategory,
  normalizeForCache
} from '@firefly/shared'
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { StreamVideoControls, useVideoControlsVisibility } from './StreamVideoControls'
import { VideoChunkTagTimeline } from './VideoChunkTagTimeline'
import { toast } from '../common/Toast'
import { MaterialIcon, cn } from '../../lib/utils'
import { DESIGN_COVER_EXTENSIONS, resolvePreviewExtension } from '../../lib/preview-utils'
import { toSafeFileUrl } from './FileList/components/thumbnail-url-utils'
import { t } from '@app/languages'
import { getEditionPolicy } from '../../../shared/edition/index'
import {
  formatVideoTimestamp,
  clampVideoTime,
  computeHighlightPercent
} from '../../lib/video-preview-utils'
import { useIsPrivateFile } from './hooks/useIsPrivateFile'
import {
  useVideoFrame,
  seekKeyOf,
  pickFallbackSeekSec,
  type DegradeSeekSnapshot
} from './hooks/useVideoFrame'
import {
  usePreviewOverlayStore,
  setCurrentVideoPlaybackTime,
  getCurrentVideoPlaybackTime
} from '../../stores/preview-overlay-store'
import { useVirtualDirectoryStore } from '../../stores/virtual-directory-store'

import {
  computeMediaMultimodalSideBySide,
  shouldUseTabbedVideoTimelines,
  formatPreviewFileSize,
  MEDIA_LAYOUT_BY_MODE,
  type ComputeSideBySideParams,
  type FilePreviewProps
} from './FilePreview/layout-utils'
import {
  useVideoStreamPlayback,
  releaseVideoElementMedia,
  isNativeVideoMissingVisualTrack
} from './hooks/useVideoStreamPlayback'
import {
  UnsupportedPreview,
  ImagePreviewSection,
  AudioPreviewSection,
  TextPreviewSection,
  VideoDecodeFallback,
  VideoMultimodalBox,
  VideoTimelinePrimaryTabs,
  VideoFollowSubtitleBar,
  findActiveStage3SegmentIndex,
  normalizeSortedStage3Segments,
  type Stage3TimelineSummary
} from './FilePreview/MediaPreviewSections'
import { DesignCoverPreviewSection } from './FilePreview/DesignCoverPreviewSection'
import { useRealtimeVideoSubtitles } from './FilePreview/useRealtimeVideoSubtitles'
import { SubtitleModeCPrompt } from '../subtitles/SubtitleModeCPrompt'
import { ErrorBoundary } from '../common/ErrorBoundary'

// 6 类冷门专业格式预览组件按需懒加载，避免打开普通图片/PDF 时加载对应解析器
const BlendPreviewSection = React.lazy(() =>
  import('./FilePreview/BlendPreviewSection').then(m => ({ default: m.BlendPreviewSection }))
)
const IdmlPreviewSection = React.lazy(() =>
  import('./FilePreview/IdmlPreviewSection').then(m => ({ default: m.IdmlPreviewSection }))
)
const EpsPreviewSection = React.lazy(() =>
  import('./FilePreview/EpsPreviewSection').then(m => ({ default: m.EpsPreviewSection }))
)
const Moc3PreviewSection = React.lazy(() =>
  import('./FilePreview/Moc3PreviewSection').then(m => ({ default: m.Moc3PreviewSection }))
)
const AtlasPreviewSection = React.lazy(() =>
  import('./FilePreview/AtlasPreviewSection').then(m => ({ default: m.AtlasPreviewSection }))
)
const LottiePreviewSection = React.lazy(() =>
  import('./FilePreview/LottiePreviewSection').then(m => ({ default: m.LottiePreviewSection }))
)

const LAZY_PREVIEW_FALLBACK = (
  <div className="flex items-center justify-center h-full" data-testid="lazy-preview-fallback">
    <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
  </div>
)

const LazyPreviewSectionBoundary: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <ErrorBoundary>
    <Suspense fallback={LAZY_PREVIEW_FALLBACK}>{children}</Suspense>
  </ErrorBoundary>
)

export interface PrecomputedWorkspacePrefix {
  id: number
  key: string
  isRootLike: boolean
}

/** 显式剥离非根目录路径末尾斜杠（保留 `/` 与 Windows 盘符根 `C:\` / `C:/`），不隐式依赖 normalizer 去尾行为 */
function stripNonRootTrailingSeparators(value: string): string {
  if (!value) return value
  // 保留纯根 `/` 或 Windows 盘符根 `C:\` / `C:/`
  if (value === '/' || /^[a-zA-Z]:[\\/]$/.test(value)) {
    return value
  }
  let end = value.length
  while (end > 1 && (value[end - 1] === '\\' || value[end - 1] === '/')) {
    // 退到 Windows 盘符根（如 `C:\`）时停止剥离
    if (end === 3 && value[1] === ':') break
    end -= 1
  }
  return value.slice(0, end)
}

/**
 * 仅在 workspaceDirectories 变更时预计算原生路径缓存键（遵守 path-normalization-guideline.md，
 * 使用 normalizeForCache 保持原生分隔符，不做 `/` 与 `\` 互换）。
 */
export function precomputeWorkspacePrefixes(
  workspaceDirectories: Array<{ id?: number | null; path?: string | null }> | null | undefined,
  normalizer: (p: string) => string = normalizeForCache
): PrecomputedWorkspacePrefix[] {
  if (!Array.isArray(workspaceDirectories) || workspaceDirectories.length === 0) {
    return []
  }
  const result: PrecomputedWorkspacePrefix[] = []
  for (const ws of workspaceDirectories) {
    if (!ws?.path || ws.id == null) continue
    const key = stripNonRootTrailingSeparators(normalizer(ws.path))
    if (!key) continue
    result.push({
      id: ws.id,
      key,
      isRootLike: key.endsWith('\\') || key.endsWith('/')
    })
  }
  // 按归一化路径长度降序排列，确保嵌套工作区场景下最长前缀优先命中
  result.sort((a, b) => b.key.length - a.key.length)
  return result
}

export function matchWorkspaceIdByPrefix(
  filePath: string | undefined,
  prefixes: PrecomputedWorkspacePrefix[],
  normalizer: (p: string) => string = normalizeForCache
): number | undefined {
  if (!filePath || prefixes.length === 0) return undefined
  const fileKey = stripNonRootTrailingSeparators(normalizer(filePath))
  if (!fileKey) return undefined
  for (const entry of prefixes) {
    if (
      fileKey === entry.key ||
      (entry.isRootLike
        ? fileKey.startsWith(entry.key)
        : fileKey.startsWith(`${entry.key}\\`) || fileKey.startsWith(`${entry.key}/`))
    ) {
      return entry.id
    }
  }
  return undefined
}

export { computeMediaMultimodalSideBySide, type ComputeSideBySideParams }

export const FilePreview: React.FC<FilePreviewProps> = ({
  filePath,
  fileName,
  extension,
  multimodalContent,
  currentTime,
  highlightRange,
  isPrivate: externalIsPrivate,
  workspaceDirectoryType
}) => {
  const isPrivateComputed = useIsPrivateFile({
    filePath,
    workspaceDirectoryType
  })
  const isPrivate = externalIsPrivate !== undefined ? externalIsPrivate : isPrivateComputed
  const resolvedExt = resolvePreviewExtension({ filePath, extension, fileName })
  const category = resolvedExt ? getFileCategory('file.' + resolvedExt) : getFileCategory(fileName)
  const [textContent, setTextContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isTextFile, setIsTextFile] = useState<boolean | null>(null)
  const [isTruncated, setIsTruncated] = useState(false)
  const [fileSize, setFileSize] = useState(0)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  /** 记录用户在当前原生视频内是否手动暂停，防止后续 canplay / loadedmetadata / seek 重新触发自动播放 */
  const nativeUserPausedRef = useRef(false)
  /** 同步回调 ref：在 React 卸载或替换 <video> 节点瞬间同步切断媒体管线，杜绝脱离 DOM 后音轨继续播放 */
  const handleVideoElementRef = useCallback((node: HTMLVideoElement | null) => {
    const prev = videoRef.current
    if (prev && prev !== node) {
      releaseVideoElementMedia(prev)
    }
    videoRef.current = node
  }, [])
  /** 同步回调 ref：在 React 卸载或替换 <audio> 节点瞬间同步切断音频管线，避免切文件后残留音频继续出声 */
  const handleAudioElementRef = useCallback((node: HTMLAudioElement | null) => {
    const prev = audioRef.current
    if (prev && prev !== node) {
      releaseVideoElementMedia(prev)
    }
    audioRef.current = node
  }, [])
  /** 记录用户是否在当前音频预览内手动静音过，避免主动点播时误取消刚设置的静音 */
  const userMutedCurrentAudioRef = useRef(false)
  const [videoDuration, setVideoDuration] = useState<number>(0)
  const [hasVideoChunkTags, setHasVideoChunkTags] = useState(false)
  const [avStage3Summary, setAvStage3Summary] = useState<Stage3TimelineSummary | null>(null)
  const [activeTimelineTab, setActiveTimelineTab] = useState<'av' | 'tags'>('av')

  useEffect(() => {
    setActiveTimelineTab('av')
  }, [filePath])
  const [playbackTimeSec, setPlaybackTimeSec] = useState<number>(
    typeof currentTime === 'number' && Number.isFinite(currentTime) ? currentTime : 0
  )
  const lastPlaybackTickMsRef = useRef<number>(0)
  const lastSyncedPlaybackTimeRef = useRef<number>(
    typeof currentTime === 'number' && Number.isFinite(currentTime) ? currentTime : 0
  )
  const stage3RequestSeqRef = useRef<number>(0)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const precomputedWorkspacePrefixes = useMemo(
    () => precomputeWorkspacePrefixes(workspaceDirectories),
    [workspaceDirectories]
  )
  const effectiveWorkspaceId = useMemo(() => {
    const matchedId = matchWorkspaceIdByPrefix(filePath, precomputedWorkspacePrefixes)
    return matchedId ?? currentWorkspaceDirectory?.id
  }, [filePath, precomputedWorkspacePrefixes, currentWorkspaceDirectory?.id])

  const realtimeSubtitles = useRealtimeVideoSubtitles({
    isVideo: category === FileCategory.VIDEO,
    filePath,
    workspaceId: effectiveWorkspaceId,
    currentTimeSec: playbackTimeSec
  })
  /** <video> 无法解码该视频格式（如 AVI/MKV）时置 true，改用静态抽帧缩图预览 */
  const [videoDecodeFailed, setVideoDecodeFailed] = useState(false)
  /** 进入降级瞬间从当前 <video> 快照的播放位置，绑定文件+切点键，避免跨文件串位与切点锁死 */
  const degradeSeekSnapshotRef = useRef<DegradeSeekSnapshot | null>(null)
  /** 降级抽帧时间点：仅在降级态生效，由共享 hook 统一发起请求 */
  const fallbackSeekSec = pickFallbackSeekSec(degradeSeekSnapshotRef.current, filePath, currentTime)
  /** 共享抽帧层：键归一、去重、取消与乱序防护统一收口（工单 03 FrameBroker） */
  const { frameUrl: staticFrameUrl } = useVideoFrame(filePath, {
    seekSec: fallbackSeekSec,
    enabled: videoDecodeFailed
  })
  /** 静态帧渲染失败时本地降级（不重试同一坏 data URL） */
  const [staticFrameBroken, setStaticFrameBroken] = useState(false)

  const isMediaMuted = usePreviewOverlayStore(s => s.isMediaMuted)
  const setMediaMuted = usePreviewOverlayStore(s => s.setMediaMuted)
  const mediaVolume = usePreviewOverlayStore(s => s.mediaVolume)
  const setMediaVolume = usePreviewOverlayStore(s => s.setMediaVolume)
  const mediaPlaybackRate = usePreviewOverlayStore(s => s.mediaPlaybackRate)
  const setMediaPlaybackRate = usePreviewOverlayStore(s => s.setMediaPlaybackRate)
  const mediaFitMode = usePreviewOverlayStore(s => s.mediaFitMode)
  const [isNativePlaying, setIsNativePlaying] = useState(false)
  const [videoControlsLocked, setVideoControlsLocked] = useState(false)

  // Level 2：本地 HTTP 双路流式播放会话、Watchdog 与全屏控制
  const {
    streamSession,
    streamSessionRef,
    actualStartSecRef,
    logicalTimeRef,
    streamLogicalTime,
    setStreamLogicalTime,
    streamPlaying,
    setStreamPlaying,
    streamWrapperRef,
    isStreamFullscreen,
    handleToggleStreamFullscreen,
    pendingSeekRef,
    streamLoadedRef,
    setStreamLoaded,
    nativeErrorHandledRef,
    resumePlayAfterSeekRef,
    seekPlaceholder,
    clearSeekPlaceholder,
    markStreamActivity,
    resetStreamState,
    fallbackToStatic,
    startStreamPlayback,
    handleStreamSeek,
    tryResumeStreamPlay,
    handleStreamError,
    handleStreamEnded,
    toggleStreamPlay,
    toggleStreamMute,
    handleStreamVolumeChange
  } = useVideoStreamPlayback({
    filePath,
    category,
    currentTime,
    videoRef,
    isMediaMuted,
    setMediaMuted,
    mediaVolume,
    setMediaVolume,
    degradeSeekSnapshotRef,
    setVideoDecodeFailed,
    setVideoDuration
  })

  const isVideoPlaying = streamSession ? streamPlaying : isNativePlaying
  const {
    controlsVisible: isVideoControlsVisible,
    hideCursor: shouldHideVideoCursor,
    handleMouseEnter: handleVideoContainerMouseEnter,
    handleMouseMove: handleVideoContainerMouseMove,
    handleMouseLeave: handleVideoContainerMouseLeave
  } = useVideoControlsVisibility({
    playing: isVideoPlaying,
    fullscreen: isStreamFullscreen,
    controlsLocked: videoControlsLocked
  })

  const handleNativeTogglePlay = () => {
    const v = videoRef.current
    if (!v) return
    if (v.error) {
      nativeUserPausedRef.current = false
      degradeNativeVideoToStream(v, 'error')
      return
    }
    if (v.paused || v.ended) {
      nativeUserPausedRef.current = false
      if (v.ended) {
        v.currentTime = 0
        lastSyncedPlaybackTimeRef.current = 0
        setCurrentVideoPlaybackTime(0)
        setPlaybackTimeSec(0)
      }
      tryPlayNative(v, { degradeOnNotSupported: true })
    } else {
      nativeUserPausedRef.current = true
      v.pause()
      setIsNativePlaying(false)
    }
  }

  const handleNativeSeek = (targetSec: number) => {
    const v = videoRef.current
    if (!v) return
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : videoDuration
    const safeSec = clampVideoTime(targetSec, duration)
    v.currentTime = safeSec
    lastPlaybackTickMsRef.current = Date.now()
    lastSyncedPlaybackTimeRef.current = safeSec
    setCurrentVideoPlaybackTime(safeSec)
    setPlaybackTimeSec(safeSec)
  }

  const handleUnifiedTogglePlay = () => {
    if (streamSessionRef.current) {
      toggleStreamPlay()
    } else {
      handleNativeTogglePlay()
    }
  }

  const handleUnifiedSeek = (targetSec: number) => {
    if (streamSessionRef.current) {
      handleStreamSeek(targetSec)
    } else {
      handleNativeSeek(targetSec)
    }
    realtimeSubtitles.notifySeek(targetSec)
  }

  const videoKeyboardSeekRef = useRef({
    streamLogicalTime,
    playbackTimeSec,
    videoDuration,
    isVideoPlaying,
    isStreamFullscreen,
    handleUnifiedSeek,
    revealControls: handleVideoContainerMouseMove
  })
  videoKeyboardSeekRef.current = {
    streamLogicalTime,
    playbackTimeSec,
    videoDuration,
    isVideoPlaying,
    isStreamFullscreen,
    handleUnifiedSeek,
    revealControls: handleVideoContainerMouseMove
  }

  // 视频播放时统一接管左右方向键（±10s 快退/快进），防止事件冒泡到文件列表切换文件或触发进度条 0.1s 微调重拉流
  useEffect(() => {
    if (category !== FileCategory.VIDEO || videoDecodeFailed) return
    const handleVideoKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return

      const target = e.target instanceof HTMLElement ? e.target : null
      if (target) {
        const tag = target.tagName
        if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
        if (tag === 'INPUT') {
          const testId = target.getAttribute('data-testid')
          if (testId !== 'video-progress-slider') return
        }
      }

      const latest = videoKeyboardSeekRef.current
      const activeEl = document.activeElement
      const focusInsidePlayer = Boolean(
        streamWrapperRef.current &&
        ((activeEl instanceof Node && streamWrapperRef.current.contains(activeEl)) ||
          (target instanceof Node && streamWrapperRef.current.contains(target)))
      )
      const isOverlayOpen = usePreviewOverlayStore.getState().isOpen
      if (
        !latest.isStreamFullscreen &&
        !isOverlayOpen &&
        !focusInsidePlayer &&
        !latest.isVideoPlaying
      ) {
        return
      }

      const activeStream = streamSessionRef.current
      const duration = activeStream
        ? activeStream.durationSec
        : videoRef.current &&
            Number.isFinite(videoRef.current.duration) &&
            videoRef.current.duration > 0
          ? videoRef.current.duration
          : latest.videoDuration > 0
            ? latest.videoDuration
            : null
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return

      const currentSec = activeStream
        ? latest.streamLogicalTime
        : videoRef.current && Number.isFinite(videoRef.current.currentTime)
          ? videoRef.current.currentTime
          : latest.playbackTimeSec
      const delta = e.key === 'ArrowLeft' ? -10 : 10
      const nextSec = Math.min(duration, Math.max(0, currentSec + delta))

      e.preventDefault()
      e.stopPropagation()
      latest.handleUnifiedSeek(nextSec)
      latest.revealControls()
    }

    window.addEventListener('keydown', handleVideoKeyDown, true)
    return () => window.removeEventListener('keydown', handleVideoKeyDown, true)
  }, [category, videoDecodeFailed])

  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null)
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0
  })
  const [imageNaturalSize, setImageNaturalSize] = useState<{
    width: number
    height: number
  } | null>(null)
  const [videoNaturalSize, setVideoNaturalSize] = useState<{
    width: number
    height: number
  } | null>(null)

  // 观测多媒体容器尺寸变化：使用 callback ref 捕获实际挂载节点，
  // 防止从非媒体/加载态切换到图片/视频、或图片与视频互切替换 DOM 节点后 ResizeObserver 永久脱钩
  useEffect(() => {
    if (!containerEl) {
      setContainerSize({ width: 0, height: 0 })
      return
    }
    if (containerEl.clientWidth > 0 && containerEl.clientHeight > 0) {
      setContainerSize({ width: containerEl.clientWidth, height: containerEl.clientHeight })
    }
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect
        if (width > 0 && height > 0) {
          setContainerSize({ width, height })
        }
      }
    })
    ro.observe(containerEl)
    return () => ro.disconnect()
  }, [containerEl])

  /** 已消费的外部初始定位键（filePath + currentTime），防止用户手动点击时间轴标签或拖动进度条后，后续 canplay 事件将播放头强行拉回初始 currentTime */
  const appliedExternalSeekKeyRef = useRef<string | null>(null)
  /** 记录上一次已执行外部定位的文件路径，避免同帧切换 filePath + currentTime 时被上一视频残留的 readyState 误消费 */
  const lastExternalFilePathRef = useRef<string>(filePath)

  /** 记录上一次已完成流式状态复位的路径，避免首次挂载被动 effect 误杀先于 effect 落地的原生 onError -> prepareVideoStream */
  const lastResetFilePathRef = useRef<string>(filePath)

  // 切换文件路径时重置视频时长、流式会话与抽帧降级状态
  useEffect(() => {
    const fileChanged = lastResetFilePathRef.current !== filePath
    lastResetFilePathRef.current = filePath
    if (fileChanged) {
      resetStreamState()
    }
    appliedExternalSeekKeyRef.current = null
    setVideoControlsLocked(false)
    setHasVideoChunkTags(false)
    setVideoDecodeFailed(false)
    setStaticFrameBroken(false)
    setImageNaturalSize(null)
    degradeSeekSnapshotRef.current = null
    userMutedCurrentAudioRef.current = false
    nativeUserPausedRef.current = false
    // 防止本地视频在 React 被动 effect 刷新前已完成 loadedmetadata/play，
    // 若直接清零会导致后续不再触发 loadedmetadata，进度条永久停在不可拖动状态
    const liveVideo = category === FileCategory.VIDEO ? videoRef.current : null
    const liveDuration =
      liveVideo &&
      liveVideo.readyState >= 1 &&
      Number.isFinite(liveVideo.duration) &&
      liveVideo.duration > 0
        ? liveVideo.duration
        : 0
    setVideoDuration(liveDuration)
    setIsNativePlaying(
      Boolean(liveVideo && liveVideo.readyState >= 2 && !liveVideo.paused && !liveVideo.ended)
    )
    setVideoNaturalSize(
      liveVideo && liveVideo.videoWidth > 0 && liveVideo.videoHeight > 0
        ? { width: liveVideo.videoWidth, height: liveVideo.videoHeight }
        : null
    )
    // 兜底：若原生 <video> 已报错/无源，或属于 Chromium 必然无法原生解码的容器（AVI/WMV/FLV/RMVB 等），
    // 直接切入 Level 2 本地转码流，避免早发 onError 被吞或停在 00:00 / 00:00 假死
    if (liveVideo && !streamSessionRef.current && !nativeErrorHandledRef.current) {
      const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
      const isGuaranteedNonNative =
        !isJsdom && /^(avi|wmv|flv|rmvb|rm|vob|asf|divx|f4v|mpeg|mpg|m2ts)$/i.test(resolvedExt)
      if (liveVideo.error || liveVideo.networkState === 3 || isGuaranteedNonNative) {
        degradeNativeVideoToStream(liveVideo, 'error')
      }
    }
  }, [filePath])

  // 保持预览媒体的音量、静音与播放倍速与全局偏好一致（切文件、切换原生/软解流、分栏/全屏无缝延续）
  useEffect(() => {
    if (category === FileCategory.VIDEO && videoRef.current) {
      videoRef.current.volume = mediaVolume
      videoRef.current.muted = isMediaMuted
      if (Math.abs(videoRef.current.playbackRate - mediaPlaybackRate) > 0.001) {
        videoRef.current.playbackRate = mediaPlaybackRate
      }
      return
    }
    if (category === FileCategory.AUDIO && audioRef.current) {
      audioRef.current.volume = mediaVolume
      audioRef.current.muted = isMediaMuted
    }
  }, [
    mediaVolume,
    isMediaMuted,
    mediaPlaybackRate,
    category,
    filePath,
    streamSession?.streamId,
    streamSession?.streamUrl
  ])

  // 高倍速（>1x）播放时按倍速自适应高频同步播放进度，防止浏览器原生 ~250ms timeupdate 导致时间轴标签与音画同步内容滞后或跳段
  useEffect(() => {
    if (category !== FileCategory.VIDEO || mediaPlaybackRate <= 1) return
    const isPlaying = streamSession ? streamPlaying : isNativePlaying
    if (!isPlaying) return
    if (typeof requestAnimationFrame !== 'function') return

    let rafId = 0
    let disposed = false
    const tickIntervalMs = Math.max(40, Math.round(150 / Math.max(1, mediaPlaybackRate)))

    const tick = () => {
      if (disposed) return
      const v = videoRef.current
      const elapsed = Date.now() - lastPlaybackTickMsRef.current
      if (v && !v.paused && !v.ended && elapsed >= tickIntervalMs) syncLivePlaybackTimeImmediate(v)
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => {
      disposed = true
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [category, mediaPlaybackRate, streamSession, streamPlaying, isNativePlaying])

  /** 音频原生控制条的静音/音量改动回写全局偏好，保证切文件与跨会话延续用户选择 */
  const handleAudioVolumeChange = (e: React.SyntheticEvent<HTMLAudioElement>) => {
    const audio = e.currentTarget
    const safeVol = Math.min(1, Math.max(0, audio.volume))
    const muted = audio.muted || safeVol === 0
    if (Math.abs(safeVol - mediaVolume) > 0.01) {
      setMediaVolume(safeVol)
    }
    if (muted !== isMediaMuted) {
      userMutedCurrentAudioRef.current = muted
      setMediaMuted(muted)
    }
  }

  /** 用户主动点击播放音频时，自动取消默认/继承静音态（并兜底恢复非零音量），避免点播纯音频却听不到声音 */
  const handleAudioPlay = (e: React.SyntheticEvent<HTMLAudioElement>) => {
    if (userMutedCurrentAudioRef.current) return
    const audio = e.currentTarget
    const needRestoreVolume = audio.volume === 0 || mediaVolume === 0
    if (!audio.muted && !isMediaMuted && !needRestoreVolume) {
      return
    }
    if (needRestoreVolume) {
      audio.volume = 0.5
      setMediaVolume(0.5)
    }
    audio.muted = false
    if (isMediaMuted) {
      setMediaMuted(false)
    }
  }

  /** 原生视频自动播放防御性尝试（静默忽略策略阻断、快切打断与无错误态 NotSupportedError；遇到错误态或用户手动点击且不支持容器则切入软解流） */
  const tryPlayNative = (v: HTMLVideoElement, options?: { degradeOnNotSupported?: boolean }) => {
    if (!v.isConnected) return
    if (v.error) {
      degradeNativeVideoToStream(v, 'error')
      return
    }
    if (!v.paused || v.ended) return
    if (!v.currentSrc && !v.src) return
    try {
      const playPromise = v.play()
      if (playPromise && typeof playPromise.then === 'function') {
        void playPromise.catch(err => {
          if (err?.name === 'NotSupportedError') {
            if (options?.degradeOnNotSupported || v.error) {
              degradeNativeVideoToStream(v, 'error')
            }
            return
          }
          // 自动播放被策略阻止（NotAllowedError）、切换被打断（AbortError）均属预期行为
          if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') {
            return
          }
          logger.warn(LogCategory.RENDERER, '[视频预览] 原生自动播放受阻:', err)
        })
      }
    } catch {
      // 兼容无原生多媒体实现的测试或特殊环境
    }
  }

  const jumpToTime = (targetTime: number, options?: { consumeExternalSeek?: boolean }) => {
    const consumeExternalSeek = options?.consumeExternalSeek ?? true
    if (consumeExternalSeek) {
      appliedExternalSeekKeyRef.current = seekKeyOf(filePath, currentTime)
    }
    const session = streamSessionRef.current
    if (session) {
      // 流式视频跳转切片：无论此前是否暂停，明确标记恢复播放
      const dur = session.durationSec ?? Number.POSITIVE_INFINITY
      const clamped = clampVideoTime(targetTime, dur)
      setPlaybackTimeSec(clamped)
      handleStreamSeek(clamped, { forcePlay: true })
      return
    }
    if (!videoRef.current) {
      // 静态抽帧降级态点击时间轴标签：同步外部播放器跳轴快照
      if (videoDecodeFailed && Number.isFinite(targetTime) && targetTime >= 0) {
        degradeSeekSnapshotRef.current = {
          key: seekKeyOf(filePath, currentTime),
          sec: targetTime
        }
      }
      return
    }
    const duration = videoRef.current.duration
    const safeTime = clampVideoTime(targetTime, duration)
    videoRef.current.currentTime = safeTime
    lastSyncedPlaybackTimeRef.current = safeTime
    setPlaybackTimeSec(safeTime)
    // 对齐全局音视频音量、静音与播放倍速偏好（办公防打扰）
    videoRef.current.volume = mediaVolume
    videoRef.current.muted = isMediaMuted
    if (Math.abs(videoRef.current.playbackRate - mediaPlaybackRate) > 0.001) {
      videoRef.current.playbackRate = mediaPlaybackRate
    }
    nativeUserPausedRef.current = false
    tryPlayNative(videoRef.current)
  }

  /** 原生 <video> 解码报错或有声无画（无视频画面）时，统一切换至 Level 2 本地流式转码播放 */
  const degradeNativeVideoToStream = (
    video: HTMLVideoElement,
    reason: 'error' | 'no-video-track'
  ) => {
    if (streamSessionRef.current || nativeErrorHandledRef.current) return
    // 只读当前 <video> 实例的时间点：切文件后该实例时间会重置，
    // 不会读到模块级全局单例里上一个文件残留的播放进度（V-01 根因）。
    // 启动期解码失败时 currentTime 通常为 0，此时不记快照，回退 props 命中点。
    const videoTime = video.currentTime
    const liveTime =
      typeof videoTime === 'number' && Number.isFinite(videoTime) && videoTime > 0
        ? videoTime
        : null
    degradeSeekSnapshotRef.current =
      liveTime !== null ? { key: seekKeyOf(filePath, currentTime), sec: liveTime } : null
    const startSec = pickFallbackSeekSec(degradeSeekSnapshotRef.current, filePath, currentTime)
    if (reason === 'no-video-track') {
      // 先暂停并切断原生媒体管线，避免 ffprobe 异步探测期间 autoPlay 残留音轨出声
      try {
        video.pause()
      } catch {
        // 兼容无原生多媒体实现的测试或受限环境
      }
      releaseVideoElementMedia(video)
    }
    logger.warn(
      LogCategory.RENDERER,
      reason === 'no-video-track'
        ? `[视频预览] 浏览器原生仅解码出音频轨道（无视频画面），尝试流式播放: ${filePath} @ ${startSec}s`
        : `[视频预览] 浏览器无法解码视频，尝试流式播放: ${filePath} @ ${startSec}s`
    )
    void startStreamPlayback(startSec, { paused: nativeUserPausedRef.current })
  }

  const syncNativeVideoDuration = (v: HTMLVideoElement) => {
    if (streamSessionRef.current) return
    const d = v.duration
    if (Number.isFinite(d) && d > 0) {
      setVideoDuration(prev => (Math.abs(prev - d) > 0.05 ? d : prev))
    }
  }

  const handleNativeVideoLoadedData = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    if (streamSessionRef.current) return
    syncNativeVideoDuration(v)
    if (isNativeVideoMissingVisualTrack(v)) {
      degradeNativeVideoToStream(v, 'no-video-track')
    }
  }

  const handleCanPlay = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    if (streamSessionRef.current) {
      if (Math.abs(v.playbackRate - mediaPlaybackRate) > 0.001) v.playbackRate = mediaPlaybackRate
      pendingSeekRef.current = false
      tryResumeStreamPlay(v)
      return
    }
    syncNativeVideoDuration(v)
    if (isNativeVideoMissingVisualTrack(v)) {
      degradeNativeVideoToStream(v, 'no-video-track')
      return
    }
    const externalKey = seekKeyOf(filePath, currentTime)
    if (
      appliedExternalSeekKeyRef.current !== externalKey &&
      typeof currentTime === 'number' &&
      Number.isFinite(currentTime) &&
      currentTime > 0
    ) {
      appliedExternalSeekKeyRef.current = externalKey
      if (Math.abs(v.currentTime - currentTime) > 0.3) {
        const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : videoDuration
        v.currentTime = clampVideoTime(currentTime, duration)
      }
    }
    // 对齐全局音视频音量、静音与播放倍速偏好
    v.volume = mediaVolume
    v.muted = isMediaMuted
    v.playbackRate = mediaPlaybackRate
    if (!nativeUserPausedRef.current) {
      tryPlayNative(v)
    }
  }

  /** 将当前视频物理/逻辑播放时间立即刷新到时间轴标签与音画同步区（绕过常规节流，用于倍速切换与跳轴落定） */
  const syncLivePlaybackTimeImmediate = (v: HTMLVideoElement) => {
    lastPlaybackTickMsRef.current = Date.now()
    if (streamSessionRef.current) {
      if (pendingSeekRef.current) return
      const logicalTime = actualStartSecRef.current + v.currentTime
      logicalTimeRef.current = logicalTime
      lastSyncedPlaybackTimeRef.current = logicalTime
      setStreamLogicalTime(logicalTime)
      setCurrentVideoPlaybackTime(logicalTime)
      setPlaybackTimeSec(logicalTime)
      return
    }
    lastSyncedPlaybackTimeRef.current = v.currentTime
    setCurrentVideoPlaybackTime(v.currentTime)
    setPlaybackTimeSec(v.currentTime)
  }

  /** 监听原生控制条或脚本发起的倍速变更，双向同步至全局 Store 并立即联动时间轴 */
  const handleRateChange = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    // 软解流切源跳轴期间 <video> 换 src 可能瞬间重置 playbackRate=1，严禁回写污染用户倍速偏好
    if (streamSessionRef.current && pendingSeekRef.current) return
    const v = e.currentTarget
    const nextRate = v.playbackRate
    if (
      typeof nextRate === 'number' &&
      Number.isFinite(nextRate) &&
      nextRate > 0 &&
      Math.abs(nextRate - mediaPlaybackRate) > 0.001
    ) {
      setMediaPlaybackRate(nextRate)
    }
    syncLivePlaybackTimeImmediate(v)
  }

  const handleSeeked = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    syncLivePlaybackTimeImmediate(e.currentTarget)
    const sec = streamSessionRef.current ? logicalTimeRef.current : e.currentTarget.currentTime
    realtimeSubtitles.notifySeek(sec)
  }

  const handleTimeUpdate = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    const tickIntervalMs = Math.max(40, Math.round(150 / Math.max(1, mediaPlaybackRate)))
    if (streamSessionRef.current) {
      // 新流 loadeddata 到达前的 timeupdate 属于旧流，必须忽略
      if (pendingSeekRef.current) return
      const logicalTime = actualStartSecRef.current + v.currentTime
      logicalTimeRef.current = logicalTime
      setStreamLogicalTime(logicalTime)
      setCurrentVideoPlaybackTime(logicalTime)
      const nowMs = Date.now()
      if (
        nowMs - lastPlaybackTickMsRef.current >= tickIntervalMs ||
        Math.abs(logicalTime - lastSyncedPlaybackTimeRef.current) >= 1
      ) {
        lastPlaybackTickMsRef.current = nowMs
        lastSyncedPlaybackTimeRef.current = logicalTime
        setPlaybackTimeSec(logicalTime)
      }
      return
    }
    if (isNativeVideoMissingVisualTrack(v)) {
      degradeNativeVideoToStream(v, 'no-video-track')
      return
    }
    syncNativeVideoDuration(v)
    setCurrentVideoPlaybackTime(v.currentTime)
    const nowMs = Date.now()
    if (
      nowMs - lastPlaybackTickMsRef.current >= tickIntervalMs ||
      Math.abs(v.currentTime - lastSyncedPlaybackTimeRef.current) >= 1
    ) {
      lastPlaybackTickMsRef.current = nowMs
      lastSyncedPlaybackTimeRef.current = v.currentTime
      setPlaybackTimeSec(v.currentTime)
    }
  }

  // 切换视频缩放模式时清理过期的像素尺寸锁，避免旧模式尺寸覆盖新布局
  useEffect(() => {
    clearSeekPlaceholder()
  }, [mediaFitMode])

  const handleVideoLoadedMetadata = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    if (streamSessionRef.current) {
      if (!resumePlayAfterSeekRef.current) {
        setStreamPlaying(!v.paused)
      }
      if (v.videoWidth && v.videoHeight) {
        setVideoNaturalSize({ width: v.videoWidth, height: v.videoHeight })
      }
      v.muted = isMediaMuted
      v.volume = mediaVolume
      if (Math.abs(v.playbackRate - mediaPlaybackRate) > 0.001) v.playbackRate = mediaPlaybackRate
      pendingSeekRef.current = false
      tryResumeStreamPlay(v)
      return
    }
    // 对齐全局音视频音量、静音与播放倍速偏好
    v.volume = mediaVolume
    v.muted = isMediaMuted
    v.playbackRate = mediaPlaybackRate
    const validDuration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
    setVideoDuration(validDuration)
    if (v.videoWidth && v.videoHeight) {
      setVideoNaturalSize({ width: v.videoWidth, height: v.videoHeight })
    }
    if (isNativeVideoMissingVisualTrack(v)) {
      degradeNativeVideoToStream(v, 'no-video-track')
      return
    }
    const externalKey = seekKeyOf(filePath, currentTime)
    if (
      appliedExternalSeekKeyRef.current !== externalKey &&
      typeof currentTime === 'number' &&
      Number.isFinite(currentTime)
    ) {
      appliedExternalSeekKeyRef.current = externalKey
      const safeTime = clampVideoTime(currentTime, validDuration)
      v.currentTime = safeTime
    }
    if (!nativeUserPausedRef.current) {
      tryPlayNative(v)
    }
  }

  // 监听外部跳转时间戳变化（如从搜索列表切换命中切片）
  useEffect(() => {
    const fileChanged = lastExternalFilePathRef.current !== filePath
    lastExternalFilePathRef.current = filePath
    if (typeof currentTime === 'number' && Number.isFinite(currentTime)) {
      setPlaybackTimeSec(currentTime)
    } else if (fileChanged) {
      setPlaybackTimeSec(0)
    }
    if (category === FileCategory.VIDEO && typeof currentTime === 'number' && videoRef.current) {
      // 同帧切换文件或元数据未就绪（readyState === 0）时不提前消费 externalKey，待 loadedmetadata/canplay 补完首跳
      const isMetadataReady = !fileChanged && videoRef.current.readyState >= 1
      jumpToTime(currentTime, { consumeExternalSeek: isMetadataReady })
    }
  }, [currentTime, category, filePath])

  // 懒加载当前视频的 Stage 3 分段影音摘要（显式工作区隔离 + 竞态保护 + files-updated 300ms 防抖刷新）
  useEffect(() => {
    const seq = ++stage3RequestSeqRef.current
    setAvStage3Summary(null)
    if (category !== FileCategory.VIDEO || !filePath) {
      return
    }
    const fetcher = window.electronAPI?.getVideoStage3SummaryByFilePath
    if (typeof fetcher !== 'function') {
      return
    }
    let cancelled = false
    let refreshTimer: ReturnType<typeof setTimeout> | null = null

    const loadSummary = () => {
      const reqSeq = ++stage3RequestSeqRef.current
      void Promise.resolve(fetcher(filePath, effectiveWorkspaceId))
        .then(res => {
          if (cancelled || reqSeq !== stage3RequestSeqRef.current) return
          if (res && Array.isArray(res.segments) && res.segments.length > 0) {
            setAvStage3Summary(res)
          } else {
            setAvStage3Summary(null)
          }
        })
        .catch(() => {
          if (cancelled || reqSeq !== stage3RequestSeqRef.current) return
        })
    }

    if (seq === stage3RequestSeqRef.current) {
      loadSummary()
    }

    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        if (!cancelled) loadSummary()
      }, 300)
    }

    const unsubscribers: Array<() => void> = []
    const onFileAnalysisUpdated = window.electronAPI?.onFileAnalysisUpdated
    if (typeof onFileAnalysisUpdated === 'function') {
      const unsub = onFileAnalysisUpdated(() => scheduleRefresh())
      if (typeof unsub === 'function') unsubscribers.push(unsub)
    }
    const onFilesUpdated = (window.electronAPI as any)?.onFilesUpdated
    if (typeof onFilesUpdated === 'function') {
      const unsub = onFilesUpdated(() => scheduleRefresh())
      if (typeof unsub === 'function') unsubscribers.push(unsub)
    }

    return () => {
      cancelled = true
      if (refreshTimer) clearTimeout(refreshTimer)
      for (const unsub of unsubscribers) {
        try {
          unsub()
        } catch {}
      }
    }
  }, [category, filePath, effectiveWorkspaceId])

  // 切换音视频或切换原生/软解 <video> 实例前，精准切断即将离场的旧媒体管线（不误伤新挂载节点）
  useEffect(() => {
    const outgoingVideo = videoRef.current
    const outgoingAudio = audioRef.current
    return () => {
      releaseVideoElementMedia(outgoingVideo)
      releaseVideoElementMedia(outgoingAudio)
    }
  }, [filePath, category, streamSession?.streamId])

  // 组件卸载或切文件时，将当前播放进度回写至 Store，确保分栏与全屏无缝接力
  useEffect(() => {
    return () => {
      const activeSession = streamSessionRef.current
      if (activeSession) {
        Promise.resolve(
          window.electronAPI?.utils?.releaseVideoStream?.(activeSession.streamId)
        ).catch(() => undefined)
      }
      const liveTime = getCurrentVideoPlaybackTime()
      if (
        category === FileCategory.VIDEO &&
        typeof liveTime === 'number' &&
        Number.isFinite(liveTime) &&
        liveTime > 0
      ) {
        usePreviewOverlayStore.setState(prev => ({
          currentTime: liveTime,
          pageStates: prev.activePageId
            ? {
                ...prev.pageStates,
                [prev.activePageId]: {
                  ...prev.pageStates[prev.activePageId],
                  currentTime: liveTime
                }
              }
            : prev.pageStates
        }))
      }
    }
  }, [filePath, category])

  const isBlendFile = resolvedExt === 'blend' || resolvedExt === 'blend1'
  const isDesignCoverFile = DESIGN_COVER_EXTENSIONS.has(resolvedExt)

  useEffect(() => {
    if (isBlendFile || isDesignCoverFile || category !== FileCategory.UNKNOWN) {
      setIsTextFile(null)
      return
    }
    window.electronAPI
      ?.getFileAnalysisResult?.(filePath)
      ?.then(result => setIsTextFile(result?.category?.is_text ?? false))
      ?.catch(() => setIsTextFile(false))
  }, [filePath, category, isBlendFile, isDesignCoverFile])

  const isTextCapable =
    !isBlendFile &&
    !isDesignCoverFile &&
    (category === FileCategory.TEXT ||
      category === FileCategory.EBOOK ||
      category === FileCategory.CODE ||
      (category === FileCategory.UNKNOWN && isTextFile === true))

  useEffect(() => {
    if (!isTextCapable) return
    setLoading(true)
    setIsTruncated(false)
    setFileSize(0)

    const loadTextContent = async () => {
      try {
        // 走 preview/read-text-limit IPC：读取上限 100KB 字节，
        // 超过上限时截断并标记 isTruncated，避免对大文件整体读取与解码导致预览卡顿
        const readResult = await window.electronAPI?.preview?.readTextLimit?.(filePath, 100000)
        if (!readResult || !readResult.success) {
          throw new Error(readResult?.error || t('readTextLimit 返回失败'))
        }
        setTextContent(readResult.text)
        setIsTruncated(!!readResult.isTruncated)
        if (readResult.size) setFileSize(readResult.size)
      } catch (err) {
        setError(t('无法读取文件内容'))
        console.error(err)
      } finally {
        setLoading(false)
      }
    }

    loadTextContent()
  }, [filePath, isTextCapable])

  const handleOpenExternal = () => {
    window.electronAPI?.utils?.openFileWithDefaultApp?.(filePath)
  }

  /** 在外部播放器精准跳到当前预览时间点（非原生格式静态预览时使用） */
  const handleExternalSeek = async () => {
    try {
      const outcome = await window.electronAPI?.utils?.launchExternalDeepLink?.({
        filePath,
        category: 'video',
        seekSeconds: streamSessionRef.current
          ? logicalTimeRef.current
          : pickFallbackSeekSec(degradeSeekSnapshotRef.current, filePath, currentTime)
      })
      if (outcome?.fallbackToDefault) {
        toast.info(t('未检测到支持精准定位的外部应用，已按默认方式打开'))
      }
    } catch (err: unknown) {
      logger.error(LogCategory.RENDERER, '外部播放器跳轴失败:', err)
      toast.error(t('打开文件失败'))
    }
  }

  const handleShowInFolder = () => {
    window.electronAPI.utils.showItemInFolder(filePath)
  }

  const fileUrl = React.useMemo(() => {
    const raw =
      typeof window.electronAPI?.utils?.normalizeForCache === 'function'
        ? window.electronAPI.utils.normalizeForCache(filePath)
        : filePath
    const base = toSafeFileUrl(raw)
    if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime > 0) {
      return `${base}#t=${currentTime}`
    }
    return base
  }, [filePath, currentTime])

  const fileExt = filePath.split('.').pop()?.toUpperCase() || 'UNKNOWN'

  // 竖排模式下，多模态卡片最大高度动态感知容器尺寸（占用 ~48%，上限 360px，下限 160px），
  // 杜绝使用内部高度百分比循环导致卡片被挤压成狭缝或过早触发滚动条
  // 注意：所有 Hook 必须声明在下方的提前 return（初始/加载/错误占位）之前，
  // 否则同一组件两次渲染的 Hook 数量不一致，会触发 "Rendered fewer hooks than expected" 崩溃。
  const verticalMultimodalMaxHeight = useMemo(() => {
    if (containerSize.height <= 0) return 300
    return Math.min(360, Math.max(160, Math.round(containerSize.height * 0.48)))
  }, [containerSize.height])

  const sortedStage3Segments = useMemo(
    () => normalizeSortedStage3Segments(avStage3Summary),
    [avStage3Summary]
  )
  const hasStage3Segments = sortedStage3Segments.length > 0
  const activeStage3Index = useMemo(
    () =>
      hasStage3Segments ? findActiveStage3SegmentIndex(sortedStage3Segments, playbackTimeSec) : -1,
    [hasStage3Segments, sortedStage3Segments, playbackTimeSec]
  )
  // 视频预览区块仅展示 Stage 3 影音时间轴，不再展示纯文本多模态描述
  const hasLowerCardContent = hasStage3Segments

  // 视频预览辅助面板：画面时间轴标签与 Stage 3 影音时间轴任一存在即参与自适应左右/上下分栏
  const hasVideoSidePanel = Boolean(hasLowerCardContent || hasVideoChunkTags)
  const hasSidePanelForMedia =
    category === FileCategory.VIDEO ? hasVideoSidePanel : Boolean(multimodalContent)

  // 竖排模式下，为媒体展示预留安全最大高度，避免超高媒体挤压辅助卡片导致溢出
  const maxVerticalMediaHeight = useMemo(() => {
    if (containerSize.height <= 0 || !hasSidePanelForMedia) return undefined
    const reservedForCard = Math.min(260, Math.max(140, Math.round(containerSize.height * 0.35)))
    return Math.max(80, containerSize.height - reservedForCard - 36)
  }, [containerSize.height, hasSidePanelForMedia])

  if (isBlendFile) {
    return (
      <LazyPreviewSectionBoundary>
        <BlendPreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (resolvedExt === 'eps') {
    return (
      <LazyPreviewSectionBoundary>
        <EpsPreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (resolvedExt === 'moc3') {
    return (
      <LazyPreviewSectionBoundary>
        <Moc3PreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (resolvedExt === 'atlas') {
    return (
      <LazyPreviewSectionBoundary>
        <AtlasPreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (resolvedExt === 'lottie') {
    return (
      <LazyPreviewSectionBoundary>
        <LottiePreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (resolvedExt === 'idml') {
    return (
      <LazyPreviewSectionBoundary>
        <IdmlPreviewSection
          filePath={filePath}
          fileName={fileName}
          isPrivate={isPrivate}
          multimodalContent={multimodalContent}
          handleOpenExternal={handleOpenExternal}
          handleShowInFolder={handleShowInFolder}
        />
      </LazyPreviewSectionBoundary>
    )
  }

  if (isDesignCoverFile) {
    return (
      <DesignCoverPreviewSection
        filePath={filePath}
        fileName={fileName}
        extension={resolvedExt}
        isPrivate={isPrivate}
        multimodalContent={multimodalContent}
        handleOpenExternal={handleOpenExternal}
        handleShowInFolder={handleShowInFolder}
      />
    )
  }

  if (category === FileCategory.UNKNOWN && isTextFile === null) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-muted-foreground">
        <MaterialIcon icon="error_outline" className="text-4xl mb-2" />
        <p>{error}</p>
      </div>
    )
  }

  const renderUnsupported = () => (
    <UnsupportedPreview
      fileExt={fileExt}
      handleOpenExternal={handleOpenExternal}
      handleShowInFolder={handleShowInFolder}
    />
  )

  switch (category) {
    case FileCategory.IMAGE:
      return (
        <ImagePreviewSection
          containerRef={setContainerEl}
          containerSize={containerSize}
          imageNaturalSize={imageNaturalSize}
          setImageNaturalSize={setImageNaturalSize}
          mediaFitMode={mediaFitMode}
          multimodalContent={multimodalContent}
          isPrivate={isPrivate}
          fileUrl={fileUrl}
          fileName={fileName}
          filePath={filePath}
          verticalMultimodalMaxHeight={verticalMultimodalMaxHeight}
          maxVerticalMediaHeight={maxVerticalMediaHeight}
        />
      )
    case FileCategory.VIDEO: {
      const startSec = highlightRange?.[0] ?? (currentTime !== undefined ? currentTime : undefined)
      const endSec = highlightRange?.[1]
      const hasHighlight = startSec !== undefined && endSec !== undefined && endSec > startSec
      const mediaLayout = MEDIA_LAYOUT_BY_MODE[mediaFitMode]
      const isSideBySide = computeMediaMultimodalSideBySide({
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
        naturalWidth: videoNaturalSize?.width,
        naturalHeight: videoNaturalSize?.height,
        mediaFitMode,
        hasMultimodalContent: hasVideoSidePanel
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

      // 视频右侧/底部自适应辅助区容器（承载画面时间轴标签与影音时间轴，跟随 isSideBySide 切换左右/上下）
      const videoSidePanelClasses = !hasVideoSidePanel
        ? 'hidden'
        : isSideBySide === true
          ? 'w-72 sm:w-80 max-w-[42%] h-full flex flex-col justify-center gap-2.5 overflow-hidden shrink-0'
          : isSideBySide === false
            ? 'w-full max-w-2xl shrink-0 flex flex-col gap-2 overflow-hidden'
            : 'w-full max-w-2xl shrink-0 @[600px]/preview:max-h-full @[600px]/preview:w-80 @[600px]/preview:max-w-[40%] @[600px]/preview:h-full @[600px]/preview:justify-center flex flex-col gap-2.5 overflow-hidden'

      const isTabbedTimelines = shouldUseTabbedVideoTimelines({
        hasTagTimeline: hasVideoChunkTags,
        hasAvTimeline: hasStage3Segments,
        isSideBySide,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height
      })

      const timelineCardClasses = isTabbedTimelines
        ? isSideBySide === true
          ? 'w-full max-w-none flex-1 min-h-0'
          : 'w-full max-w-none shrink-0'
        : isSideBySide === true
          ? hasLowerCardContent
            ? 'w-full max-w-none max-h-[42%] shrink-0'
            : 'w-full max-w-none max-h-full shrink-0'
          : isSideBySide === false
            ? 'w-full max-w-none shrink-0'
            : hasLowerCardContent
              ? 'w-full max-w-none shrink-0 @[600px]/preview:max-h-[42%]'
              : 'w-full max-w-none shrink-0 @[600px]/preview:max-h-full'

      // 仅在明确判定为竖排（isSideBySide === false）时施加内联 maxHeight，
      // 避免 isSideBySide === null 初始兜底态覆盖 CSS 容器查询 @[600px]/preview；
      // Tab 模式下当前激活的时间轴独占完整竖排高度；双显模式下共享 <= 288px 总预算（tH>=72, mH>=88, tH+mH+8<=288），防止挤压 <video>
      const videoDualCardVerticalBudget = Math.min(288, verticalMultimodalMaxHeight)
      const timelineVerticalMaxHeight =
        isSideBySide === false
          ? isTabbedTimelines
            ? Math.max(88, verticalMultimodalMaxHeight - 32)
            : hasLowerCardContent
              ? Math.min(112, Math.max(72, Math.round(videoDualCardVerticalBudget * 0.38)))
              : verticalMultimodalMaxHeight
          : undefined
      const videoMultimodalVerticalMaxHeight =
        isSideBySide === false && isTabbedTimelines
          ? Math.max(88, verticalMultimodalMaxHeight - 32)
          : isSideBySide === false && hasVideoChunkTags && timelineVerticalMaxHeight !== undefined
            ? Math.max(88, videoDualCardVerticalBudget - timelineVerticalMaxHeight - 8)
            : verticalMultimodalMaxHeight

      return (
        <div ref={setContainerEl} className={mediaLayout.outer}>
          <div
            data-testid="preview-media-inner"
            data-layout-direction={
              isSideBySide === true ? 'row' : isSideBySide === false ? 'col' : 'auto'
            }
            className={innerClasses}
          >
            {/* 预览内容的正文区 */}
            <div className={cn(bodyClasses, isPrivate && 'ph-no-capture')}>
              {videoDecodeFailed ? (
                /* 浏览器无法解码（AVI/MKV 等）：显示 ffmpeg 静态抽帧 + 外部播放器跳轴引导 */
                <VideoDecodeFallback
                  mediaLayout={mediaLayout}
                  staticFrameUrl={staticFrameUrl}
                  staticFrameBroken={staticFrameBroken}
                  setStaticFrameBroken={setStaticFrameBroken}
                  fileName={fileName}
                  isSideBySide={isSideBySide}
                  maxVerticalMediaHeight={maxVerticalMediaHeight}
                  handleExternalSeek={handleExternalSeek}
                />
              ) : (
                /* 统一视频播放器容器：原生播放与软解流式播放共用一套隐藏原生控件 + hover fade 自定义播放条 + 全屏容器 */
                <div
                  ref={streamWrapperRef}
                  tabIndex={-1}
                  data-testid="video-player-container"
                  onMouseEnter={handleVideoContainerMouseEnter}
                  onMouseMove={handleVideoContainerMouseMove}
                  onMouseLeave={handleVideoContainerMouseLeave}
                  className={cn(
                    'relative flex items-center justify-center overflow-hidden rounded bg-black/95 outline-none',
                    isStreamFullscreen
                      ? 'w-full h-full max-w-none max-h-none rounded-none bg-black'
                      : mediaFitMode === 'fit-width'
                        ? 'w-full max-w-full min-w-0'
                        : mediaFitMode === 'original'
                          ? 'min-w-[340px] shrink-0'
                          : 'min-h-0 max-h-full max-w-full min-w-[min(100%,340px)] shrink',
                    shouldHideVideoCursor && 'cursor-none'
                  )}
                >
                  {streamSession ? (
                    <video
                      key={`stream-video-${streamSession.streamId}`}
                      ref={handleVideoElementRef}
                      src={streamSession.streamUrl}
                      crossOrigin="anonymous"
                      poster={seekPlaceholder?.poster}
                      preload="auto"
                      controls={false}
                      muted={isMediaMuted}
                      style={(() => {
                        const style: React.CSSProperties = isStreamFullscreen
                          ? { maxHeight: '100%', maxWidth: '100%' }
                          : !isSideBySide && maxVerticalMediaHeight
                            ? { maxHeight: `${maxVerticalMediaHeight}px` }
                            : {}
                        if (
                          videoNaturalSize &&
                          Number.isFinite(videoNaturalSize.width) &&
                          Number.isFinite(videoNaturalSize.height) &&
                          videoNaturalSize.width > 0 &&
                          videoNaturalSize.height > 0
                        ) {
                          style.aspectRatio = `${videoNaturalSize.width} / ${videoNaturalSize.height}`
                        }
                        if (
                          !isStreamFullscreen &&
                          seekPlaceholder?.width &&
                          seekPlaceholder?.height
                        ) {
                          style.width = `${seekPlaceholder.width}px`
                          style.height = `${seekPlaceholder.height}px`
                        }
                        return Object.keys(style).length > 0 ? style : undefined
                      })()}
                      onClick={() => {
                        streamWrapperRef.current?.focus({ preventScroll: true })
                        handleUnifiedTogglePlay()
                      }}
                      onDoubleClick={handleToggleStreamFullscreen}
                      onLoadedMetadata={handleVideoLoadedMetadata}
                      onCanPlay={handleCanPlay}
                      onTimeUpdate={handleTimeUpdate}
                      onSeeked={handleSeeked}
                      onRateChange={handleRateChange}
                      onVolumeChange={e => {
                        const v = e.currentTarget
                        const safeVol = Math.min(1, Math.max(0, v.volume))
                        const muted = v.muted || safeVol === 0
                        if (Math.abs(safeVol - mediaVolume) > 0.01) {
                          setMediaVolume(safeVol)
                        }
                        if (muted !== isMediaMuted) {
                          setMediaMuted(muted)
                        }
                      }}
                      onProgress={markStreamActivity}
                      onLoadedData={e => {
                        markStreamActivity()
                        if (Math.abs(e.currentTarget.playbackRate - mediaPlaybackRate) > 0.001) {
                          e.currentTarget.playbackRate = mediaPlaybackRate
                        }
                        pendingSeekRef.current = false
                        streamLoadedRef.current = true
                        setStreamLoaded(true)
                        clearSeekPlaceholder()
                        tryResumeStreamPlay(e.currentTarget)
                      }}
                      onPlay={() => setStreamPlaying(true)}
                      onPause={() => setStreamPlaying(false)}
                      onError={handleStreamError}
                      onEnded={handleStreamEnded}
                      className={cn(mediaLayout.mediaElement, 'transition-none cursor-pointer')}
                    >
                      {t('您的浏览器不支持视频播放')}
                    </video>
                  ) : (
                    <video
                      key={`native-video-${filePath}`}
                      ref={handleVideoElementRef}
                      src={fileUrl}
                      preload="auto"
                      controls={false}
                      muted={isMediaMuted}
                      style={
                        isStreamFullscreen
                          ? { maxHeight: '100%', maxWidth: '100%' }
                          : !isSideBySide && maxVerticalMediaHeight
                            ? { maxHeight: `${maxVerticalMediaHeight}px` }
                            : undefined
                      }
                      onClick={() => {
                        streamWrapperRef.current?.focus({ preventScroll: true })
                        handleUnifiedTogglePlay()
                      }}
                      onDoubleClick={handleToggleStreamFullscreen}
                      onLoadedMetadata={handleVideoLoadedMetadata}
                      onDurationChange={e => {
                        if (streamSessionRef.current) return
                        const d = e.currentTarget.duration
                        if (Number.isFinite(d) && d > 0) setVideoDuration(d)
                      }}
                      onLoadedData={handleNativeVideoLoadedData}
                      onCanPlay={handleCanPlay}
                      onTimeUpdate={handleTimeUpdate}
                      onSeeked={handleSeeked}
                      onRateChange={handleRateChange}
                      onPlay={() => setIsNativePlaying(true)}
                      onPause={() => setIsNativePlaying(false)}
                      onEnded={() => setIsNativePlaying(false)}
                      onVolumeChange={e => {
                        const v = e.currentTarget
                        const safeVol = Math.min(1, Math.max(0, v.volume))
                        const muted = v.muted || safeVol === 0
                        if (Math.abs(safeVol - mediaVolume) > 0.01) {
                          setMediaVolume(safeVol)
                        }
                        if (muted !== isMediaMuted) {
                          setMediaMuted(muted)
                        }
                      }}
                      onError={e => {
                        degradeNativeVideoToStream(e.currentTarget, 'error')
                      }}
                      className={cn(mediaLayout.mediaElement, 'cursor-pointer')}
                    >
                      {t('您的浏览器不支持视频播放')}
                    </video>
                  )}
                  {streamSession && seekPlaceholder?.poster && (
                    <img
                      src={seekPlaceholder.poster}
                      alt=""
                      aria-hidden="true"
                      data-testid="stream-seek-poster-overlay"
                      className="pointer-events-none absolute inset-0 z-10 h-full w-full object-contain"
                    />
                  )}
                  <StreamVideoControls
                    currentSec={streamSession ? streamLogicalTime : playbackTimeSec}
                    durationSec={
                      streamSession
                        ? streamSession.durationSec
                        : videoDuration > 0
                          ? videoDuration
                          : videoRef.current &&
                              Number.isFinite(videoRef.current.duration) &&
                              videoRef.current.duration > 0
                            ? videoRef.current.duration
                            : null
                    }
                    playing={isVideoPlaying}
                    muted={isMediaMuted}
                    volume={mediaVolume}
                    playbackRate={mediaPlaybackRate}
                    highlightRange={highlightRange}
                    subtitleRanges={
                      realtimeSubtitles.subtitleEnabled
                        ? realtimeSubtitles.subtitleCoveredRanges
                        : undefined
                    }
                    fullscreen={isStreamFullscreen}
                    isSoftDecode={Boolean(streamSession)}
                    seekStepSec={10}
                    overlay
                    visible={isVideoControlsVisible}
                    onInteractionChange={setVideoControlsLocked}
                    onTogglePlay={handleUnifiedTogglePlay}
                    onSeek={handleUnifiedSeek}
                    onToggleMute={toggleStreamMute}
                    onVolumeChange={handleStreamVolumeChange}
                    onPlaybackRateChange={setMediaPlaybackRate}
                    subtitleEnabled={realtimeSubtitles.subtitleEnabled}
                    subtitleLoading={realtimeSubtitles.subtitleLoading}
                    onToggleSubtitle={
                      realtimeSubtitles.bridgeAvailable
                        ? realtimeSubtitles.toggleSubtitleEnabled
                        : undefined
                    }
                    onToggleFullscreen={handleToggleStreamFullscreen}
                  />
                </div>
              )}

              {/* 进度条正下方跟随字幕条（固定高度常驻防抖动，默认显示「当前时段无字幕」，hover 浮层展示控件） */}
              <VideoFollowSubtitleBar
                segments={sortedStage3Segments}
                activeIndex={activeStage3Index}
                currentTimeSec={playbackTimeSec}
                isPrivate={isPrivate}
                hasEffectiveAudio={avStage3Summary?.hasEffectiveAudio !== false}
                formatTimestamp={formatVideoTimestamp}
                subtitleCues={
                  realtimeSubtitles.subtitleEnabled ? realtimeSubtitles.subtitleCues : undefined
                }
                statusText={
                  realtimeSubtitles.subtitleEnabled && realtimeSubtitles.subtitleLoading
                    ? !getEditionPolicy().hasCapability('subtitle_translation')
                      ? t('正在实时识别字幕...')
                      : t('正在实时识别与翻译字幕...')
                    : null
                }
                sourceLang={realtimeSubtitles.srcLang}
                onSourceLangChange={
                  realtimeSubtitles.bridgeAvailable ? realtimeSubtitles.setSrcLang : undefined
                }
              />

              {/* 模型未就绪或算力受限切队列提示条（萤核千寻仅支持原声字幕，不展示翻译组件缺失引导） */}
              {getEditionPolicy().hasCapability('subtitle_translation') &&
                realtimeSubtitles.subtitleEnabled &&
                !realtimeSubtitles.promptDismissed &&
                (realtimeSubtitles.modelReadiness !== 'ready' ||
                  realtimeSubtitles.needsUserPromptForQueue) && (
                  <SubtitleModeCPrompt
                    modelReadiness={realtimeSubtitles.modelReadiness}
                    modelDownloadProgress={realtimeSubtitles.modelDownloadProgress}
                    modeCReason={realtimeSubtitles.modeCReason}
                    needsUserPromptForQueue={realtimeSubtitles.needsUserPromptForQueue}
                    autoBgExtractEnabled={realtimeSubtitles.autoBgExtractEnabled}
                    onEnqueueImmediate={realtimeSubtitles.handleEnqueueImmediate}
                    onEnqueueBackground={realtimeSubtitles.handleEnqueueBackground}
                    onDismiss={realtimeSubtitles.handleDismissPrompt}
                    onToggleAutoBgExtract={realtimeSubtitles.handleToggleAutoBgExtract}
                    onOpenModelSetup={realtimeSubtitles.handleOpenModelSetup}
                  />
                )}

              {/* 命中切片指示条与跳轴胶囊 */}
              {(hasHighlight || typeof currentTime === 'number') && (
                <div className="w-full max-w-2xl shrink-0 px-3 py-2 bg-muted/60 rounded-lg border border-border/60 flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5 text-primary font-medium min-w-0">
                      <span className="material-icons text-[14px] shrink-0">play_circle</span>
                      <span className="whitespace-nowrap">{t('已定位至匹配片段')}</span>
                      {startSec !== undefined && endSec !== undefined && (
                        <span className="font-mono text-[11px] bg-primary/10 px-1.5 py-0.5 rounded text-primary whitespace-nowrap shrink-0">
                          {formatVideoTimestamp(startSec)} - {formatVideoTimestamp(endSec)}
                        </span>
                      )}
                    </div>
                    {startSec !== undefined && (
                      <button
                        type="button"
                        onClick={() => jumpToTime(startSec)}
                        className="text-[11px] text-muted-foreground hover:text-primary transition-colors flex items-center gap-0.5 whitespace-nowrap shrink-0 ml-auto"
                      >
                        <span className="material-icons text-[12px] shrink-0">replay</span>
                        {t('重新播放片段')}
                      </button>
                    )}
                  </div>

                  {/* 进度条切片高亮指示器 */}
                  {hasHighlight &&
                    videoDuration > 0 &&
                    (() => {
                      const { left, width } = computeHighlightPercent(
                        startSec,
                        endSec,
                        videoDuration
                      )
                      return (
                        <div className="relative w-full h-1.5 bg-secondary rounded-full overflow-hidden">
                          <div
                            className="absolute top-0 bottom-0 bg-primary/80 rounded-full"
                            style={{
                              left: `${left}%`,
                              width: `${width}%`
                            }}
                          />
                        </div>
                      )
                    })()}
                </div>
              )}
            </div>

            {/* 视频自适应辅助信息区：标签时间轴 + 内容时间轴（随容器尺寸智能切换左右/上下与同显/Tab） */}
            {(() => {
              const primaryTimelineTabs = isTabbedTimelines ? (
                <VideoTimelinePrimaryTabs
                  activeTab={activeTimelineTab}
                  onSelectTab={setActiveTimelineTab}
                />
              ) : undefined

              return (
                <div
                  data-testid="video-side-panel"
                  data-timeline-layout={isTabbedTimelines ? 'tabs' : 'stacked'}
                  className={videoSidePanelClasses}
                >
                  <VideoChunkTagTimeline
                    filePath={filePath}
                    formatTimestamp={formatVideoTimestamp}
                    onJumpToTime={sec => {
                      setPlaybackTimeSec(sec)
                      jumpToTime(sec)
                    }}
                    isPrivate={isPrivate}
                    currentTimeSec={playbackTimeSec}
                    playbackRate={mediaPlaybackRate}
                    hideTitle={isTabbedTimelines}
                    headerLeading={
                      isTabbedTimelines && activeTimelineTab === 'tags'
                        ? primaryTimelineTabs
                        : undefined
                    }
                    isPanelActive={!isTabbedTimelines || activeTimelineTab === 'tags'}
                    className={cn(
                      timelineCardClasses,
                      isTabbedTimelines && activeTimelineTab !== 'tags' && 'hidden'
                    )}
                    style={
                      timelineVerticalMaxHeight !== undefined
                        ? { maxHeight: `${timelineVerticalMaxHeight}px` }
                        : undefined
                    }
                    onTagsVisibilityChange={setHasVideoChunkTags}
                  />
                  {hasLowerCardContent && (
                    <VideoMultimodalBox
                      avStage3Summary={avStage3Summary}
                      currentTimeSec={playbackTimeSec}
                      playbackRate={mediaPlaybackRate}
                      onJumpToTime={sec => {
                        setPlaybackTimeSec(sec)
                        jumpToTime(sec)
                      }}
                      formatTimestamp={formatVideoTimestamp}
                      isPrivate={isPrivate}
                      isSideBySide={isSideBySide}
                      verticalMultimodalMaxHeight={videoMultimodalVerticalMaxHeight}
                      hideTitle={isTabbedTimelines}
                      headerLeading={
                        isTabbedTimelines && activeTimelineTab === 'av'
                          ? primaryTimelineTabs
                          : undefined
                      }
                      isPanelActive={!isTabbedTimelines || activeTimelineTab === 'av'}
                      className={cn(
                        !isTabbedTimelines && hasVideoChunkTags && hasStage3Segments && 'pt-2',
                        isTabbedTimelines && activeTimelineTab !== 'av' && 'hidden'
                      )}
                    />
                  )}
                </div>
              )
            })()}
          </div>
        </div>
      )
    }
    case FileCategory.AUDIO:
      return (
        <AudioPreviewSection
          audioRef={handleAudioElementRef}
          fileUrl={fileUrl}
          isPrivate={isPrivate}
          isMediaMuted={isMediaMuted}
          handleAudioPlay={handleAudioPlay}
          handleAudioVolumeChange={handleAudioVolumeChange}
          multimodalContent={multimodalContent}
        />
      )
    case FileCategory.TEXT:
    case FileCategory.EBOOK:
    case FileCategory.CODE:
    default:
      if (textContent !== null) {
        return (
          <TextPreviewSection
            textContent={textContent}
            isTruncated={isTruncated}
            fileSize={fileSize}
            isPrivate={isPrivate}
            formatSize={formatPreviewFileSize}
            handleOpenExternal={handleOpenExternal}
          />
        )
      }
      return renderUnsupported()
  }
}
