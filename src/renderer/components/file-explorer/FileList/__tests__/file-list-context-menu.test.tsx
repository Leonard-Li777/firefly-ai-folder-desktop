import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { render, fireEvent, act } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { useFileListContextMenu } from '../hooks/useFileListContextMenu'
import type { FileType } from '../types'

describe('FileList Context Menu Multi-Selection Regression Baseline', () => {
  const isPathEqual = (a?: string | null, b?: string | null) =>
    (a || '').toLowerCase() === (b || '').toLowerCase()
  const normalizeForCache = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '')

  const makeFile = (idx: number): FileType =>
    ({
      id: `f-${idx}`,
      path: `D:\\docs\\file-${idx}.txt`,
      name: `file-${idx}.txt`,
      extension: 'txt',
      size: 1024 * (idx + 1)
    }) as any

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
  })

  function ContextMenuHarness({
    initialSelected,
    onSelectSpy
  }: {
    initialSelected: FileType[]
    onSelectSpy: ReturnType<typeof vi.fn>
  }) {
    const [selected, setSelected] = React.useState<FileType[]>(initialSelected)
    const { contextMenu, handleContextMenu } = useFileListContextMenu({
      selectedFiles: selected,
      onFileSelect: (files, isFromCheckbox) => {
        onSelectSpy(files, isFromCheckbox)
        setSelected(files as FileType[])
      },
      currentPath: 'D:\\docs',
      pageId: 'real-directory'
    })

    const f0 = makeFile(0)
    const f1 = makeFile(1)
    const f2 = makeFile(2)

    return (
      <div className="is-drag-selecting" data-testid="file-list-root">
        <div data-testid="dock-count">{selected.length}</div>
        {[f0, f1, f2].map((f, idx) => (
          <div
            key={f.path}
            data-testid={`row-${idx}`}
            onContextMenu={e => {
              e.currentTarget
                .closest('[data-testid="file-list-root"]')
                ?.classList.remove('is-drag-selecting')
              handleContextMenu(e, f)
            }}
          >
            {f.name}
          </div>
        ))}
        {contextMenu && <div data-testid="ctx-pos" data-x={contextMenu.x} data-y={contextMenu.y} />}
      </div>
    )
  }

  it('preserves multi-selection and FloatingSelectionDock count when right-clicking an already-selected item', () => {
    const f0 = makeFile(0)
    const f1 = makeFile(1)
    const onSelectSpy = vi.fn()

    const { getByTestId } = render(
      <MemoryRouter>
        <ContextMenuHarness initialSelected={[f0, f1]} onSelectSpy={onSelectSpy} />
      </MemoryRouter>
    )

    expect(getByTestId('dock-count').textContent).toBe('2')

    act(() => {
      fireEvent.contextMenu(getByTestId('row-1'), { clientX: 320, clientY: 480 })
    })

    // Right-clicking an already-selected item must NOT overwrite multi-selection
    expect(onSelectSpy).not.toHaveBeenCalled()
    expect(getByTestId('dock-count').textContent).toBe('2')
    expect(getByTestId('ctx-pos').getAttribute('data-x')).toBe('320')
    expect(getByTestId('ctx-pos').getAttribute('data-y')).toBe('480')
    expect(getByTestId('file-list-root').classList.contains('is-drag-selecting')).toBe(false)
  })

  it('switches to single selection when right-clicking an unselected item', () => {
    const f0 = makeFile(0)
    const f1 = makeFile(1)
    const onSelectSpy = vi.fn()

    const { getByTestId } = render(
      <MemoryRouter>
        <ContextMenuHarness initialSelected={[f0, f1]} onSelectSpy={onSelectSpy} />
      </MemoryRouter>
    )

    act(() => {
      fireEvent.contextMenu(getByTestId('row-2'), { clientX: 150, clientY: 260 })
    })

    expect(onSelectSpy).toHaveBeenCalledTimes(1)
    const [nextSelected] = onSelectSpy.mock.calls[0]
    expect(nextSelected).toHaveLength(1)
    expect(nextSelected[0].path).toBe('D:\\docs\\file-2.txt')
    expect(getByTestId('dock-count').textContent).toBe('1')
    expect(getByTestId('ctx-pos').getAttribute('data-x')).toBe('150')
    expect(getByTestId('ctx-pos').getAttribute('data-y')).toBe('260')
  })
})
