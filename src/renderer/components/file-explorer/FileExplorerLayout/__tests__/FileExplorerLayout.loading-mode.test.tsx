// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

global.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as any

if (typeof window.PointerEvent === 'undefined') {
  ;(window as any).PointerEvent = class PointerEvent extends MouseEvent {}
}

;(window as any).electronAPI = {
  userTier: {
    getProfile: vi.fn().mockResolvedValue({ tier: 'free', status: 'ACTIVE' })
  },
  utils: {
    isPathEqual: (a: string, b: string) => a === b,
    normalizePath: (p: string) => p
  }
}

vi.mock('@app/languages', () => ({
  t: (str: string) => str,
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string) => str,
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../../lib/posthog', () => ({ captureEvent: vi.fn() }))

const fileListSpy = vi.fn()
const cardClickSpy = vi.fn()

vi.mock('../../FileList', () => ({
  FileList: (props: any) => {
    fileListSpy(props)
    return (
      <div data-testid="mock-file-list" data-loading={String(Boolean(props.loading))}>
        {props.loading && (props.files?.length ?? 0) === 0 ? (
          <div data-testid="mock-filelist-loading">Loading...</div>
        ) : (
          <button
            type="button"
            data-testid="mock-file-card"
            onClick={() => cardClickSpy(props.files?.[0]?.path)}
          >
            {props.files?.[0]?.name || 'empty'}
          </button>
        )}
      </div>
    )
  }
}))

import { FileExplorerLayout } from '../index'
import { useLayoutSwitcherStore } from '../../../../stores/layout-switcher-store'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { PAGE_IDS } from '../../layout-switcher'
import type { DirectoryItem, FileItem } from '@firefly/types'

describe('FileExplorerLayout loadingMode (AC-4 / AC-5 / AC-6)', () => {
  const mockFile: FileItem = {
    id: 'f-1',
    name: 'report-2025.pdf',
    path: 'D:/ws/report-2025.pdf',
    parentPath: 'D:/ws',
    extension: 'pdf',
    size: 2048,
    createdAt: new Date(),
    modifiedAt: new Date(),
    isDirectory: false
  }

  const mockDir: DirectoryItem = {
    id: 'd-1',
    name: 'Invoices',
    path: 'D:/ws/Invoices',
    isDirectory: true
  } as any

  beforeEach(() => {
    localStorage.clear()
    fileListSpy.mockClear()
    cardClickSpy.mockClear()
    act(() => {
      useLayoutSwitcherStore.getState().resetAll()
      usePreviewOverlayStore.getState().closePreview()
    })
  })

  it('AC-4: non-blocking 模式列表非空时不渲染薄遮罩，卡片可直接点击且 FileList loading=false', () => {
    render(
      <MemoryRouter>
        <FileExplorerLayout
          files={[mockFile]}
          directories={[]}
          isLoading={true}
          loadingMode="non-blocking"
          viewMode="search-list"
          pageId={PAGE_IDS.SEARCH_OVERLAY}
        />
      </MemoryRouter>
    )

    expect(screen.queryByTestId('file-list-loading-overlay')).toBeNull()
    expect(screen.getByTestId('mock-file-list')).toHaveAttribute('data-loading', 'false')

    fireEvent.click(screen.getByTestId('mock-file-card'))
    expect(cardClickSpy).toHaveBeenCalledWith('D:/ws/report-2025.pdf')
  })

  it('AC-5: non-blocking 防假空态（空列表展示 Loading；search-list 有目录无文件仍传 loading=true；list 视图有目录无文件传 loading=false）', () => {
    // 1. files=[] && directories=[]
    const { rerender } = render(
      <MemoryRouter>
        <FileExplorerLayout
          files={[]}
          directories={[]}
          isLoading={true}
          loadingMode="non-blocking"
          viewMode="search-list"
          pageId={PAGE_IDS.SEARCH_OVERLAY}
        />
      </MemoryRouter>
    )
    expect(screen.queryByTestId('file-list-loading-overlay')).toBeNull()
    expect(screen.queryByTestId('mock-file-list')).toBeNull()
    expect(screen.getByText('正在搜索...')).toBeInTheDocument()

    // 2. search-list 下 files=[] 但 directories=[mockDir]（search-list 不渲染目录，防假空态必须保持 loading=true）
    rerender(
      <MemoryRouter>
        <FileExplorerLayout
          files={[]}
          directories={[mockDir]}
          isLoading={true}
          loadingMode="non-blocking"
          viewMode="search-list"
          pageId={PAGE_IDS.SEARCH_OVERLAY}
        />
      </MemoryRouter>
    )
    expect(screen.queryByTestId('file-list-loading-overlay')).toBeNull()
    expect(screen.getByTestId('mock-file-list')).toHaveAttribute('data-loading', 'true')

    // 3. list 常规视图下 files=[] 但 directories=[mockDir]（可渲染目录，不应误判为空列表阻塞）
    rerender(
      <MemoryRouter>
        <FileExplorerLayout
          files={[]}
          directories={[mockDir]}
          isLoading={true}
          loadingMode="non-blocking"
          viewMode="list"
          pageId={PAGE_IDS.REAL_DIRECTORY}
        />
      </MemoryRouter>
    )
    expect(screen.queryByTestId('file-list-loading-overlay')).toBeNull()
    expect(screen.getByTestId('mock-file-list')).toHaveAttribute('data-loading', 'false')
  })

  it('AC-6: 默认 blocking 模式向后兼容，列表非空且 isLoading=true 时仍渲染 file-list-loading-overlay', () => {
    render(
      <MemoryRouter>
        <FileExplorerLayout
          files={[mockFile]}
          directories={[]}
          isLoading={true}
          pageId={PAGE_IDS.REAL_DIRECTORY}
        />
      </MemoryRouter>
    )

    expect(screen.getByTestId('file-list-loading-overlay')).toBeInTheDocument()
    expect(screen.getByTestId('mock-file-list')).toHaveAttribute('data-loading', 'true')
  })
})
