import { FileCategory, getFileCategory, logger, LogCategory } from '@firefly/shared'
import React, { useEffect, useMemo, useRef, useState } from 'react'

import { StreamVideoControls } from './StreamVideoControls'
import { VideoChunkTagTimeline } from './VideoChunkTagTimeline'
import { toast } from '../common/Toast'
import { MaterialIcon, cn } from '../../lib/utils'
import { resolvePreviewExtension } from '../../lib/preview-utils'
import { toSafeFileUrl } from './FileList/components/thumbnail-url-utils'
import { t } from '@app/languages'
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

import {
  computeMediaMultimodalSideBySide,
  formatPreviewFileSize,
  MEDIA_LAYOUT_BY_MODE,
  STREAM_STALL_TIMEOUT_MS,
  STREAM_STARTUP_PLAYABLE_TIMEOUT_MS,
  type ComputeSideBySideParams,
  type StreamPlaybackSession,
  type WatchdogState,
  type FilePreviewProps
} from './FilePreview/layout-utils'
import {
  UnsupportedPreview,
  ImagePreviewSection,
  AudioPreviewSection,
  TextPreviewSection,
  VideoDecodeFallback,
  VideoMultimodalBox
} from './FilePreview/MediaPreviewSections'

export { computeMediaMultimodalSideBySide, type ComputeSideBySideParams }

