// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { FilePreview } from '../FilePreview'
import {
  findActiveStage3SegmentIndex,
  resolveFollowSubtitleDisplay,
  sanitizeStage3AudioField,
  type Stage3TimelineSegment
} from '../FilePreview/MediaPreviewSections'
import { shouldUseTabbedVideoTimelines } from '../FilePreview/layout-utils'
import { findActiveCuratedTagCode, findActiveTimelineSliceIndex } from '../VideoChunkTagTimeline'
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
    // 嵌套重叠切片在 exact 模式下不向前回跳至旧跨片区间（t=55.5 位于 [49,55] 之后，不回跳到 [42,95]）
    expect(findActiveTimelineSliceIndex(overlappingSlices, 55.5, 'exact')).toBe(-1)
    // 无效时间或空数组：均返回 -1
    expect(findActiveTimelineSliceIndex(gappedSlices, undefined, 'nearest')).toBe(-1)
    expect(findActiveTimelineSliceIndex(gappedSlices, -1, 'nearest')).toBe(-1)
    expect(findActiveTimelineSliceIndex([], 10, 'nearest')).toBe(-1)
  })

  it('findActiveCuratedTagCode highlights at most 1 curated tag, handles NaN/tie-break/preferredTagCode, and prefers matching second', () => {
    const curated = [
      { tagCode: 'omw.1001.n', firstStartSec: 0 },
      { tagCode: 'omw.1002.n', firstStartSec: 24.4 },
      { tagCode: 'omw.1003.n', firstStartSec: 24.9 }
    ]
    // 当前切片在 00:24 同时命中 00:00 的高频标签与 00:24 的同秒浮点标签，只高亮 00:24 对应标签
    expect(
      findActiveCuratedTagCode(curated, {
        chunkIndex: 4,
        startSec: 24.1,
        endSec: 28,
        tags: [
          { tagCode: 'omw.1001.n', tagName: '按摩', confidence: 0.95 },
          { tagCode: 'omw.1002.n', tagName: '筋肉', confidence: 0.85 }
        ]
      })
    ).toBe('omw.1002.n')

    // 若用户显式点击了该切片内共存的精选标签（preferredTagCode），优先高亮用户点击项
    expect(
      findActiveCuratedTagCode(
        curated,
        {
          chunkIndex: 4,
          startSec: 24.1,
          endSec: 28,
          tags: [
            { tagCode: 'omw.1001.n', tagName: '按摩', confidence: 0.95 },
            { tagCode: 'omw.1002.n', tagName: '筋肉', confidence: 0.85 }
          ]
        },
        'omw.1001.n'
      )
    ).toBe('omw.1001.n')

    // confidence 为 NaN 不污染比较，且同置信度按 tagCode 码点升序破平局
    expect(
      findActiveCuratedTagCode(curated, {
        chunkIndex: 4,
        startSec: 24.0,
        endSec: 28,
        tags: [
          { tagCode: 'omw.1003.n', tagName: '标签C', confidence: Number.NaN },
          { tagCode: 'omw.1002.n', tagName: '标签B', confidence: 0.7 }
        ]
      })
    ).toBe('omw.1002.n')
    expect(
      findActiveCuratedTagCode(curated, {
        chunkIndex: 4,
        startSec: 24.0,
        endSec: 28,
        tags: [
          { tagCode: 'omw.1003.n', tagName: '标签C', confidence: 0.8 },
          { tagCode: 'omw.1002.n', tagName: '标签B', confidence: 0.8 }
        ]
      })
    ).toBe('omw.1002.n')

    // 若当前切片内多个精选标签都非本秒首次出现，则仅高亮置信度最高的那 1 个
    expect(
      findActiveCuratedTagCode(curated, {
        chunkIndex: 6,
        startSec: 40,
        endSec: 45,
        tags: [
          { tagCode: 'omw.1002.n', tagName: '筋肉', confidence: 0.82 },
          { tagCode: 'omw.1001.n', tagName: '按摩', confidence: 0.91 }
        ]
      })
    ).toBe('omw.1001.n')

    // 未精确命中切片时返回 null
    expect(findActiveCuratedTagCode(curated, null)).toBeNull()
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
      // Subtitle bar defaults to 1-line expanded so subtitles are visible immediately
      expect(subtitleBar.getAttribute('data-expanded-lines')).toBe('1')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('这是第二段')

      // Cycling subtitle bar toggle: 1 (single) -> 2 (double) -> 0 (hidden) -> 1 (single)
      fireEvent.click(screen.getByTestId('video-follow-subtitle-toggle'))
      expect(subtitleBar.getAttribute('data-expanded-lines')).toBe('2')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('这是第二段')
      fireEvent.click(screen.getByTestId('video-follow-subtitle-toggle'))
      expect(subtitleBar.getAttribute('data-expanded-lines')).toBe('0')
      expect(screen.queryByTestId('video-follow-subtitle-text')).toBeNull()
      fireEvent.click(screen.getByTestId('video-follow-subtitle-toggle'))
      expect(subtitleBar.getAttribute('data-expanded-lines')).toBe('1')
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
      const { container, rerender } = render(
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

      // 4. 片头前（t=0）与片尾后（t=120）：「按时间」分别高亮首项「钢琴」与末项「舞台」，「精选」均 0 高亮
      fireEvent.click(screen.getByTestId('video-timeline-tab-timeline'))
      rerender(
        <FilePreview
          filePath="D:\\videos\\gap-highlight.mp4"
          fileName="gap-highlight.mp4"
          extension=".mp4"
          currentTime={0}
          isPrivate={false}
        />
      )
      const leadInActive = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(leadInActive).toHaveLength(1)
      expect(leadInActive[0].textContent).toContain('钢琴')

      rerender(
        <FilePreview
          filePath="D:\\videos\\gap-highlight.mp4"
          fileName="gap-highlight.mp4"
          extension=".mp4"
          currentTime={120}
          isPrivate={false}
        />
      )
      const tailActive = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(tailActive).toHaveLength(1)
      expect(tailActive[0].textContent).toContain('舞台')

      fireEvent.click(screen.getByTestId('video-timeline-tab-curated'))
      expect(timelineEl.querySelectorAll('button[data-active="true"]')).toHaveLength(0)
    } finally {
      playSpy.mockRestore()
    }
  })

  it('highlights strictly 1 curated tag when a slice matches multiple curated tags and honors user-clicked curated tag', async () => {
    ;(window as any).electronAPI.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'omw.1001.n',
        tagName: '按摩',
        viaParentCode: null,
        frequency: 2,
        episodeCount: 2,
        maxConfidence: 0.95,
        firstStartSec: 0,
        timestamps: [
          { chunkIndex: 0, startSec: 0, endSec: 6, confidence: 0.95 },
          { chunkIndex: 4, startSec: 24, endSec: 28, confidence: 0.92 }
        ]
      },
      {
        tagCode: 'omw.1002.n',
        tagName: '筋肉',
        viaParentCode: null,
        frequency: 2,
        episodeCount: 2,
        maxConfidence: 0.88,
        firstStartSec: 24,
        timestamps: [{ chunkIndex: 4, startSec: 24, endSec: 28, confidence: 0.85 }]
      }
    ])

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\curated-single.mp4"
          fileName="curated-single.mp4"
          extension=".mp4"
          currentTime={25}
          isPrivate={false}
        />
      )

      const timelineEl = await screen.findByTestId('video-chunk-tag-timeline')
      fireEvent.click(screen.getByTestId('video-timeline-tab-curated'))

      // t=25 同时命中「按摩」(00:00) 与「筋肉」(00:24)，仅高亮 1 项且优先本秒「筋肉」
      const activeCurated = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(activeCurated).toHaveLength(1)
      expect(activeCurated[0].textContent).toContain('筋肉')

      // 连续点击「按摩」：首次跳 0s 高亮「按摩」，第二次跳 24s 仍优先高亮用户点击的「按摩」且仅高亮 1 项
      const massageBtn = screen.getByText('按摩').closest('button') as HTMLButtonElement
      const videoEl = container.querySelector('video') as HTMLVideoElement
      fireEvent.click(massageBtn)
      expect(videoEl.currentTime).toBe(0)
      let clickedActive = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(clickedActive).toHaveLength(1)
      expect(clickedActive[0].textContent).toContain('按摩')

      fireEvent.click(massageBtn)
      expect(videoEl.currentTime).toBe(24)
      clickedActive = timelineEl.querySelectorAll('button[data-active="true"]')
      expect(clickedActive).toHaveLength(1)
      expect(clickedActive[0].textContent).toContain('按摩')
    } finally {
      playSpy.mockRestore()
    }
  })

  it('renders grouped structured slice metadata (mood/camera/tags), removes outer frame on 内容时间轴, and renames 影音时间轴 to 内容时间轴', async () => {
    ;(window as any).electronAPI.getVideoStage3SummaryByFilePath = vi.fn().mockResolvedValue({
      hasEffectiveAudio: true,
      segments: [
        {
          startSec: 0,
          endSec: 60,
          summary: '傍晚室内咖啡馆，两人靠窗交谈',
          speechText: '今天天气真不错',
          bgmDescription: '轻柔爵士钢琴配乐，伴有咖啡机蒸汽环境音',
          moodTags: ['温馨', '放松'],
          cameraMovement: ['中景', '缓慢推进'],
          spokenKeywords: ['咖啡馆', '天气']
        }
      ]
    })

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      render(
        <FilePreview
          filePath="D:\\videos\\cafe.mp4"
          fileName="cafe.mp4"
          extension=".mp4"
          currentTime={10}
          isPrivate={false}
        />
      )

      // 标签时间轴更名生效
      const tagTimeline = await screen.findByTestId('video-chunk-tag-timeline')
      expect(tagTimeline.textContent).toContain('标签时间轴')
      expect(tagTimeline.textContent).not.toContain('画面时间轴')

      // 内容时间轴更名生效且去掉外框（无 bg-muted/40 / border-border/50 卡片框）
      const avBox = await screen.findByTestId('preview-multimodal-box')
      expect(avBox.getAttribute('data-av-timeline')).toBe('true')
      expect(avBox.textContent).toContain('内容时间轴')
      expect(avBox.textContent).not.toContain('影音时间轴')
      expect(avBox.className).not.toContain('bg-muted/40')
      expect(avBox.className).not.toContain('border-border/50')

      // 展示按类别分色聚合的结构化字段：音乐/环境、氛围、运镜、标签（每类仅显示一次前缀，无冗余重复）
      expect(screen.getByTestId('av-timeline-segment-bgm').textContent).toContain(
        '轻柔爵士钢琴配乐'
      )
      const moodGroup = screen.getAllByTestId('av-timeline-segment-mood')
      expect(moodGroup).toHaveLength(1)
      expect(moodGroup[0].textContent).toBe('氛围：温馨、放松')
      const cameraGroup = screen.getAllByTestId('av-timeline-segment-camera')
      expect(cameraGroup).toHaveLength(1)
      expect(cameraGroup[0].textContent).toBe('运镜：中景、缓慢推进')
      const keywordGroup = screen.getAllByTestId('av-timeline-segment-keyword')
      expect(keywordGroup).toHaveLength(1)
      expect(keywordGroup[0].textContent).toBe('标签：咖啡馆、天气')
    } finally {
      playSpy.mockRestore()
    }
  })

  it('switches between tabbed and simultaneous timelines based on container space', async () => {
    // 纯函数判定覆盖宽/窄/高/矮边界
    expect(
      shouldUseTabbedVideoTimelines({
        hasTagTimeline: true,
        hasAvTimeline: true,
        isSideBySide: true,
        containerWidth: 1000,
        containerHeight: 720
      })
    ).toBe(false)
    expect(
      shouldUseTabbedVideoTimelines({
        hasTagTimeline: true,
        hasAvTimeline: true,
        isSideBySide: true,
        containerWidth: 820,
        containerHeight: 420
      })
    ).toBe(true)
    expect(
      shouldUseTabbedVideoTimelines({
        hasTagTimeline: true,
        hasAvTimeline: true,
        isSideBySide: false,
        containerWidth: 360,
        containerHeight: 560
      })
    ).toBe(true)
    expect(
      shouldUseTabbedVideoTimelines({
        hasTagTimeline: false,
        hasAvTimeline: true,
        isSideBySide: false,
        containerWidth: 360,
        containerHeight: 400
      })
    ).toBe(false)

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
          filePath="D:\\videos\\adaptive.mp4"
          fileName="adaptive.mp4"
          extension=".mp4"
          currentTime={45}
          isPrivate={false}
        />
      )

      await waitFor(() => {
        expect(screen.getByTestId('video-chunk-tag-timeline')).toBeTruthy()
        expect(screen.getByTestId('preview-multimodal-box')).toBeTruthy()
      })

      // 紧凑空间 (360 x 520) -> 切为 Tab 模式，默认展示影音时间轴、隐藏标签时间轴
      act(() => {
        roCallback?.(
          [{ contentRect: { width: 360, height: 520 } as DOMRectReadOnly } as ResizeObserverEntry],
          {} as ResizeObserver
        )
      })

      await waitFor(() => {
        expect(screen.getByTestId('video-side-panel').getAttribute('data-timeline-layout')).toBe(
          'tabs'
        )
      })
      expect(screen.getByTestId('video-timelines-tab-bar')).toBeTruthy()
      expect(screen.getByTestId('video-chunk-tag-timeline').classList.contains('hidden')).toBe(true)
      expect(screen.getByTestId('preview-multimodal-box').classList.contains('hidden')).toBe(false)

      // 点击「标签时间轴」Tab -> 切换展示
      fireEvent.click(screen.getByTestId('video-timelines-tab-tags'))
      expect(screen.getByTestId('video-chunk-tag-timeline').classList.contains('hidden')).toBe(
        false
      )
      expect(screen.getByTestId('preview-multimodal-box').classList.contains('hidden')).toBe(true)

      // 扩大至宽敞空间 (1100 x 720) -> 恢复双时间轴同显
      act(() => {
        roCallback?.(
          [
            {
              contentRect: { width: 1100, height: 720 } as DOMRectReadOnly
            } as ResizeObserverEntry
          ],
          {} as ResizeObserver
        )
      })

      await waitFor(() => {
        expect(screen.getByTestId('video-side-panel').getAttribute('data-timeline-layout')).toBe(
          'stacked'
        )
      })
      expect(screen.queryByTestId('video-timelines-tab-bar')).toBeNull()
      expect(screen.getByTestId('video-chunk-tag-timeline').classList.contains('hidden')).toBe(
        false
      )
      expect(screen.getByTestId('preview-multimodal-box').classList.contains('hidden')).toBe(false)
    } finally {
      window.ResizeObserver = originalRO
      playSpy.mockRestore()
    }
  })

  it('filters negative placeholder filler in speechText and bgmDescription while preserving real audio descriptions', () => {
    expect(sanitizeStage3AudioField('(无清晰对话,主要为女性喘息和呻吟声)')).toBe('')
    expect(sanitizeStage3AudioField('无背景音乐,主要是环境音,包括女性急促的呼吸声和呻吟声。')).toBe(
      ''
    )
    expect(sanitizeStage3AudioField('无明显配乐')).toBe('')
    expect(sanitizeStage3AudioField('暂无')).toBe('')
    expect(sanitizeStage3AudioField('轻柔爵士钢琴配乐，伴有窗外雨声')).toBe(
      '轻柔爵士钢琴配乐，伴有窗外雨声'
    )
    expect(sanitizeStage3AudioField('今天天气真不错')).toBe('今天天气真不错')
  })

  it('switches single-line display between slice description and padded timed speechCues without flashing', () => {
    const seg: Stage3TimelineSegment = {
      startSec: 0,
      endSec: 60,
      summary: '室内人物对话全景镜头',
      speechText: '你好 快走 马上到',
      speechCues: [
        { startSec: 5.0, endSec: 6.0, text: '你好' },
        { startSec: 12.0, endSec: 12.4, text: '快走' },
        { startSec: 20.0, endSec: 21.0, text: '第一句连说' },
        { startSec: 21.2, endSec: 22.0, text: '第二句紧接' }
      ]
    }

    // 字幕前：精确显示切片描述
    expect(resolveFollowSubtitleDisplay(seg, 2.0, true)).toEqual({
      mode: 'summary',
      text: '室内人物对话全景镜头',
      timestampSec: 0,
      cueIndex: -1
    })

    // 字幕提前余量 (5.0 - 0.35 = 4.65)：4.7s 提前切入字幕
    expect(resolveFollowSubtitleDisplay(seg, 4.7, true)).toEqual({
      mode: 'subtitle',
      text: '你好',
      timestampSec: 5.0,
      cueIndex: 0
    })

    // 字幕结束后延余量 (6.0 + 0.85 = 6.85)：6.7s 仍稳定停留
    expect(resolveFollowSubtitleDisplay(seg, 6.7, true)).toEqual({
      mode: 'subtitle',
      text: '你好',
      timestampSec: 5.0,
      cueIndex: 0
    })

    // 字幕时间与余量过去后：自动回显切片描述
    expect(resolveFollowSubtitleDisplay(seg, 7.2, true)).toEqual({
      mode: 'summary',
      text: '室内人物对话全景镜头',
      timestampSec: 0,
      cueIndex: -1
    })

    // 极短快语 (12.0..12.4，仅 0.4s)：最小驻留 1.6s (11.65..13.25)，避免一闪而过
    expect(resolveFollowSubtitleDisplay(seg, 13.1, true)).toEqual({
      mode: 'subtitle',
      text: '快走',
      timestampSec: 12.0,
      cueIndex: 1
    })
    expect(resolveFollowSubtitleDisplay(seg, 13.4, true)?.mode).toBe('summary')

    // 紧邻双句 (20.0..21.0 与 21.2..22.0)：在 21.2s 无缝交接，不吞噬下一句
    expect(resolveFollowSubtitleDisplay(seg, 21.1, true)?.text).toBe('第一句连说')
    expect(resolveFollowSubtitleDisplay(seg, 21.25, true)?.text).toBe('第二句紧接')
  })

  it('bridges short inter-cue and trailing gaps so slice description never flashes briefly between utterances', () => {
    const seg: Stage3TimelineSegment = {
      startSec: 0,
      endSec: 60,
      summary: '会议室讨论全景',
      speechCues: [
        // 首句 5.0..6.0 -> 4.65..6.85；次句 8.5..9.5 -> 8.15..10.35；中间空档仅 1.3s (< 2.5s)，应桥接不闪回描述
        { startSec: 5.0, endSec: 6.0, text: '先看第一页' },
        { startSec: 8.5, endSec: 9.5, text: '再看第二页' },
        // 第三句 14.0..15.0 -> 13.65..15.85；与次句空档 3.3s (>= 2.5s)，足够阅读，应切回切片描述
        { startSec: 14.0, endSec: 15.0, text: '最后总结一下' },
        // 尾句 57.0..58.0 -> 56.65..58.85；距切片结束仅 1.15s (< 2.5s)，应保持到切片结束不闪回描述
        { startSec: 57.0, endSec: 58.0, text: '散会' }
      ]
    }

    // 短间隔 1.3s 内 (t=7.5s)：保持上一句字幕，不闪回切片描述
    expect(resolveFollowSubtitleDisplay(seg, 7.5, true)).toEqual({
      mode: 'subtitle',
      text: '先看第一页',
      timestampSec: 5.0,
      cueIndex: 0
    })
    // 到达次句提前切入点 (8.15s) 后：平滑切入次句字幕
    expect(resolveFollowSubtitleDisplay(seg, 8.2, true)).toEqual({
      mode: 'subtitle',
      text: '再看第二页',
      timestampSec: 8.5,
      cueIndex: 1
    })

    // 足够长间隔 3.3s 内 (t=11.5s)：稳定切回切片描述
    expect(resolveFollowSubtitleDisplay(seg, 11.5, true)).toEqual({
      mode: 'summary',
      text: '会议室讨论全景',
      timestampSec: 0,
      cueIndex: -1
    })

    // 切片尾部短空档 1.15s 内 (t=59.5s)：保持尾句字幕直至切片结束
    expect(resolveFollowSubtitleDisplay(seg, 59.5, true)).toEqual({
      mode: 'subtitle',
      text: '散会',
      timestampSec: 57.0,
      cueIndex: 3
    })
  })

  it('updates FilePreview follow subtitle bar live between summary and timed speechCues and jumps on cue click', async () => {
    ;(window as any).electronAPI.getVideoStage3SummaryByFilePath = vi.fn().mockResolvedValue({
      hasEffectiveAudio: true,
      segments: [
        {
          startSec: 0,
          endSec: 60,
          summary: '海边日落航拍镜头',
          speechText: '欢迎来到这里 晚霞真美',
          speechCues: [
            { startSec: 10, endSec: 12, text: '欢迎来到这里' },
            { startSec: 25, endSec: 27, text: '晚霞真美' }
          ]
        }
      ]
    })

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\timed-sub.mp4"
          fileName="timed-sub.mp4"
          extension=".mp4"
          currentTime={2}
          isPrivate={false}
        />
      )

      await waitFor(() => {
        expect(screen.getByTestId('video-follow-subtitle-bar')).toBeTruthy()
      })

      // t=2s（无字幕时段）：显示当前切片描述
      expect(
        screen.getByTestId('video-follow-subtitle-bar').getAttribute('data-display-mode')
      ).toBe('summary')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain(
        '海边日落航拍镜头'
      )

      // 播入 t=10.5s：精确切换为第一条对话字幕
      const videoEl = container.querySelector('video') as HTMLVideoElement
      expect(videoEl).toBeTruthy()
      act(() => {
        videoEl.currentTime = 10.5
        fireEvent(videoEl, new Event('timeupdate'))
      })
      expect(
        screen.getByTestId('video-follow-subtitle-bar').getAttribute('data-display-mode')
      ).toBe('subtitle')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('欢迎来到这里')

      // 字幕时间（含后余量）过去后 t=15s：自动回显切片描述
      act(() => {
        videoEl.currentTime = 15
        fireEvent(videoEl, new Event('timeupdate'))
      })
      expect(
        screen.getByTestId('video-follow-subtitle-bar').getAttribute('data-display-mode')
      ).toBe('summary')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain(
        '海边日落航拍镜头'
      )

      // 点击内容时间轴中的第二条语音 cue，精准跳转至 25s 并立即显示该句字幕
      fireEvent.click(screen.getByTestId('av-timeline-cue-0-1'))
      expect(videoEl.currentTime).toBe(25)
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('晚霞真美')
    } finally {
      playSpy.mockRestore()
    }
  })

  it('displays bilingual translated + original subtitles with toggle in follow bar and cue list', async () => {
    const seg = {
      startSec: 0,
      endSec: 60,
      summary: '讲者在舞台上做产品演讲',
      speechText: '大家好 欢迎来到发布会',
      speechCues: [
        {
          startSec: 5,
          endSec: 7.5,
          text: '大家好',
          originalText: 'Hello everyone',
          sourceLanguage: 'en'
        },
        {
          startSec: 20,
          endSec: 23,
          text: '欢迎来到发布会',
          originalText: 'Welcome to the keynote',
          sourceLanguage: 'en'
        }
      ]
    }

    // resolveFollowSubtitleDisplay 透传 originalText
    expect(resolveFollowSubtitleDisplay(seg, 6, true)).toEqual({
      mode: 'subtitle',
      text: '大家好',
      originalText: 'Hello everyone',
      timestampSec: 5,
      cueIndex: 0
    })
    ;(window as any).electronAPI.getVideoStage3SummaryByFilePath = vi.fn().mockResolvedValue({
      hasEffectiveAudio: true,
      segments: [seg]
    })

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      render(
        <FilePreview
          filePath="D:\\videos\\bilingual-sub.mp4"
          fileName="bilingual-sub.mp4"
          extension=".mp4"
          currentTime={6}
          isPrivate={false}
        />
      )

      await waitFor(() => {
        expect(screen.getByTestId('video-follow-subtitle-bar')).toBeTruthy()
      })

      // 默认开启双语对照：跟随条显示译文 + 原文，双语按钮激活
      const bilingualBtn = screen.getByTestId('video-follow-subtitle-bilingual-toggle')
      expect(bilingualBtn.getAttribute('data-bilingual-active')).toBe('true')
      expect(screen.getByTestId('video-follow-subtitle-text').textContent).toContain('大家好')
      expect(screen.getByTestId('video-follow-subtitle-original').textContent).toContain(
        'Hello everyone'
      )

      // 切换为双行模式时译文与原文分两行显示
      fireEvent.click(screen.getByTestId('video-follow-subtitle-toggle'))
      expect(
        screen.getByTestId('video-follow-subtitle-bar').getAttribute('data-expanded-lines')
      ).toBe('2')
      expect(screen.getByTestId('video-follow-subtitle-original').textContent).toBe(
        'Hello everyone'
      )

      // 点击「双语」按钮关闭双语对照后隐藏原文，再次点击恢复
      fireEvent.click(bilingualBtn)
      expect(bilingualBtn.getAttribute('data-bilingual-active')).toBe('false')
      expect(screen.queryByTestId('video-follow-subtitle-original')).toBeNull()

      fireEvent.click(bilingualBtn)
      expect(bilingualBtn.getAttribute('data-bilingual-active')).toBe('true')
      expect(screen.getByTestId('video-follow-subtitle-original').textContent).toBe(
        'Hello everyone'
      )

      // 内容时间轴内的语音列表同步展示原文字幕对照
      expect(screen.getByTestId('av-timeline-cue-original-0-0').textContent).toBe('Hello everyone')
      expect(screen.getByTestId('av-timeline-cue-original-0-1').textContent).toBe(
        'Welcome to the keynote'
      )
    } finally {
      playSpy.mockRestore()
    }
  })
})
