import React, { useEffect, useRef, useState } from 'react'
import { logger, LogCategory, normalizeForCache } from '@firefly/shared'

/**
 * Chromium 原生可解码的视频扩展名白名单 —— 开源侧直通存根（`@pro/perf/floating-video-preview`）
 */
export const NATIVE_PREVIEW_VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])

export const FLOATING_VIDEO_HOVER_DELAY_MS = 200

export function isNativePreviewVideo(filePath: string): boolean {
  if (!filePath) return false
  const dotIdx = filePath.lastIndexOf('.')
  if (dotIdx < 0) return false
  const ext = filePath.slice(dotIdx + 1).toLowerCase()
  return NATIVE_PREVIEW_VIDEO_EXTS.has(ext)
}

export interface FloatingVideoPreviewRequest {
  filePath: string
  seekSec: number
  videoSrc: string
  anchorEl: HTMLElement
}

export interface FloatingVideoPreviewState {
  filePath: string
  seekSec: number
  videoSrc: string
  anchorEl: HTMLElement
}

export function releaseVideoElementHandle(video: HTMLVideoElement | null): void {
  if (!video) return
  try {
    video.pause()
    video.removeAttribute('src')
    video.load()
  } catch (err) {
    logger.warn(LogCategory.RENDERER, '[FloatingVideoPreview] 释放视频句柄异常:', err)
  }
}

class FloatingVideoPreviewController {
  private activeState: FloatingVideoPreviewState | null = null
  private hoverTimer: ReturnType<typeof setTimeout> | null = null
  private failedPaths = new Set<string>()
  private warnedFailedPaths = new Set<string>()
  private listeners = new Set<() => void>()

  private notify(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }

  private clearTimer(): void {
    if (this.hoverTimer !== null) {
      clearTimeout(this.hoverTimer)
      this.hoverTimer = null
    }
  }

  public isFailed(filePath: string): boolean {
    if (!filePath) return true
    return this.failedPaths.has(normalizeForCache(filePath))
  }

  public markFailed(filePath: string, reason?: unknown): void {
    if (!filePath) return
    const key = normalizeForCache(filePath)
    this.failedPaths.add(key)
    if (!this.warnedFailedPaths.has(key)) {
      this.warnedFailedPaths.add(key)
      logger.warn(
        LogCategory.RENDERER,
        `[FloatingVideoPreview] 视频悬停解码失败，已禁用该文件悬停预览并保留静态帧: ${filePath}`,
        reason
      )
    }
    if (this.activeState && normalizeForCache(this.activeState.filePath) === key) {
      this.hide()
    }
  }

  public scheduleHover(
    req: FloatingVideoPreviewRequest,
    delayMs = FLOATING_VIDEO_HOVER_DELAY_MS
  ): void {
    this.clearTimer()

    if (!req.filePath || !req.videoSrc || !isNativePreviewVideo(req.filePath)) {
      return
    }
    if (this.isFailed(req.filePath)) {
      return
    }

    const safeDelay =
      Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : FLOATING_VIDEO_HOVER_DELAY_MS
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null
      if (!req.anchorEl.isConnected || this.isFailed(req.filePath)) {
        return
      }
      this.activeState = { ...req }
      this.notify()
    }, safeDelay)
  }

  public cancelHover(anchorEl?: HTMLElement | null): void {
    this.clearTimer()
    if (!this.activeState) return
    if (!anchorEl || this.activeState.anchorEl === anchorEl) {
      this.activeState = null
      this.notify()
    }
  }

  public hide(): void {
    this.clearTimer()
    if (!this.activeState) return
    this.activeState = null
    this.notify()
  }

  public getActiveState(): FloatingVideoPreviewState | null {
    return this.activeState
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  public resetForTest(): void {
    this.clearTimer()
    this.activeState = null
    this.failedPaths.clear()
    this.warnedFailedPaths.clear()
    this.notify()
  }
}

export const floatingVideoPreviewController = new FloatingVideoPreviewController()

export interface FloatingVideoPreviewHostProps {
  containerRef: React.RefObject<HTMLElement | null>
}

interface OverlayRect {
  top: number
  left: number
  width: number
  height: number
}

export const FloatingVideoPreviewHost: React.FC<FloatingVideoPreviewHostProps> = React.memo(
  ({ containerRef }) => {
    const [active, setActive] = useState<FloatingVideoPreviewState | null>(() =>
      floatingVideoPreviewController.getActiveState()
    )
    const [rect, setRect] = useState<OverlayRect | null>(null)
    const videoRef = useRef<HTMLVideoElement | null>(null)

    useEffect(() => {
      return floatingVideoPreviewController.subscribe(() => {
        const next = floatingVideoPreviewController.getActiveState()
        if (!next) {
          releaseVideoElementHandle(videoRef.current)
          setRect(null)
        }
        setActive(next)
      })
    }, [])

    useEffect(() => {
      if (!active) {
        releaseVideoElementHandle(videoRef.current)
        setRect(null)
        return
      }
      const container = containerRef.current
      if (!container || !active.anchorEl.isConnected) {
        floatingVideoPreviewController.hide()
        return
      }
      const containerRect = container.getBoundingClientRect()
      const anchorRect = active.anchorEl.getBoundingClientRect()
      if (anchorRect.width <= 0 || anchorRect.height <= 0) {
        floatingVideoPreviewController.hide()
        return
      }
      setRect({
        top: anchorRect.top - containerRect.top,
        left: anchorRect.left - containerRect.left,
        width: anchorRect.width,
        height: anchorRect.height
      })
    }, [active, containerRef])

    useEffect(() => {
      const el = videoRef.current
      if (!active || !el) return
      if (el.readyState >= 1 && Number.isFinite(active.seekSec) && active.seekSec >= 0) {
        try {
          if (Math.abs(el.currentTime - active.seekSec) > 0.25) {
            el.currentTime = active.seekSec
          }
        } catch (err) {
          logger.warn(LogCategory.RENDERER, '[FloatingVideoPreview] 同文件切换切片跳轴失败:', err)
        }
      }
    }, [active?.filePath, active?.seekSec])

    useEffect(() => {
      return () => {
        releaseVideoElementHandle(videoRef.current)
        floatingVideoPreviewController.hide()
      }
    }, [])

    if (!active || !rect) return null

    return (
      <div
        data-testid="floating-video-preview-layer"
        style={{
          position: 'absolute',
          top: `${rect.top}px`,
          left: `${rect.left}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`
        }}
        className="pointer-events-none z-30 overflow-hidden rounded border border-primary/80 bg-black shadow-sm"
      >
        <video
          ref={videoRef}
          data-testid="floating-video-preview"
          src={active.videoSrc}
          muted
          playsInline
          autoPlay
          loop
          preload="metadata"
          className="w-full h-full object-cover"
          onLoadedMetadata={e => {
            const el = e.currentTarget
            if (active.seekSec > 0 && Number.isFinite(active.seekSec)) {
              try {
                if (Math.abs(el.currentTime - active.seekSec) > 0.25) {
                  el.currentTime = active.seekSec
                }
              } catch (err) {
                logger.warn(LogCategory.RENDERER, '[FloatingVideoPreview] 跳轴预览失败:', err)
              }
            }
          }}
          onError={() => {
            releaseVideoElementHandle(videoRef.current)
            floatingVideoPreviewController.markFailed(active.filePath, 'HTMLVideoElement onError')
          }}
        />
      </div>
    )
  }
)

FloatingVideoPreviewHost.displayName = 'FloatingVideoPreviewHost'
