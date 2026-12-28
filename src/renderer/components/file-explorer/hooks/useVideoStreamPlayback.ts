import { FileCategory, logger, LogCategory } from '@firefly/shared'
import React, { useEffect, useRef, useState } from 'react'
import { seekKeyOf, type DegradeSeekSnapshot } from './useVideoFrame'
import {
  STREAM_STALL_TIMEOUT_MS,
  STREAM_STARTUP_PLAYABLE_TIMEOUT_MS,
  type StreamPlaybackSession,
  type WatchdogState
} from '../FilePreview/layout-utils'

/** 切换或卸载音视频预览前同步切断 Chromium 媒体管线与底层连接，避免大文件/软解流残留解码器导致音轨泄漏或界面假死 */
export function releaseVideoElementMedia(media: HTMLMediaElement | null): void {
  if (!media) return
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return
  try {
    media.muted = true
    media.autoplay = false
    media.pause()
    media.removeAttribute('src')
    if ('srcObject' in media && media.srcObject) {
      media.srcObject = null
    }
    media.load()
  } catch {
    // 兼容无原生多媒体实现的单测或受限环境
  }
}

/**
 * 判定原生 <video> 是否处于「有声无画」（音频轨可播但视频轨编码不被 Chromium 支持）：
 * 仅当 readyState >= HAVE_CURRENT_DATA (2) 且 videoWidth/videoHeight 仍 <= 0 时返回 true，
 * 避免元数据未就绪或单测未加载媒体阶段误判。
 */
export function isNativeVideoMissingVisualTrack(
  video: Pick<HTMLVideoElement, 'readyState' | 'videoWidth' | 'videoHeight'> | null
): boolean {
  if (!video) return false
  if (!Number.isFinite(video.readyState) || video.readyState < 2) return false
  return (
    !Number.isFinite(video.videoWidth) ||
    !Number.isFinite(video.videoHeight) ||
    video.videoWidth <= 0 ||
    video.videoHeight <= 0
  )
}

export interface StreamSeekPlaceholder {
  width?: number
  height?: number
  poster?: string
}

/**
 * 软解 Seek 切流前捕获当前视频渲染盒尺寸与最后有效帧，
 * 避免 <video> 更换 src 期间固有尺寸清零回退 300×150 空白框导致画面闪动。
 */
export function captureStreamSeekPlaceholder(
  video: HTMLVideoElement | null
): StreamSeekPlaceholder | null {
  if (!video) return null
  const rect =
    typeof video.getBoundingClientRect === 'function' ? video.getBoundingClientRect() : null
  const width =
    rect && Number.isFinite(rect.width) && rect.width > 0
      ? Math.round(rect.width)
      : video.clientWidth > 0
        ? video.clientWidth
        : undefined
  const height =
    rect && Number.isFinite(rect.height) && rect.height > 0
      ? Math.round(rect.height)
      : video.clientHeight > 0
        ? video.clientHeight
        : undefined

  let poster: string | undefined
  const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)
  if (
    !isJsdom &&
    Number.isFinite(video.readyState) &&
    video.readyState >= 2 &&
    Number.isFinite(video.videoWidth) &&
    Number.isFinite(video.videoHeight) &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    typeof document !== 'undefined'
  ) {
    try {
      const maxEdge = 960
      const scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight))
      const cw = Math.max(1, Math.round(video.videoWidth * scale))
      const ch = Math.max(1, Math.round(video.videoHeight * scale))
      const canvas = document.createElement('canvas')
      canvas.width = cw
      canvas.height = ch
      try {
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(video, 0, 0, cw, ch)
          const dataUrl = canvas.toDataURL('image/jpeg', 0.82)
          if (dataUrl && dataUrl.startsWith('data:image/')) {
            poster = dataUrl
          }
        }
      } finally {
        // 显式释放离屏 canvas 后备存储，避免 Chromium/Electron 长时间驻留显存
        canvas.width = 0
        canvas.height = 0
      }
    } catch {
      // 受限环境或无 canvas 实现时仅保留渲染尺寸锁定，不阻塞 Seek
    }
  }

  if ((width && height) || poster) {
    return { width, height, poster }
  }
  return null
}

export interface UseVideoStreamPlaybackParams {
  filePath: string
  category: FileCategory
  currentTime?: number
  videoRef: React.RefObject<HTMLVideoElement | null>
  isMediaMuted: boolean
  setMediaMuted: (muted: boolean) => void
  mediaVolume: number
  setMediaVolume: (volume: number) => void
  degradeSeekSnapshotRef: React.MutableRefObject<DegradeSeekSnapshot | null>
  setVideoDecodeFailed: (failed: boolean) => void
  setVideoDuration: (duration: number) => void
}

/**
 * 管理 Level 2 本地 HTTP 双路流式视频播放会话、Seek 防抖代际守卫、
 * 起播/停滞看门狗及全屏/播放控制状态。
 */
