// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { FilePreview } from '../FilePreview'
import { PreviewOverlay } from '../PreviewOverlay'
import { PreviewToolbar } from '../PreviewToolbar'
import { StreamVideoControls } from '../StreamVideoControls'
import { mergeSubtitleCueRanges } from '../FilePreview/useRealtimeVideoSubtitles'
import {
  usePreviewOverlayStore,
  MEDIA_PLAYBACK_RATE_STORAGE_KEY,
  normalizeMediaPlaybackRate,
  formatPlaybackRateLabel,
  loadMediaPlaybackRateState
} from '../../../stores/preview-overlay-store'
import { logger } from '@firefly/shared'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'

vi.mock('@app/languages', () => ({
  default: {},
  i18nScope: { activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  t: (key: string, params?: Record<string, unknown>) => {
    if (!params) return key
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
      key
    )
  }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key
      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
        key
      )
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../common/TTSActionGroup', () => ({
  TTSActionGroup: () => null
}))

vi.mock('../PreviewContentLazy', () => ({
  PreviewContent: () => null
}))

describe('Video playback rate store & helpers', () => {
  beforeEach(() => {
    localStorage.clear()
    usePreviewOverlayStore.getState().setMediaPlaybackRate(1)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes, clamps, formats, and persists playback rate to localStorage', () => {
    expect(normalizeMediaPlaybackRate(1.5)).toBe(1.5)
    expect(normalizeMediaPlaybackRate(0.1)).toBe(0.25)
    expect(normalizeMediaPlaybackRate(8)).toBe(4)
    expect(normalizeMediaPlaybackRate(Number.NaN)).toBe(1)

    expect(formatPlaybackRateLabel(1)).toBe('1x')
    expect(formatPlaybackRateLabel(1.25)).toBe('1.25x')
    expect(formatPlaybackRateLabel(2)).toBe('2x')

    usePreviewOverlayStore.getState().setMediaPlaybackRate(1.5)
    expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(1.5)
    expect(localStorage.getItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY)).toBe('1.5')
    expect(loadMediaPlaybackRateState()).toBe(1.5)
  })

  it('falls back safely when localStorage contains invalid/out-of-range values or throws', () => {
    localStorage.setItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY, 'abc')
    expect(loadMediaPlaybackRateState()).toBe(1)

    localStorage.setItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY, '99')
    expect(loadMediaPlaybackRateState()).toBe(1)

    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(loadMediaPlaybackRateState()).toBe(1)
    getItemSpy.mockRestore()
    errSpy.mockRestore()
  })
})

