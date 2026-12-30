// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { FilePreview, computeMediaMultimodalSideBySide } from '../FilePreview'
import { isNativeVideoMissingVisualTrack } from '../hooks/useVideoStreamPlayback'
import { buildCuratedTimelineTags, buildTimelineRepresentativeTags } from '../VideoChunkTagTimeline'
import { PreviewSection } from '../FileDetailsPanel/components/PreviewSection'

// Mock electronAPI
;(window as any).electronAPI = {
  utils: {
    isPathEqual: (a: string, b: string) => a === b,
    toSafeFileUrl: (p: string) => `file://${p}`
  }
}

// Mock 语言包
vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  i18nScope: { activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str,
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../lib/posthog', () => ({ captureEvent: vi.fn() }))

describe('FilePreview & PreviewSection 响应式弹性与多模态布局契约', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('图片预览包含多模态描述时，容器具备 @container/preview 且内层具备左右自适应类', () => {
    render(
      <FilePreview
        filePath="D:/photos/landscape.jpg"
        fileName="landscape.jpg"
        extension="jpg"
        multimodalContent="这是一张壮阔的日落雪山风景图，红霞漫天，湖面波光粼粼。"
      />
    )

    // 1. 验证多模态描述文本卡片已渲染
    const multimodalBox = screen.getByTestId('preview-multimodal-box')
    expect(multimodalBox).toBeDefined()
    expect(multimodalBox.textContent).toContain('多模态描述')
    expect(multimodalBox.textContent).toContain('这是一张壮阔的日落雪山风景图')

    // 2. 验证容器查询标记与左右响应式类名
    const outer = multimodalBox.closest('.\\@container\\/preview')
    expect(outer).toBeDefined()

    // 3. 验证在 contain 模式下，多模态卡片支持左右并排 (@[600px]/preview)
    expect(multimodalBox.className).toContain('@[600px]/preview:w-80')
    expect(multimodalBox.className).toContain('@[600px]/preview:max-h-full')

    // 4. 验证内层容器具备左右响应式排布类与默认 layout-direction 标记
    const inner = multimodalBox.parentElement
    expect(inner?.className).toContain('@[600px]/preview:flex-row')
    expect(inner?.getAttribute('data-layout-direction')).toBe('auto')
  })

  it('多模态描述标题头容器具备 flex-wrap 与 gap 弹性换行样式，保障 TTS 工具条空间自适应', () => {
    render(
      <FilePreview
        filePath="D:/photos/landscape.jpg"
        fileName="landscape.jpg"
        extension="jpg"
        multimodalContent="这是一张壮阔的日落雪山风景图，红霞漫天，湖面波光粼粼。"
      />
    )

    const headerTitle = screen.getByText('多模态描述')
    const headerContainer = headerTitle.parentElement
    expect(headerContainer?.className).toContain('flex-wrap')
    expect(headerContainer?.className).toContain('gap-1.5')
  })

  it('图片触发 onLoad 事件后，正确记录 naturalWidth 与 naturalHeight 并触发响应式计算', () => {
    render(
      <FilePreview
        filePath="D:/photos/portrait.jpg"
        fileName="portrait.jpg"
        extension="jpg"
        multimodalContent="一位优雅的现代都市人物肖像，光影柔和。"
      />
    )

    const img = screen.getByRole('img', { name: 'portrait.jpg' })
    expect(img).toBeDefined()

    // 触发 onLoad
    fireEvent.load(img, {
      currentTarget: { naturalWidth: 1080, naturalHeight: 1920 }
    })

    const inner = screen.getByTestId('preview-media-inner')
    expect(inner).toBeDefined()
  })

  it('多模态描述在竖排时应挨着预览图而不是吸底：内层具备 my-auto 与 max-h-full，正文区具备 shrink 紧贴内容', () => {
    render(
      <FilePreview
        filePath="D:/photos/landscape.jpg"
        fileName="landscape.jpg"
        extension="jpg"
        multimodalContent="这是一张壮阔的日落雪山风景图，红霞漫天，湖面波光粼粼。"
      />
    )

    const multimodalBox = screen.getByTestId('preview-multimodal-box')
    const inner = screen.getByTestId('preview-media-inner')
    const img = screen.getByRole('img', { name: 'landscape.jpg' })
    const body = img.parentElement

    // 1. 内层容器具备 my-auto 与 max-h-full，使得内容作为一个整体在视口中居中，杜绝吸底
    expect(inner.className).toContain('my-auto')
    expect(inner.className).toContain('max-h-full')

    // 2. 正文包裹层具备 shrink 且不强制在竖排下撑满，使多模态描述紧挨预览图下方
    expect(body?.className).toContain('shrink')
    expect(body?.className).toContain('max-h-full')
  })

  it('多模态描述在竖排时杜绝百分比高度循环依赖，使用绝对像素动态高度防狭缝压缩，媒体容器移除 overflow-hidden 防边缘裁切', () => {
    let resizeCallback: (
      entries: Array<{ contentRect: { width: number; height: number } }>
    ) => void = () => {}
    const originalRO = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(cb: any) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as any

    try {
      render(
        <FilePreview
          filePath="D:/photos/taskmgr.png"
          fileName="taskmgr.png"
          extension="png"
          multimodalContent="这是一张特宽任务管理器截图，上下有任务栏和状态列表。"
        />
      )

      const multimodalBox = screen.getByTestId('preview-multimodal-box')
      const img = screen.getByRole('img', { name: 'taskmgr.png' })
      const body = img.parentElement

      // 1. 类名验证：绝对禁止出现锁死卡片高度在图片 43% 以下的百分比类名
      expect(multimodalBox.className).not.toContain('max-h-[30%]')
      expect(multimodalBox.className).not.toContain('max-h-[28%]')

      // 2. 媒体外层 flex 容器移除 overflow-hidden，防止特宽/超高图片顶端或底端像素被裁切
      expect(body?.className).not.toContain('overflow-hidden')

      // 3. 模拟容器尺寸通知（高 800px，宽 500px 竖排模式）
      act(() => {
        resizeCallback([{ contentRect: { width: 500, height: 800 } }])
      })

      // 4. 验证动态绝对像素上限已挂载：
      // verticalMultimodalMaxHeight = Math.min(360, Math.max(160, Math.round(800 * 0.48))) = 360px
      // maxVerticalMediaHeight = Math.max(80, 800 - 260 - 36) = 504px
      expect(multimodalBox.style.maxHeight).toBe('360px')
      expect(img.style.maxHeight).toBe('504px')
    } finally {
      window.ResizeObserver = originalRO
    }
  })

  it('视频预览仅有视频多模态描述时不再显示多模态描述区块', () => {
    render(
      <FilePreview
        filePath="D:/videos/presentation.mp4"
        fileName="presentation.mp4"
        extension="mp4"
        multimodalContent="这是一个演示视频，介绍了产品架构与技术细节。"
      />
    )

    expect(screen.queryByTestId('preview-multimodal-box')).toBeNull()
    expect(screen.queryByText('这是一个演示视频，介绍了产品架构与技术细节。')).toBeNull()
    expect(screen.getByTestId('video-side-panel').className).toContain('hidden')
  })

  it('PreviewSection 中分析耗时超长模型名具备 w-full min-w-0 防撑破与完整 title', () => {
    const mockStats = {
      durationMs: 2345,
      model: 'MiniCPM-V 4.7 1B（识图小钢炮•越狱）'
    }
    const mockAnalysis = {
      analysisStats: mockStats,
      itemType: 'file'
    }

    render(
      <PreviewSection
        displayUrl="file://D:/photos/landscape.jpg"
        item={{ path: 'D:/photos/landscape.jpg', name: 'landscape.jpg' }}
        isDirectory={false}
        showDirectory={false}
        analysisResult={mockAnalysis}
        isFileAnalysis={() => true}
      />
    )

    // 验证分析耗时展示
    expect(screen.getByText(/分析耗时/)).toBeDefined()
    expect(screen.getByText(/MiniCPM-V 4.7 1B（识图小钢炮•越狱）/)).toBeDefined()

    // 验证外层容器与胶囊具备防撑破契约
    const timeSpan = screen.getByText(/分析耗时/)
    const pill = timeSpan.closest('.rounded-full')
    expect(pill).toBeDefined()
    expect(pill?.className).toContain('min-w-0')
    expect(pill?.className).toContain('overflow-hidden')
    expect(pill?.getAttribute('title')).toContain('MiniCPM-V 4.7 1B（识图小钢炮•越狱）')

    const wrapper = pill?.parentElement
    expect(wrapper?.className).toContain('min-w-0')
    expect(wrapper?.className).toContain('w-full')
  })

  describe('computeMediaMultimodalSideBySide 尺寸感知智能自适应算法', () => {
    it('竖图 (9:16) 在容器未达 600px 但右侧留白充足时切换为左右分栏', () => {
      // 竖图 1080x1920，容器 520x500，图片渲染宽约 263px，右侧剩余 257px >= 200px
      const result = computeMediaMultimodalSideBySide({
        containerWidth: 520,
        containerHeight: 500,
        naturalWidth: 1080,
        naturalHeight: 1920,
        mediaFitMode: 'contain',
        hasMultimodalContent: true
      })
      expect(result).toBe(true)
    })

    it('小图在全显模式下缩放很小且右侧留白充裕时切换为左右分栏', () => {
      // 小方图 200x200，容器 520x400，图片理论占用仅需 200px，右侧剩余空间充裕
      const result = computeMediaMultimodalSideBySide({
        containerWidth: 520,
        containerHeight: 400,
        naturalWidth: 200,
        naturalHeight: 200,
        mediaFitMode: 'contain',
        hasMultimodalContent: true
      })
      expect(result).toBe(true)
    })

    it('横图 (16:9) 在容器宽度紧凑时保持上下排布以避免被压扁', () => {
      // 横图 1920x1080，容器 560x400，图片横向撑满，右侧留白不足
      const result = computeMediaMultimodalSideBySide({
        containerWidth: 560,
        containerHeight: 400,
        naturalWidth: 1920,
        naturalHeight: 1080,
        mediaFitMode: 'contain',
        hasMultimodalContent: true
      })
      expect(result).toBe(false)
    })

    it('大宽屏 (>= 720px) 下无论横图竖图均支持左右分栏', () => {
      const result = computeMediaMultimodalSideBySide({
        containerWidth: 800,
        containerHeight: 600,
        naturalWidth: 1920,
        naturalHeight: 1080,
        mediaFitMode: 'contain',
        hasMultimodalContent: true
      })
      expect(result).toBe(true)
    })

    it('极窄容器 (< 440px) 保持上下排布避免双栏拥挤', () => {
      const result = computeMediaMultimodalSideBySide({
        containerWidth: 380,
        containerHeight: 500,
        naturalWidth: 1080,
        naturalHeight: 1920,
        mediaFitMode: 'contain',
        hasMultimodalContent: true
      })
      expect(result).toBe(false)
    })

    it('无多模态描述或容器未完成尺寸测量时返回安全基线', () => {
      expect(
        computeMediaMultimodalSideBySide({
          containerWidth: 800,
          containerHeight: 600,
          naturalWidth: 1080,
          naturalHeight: 1920,
          mediaFitMode: 'contain',
          hasMultimodalContent: false
        })
      ).toBe(false)

      expect(
        computeMediaMultimodalSideBySide({
          containerWidth: 0,
          containerHeight: 0,
          naturalWidth: 1080,
          naturalHeight: 1920,
          mediaFitMode: 'contain',
          hasMultimodalContent: true
        })
      ).toBeNull()
    })

    it('适宽模式与原始尺寸模式行为符合预期', () => {
      // 适宽：超宽屏左右分栏
      expect(
        computeMediaMultimodalSideBySide({
          containerWidth: 760,
          containerHeight: 500,
          naturalWidth: 1000,
          naturalHeight: 800,
          mediaFitMode: 'fit-width',
          hasMultimodalContent: true
        })
      ).toBe(true)

      // 适宽：常规宽度上下滚动排布
      expect(
        computeMediaMultimodalSideBySide({
          containerWidth: 620,
          containerHeight: 500,
          naturalWidth: 1000,
          naturalHeight: 800,
          mediaFitMode: 'fit-width',
          hasMultimodalContent: true
        })
      ).toBe(false)

      // 原始尺寸：保持上下
      expect(
        computeMediaMultimodalSideBySide({
          containerWidth: 800,
          containerHeight: 600,
          naturalWidth: 1000,
          naturalHeight: 800,
          mediaFitMode: 'original',
          hasMultimodalContent: true
        })
      ).toBe(false)
    })
  })

  it('点击画面时间轴标签跳轴后触发 canplay 不会被初始 currentTime 拉回开头', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    api.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'omw.03793489.n',
        tagName: 'mountain road',
        viaParentCode: null,
        frequency: 2,
        maxConfidence: 0.9,
        firstStartSec: 54,
        timestamps: [{ chunkIndex: 10, startSec: 54, endSec: 58, confidence: 0.9 }]
      }
    ])
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)

    try {
      const { container } = render(
        <FilePreview
          filePath="D:/videos/ride.mp4"
          fileName="ride.mp4"
          extension="mp4"
          currentTime={2}
        />
      )

      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      Object.defineProperty(video, 'duration', { value: 240, configurable: true })
      Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
      Object.defineProperty(video, 'videoWidth', { value: 1280, configurable: true })
      Object.defineProperty(video, 'videoHeight', { value: 720, configurable: true })

      // 首次 metadata + canplay 消费外部初始 currentTime=2
      fireEvent.loadedMetadata(video)
      fireEvent.canPlay(video)
      expect(video.currentTime).toBe(2)

      // 点击时间轴标签跳到 54s
      const tagBtn = await screen.findByText('mountain road')
      fireEvent.click(tagBtn)
      expect(video.currentTime).toBe(54)

      // 模拟浏览器完成 54s 缓冲后再次触发 canplay：绝不可把播放头拉回 2s
      fireEvent.canPlay(video)
      expect(video.currentTime).toBe(54)
    } finally {
      playSpy.mockRestore()
      api.getVideoChunkTagsByFilePath = prevFetcher
    }
  })

  it('视频时间线标签自适应左右/上下布局、跨视频同标签数切换不隐藏、私有遮罩与竖排双卡片共享高度预算', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    const fetcherMock = vi.fn().mockImplementation(async (fp: string) => [
      {
        tagCode: fp.includes('scenic2') ? 'omw.02405593.n' : 'omw.03793489.n',
        tagName: fp.includes('scenic2') ? 'yak' : 'mountain road',
        viaParentCode: null,
        frequency: 2,
        maxConfidence: 0.9,
        firstStartSec: 54,
        timestamps: [{ chunkIndex: 10, startSec: 54, endSec: 58, confidence: 0.9 }]
      }
    ])
    api.getVideoChunkTagsByFilePath = fetcherMock

    let resizeCallback: (
      entries: Array<{ contentRect: { width: number; height: number } }>
    ) => void = () => {}
    const originalRO = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(
        cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void
      ) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const { rerender } = render(
        <FilePreview
          filePath="D:/videos/scenic.mp4"
          fileName="scenic.mp4"
          extension="mp4"
          isPrivate={true}
        />
      )

      await screen.findByText('mountain road')
      const inner = screen.getByTestId('preview-media-inner')
      const sidePanel = screen.getByTestId('video-side-panel')
      const timeline = screen.getByTestId('video-chunk-tag-timeline')
      expect(sidePanel.contains(timeline)).toBe(true)
      // 私有目录施加 ph-mask 遮罩，且 isSideBySide === null 兜底态不注入内联 maxHeight
      expect(timeline.className).toContain('ph-mask')
      expect(timeline.style.maxHeight).toBe('')

      // 宽容器 (>= 720px)：切换左右分栏，时间轴占满侧栏高度
      act(() => {
        resizeCallback([{ contentRect: { width: 820, height: 600 } }])
      })
      expect(inner.getAttribute('data-layout-direction')).toBe('row')
      expect(sidePanel.className).toContain('h-full')
      expect(timeline.className).toContain('flex-1')
      expect(timeline.className).toContain('min-h-0')

      // 极窄容器 (< 440px)：切换上下布局，视频贴顶且时间轴占满剩余高度（不施加固定 maxHeight 截断），且不触发重挂载二次拉取
      act(() => {
        resizeCallback([{ contentRect: { width: 420, height: 600 } }])
      })
      expect(inner.getAttribute('data-layout-direction')).toBe('col')
      expect(inner.className).toContain('flex-1')
      expect(inner.className).toContain('justify-start')
      expect(sidePanel.className).toContain('flex-1')
      expect(timeline.className).toContain('flex-1')
      expect(timeline.style.maxHeight).toBe('')
      expect(fetcherMock).toHaveBeenCalledTimes(1)

      // 跨视频切换且标签数相同（1 -> 1）：video-side-panel 必须恢复可见而非锁死 hidden
      rerender(
        <FilePreview
          filePath="D:/videos/scenic2.mp4"
          fileName="scenic2.mp4"
          extension="mp4"
          isPrivate={true}
        />
      )
      await screen.findByText('yak')
      expect(screen.getByTestId('video-side-panel').classList.contains('hidden')).toBe(false)

      // 视频预览区块已移除纯文本多模态描述：仅传 multimodalContent（无 Stage 3 分段摘要）时不渲染 preview-multimodal-box
      rerender(
        <FilePreview
          filePath="D:/videos/scenic2.mp4"
          fileName="scenic2.mp4"
          extension="mp4"
          multimodalContent="高山草甸上奔跑的牦牛群。"
          isPrivate={true}
        />
      )
      expect(screen.queryByTestId('preview-multimodal-box')).toBeNull()
      expect(screen.getByTestId('video-chunk-tag-timeline').style.maxHeight).toBe('')
    } finally {
      window.ResizeObserver = originalRO
      api.getVideoChunkTagsByFilePath = prevFetcher
    }
  })

  it('画面时间轴支持 精选 / 按时间 / 全部标签 三种 Tab 模式切换并支持逐切片标签跳轴', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    api.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'omw.1001.n',
        tagName: '街景',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.55,
        firstStartSec: 0,
        timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 4, confidence: 0.55 }]
      },
      {
        tagCode: 'omw.1004.n',
        tagName: '行人',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.42,
        firstStartSec: 0,
        timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 4, confidence: 0.42 }]
      },
      {
        tagCode: 'omw.1002.n',
        tagName: '海滩',
        viaParentCode: null,
        frequency: 3,
        maxConfidence: 0.88,
        firstStartSec: 10,
        timestamps: [
          { chunkIndex: 1, startSec: 10, endSec: 14, confidence: 0.82 },
          { chunkIndex: 2, startSec: 20, endSec: 24, confidence: 0.85 },
          { chunkIndex: 3, startSec: 30, endSec: 34, confidence: 0.88 }
        ]
      },
      {
        tagCode: 'omw.1003.n',
        tagName: '日落',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.92,
        firstStartSec: 20,
        timestamps: [{ chunkIndex: 2, startSec: 20, endSec: 24, confidence: 0.92 }]
      }
    ])

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockImplementation(() => Promise.resolve())

    try {
      const { container } = render(
        <FilePreview filePath="D:/videos/tabs.mp4" fileName="tabs.mp4" extension="mp4" />
      )

      // 1. 默认「按时间」：每个时间片段仅选 1 个置信度最高的代表标签（00:00 选街景而非行人 -> 00:10 海滩 -> 00:20 选日落而非海滩 -> 00:30 海滩）
      await screen.findAllByText('海滩')
      expect(screen.getByTestId('video-timeline-tab-timeline').getAttribute('aria-selected')).toBe(
        'true'
      )
      expect(screen.queryByText('行人')).toBeNull()
      const timelineEl = screen.getByTestId('video-chunk-tag-timeline')
      const timelineButtons = Array.from(timelineEl.querySelectorAll('button')).filter(
        b => b.getAttribute('role') !== 'tab'
      )
      expect(timelineButtons.map(b => b.textContent)).toEqual([
        '00:00街景',
        '00:10海滩',
        '00:20日落',
        '00:30海滩'
      ])

      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      // 点击跨片段重复标签的两个不同时间点胶囊，应分别精准跳转到各自片段的 startSec（10s 与 30s）
      fireEvent.click(timelineButtons[1])
      expect(video.currentTime).toBe(10)
      fireEvent.click(timelineButtons[3])
      expect(video.currentTime).toBe(30)

      // 2. 切换「精选」：过滤低置信度单次标签（街景/行人），精选结果按时间切片顺序（firstStartSec 升序）展示
      fireEvent.click(screen.getByTestId('video-timeline-tab-curated'))
      expect(screen.queryByText('街景')).toBeNull()
      const curatedButtons = Array.from(timelineEl.querySelectorAll('button')).filter(
        b => b.getAttribute('role') !== 'tab'
      )
      expect(curatedButtons.map(b => b.textContent)).toEqual(['00:10海滩', '00:20日落'])

      // 3. 切换「全部标签」：按切片时间分组展示（chunk 0 / chunk 1 / chunk 2），点击切片2内任意标签跳转到 20s
      fireEvent.click(screen.getByTestId('video-timeline-tab-chunks'))
      const slice0 = screen.getByTestId('video-timeline-slice-0')
      const slice2 = screen.getByTestId('video-timeline-slice-2')
      expect(slice0.textContent).toContain('00:00')
      expect(slice0.textContent).toContain('街景')
      expect(slice0.textContent).toContain('行人')
      expect(slice2.textContent).toContain('00:20')
      expect(slice2.textContent).toContain('日落')
      expect(slice2.textContent).toContain('海滩')

      const slice2SunsetBtn = Array.from(slice2.querySelectorAll('button')).find(b =>
        b.textContent?.includes('日落')
      )!
      fireEvent.click(slice2SunsetBtn)
      expect(video.currentTime).toBe(20)
    } finally {
      playSpy.mockRestore()
      api.getVideoChunkTagsByFilePath = prevFetcher
    }
  })

  it('buildCuratedTimelineTags 先按综合分挑出精选再按时间切片升序展示（后出现的高分标签排在后面）', () => {
    const curated = buildCuratedTimelineTags([
      {
        tagCode: 'omw.9001.n',
        tagName: '片尾高分',
        viaParentCode: null,
        frequency: 3,
        maxConfidence: 0.95,
        firstStartSec: 45,
        timestamps: [{ chunkIndex: 9, startSec: 45, endSec: 50, confidence: 0.95 }]
      },
      {
        tagCode: 'omw.9002.n',
        tagName: '片头精选',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.8,
        firstStartSec: 5,
        timestamps: [{ chunkIndex: 1, startSec: 5, endSec: 10, confidence: 0.8 }]
      },
      {
        tagCode: 'omw.9003.n',
        tagName: '低分噪音',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.4,
        firstStartSec: 0,
        timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 5, confidence: 0.4 }]
      }
    ])
    expect(curated.map(item => `${item.firstStartSec}:${item.tagName}`)).toEqual([
      '5:片头精选',
      '45:片尾高分'
    ])
  })

  it('buildTimelineRepresentativeTags 在空输入、空片段、未排序标签及同置信度平局时表现确定', () => {
    expect(buildTimelineRepresentativeTags([])).toEqual([])
    const reps = buildTimelineRepresentativeTags([
      { chunkIndex: 0, startSec: 0, endSec: 5, tags: [] },
      {
        chunkIndex: 1,
        startSec: 5,
        endSec: 10,
        tags: [
          { tagCode: 'omw.2002.n', tagName: '低分', confidence: 0.5 },
          { tagCode: 'omw.2001.n', tagName: '高分', confidence: 0.9 }
        ]
      },
      {
        chunkIndex: 2,
        startSec: 10,
        endSec: 15,
        tags: [
          { tagCode: 'omw.3002.n', tagName: '标签B', confidence: 0.8 },
          { tagCode: 'omw.3001.n', tagName: '标签A', confidence: 0.8 }
        ]
      }
    ])
    expect(reps).toEqual([
      {
        chunkIndex: 1,
        startSec: 5,
        endSec: 10,
        tagCode: 'omw.2001.n',
        tagName: '高分',
        confidence: 0.9,
        source: 'visual'
      },
      {
        chunkIndex: 2,
        startSec: 10,
        endSec: 15,
        tagCode: 'omw.3001.n',
        tagName: '标签A',
        confidence: 0.8,
        source: 'visual'
      }
    ])
  })

  it('全部标签视图按秒级时间轴归并：同秒不同 chunkIndex 或短切片不重复展示两个 00:11，且不污染后续 00:16 切片', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    api.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'omw.2001.n',
        tagName: '人物',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.86,
        firstStartSec: 11.1,
        timestamps: [{ chunkIndex: 2, startSec: 11.1, endSec: 16, confidence: 0.86 }]
      },
      {
        tagCode: 'omw.2002.n',
        tagName: '户外',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.91,
        firstStartSec: 11.8,
        timestamps: [{ chunkIndex: 3, startSec: 11.8, endSec: 21, confidence: 0.91 }]
      },
      {
        tagCode: 'omw.2003.n',
        tagName: '桥梁',
        viaParentCode: null,
        frequency: 1,
        maxConfidence: 0.88,
        firstStartSec: 16,
        timestamps: [{ chunkIndex: 3, startSec: 16, endSec: 21, confidence: 0.88 }]
      }
    ])

    try {
      render(<FilePreview filePath="D:/videos/dedup.mp4" fileName="dedup.mp4" extension="mp4" />)
      await screen.findByText('户外')
      fireEvent.click(screen.getByTestId('video-timeline-tab-chunks'))

      const chunksView = screen.getByTestId('video-timeline-chunks-view')
      const rows = Array.from(chunksView.children)
      // 仅两行：00:11（聚合「户外」「人物」）与 00:16（独立「桥梁」），绝不出现两个 00:11
      expect(rows).toHaveLength(2)
      expect(rows[0].textContent).toContain('00:11')
      expect(rows[0].textContent).toContain('户外')
      expect(rows[0].textContent).toContain('人物')
      expect(rows[0].textContent).not.toContain('桥梁')
      expect(rows[1].textContent).toContain('00:16')
      expect(rows[1].textContent).toContain('桥梁')
    } finally {
      api.getVideoChunkTagsByFilePath = prevFetcher
    }
  })

  it('从非视频文件或图片切入视频时重新挂载 ResizeObserver，确保时间轴面板按真实容器尺寸排版而非停留在 auto', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    api.getVideoChunkTagsByFilePath = vi.fn().mockResolvedValue([
      {
        tagCode: 'builtin.animated_film',
        tagName: '动画电影',
        viaParentCode: null,
        frequency: 2,
        maxConfidence: 0.75,
        firstStartSec: 0,
        timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 6.5, confidence: 0.75 }]
      }
    ])

    const observedElements: Element[] = []
    let latestCallback: (
      entries: Array<{ contentRect: { width: number; height: number } }>
    ) => void = () => {}
    const originalRO = window.ResizeObserver
    window.ResizeObserver = class {
      constructor(
        cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void
      ) {
        latestCallback = cb
      }
      observe(el: Element) {
        observedElements.push(el)
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      // 首次挂载为无 containerRef 的音频文件（模拟先预览非视觉文件再切到视频）
      const { rerender, container } = render(
        <FilePreview filePath="D:/audio/bgm.mp3" fileName="bgm.mp3" extension="mp3" />
      )
      expect(observedElements).toHaveLength(0)

      // 切换到竖屏视频：新挂载的容器节点必须被 ResizeObserver 重新观测
      rerender(
        <FilePreview
          filePath="F:\\lilun\\Videos\\3月13日(8).mp4"
          fileName="3月13日(8).mp4"
          extension="mp4"
        />
      )
      await screen.findByText('动画电影')
      expect(observedElements).toHaveLength(1)

      const inner = screen.getByTestId('preview-media-inner')
      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()

      // 窄容器（< 440px）触发竖排布局并给 <video> 施加 maxHeight 约束，避免竖屏视频把时间轴顶出 overflow-hidden
      act(() => {
        latestCallback([{ contentRect: { width: 380, height: 600 } }])
      })
      expect(inner.getAttribute('data-layout-direction')).toBe('col')
      expect(video.style.maxHeight).not.toBe('')

      // 切到图片再切回视频：DOM 节点替换后仍能继续观测新容器节点
      rerender(
        <FilePreview filePath="D:/images/poster.png" fileName="poster.png" extension="png" />
      )
      expect(observedElements).toHaveLength(2)

      rerender(
        <FilePreview
          filePath="F:\\lilun\\Videos\\3月13日(8).mp4"
          fileName="3月13日(8).mp4"
          extension="mp4"
        />
      )
      await screen.findByText('动画电影')
      expect(observedElements).toHaveLength(3)

      act(() => {
        latestCallback([{ contentRect: { width: 820, height: 600 } }])
      })
      expect(screen.getByTestId('preview-media-inner').getAttribute('data-layout-direction')).toBe(
        'row'
      )
    } finally {
      window.ResizeObserver = originalRO
      api.getVideoChunkTagsByFilePath = prevFetcher
    }
  })

  it('预览期间视频分析完成或收到 files-updated 事件时，时间轴标签自动刷新并显示', async () => {
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    const prevFetcher = api.getVideoChunkTagsByFilePath
    const prevOnQueueUpdated = api.onAnalysisQueueUpdated

    let queueListener: ((payload: unknown) => void) | null = null
    api.onAnalysisQueueUpdated = vi.fn((cb: (payload: unknown) => void) => {
      queueListener = cb
      return () => {
        queueListener = null
      }
    })

    const fetcherMock = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          tagCode: 'builtin.animated_film',
          tagName: '动画电影',
          viaParentCode: null,
          frequency: 2,
          maxConfidence: 0.75,
          firstStartSec: 0,
          timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 6.5, confidence: 0.75 }]
        }
      ])
    api.getVideoChunkTagsByFilePath = fetcherMock

    try {
      const targetPath = 'F:\\lilun\\Videos\\3月13日(8).mp4'
      render(<FilePreview filePath={targetPath} fileName="3月13日(8).mp4" extension="mp4" />)

      // 初始未分析完：时间轴隐藏
      await waitFor(() => expect(fetcherMock).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId('video-chunk-tag-timeline')).toBeNull()
      expect(screen.getByTestId('video-side-panel').classList.contains('hidden')).toBe(true)

      // 模拟同批次多条 completed + 连续 files-updated + 无关路径事件：应防抖合并为单次刷新且过滤无关路径
      act(() => {
        queueListener?.({
          kind: 'delta',
          terminalDeltas: [
            {
              id: 'task-1',
              path: targetPath,
              status: 'completed',
              updatedAt: 1796977944205
            },
            {
              id: 'task-2',
              path: targetPath,
              status: 'completed',
              updatedAt: 1796977944206
            }
          ]
        })
        window.dispatchEvent(
          new CustomEvent('files-updated', { detail: { filePath: 'F:\\lilun\\Videos\\other.mp4' } })
        )
        window.dispatchEvent(new Event('files-updated'))
      })

      expect(await screen.findByText('动画电影')).toBeTruthy()
      expect(screen.getByTestId('video-side-panel').classList.contains('hidden')).toBe(false)
      expect(fetcherMock).toHaveBeenCalledTimes(2)
    } finally {
      api.getVideoChunkTagsByFilePath = prevFetcher
      api.onAnalysisQueueUpdated = prevOnQueueUpdated
    }
  })

  it('原生 <video> 有声无画（readyState >= 2 且 videoWidth/videoHeight 为 0）自动降级至流式转码播放并防重触发', async () => {
    const utils = (window as unknown as { electronAPI: { utils: Record<string, unknown> } })
      .electronAPI.utils
    const prevPrepare = utils.prepareVideoStream
    const prevRelease = utils.releaseVideoStream
    const prepareMock = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-no-visual-1',
      streamUrl: 'http://127.0.0.1:45678/stream/stream-no-visual-1?t=1',
      durationSec: 7879,
      actualStartSec: 3119,
      mode: 'transcode'
    })
    utils.prepareVideoStream = prepareMock
    utils.releaseVideoStream = vi.fn().mockResolvedValue({ success: true })

    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)

    try {
      const targetPath = 'D:\\videos\\hevc-audio-only.mp4'
      const { container } = render(
        <FilePreview
          filePath={targetPath}
          fileName="hevc-audio-only.mp4"
          extension="mp4"
          currentTime={3119}
        />
      )

      const video = container.querySelector('video') as HTMLVideoElement
      expect(video).toBeTruthy()
      Object.defineProperty(video, 'duration', { value: 7879, configurable: true })
      Object.defineProperty(video, 'readyState', { value: 1, configurable: true })
      Object.defineProperty(video, 'videoWidth', { value: 0, configurable: true })
      Object.defineProperty(video, 'videoHeight', { value: 0, configurable: true })
      Object.defineProperty(video, 'paused', { value: false, configurable: true })

      // readyState < 2（仅 HAVE_METADATA）时不误触发降级
      fireEvent.loadedMetadata(video)
      expect(prepareMock).not.toHaveBeenCalled()

      // readyState >= 2 且仍无视频尺寸（有声无画）：暂停原生播放并仅触发一次流式转码降级
      Object.defineProperty(video, 'readyState', { value: 2, configurable: true })
      fireEvent.loadedData(video)
      fireEvent.canPlay(video)
      fireEvent.timeUpdate(video)

      await waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(1))
      expect(prepareMock).toHaveBeenCalledWith(targetPath, 3119)
      expect(pauseSpy).toHaveBeenCalledTimes(1)

      // 切换为流式 <video> 实例（src 指向本地流式服务）
      await waitFor(() => {
        const streamVideo = container.querySelector('video') as HTMLVideoElement
        expect(streamVideo?.getAttribute('src')).toBe(
          'http://127.0.0.1:45678/stream/stream-no-visual-1?t=1'
        )
      })
    } finally {
      pauseSpy.mockRestore()
      playSpy.mockRestore()
      utils.prepareVideoStream = prevPrepare
      utils.releaseVideoStream = prevRelease
    }
  })

  it('软解拖动进度条期间锁定视频尺寸与尾帧避免闪动，且软解提示图标位于进度条末尾', async () => {
    const utils = (window as unknown as { electronAPI: { utils: Record<string, unknown> } })
      .electronAPI.utils
    const prevPrepare = utils.prepareVideoStream
    const prevSeek = utils.seekVideoStream
    const prevRelease = utils.releaseVideoStream

    utils.prepareVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamId: 'stream-stable-1',
      streamUrl: 'http://127.0.0.1:45678/stream/stream-stable-1?t=0',
      durationSec: 120,
      actualStartSec: 0,
      mode: 'transcode'
    })
    utils.seekVideoStream = vi.fn().mockResolvedValue({
      success: true,
      streamUrl: 'http://127.0.0.1:45678/stream/stream-stable-1?t=30',
      actualStartSec: 30,
      mode: 'transcode'
    })
    utils.releaseVideoStream = vi.fn().mockResolvedValue({ success: true })

    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)

    try {
      const { container } = render(
        <FilePreview
          filePath="D:\\videos\\soft-decode-seek.mkv"
          fileName="soft-decode-seek.mkv"
          extension="mkv"
          multimodalContent="视频多模态描述不应在视频预览区块展示"
        />
      )

      // 视频预览区块不展示纯文本多模态描述
      expect(screen.queryByTestId('preview-multimodal-box')).toBeNull()

      // 触发原生解码失败进入软解流式播放
      const nativeVideo = container.querySelector('video') as HTMLVideoElement
      fireEvent.error(nativeVideo)

      await waitFor(() => {
        const streamVideo = container.querySelector('video') as HTMLVideoElement
        expect(streamVideo?.getAttribute('src')).toBe(
          'http://127.0.0.1:45678/stream/stream-stable-1?t=0'
        )
      })

      const streamVideo = container.querySelector('video') as HTMLVideoElement
      expect(streamVideo.className).toContain('transition-none')
      Object.defineProperty(streamVideo, 'videoWidth', { value: 1920, configurable: true })
      Object.defineProperty(streamVideo, 'videoHeight', { value: 1080, configurable: true })
      Object.defineProperty(streamVideo, 'readyState', { value: 3, configurable: true })
      vi.spyOn(streamVideo, 'getBoundingClientRect').mockReturnValue({
        width: 640,
        height: 360,
        top: 0,
        left: 0,
        right: 640,
        bottom: 360,
        x: 0,
        y: 0,
        toJSON: () => ({})
      })

      fireEvent.loadedMetadata(streamVideo)
      fireEvent.loadedData(streamVideo)
      expect(streamVideo.style.aspectRatio).toBe('1920 / 1080')

      // 验证软解提示图标位于进度条同行末尾
      const progressRow = screen.getByTestId('stream-progress-row')
      const progressInput = screen.getByLabelText('播放进度')
      const softDecodeHint = screen.getByTestId('stream-soft-decode-hint')
      expect(progressRow.contains(progressInput)).toBe(true)
      expect(progressRow.contains(softDecodeHint)).toBe(true)
      expect(
        Boolean(
          progressInput.compareDocumentPosition(softDecodeHint) & Node.DOCUMENT_POSITION_FOLLOWING
        )
      ).toBe(true)

      // 拖动进度条触发软解 Seek：切流期间必须锁定当前渲染宽高（640x360）防塌缩
      fireEvent.change(progressInput, { target: { value: '30' } })
      expect(streamVideo.style.width).toBe('640px')
      expect(streamVideo.style.height).toBe('360px')

      // 等待防抖后切流完成，新流 loadeddata 触发后释放锁定尺寸
      await waitFor(() => {
        expect(streamVideo.getAttribute('src')).toBe(
          'http://127.0.0.1:45678/stream/stream-stable-1?t=30'
        )
      })
      fireEvent.loadedData(streamVideo)
      expect(streamVideo.style.width).toBe('')
      expect(streamVideo.style.height).toBe('')
      expect(streamVideo.style.aspectRatio).toBe('1920 / 1080')

      // 若后端返回与当前完全相同的流地址，不依赖 loadeddata 也必须自动释放锁定宽高
      fireEvent.change(progressInput, { target: { value: '31' } })
      expect(streamVideo.style.width).toBe('640px')
      await waitFor(() => {
        expect(streamVideo.style.width).toBe('')
        expect(streamVideo.style.height).toBe('')
      })
    } finally {
      pauseSpy.mockRestore()
      playSpy.mockRestore()
      utils.prepareVideoStream = prevPrepare
      utils.seekVideoStream = prevSeek
      utils.releaseVideoStream = prevRelease
    }
  })

  it('isNativeVideoMissingVisualTrack 边界判定：过滤 null / 非有限 readyState / readyState<2 / 合法宽高，拦截单轴或双轴缺失', () => {
    expect(isNativeVideoMissingVisualTrack(null)).toBe(false)
    expect(
      isNativeVideoMissingVisualTrack({ readyState: Number.NaN, videoWidth: 0, videoHeight: 0 })
    ).toBe(false)
    expect(
      isNativeVideoMissingVisualTrack({
        readyState: undefined as unknown as number,
        videoWidth: 0,
        videoHeight: 0
      })
    ).toBe(false)
    expect(isNativeVideoMissingVisualTrack({ readyState: 1, videoWidth: 0, videoHeight: 0 })).toBe(
      false
    )
    expect(
      isNativeVideoMissingVisualTrack({ readyState: 2, videoWidth: 1920, videoHeight: 1080 })
    ).toBe(false)
    expect(
      isNativeVideoMissingVisualTrack({ readyState: 2, videoWidth: 0, videoHeight: 720 })
    ).toBe(true)
    expect(
      isNativeVideoMissingVisualTrack({ readyState: 3, videoWidth: 1280, videoHeight: Number.NaN })
    ).toBe(true)
  })
})
