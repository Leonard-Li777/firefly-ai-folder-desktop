/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, renderHook, act } from '@testing-library/react'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { useFileListSelection } from '../hooks/useFileListSelection'
import { handleNativeFileDragStart } from '../components/native-drag-utils'
import { FloatingSelectionDock } from '@pro/perf/floating-selection-dock'
import { toast } from '../../../common/Toast'
import type { FileType } from '../types'

const makeFile = (name: string, idx: number, extra: Partial<FileType> = {}): FileType => ({
  id: String(idx + 1),
  name,
  path: `D:\\ws\\${name}`,
  parentPath: 'D:\\ws',
  size: 1024 * (idx + 1),
  extension: name.includes('.') ? name.split('.').pop() || '' : '',
  modifiedAt: new Date(),
  isDirectory: false,
  status: 1,
  isAnalyzed: true,
  ...extra
})

describe('Ticket 03 — Desktop UX (QuickLook, Keyboard, Native Drag, FloatingSelectionDock)', () => {
  const startNativeDragMock = vi.fn()
  const openFileWithDefaultAppMock = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    ;(window as any).electronAPI = {
      utils: {
        isPathEqual: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
        normalizeForCache: (p: string) => p.toLowerCase().replace(/[\\/]+$/, ''),
        startNativeDrag: startNativeDragMock,
        openFileWithDefaultApp: openFileWithDefaultAppMock
      }
    }
    usePreviewOverlayStore.setState({
      isOpen: false,
      filePath: '',
      fileName: '',
      extension: '',
      currentTime: undefined,
      highlightRange: undefined,
      activePageId: '',
      isQuickLookActive: false,
      quickLookRestoreMode: null,
      pageStates: {}
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('usePreviewOverlayStore.toggleQuickLook', () => {
    it('closed ↔ fullscreen 切换不污染持久化 preview_mode', () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
      usePreviewOverlayStore.setState({
        pageStates: { 'real-directory': { mode: 'closed' } }
      })

      usePreviewOverlayStore
        .getState()
        .toggleQuickLook(
          { filePath: 'D:\\ws\\a.pdf', fileName: 'a.pdf', extension: 'pdf' },
          'real-directory'
        )

      let state = usePreviewOverlayStore.getState()
      expect(state.isQuickLookActive).toBe(true)
      expect(state.isOpen).toBe(true)
      expect(state.pageStates['real-directory']?.mode).toBe('fullscreen')
      expect(state.quickLookRestoreMode).toBe('closed')
      expect(setItemSpy).not.toHaveBeenCalled()

      // 再次按 Space 退出 QuickLook，恢复 closed
      usePreviewOverlayStore
        .getState()
        .toggleQuickLook(
          { filePath: 'D:\\ws\\a.pdf', fileName: 'a.pdf', extension: 'pdf' },
          'real-directory'
        )

      state = usePreviewOverlayStore.getState()
      expect(state.isQuickLookActive).toBe(false)
      expect(state.isOpen).toBe(false)
      expect(state.pageStates['real-directory']?.mode).toBe('closed')
      expect(setItemSpy).not.toHaveBeenCalled()
    })

    it('split ↔ fullscreen 切换后恢复 split 且不写入 localStorage', () => {
      const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
      usePreviewOverlayStore.setState({
        pageStates: { 'analyzed-directory': { mode: 'split' } }
      })

      usePreviewOverlayStore
        .getState()
        .toggleQuickLook(
          { filePath: 'D:\\ws\\b.png', fileName: 'b.png', extension: 'png' },
          'analyzed-directory'
        )
      expect(usePreviewOverlayStore.getState().pageStates['analyzed-directory']?.mode).toBe(
        'fullscreen'
      )
      expect(usePreviewOverlayStore.getState().isQuickLookActive).toBe(true)

      usePreviewOverlayStore
        .getState()
        .toggleQuickLook(
          { filePath: 'D:\\ws\\b.png', fileName: 'b.png', extension: 'png' },
          'analyzed-directory'
        )
      expect(usePreviewOverlayStore.getState().pageStates['analyzed-directory']?.mode).toBe('split')
      expect(usePreviewOverlayStore.getState().isQuickLookActive).toBe(false)
      expect(setItemSpy).not.toHaveBeenCalled()
    })
  })

  describe('useFileListSelection 键盘导航、QuickLook 与 Type-ahead', () => {
    it('Grid 顶部行按 ArrowUp 保持原索引不回绕到最后一行', () => {
      const items = Array.from({ length: 8 }, (_, i) => makeFile(`file_${i}.png`, i))
      const onFileSelect = vi.fn()
      const containerRef = { current: document.createElement('div') }

      const { result } = renderHook(() =>
        useFileListSelection({
          items,
          selectedFiles: [items[1]],
          activeItem: items[1],
          onFileSelect,
          viewMode: 'grid',
          containerSize: { width: 800, height: 600 },
          containerRef,
          gridCardWidth: 200,
          pageId: 'real-directory'
        })
      )

      act(() => {
        result.current.handleKeyDown({
          key: 'ArrowUp',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })

      expect(onFileSelect).toHaveBeenCalledTimes(1)
      expect(onFileSelect.mock.calls[0][0]).toEqual([items[1]])
    })

    it('Shift+ArrowDown 连续扩展选区，Home / End 跳转首尾，Enter 打开目录或文件', () => {
      const dirItem = {
        id: 1,
        name: 'SubFolder',
        path: 'D:\\ws\\SubFolder',
        isDirectory: true
      } as any
      const items = [
        dirItem,
        makeFile('alpha.txt', 1),
        makeFile('beta.txt', 2),
        makeFile('gamma.txt', 3)
      ]
      const onFileSelect = vi.fn()
      const onDirectoryChange = vi.fn()
      const onFileDoubleClick = vi.fn()
      const containerRef = { current: document.createElement('div') }

      const { result, rerender } = renderHook(
        ({ activeItem }) =>
          useFileListSelection({
            items,
            selectedFiles: activeItem ? [activeItem] : [],
            activeItem,
            onFileSelect,
            onDirectoryChange,
            onFileDoubleClick,
            viewMode: 'list',
            containerSize: { width: 800, height: 600 },
            containerRef,
            pageId: 'real-directory'
          }),
        { initialProps: { activeItem: items[0] as any } }
      )

      // Enter on directory -> onDirectoryChange
      act(() => {
        result.current.handleKeyDown({
          key: 'Enter',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(onDirectoryChange).toHaveBeenCalledWith('D:\\ws\\SubFolder')

      // Shift+ArrowDown from index 0 -> selects [0, 1]
      act(() => {
        result.current.handleKeyDown({
          key: 'ArrowDown',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: true,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(onFileSelect).toHaveBeenLastCalledWith([items[0], items[1]], true)

      // End -> jumps to last item
      act(() => {
        result.current.handleKeyDown({
          key: 'End',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(onFileSelect).toHaveBeenLastCalledWith([items[3]], false)

      // Enter on file -> onFileDoubleClick
      rerender({ activeItem: items[3] })
      act(() => {
        result.current.handleKeyDown({
          key: 'Enter',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(onFileDoubleClick).toHaveBeenCalledWith(items[3])
    })

    it('Space 触发单实例 QuickLook，Type-ahead 支持中文拼音首字母定位', () => {
      const items = [
        makeFile('alpha.pdf', 0),
        makeFile('笔记文档.md', 1),
        makeFile('report.pdf', 2)
      ]
      const onFileSelect = vi.fn()
      const containerRef = { current: document.createElement('div') }

      const { result } = renderHook(() =>
        useFileListSelection({
          items,
          selectedFiles: [items[0]],
          activeItem: items[0],
          onFileSelect,
          viewMode: 'list',
          containerSize: { width: 800, height: 600 },
          containerRef,
          pageId: 'real-directory'
        })
      )

      // Space -> toggleQuickLook
      act(() => {
        result.current.handleKeyDown({
          key: ' ',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(usePreviewOverlayStore.getState().isQuickLookActive).toBe(true)
      expect(usePreviewOverlayStore.getState().filePath).toBe('D:\\ws\\alpha.pdf')

      // Type-ahead: 'b' + 'j' -> matches '笔记文档.md'
      act(() => {
        result.current.handleKeyDown({
          key: 'b',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
        result.current.handleKeyDown({
          key: 'j',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: containerRef.current,
          preventDefault: vi.fn()
        } as unknown as React.KeyboardEvent)
      })
      expect(onFileSelect).toHaveBeenLastCalledWith([items[1]], false)
    })
  })

  describe('handleNativeFileDragStart 缺失文件守卫与同步拖出', () => {
    it('拖拽纯已丢失文件 (status === 0) 时弹出 toast.warning 且不调用 startNativeDrag', () => {
      const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
      const lostFile = makeFile('lost.pdf', 0, { status: 0 })
      const dragEvent = {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn()
      } as unknown as React.DragEvent

      const ok = handleNativeFileDragStart(
        dragEvent,
        lostFile,
        [lostFile],
        (a, b) => a.toLowerCase() === b.toLowerCase()
      )

      expect(ok).toBe(false)
      expect(dragEvent.preventDefault).toHaveBeenCalled()
      expect(warningSpy).toHaveBeenCalledTimes(1)
      expect(startNativeDragMock).not.toHaveBeenCalled()
    })

    it('拖拽有效文件集合时过滤已丢失项并同步调用 startNativeDrag', () => {
      const validFile = makeFile('ok.pdf', 0, { status: 1 })
      const lostFile = makeFile('lost.pdf', 1, { status: 0 })
      const dragEvent = {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn()
      } as unknown as React.DragEvent

      const ok = handleNativeFileDragStart(
        dragEvent,
        validFile,
        [validFile, lostFile],
        (a, b) => a.toLowerCase() === b.toLowerCase()
      )

      expect(ok).toBe(true)
      expect(startNativeDragMock).toHaveBeenCalledWith(['D:\\ws\\ok.pdf'])
    })
  })

  describe('FloatingSelectionDock 多选悬浮操作坞', () => {
    it('selectedCount < 2 不渲染，>= 2 渲染并触发回调', () => {
      const onAnalyze = vi.fn()
      const onBatchRename = vi.fn()
      const onBatchTag = vi.fn()
      const onBatchOrganize = vi.fn()
      const onClearSelection = vi.fn()

      const { rerender, queryByTestId, getByText } = render(
        <FloatingSelectionDock
          selectedCount={1}
          totalSizeLabel="1 KB"
          summaryLabel="已选择 1 个项目"
          analyzeLabel="批量重新分析"
          renameLabel="批量更名"
          tagLabel="批量标签"
          organizeLabel="批量整理"
          clearLabel="清空选择"
          onAnalyze={onAnalyze}
          onBatchRename={onBatchRename}
          onBatchTag={onBatchTag}
          onBatchOrganize={onBatchOrganize}
          onClearSelection={onClearSelection}
        />
      )
      expect(queryByTestId('floating-selection-dock')).toBeNull()

      rerender(
        <FloatingSelectionDock
          selectedCount={3}
          totalSizeLabel="6 KB"
          summaryLabel="已选择 3 个项目"
          analyzeLabel="批量重新分析"
          renameLabel="批量更名"
          tagLabel="批量标签"
          organizeLabel="批量整理"
          clearLabel="清空选择"
          onAnalyze={onAnalyze}
          onBatchRename={onBatchRename}
          onBatchTag={onBatchTag}
          onBatchOrganize={onBatchOrganize}
          onClearSelection={onClearSelection}
        />
      )

      expect(queryByTestId('floating-selection-dock')).not.toBeNull()
      fireEvent.click(getByText('批量重新分析'))
      fireEvent.click(getByText('批量更名'))
      fireEvent.click(getByText('批量标签'))
      fireEvent.click(getByText('批量整理'))
      expect(onAnalyze).toHaveBeenCalledTimes(1)
      expect(onBatchRename).toHaveBeenCalledTimes(1)
      expect(onBatchTag).toHaveBeenCalledTimes(1)
      expect(onBatchOrganize).toHaveBeenCalledTimes(1)
    })
  })
})
