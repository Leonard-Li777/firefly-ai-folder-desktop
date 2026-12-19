// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { FilePreview } from '../FilePreview'
import {
  findActiveStage3SegmentIndex,
  type Stage3TimelineSegment
} from '../FilePreview/MediaPreviewSections'
import { findActiveTimelineSliceIndex } from '../VideoChunkTagTimeline'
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

describe('Ticket 04: findActiveStage3SegmentIndex binary search & gap guard', () => {
  const segments: Stage3TimelineSegment[] = [
    { startSec: 0, endSec: 20, summary: '开场' },
    { startSec: 40, endSec: 60, summary: '中段钢琴演奏', speechText: '欢迎欣赏' },
    { startSec: 80, endSec: 100, summary: '尾声谢幕' }
  ]

  it('matches [40, 60) at t=45 and returns -1 on gap, t === endSec, or after last segment', () => {
    expect(findActiveStage3SegmentIndex(segments, 45)).toBe(1)
    expect(findActiveStage3SegmentIndex(segments, 40)).toBe(1)
    expect(findActiveStage3SegmentIndex(segments, 60)).toBe(-1)
    expect(findActiveStage3SegmentIndex(segments, 70)).toBe(-1)
    expect(findActiveStage3SegmentIndex(segments, 100)).toBe(-1)
    expect(findActiveStage3SegmentIndex(segments, 120)).toBe(-1)
    expect(findActiveStage3SegmentIndex(segments, -1)).toBe(-1)
  })
})

describe('VideoChunkTagTimeline: findActiveTimelineSliceIndex single-active guard for overlapping coalesced spans', () => {
  const overlappingSlices = [
    { startSec: 34, endSec: 41 },
    { startSec: 42, endSec: 95 },
    { startSec: 49, endSec: 55 },
    { startSec: 56, endSec: 92 },
    { startSec: 65, endSec: 90 },
    { startSec: 73, endSec: 79 },
    { startSec: 80, endSec: 88 },
    { startSec: 88, endSec: 96 }
  ]

  it('highlights only the latest matching slice (01:20) at t=82 even when earlier coalesced spans cover t=82', () => {
    expect(findActiveTimelineSliceIndex(overlappingSlices, 82)).toBe(6)
    expect(findActiveTimelineSliceIndex(overlappingSlices, 58)).toBe(3)
    expect(findActiveTimelineSliceIndex(overlappingSlices, 50)).toBe(2)
    expect(findActiveTimelineSliceIndex(overlappingSlices, 10)).toBe(-1)
    expect(findActiveTimelineSliceIndex(overlappingSlices, 100)).toBe(-1)
  })

  it('in nearest mode always highlights one slice across lead-in, inter-slice gaps, and tail while keeping exact mode strict', () => {
    const gappedSlices = [
      { startSec: 12, endSec: 18 },
      { startSec: 30, endSec: 36 },
      { startSec: 60, endSec: 66 }
    ]
    // 片头前（0 <= t < 12）：nearest 高亮首项 0，exact 不高亮
    expect(findActiveTimelineSliceIndex(gappedSlices, 0, 'nearest')).toBe(0)
    expect(findActiveTimelineSliceIndex(gappedSlices, 5, 'nearest')).toBe(0)
    expect(findActiveTimelineSliceIndex(gappedSlices, 5, 'exact')).toBe(-1)
    // 切片间隙（18 <= t < 30）：nearest 保持高亮最近已过切片 0，exact 不高亮
    expect(findActiveTimelineSliceIndex(gappedSlices, 24, 'nearest')).toBe(0)
    expect(findActiveTimelineSliceIndex(gappedSlices, 24, 'exact')).toBe(-1)
    // 精确命中区间：两者一致
    expect(findActiveTimelineSliceIndex(gappedSlices, 32, 'nearest')).toBe(1)
    expect(findActiveTimelineSliceIndex(gappedSlices, 32, 'exact')).toBe(1)
    // 片尾之后（t >= 66）：nearest 保持高亮末项 2，exact 不高亮
    expect(findActiveTimelineSliceIndex(gappedSlices, 120, 'nearest')).toBe(2)
    expect(findActiveTimelineSliceIndex(gappedSlices, 120, 'exact')).toBe(-1)
    // 重叠切片：nearest 同样仅高亮最后一个 startSec <= t 的切片
    expect(findActiveTimelineSliceIndex(overlappingSlices, 82, 'nearest')).toBe(6)
    // 无效时间或空数组：均返回 -1
    expect(findActiveTimelineSliceIndex(gappedSlices, undefined, 'nearest')).toBe(-1)
    expect(findActiveTimelineSliceIndex(gappedSlices, -1, 'nearest')).toBe(-1)
    expect(findActiveTimelineSliceIndex([], 10, 'nearest')).toBe(-1)
  })
})

