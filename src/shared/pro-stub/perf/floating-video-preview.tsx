import React from 'react'

/**
 * 单实例悬浮视频预览最小降级存根（开源构建兜底，真实实现位于 `apps/desktop/pro/src/perf/floating-video-preview.tsx`）
 */
export const NATIVE_PREVIEW_VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])
export const FLOATING_VIDEO_HOVER_DELAY_MS = 200

export function isNativePreviewVideo(filePath: string): boolean {
  if (!filePath) return false
  const dotIdx = filePath.lastIndexOf('.')
  return dotIdx >= 0 && NATIVE_PREVIEW_VIDEO_EXTS.has(filePath.slice(dotIdx + 1).toLowerCase())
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

export interface FloatingVideoPreviewHostProps {
  containerRef: React.RefObject<HTMLElement | null>
}

export function releaseVideoElementHandle(video: HTMLVideoElement | null): void {
  if (!video) return
  video.pause()
  video.removeAttribute('src')
  video.load()
}

export const floatingVideoPreviewController = {
  isFailed: (_filePath: string) => false,
  markFailed: (_filePath: string, _reason?: unknown) => {},
  scheduleHover: (_req: FloatingVideoPreviewRequest, _delayMs?: number) => {},
  cancelHover: (_anchorEl?: HTMLElement | null) => {},
  hide: () => {},
  getActiveState: (): FloatingVideoPreviewState | null => null,
  subscribe: (_listener: () => void) => () => {},
  resetForTest: () => {}
}

export const FloatingVideoPreviewHost: React.FC<FloatingVideoPreviewHostProps> = () => null
FloatingVideoPreviewHost.displayName = 'FloatingVideoPreviewHostStub'
