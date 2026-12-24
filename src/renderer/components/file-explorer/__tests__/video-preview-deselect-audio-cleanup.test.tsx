import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { PAGE_IDS } from '../../../constants/page-ids'
import { usePreviewOverlayStore } from '../../../stores/preview-overlay-store'
import { useSearchStore } from '../../../stores/search-store'
import { ViewVisibilityContext } from '../../../lib/view-visibility'
import { FileExplorerLayout } from '../FileExplorerLayout'
import { SplitPreviewPanel } from '../SplitPreviewPanel'
import { releaseVideoElementMedia } from '../hooks/useVideoStreamPlayback'

vi.mock('@app/languages', () => {
  const scope = { activeLanguage: 'zh', on: vi.fn(), off: vi.fn(), t: (key: string) => key }
  return {
    default: scope,
    t: (key: string) => key,
    i18nScope: scope
  }
})

vi.mock('../../common/SupportedFormats', () => ({
  SupportedFormats: () => <div data-testid="mock-supported-formats" />
}))

vi.mock('../FileList', () => ({
  FileList: () => <div data-testid="mock-file-list" />
}))

vi.mock('../FileDetailsPanel', () => ({
  FileDetailsPanel: () => <div data-testid="mock-details-panel" />
}))

vi.mock('../PreviewContentLazy', () => ({
  PreviewContent: ({ filePath }: { filePath: string }) => (
    <div data-testid="mock-preview-content" data-path={filePath}>
      {filePath}
    </div>
  )
}))

vi.mock('../hooks/usePreviewContent', () => ({
  usePreviewContent: () => ({
    showRawText: false,
    setShowRawText: vi.fn(),
    rawTextContent: null,
    isTextLoading: false,
    isTextCapable: false,
    showSwitch: false
  })
}))

vi.mock('../hooks/useFileMultimodalContent', () => ({
  useFileMultimodalContent: () => ({ multimodalContent: null })
}))

vi.mock('../hooks/useIsPrivateFile', () => ({
  useIsPrivateFile: () => false
}))

const mockVideoFile: any = {
  id: 'video-1',
  name: 'demo.mp4',
  path: 'D:/videos/demo.mp4',
  extension: 'mp4',
  size: 1024 * 1024,
  isDirectory: false
}

describe('Video preview deselect & double-audio cleanup regression', () => {
  beforeEach(() => {
    usePreviewOverlayStore.getState().resetAllPageStates?.()
    usePreviewOverlayStore.setState({
      isOpen: false,
      filePath: '',
      fileName: '',
      extension: '',
      activePageId: '',
      previewMode: 'split',
      pageStates: {}
    })
    useSearchStore.setState({ globalSearchKeyword: '' })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('clears preview immediately when activeItem transitions from video to null even without showPreviewPanel prop', () => {
    act(() => {
      usePreviewOverlayStore
        .getState()
        .openPreview(mockVideoFile.path, mockVideoFile.name, 'mp4', PAGE_IDS.REAL_DIRECTORY)
    })

    const { rerender } = render(
      <MemoryRouter initialEntries={['/']}>
        <FileExplorerLayout
          files={[mockVideoFile]}
          activeItem={mockVideoFile}
          pageId={PAGE_IDS.REAL_DIRECTORY}
        />
      </MemoryRouter>
    )

    expect(usePreviewOverlayStore.getState().pageStates[PAGE_IDS.REAL_DIRECTORY]?.filePath).toBe(
      mockVideoFile.path
    )

    // 取消选中视频（activeItem -> null）
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <FileExplorerLayout
          files={[mockVideoFile]}
          activeItem={null}
          pageId={PAGE_IDS.REAL_DIRECTORY}
        />
      </MemoryRouter>
    )

    expect(usePreviewOverlayStore.getState().pageStates[PAGE_IDS.REAL_DIRECTORY]?.filePath).toBe('')
    expect(usePreviewOverlayStore.getState().filePath).toBe('')
  })

  it('suspends underlying SplitPreviewPanel when GlobalSearchOverlay is active to prevent dual video audio', () => {
    act(() => {
      usePreviewOverlayStore
        .getState()
        .openPreview(mockVideoFile.path, mockVideoFile.name, 'mp4', PAGE_IDS.REAL_DIRECTORY)
      usePreviewOverlayStore
        .getState()
        .openPreview(mockVideoFile.path, mockVideoFile.name, 'mp4', PAGE_IDS.SEARCH_OVERLAY)
    })

    render(
      <ViewVisibilityContext.Provider value={true}>
        <SplitPreviewPanel pageId={PAGE_IDS.REAL_DIRECTORY} />
        <SplitPreviewPanel pageId={PAGE_IDS.SEARCH_OVERLAY} />
      </ViewVisibilityContext.Provider>
    )

    // 搜索未激活时，底层目录预览正常挂载
    expect(screen.getAllByTestId('mock-preview-content').length).toBe(2)

    // 激活全域搜索浮层后，底层 RealDirectory 的 SplitPreviewPanel 自动挂起，只保留 SEARCH_OVERLAY 单个预览实例
    act(() => {
      useSearchStore.setState({ globalSearchKeyword: 'demo' })
    })

    const mounted = screen.getAllByTestId('mock-preview-content')
    expect(mounted.length).toBe(1)
  })

  it('releaseVideoElementMedia unconditionally mutes, pauses, strips src, and reloads media element', () => {
    const originalUserAgent = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/34.0.0 Chrome/132.0.0.0',
      configurable: true
    })

    try {
      const video = document.createElement('video')
      video.setAttribute('src', 'file:///D:/videos/demo.mp4')
      video.muted = false
      video.autoplay = true
      const pauseSpy = vi.spyOn(video, 'pause').mockImplementation(() => {})
      const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => {})

      releaseVideoElementMedia(video)

      expect(video.muted).toBe(true)
      expect(video.autoplay).toBe(false)
      expect(pauseSpy).toHaveBeenCalledTimes(1)
      expect(video.getAttribute('src')).toBeNull()
      expect(loadSpy).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true
      })
    }
  })
})