describe('Ticket 04: FilePreview Option A Dual-Track AV Timeline (AC-5)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 1, name: 'Videos', path: 'D:\\videos' } as any,
      workspaceDirectories: [{ id: 1, name: 'Videos', path: 'D:\\videos' } as any]
    })
    ;(window as any).electronAPI = {
      ...((window as any).electronAPI || {}),
      getVideoChunkTagsByFilePath: vi.fn().mockResolvedValue([
        {
          tagCode: 'omw.1001.n',
          tagName: '钢琴',
          viaParentCode: null,
          frequency: 2,
          episodeCount: 2,
          maxConfidence: 0.9,
          firstStartSec: 40,
          timestamps: [{ chunkIndex: 2, startSec: 40, endSec: 60, confidence: 0.9 }]
        }
      ]),
      getVideoStage3SummaryByFilePath: vi.fn().mockResolvedValue({
        hasEffectiveAudio: true,
        segments: [
          { startSec: 0, endSec: 20, summary: '开场画面', speechText: '大家好' },
          { startSec: 40, endSec: 60, summary: '钢琴独奏特写', speechText: '这是第二段' },
          { startSec: 80, endSec: 100, summary: '掌声谢幕', speechText: '谢谢观看' }
        ]
      }),
      onAnalysisQueueUpdated: vi.fn().mockReturnValue(() => {}),
      onFilesUpdated: vi.fn().mockReturnValue(() => {})
    }
  })

  it('keeps 3 tabs in upper card, upgrades lower card in-place, highlights t=45, seeks to 80 on click, and masks when isPrivate=true', async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\concert.mp4"
          fileName="concert.mp4"
          extension=".mp4"
          currentTime={45}
          isPrivate={true}
        />
      )

      // Upper card retains 3 tabs
      await waitFor(() => {
        expect(screen.getByTestId('video-timeline-tab-curated')).toBeTruthy()
        expect(screen.getByTestId('video-timeline-tab-timeline')).toBeTruthy()
        expect(screen.getByTestId('video-timeline-tab-chunks')).toBeTruthy()
      })

      // Lower card upgrades in-place to 影音时间轴 with 跟随/全文 + 全部/画面/语音
      await waitFor(() => {
        expect(screen.getByTestId('av-timeline-mode-follow')).toBeTruthy()
        expect(screen.getByTestId('av-timeline-mode-transcript')).toBeTruthy()
        expect(screen.getByTestId('av-timeline-track-all')).toBeTruthy()
        expect(screen.getByTestId('av-timeline-track-visual')).toBeTruthy()
        expect(screen.getByTestId('av-timeline-track-speech')).toBeTruthy()
      })

      // Default follow mode at t=45 renders only the active [40, 60] segment (index 1)
      expect(screen.getByTestId('av-timeline-segment-1').getAttribute('data-active')).toBe('true')
      expect(screen.queryByTestId('av-timeline-segment-0')).toBeNull()
      expect(screen.queryByTestId('av-timeline-segment-2')).toBeNull()

      // isPrivate === true applies ph-mask to both lower card and subtitle bar
      expect(screen.getByTestId('preview-multimodal-box').className).toContain('ph-mask')
      const subtitleBar = screen.getByTestId('video-follow-subtitle-bar')
      expect(subtitleBar.className).toContain('ph-mask')

      // Expanding subtitle bar shows active segment text
      fireEvent.click(screen.getByTestId('video-follow-subtitle-toggle'))
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('这是第二段')

      // Switching to transcript mode lists all segments; clicking [80, 100] seeks video to 80
      fireEvent.click(screen.getByTestId('av-timeline-mode-transcript'))
      expect(screen.getByTestId('av-timeline-segment-0').getAttribute('data-active')).toBeNull()
      expect(screen.getByTestId('av-timeline-segment-1').getAttribute('data-active')).toBe('true')
      const videoEl = container.querySelector('video') as HTMLVideoElement
      expect(videoEl).toBeTruthy()
      fireEvent.click(screen.getByTestId('av-timeline-segment-2'))
      expect(videoEl.currentTime).toBe(80)
      expect(screen.getByTestId('av-timeline-segment-2').getAttribute('data-active')).toBe('true')
    } finally {
      playSpy.mockRestore()
    }
  })

  it('hides speech filter button when hasEffectiveAudio === false', async () => {
    ;(window as any).electronAPI.getVideoStage3SummaryByFilePath = vi.fn().mockResolvedValue({
      hasEffectiveAudio: false,
      segments: [{ startSec: 0, endSec: 20, summary: '无声延时摄影画面' }]
    })

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      render(
        <FilePreview
          filePath="D:\\videos\\silent.mp4"
          fileName="silent.mp4"
          extension=".mp4"
          isPrivate={false}
        />
      )

      await waitFor(() => {
        expect(screen.getByTestId('av-timeline-track-all')).toBeTruthy()
        expect(screen.getByTestId('av-timeline-track-visual')).toBeTruthy()
      })
      expect(screen.queryByTestId('av-timeline-track-speech')).toBeNull()
    } finally {
      playSpy.mockRestore()
    }
  })

  it('preserves 288px vertical budget invariant (tH>=72, mH>=88, tH+mH+8<=288) when multimodalContent is empty but Stage 3 segments exist', async () => {
    const originalRO = window.ResizeObserver
    let roCallback: ResizeObserverCallback | null = null
    window.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as any

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      render(
        <FilePreview
          filePath="D:\\videos\\vertical.mp4"
          fileName="vertical.mp4"
          extension=".mp4"
          multimodalContent=""
          isPrivate={false}
        />
      )

      await waitFor(() => {
        expect(screen.getByTestId('video-chunk-tag-timeline')).toBeTruthy()
        expect(screen.getByTestId('preview-multimodal-box')).toBeTruthy()
      })

      // Trigger narrow vertical container (480 x 720) -> isSideBySide === false
      act(() => {
        roCallback?.(
          [
            {
              contentRect: { width: 480, height: 720 } as DOMRectReadOnly
            } as ResizeObserverEntry
          ],
          {} as ResizeObserver
        )
      })

      await waitFor(() => {
        const inner = screen.getByTestId('preview-media-inner')
        expect(inner.getAttribute('data-layout-direction')).toBe('col')
      })

      const tStyle = screen.getByTestId('video-chunk-tag-timeline').style.maxHeight
      const mStyle = screen.getByTestId('preview-multimodal-box').style.maxHeight
      const tH = parseInt(tStyle, 10)
      const mH = parseInt(mStyle, 10)
      expect(tH).toBeGreaterThanOrEqual(72)
      expect(mH).toBeGreaterThanOrEqual(88)
      expect(tH + mH + 8).toBeLessThanOrEqual(288)
    } finally {
      window.ResizeObserver = originalRO
      playSpy.mockRestore()
    }
  })

  it('always highlights nearest progress tag in 按时间 and 全部标签 views during gaps while keeping 精选 exact-only', async () => {
    ;(window as any).electronAPI.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'omw.1001.n',
        tagName: '钢琴',
        viaParentCode: null,
        frequency: 2,
        episodeCount: 2,
        maxConfidence: 0.9,
        firstStartSec: 12,
        timestamps: [{ chunkIndex: 1, startSec: 12, endSec: 18, confidence: 0.9 }]
      },
      {
        tagCode: 'omw.1002.n',
        tagName: '舞台',
        viaParentCode: null,
        frequency: 2,
        episodeCount: 2,
        maxConfidence: 0.88,
        firstStartSec: 40,
        timestamps: [{ chunkIndex: 3, startSec: 40, endSec: 46, confidence: 0.88 }]
      }
    ])

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      // t=25 位于 12-18 与 40-46 两个切片之间的空档
      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\gap-highlight.mp4"
          fileName="gap-highlight.mp4"
          extension=".mp4"
          currentTime={25}
          isPrivate={false}
        />
      )

      const timelineEl = await screen.findByTestId('video-chunk-tag-timeline')

      // 1. 默认「按时间」视图：空档期仍高亮最近已过的 00:12 钢琴，且仅高亮 1 项
      const activeTimelineButtons = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(activeTimelineButtons).toHaveLength(1)
      expect(activeTimelineButtons[0].textContent).toContain('钢琴')

      // 点击「舞台」标签仍精确跳轴到 40s
      const stageBtn = screen.getByText('舞台').closest('button') as HTMLButtonElement
      fireEvent.click(stageBtn)
      const videoEl = container.querySelector('video') as HTMLVideoElement
      expect(videoEl.currentTime).toBe(40)

      // 切回空档 t=25 后验证「全部标签」与「精选」
      videoEl.currentTime = 25
      fireEvent.timeUpdate(videoEl)

      // 2. 切换「全部标签」：空档期高亮最近已过的切片 1
      fireEvent.click(screen.getByTestId('video-timeline-tab-chunks'))
      expect(screen.getByTestId('video-timeline-slice-1').getAttribute('data-active')).toBe('true')
      expect(screen.getByTestId('video-timeline-slice-3').getAttribute('data-active')).toBeNull()

      // 3. 切换「精选」：空档期未精确命中，不应有任何标签高亮
      fireEvent.click(screen.getByTestId('video-timeline-tab-curated'))
      expect(timelineEl.querySelectorAll('button[data-active="true"]')).toHaveLength(0)
    } finally {
      playSpy.mockRestore()
    }
  })
})
