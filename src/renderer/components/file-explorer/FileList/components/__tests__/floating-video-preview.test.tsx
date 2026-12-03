import React, { useRef } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, act } from '@testing-library/react'
import { logger } from '@firefly/shared'
import {
  FloatingVideoPreviewHost,
  floatingVideoPreviewController,
  FLOATING_VIDEO_HOVER_DELAY_MS
} from '@pro/perf/floating-video-preview'
import { VideoChunkFrame } from '../SearchListCard'

describe('单实例共享 Floating Preview <video> (Ticket 04)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    floatingVideoPreviewController.resetForTest()
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      utils: {
        ...(window as any).electronAPI?.utils,
        extractVideoFrame: vi.fn(() => new Promise(() => {})),
        abortVideoFrame: vi.fn()
      }
    }
  })

  afterEach(() => {
    floatingVideoPreviewController.resetForTest()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const Harness: React.FC<{ videos: Array<{ path: string; chunks: number }> }> = ({ videos }) => {
    const containerRef = useRef<HTMLDivElement | null>(null)
    return (
      <div ref={containerRef} data-testid="search-list-container">
        {videos.map((v, vIdx) => (
          <div key={vIdx}>
            {Array.from({ length: v.chunks }).map((_, cIdx) => (
              <VideoChunkFrame
                key={cIdx}
                filePath={v.path}
                chunk={{ startSec: cIdx * 10, endSec: cIdx * 10 + 5, repPtsSec: cIdx * 10 + 2 }}
                onPreviewSeek={vi.fn()}
              />
            ))}
          </div>
        ))}
        <FloatingVideoPreviewHost containerRef={containerRef} />
      </div>
    )
  }

  it('20 个多切片视频卡片静止态 0 个 <video>，悬停 >200ms 恒定 <= 1 个，移出后立即清空 src 释放句柄', () => {
    const videos = Array.from({ length: 20 }, (_, i) => ({
      path: `D:\\workspace\\videos\\clip_${i}.mp4`,
      chunks: 3
    }))

    const { container } = render(<Harness videos={videos} />)
    const chunks = container.querySelectorAll('.group\\/chunk')
    expect(chunks.length).toBe(60)
    // 静止态 0 个 <video>
    expect(container.querySelectorAll('video').length).toBe(0)

    // 模拟真实几何尺寸以允许浮层定位
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      left: 20,
      width: 68,
      height: 38,
      right: 88,
      bottom: 78,
      x: 20,
      y: 40,
      toJSON: () => {}
    } as DOMRect)

    // 悬停第 1 个切片超过 200ms
    fireEvent.mouseEnter(chunks[0])
    act(() => {
      vi.advanceTimersByTime(FLOATING_VIDEO_HOVER_DELAY_MS + 10)
    })

    const videoEl = container.querySelector('video') as HTMLVideoElement
    expect(container.querySelectorAll('video').length).toBe(1)
    expect(videoEl).not.toBeNull()
    expect(videoEl.getAttribute('src')).toContain('clip_0.mp4')

    const pauseSpy = vi.spyOn(videoEl, 'pause').mockImplementation(() => {})
    const loadSpy = vi.spyOn(videoEl, 'load').mockImplementation(() => {})
    const removeAttrSpy = vi.spyOn(videoEl, 'removeAttribute')

    // 移出切片：强制释放句柄并销毁浮层
    fireEvent.mouseLeave(chunks[0])
    expect(pauseSpy).toHaveBeenCalled()
    expect(removeAttrSpy).toHaveBeenCalledWith('src')
    expect(loadSpy).toHaveBeenCalled()
    expect(container.querySelectorAll('video').length).toBe(0)
  })

  it('非原生格式（AVI/MKV/WMV/FLV）悬停不挂载 <video>；onError 记录失败集合并禁用悬停播放（单次 warn）', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 10,
      left: 10,
      width: 68,
      height: 38,
      right: 78,
      bottom: 48,
      x: 10,
      y: 10,
      toJSON: () => {}
    } as DOMRect)

    const { container } = render(
      <Harness
        videos={[
          { path: 'D:\\workspace\\videos\\legacy.avi', chunks: 1 },
          { path: 'D:\\workspace\\videos\\broken.mp4', chunks: 1 }
        ]}
      />
    )
    const chunks = container.querySelectorAll('.group\\/chunk')

    // AVI 非原生格式：悬停不挂载 <video>
    fireEvent.mouseEnter(chunks[0])
    act(() => {
      vi.advanceTimersByTime(FLOATING_VIDEO_HOVER_DELAY_MS + 50)
    })
    expect(container.querySelectorAll('video').length).toBe(0)

    // MP4 触发 onError 后拉黑并记录单次 logger.warn
    fireEvent.mouseEnter(chunks[1])
    act(() => {
      vi.advanceTimersByTime(FLOATING_VIDEO_HOVER_DELAY_MS + 10)
    })
    const videoEl = container.querySelector('video') as HTMLVideoElement
    expect(videoEl).not.toBeNull()
    vi.spyOn(videoEl, 'pause').mockImplementation(() => {})
    vi.spyOn(videoEl, 'load').mockImplementation(() => {})

    fireEvent.error(videoEl)
    expect(container.querySelectorAll('video').length).toBe(0)
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // 再次悬停已拉黑文件，不再挂载 <video>
    fireEvent.mouseEnter(chunks[1])
    act(() => {
      vi.advanceTimersByTime(FLOATING_VIDEO_HOVER_DELAY_MS + 50)
    })
    expect(container.querySelectorAll('video').length).toBe(0)
  })
})
