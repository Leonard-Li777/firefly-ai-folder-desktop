// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'
import { isDirectoryLikeItem } from '../utils/item-type'
import { normalizeVirtualDirectoryFile } from '../VirtualDirectory/utils/vdir-file-normalize'
import {
  usePreviewOverlayStore,
  setCurrentVideoPlaybackTime,
  getCurrentVideoPlaybackTime
} from '../../../stores/preview-overlay-store'
import { PAGE_IDS } from '../../../constants/page-ids'
import { ViewVisibilityContext } from '../../../lib/view-visibility'
import { SplitPreviewPanel } from '../SplitPreviewPanel'
import { usePreviewContent } from '../hooks/usePreviewContent'
import { useFileDetails } from '../FileDetailsPanel/hooks/useFileDetails'

// Mock PreviewContentLazy，确保不可预览分支绝不挂载 PreviewContent
vi.mock('../PreviewContentLazy', () => ({
  PreviewContent: ({ filePath }: { filePath: string }) => (
    <div data-testid="mock-preview-content">{filePath}</div>
  )
}))

vi.mock('../PreviewToolbar', () => ({
  PreviewToolbar: () => <div data-testid="mock-preview-toolbar" />
}))

vi.mock('../../common/SupportedFormats', () => ({
  SupportedFormats: () => <div data-testid="mock-supported-formats" />
}))

vi.mock('../hooks/useIsPrivateFile', () => ({
  useIsPrivateFile: () => false
}))

function PreviewContentHookProbe({
  filePath,
  fileName,
  extension
}: {
  filePath: string
  fileName: string
  extension: string
}) {
  const { isTextCapable } = usePreviewContent({ filePath, fileName, extension })
  return <div data-testid="hook-probe">{String(isTextCapable)}</div>
}

function FileDetailsHookProbe({
  item,
  workspaceDirectoryPath
}: {
  item: any
  workspaceDirectoryPath: string
}) {
  useFileDetails(item, workspaceDirectoryPath)
  return <div data-testid="details-probe" />
}

