// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('../../ui/dialog', () => ({
  Dialog: ({ open, children }: any) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
  DialogContent: ({ className, children }: any) => <div className={className}>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (s: string) => s })
}))

vi.mock('@app/languages', () => ({
  default: {}
}))

vi.mock('../../../stores/analysis-queue-store', () => ({
  useAnalysisQueueStore: (selector: (s: any) => any) =>
    selector({
      showConfirmModal: true,
      setShowConfirmModal: vi.fn(),
      confirmModalFiles: [
        { path: 'D:\\docs\\a.pdf', name: 'a.pdf', size: 1024, type: 'pdf', completedMode: 'full' }
      ],
      confirmModalInsufficientFiles: [],
      confirmModalUntouchedCount: 1,
      pendingAddItems: [{ path: 'D:\\docs\\a.pdf' }, { path: 'D:\\docs\\b.pdf' }],
      handleConfirmSkip: vi.fn(),
      handleConfirmReanalyze: vi.fn()
    })
}))

vi.mock('../../../stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      config: { aiServiceMode: 'local' },
      getConfigValue: () => 'full'
    })
}))

vi.mock('../../file-explorer/FileList', () => ({
  default: () => <div data-testid="mock-file-list" />
}))

import { AnalysisConfirmModal } from '../AnalysisConfirmModal'

describe('AnalysisConfirmModal 虚拟滚动容器高度防死循环', () => {
  it('为 FileList 外层提供确定高度与 overflow-hidden，杜绝 ResizeObserver 无限增高', () => {
    render(<AnalysisConfirmModal />)
    const container = screen.getByTestId('confirm-modal-file-list-container')

    expect(container.className).toContain('h-[300px]')
    expect(container.className).toContain('overflow-hidden')
    expect(container.className).toContain('shrink-0')
    expect(container.className).not.toContain('flex-1')
    expect(container.className).not.toContain('overflow-auto')
  })
})
