import React from 'react'
import { render, renderHook, act } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { ThumbProtocolAdapter } from '@pro/perf/thumb-protocol-adapter'
import {
  FloatingVideoPreviewHost as StubFloatingVideoPreviewHost,
  floatingVideoPreviewController as stubFloatingVideoPreviewController
} from '../../../../../shared/pro-stub/perf/floating-video-preview'
import { ThumbProtocolAdapter as StubThumbProtocolAdapter } from '../../../../../shared/pro-stub/perf/thumb-protocol-adapter'
import { useNavigationHistory } from '../../VirtualDirectory/hooks/useNavigationHistory'
import { useFileListKeyboardNav } from '../hooks/useFileListKeyboardNav'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { SearchListCardPure } from '../components/SearchListCard'

describe('FileList Dual-Axis Review Closure (P1 + P2 Regression)', () => {
  const isPathEqual = (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase()
  const normalizeForCache = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')

  beforeEach(() => {
    if (!window.electronAPI) {
      ;(window as any).electronAPI = {}
    }
    window.electronAPI.utils = {
      isPathEqual,
      isSubPath: () => false,
      stripTrailingSlash: (p: string) => p,
      normalizeForCache,
      getPlatform: () => 'win32',
      openFileWithDefaultApp: vi.fn().mockResolvedValue(undefined)
    } as any
    usePreviewOverlayStore.setState({ activePageId: null as any, isQuickLookActive: false })
  })

  it('coalesces concurrent refreshWhitelist() calls in ThumbProtocolAdapter without dropping workspace updates', async () => {
    let resolveFirst!: (val: string[]) => void
    let callCount = 0
    const getWorkspacePaths = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<string[]>(resolve => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(['D:\\ws-initial', 'D:\\ws-added'])
    })

    const adapter = new ThumbProtocolAdapter({
      getWorkspacePaths,
      getCommonThumbnailsDir: () => 'D:\\common\\thumbnails',
      createNativeThumbnail: async () => null,
      renderWithSharp: async () => null
    })

    const p1 = adapter.refreshWhitelist()
    // 在首次刷新尚未返回时触发工作区新增刷新请求
    const p2 = adapter.refreshWhitelist()
    resolveFirst(['D:\\ws-initial'])

    await Promise.all([p1, p2])
    expect(callCount).toBe(2)
    expect(adapter.isPathAllowed('D:\\ws-added\\photo.jpg')).toBe(true)
  })

  it('skips Space QuickLook safely without throwing or falling back when pageId and activePageId are both missing', () => {
    const toggleSpy = vi.spyOn(usePreviewOverlayStore.getState(), 'toggleQuickLook')
    const propsRef = {
      current: {
        items: [{ path: 'D:/a/demo.png', name: 'demo.png', extension: 'png' } as any],
        viewMode: 'list',
        getLatestSelectedFiles: () => [],
        gridCardWidth: 200,
        gridShowFullFileName: false
      }
    }

    const { result } = renderHook(() =>
      useFileListKeyboardNav({
        propsRef,
        activeItem: propsRef.current.items[0],
        containerSize: { width: 800, height: 600 },
        pageId: undefined,
        lastSelectedIndexRef: { current: 0 },
        isPathEqual,
        normalizeForCache,
        emitSelection: vi.fn(),
        scrollToIndex: vi.fn()
      })
    )

    act(() => {
      result.current.handleKeyDown({
        key: ' ',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: document.createElement('div'),
        preventDefault: vi.fn()
      } as any)
    })

    expect(toggleSpy).not.toHaveBeenCalled()
    toggleSpy.mockRestore()
  })

  it('prefers cached analysis representative frame in VideoChunkFrame before calling ffmpeg extractVideoFrame', () => {
    const extractSpy = vi
      .fn()
      .mockResolvedValue({ success: true, dataUrl: 'data:image/webp;base64,from-ffmpeg' })
    ;(window.electronAPI as any).extractVideoFrame = extractSpy

    const { container } = render(
      <SearchListCardPure
        item={
          {
            id: 'v-1',
            path: 'D:\\videos\\clip.mp4',
            name: 'clip.mp4',
            extension: 'mp4',
            size: 10240,
            matchedChunks: [
              {
                chunkIndex: 0,
                startSec: 10,
                endSec: 20,
                repPtsSec: 12,
                thumbnailPath: 'data:image/webp;base64,cached-rep-frame'
              }
            ]
          } as any
        }
        safeItemName="clip.mp4"
        formatFileSize={() => '10 KB'}
        onItemClick={vi.fn()}
        onContextMenu={vi.fn()}
        onDoubleClick={vi.fn()}
        isSelected={false}
        isActive={false}
        index={0}
      />
    )

    const img = container.querySelector('img[src="data:image/webp;base64,cached-rep-frame"]')
    expect(img).not.toBeNull()
    expect(extractSpy).not.toHaveBeenCalled()
  })

  it('matches Pro call-site signatures in open-source pro-stub/perf modules', async () => {
    const containerRef = { current: document.createElement('div') }
    const { container } = render(<StubFloatingVideoPreviewHost containerRef={containerRef} />)
    expect(container.firstChild).toBeNull()

    expect(typeof stubFloatingVideoPreviewController.hide).toBe('function')
    expect(typeof stubFloatingVideoPreviewController.getActiveState).toBe('function')
    expect(stubFloatingVideoPreviewController.getActiveState()).toBeNull()
    stubFloatingVideoPreviewController.scheduleHover(
      {
        filePath: 'D:\\v\\a.mp4',
        seekSec: 1,
        videoSrc: 'file:///D:/v/a.mp4#t=1',
        anchorEl: containerRef.current
      },
      100
    )
    stubFloatingVideoPreviewController.hide()

    const stubAdapter = new StubThumbProtocolAdapter({
      getWorkspacePaths: async () => [],
      getCommonThumbnailsDir: () => '',
      createNativeThumbnail: async () => null,
      renderWithSharp: async () => null
    })
    const resp = await stubAdapter.handleRequest(new Request('http://localhost/thumb'))
    expect(resp.status).toBe(404)
  })

  it('resets VirtualDirectory navigationTrigger to push immediately after Back completes (no 1-frame lag)', () => {
    let currentPath = 'Root'
    const handleVirtualNavigate = vi.fn((next: string) => {
      currentPath = next
    })

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) =>
        useNavigationHistory({
          selectedId: 1,
          virtualCurrentPath: path,
          handleVirtualNavigate
        }),
      { initialProps: { path: currentPath } }
    )

    // 1. 进入子目录 A（push）
    rerender({ path: 'Root\\A' })
    expect(result.current.navigationTrigger).toBe('push')

    // 2. 点击后退回到 Root（pop，随后 useEffect 立即将 isHistoryNavigation 复位为 false）
    act(() => {
      result.current.handleBack()
    })
    rerender({ path: 'Root' })
    expect(result.current.navigationTrigger).toBe('push')

    // 3. 紧接着重新点击进入子目录 A：首帧即为 'push'，不会误判为 'pop'
    rerender({ path: 'Root\\A' })
    expect(result.current.navigationTrigger).toBe('push')
  })
})
