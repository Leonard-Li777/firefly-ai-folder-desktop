// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ONBOARDING_BADGES, resetAllOnboardingBadges } from '../../../constants/onboarding-badges'
import { OrganizeSidebar } from '../../file-explorer/Organize/components/OrganizeSidebar'
import { MiniViewDisplaySettingsPopover } from '../MiniViewDisplaySettingsPopover'
import { VirtualDirectoryTabs } from '../../file-explorer/VirtualDirectory/components/VirtualDirectoryTabs'
import { VirtualDirectorySidebar } from '../../file-explorer/VirtualDirectory/components/VirtualDirectorySidebar'
import { QueueTopBar } from '../../analysis/unified-queue/QueueTopBar'
import { FooterQueueStatusButton } from '../FooterQueueStatusButton'
import { AnalysisTabs } from '../../file-explorer/FileDetailsPanel/tabs/AnalysisTabs'
import {
  VideoMultimodalBox,
  VideoTimelinePrimaryTabs
} from '../../file-explorer/FilePreview/MediaPreviewSections'
import { VideoChunkTagTimeline } from '../../file-explorer/VideoChunkTagTimeline'
import { useFileExplorerStore } from '../../../stores/app-store'
import { useSearchStore } from '../../../stores/search-store'
import { useAnalysisQueueStore } from '../../../stores/analysis-queue-store'
import { useSettingsStore } from '../../../stores/settings-store'

vi.mock('@app/languages', () => ({
  default: { t: (str: string) => str },
  t: (str: string) => str
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (str: string) => str })
}))

class MockIntersectionObserver {
  private cb: IntersectionObserverCallback
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb
  }
  observe(target: Element) {
    this.cb(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver
    )
  }
  disconnect() {}
  unobserve() {}
}

class MockResizeObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}

