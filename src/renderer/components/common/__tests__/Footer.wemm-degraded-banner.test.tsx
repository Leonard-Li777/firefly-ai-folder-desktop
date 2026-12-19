// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { Footer } from '../Footer'
import { useSearchStore } from '../../../stores/search-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { useWorkspaceRuntimeContext } from '../../../stores/workspace-runtime-context-store'
;(globalThis as any).__APP_VERSION__ = '1.0.0'
;(globalThis as any).__BUILD_LABEL__ = ''

vi.mock('@app/languages', () => ({
  default: {},
  t: (str: string) => str
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce(
        (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
        str
      )
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('@/renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))

vi.mock('@/renderer/components/common/PersistentTooltip', () => ({
  PersistentTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

vi.mock('@/renderer/components/common/EnergyTransparencyBadge', () => ({
  EnergyTransparencyBadge: () => null
}))

vi.mock('@/renderer/components/common/FooterConfigTicker', () => ({
  FooterConfigTicker: () => <span data-testid="mock-footer-config-ticker" />
}))

vi.mock('@/renderer/components/common/FooterPendingBackfillTicker', () => ({
  FooterPendingBackfillTicker: () => <span data-testid="mock-footer-pending-backfill-ticker" />
}))

vi.mock('../EnvRecoveryBanner', () => ({
  EnvRecoveryBanner: ({ workspaceId }: { workspaceId: number }) => (
    <div data-testid="mock-env-recovery-banner" data-workspace-id={workspaceId}>
      EnvRecoveryBanner
    </div>
  )
}))

vi.mock('@/renderer/components/settings/about-dialog', () => ({
  AboutDialog: () => null
}))

vi.mock('@/renderer/hooks/useLlmGatewaySnapshot', () => ({
  useLlmGatewaySnapshot: () => ({ snapshot: null })
}))

vi.mock('@/renderer/lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

vi.mock('@/renderer/lib/marketing-link', () => ({
  getOfficialSiteOrigin: () => 'https://aifolder.iocn.cn',
  buildMarketingUrl: (p: string) => `https://aifolder.iocn.cn${p}`
}))

const mockOpenWorkspaceSettings = vi.fn()
let mockWorkspaceDirectory: { id: number; name: string; path: string } | null = {
  id: 7,
  name: 'Videos',
  path: 'D:\\Videos'
}
let mockRecoverableCount = 3

vi.mock('@/renderer/stores/settings-store', () => ({
  useSettingsStore: (selector: any) =>
    selector({
      openSettings: vi.fn(),
      openWorkspaceSettings: mockOpenWorkspaceSettings
    })
}))

vi.mock('@/renderer/hooks/useAuth', () => ({
  useAuth: () => ({
    user: null,
    tier: 'pro',
    isAuthenticated: false,
    openAuthDialog: vi.fn()
  })
}))

describe('Ticket 03: Footer WeMM Wave-Active Degraded Banner (AC-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWorkspaceDirectory = { id: 7, name: 'Videos', path: 'D:\\Videos' }
    mockRecoverableCount = 3
    useSearchStore.getState().clearGlobalSearch()
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: mockWorkspaceDirectory as any,
      workspaceDirectories: [mockWorkspaceDirectory as any]
    })
    useWorkspaceRuntimeContext.setState({
      snapshot: {
        recoverableNonVideoCount: mockRecoverableCount,
        recoverablePendingVideoCount: 0
      } as any
    })
    ;(window as any).electronAPI = {
      ...((window as any).electronAPI || {}),
      getAIServiceStatus: vi.fn().mockResolvedValue({ status: 'ready' }),
      onAIServiceStatusChanged: vi.fn().mockReturnValue(() => {}),
      getAnalysisQueueStatus: vi.fn().mockResolvedValue({ pendingCount: 0, processingCount: 0 }),
      onAnalysisQueueUpdated: vi.fn().mockReturnValue(() => {}),
      onAppUpdateStatus: vi.fn().mockReturnValue(() => {}),
      getAppRegion: vi.fn().mockResolvedValue({ region: 'cn' }),
      getSystemConfig: vi.fn().mockResolvedValue({})
    }
  })

  it('shows WeMM wave-active banner over EnvRecoveryBanner, triggers openWorkspaceSettings, yields on dismiss, and hides on exit/recovery', async () => {
    useSearchStore.getState().setGlobalSearchKeyword('钢琴')
    useSearchStore.getState().setWemmSearchStatus(
      1,
      {
        activeRoutes: [4],
        degradationReason: 'wave_active',
        waveWorkspaceId: 19
      },
      true
    )

    render(<Footer />)

    // 1. WeMM degraded banner takes priority over EnvRecoveryBanner
    const banner = screen.getByTestId('search-wemm-wave-degraded-banner')
    expect(banner.textContent).toContain('「影音深度增强」队列正在处理视频')
    expect(screen.queryByTestId('mock-env-recovery-banner')).toBeNull()

    // 2. Clicking 「前往暂停队列」 routes to pending_backfill:av_enhance with waveWorkspaceId
    fireEvent.click(screen.getByTestId('search-wemm-wave-pause-cta'))
    expect(mockOpenWorkspaceSettings).toHaveBeenCalledWith({
      workspaceId: 19,
      targetTab: 'pending_backfill:av_enhance'
    })

    // 3. Dismissing yields the single slot to EnvRecoveryBanner
    fireEvent.click(screen.getByTestId('search-wemm-wave-close'))
    expect(screen.queryByTestId('search-wemm-wave-degraded-banner')).toBeNull()
    expect(screen.getByTestId('mock-env-recovery-banner')).toBeTruthy()

    // 4. Recovery to [4, 5] resets dismiss flag & keeps banner hidden
    act(() => {
      useSearchStore.getState().setWemmSearchStatus(
        2,
        {
          activeRoutes: [4, 5],
          degradationReason: undefined
        },
        true
      )
    })
    expect(useSearchStore.getState().wemmDegradedBannerDismissed).toBe(false)
    expect(screen.queryByTestId('search-wemm-wave-degraded-banner')).toBeNull()

    // 5. Re-degrading shows banner again, then clearGlobalSearch hides it
    act(() => {
      useSearchStore.getState().setWemmSearchStatus(
        3,
        {
          activeRoutes: [4],
          degradationReason: 'wave_active',
          waveWorkspaceId: 7
        },
        true
      )
    })
    expect(screen.getByTestId('search-wemm-wave-degraded-banner')).toBeTruthy()

    act(() => {
      useSearchStore.getState().clearGlobalSearch()
    })
    expect(screen.queryByTestId('search-wemm-wave-degraded-banner')).toBeNull()
  })

  it('disables CTA button when neither waveWorkspaceId nor currentWorkspaceDirectory.id is available', () => {
    mockWorkspaceDirectory = null
    mockRecoverableCount = 0
    useVirtualDirectoryStore.setState({
      currentWorkspaceDirectory: null,
      workspaceDirectories: []
    })
    useWorkspaceRuntimeContext.setState({
      snapshot: {
        recoverableNonVideoCount: 0,
        recoverablePendingVideoCount: 0
      } as any
    })
    useSearchStore.getState().setGlobalSearchKeyword('钢琴')
    useSearchStore.getState().setWemmSearchStatus(
      1,
      {
        activeRoutes: [4],
        degradationReason: 'wave_active'
      },
      true
    )

    render(<Footer />)

    const cta = screen.getByTestId('search-wemm-wave-pause-cta') as HTMLButtonElement
    expect(cta.disabled).toBe(true)
  })
})