export function useVideoStreamPlayback({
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
}: UseVideoStreamPlaybackParams) {
  const [streamSession, setStreamSession] = useState<StreamPlaybackSession | null>(null)
  const streamSessionRef = useRef<StreamPlaybackSession | null>(null)
  const actualStartSecRef = useRef(0)
  const logicalTimeRef = useRef(0)
  const [streamLogicalTime, setStreamLogicalTime] = useState(0)
  const [streamPlaying, setStreamPlaying] = useState(false)

  /** 软解流式播放容器的全屏锚点：视频与受控播放条一起进入全屏 */
  const streamWrapperRef = useRef<HTMLDivElement>(null)
  /** 是否处于全屏播放（全屏按钮点击与用户按 Esc 退出双向同步） */
  const [isStreamFullscreen, setIsStreamFullscreen] = useState(false)

  const lastStreamActivityRef = useRef(Date.now())
  const pendingSeekRef = useRef(false)
  /** 8s 停滞看门狗仅在 loadeddata 后启用，避免冷启动与后端 10s 看门狗竞态 */
  const streamLoadedRef = useRef(false)
  const [streamLoaded, setStreamLoaded] = useState(false)
  const seekDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seekOpGenRef = useRef(0)
  const watchdogGenRef = useRef(0)
  const nativeErrorHandledRef = useRef(false)
  /** 流式播放中触发 Seek 时记录播放意图，新流就绪后自动恢复播放（换 src 会被 HTML5 <video> 重置为 paused） */
  const resumePlayAfterSeekRef = useRef(false)
  /** 记录用户在流式播放中是否已手动暂停，阻断在途 prepare/seek 落地后意外自动恢复出声 */
  const streamUserPausedRef = useRef(false)
  /** 软解 Seek 切流期间的占位尺寸与尾帧快照，防止 <video> 换 src 瞬态塌缩为 300×150 空白 */
  const seekPlaceholderRef = useRef<StreamSeekPlaceholder | null>(null)
  const [seekPlaceholder, setSeekPlaceholder] = useState<StreamSeekPlaceholder | null>(null)

  const clearSeekPlaceholder = () => {
    seekPlaceholderRef.current = null
    setSeekPlaceholder(null)
  }

  // 全屏状态以浏览器 fullscreenchange 为唯一事实源：用户按 Esc 或系统退出时按钮图标同步回位，同时清理过期的像素尺寸锁
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsStreamFullscreen(document.fullscreenElement === streamWrapperRef.current)
      clearSeekPlaceholder()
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

  const markStreamActivity = () => {
    lastStreamActivityRef.current = Date.now()
  }

  const resetStreamState = () => {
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
    streamUserPausedRef.current = false
    clearSeekPlaceholder()
    if (seekDebounceRef.current) clearTimeout(seekDebounceRef.current)
    nativeErrorHandledRef.current = false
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
    streamUserPausedRef.current = false
    clearSeekPlaceholder()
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
  const startStreamPlayback = async (startSec: number, options?: { paused?: boolean }) => {
    if (nativeErrorHandledRef.current) return
    nativeErrorHandledRef.current = true
    if (options?.paused) {
      streamUserPausedRef.current = true
    }
    const myOpGen = ++seekOpGenRef.current
    try {
      const result = await window.electronAPI?.utils?.prepareVideoStream?.(filePath, startSec)
      if (myOpGen !== seekOpGenRef.current) {
        if (result?.streamId) {
          Promise.resolve(window.electronAPI?.utils?.releaseVideoStream?.(result.streamId)).catch(
            () => undefined
          )
        }
        return
      }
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
      clearSeekPlaceholder()
      // 切换视频/首播启动时自动起播（若用户在探测期间已手动暂停则保持暂停）
      resumePlayAfterSeekRef.current = !streamUserPausedRef.current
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
  const handleStreamSeek = (targetSec: number, options?: { forcePlay?: boolean }) => {
    if (!streamSessionRef.current) return
    if (options?.forcePlay) {
      streamUserPausedRef.current = false
      resumePlayAfterSeekRef.current = true
    }
    // 连续快速拖动时仅在首次发起 Seek 捕获有效画面与渲染尺寸，避免后续 src 切换态覆盖掉已有快照；全屏态下不锁像素宽高
    if (!seekPlaceholderRef.current) {
      const captured = captureStreamSeekPlaceholder(videoRef.current)
      if (captured) {
        const sanitized: StreamSeekPlaceholder = isStreamFullscreen
          ? captured.poster
            ? { poster: captured.poster }
            : {}
          : captured
        if ((sanitized.width && sanitized.height) || sanitized.poster) {
          seekPlaceholderRef.current = sanitized
          setSeekPlaceholder(sanitized)
        }
      }
    }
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
          if (mySeekGen === seekOpGenRef.current) {
            pendingSeekRef.current = false
            clearSeekPlaceholder()
          }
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
          lastStreamActivityRef.current = Date.now()
          // 若后端返回与当前完全相同的流地址，浏览器不会重触发 loadeddata，需立即释放占位锁防止宽高永久卡死
          if (result.streamUrl === current.streamUrl) {
            pendingSeekRef.current = false
            streamLoadedRef.current = true
            setStreamLoaded(true)
            clearSeekPlaceholder()
            return
          }
          pendingSeekRef.current = true
          streamLoadedRef.current = false
          setStreamLoaded(false)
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

  // 切换视频或切换原生/软解 <video> 实例前，精准切断即将离场的旧 <video> 媒体管线（不误伤新挂载节点）
  useEffect(() => {
    const outgoingVideo = videoRef.current
    return () => {
      releaseVideoElementMedia(outgoingVideo)
    }
  }, [filePath, category, streamSession?.streamId])

  // 组件卸载时递增代际并清理挂起的 Seek 防抖计时器，防止卸载后在途 prepareVideoStream 回写泄露流句柄
  useEffect(() => {
    return () => {
      seekOpGenRef.current += 1
      watchdogGenRef.current += 1
      if (seekDebounceRef.current) {
        clearTimeout(seekDebounceRef.current)
        seekDebounceRef.current = null
      }
    }
  }, [])

  /** Seek 切换新流就绪后自动恢复播放（仅消费一次，避免与 loadeddata/canplay 双触发） */
  const tryResumeStreamPlay = (v: HTMLVideoElement) => {
    if (streamUserPausedRef.current || !resumePlayAfterSeekRef.current) return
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
      streamUserPausedRef.current = false
      void video.play().then(
        () => setStreamPlaying(true),
        () => fallbackToStatic()
      )
    } else {
      streamUserPausedRef.current = true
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

  return {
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
  }
}