describe('PreviewToolbar & StreamVideoControls playback rate UI', () => {
  beforeEach(() => {
    localStorage.clear()
    usePreviewOverlayStore.getState().setMediaPlaybackRate(1)
  })

  it('renders speed selector in PreviewToolbar only for video files, updates store, and dismisses cleanly on Escape/outside click without closing overlay', () => {
    const parentOnKeyDown = vi.fn()
    const { rerender } = render(
      <div onKeyDown={parentOnKeyDown}>
        <PreviewToolbar
          pageId="search"
          filePath="D:\\videos\\demo.mp4"
          fileName="demo.mp4"
          showSwitch={false}
          showRawText={false}
          onToggleRawText={vi.fn()}
        />
      </div>
    )

    const toggleBtn = screen.getByTestId('preview-video-playback-rate-toggle')
    expect(toggleBtn.textContent).toContain('1x')

    // 打开菜单后按 Escape：捕获阶段应优先关闭菜单且阻止冒泡到父级全屏预览容器
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId('preview-video-playback-rate-menu')).toBeTruthy()
    fireEvent.keyDown(toggleBtn, { key: 'Escape' })
    expect(screen.queryByTestId('preview-video-playback-rate-menu')).toBeNull()
    expect(parentOnKeyDown).not.toHaveBeenCalled()

    // 打开菜单后点击外部区域关闭菜单
    fireEvent.click(toggleBtn)
    expect(screen.getByTestId('preview-video-playback-rate-menu')).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('preview-video-playback-rate-menu')).toBeNull()

    // 点选 2x 更新 store 并关闭菜单
    fireEvent.click(toggleBtn)
    fireEvent.click(screen.getByTestId('preview-video-playback-rate-option-2'))
    expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)
    expect(screen.queryByTestId('preview-video-playback-rate-menu')).toBeNull()
    expect(screen.getByTestId('preview-video-playback-rate-toggle').textContent).toContain('2x')

    // 非视频文件不显示倍速按钮
    rerender(
      <div onKeyDown={parentOnKeyDown}>
        <PreviewToolbar
          pageId="search"
          filePath="D:\\images\\photo.png"
          fileName="photo.png"
          showSwitch={false}
          showRawText={false}
          onToggleRawText={vi.fn()}
        />
      </div>
    )
    expect(screen.queryByTestId('preview-video-playback-rate-toggle')).toBeNull()
  })

  it('allows selecting playback rate in StreamVideoControls and intercepts Escape in capture phase', () => {
    const onPlaybackRateChange = vi.fn()
    const parentOnKeyDown = vi.fn()
    render(
      <div onKeyDown={parentOnKeyDown}>
        <StreamVideoControls
          playing={true}
          currentSec={12}
          durationSec={120}
          muted={false}
          volume={0.8}
          playbackRate={1}
          fullscreen={false}
          onTogglePlay={vi.fn()}
          onSeek={vi.fn()}
          onToggleMute={vi.fn()}
          onVolumeChange={vi.fn()}
          onPlaybackRateChange={onPlaybackRateChange}
          onToggleFullscreen={vi.fn()}
        />
      </div>
    )

    const toggle = screen.getByTestId('stream-playback-rate-toggle')
    fireEvent.click(toggle)
    expect(screen.getByTestId('stream-playback-rate-menu')).toBeTruthy()

    // Escape 捕获拦截，不触发父级关闭预览
    fireEvent.keyDown(toggle, { key: 'Escape' })
    expect(screen.queryByTestId('stream-playback-rate-menu')).toBeNull()
    expect(parentOnKeyDown).not.toHaveBeenCalled()

    // 重新打开并选择 1.5x
    fireEvent.click(toggle)
    fireEvent.click(screen.getByTestId('stream-playback-rate-option-1.5'))
    expect(onPlaybackRateChange).toHaveBeenCalledWith(1.5)
    expect(screen.queryByTestId('stream-playback-rate-menu')).toBeNull()
  })

  it('keeps fullscreen PreviewOverlay open on first Escape when playback rate menu is open, then closes overlay on second Escape', () => {
    usePreviewOverlayStore
      .getState()
      .openPreview('D:\\videos\\fullscreen-esc.mp4', 'fullscreen-esc.mp4', '.mp4', 'search')
    usePreviewOverlayStore.setState({ isOpen: true, activePageId: 'search' })

    const { unmount } = render(<PreviewOverlay />)
    try {
      const toggleBtn = screen.getByTestId('preview-video-playback-rate-toggle')
      fireEvent.click(toggleBtn)
      expect(screen.getByTestId('preview-video-playback-rate-menu')).toBeTruthy()

      // 首次按 Escape（浏览器真实路径：window 捕获 -> document 捕获 -> body）：仅关闭倍速菜单，不关闭全屏预览
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      })
      expect(screen.queryByTestId('preview-video-playback-rate-menu')).toBeNull()
      expect(usePreviewOverlayStore.getState().isOpen).toBe(true)

      // 菜单已关闭后再次按 Escape：正常关闭全屏预览
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      })
      expect(usePreviewOverlayStore.getState().isOpen).toBe(false)
    } finally {
      usePreviewOverlayStore.getState().closePreview('search')
      unmount()
    }
  })
})

