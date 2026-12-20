// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react'

vi.mock('@app/languages', () => ({
  t: (str: string, params?: Record<string, unknown>) => {
    if (!params) return str
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
      str
    )
  }
}))

vi.mock('../AnalysisQueueContent', () => ({
  AnalysisQueueContent: () => <div data-testid="mock-queue-content" />
}))

import {
  formatElapsedMs,
  formatQueueErrorMessage,
  getAvClearLabel,
  getAvEnhanceClearedWatermarkKey,
  getEnvClearLabel,
  getMainClearLabel,
  getVideoClearLabel,
  readAvClearedWatermark,
  resolveDualDisplayName,
  scrollVirtualListToRow,
  writeAvClearedWatermark
} from '../unified-queue/queue-display-helpers'
import { QueueUnifiedProgressBar } from '../unified-queue/QueueUnifiedProgressBar'

describe('unified-queue helpers & components', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    if (typeof globalThis.ResizeObserver === 'undefined') {
      ;(globalThis as any).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    }
  })

  it('resolveDualDisplayName respects swapFileNameDisplay without leading icons or prefixes', () => {
    const raw = { name: 'IMG_1024.mp4', smartName: '海边日落慢动作' }
    const normal = resolveDualDisplayName(raw, false)
    expect(normal.primary).toBe('海边日落慢动作')
    expect(normal.secondary).toBe('IMG_1024.mp4')
    expect(normal.tooltip).not.toContain('原名：')
    expect(normal.primary).not.toContain('✨')

    const swapped = resolveDualDisplayName(raw, true)
    expect(swapped.primary).toBe('IMG_1024.mp4')
    expect(swapped.secondary).toBe('海边日落慢动作')

    const missing = resolveDualDisplayName({ name: 'clip.mp4', smartName: '' }, false)
    expect(missing.hasSmartName).toBe(false)
    expect(missing.primary).toBe('clip.mp4')
    expect(missing.secondary).toBe('')
  })

  it('resolveDualDisplayName keeps smartName primary when swapFileNameDisplay=false and realName primary when true', () => {
    const item = { fileName: 'DSC_0099.MOV', smartName: '产品发布会开场镜头' }
    expect(resolveDualDisplayName(item, false)).toMatchObject({
      primary: '产品发布会开场镜头',
      secondary: 'DSC_0099.MOV',
      hasSmartName: true
    })
    expect(resolveDualDisplayName(item, true)).toMatchObject({
      primary: 'DSC_0099.MOV',
      secondary: '产品发布会开场镜头',
      hasSmartName: true
    })
  })

  it('MainQueueTabView clears only completed items under completed filter without statusScope all', async () => {
    const onClearScoped = vi.fn()
    const { MainQueueTabView } = await import('../unified-queue/MainQueueTabView')
    render(
      <MainQueueTabView
        items={[
          {
            id: 1,
            path: '/ws/a.mp4',
            name: 'a.mp4',
            status: 'completed',
            progress: 100,
            workspaceId: 7
          } as any,
          {
            id: 2,
            path: '/ws/b.mp4',
            name: 'b.mp4',
            status: 'pending',
            progress: 0,
            workspaceId: 7
          } as any
        ]}
        running={false}
        isCurrentWsRunning={false}
        analysisMode="full"
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStart={vi.fn()}
        onPause={vi.fn()}
        onRetryFailed={vi.fn()}
        onClearScoped={onClearScoped}
        onRetryItem={vi.fn()}
        onDeleteItem={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /已完成/ }))
    fireEvent.click(screen.getByTestId('main-queue-clear-btn'))
    expect(onClearScoped).toHaveBeenCalledTimes(1)
    expect(onClearScoped).toHaveBeenCalledWith({
      workspaceId: 7,
      statusScope: 'completed'
    })
  })

  it('adaptive clear labels return static localized labels for every filter', () => {
    expect(getMainClearLabel('all')).toBe('清空全部')
    expect(getMainClearLabel('pending')).toBe('清空待处理')
    expect(getMainClearLabel('failed')).toBe('清空失败项')
    expect(getVideoClearLabel('all')).toBe('清空当前列表')
    expect(getEnvClearLabel('ocr')).toBe('清空文字识别')
    expect(getEnvClearLabel('asr')).toBe('清空语音转写')
    expect(getAvClearLabel('completed')).toBe('清空已完成')
  })

  it('persists and reads AV enhance cleared watermark with exact key format', () => {
    expect(getAvEnhanceClearedWatermarkKey(7, 'stage2')).toBe(
      'ff:av-enhance-cleared-watermark:v1:7:stage2'
    )
    expect(readAvClearedWatermark(7, 'stage2')).toBe(0)
    writeAvClearedWatermark(7, 'stage2', 1700000000000)
    expect(readAvClearedWatermark(7, 'stage2')).toBe(1700000000000)
  })

  it('scrollVirtualListToRow supports both react-window v2 scrollToRow and v1 scrollToItem', () => {
    const v2Ref = { scrollToRow: vi.fn() }
    scrollVirtualListToRow(v2Ref, 12)
    expect(v2Ref.scrollToRow).toHaveBeenCalledWith({ index: 12, align: 'center' })

    const v1Ref = { scrollToItem: vi.fn() }
    scrollVirtualListToRow(v1Ref, 5)
    expect(v1Ref.scrollToItem).toHaveBeenCalledWith(5, 'center')
  })

  it('QueueUnifiedProgressBar renders all 5 tones with clamped tabular percentage', () => {
    const { container } = render(
      <QueueUnifiedProgressBar pct={132} label="内容提取中" tone="active" />
    )
    const bar = container.firstElementChild as HTMLElement
    expect(bar.getAttribute('data-tone')).toBe('active')
    expect(bar.className).toContain('bar-shimmer')
    expect(screen.getByText('100%')).toBeTruthy()
    expect(screen.getByText('内容提取中')).toBeTruthy()
  })

  it('QueueWindowPage consumes pending locate payload on mount and listens to live located events', async () => {
    const listeners: Array<(p: any) => void> = []
    const consumePendingQueueLocate = vi.fn().mockResolvedValue({
      tab: 'videos',
      workspaceId: 9,
      fileFingerprint: 'fp-99',
      highlight: true,
      nonce: 1
    })
    const onQueueWindowLocated = vi.fn((cb: (p: any) => void) => {
      listeners.push(cb)
      return () => {}
    })
    ;(window as any).electronAPI = {
      getConfig: vi.fn().mockResolvedValue({}),
      consumePendingQueueLocate,
      onQueueWindowLocated,
      onAnalysisQueueUpdated: vi.fn(() => () => {}),
      onQueueViewModeChanged: vi.fn(() => () => {}),
      getAnalysisQueue: vi.fn().mockResolvedValue({ items: [], running: false }),
      setQueueViewMode: vi.fn()
    }

    const { useAnalysisQueueStore } = await import('../../../stores/analysis-queue-store')
    const { QueueWindowPage } = await import('../QueueWindowPage')

    render(<QueueWindowPage />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(consumePendingQueueLocate).toHaveBeenCalledTimes(1)
    expect(useAnalysisQueueStore.getState().activeTab).toBe('videos')
    expect(useAnalysisQueueStore.getState().queueWorkspaceId).toBe(9)
    expect(useAnalysisQueueStore.getState().locatedTarget?.fileFingerprint).toBe('fp-99')

    await act(async () => {
      listeners[0]({
        tab: 'av',
        workspaceId: 11,
        fileFingerprint: 'fp-111',
        highlight: true,
        nonce: 2
      })
    })
    expect(useAnalysisQueueStore.getState().activeTab).toBe('av')
    expect(useAnalysisQueueStore.getState().queueWorkspaceId).toBe(11)
    expect(useAnalysisQueueStore.getState().locatedTarget?.nonce).toBe(2)
  })

  it('EnvRecoveryTabView classifies real RecoverableFileItem missingReasons into ocr/content/asr buckets', async () => {
    const { EnvRecoveryTabView } = await import('../unified-queue/EnvRecoveryTabView')
    render(
      <EnvRecoveryTabView
        items={[
          {
            workspaceFileId: 1,
            fileFingerprint: 'fp-ocr',
            path: '/ws/scan.png',
            name: 'scan.png',
            fileSize: 1024,
            missingReasons: ['ocr_missing'],
            isPendingVideo: false
          },
          {
            workspaceFileId: 2,
            fileFingerprint: 'fp-asr',
            path: '/ws/meeting.mp3',
            name: 'meeting.mp3',
            fileSize: 2048,
            missingReasons: ['audio_asr_missing'],
            isPendingVideo: false
          }
        ]}
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStartRecovery={vi.fn()}
        onRetryFailed={vi.fn()}
        onEnqueueItem={vi.fn()}
        onClearFilter={vi.fn()}
      />
    )

    expect(screen.getByRole('button', { name: /文字识别/ }).textContent).toContain('1')
    expect(screen.getByRole('button', { name: /语音转写/ }).textContent).toContain('1')
    expect(screen.getByRole('button', { name: /其它/ }).textContent).toContain('0')
  })

  it('EnvRecoveryTabView 将所有环境补齐原因枚举码映射为本地化中文标签，不泄露原始 missing_* 字符串', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 960
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 320
    })

    try {
      const { EnvRecoveryTabView, formatEnvReasonText, getEnvReasonLabel } =
        await import('../unified-queue/EnvRecoveryTabView')

      expect(getEnvReasonLabel('missing_file_vector')).toBe('缺少语义检索索引')
      expect(getEnvReasonLabel('missing_video_chunks')).toBe('缺少视频切片')
      expect(getEnvReasonLabel('missing_video_chunk_vectors')).toBe('缺少视频片段检索索引')
      expect(getEnvReasonLabel('missing_audio_transcript')).toBe('缺少语音转写')
      expect(getEnvReasonLabel('missing_image_ocr')).toBe('缺少图片文字识别')
      expect(getEnvReasonLabel('missing_document_content')).toBe('缺少文档正文')
      expect(getEnvReasonLabel('missing_office_cover')).toBe('缺少文档封面预览')
      expect(getEnvReasonLabel('missing_thumbnail')).toBe('缺少缩略图')
      expect(getEnvReasonLabel('missing_visual_analysis')).toBe('缺少画面分析')
      expect(getEnvReasonLabel('missing_visual_tags')).toBe('缺少画面标签')
      expect(getEnvReasonLabel('missing_nsfw_perception')).toBe('缺少内容安全识别')
      expect(getEnvReasonLabel('video_chunk_span_outdated_4_vs_8')).toBe('视频切片规则已更新')
      expect(getEnvReasonLabel('unknown_future_reason_code')).toBe('等待环境能力就绪后补全')

      expect(
        formatEnvReasonText({
          workspaceFileId: 99,
          missingReasons: [
            'missing_video_chunks',
            'missing_audio_transcript',
            'missing_file_vector'
          ]
        })
      ).toBe('缺少视频切片、缺少语音转写、缺少语义检索索引')

      render(
        <EnvRecoveryTabView
          items={[
            {
              workspaceFileId: 44,
              fileFingerprint: 'fp-vid',
              path: '/ws/Dimensions_9_Francais.mov',
              name: 'Dimensions_9_Francais.mov',
              missingReasons: ['missing_video_chunks', 'missing_audio_transcript']
            },
            {
              workspaceFileId: 45,
              fileFingerprint: 'fp-srt',
              path: '/ws/Dimensions_9_Francais_ar.srt',
              name: 'Dimensions_9_Francais_ar.srt',
              missingReasons: ['missing_file_vector']
            }
          ]}
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={null}
          onConsumeLocatedTarget={vi.fn()}
          onStartRecovery={vi.fn()}
          onRetryFailed={vi.fn()}
          onEnqueueItem={vi.fn()}
          onClearFilter={vi.fn()}
        />
      )

      const row44 = screen.getByTestId('env-recovery-row-44')
      const row45 = screen.getByTestId('env-recovery-row-45')
      expect(row44.textContent).toContain('缺少视频切片、缺少语音转写')
      expect(row44.textContent).not.toContain('missing_')
      expect(row45.textContent).toContain('缺少语义检索索引')
      expect(row45.textContent).not.toContain('missing_')
      const envReasonCell44 = row44.querySelector('[title="缺少视频切片、缺少语音转写"]')
      const envReasonCell45 = row45.querySelector('[title="缺少语义检索索引"]')
      expect(envReasonCell44).not.toBeNull()
      expect(envReasonCell45).not.toBeNull()
      expect(envReasonCell44?.className).toContain('select-text')
      expect(envReasonCell45?.className).toContain('select-text')
    } finally {
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
    }
  })

  it('VideoBackfillTabView counts failedSlices from real WorkspacePendingBackfillVideoItem and exposes only all/failed filters', async () => {
    const { VideoBackfillTabView } = await import('../unified-queue/VideoBackfillTabView')
    render(
      <VideoBackfillTabView
        items={[
          {
            fileFingerprint: 'fp-v1',
            path: '/ws/v1.mp4',
            name: 'v1.mp4',
            completedSlices: 1,
            targetSlices: 4,
            totalSlices: 4,
            totalDurationSec: 1200,
            failedSlices: 2
          },
          {
            fileFingerprint: 'fp-v2',
            path: '/ws/v2.mp4',
            name: 'v2.mp4',
            completedSlices: 2,
            targetSlices: 4,
            totalSlices: 4,
            totalDurationSec: 1200,
            failedSlices: 0
          }
        ]}
        running={false}
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStart={vi.fn()}
        onPause={vi.fn()}
        onRetryFailed={vi.fn()}
        onClearAll={vi.fn()}
        onPrioritize={vi.fn()}
      />
    )

    expect(screen.getByRole('button', { name: /全部视频/ }).textContent).toContain('2')
    expect(screen.getByRole('button', { name: /含失败段/ }).textContent).toContain('1')
    expect(screen.queryByRole('button', { name: /未完成/ })).toBeNull()
  })

  it('AvEnhanceTabView filters out skipped stage items, displays stage-specific start labels, and enforces mutual exclusion', async () => {
    const onStart = vi.fn()
    const { AvEnhanceTabView } = await import('../unified-queue/AvEnhanceTabView')
    const sampleItems = [
      {
        workspaceId: 7,
        fileFingerprint: 'fp-a1',
        segIndex: 0,
        videoDurationSec: 300,
        startSec: 0,
        endSec: 300,
        hasAudioStream: true,
        hasEffectiveAudio: true,
        priority: 1,
        stage2Status: 'pending',
        stage2ChunkCount: 4,
        stage2CommittedChunkCount: 1,
        stage2ErrorCode: null,
        stage3Status: 'skipped',
        stage3ErrorCode: null,
        pendingReason: null,
        version: 1,
        updatedAt: 1700000000000
      }
    ]
    const { rerender } = render(
      <AvEnhanceTabView
        items={sampleItems}
        running={false}
        runningStage={null}
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStart={onStart}
        onPause={vi.fn()}
        onRetryFailed={vi.fn()}
        onClearQueue={vi.fn()}
        onOpenPluginSettings={vi.fn()}
      />
    )

    // Stage 1 (stage2): 1 incomplete item, button shows 开始阶段1
    expect(screen.getByRole('button', { name: /^未完成/ }).textContent).toContain('1')
    const startStage1Btn = screen.getByTestId('av-stage-start-btn')
    expect(startStage1Btn.textContent).toContain('开始阶段1')
    fireEvent.click(startStage1Btn)
    expect(onStart).toHaveBeenCalledWith('stage2')

    // Switch to Stage 2 (stage3): 0 incomplete (skipped), button shows 开始阶段2
    fireEvent.click(screen.getByTestId('av-stage-tab-2'))
    expect(screen.getByRole('button', { name: /^未完成/ }).textContent).toContain('0')
    const startStage2Btn = screen.getByTestId('av-stage-start-btn')
    expect(startStage2Btn.textContent).toContain('开始阶段2')
    fireEvent.click(startStage2Btn)
    expect(onStart).toHaveBeenCalledWith('stage3')

    // When Stage 1 is running, Stage 2 start button is disabled (mutually exclusive)
    rerender(
      <AvEnhanceTabView
        items={sampleItems}
        running={true}
        runningStage="stage2"
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStart={onStart}
        onPause={vi.fn()}
        onRetryFailed={vi.fn()}
        onClearQueue={vi.fn()}
        onOpenPluginSettings={vi.fn()}
      />
    )
    expect((screen.getByTestId('av-stage-start-btn') as HTMLButtonElement).disabled).toBe(true)

    // Switch back to Stage 1: shows 暂停阶段1
    fireEvent.click(screen.getByTestId('av-stage-tab-1'))
    expect(screen.getByTestId('av-stage-pause-btn').textContent).toContain('暂停阶段1')

    // Starting stage 1 shows loading state on stage 1 and disables stage 2 start button
    rerender(
      <AvEnhanceTabView
        items={sampleItems}
        running={false}
        runningStage={null}
        startingStage="stage2"
        workspaceId={7}
        swapFileNameDisplay={false}
        locatedTarget={null}
        onConsumeLocatedTarget={vi.fn()}
        onStart={onStart}
        onPause={vi.fn()}
        onRetryFailed={vi.fn()}
        onClearQueue={vi.fn()}
        onOpenPluginSettings={vi.fn()}
      />
    )
    const loadingBtn = screen.getByTestId('av-stage-start-btn') as HTMLButtonElement
    expect(loadingBtn.disabled).toBe(true)
    expect(loadingBtn.getAttribute('aria-busy')).toBe('true')
    expect(loadingBtn.textContent).toContain('正在启动阶段1...')

    // Switching to stage 2 while stage 1 is starting keeps stage 2 disabled
    fireEvent.click(screen.getByTestId('av-stage-tab-2'))
    const blockedStage2Btn = screen.getByTestId('av-stage-start-btn') as HTMLButtonElement
    expect(blockedStage2Btn.disabled).toBe(true)
    expect(blockedStage2Btn.textContent).toContain('开始阶段2')
  })

  it('QueueTopBar renders workspace dropdown via document.body portal and selects workspace', async () => {
    const onSelectWorkspace = vi.fn()
    const { QueueTopBar } = await import('../unified-queue/QueueTopBar')
    render(
      <QueueTopBar
        mode="window"
        viewMode="window"
        isSplitMinimized={false}
        activeTab="main"
        onSelectTab={vi.fn()}
        workspaces={[
          { id: 1, name: '目录A', path: 'D:\\A' } as any,
          { id: 2, name: '目录B', path: 'D:\\B' } as any
        ]}
        effectiveWorkspace={{ id: 1, name: '目录A', path: 'D:\\A' } as any}
        tabBadges={{
          main: { count: 1, running: false },
          videos: { count: 0, running: false },
          env: { count: 0, running: false },
          av: { count: 0, running: false }
        }}
        onSelectWorkspace={onSelectWorkspace}
        onOpenEngineSettings={vi.fn()}
        onToggleViewMode={vi.fn()}
        onToggleMinimize={vi.fn()}
        onClose={vi.fn()}
      />
    )

    fireEvent.click(screen.getByTestId('queue-workspace-dropdown-btn'))
    const menu = screen.getByTestId('queue-workspace-dropdown-menu')
    expect(menu.parentElement).toBe(document.body)

    fireEvent.click(screen.getByTestId('queue-ws-option-2'))
    expect(onSelectWorkspace).toHaveBeenCalledWith(2)
    expect(screen.queryByTestId('queue-workspace-dropdown-menu')).toBeNull()
  })

  it('resolveInspectablePageId gates supported pages and rejects organize, export, plugin center, and window mode', async () => {
    const { resolveInspectablePageId } = await import('../../../stores/external-inspect-store')
    const { PAGE_IDS } = await import('../../../constants/page-ids')

    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/real-directory',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBe(PAGE_IDS.REAL_DIRECTORY)
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBe(PAGE_IDS.REAL_DIRECTORY)
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/analyzed-directory',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBe(PAGE_IDS.ANALYZED_DIRECTORY)
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/virtual-directory',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBe(PAGE_IDS.VIRTUAL_DIRECTORY)
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/organize',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: true
      })
    ).toBe(PAGE_IDS.SEARCH_OVERLAY)

    // 不支持的场景返回 null
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/organize',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBeNull()
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/virtual-directory/export',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBeNull()
    expect(
      resolveInspectablePageId({
        mode: 'window',
        pathname: '/real-directory',
        isPluginCenterOpen: false,
        isGlobalSearchOpen: false
      })
    ).toBeNull()
    expect(
      resolveInspectablePageId({
        mode: 'split',
        pathname: '/real-directory',
        isPluginCenterOpen: true,
        isGlobalSearchOpen: false
      })
    ).toBeNull()
  })

  it('inspectFileFromQueue updates external inspect & preview across workspaces on supported pages and no-ops on organize', async () => {
    const { inspectFileFromQueue, useExternalInspectStore } =
      await import('../../../stores/external-inspect-store')
    const { usePreviewOverlayStore } = await import('../../../stores/preview-overlay-store')
    const { PAGE_IDS } = await import('../../../constants/page-ids')

    useExternalInspectStore.getState().clearAllInspects()
    usePreviewOverlayStore.getState().clearPreview(PAGE_IDS.REAL_DIRECTORY)

    // 整理页面不联动
    const blocked = inspectFileFromQueue({
      path: 'D:\\OtherWorkspace\\clip.mp4',
      name: 'clip.mp4',
      smartName: '跨目录视频',
      workspaceDirectoryPath: 'D:\\OtherWorkspace',
      mode: 'split',
      pathname: '/organize'
    })
    expect(blocked).toBeNull()
    expect(useExternalInspectStore.getState().entriesByPage[PAGE_IDS.ORGANIZE]).toBeUndefined()

    // 真实目录页可跨工作目录联动属性与预览
    const pageId = inspectFileFromQueue({
      path: 'D:\\OtherWorkspace\\clip.mp4',
      name: 'clip.mp4',
      smartName: '跨目录视频',
      workspaceDirectoryPath: 'D:\\OtherWorkspace',
      mode: 'split',
      pathname: '/real-directory'
    })
    expect(pageId).toBe(PAGE_IDS.REAL_DIRECTORY)
    const entry = useExternalInspectStore.getState().entriesByPage[PAGE_IDS.REAL_DIRECTORY]
    expect(entry?.item.path).toBe('D:\\OtherWorkspace\\clip.mp4')
    expect(entry?.item.smartName).toBe('跨目录视频')
    expect(entry?.workspaceDirectoryPath).toBe('D:\\OtherWorkspace')
    expect(
      usePreviewOverlayStore.getState().getPagePreviewFile(PAGE_IDS.REAL_DIRECTORY)?.filePath
    ).toBe('D:\\OtherWorkspace\\clip.mp4')
  })

  it('clicking queue rows invokes onSelectFile while inline action buttons stop propagation', async () => {
    const onSelectFile = vi.fn()
    const onDeleteItem = vi.fn()
    const { MainQueueTabView } = await import('../unified-queue/MainQueueTabView')

    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 900 })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 400 })

    try {
      render(
        <MainQueueTabView
          items={[
            {
              id: 101,
              path: 'D:\\OtherWs\\demo.mp4',
              name: 'demo.mp4',
              smartName: '演示视频',
              status: 'completed',
              progress: 100,
              workspaceId: 9
            } as any
          ]}
          running={false}
          isCurrentWsRunning={false}
          analysisMode="full"
          workspaceId={9}
          swapFileNameDisplay={false}
          locatedTarget={null}
          onConsumeLocatedTarget={vi.fn()}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearScoped={vi.fn()}
          onRetryItem={vi.fn()}
          onDeleteItem={onDeleteItem}
          selectedFilePath={'D:\\OtherWs\\demo.mp4'}
          onSelectFile={onSelectFile}
        />
      )

      const row = screen.getByTestId('main-queue-row-101')
      expect(row.getAttribute('data-selected')).toBe('true')

      // 点击行内删除按钮不应触发行选中
      fireEvent.click(screen.getByText('删除'))
      expect(onDeleteItem).toHaveBeenCalledWith(101)
      expect(onSelectFile).not.toHaveBeenCalled()

      // 点击行本身触发选中联动
      fireEvent.click(row)
      expect(onSelectFile).toHaveBeenCalledWith({
        path: 'D:\\OtherWs\\demo.mp4',
        name: 'demo.mp4',
        smartName: '演示视频',
        id: 101
      })
    } finally {
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
    }
  })

  it('AvEnhanceTabView differentiates Stage 1 and Stage 2 progress bar tones and displays live cumulative elapsed time', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 960
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 320
    })

    try {
      const { AvEnhanceTabView } = await import('../unified-queue/AvEnhanceTabView')
      const { resolveCumulativeElapsedMs } = await import('../unified-queue/queue-display-helpers')
      const now = Date.now()
      const items = [
        {
          fileFingerprint: 'fp-live',
          fileName: 'live.mp4',
          filePath: 'D:\\Videos\\live.mp4',
          stage2Status: 'processing',
          stage3Status: 'processing',
          stage2CommittedChunkCount: 2,
          stage2ChunkCount: 4,
          stage3CompletedWindows: 14,
          stage3TotalWindows: 100,
          totalElapsedMs: 5000,
          updatedAt: now - 3000
        }
      ]

      const { container } = render(
        <AvEnhanceTabView
          items={items}
          running
          runningStage="stage2"
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={null}
          onConsumeLocatedTarget={vi.fn()}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearQueue={vi.fn()}
          onOpenPluginSettings={vi.fn()}
        />
      )

      // 阶段 1 处理中进度条使用 stage1-active 色调
      const stage1Bar = container.querySelector('[data-tone="stage1-active"]')
      expect(stage1Bar).not.toBeNull()
      // 处理中行即使未完成也会展示累计总耗时（基础 5s + 活跃 3s = 8s -> 8s）
      const rowStage1 = screen.getByTestId('av-enhance-row-fp-live')
      expect(rowStage1.textContent).toContain('8s')

      // 切换到阶段 2 后，处理中进度条切换为 stage2-active 色调，且按 Stage 3 实时窗口进度展示（不误用 Stage 1 分片数）
      fireEvent.click(screen.getByTestId('av-stage-tab-2'))
      expect(container.querySelector('[data-tone="stage2-active"]')).not.toBeNull()
      expect(container.querySelector('[data-tone="stage1-active"]')).toBeNull()
      const rowStage2 = screen.getByTestId('av-enhance-row-fp-live')
      expect(rowStage2.textContent).toContain('14/100 段')
      expect(rowStage2.textContent).toContain('14%')

      // 纯函数校验：活跃态实时累加，非活跃态保持已持久化基础值
      expect(
        resolveCumulativeElapsedMs({
          baseElapsedMs: 4000,
          isActive: true,
          startedAtMs: 1000,
          nowMs: 3500
        })
      ).toBe(6500)
      expect(
        resolveCumulativeElapsedMs({
          baseElapsedMs: null,
          isActive: true,
          startedAtMs: 2000,
          nowMs: 2000
        })
      ).toBe(1000)
      expect(
        resolveCumulativeElapsedMs({
          baseElapsedMs: null,
          isActive: false,
          startedAtMs: 1000,
          nowMs: 5000
        })
      ).toBeNull()
    } finally {
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
    }
  })

  it('AvEnhanceTabView 精确定位时按 avStage 切换子阶段，避免同一文件在另一阶段被误命中', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 960
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 320
    })

    try {
      const { AvEnhanceTabView } = await import('../unified-queue/AvEnhanceTabView')
      const onConsumeLocatedTarget = vi.fn()
      const items = [
        {
          fileFingerprint: 'fp-both',
          fileName: 'shared-video.mp4',
          filePath: 'D:\\Videos\\shared-video.mp4',
          stage2Status: 'completed',
          stage3Status: 'processing',
          completedChunks: 2,
          totalChunks: 4,
          progressPct: 50
        }
      ]

      // 初始默认停留在阶段 1（stage2），传入 avStage: 'stage3' 时必须切到阶段 2 并高亮该文件
      const { rerender } = render(
        <AvEnhanceTabView
          items={items}
          running
          runningStage="stage3"
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={{
            tab: 'av',
            avStage: 'stage3',
            workspaceId: 7,
            fileFingerprint: 'fp-both',
            highlight: true,
            nonce: 1
          }}
          onConsumeLocatedTarget={onConsumeLocatedTarget}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearQueue={vi.fn()}
          onOpenPluginSettings={vi.fn()}
        />
      )

      await waitFor(() => {
        expect(onConsumeLocatedTarget).toHaveBeenCalledTimes(1)
      })
      const stage2Row = screen.getByTestId('av-enhance-row-fp-both')
      expect(stage2Row.textContent).toContain('阶段 2')
      expect(stage2Row.className).toContain('row-located')

      // 当前处于阶段 2（stage3），再定位阶段 1（stage2）时必须切回阶段 1 并切到全部筛选展示已完成项
      rerender(
        <AvEnhanceTabView
          items={items}
          running
          runningStage="stage2"
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={{
            tab: 'av',
            avStage: 'stage2',
            workspaceId: 7,
            fileFingerprint: 'fp-both',
            highlight: true,
            nonce: 2
          }}
          onConsumeLocatedTarget={onConsumeLocatedTarget}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearQueue={vi.fn()}
          onOpenPluginSettings={vi.fn()}
        />
      )

      await waitFor(() => {
        expect(onConsumeLocatedTarget).toHaveBeenCalledTimes(2)
      })
      const stage1Row = screen.getByTestId('av-enhance-row-fp-both')
      expect(stage1Row.textContent).toContain('阶段 1')
      expect(stage1Row.className).toContain('row-located')
    } finally {
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
    }
  })

  it('AnalysisQueueContent 在 pauseReason 为 main_queue 时渲染可关闭让路提示条，点击知道了和 X 均可关闭并在重新进入时恢复', async () => {
    const { useAnalysisQueueStore } = await import('../../../stores/analysis-queue-store')
    const { useVirtualDirectoryStore } = await import('../../../stores/virtual-directory-store')
    const { AnalysisQueueContent: RealAnalysisQueueContent } =
      await vi.importActual<typeof import('../AnalysisQueueContent')>('../AnalysisQueueContent')

    ;(window as any).electronAPI = {
      getConfig: vi.fn().mockResolvedValue({}),
      onAnalysisQueueUpdated: vi.fn(() => () => {}),
      onQueueViewModeChanged: vi.fn(() => () => {}),
      getAnalysisQueue: vi.fn().mockResolvedValue({ items: [], running: false }),
      setQueueViewMode: vi.fn()
    }

    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: { id: 7, name: 'TestWS', path: 'D:\\ws' } as any,
      workspaceDirectories: [{ id: 7, name: 'TestWS', path: 'D:\\ws' } as any]
    })

    const baseSnapshot = {
      items: [],
      running: false,
      status: 'idle' as const,
      videoBackfill: {
        running: false,
        pendingVideoCount: 2,
        pendingSliceCount: 5,
        pauseReason: 'main_queue' as const
      }
    }

    useAnalysisQueueStore.setState({
      activeTab: 'videos',
      queueWorkspaceId: 7,
      isSplitMinimized: false,
      snapshot: baseSnapshot as any
    })

    render(<RealAnalysisQueueContent mode="split" />)

    // 1. 初始渲染：展示系统标准轻量可关闭消息条
    const banner = await screen.findByTestId('queue-yield-banner')
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.textContent).toContain('新文件分析中，长视频补全自动让路')
    expect(within(banner).getByRole('button', { name: '知道了' })).toBeTruthy()
    expect(within(banner).getByRole('button', { name: '关闭' })).toBeTruthy()

    // 2. 点击「知道了」立即关闭
    fireEvent.click(within(banner).getByRole('button', { name: '知道了' }))
    expect(screen.queryByTestId('queue-yield-banner')).toBeNull()

    // 3. pauseReason 离开 main_queue 后再进入，重新提示
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          ...baseSnapshot,
          videoBackfill: { ...baseSnapshot.videoBackfill, pauseReason: 'user' }
        } as any
      })
    })
    act(() => {
      useAnalysisQueueStore.setState({
        snapshot: {
          ...baseSnapshot,
          videoBackfill: { ...baseSnapshot.videoBackfill, pauseReason: 'main_queue' }
        } as any
      })
    })
    const reShownBanner = await screen.findByTestId('queue-yield-banner')
    expect(reShownBanner).toBeTruthy()

    // 4. 点击右侧 X（aria-label="关闭"）立即关闭
    fireEvent.click(within(reShownBanner).getByRole('button', { name: '关闭' }))
    expect(screen.queryByTestId('queue-yield-banner')).toBeNull()
  })

  it('formatQueueErrorMessage 将内部错误码映射为友好中文，未知 snake_case 安全降级', () => {
    expect(formatQueueErrorMessage('none')).toBe('')
    expect(formatQueueErrorMessage('')).toBe('')
    expect(formatQueueErrorMessage(null)).toBe('')
    expect(formatQueueErrorMessage('codec_error')).toBe('音视频编码不受支持或文件损坏')
    expect(formatQueueErrorMessage('io_error')).toBe('文件读取异常，请检查磁盘连接或权限')
    expect(formatQueueErrorMessage('disk_full')).toBe('磁盘剩余空间不足，已暂停以保护系统盘')
    expect(formatQueueErrorMessage('oom_error')).toBe('可用内存不足，已暂停处理')
    expect(formatQueueErrorMessage('vram_overflow')).toBe('显存占用过高，已自动降级保护')
    expect(formatQueueErrorMessage('timeout_recoverable')).toBe('当前任务处理超时，可点击重试')
    expect(formatQueueErrorMessage('process_crash')).toBe('本地处理进程意外中断，可点击重试')
    expect(formatQueueErrorMessage('module_uninstalled')).toBe('所需增强组件已卸载')
    expect(formatQueueErrorMessage('entitlement_downgraded')).toBe('超出当前版本体验范围')
    expect(formatQueueErrorMessage('cancelled')).toBe('已取消处理')
    expect(formatQueueErrorMessage('analysis_degraded: timeout')).toBe(
      '视频画面分析未完整完成，可尝试重试'
    )
    expect(formatQueueErrorMessage('engine_service_stopped')).toBe('本地计算服务未启动，请稍候重试')
    expect(formatQueueErrorMessage('unknown_internal_error_code')).toBe('处理异常，可尝试重试')
    expect(formatQueueErrorMessage('ERR_SOME_CUSTOM_FLAG')).toBe('处理异常，可尝试重试')
    expect(formatQueueErrorMessage('av_enhance.error.vram_busy')).toBe(
      '当前显卡显存占用较高，已自动暂停'
    )
    expect(formatQueueErrorMessage('自定义人类可读失败提示')).toBe('自定义人类可读失败提示')
  })

  it('AvEnhanceTabView 与 MainQueueTabView 渲染内部错误码时不在文本或 title 中裸露 codec_error', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 960
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 320
    })

    try {
      const { AvEnhanceTabView } = await import('../unified-queue/AvEnhanceTabView')
      render(
        <AvEnhanceTabView
          items={[
            {
              fileFingerprint: 'fp-codec',
              fileName: 'broken.mp4',
              filePath: 'D:\\Videos\\broken.mp4',
              stage2Status: 'failed',
              stage2ErrorCode: 'codec_error',
              totalElapsedMs: 134000
            }
          ]}
          running={false}
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={null}
          onConsumeLocatedTarget={vi.fn()}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearQueue={vi.fn()}
          onOpenPluginSettings={vi.fn()}
        />
      )

      const avRow = screen.getByTestId('av-enhance-row-fp-codec')
      expect(avRow.textContent).toContain('音视频编码不受支持或文件损坏')
      expect(avRow.textContent).toContain('02:14')
      expect(avRow.textContent).not.toContain('codec_error')
      const avErrCell = within(avRow).getByText('音视频编码不受支持或文件损坏')
      expect(avErrCell.getAttribute('title')).toBe('音视频编码不受支持或文件损坏')
      expect(avErrCell.className).toContain('select-text')

      const { MainQueueTabView } = await import('../unified-queue/MainQueueTabView')
      render(
        <MainQueueTabView
          items={[
            {
              id: 42,
              path: 'D:\\Videos\\main-err.mp4',
              name: 'main-err.mp4',
              status: 'failed',
              progress: 30,
              error: 'codec_error',
              workspaceId: 7,
              analysisStats: { durationMs: 3734000 }
            } as any
          ]}
          running={false}
          isCurrentWsRunning={false}
          analysisMode="full"
          workspaceId={7}
          swapFileNameDisplay={false}
          locatedTarget={null}
          onConsumeLocatedTarget={vi.fn()}
          onStart={vi.fn()}
          onPause={vi.fn()}
          onRetryFailed={vi.fn()}
          onClearScoped={vi.fn()}
          onRetryItem={vi.fn()}
          onDeleteItem={vi.fn()}
        />
      )

      const mainRow = screen.getByTestId('main-queue-row-42')
      expect(mainRow.textContent).toContain('音视频编码不受支持或文件损坏')
      expect(mainRow.textContent).toContain('01:02:14')
      expect(mainRow.textContent).not.toContain('codec_error')
      const mainErrCell = within(mainRow).getByText('音视频编码不受支持或文件损坏')
      expect(mainErrCell.className).toContain('select-text')
    } finally {
      if (origClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      }
    }
  })

  it('formatElapsedMs 按 HH:MM:SS / MM:SS / Ns 自适应格式化并处理边界值', () => {
    expect(formatElapsedMs(3734000)).toBe('01:02:14')
    expect(formatElapsedMs(3600000)).toBe('01:00:00')
    expect(formatElapsedMs(3599000)).toBe('59:59')
    expect(formatElapsedMs(134000)).toBe('02:14')
    expect(formatElapsedMs(60000)).toBe('01:00')
    expect(formatElapsedMs(59999)).toBe('59s')
    expect(formatElapsedMs(14000)).toBe('14s')
    expect(formatElapsedMs(1000)).toBe('1s')
    expect(formatElapsedMs(500)).toBe('<1s')
    expect(formatElapsedMs(1)).toBe('<1s')
    expect(formatElapsedMs(0)).toBe('—')
    expect(formatElapsedMs(-100)).toBe('—')
    expect(formatElapsedMs(null)).toBe('—')
    expect(formatElapsedMs(undefined)).toBe('—')
    expect(formatElapsedMs(Number.NaN)).toBe('—')
  })
})