describe('虚拟目录树文件切换与分栏预览防抖动同步 (v1.3 Spec AC)', () => {
  const getFileAnalysisResult = vi.fn().mockResolvedValue(null)
  const getDirectoryAnalysisResult = vi.fn().mockResolvedValue({ isAnalyzed: true })
  const openFileWithDefaultApp = vi.fn().mockResolvedValue(undefined)
  const mountSession = vi.fn().mockResolvedValue(true)

  beforeEach(() => {
    vi.clearAllMocks()
    setCurrentVideoPlaybackTime(undefined)
    usePreviewOverlayStore.setState({
      isOpen: false,
      filePath: '',
      fileName: '',
      extension: '',
      currentTime: undefined,
      highlightRange: undefined,
      previewMode: 'split',
      isQuickLookActive: false,
      quickLookRestoreMode: null,
      activePageId: '',
      pageStates: {}
    })
    ;(window as any).electronAPI = {
      getFileAnalysisResult,
      getDirectoryAnalysisResult,
      onAnalysisQueueUpdated: vi.fn(() => () => {}),
      preview: {
        mountSession,
        unmountSession: vi.fn().mockResolvedValue(true)
      },
      utils: {
        isPathEqual: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
        normalizeForCache: (p: string) => p.toLowerCase().replace(/[\\/]+$/, ''),
        openFileWithDefaultApp
      }
    }
  })

  afterEach(() => {
    cleanup()
  })

  describe('共享判定与文件归一化 (isDirectoryLikeItem & normalizeVirtualDirectoryFile)', () => {
    it('正确区分目录节点与带 subdirectories 空数组的树文件节点', () => {
      expect(isDirectoryLikeItem(null)).toBe(false)
      expect(isDirectoryLikeItem(undefined)).toBe(false)
      expect(isDirectoryLikeItem({ isDirectory: true, path: 'F:\\lilun\\Desktop' })).toBe(true)
      expect(
        isDirectoryLikeItem({ name: '软件快捷方式', subdirectories: [], files: [], fileCount: 3 })
      ).toBe(true)
      // 树文件节点显式带 isFile: true 与 subdirectories: []，必须判为文件
      expect(
        isDirectoryLikeItem({
          isFile: true,
          originalPath: 'F:\\lilun\\Desktop\\Cua Spaces.lnk',
          subdirectories: [],
          files: []
        })
      ).toBe(false)
    })

    it('无扩展名文件（含父目录带点号）不污染 extension，且优先保留 _rawName', () => {
      const noExt = normalizeVirtualDirectoryFile({
        fileId: 1,
        originalPath: 'C:\\my.proj\\README',
        _rawName: 'README',
        name: '项目说明',
        smartName: '项目说明'
      })
      expect(noExt.extension).toBe('')
      expect(noExt.name).toBe('README')
      expect(noExt.smartName).toBe('项目说明')

      const lnk = normalizeVirtualDirectoryFile({
        fileId: 2,
        originalPath: 'F:\\lilun\\Desktop\\FluxDown.lnk',
        name: 'FluxDown.lnk'
      })
      expect(lnk.extension).toBe('.lnk')
    })

    it('保留视频文件的 thumbnailPath（兼容 camelCase 与 snake_case），缺失时归一化为 undefined', () => {
      const videoCamel = normalizeVirtualDirectoryFile({
        fileId: 10,
        originalPath: 'D:\\videos\\clip.mp4',
        name: 'clip.mp4',
        thumbnailPath: '.VirtualDirectory/.thumbnail/fp-clip.webp'
      })
      expect(videoCamel.extension).toBe('.mp4')
      expect(videoCamel.thumbnailPath).toBe('.VirtualDirectory/.thumbnail/fp-clip.webp')

      const videoSnake = normalizeVirtualDirectoryFile({
        fileId: 11,
        originalPath: 'D:\\videos\\clip2.mkv',
        name: 'clip2.mkv',
        thumbnail_path: 'D:\\videos\\.VirtualDirectory\\.thumbnail\\fp-clip2.webp'
      })
      expect(videoSnake.thumbnailPath).toBe(
        'D:\\videos\\.VirtualDirectory\\.thumbnail\\fp-clip2.webp'
      )

      const blankFallback = normalizeVirtualDirectoryFile({
        fileId: 12,
        originalPath: 'D:\\videos\\plain.mp4',
        name: 'plain.mp4',
        thumbnailPath: '   ',
        thumbnail_path: '.VirtualDirectory/.thumbnail/fp-fallback.webp'
      })
      expect(blankFallback.thumbnailPath).toBe('.VirtualDirectory/.thumbnail/fp-fallback.webp')

      const noThumb = normalizeVirtualDirectoryFile({
        fileId: 13,
        originalPath: 'D:\\videos\\plain2.mp4',
        name: 'plain2.mp4',
        thumbnailPath: null
      })
      expect(noThumb.thumbnailPath).toBeUndefined()
    })
  })

  describe('AC-1：空路径零 IPC 与 KeepAlive 跨页 clearPreview 隔离', () => {
    it('filePath 为空字符串时 usePreviewContent 绝不调用 getFileAnalysisResult', () => {
      render(<PreviewContentHookProbe filePath="" fileName="" extension="" />)
      expect(getFileAnalysisResult).not.toHaveBeenCalled()
    })

    it('KeepAlive 跨页切回后 clearPreview(VDIR) 仅清空 VDIR 页状态，不误伤当前活跃页与视频进度', () => {
      const store = usePreviewOverlayStore.getState()
      store.openPreview('F:\\lilun\\Desktop\\a.pdf', 'a.pdf', 'pdf', PAGE_IDS.VIRTUAL_DIRECTORY)
      store.openPreview('F:\\lilun\\Desktop\\b.mp4', 'b.mp4', 'mp4', PAGE_IDS.REAL_DIRECTORY)
      setCurrentVideoPlaybackTime(42.5)

      usePreviewOverlayStore.getState().clearPreview(PAGE_IDS.VIRTUAL_DIRECTORY)

      const next = usePreviewOverlayStore.getState()
      expect(next.getPagePreviewFile(PAGE_IDS.VIRTUAL_DIRECTORY)).toBeNull()
      // 活跃页 RealDirectory 的预览与视频进度不受影响
      expect(next.activePageId).toBe(PAGE_IDS.REAL_DIRECTORY)
      expect(next.filePath).toBe('F:\\lilun\\Desktop\\b.mp4')
      expect(next.getPagePreviewFile(PAGE_IDS.REAL_DIRECTORY)?.filePath).toBe(
        'F:\\lilun\\Desktop\\b.mp4'
      )
      expect(getCurrentVideoPlaybackTime()).toBe(42.5)
    })
  })

  describe('AC-2：SplitPreviewPanel 轻量不可预览卡片与跨页响应式卸载', () => {
    it('连续切换两个 .lnk 文件时实时更新文件名且不挂载 PreviewContent，点击外部打开调用 1 次', () => {
      const onClose = vi.fn()
      const { rerender } = render(
        <SplitPreviewPanel
          pageId={PAGE_IDS.VIRTUAL_DIRECTORY}
          unsupportedFile={{
            filePath: 'F:\\lilun\\Desktop\\FluxDown.lnk',
            fileName: 'FluxDown.lnk',
            extension: 'lnk'
          }}
          onClose={onClose}
        />
      )

      expect(screen.queryByTestId('mock-preview-content')).toBeNull()
      expect(mountSession).not.toHaveBeenCalled()
      expect(screen.getByTestId('preview-close-button')).toBeTruthy()
      const nameEl = screen.getByTestId('split-preview-unsupported-filename')
      expect(nameEl.textContent).toBe('FluxDown.lnk')
      expect(nameEl.getAttribute('title')).toBe('FluxDown.lnk')
      expect(screen.getByTestId('split-preview-unsupported-extension').textContent).toContain('lnk')

      // 切换至第二个 .lnk 文件
      rerender(
        <SplitPreviewPanel
          pageId={PAGE_IDS.VIRTUAL_DIRECTORY}
          unsupportedFile={{
            filePath: 'F:\\lilun\\Desktop\\AWS Quick.lnk',
            fileName: 'AWS Quick.lnk',
            extension: 'lnk'
          }}
          onClose={onClose}
        />
      )
      expect(screen.getByTestId('split-preview-unsupported-filename').textContent).toBe(
        'AWS Quick.lnk'
      )

      fireEvent.click(screen.getByTestId('split-preview-open-external'))
      expect(openFileWithDefaultApp).toHaveBeenCalledTimes(1)
      expect(openFileWithDefaultApp).toHaveBeenCalledWith('F:\\lilun\\Desktop\\AWS Quick.lnk')
    })

    it('无扩展名不可预览文件隐藏扩展名行，清空 unsupportedFile 时回到空引导页', () => {
      const { rerender } = render(
        <SplitPreviewPanel
          pageId={PAGE_IDS.VIRTUAL_DIRECTORY}
          unsupportedFile={{
            filePath: 'C:\\my.proj\\README',
            fileName: 'README',
            extension: ''
          }}
        />
      )
      expect(screen.queryByTestId('split-preview-unsupported-extension')).toBeNull()

      rerender(<SplitPreviewPanel pageId={PAGE_IDS.VIRTUAL_DIRECTORY} unsupportedFile={null} />)
      expect(screen.queryByTestId('split-preview-unsupported')).toBeNull()
    })

    it('KeepAlive 跨页后非活跃页 clearPreview(VDIR) 立即触发 SplitPreviewPanel 卸载旧 PreviewContent', () => {
      const store = usePreviewOverlayStore.getState()
      store.openPreview('F:\\lilun\\Desktop\\a.pdf', 'a.pdf', 'pdf', PAGE_IDS.VIRTUAL_DIRECTORY)
      store.openPreview('F:\\lilun\\Desktop\\b.png', 'b.png', 'png', PAGE_IDS.REAL_DIRECTORY)

      render(
        <SplitPreviewPanel
          pageId={PAGE_IDS.VIRTUAL_DIRECTORY}
          unsupportedFile={{
            filePath: 'F:\\lilun\\Desktop\\Cua Spaces.lnk',
            fileName: 'Cua Spaces.lnk',
            extension: 'lnk'
          }}
        />
      )
      expect(screen.getByTestId('mock-preview-content').textContent).toBe(
        'F:\\lilun\\Desktop\\a.pdf'
      )

      act(() => {
        usePreviewOverlayStore.getState().clearPreview(PAGE_IDS.VIRTUAL_DIRECTORY)
      })

      expect(screen.queryByTestId('mock-preview-content')).toBeNull()
      expect(screen.getByTestId('split-preview-unsupported-filename').textContent).toBe(
        'Cua Spaces.lnk'
      )
    })

    it('KeepAlive 隐藏视图 (ViewVisibilityContext=false) 挂起 SplitPreviewPanel，切回可见时自动恢复', () => {
      const store = usePreviewOverlayStore.getState()
      store.openPreview('G:\\video\\demo.mp4', 'demo.mp4', 'mp4', PAGE_IDS.REAL_DIRECTORY)

      const { rerender } = render(
        <ViewVisibilityContext.Provider value={false}>
          <SplitPreviewPanel pageId={PAGE_IDS.REAL_DIRECTORY} />
        </ViewVisibilityContext.Provider>
      )

      expect(screen.queryByTestId('mock-preview-content')).toBeNull()

      rerender(
        <ViewVisibilityContext.Provider value={true}>
          <SplitPreviewPanel pageId={PAGE_IDS.REAL_DIRECTORY} />
        </ViewVisibilityContext.Provider>
      )

      expect(screen.getByTestId('mock-preview-content').textContent).toBe('G:\\video\\demo.mp4')
    })

    it('全屏预览打开时，非活跃页的 SplitPreviewPanel 也同步挂起，避免并发双预览会话', () => {
      const store = usePreviewOverlayStore.getState()
      store.openPreview('G:\\video\\demo.mp4', 'demo.mp4', 'mp4', PAGE_IDS.VIRTUAL_DIRECTORY)
      store.openPreview('G:\\video\\demo.mp4', 'demo.mp4', 'mp4', PAGE_IDS.REAL_DIRECTORY)
      usePreviewOverlayStore.setState({ isOpen: true, previewMode: 'fullscreen' })

      render(<SplitPreviewPanel pageId={PAGE_IDS.VIRTUAL_DIRECTORY} />)

      expect(screen.queryByTestId('mock-preview-content')).toBeNull()
    })
  })

  describe('AC-4：虚拟目录文件夹节点详情查询走目录接口而非文件接口', () => {
    it('传入 VirtualDirectoryNode 时调用 getDirectoryAnalysisResult 1 次、getFileAnalysisResult 0 次', async () => {
      await act(async () => {
        render(
          <FileDetailsHookProbe
            item={{ name: '快捷方式目录', subdirectories: [], files: [], fileCount: 5 }}
            workspaceDirectoryPath={'F:\\lilun\\Desktop'}
          />
        )
      })
      expect(getDirectoryAnalysisResult).toHaveBeenCalledTimes(1)
      expect(getDirectoryAnalysisResult).toHaveBeenCalledWith('F:\\lilun\\Desktop')
      expect(getFileAnalysisResult).not.toHaveBeenCalled()
    })
  })
})