describe('FilePreview playback rate sync & timeline/AV-sync linkage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve())
    localStorage.clear()
    usePreviewOverlayStore.getState().setMediaPlaybackRate(1)
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 1, name: 'Videos', path: 'D:\\videos' } as any,
      workspaceDirectories: [{ id: 1, name: 'Videos', path: 'D:\\videos' } as any]
    })
    ;(window as any).electronAPI = {
      ...((window as any).electronAPI || {}),
      getVideoChunkTagsByFilePath: vi.fn().mockResolvedValue([
        {
          tagCode: 'omw.1001.n',
          tagName: '开场画面',
          count: 1,
          maxConfidence: 0.92,
          firstStartSec: 0,
          timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 20, confidence: 0.92 }]
        },
        {
          tagCode: 'omw.1002.n',
          tagName: '钢琴演奏',
          count: 1,
          maxConfidence: 0.95,
          firstStartSec: 40,
          timestamps: [{ chunkIndex: 2, startSec: 40, endSec: 60, confidence: 0.95 }]
        },
        {
          tagCode: 'omw.1003.n',
          tagName: '尾声谢幕',
          count: 1,
          maxConfidence: 0.9,
          firstStartSec: 80,
          timestamps: [{ chunkIndex: 4, startSec: 80, endSec: 100, confidence: 0.9 }]
        }
      ]),
      getVideoStage3SummaryByFilePath: vi.fn().mockResolvedValue({
        fileId: 42,
        totalSegments: 3,
        completedSegments: 3,
        hasEffectiveAudio: true,
        segments: [
          { startSec: 0, endSec: 20, summary: '开场镜头', speechText: '欢迎来到现场' },
          { startSec: 40, endSec: 60, summary: '中段钢琴演奏', speechText: '请欣赏独奏' },
          { startSec: 80, endSec: 100, summary: '尾声谢幕', speechText: '感谢观看' }
        ]
      }),
      onFileAnalysisUpdated: vi.fn().mockReturnValue(() => {}),
      onDualTrackQueueUpdate: vi.fn().mockReturnValue(() => {}),
      onAnalysisQueueUpdate: vi.fn().mockReturnValue(() => {})
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('syncs store playbackRate to <video>, handles native ratechange, and links timeline, AV-sync & subtitle bar at 2x with auto scroll', async () => {
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewSpy

    try {
      usePreviewOverlayStore.getState().setMediaPlaybackRate(2)

      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\speed-sync.mp4"
          fileName="speed-sync.mp4"
          extension=".mp4"
          currentTime={5}
          isPrivate={false}
        />
      )

      await screen.findByTestId('video-chunk-tag-timeline')
      const videoEl = container.querySelector('video') as HTMLVideoElement
      expect(videoEl).toBeTruthy()
      expect(videoEl.playbackRate).toBe(2)

      // 展开跟随字幕条（默认折叠）
      const subtitleToggle = await screen.findByTestId('video-follow-subtitle-toggle')
      fireEvent.click(subtitleToggle)

      // 模拟原生控制条切至 1.5x 并落定在 t=45s：反向回写 store 并立即刷新时间轴与跟随字幕
      scrollIntoViewSpy.mockClear()
      videoEl.playbackRate = 1.5
      videoEl.currentTime = 45
      fireEvent(videoEl, new Event('ratechange'))

      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(1.5)
      await waitFor(() => {
        const activeTagBtn = screen
          .getByTestId('video-chunk-tag-timeline')
          .querySelector('button[data-active="true"]')
        expect(activeTagBtn?.textContent).toContain('钢琴演奏')
        expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain(
          '中段钢琴演奏'
        )
      })

      // 切至 2x 并触发 seeked 至 t=85s：时间轴、音画同步全文模式与字幕条均联动至「尾声谢幕」，且高倍速滚动使用 behavior: 'auto'
      scrollIntoViewSpy.mockClear()
      act(() => {
        usePreviewOverlayStore.getState().setMediaPlaybackRate(2)
      })
      expect(videoEl.playbackRate).toBe(2)

      // 若音画同步区处于 Tab 折叠态，切到「影音时间轴」Tab 以验证 VideoMultimodalBox 的 auto 滚动
      const avTab = screen.queryByTestId('video-timeline-group-tab-av')
      if (avTab) {
        fireEvent.click(avTab)
      }

      videoEl.currentTime = 85
      fireEvent(videoEl, new Event('seeked'))

      await waitFor(() => {
        expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('尾声谢幕')
        const activeSeg = container.querySelector('[data-segment-index="2"][data-active="true"]')
        expect(activeSeg).toBeTruthy()
      })

      expect(scrollIntoViewSpy).toHaveBeenCalledWith(
        expect.objectContaining({ block: 'nearest', behavior: 'auto' })
      )
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView
    }
  })

  it('runs rAF high-frequency sync loop when playing at >1x and cleans up on pause, ended, file change, and unmount', async () => {
    let rafCallback: FrameRequestCallback | null = null
    let nextRafId = 100
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      rafCallback = cb
      return ++nextRafId
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    let nowSpy: ReturnType<typeof vi.spyOn> | null = null

    try {
      usePreviewOverlayStore.getState().setMediaPlaybackRate(3)

      const { container, rerender, unmount } = render(
        <FilePreview
          filePath="D:\\videos\\raf-sync.mp4"
          fileName="raf-sync.mp4"
          extension=".mp4"
          currentTime={5}
          isPrivate={false}
        />
      )

      await screen.findByTestId('video-chunk-tag-timeline')
      const subtitleToggle = await screen.findByTestId('video-follow-subtitle-toggle')
      fireEvent.click(subtitleToggle)

      const videoEl = container.querySelector('video') as HTMLVideoElement
      Object.defineProperty(videoEl, 'paused', { value: false, configurable: true })
      Object.defineProperty(videoEl, 'ended', { value: false, configurable: true })

      // 触发 play 后 rAF 循环启动
      const baseNow = Date.now()
      nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 200)
      fireEvent.play(videoEl)
      expect(rafSpy).toHaveBeenCalled()
      expect(rafCallback).toBeTypeOf('function')

      // 不触发原生 timeupdate，仅推进视频时间与时钟，由 rAF 驱动时间轴与字幕条联动
      videoEl.currentTime = 45
      nowSpy.mockReturnValue(baseNow + 400)
      act(() => {
        rafCallback?.(100)
      })
      // 恢复真实 Date.now，避免 waitFor 内部超时计时受冻结时钟影响
      nowSpy.mockRestore()
      nowSpy = null

      await waitFor(() => {
        const activeTagBtn = screen
          .getByTestId('video-chunk-tag-timeline')
          .querySelector('button[data-active="true"]')
        expect(activeTagBtn?.textContent).toContain('钢琴演奏')
        expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain(
          '中段钢琴演奏'
        )
      })

      // pause 应停止并清理 rAF
      const cancelCountBeforePause = cancelSpy.mock.calls.length
      fireEvent.pause(videoEl)
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelCountBeforePause)

      // 再次 play 后 ended 也应清理 rAF
      fireEvent.play(videoEl)
      const cancelCountBeforeEnded = cancelSpy.mock.calls.length
      fireEvent.ended(videoEl)
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelCountBeforeEnded)

      // 再次 play 后切换 filePath 也应重置播放态并清理 rAF
      fireEvent.play(videoEl)
      const cancelCountBeforeSwitch = cancelSpy.mock.calls.length
      rerender(
        <FilePreview
          filePath="D:\\videos\\raf-sync-next.mp4"
          fileName="raf-sync-next.mp4"
          extension=".mp4"
          currentTime={0}
          isPrivate={false}
        />
      )
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelCountBeforeSwitch)

      unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
      nowSpy?.mockRestore()
    }
  })

  it('ignores transient ratechange(1) during Level 2 stream seek so user playbackRate is preserved', async () => {
    const prepareVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-test-1',
      streamUrl: 'http://127.0.0.1:45678/stream/1?start=0',
      durationSec: 120,
      actualStartSec: 0
    })
    const seekVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-test-1',
      streamUrl: 'http://127.0.0.1:45678/stream/1?start=45',
      durationSec: 120,
      actualStartSec: 45
    })
    const releaseVideoStream = vi.fn().mockResolvedValue({ success: true })

    ;(window as any).electronAPI = {
      ...((window as any).electronAPI || {}),
      utils: {
        ...((window as any).electronAPI?.utils || {}),
        prepareVideoStream,
        seekVideoStream,
        releaseVideoStream
      }
    }

    usePreviewOverlayStore.getState().setMediaPlaybackRate(2)

    const { container, unmount } = render(
      <FilePreview
        filePath="D:\\videos\\hevc-stream.mkv"
        fileName="hevc-stream.mkv"
        extension=".mkv"
        currentTime={0}
        isPrivate={false}
      />
    )

    try {
      // 原生解码失败降级至 Level 2 流式播放
      const nativeVideo = container.querySelector('video') as HTMLVideoElement
      fireEvent.error(nativeVideo)

      await waitFor(() => {
        expect(screen.getByTestId('stream-soft-decode-hint')).toBeTruthy()
        expect(screen.getByTestId('stream-playback-rate-toggle')).toBeTruthy()
      })

      const streamVideo = container.querySelector('video') as HTMLVideoElement
      fireEvent.loadedData(streamVideo)
      expect(streamVideo.playbackRate).toBe(2)

      // 触发流式跳轴（pendingSeekRef = true）：模拟 <video> 换 src 瞬间浏览器重置 playbackRate = 1 并触发 ratechange
      const slider = container.querySelector('input[type="range"]') as HTMLInputElement
      fireEvent.change(slider, { target: { value: '45' } })

      await waitFor(() => {
        expect(seekVideoStream).toHaveBeenCalled()
      })

      streamVideo.playbackRate = 1
      fireEvent(streamVideo, new Event('ratechange'))

      // 全局倍速与 localStorage 均不得被污染为 1x
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)
      expect(localStorage.getItem(MEDIA_PLAYBACK_RATE_STORAGE_KEY)).toBe('2')

      // 新流 loadedMetadata 到达后应先恢复为 2x 再清 pendingSeekRef，且不污染 store
      fireEvent.loadedMetadata(streamVideo)
      expect(streamVideo.playbackRate).toBe(2)
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)

      // 二次跳轴：验证 canPlay 路径同样先恢复为 2x 再清 pendingSeekRef
      seekVideoStream.mockResolvedValueOnce({
        success: true,
        streamId: 'stream-test-1',
        streamUrl: 'http://127.0.0.1:45678/stream/1?start=60',
        durationSec: 120,
        actualStartSec: 60
      })
      fireEvent.change(slider, { target: { value: '60' } })
      await waitFor(() => {
        expect(seekVideoStream).toHaveBeenCalledTimes(2)
      })
      streamVideo.playbackRate = 1
      fireEvent(streamVideo, new Event('ratechange'))
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)
      fireEvent.canPlay(streamVideo)
      expect(streamVideo.playbackRate).toBe(2)
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)

      // 三次跳轴：验证 loadedData 路径同样先恢复为 2x 再清 pendingSeekRef
      seekVideoStream.mockResolvedValueOnce({
        success: true,
        streamId: 'stream-test-1',
        streamUrl: 'http://127.0.0.1:45678/stream/1?start=75',
        durationSec: 120,
        actualStartSec: 75
      })
      fireEvent.change(slider, { target: { value: '75' } })
      await waitFor(() => {
        expect(seekVideoStream).toHaveBeenCalledTimes(3)
      })
      streamVideo.playbackRate = 1
      fireEvent(streamVideo, new Event('ratechange'))
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)
      fireEvent.loadedData(streamVideo)
      expect(streamVideo.playbackRate).toBe(2)
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(2)
    } finally {
      unmount()
    }
  })

  it('unifies native video controls: hides native controls, supports 10s seek & playback rate, hides soft-decode hint, and fades on hover', () => {
    vi.useFakeTimers()
    const { container, unmount } = render(
      <FilePreview
        filePath="D:\\videos\\unified-native.mp4"
        fileName="unified-native.mp4"
        extension=".mp4"
      />
    )
    try {
      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      // 隐藏浏览器原生控制条
      expect(video.hasAttribute('controls')).toBe(false)
      expect(video.controls).toBe(false)
      // 原生模式不显示软解提示图标
      expect(screen.queryByTestId('stream-soft-decode-hint')).toBeNull()

      Object.defineProperty(video, 'duration', { value: 120, configurable: true })
      Object.defineProperty(video, 'videoWidth', { value: 1280, configurable: true })
      Object.defineProperty(video, 'videoHeight', { value: 720, configurable: true })
      fireEvent.loadedMetadata(video)

      // 初始暂停态控件保持可见
      const playerContainer = screen.getByTestId('video-player-container')
      const controlsBar = screen.getByTestId('video-controls-bar')
      expect(controlsBar.getAttribute('data-visible')).toBe('true')

      // 快进 10 秒 / 快退 10 秒（带边界钳制）
      video.currentTime = 25
      fireEvent.timeUpdate(video)
      fireEvent.click(screen.getByTestId('video-seek-forward'))
      expect(video.currentTime).toBe(35)

      fireEvent.click(screen.getByTestId('video-seek-backward'))
      expect(video.currentTime).toBe(25)

      // 超过边界自动钳制到 [0, 120]
      video.currentTime = 4
      fireEvent.seeked(video)
      fireEvent.click(screen.getByTestId('video-seek-backward'))
      expect(video.currentTime).toBe(0)

      video.currentTime = 115
      fireEvent.seeked(video)
      fireEvent.click(screen.getByTestId('video-seek-forward'))
      // clampVideoTime 保留 0.1s 尾帧安全边界，避免直接触发 ended
      expect(video.currentTime).toBe(119.9)

      // 原生模式下通过统一控件栏切换倍速至 1.5x
      fireEvent.click(screen.getByTestId('stream-playback-rate-toggle'))
      fireEvent.click(screen.getByTestId('stream-playback-rate-option-1.5'))
      expect(usePreviewOverlayStore.getState().mediaPlaybackRate).toBe(1.5)
      expect(video.playbackRate).toBe(1.5)

      // 进入播放态后：未悬停自动淡出，移入淡入，静止 2.5s 自动淡出
      fireEvent.play(video)
      expect(controlsBar.getAttribute('data-visible')).toBe('false')

      fireEvent.mouseEnter(playerContainer)
      expect(controlsBar.getAttribute('data-visible')).toBe('true')

      act(() => {
        vi.advanceTimersByTime(2500)
      })
      expect(controlsBar.getAttribute('data-visible')).toBe('false')

      // 移动鼠标重新唤出控件
      fireEvent.mouseMove(playerContainer)
      expect(controlsBar.getAttribute('data-visible')).toBe('true')

      // 鼠标停留在控制条上时锁定常显，不因超时淡出
      fireEvent.mouseEnter(controlsBar)
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(controlsBar.getAttribute('data-visible')).toBe('true')

      // 离开控制条并离开播放器后立即淡出
      fireEvent.mouseLeave(controlsBar)
      fireEvent.mouseLeave(playerContainer)
      expect(controlsBar.getAttribute('data-visible')).toBe('false')

      // 暂停后控件重新常显
      fireEvent.pause(video)
      expect(controlsBar.getAttribute('data-visible')).toBe('true')
    } finally {
      vi.useRealTimers()
      unmount()
    }
  })

  it('tryPlayNative skips play() when src is empty and silences NotSupportedError without warning', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const notSupportedErr = Object.assign(new Error('The element has no supported sources.'), {
      name: 'NotSupportedError'
    })
    const playMock = vi.fn().mockRejectedValue(notSupportedErr)

    const { container, unmount } = render(
      <FilePreview
        filePath="D:\\videos\\unsupported-hevc.mkv"
        fileName="unsupported-hevc.mkv"
        extension=".mkv"
      />
    )
    try {
      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      Object.defineProperty(video, 'play', { configurable: true, value: playMock })

      // 1) 空 src 时 canPlay 不应触发 play()
      video.removeAttribute('src')
      Object.defineProperty(video, 'currentSrc', { configurable: true, value: '' })
      fireEvent.canPlay(video)
      expect(playMock).not.toHaveBeenCalled()

      // 2) 有 src 但 play() 抛出 NotSupportedError 时静默忽略，不刷 logger.warn
      video.setAttribute('src', 'local-file:///D:/videos/unsupported-hevc.mkv')
      fireEvent.canPlay(video)
      expect(playMock).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      await Promise.resolve()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      unmount()
    }
  })

  it('handles ArrowLeft/ArrowRight (±10s) during playback, blocks outer list hijack, and prevents 0.1s slider micro-seek', () => {
    const outerKeyDown = vi.fn()
    const { container, unmount } = render(
      <div onKeyDown={outerKeyDown}>
        <input data-testid="external-search-input" type="text" />
        <FilePreview
          filePath="D:\\videos\\keyboard-seek.mp4"
          fileName="keyboard-seek.mp4"
          extension=".mp4"
        />
      </div>
    )
    try {
      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      Object.defineProperty(video, 'duration', { configurable: true, value: 120 })
      video.currentTime = 30
      fireEvent.loadedMetadata(video)
      fireEvent.play(video)

      // 1) 播放态下全局按右箭头：快进 10s、唤出控件、阻止传播到外层列表
      const rightEvt = new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        bubbles: true,
        cancelable: true
      })
      act(() => {
        window.dispatchEvent(rightEvt)
      })
      expect(video.currentTime).toBe(40)
      expect(rightEvt.defaultPrevented).toBe(true)
      expect(outerKeyDown).not.toHaveBeenCalled()
      expect(screen.getByTestId('video-controls-bar').getAttribute('data-visible')).toBe('true')

      // 2) 焦点在进度条滑块上按左箭头：快退 10s（而非原生 step=0.1s 微调）
      const progressSlider = screen.getByTestId('video-progress-slider') as HTMLInputElement
      progressSlider.focus()
      const leftEvt = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        bubbles: true,
        cancelable: true
      })
      act(() => {
        progressSlider.dispatchEvent(leftEvt)
      })
      expect(video.currentTime).toBe(30)
      expect(leftEvt.defaultPrevented).toBe(true)

      // 3) 焦点在普通文本输入框时，绝不劫持左右方向键
      const textInput = screen.getByTestId('external-search-input') as HTMLInputElement
      textInput.focus()
      const inputRightEvt = new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        bubbles: true,
        cancelable: true
      })
      act(() => {
        textInput.dispatchEvent(inputRightEvt)
      })
      expect(video.currentTime).toBe(30)
      expect(inputRightEvt.defaultPrevented).toBe(false)
    } finally {
      unmount()
    }
  })

  it('sets crossOrigin="anonymous" on soft-decode video and seeks ±10s via ArrowRight without micro-seek reload', async () => {
    const prepareVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-kb-1',
      streamUrl: 'http://127.0.0.1:45678/stream/kb1?t=0',
      durationSec: 120,
      actualStartSec: 0
    })
    const seekVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-kb-1',
      streamUrl: 'http://127.0.0.1:45678/stream/kb1?t=10',
      durationSec: 120,
      actualStartSec: 10
    })
    const releaseVideoStream = vi.fn().mockResolvedValue({ success: true })

    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      utils: {
        ...((window as any).electronAPI?.utils ?? {}),
        prepareVideoStream,
        seekVideoStream,
        releaseVideoStream
      }
    }

    const { container, unmount } = render(
      <FilePreview
        filePath="D:\\videos\\soft-decode-kb.avi"
        fileName="soft-decode-kb.avi"
        extension=".avi"
      />
    )
    try {
      const nativeVideo = container.querySelector('video') as HTMLVideoElement
      fireEvent.error(nativeVideo)

      await waitFor(() => {
        const streamVideo = container.querySelector('video') as HTMLVideoElement
        expect(streamVideo?.getAttribute('src')).toContain('stream/kb1?t=0')
      })

      const streamVideo = container.querySelector('video') as HTMLVideoElement
      // 必须携带 crossOrigin="anonymous" 以配合服务端 CORS 解除 canvas 污染，确保 Seek 截帧 poster 生效
      expect(streamVideo.getAttribute('crossorigin')).toBe('anonymous')

      fireEvent.loadedData(streamVideo)
      fireEvent.play(streamVideo)

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
        )
      })

      await waitFor(() => {
        expect(seekVideoStream).toHaveBeenCalledWith('stream-kb-1', 10)
      })
    } finally {
      unmount()
    }
  })

  it('merges fetched subtitle cues into intervals and renders full-height translucent emerald segments on the progress track', () => {
    // 1) 合并相邻（<=3s）与重叠 cue，保留跳跃形成的多个独立区间
    const merged = mergeSubtitleCueRanges([
      { startMs: 0, endMs: 4000 },
      { startMs: 5500, endMs: 10000 },
      { startMs: 9000, endMs: 12000 },
      { startMs: 40000, endMs: 60000 },
      { startMs: 85000, endMs: 100000 }
    ])
    expect(merged).toEqual([
      [0, 12],
      [40, 60],
      [85, 100]
    ])

    // 2) StreamVideoControls 在进度轨道内以满高半透明翠绿色块分段渲染字幕区间
    const { unmount } = render(
      <StreamVideoControls
        currentSec={10}
        durationSec={100}
        playing={true}
        muted={false}
        volume={1}
        overlay
        visible
        subtitleRanges={merged}
        onTogglePlay={vi.fn()}
        onSeek={vi.fn()}
        onToggleMute={vi.fn()}
        onVolumeChange={vi.fn()}
        onToggleFullscreen={vi.fn()}
      />
    )
    try {
      const rangesWrapper = screen.getByTestId('video-subtitle-ranges')
      expect(rangesWrapper.className).toContain('inset-0')
      expect(rangesWrapper.className).toContain('z-10')
      expect(rangesWrapper.className).not.toContain('mix-blend-difference')

      const thumb = screen.getByTestId('video-progress-thumb')
      expect(thumb.className).toContain('z-20')

      const segments = screen.getAllByTestId('video-subtitle-range-segment')
      expect(segments).toHaveLength(3)
      expect(segments[0].style.left).toBe('0%')
      expect(segments[0].style.width).toBe('12%')
      expect(segments[1].style.left).toBe('40%')
      expect(segments[1].style.width).toBe('20%')
      expect(segments[2].style.left).toBe('85%')
      expect(segments[2].style.width).toBe('15%')
      expect(segments[0].className).toContain('inset-y-0')
      expect(segments[0].className).toContain('bg-emerald-400/65')
      expect(segments[0].className).not.toContain('ring-1')

      const legend = screen.getByTestId('video-subtitle-range-legend')
      expect(legend.textContent).toContain('字幕区间')
    } finally {
      unmount()
    }
  })
})
