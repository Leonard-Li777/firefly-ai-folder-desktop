import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const mockState = vi.hoisted(() => ({
  isSearchFree: true,
  openExternalLink: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

vi.mock('@shared/edition', () => ({
  isSearchFreeEdition: () => mockState.isSearchFree
}))

vi.mock('../../../../lib/external-link', () => ({
  openExternalLink: (...args: any[]) => mockState.openExternalLink(...args)
}))

import { WorkspaceMaintenanceTab } from '../WorkspaceMaintenanceTab'

const sampleWorkspace = {
  id: 1,
  name: '测试目录',
  path: 'D:\\docs',
  config: '{}',
  isEnabled: true
} as any

describe('WorkspaceMaintenanceTab search_free more-workspaces CTA', () => {
  beforeEach(() => {
    mockState.isSearchFree = true
    mockState.openExternalLink.mockClear()
    ;(window as any).electronAPI = {
      workspaceDirectory: {
        getLastScanTime: vi.fn().mockResolvedValue(null),
        getStats: vi.fn().mockResolvedValue(null)
      }
    }
  })

  it('shows "需要更多工作目录？" next to "移除目录..." in search_free and opens official website on click', () => {
    render(<WorkspaceMaintenanceTab workspace={sampleWorkspace} onRerunWizard={vi.fn()} />)

    const cta = screen.getByTestId('search-free-more-workspaces-cta')
    expect(cta.textContent).toContain('需要更多工作目录？')
    expect(screen.getByText('移除目录...')).toBeTruthy()

    fireEvent.click(cta)
    expect(mockState.openExternalLink).toHaveBeenCalledTimes(1)
    expect(mockState.openExternalLink.mock.calls[0][0]).toMatch(
      /^https:\/\/(aifolder\.iocn\.cn|www\.aifolder\.net)\/\?utm_source=firefly_alight&utm_medium=upgrade_banner$/
    )
  })

  it('does not show "需要更多工作目录？" in full edition', () => {
    mockState.isSearchFree = false
    render(<WorkspaceMaintenanceTab workspace={sampleWorkspace} onRerunWizard={vi.fn()} />)

    expect(screen.queryByTestId('search-free-more-workspaces-cta')).toBeNull()
    expect(screen.getByText('移除目录...')).toBeTruthy()
  })
})