/** 切换或卸载视频预览前同步切断 Chromium 媒体管线与底层连接，避免大文件/软解流残留解码器导致界面假死 */
function releaseVideoElementMedia(video: HTMLVideoElement | null): void {
  if (!video) return
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return
  try {
    if (!video.paused) video.pause()
    video.removeAttribute('src')
    video.load()
  } catch {
    // 兼容无原生多媒体实现的单测或受限环境
  }
}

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
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  /** 记录用户是否在当前音频预览内手动静音过，避免主动点播时误取消刚设置的静音 */
  const userMutedCurrentAudioRef = useRef(false)
  const [videoDuration, setVideoDuration] = useState<number>(0)
  const [hasVideoChunkTags, setHasVideoChunkTags] = useState(false)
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

  // Level 2：本地 HTTP 双路流式播放会话
  const [streamSession, setStreamSession] = useState<StreamPlaybackSession | null>(null)
  const streamSessionRef = useRef<StreamPlaybackSession | null>(null)
  const actualStartSecRef = useRef(0)
  const logicalTimeRef = useRef(0)
  const [streamLogicalTime, setStreamLogicalTime] = useState(0)
  const [streamPlaying, setStreamPlaying] = useState(false)
  const isMediaMuted = usePreviewOverlayStore(s => s.isMediaMuted)
  const setMediaMuted = usePreviewOverlayStore(s => s.setMediaMuted)
  const mediaVolume = usePreviewOverlayStore(s => s.mediaVolume)
  const setMediaVolume = usePreviewOverlayStore(s => s.setMediaVolume)
  const mediaFitMode = usePreviewOverlayStore(s => s.mediaFitMode)
  const containerRef = useRef<HTMLDivElement>(null)
  /** 软解流式播放容器的全屏锚点：视频与受控播放条一起进入全屏 */
  const streamWrapperRef = useRef<HTMLDivElement>(null)
  /** 是否处于全屏播放（全屏按钮点击与用户按 Esc 退出双向同步） */
  const [isStreamFullscreen, setIsStreamFullscreen] = useState(false)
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

  // 观测多媒体容器尺寸变化
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      setContainerSize({ width: el.clientWidth, height: el.clientHeight })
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
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 全屏状态以浏览器 fullscreenchange 为唯一事实源：用户按 Esc 或系统退出时按钮图标同步回位
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsStreamFullscreen(document.fullscreenElement === streamWrapperRef.current)
    }
    document.addEventListener('fullscreenchange', handleFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange)
      const el = streamWrapperRef.current
      if (el && document.fullscreenElement === el) {
        void document.exitFullscreen().catch(() => undefined)
      }
    }
  }, [])

  const handleToggleStreamFullscreen = () => {
    const wrapper = streamWrapperRef.current
    if (!wrapper) return
    if (document.fullscreenElement === wrapper) {
      void document.exitFullscreen().catch(() => undefined)
      return
    }
    const request = wrapper.requestFullscreen?.()
    if (request && typeof request.catch === 'function') {
      request.catch(err => {
        logger.warn(LogCategory.RENDERER, `[视频预览] 进入全屏失败: ${String(err)}`)
      })
    }
  }

  const lastStreamActivityRef = useRef(Date.now())
  const pendingSeekRef = useRef(false)
  /** 8s 停滞看门狗仅在 loadeddata 后启用，避免冷启动与后端 10s 看门狗竞态 */
  const streamLoadedRef = useRef(false)
  const [streamLoaded, setStreamLoaded] = useState(false)
  const seekDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seekOpGenRef = useRef(0)
  const watchdogGenRef = useRef(0)
  const nativeErrorHandledRef = useRef(false)
  /** 已消费的外部初始定位键（filePath + currentTime），防止用户手动点击时间轴标签或拖动进度条后，后续 canplay 事件将播放头强行拉回初始 currentTime */
  const appliedExternalSeekKeyRef = useRef<string | null>(null)
  /** 记录上一次已执行外部定位的文件路径，避免同帧切换 filePath + currentTime 时被上一视频残留的 readyState 误消费 */
  const lastExternalFilePathRef = useRef<string>(filePath)
  /** 流式播放中触发 Seek 时记录播放意图，新流就绪后自动恢复播放（换 src 会被 HTML5 <video> 重置为 paused） */
  const resumePlayAfterSeekRef = useRef(false)

  // 切换文件路径时重置视频时长、流式会话与抽帧降级状态
  useEffect(() => {
    seekOpGenRef.current += 1
    watchdogGenRef.current += 1
    const previous = streamSessionRef.current
    if (previous) {
      Promise.resolve(window.electronAPI?.utils?.releaseVideoStream?.(previous.streamId)).catch(
        () => undefined
      )
    }
    streamSessionRef.current = null
    setStreamSession(null)
    setStreamPlaying(false)
    setStreamLogicalTime(0)
    pendingSeekRef.current = false
    streamLoadedRef.current = false
    setStreamLoaded(false)
    resumePlayAfterSeekRef.current = false
    if (seekDebounceRef.current) clearTimeout(seekDebounceRef.current)
    nativeErrorHandledRef.current = false
    appliedExternalSeekKeyRef.current = null
    setVideoDuration(0)
    setHasVideoChunkTags(false)
    setVideoDecodeFailed(false)
    setStaticFrameBroken(false)
    setImageNaturalSize(null)
    setVideoNaturalSize(null)
    degradeSeekSnapshotRef.current = null
    userMutedCurrentAudioRef.current = false
  }, [filePath])

  // 保持预览媒体的音量与静音状态与全局音视频偏好一致（文件预览的视频/音频共用，TTS/音乐不受影响）
  useEffect(() => {
    if (category === FileCategory.VIDEO && videoRef.current) {
      videoRef.current.volume = mediaVolume
      videoRef.current.muted = isMediaMuted
      return
    }
    if (category === FileCategory.AUDIO && audioRef.current) {
      audioRef.current.volume = mediaVolume
      audioRef.current.muted = isMediaMuted
    }
  }, [mediaVolume, isMediaMuted, category, filePath])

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

  const markStreamActivity = () => {
    lastStreamActivityRef.current = Date.now()
  }

  /** Level 2 失败统一回落 Level 3：先释放会话，再复用 v1.7 静态帧 + 外部跳轴 */
  const fallbackToStatic = () => {
    releaseVideoElementMedia(videoRef.current)
    seekOpGenRef.current += 1
    watchdogGenRef.current += 1
    const session = streamSessionRef.current
    if (session) {
      Promise.resolve(window.electronAPI?.utils?.releaseVideoStream?.(session.streamId)).catch(
        () => undefined
      )
    }
    const hadStreamSession = Boolean(session)
    streamSessionRef.current = null
    setStreamSession(null)
    setStreamPlaying(false)
    pendingSeekRef.current = false
    streamLoadedRef.current = false
    setStreamLoaded(false)
    resumePlayAfterSeekRef.current = false
    // 原生 error 已写入的快照必须保留；只有 Stream 模式才用逻辑时间覆盖
    if (hadStreamSession && logicalTimeRef.current > 0) {
      degradeSeekSnapshotRef.current = {
        key: seekKeyOf(filePath, currentTime),
        sec: logicalTimeRef.current
      }
    }
    setVideoDecodeFailed(true)
  }

  /** 原生解码失败后进入 Level 2；任一失败都直接回落 Level 3 */
  const startStreamPlayback = async (startSec: number) => {
    if (nativeErrorHandledRef.current) return
    nativeErrorHandledRef.current = true
    const myOpGen = ++seekOpGenRef.current
    try {
      const result = await window.electronAPI?.utils?.prepareVideoStream?.(filePath, startSec)
      if (myOpGen !== seekOpGenRef.current) return
      if (!result?.success || !result.streamId || !result.streamUrl) {
        logger.warn(LogCategory.RENDERER, '[视频预览] 流式播放准备失败:', result?.error)
        fallbackToStatic()
        return
      }
      const session: StreamPlaybackSession = {
        streamId: result.streamId,
        streamUrl: result.streamUrl,
        durationSec: result.durationSec ?? null,
        actualStartSec: result.actualStartSec ?? startSec,
        mode: result.mode ?? 'transcode'
      }
      actualStartSecRef.current = session.actualStartSec
      logicalTimeRef.current = session.actualStartSec
      setStreamLogicalTime(session.actualStartSec)
      lastStreamActivityRef.current = Date.now()
      pendingSeekRef.current = true
      streamLoadedRef.current = false
      setStreamLoaded(false)
      // 切换视频/首播启动时自动起播
      resumePlayAfterSeekRef.current = true
      streamSessionRef.current = session
      setVideoDuration(session.durationSec ?? 0)
      setStreamSession(session)
    } catch (err: unknown) {
      if (myOpGen !== seekOpGenRef.current) return
      logger.warn(LogCategory.RENDERER, '[视频预览] 流式播放准备异常:', err)
      fallbackToStatic()
    }
  }

  /** Seek 唯一入口：200ms 防抖，代际守卫 + 三错误码细分收敛 */
  const handleStreamSeek = (targetSec: number) => {
    if (!streamSessionRef.current) return
    // 记录 Seek 发起前的播放意图：连续快速拖动时沿用已置位的 resumePlayAfterSeekRef，避免被换 src 后的瞬态 paused 冲掉
    const wasPlaying =
      Boolean(videoRef.current && !videoRef.current.paused) ||
      streamPlaying ||
      resumePlayAfterSeekRef.current
    if (wasPlaying) {
      resumePlayAfterSeekRef.current = true
    }
    setStreamLogicalTime(targetSec)
    pendingSeekRef.current = true
    streamLoadedRef.current = false
    setStreamLoaded(false)
    if (seekDebounceRef.current) clearTimeout(seekDebounceRef.current)
    const mySeekGen = ++seekOpGenRef.current
    seekDebounceRef.current = setTimeout(() => {
      void (async () => {
        if (mySeekGen !== seekOpGenRef.current) return
        const current = streamSessionRef.current
        if (!current) {
          if (mySeekGen === seekOpGenRef.current) pendingSeekRef.current = false
          return
        }
        try {
          const result = await window.electronAPI?.utils?.seekVideoStream?.(
            current.streamId,
            targetSec
          )
          // 仅旧代际或显式 SEEK_REQUEST_SUPERSEDED 静默忽略，且绝不清理新代际 pendingSeekRef
          if (mySeekGen !== seekOpGenRef.current || result?.error === 'SEEK_REQUEST_SUPERSEDED') {
            return
          }
          if (!result?.success || !result.streamUrl) {
            logger.warn(LogCategory.RENDERER, '[视频预览] 流式 Seek 失败，收敛降级:', result?.error)
            pendingSeekRef.current = false
            fallbackToStatic()
            return
          }
          const actualStartSec = result.actualStartSec ?? targetSec
          actualStartSecRef.current = actualStartSec
          logicalTimeRef.current = actualStartSec
          setStreamLogicalTime(actualStartSec)
          pendingSeekRef.current = true
          streamLoadedRef.current = false
          setStreamLoaded(false)
          lastStreamActivityRef.current = Date.now()
          const next: StreamPlaybackSession = {
            ...current,
            streamUrl: result.streamUrl,
            actualStartSec,
            mode: result.mode ?? current.mode
          }
          streamSessionRef.current = next
          setStreamSession(next)
        } catch (err: unknown) {
          if (mySeekGen !== seekOpGenRef.current) return
          logger.warn(LogCategory.RENDERER, '[视频预览] 流式 Seek 异常:', err)
          pendingSeekRef.current = false
          fallbackToStatic()
        }
      })()
    }, 200)
  }

  // 门槛 A：独立 12s 起播看门狗（从 <video key="stream-video"> 挂载且 src 赋值开始计时，代际绑定）
  useEffect(() => {
    if (!streamSession || streamLoaded) return
    const myGen = ++watchdogGenRef.current
    const startupTimer = setTimeout(() => {
      if (watchdogGenRef.current !== myGen || streamLoadedRef.current) return
      logger.warn(LogCategory.RENDERER, '[视频预览] 12s 内未触发 loadeddata，起播超时降级 Level 3')
      fallbackToStatic()
    }, STREAM_STARTUP_PLAYABLE_TIMEOUT_MS)
    return () => {
      clearTimeout(startupTimer)
    }
  }, [streamSession?.streamId, streamSession?.streamUrl, streamLoaded])

  // 门槛 B：rVFC 链式自重注册 + 1s 独立定时器实时读五态 Watchdog（Frozen v1.7 Approved / R12-01）
  useEffect(() => {
    const video = videoRef.current
    if (!video || !streamSession || !streamLoaded) return

    const myGen = ++watchdogGenRef.current
    let disposed = false
    let degraded = false
    let rvfcHandle: number | null = null
    let lastPresentedFrames = -1
    let lastPlayheadTime = video.currentTime
    let lastAdvanceAt = performance.now()
    let isWaitingOrStalled = false
    let rvfcActive = typeof (video as any).requestVideoFrameCallback === 'function'

    const cancelRvfcSafe = () => {
      if (rvfcHandle !== null && typeof (video as any).cancelVideoFrameCallback === 'function') {
        try {
          ;(video as any).cancelVideoFrameCallback(rvfcHandle)
        } catch {}
      }
      rvfcHandle = null
    }

    const scheduleNextFrameCallback = () => {
      if (disposed || degraded || watchdogGenRef.current !== myGen || !rvfcActive) return
      try {
        rvfcHandle = (video as any).requestVideoFrameCallback(
          (_now: number, meta: { presentedFrames: number }) => {
            if (disposed || degraded || watchdogGenRef.current !== myGen) return
            if (meta.presentedFrames > lastPresentedFrames) {
              lastPresentedFrames = meta.presentedFrames
              lastAdvanceAt = performance.now()
            }
            scheduleNextFrameCallback()
          }
        )
      } catch (err) {
        rvfcActive = false
        rvfcHandle = null
        logger.warn(
          LogCategory.RENDERER,
          `[视频预览] rVFC 注册失败，回退 currentTime 停滞检测: ${String(err)}`
        )
      }
    }
    if (rvfcActive) scheduleNextFrameCallback()

    const resetBaseline = () => {
      lastAdvanceAt = performance.now()
      lastPlayheadTime = video.currentTime
    }
    const onWaiting = () => {
      isWaitingOrStalled = true
    }
    const onPlayingOrCanPlay = () => {
      isWaitingOrStalled = false
      resetBaseline()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') resetBaseline()
    }

    video.addEventListener('waiting', onWaiting)
    video.addEventListener('stalled', onWaiting)
    video.addEventListener('playing', onPlayingOrCanPlay)
    video.addEventListener('canplay', onPlayingOrCanPlay)
    video.addEventListener('play', resetBaseline)
    document.addEventListener('visibilitychange', onVisibilityChange)

    const resolveWatchdogState = (): WatchdogState => {
      if (document.visibilityState !== 'visible') return 'BACKGROUND_HIDDEN'
      if (video.paused || video.ended) return 'PAUSED'
      if (video.seeking || pendingSeekRef.current) return 'SEEKING'
      if (isWaitingOrStalled || video.readyState < 3) return 'BUFFERING_WAITING'
      return 'PLAYING_HEALTHY'
    }

    let intervalId: ReturnType<typeof setInterval> | null = null
    const degradeOnce = (reason: string) => {
      if (disposed || degraded || watchdogGenRef.current !== myGen) return
      degraded = true
      if (intervalId !== null) {
        clearInterval(intervalId)
        intervalId = null
      }
      cancelRvfcSafe()
      logger.warn(LogCategory.RENDERER, reason)
      fallbackToStatic()
    }

    intervalId = setInterval(() => {
      if (disposed || degraded || watchdogGenRef.current !== myGen) return
      if (resolveWatchdogState() !== 'PLAYING_HEALTHY') {
        resetBaseline()
        return
      }
      if (rvfcActive) {
        if (performance.now() - lastAdvanceAt >= STREAM_STALL_TIMEOUT_MS) {
          degradeOnce(
            `[视频预览] rVFC 8s 无新帧呈现，降级 Level 3 (frames=${lastPresentedFrames}, diagTime=${video.currentTime.toFixed(3)})` // i18n-disable-line: 内部诊断日志，仅写入 logger.warn 非用户 UI 文案
          )
        }
      } else {
        if (video.currentTime !== lastPlayheadTime) {
          lastPlayheadTime = video.currentTime
          lastAdvanceAt = performance.now()
        } else if (performance.now() - lastAdvanceAt >= STREAM_STALL_TIMEOUT_MS) {
          degradeOnce(
            `[视频预览] currentTime 8s 无推进(回退模式)，降级 Level 3 (time=${video.currentTime.toFixed(3)})` // i18n-disable-line: 内部诊断日志，仅写入 logger.warn 非用户 UI 文案
          )
        }
      }
    }, 1000)

    return () => {
      disposed = true
      if (intervalId !== null) clearInterval(intervalId)
      cancelRvfcSafe()
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('stalled', onWaiting)
      video.removeEventListener('playing', onPlayingOrCanPlay)
      video.removeEventListener('canplay', onPlayingOrCanPlay)
      video.removeEventListener('play', resetBaseline)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [streamSession?.streamId, streamSession?.streamUrl, streamLoaded])

  /** 原生视频自动播放防御性尝试（静默忽略策略阻断与快切打断） */
  const tryPlayNative = (v: HTMLVideoElement) => {
    if (!v.paused || v.ended) return
    try {
      const playPromise = v.play()
      if (playPromise && typeof playPromise.then === 'function') {
        void playPromise.catch(err => {
          // 自动播放被策略阻止（NotAllowedError）或切换/更新被打断（AbortError）属预期行为
          if (err?.name === 'AbortError' || err?.name === 'NotAllowedError') return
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
      resumePlayAfterSeekRef.current = true
      const dur = session.durationSec ?? Number.POSITIVE_INFINITY
      handleStreamSeek(clampVideoTime(targetTime, dur))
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
    // 对齐全局音视频音量与静音偏好（办公防打扰）
    videoRef.current.volume = mediaVolume
    videoRef.current.muted = isMediaMuted
    tryPlayNative(videoRef.current)
  }

  /** Seek 切换新流就绪后自动恢复播放（仅消费一次，避免与 loadeddata/canplay 双触发） */
  const tryResumeStreamPlay = (v: HTMLVideoElement) => {
    if (!resumePlayAfterSeekRef.current) return
    resumePlayAfterSeekRef.current = false
    try {
      const playPromise = v.play()
      if (playPromise && typeof playPromise.then === 'function') {
        void playPromise.then(
          () => setStreamPlaying(true),
          err => {
            // 连续快拖切流触发的 AbortError 属正常打断，绝不误降级 Level 3
            if ((err as { name?: string })?.name === 'AbortError') return
            setStreamPlaying(false)
            logger.warn(LogCategory.RENDERER, '[视频预览] Seek 后自动恢复播放失败:', err)
          }
        )
      } else {
        setStreamPlaying(true)
      }
    } catch {
      // 兼容无原生多媒体实现的测试或特殊环境
    }
  }

  const handleCanPlay = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    if (streamSessionRef.current) {
      pendingSeekRef.current = false
      tryResumeStreamPlay(v)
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
    // 对齐全局音视频音量与静音偏好
    v.volume = mediaVolume
    v.muted = isMediaMuted
    tryPlayNative(v)
  }

  const handleTimeUpdate = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    if (streamSessionRef.current) {
      // 新流 loadeddata 到达前的 timeupdate 属于旧流，必须忽略
      if (pendingSeekRef.current) return
      const logicalTime = actualStartSecRef.current + v.currentTime
      logicalTimeRef.current = logicalTime
      setStreamLogicalTime(logicalTime)
      setCurrentVideoPlaybackTime(logicalTime)
      return
    }
    setCurrentVideoPlaybackTime(v.currentTime)
  }

  const handleVideoLoadedMetadata = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget
    markStreamActivity()
    if (streamSessionRef.current) {
      pendingSeekRef.current = false
      if (!resumePlayAfterSeekRef.current) {
        setStreamPlaying(!v.paused)
      }
      if (v.videoWidth && v.videoHeight) {
        setVideoNaturalSize({ width: v.videoWidth, height: v.videoHeight })
      }
      v.muted = isMediaMuted
      v.volume = mediaVolume
      return
    }
    // 对齐全局音视频音量与静音偏好
    v.volume = mediaVolume
    v.muted = isMediaMuted
    const validDuration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
    setVideoDuration(validDuration)
    if (v.videoWidth && v.videoHeight) {
      setVideoNaturalSize({ width: v.videoWidth, height: v.videoHeight })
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
    tryPlayNative(v)
  }

  // 监听外部跳转时间戳变化（如从搜索列表切换命中切片）
  useEffect(() => {
    const fileChanged = lastExternalFilePathRef.current !== filePath
    lastExternalFilePathRef.current = filePath
    if (category === FileCategory.VIDEO && typeof currentTime === 'number' && videoRef.current) {
      // 同帧切换文件或元数据未就绪（readyState === 0）时不提前消费 externalKey，待 loadedmetadata/canplay 补完首跳
      const isMetadataReady = !fileChanged && videoRef.current.readyState >= 1
      jumpToTime(currentTime, { consumeExternalSeek: isMetadataReady })
    }
  }, [currentTime, category, filePath])

  // 切换视频或切换原生/软解 <video> 实例前，精准切断即将离场的旧 <video> 媒体管线（不误伤新挂载节点）
  useEffect(() => {
    const outgoingVideo = videoRef.current
    return () => {
      releaseVideoElementMedia(outgoingVideo)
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

  useEffect(() => {
    if (category !== FileCategory.UNKNOWN) {
      setIsTextFile(null)
      return
    }
    window.electronAPI
      ?.getFileAnalysisResult?.(filePath)
      ?.then(result => setIsTextFile(result?.category?.is_text ?? false))
      ?.catch(() => setIsTextFile(false))
  }, [filePath, category])

  const isTextCapable =
    category === FileCategory.TEXT ||
    category === FileCategory.EBOOK ||
    category === FileCategory.CODE ||
    (category === FileCategory.UNKNOWN && isTextFile === true)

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

  const handleStreamError = () => {
    logger.warn(LogCategory.RENDERER, '[视频预览] 流媒体解码失败，回落静态预览')
    fallbackToStatic()
  }

  const handleStreamEnded = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const duration = streamSessionRef.current?.durationSec ?? null
    const logicalTime = actualStartSecRef.current + e.currentTarget.currentTime
    if (duration !== null && duration > 0 && logicalTime < duration - 2) {
      logger.warn(LogCategory.RENDERER, '[视频预览] 流媒体异常提前结束，回落静态预览')
      fallbackToStatic()
    }
  }

  const toggleStreamPlay = () => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      void video.play().then(
        () => setStreamPlaying(true),
        () => fallbackToStatic()
      )
    } else {
      resumePlayAfterSeekRef.current = false
      video.pause()
      setStreamPlaying(false)
    }
  }

  const toggleStreamMute = () => {
    const next = !isMediaMuted
    setMediaMuted(next)
    if (videoRef.current) {
      videoRef.current.muted = next
      if (!next && mediaVolume === 0) {
        setMediaVolume(0.5)
        videoRef.current.volume = 0.5
      }
    }
  }

  const handleStreamVolumeChange = (value: number) => {
    const safe = Math.min(1, Math.max(0, value))
    setMediaVolume(safe)
    const nextMuted = safe === 0
    if (nextMuted !== isMediaMuted) {
      setMediaMuted(nextMuted)
    }
    if (videoRef.current) {
      videoRef.current.volume = safe
      videoRef.current.muted = nextMuted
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

  // 视频预览辅助面板：画面时间轴标签与多模态描述任一存在即参与自适应左右/上下分栏
  const hasVideoSidePanel = Boolean(multimodalContent || hasVideoChunkTags)
  const hasSidePanelForMedia =
    category === FileCategory.VIDEO ? hasVideoSidePanel : Boolean(multimodalContent)

  // 竖排模式下，为媒体展示预留安全最大高度，避免超高媒体挤压辅助卡片导致溢出
  const maxVerticalMediaHeight = useMemo(() => {
    if (containerSize.height <= 0 || !hasSidePanelForMedia) return undefined
    const reservedForCard = Math.min(260, Math.max(140, Math.round(containerSize.height * 0.35)))
    return Math.max(80, containerSize.height - reservedForCard - 36)
  }, [containerSize.height, hasSidePanelForMedia])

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
          containerRef={containerRef}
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

      // 视频右侧/底部自适应辅助区容器（承载画面时间轴标签与多模态描述，跟随 isSideBySide 切换左右/上下）
      const videoSidePanelClasses = !hasVideoSidePanel
        ? 'hidden'
        : isSideBySide === true
          ? 'w-72 sm:w-80 max-w-[42%] h-full flex flex-col justify-center gap-2.5 overflow-hidden shrink-0'
          : isSideBySide === false
            ? 'w-full max-w-2xl shrink-0 flex flex-col gap-2 overflow-hidden'
            : 'w-full max-w-2xl shrink-0 @[600px]/preview:max-h-full @[600px]/preview:w-80 @[600px]/preview:max-w-[40%] @[600px]/preview:h-full @[600px]/preview:justify-center flex flex-col gap-2.5 overflow-hidden'

      const multimodalBoxClasses =
        isSideBySide === true
          ? 'w-full flex-1 min-h-0 flex flex-col overflow-hidden px-4 py-3 bg-muted/40 rounded-lg border border-border/50'
          : isSideBySide === false
            ? 'w-full px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 flex flex-col overflow-hidden'
            : 'w-full px-4 py-3 bg-muted/40 rounded-lg border border-border/50 shrink-0 @[600px]/preview:flex-1 @[600px]/preview:min-h-0 flex flex-col overflow-hidden'

      const timelineCardClasses =
        isSideBySide === true
          ? multimodalContent
            ? 'w-full max-w-none max-h-[42%] shrink-0'
            : 'w-full max-w-none max-h-full shrink-0'
          : isSideBySide === false
            ? 'w-full max-w-none shrink-0'
            : multimodalContent
              ? 'w-full max-w-none shrink-0 @[600px]/preview:max-h-[42%]'
              : 'w-full max-w-none shrink-0 @[600px]/preview:max-h-full'

      // 仅在明确判定为竖排（isSideBySide === false）时施加内联 maxHeight，
      // 避免 isSideBySide === null 初始兜底态覆盖 CSS 容器查询 @[600px]/preview；
      // 当时间轴与多模态描述在竖排共存时共享 verticalMultimodalMaxHeight 总预算，防止挤压 <video>
      const timelineVerticalMaxHeight =
        isSideBySide === false
          ? multimodalContent
            ? Math.min(112, Math.max(72, Math.round(verticalMultimodalMaxHeight * 0.38)))
            : verticalMultimodalMaxHeight
          : undefined
      const videoMultimodalVerticalMaxHeight =
        isSideBySide === false && hasVideoChunkTags && timelineVerticalMaxHeight !== undefined
          ? Math.max(88, verticalMultimodalMaxHeight - timelineVerticalMaxHeight - 8)
          : verticalMultimodalMaxHeight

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
              ) : streamSession ? (
                /* 浏览器无法解码原生文件：本地 HTTP 双路流式播放 + 受控播放条 */
                <div
                  ref={streamWrapperRef}
                  className={cn(
                    mediaLayout.streamWrapper,
                    isStreamFullscreen && 'gap-3 bg-black justify-center'
                  )}
                >
                  <video
                    key={`stream-video-${streamSession.streamId}`}
                    ref={videoRef}
                    src={streamSession.streamUrl}
                    controls={false}
                    autoPlay
                    muted={isMediaMuted}
                    style={
                      isStreamFullscreen
                        ? { maxHeight: '100%', maxWidth: '100%' }
                        : !isSideBySide && maxVerticalMediaHeight
                          ? { maxHeight: `${maxVerticalMediaHeight}px` }
                          : undefined
                    }
                    onLoadedMetadata={handleVideoLoadedMetadata}
                    onCanPlay={handleCanPlay}
                    onTimeUpdate={handleTimeUpdate}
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
                      pendingSeekRef.current = false
                      streamLoadedRef.current = true
                      setStreamLoaded(true)
                      tryResumeStreamPlay(e.currentTarget)
                    }}
                    onPlay={() => setStreamPlaying(true)}
                    onPause={() => setStreamPlaying(false)}
                    onError={handleStreamError}
                    onEnded={handleStreamEnded}
                    className={mediaLayout.mediaElement}
                  >
                    {t('您的浏览器不支持视频播放')}
                  </video>
                  <StreamVideoControls
                    currentSec={streamLogicalTime}
                    durationSec={streamSession.durationSec}
                    playing={streamPlaying}
                    muted={isMediaMuted}
                    volume={mediaVolume}
                    highlightRange={highlightRange}
                    fullscreen={isStreamFullscreen}
                    onTogglePlay={toggleStreamPlay}
                    onSeek={handleStreamSeek}
                    onToggleMute={toggleStreamMute}
                    onVolumeChange={handleStreamVolumeChange}
                    onToggleFullscreen={handleToggleStreamFullscreen}
                  />
                </div>
              ) : (
                <video
                  key={`native-video-${filePath}`}
                  ref={videoRef}
                  src={fileUrl}
                  controls
                  autoPlay
                  muted={isMediaMuted}
                  style={
                    !isSideBySide && maxVerticalMediaHeight
                      ? { maxHeight: `${maxVerticalMediaHeight}px` }
                      : undefined
                  }
                  onLoadedMetadata={handleVideoLoadedMetadata}
                  onCanPlay={handleCanPlay}
                  onTimeUpdate={handleTimeUpdate}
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
                    // 只读当前 <video> 实例的时间点：切文件后该实例时间会重置，
                    // 不会读到模块级全局单例里上一个文件残留的播放进度（V-01 根因）。
                    // 启动期解码失败时 currentTime 通常为 0，此时不记快照，回退 props 命中点。
                    const videoTime = e.currentTarget.currentTime
                    const liveTime =
                      typeof videoTime === 'number' && Number.isFinite(videoTime) && videoTime > 0
                        ? videoTime
                        : null
                    degradeSeekSnapshotRef.current =
                      liveTime !== null
                        ? { key: seekKeyOf(filePath, currentTime), sec: liveTime }
                        : null
                    const startSec = pickFallbackSeekSec(
                      degradeSeekSnapshotRef.current,
                      filePath,
                      currentTime
                    )
                    logger.warn(
                      LogCategory.RENDERER,
                      `[视频预览] 浏览器无法解码视频，尝试流式播放: ${filePath} @ ${startSec}s`
                    )
                    void startStreamPlayback(startSec)
                  }}
                  className={mediaLayout.mediaElement}
                >
                  {t('您的浏览器不支持视频播放')}
                </video>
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

            {/* 视频自适应辅助信息区：画面时间轴标签 + 多模态描述（随容器尺寸智能切换左右/上下） */}
            <div data-testid="video-side-panel" className={videoSidePanelClasses}>
              <VideoChunkTagTimeline
                filePath={filePath}
                formatTimestamp={formatVideoTimestamp}
                onJumpToTime={jumpToTime}
                isPrivate={isPrivate}
                className={timelineCardClasses}
                style={
                  timelineVerticalMaxHeight !== undefined
                    ? { maxHeight: `${timelineVerticalMaxHeight}px` }
                    : undefined
                }
                onTagsVisibilityChange={setHasVideoChunkTags}
              />
              {multimodalContent && (
                <VideoMultimodalBox
                  multimodalContent={multimodalContent}
                  multimodalBoxClasses={multimodalBoxClasses}
                  isPrivate={isPrivate}
                  isSideBySide={isSideBySide}
                  verticalMultimodalMaxHeight={videoMultimodalVerticalMaxHeight}
                  filePath={filePath}
                  fileName={fileName}
                />
              )}
            </div>
          </div>
        </div>
      )
    }
    case FileCategory.AUDIO:
      return (
        <AudioPreviewSection
          audioRef={audioRef}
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
            fileName={fileName}
            filePath={filePath}
            isPrivate={isPrivate}
            formatSize={formatPreviewFileSize}
            handleOpenExternal={handleOpenExternal}
          />
        )
      }
      return renderUnsupported()
  }
}