describe('ONBOARDING_BADGES 注册表与关键入口集成锁', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    useSearchStore.setState({ isSearchOverlayOpen: false })
    useFileExplorerStore.setState({
      groupBy: 'none'
    })
    ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver =
      MockIntersectionObserver
    ;(globalThis as unknown as Record<string, unknown>).ResizeObserver = MockResizeObserver
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      left: 200,
      width: 80,
      height: 32,
      right: 280,
      bottom: 132,
      x: 200,
      y: 100,
      toJSON: () => ({})
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('ONBOARDING_BADGES 包含全部 35 个唯一点位，且 resetAllOnboardingBadges 能清空全部持久化键', () => {
    const entries = Object.values(ONBOARDING_BADGES)
    expect(entries).toHaveLength(35)

    const idSet = new Set(entries.map(e => e.id))
    expect(idSet.size).toBe(35)

    // 整理模式选择页 2 处无先后顺序提示徽标均显示 '★'
    expect([
      ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_SIDEBAR_TOGGLE.badgeText,
      ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_BACK.badgeText
    ]).toEqual(['★', '★'])

    // 外部 AI 引导页 3 处步序严格连续（1~3）
    expect([
      ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_COPY_PROMPT.step,
      ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_GOT_REPLY.step,
      ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_SUBMIT_TREE.step
    ]).toEqual([1, 2, 3])

    // 真实目录页（3 处）、智能聚类页（3 处）、整理完成页（3 处）、虚拟目录页（3 处）步序严格连续
    expect([
      ONBOARDING_BADGES.REAL_DIR_AI_FILL.step,
      ONBOARDING_BADGES.REAL_DIR_SELECT_ALL.step,
      ONBOARDING_BADGES.REAL_DIR_BATCH_ANALYZE.step
    ]).toEqual([1, 2, 3])
    expect([
      ONBOARDING_BADGES.SMART_CLUSTER_SIMILARITY.step,
      ONBOARDING_BADGES.SMART_CLUSTER_POLISH_NAMES.step,
      ONBOARDING_BADGES.SMART_CLUSTER_SAVE_VDIR.step
    ]).toEqual([1, 2, 3])
    expect([
      ONBOARDING_BADGES.ORGANIZE_DONE_THRESHOLD.step,
      ONBOARDING_BADGES.ORGANIZE_DONE_DEEP_RESCUE.step,
      ONBOARDING_BADGES.ORGANIZE_DONE_SAVE_VDIR.step
    ]).toEqual([1, 2, 3])
    expect([
      ONBOARDING_BADGES.VDIR_LIST_ITEM_MENU.step,
      ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.step,
      ONBOARDING_BADGES.VDIR_DIMENSION_TAB.step
    ]).toEqual([1, 2, 3])
    expect([
      ONBOARDING_BADGES.VDIR_LIST_ITEM_MENU.badgeText,
      ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.badgeText,
      ONBOARDING_BADGES.VDIR_DIMENSION_TAB.badgeText,
      ONBOARDING_BADGES.EXPORT_DIMENSION_TAB.badgeText
    ]).toEqual(['★', '★', '★', '★'])

    // 已分析页面 12 处步序严格连续且不重复（1~12）
    expect([
      ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.step,
      ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.step,
      ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.step,
      ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.step,
      ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.step,
      ONBOARDING_BADGES.ANALYZED_HEADER_SEARCH.step,
      ONBOARDING_BADGES.ANALYZED_METRICS_SUMMARY_TAB.step,
      ONBOARDING_BADGES.ANALYZED_METRICS_SUMMARY_TTS.step,
      ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_TAGS_TAB.step,
      ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_ALL_TAGS.step,
      ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_AV_TAB.step,
      ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_FULLTEXT.step
    ]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

    for (const entry of entries) {
      expect(Number.isInteger(entry.step)).toBe(true)
      expect(entry.step).toBeGreaterThanOrEqual(1)
      localStorage.setItem(`tooltip_dismissed_${entry.id}`, 'true')
    }

    resetAllOnboardingBadges()

    for (const entry of entries) {
      expect(localStorage.getItem(`tooltip_dismissed_${entry.id}`)).toBeNull()
    }
  })

  it('MiniViewDisplaySettingsPopover 在 enableOnboardingBadges=true 时依次展示触发器(1)、缩放(2)、分组(3)徽标且分组功能可用', () => {
    render(
      <MemoryRouter>
        <MiniViewDisplaySettingsPopover
          viewMode="grid"
          onViewModeChange={vi.fn()}
          value={200}
          onChange={vi.fn()}
          enableOnboardingBadges={true}
        />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    // 1. 触发按钮展示徽标 #1
    const triggerBadgeId = ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.id
    expect(screen.getByTestId(`persistent-tooltip-badge-${triggerBadgeId}`)).toBeTruthy()

    // 点击触发按钮打开弹层 -> 徽标 #1 消失，弹层内出现徽标 #2 与 #3
    fireEvent.click(screen.getByRole('button'))
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByTestId(`persistent-tooltip-badge-${triggerBadgeId}`)).toBeNull()
    expect(
      screen.getByTestId(
        `persistent-tooltip-badge-${ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.id}`
      )
    ).toBeTruthy()
    expect(
      screen.getByTestId(
        `persistent-tooltip-badge-${ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.id}`
      )
    ).toBeTruthy()

    // 验证弹层内列表分组功能正常（替代已移除的 FileGroupByButton）
    fireEvent.click(screen.getByTestId('group-mode-option-file-type'))
    expect(useFileExplorerStore.getState().groupBy).toBe('file-type')
  })

  it('VirtualDirectoryTabs 在选中/首条虚拟目录右侧操作按钮上稳定挂载序号 #1，点击打开菜单后徽标消失', () => {
    const vdirs = [
      { id: 1, name: '项目资料', fileCount: 12, dirCount: 3, isDraft: false },
      { id: 2, name: '摄影精选', fileCount: 8, dirCount: 2, isDraft: false }
    ]

    render(
      <MemoryRouter>
        <VirtualDirectoryTabs
          virtualDirectories={vdirs as any}
          selectedId={1}
          setSelectedId={vi.fn()}
          sidebarCollapsed={false}
          setSidebarCollapsed={vi.fn()}
          entitlements={null}
          vdirSlotLimit={5}
          computed_limits={null}
          setRenamingId={vi.fn()}
          handleRegenerate={vi.fn()}
          handleDelete={vi.fn()}
        />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const badgeId = ONBOARDING_BADGES.VDIR_LIST_ITEM_MENU.id
    const badge = screen.getByTestId(`persistent-tooltip-badge-${badgeId}`)
    expect(badge).toBeTruthy()
    expect(badge.textContent).toBe('★')

    // 点击更多操作按钮打开下拉菜单 -> 徽标消失并持久化
    const expandIcons = screen.getAllByText('expand_more')
    fireEvent.click(expandIcons[0].closest('button') as HTMLButtonElement)
    expect(screen.queryByTestId(`persistent-tooltip-badge-${badgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${badgeId}`)).toBe('true')
  })

  it('VirtualDirectoryTabs 侧边栏较窄时菜单横向位置受容器左边界钳制，不会被左侧导航栏截断', () => {
    const vdirs = [{ id: 1, name: 'white 整理', fileCount: 12, dirCount: 3, isDraft: false }]
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      // 模拟主导航栏宽 64px，虚拟目录侧边栏仅宽 140px（按钮右缘 180px，180 - 192 = -12 会越界）
      if (this.tagName === 'BUTTON') {
        return {
          top: 80,
          left: 152,
          width: 28,
          height: 28,
          right: 180,
          bottom: 108,
          x: 152,
          y: 80,
          toJSON: () => ({})
        } as DOMRect
      }
      return {
        top: 0,
        left: 64,
        width: 140,
        height: 600,
        right: 204,
        bottom: 600,
        x: 64,
        y: 0,
        toJSON: () => ({})
      } as DOMRect
    })

    render(
      <MemoryRouter>
        <VirtualDirectoryTabs
          virtualDirectories={vdirs as any}
          selectedId={1}
          setSelectedId={vi.fn()}
          sidebarCollapsed={false}
          setSidebarCollapsed={vi.fn()}
          entitlements={null}
          vdirSlotLimit={5}
          computed_limits={null}
          setRenamingId={vi.fn()}
          handleRegenerate={vi.fn()}
          handleDelete={vi.fn()}
        />
      </MemoryRouter>
    )

    const expandBtn = screen.getByText('expand_more').closest('button') as HTMLButtonElement
    fireEvent.click(expandBtn)

    const menu = screen.getByTestId('vdir-tab-dropdown-menu')
    // 钳制到 containerLeft(64) + 8 = 72px，避免向左溢出到主导航栏下方被裁切
    expect(menu.style.left).toBe('72px')
    expect(menu.style.top).toBe('112px')

    // 按 Escape 自动关闭菜单，避免残留固定浮层
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('vdir-tab-dropdown-menu')).toBeNull()

    // 按钮靠近视口底部时向上翻转展开，并在 window resize 时自动关闭
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.tagName === 'BUTTON') {
        return {
          top: window.innerHeight - 40,
          left: 152,
          width: 28,
          height: 28,
          right: 180,
          bottom: window.innerHeight - 12,
          x: 152,
          y: window.innerHeight - 40,
          toJSON: () => ({})
        } as DOMRect
      }
      return {
        top: 0,
        left: 64,
        width: 140,
        height: window.innerHeight,
        right: 204,
        bottom: window.innerHeight,
        x: 64,
        y: 0,
        toJSON: () => ({})
      } as DOMRect
    })

    fireEvent.click(expandBtn)
    const flippedMenu = screen.getByTestId('vdir-tab-dropdown-menu')
    expect(Number.parseInt(flippedMenu.style.top, 10)).toBeLessThan(window.innerHeight - 40)

    fireEvent(window, new Event('resize'))
    expect(screen.queryByTestId('vdir-tab-dropdown-menu')).toBeNull()
  })

  it('已分析页面分析队列关闭按钮(#4)点击关闭后，Footer 队列状态区块接力展示(#5)引导用户再展开', () => {
    useAnalysisQueueStore.setState({
      viewMode: 'split',
      isSplitOpen: true,
      isSplitMinimized: false,
      showModal: false
    })

    const onToggleQueue = vi.fn(() => {
      useAnalysisQueueStore.setState({ isSplitOpen: true })
    })

    const Harness = () => {
      const isSplitOpen = useAnalysisQueueStore(s => s.isSplitOpen)
      return (
        <MemoryRouter initialEntries={['/analyzed-directory']}>
          {isSplitOpen && (
            <QueueTopBar
              mode="split"
              viewMode="split"
              isSplitMinimized={false}
              activeTab="main"
              onSelectTab={vi.fn()}
              workspaces={[]}
              effectiveWorkspace={null}
              tabBadges={{
                main: { count: 0, running: false },
                videos: { count: 0, running: false },
                env: { count: 0, running: false },
                av: { count: 0, running: false }
              }}
              onSelectWorkspace={vi.fn()}
              onOpenEngineSettings={vi.fn()}
              onToggleViewMode={vi.fn()}
              onToggleMinimize={vi.fn()}
              onClose={() => useAnalysisQueueStore.setState({ isSplitOpen: false })}
              showCloseOnboardingBadge={true}
            />
          )}
          <FooterQueueStatusButton
            analyzing={null}
            waiting={0}
            isPaused={false}
            runningWorkspace={null}
            currentWorkspaceDirectory={null}
            workspaceDirectories={[]}
            resolveEffectiveAnalysisMode={() => 'simple'}
            onToggleQueue={onToggleQueue}
          />
        </MemoryRouter>
      )
    }

    render(<Harness />)

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const closeBadgeId = ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.id
    const footerBadgeId = ONBOARDING_BADGES.ANALYZED_QUEUE_FOOTER.id

    // 1. 面板展开时：关闭按钮旁显示 #4，Footer 不显示 #5
    expect(screen.getByTestId(`persistent-tooltip-badge-${closeBadgeId}`)).toBeTruthy()
    expect(screen.queryByTestId(`persistent-tooltip-badge-${footerBadgeId}`)).toBeNull()

    // 2. 点击关闭按钮关闭面板 -> #4 消失持久化，Footer 出现 #5
    fireEvent.click(screen.getByTitle('关闭'))
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByTestId(`persistent-tooltip-badge-${closeBadgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${closeBadgeId}`)).toBe('true')
    expect(screen.getByTestId(`persistent-tooltip-badge-${footerBadgeId}`)).toBeTruthy()

    // 3. 点击 Footer 队列状态按钮再展开 -> #5 消失持久化
    const footerBtn = document.querySelector(
      '[data-queue-anchor="footer-queue-status"]'
    ) as HTMLElement
    fireEvent.click(footerBtn)
    expect(screen.queryByTestId(`persistent-tooltip-badge-${footerBadgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${footerBadgeId}`)).toBe('true')
  })

  it('已分析页面分析指标包含内容摘要 tab 时显示 #7，切入内容摘要后在内部 TTS 控件显示 #8', () => {
    useSettingsStore.setState({ config: {} as any })

    const Harness = () => {
      const [activeTab, setActiveTab] = React.useState('quality')
      return (
        <MemoryRouter initialEntries={['/analyzed-directory']}>
          <AnalysisTabs
            availableTabs={[
              { id: 'quality', label: '质量评估', icon: 'star' },
              { id: 'summary', label: '内容摘要', icon: 'summarize' }
            ]}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            analysisResult={{
              id: 101,
              qualityScore: 4,
              content: '这是一段文档内容摘要，用于测试语音朗读引导。'
            }}
            maskClass=""
            formatDate={() => '2026-12-22'}
          />
        </MemoryRouter>
      )
    }

    render(<Harness />)

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const summaryTabBadgeId = ONBOARDING_BADGES.ANALYZED_METRICS_SUMMARY_TAB.id
    const summaryTtsBadgeId = ONBOARDING_BADGES.ANALYZED_METRICS_SUMMARY_TTS.id

    // 1. 初始在质量评估 tab：内容摘要 tab 上显示 #7，内部 TTS #8 尚未挂载
    expect(screen.getByTestId(`persistent-tooltip-badge-${summaryTabBadgeId}`)).toBeTruthy()
    expect(screen.queryByTestId(`persistent-tooltip-badge-${summaryTtsBadgeId}`)).toBeNull()

    // 2. 点击内容摘要 tab -> #7 消失持久化，切入内容摘要后 TTS 控件显示 #8
    fireEvent.click(screen.getByTitle('内容摘要'))
    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByTestId(`persistent-tooltip-badge-${summaryTabBadgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${summaryTabBadgeId}`)).toBe('true')
    expect(screen.getByTestId(`persistent-tooltip-badge-${summaryTtsBadgeId}`)).toBeTruthy()
  })

  it('视频时间轴在 Tab 模式下展示 9/10/11/12，非 Tab 模式下仅展示全部标签(10)与全文(12)且不展示 9/11', async () => {
    const prevElectronApi = (window as any).electronAPI
    ;(window as any).electronAPI = {
      ...(prevElectronApi || {}),
      getVideoChunkTagsByFilePath: vi.fn().mockResolvedValue([
        {
          tagCode: 'omw.1001.n',
          tagName: '海滩',
          viaParentCode: null,
          frequency: 2,
          maxConfidence: 0.92,
          firstStartSec: 0,
          timestamps: [{ chunkIndex: 0, startSec: 0, endSec: 10, confidence: 0.92 }]
        }
      ])
    }

    const stage3Summary = {
      hasEffectiveAudio: true,
      segments: [
        {
          startSec: 0,
          endSec: 10,
          summary: '海边日落镜头',
          speechText: '欢迎来到海边'
        }
      ]
    }

    const tagsTabId = ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_TAGS_TAB.id
    const allTagsId = ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_ALL_TAGS.id
    const avTabId = ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_AV_TAB.id
    const fulltextId = ONBOARDING_BADGES.ANALYZED_VIDEO_TIMELINE_FULLTEXT.id

    try {
      // A. Tab 模式：默认激活内容时间轴，显示 #9(标签时间轴)、#11(内容时间轴)、#12(全文)，#10 随标签面板隐藏
      const TabbedHarness = () => {
        const [activeTab, setActiveTab] = React.useState<'av' | 'tags'>('av')
        const primaryTabs = (
          <VideoTimelinePrimaryTabs activeTab={activeTab} onSelectTab={setActiveTab} />
        )
        return (
          <MemoryRouter initialEntries={['/analyzed-directory']}>
            <VideoChunkTagTimeline
              filePath="D:\\video\\clip.mp4"
              formatTimestamp={s => `00:${String(s).padStart(2, '0')}`}
              onJumpToTime={vi.fn()}
              hideTitle={true}
              headerLeading={activeTab === 'tags' ? primaryTabs : undefined}
              isPanelActive={activeTab === 'tags'}
            />
            <VideoMultimodalBox
              avStage3Summary={stage3Summary}
              currentTimeSec={2}
              isPrivate={false}
              isSideBySide={true}
              verticalMultimodalMaxHeight={240}
              hideTitle={true}
              headerLeading={activeTab === 'av' ? primaryTabs : undefined}
              isPanelActive={activeTab === 'av'}
            />
          </MemoryRouter>
        )
      }

      const { unmount } = render(<TabbedHarness />)
      await act(async () => {
        await Promise.resolve()
        vi.advanceTimersByTime(600)
      })

      expect(screen.getByTestId(`persistent-tooltip-badge-${tagsTabId}`)).toBeTruthy()
      expect(screen.getByTestId(`persistent-tooltip-badge-${avTabId}`)).toBeTruthy()
      expect(screen.getByTestId(`persistent-tooltip-badge-${fulltextId}`)).toBeTruthy()
      expect(screen.queryByTestId(`persistent-tooltip-badge-${allTagsId}`)).toBeNull()

      // 点击「标签时间轴」(#9) -> #9 消失并切入标签面板，右侧「全部标签」(#10) 显示
      fireEvent.click(screen.getByTestId('video-timelines-tab-tags'))
      act(() => {
        vi.advanceTimersByTime(600)
      })

      expect(screen.queryByTestId(`persistent-tooltip-badge-${tagsTabId}`)).toBeNull()
      expect(screen.getByTestId(`persistent-tooltip-badge-${allTagsId}`)).toBeTruthy()
      expect(screen.queryByTestId(`persistent-tooltip-badge-${fulltextId}`)).toBeNull()

      unmount()

      // B. 非 Tab 模式：重置持久化后，不渲染一级 Tab 栏，仅展示 #10(全部标签) 与 #12(全文)，绝不展示 #9 / #11
      resetAllOnboardingBadges()
      render(
        <MemoryRouter initialEntries={['/analyzed-directory']}>
          <VideoChunkTagTimeline
            filePath="D:\\video\\clip.mp4"
            formatTimestamp={s => `00:${String(s).padStart(2, '0')}`}
            onJumpToTime={vi.fn()}
            hideTitle={false}
            isPanelActive={true}
          />
          <VideoMultimodalBox
            avStage3Summary={stage3Summary}
            currentTimeSec={2}
            isPrivate={false}
            isSideBySide={false}
            verticalMultimodalMaxHeight={240}
            hideTitle={false}
            isPanelActive={true}
          />
        </MemoryRouter>
      )

      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        vi.advanceTimersByTime(600)
      })

      expect(screen.queryByTestId(`persistent-tooltip-badge-${tagsTabId}`)).toBeNull()
      expect(screen.queryByTestId(`persistent-tooltip-badge-${avTabId}`)).toBeNull()
      expect(screen.getByTestId(`persistent-tooltip-badge-${allTagsId}`)).toBeTruthy()
      expect(screen.getByTestId(`persistent-tooltip-badge-${fulltextId}`)).toBeTruthy()
    } finally {
      ;(window as any).electronAPI = prevElectronApi
    }
  })

  it('OrganizeSidebar 在 mode-select 阶段展示自定义符号 "★" 徽标，其他阶段不展示', () => {
    const badgeId = ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_SIDEBAR_TOGGLE.id
    const { rerender } = render(
      <MemoryRouter initialEntries={['/organize']}>
        <OrganizeSidebar currentStage="mode-select" onSelectStage={vi.fn()} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const badge = screen.getByTestId(`persistent-tooltip-badge-${badgeId}`)
    expect(badge).toBeTruthy()
    expect(badge.textContent).toBe('★')

    rerender(
      <MemoryRouter initialEntries={['/organize']}>
        <OrganizeSidebar currentStage="done" onSelectStage={vi.fn()} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(screen.queryByTestId(`persistent-tooltip-badge-${badgeId}`)).toBeNull()
  })

  it('VirtualDirectorySidebar 在虚拟目录页与导出页均为分类维度 tab 展示独立 "★" 徽标', () => {
    const baseProps = {
      virtualDirectories: [],
      selectedId: null,
      setSelectedId: vi.fn(),
      currentVD: undefined,
      currentWorkspaceDirectory: null,
      dimensionGroups: [],
      isDimensionLoading: false,
      unionMode: 'and' as const,
      onSelectionChange: vi.fn(),
      onModeChange: vi.fn(),
      onTagClick: vi.fn(),
      treeData: [],
      rootNode: null,
      selectedNode: null,
      activeItem: null,
      onSelectVirtualFile: vi.fn(),
      onSelectVirtualDirectory: vi.fn(),
      onClearVirtualSelection: vi.fn(),
      fileListFiles: [],
      sidebarCollapsed: false,
      setSidebarCollapsed: vi.fn(),
      entitlements: undefined,
      vdirSlotLimit: 5,
      computed_limits: null,
      setRenamingId: vi.fn(),
      handleRegenerate: vi.fn(),
      handleDelete: vi.fn(),
      vdirMultiSelectMode: false,
      setVdirMultiSelectMode: vi.fn(),
      vdirSidebarTab: 'directory' as const,
      setVdirSidebarTab: vi.fn(),
      expandedKeys: new Set<string>(),
      setExpandedKeys: vi.fn()
    }

    const vdirBadgeId = ONBOARDING_BADGES.VDIR_DIMENSION_TAB.id
    const exportBadgeId = ONBOARDING_BADGES.EXPORT_DIMENSION_TAB.id

    const { rerender } = render(
      <MemoryRouter initialEntries={['/virtual-directory']}>
        <VirtualDirectorySidebar {...baseProps} isExportMode={false} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const vdirBadge = screen.getByTestId(`persistent-tooltip-badge-${vdirBadgeId}`)
    expect(vdirBadge).toBeTruthy()
    expect(vdirBadge.textContent).toBe('★')
    expect(screen.queryByTestId(`persistent-tooltip-badge-${exportBadgeId}`)).toBeNull()

    // 点击分类维度 tab 消隐虚拟目录页徽标
    fireEvent.click(screen.getByTestId('vdir-tab-dimensions'))
    expect(screen.queryByTestId(`persistent-tooltip-badge-${vdirBadgeId}`)).toBeNull()
    expect(localStorage.getItem(`tooltip_dismissed_${vdirBadgeId}`)).toBe('true')

    // 切换至导出页：导出页独立徽标 "★" 不受虚拟目录页已读状态影响
    rerender(
      <MemoryRouter initialEntries={['/virtual-directory/export']}>
        <VirtualDirectorySidebar {...baseProps} isExportMode={true} />
      </MemoryRouter>
    )

    act(() => {
      vi.advanceTimersByTime(600)
    })

    const exportBadge = screen.getByTestId(`persistent-tooltip-badge-${exportBadgeId}`)
    expect(exportBadge).toBeTruthy()
    expect(exportBadge.textContent).toBe('★')
  })
})
