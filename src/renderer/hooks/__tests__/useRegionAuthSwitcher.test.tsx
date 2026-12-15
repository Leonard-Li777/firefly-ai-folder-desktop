/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, cleanup } from '@testing-library/react'
import { _resetAppRegionStoreForTesting, type AppRegionStateSnapshot } from '../../lib/app-region'
import { useRegionAuthSwitcher } from '../useRegionAuthSwitcher'

function createRegionState(
  overrides: Partial<AppRegionStateSnapshot> = {}
): AppRegionStateSnapshot {
  return {
    activeRegion: 'cn',
    pendingAuthRegion: null,
    confirmed: false,
    source: 'unconfirmed',
    confirmedBy: null,
    accountLinked: false,
    canSwitchInAuth: true,
    mountedDbRegion: null,
    startupPhase: 'idle',
    peerDataStatus: 'unknown',
    ...overrides
  }
}

function installRegionBridge(initialState: AppRegionStateSnapshot) {
  const setPendingAuthRegion = vi.fn().mockResolvedValue({ ok: true })
  ;(window as any).electronAPI = {
    region: {
      getState: vi.fn().mockResolvedValue({ ok: true, state: initialState }),
      probe: vi
        .fn()
        .mockResolvedValue({ ok: true, result: { online: true, suggestedRegion: 'cn' } }),
      setPendingAuthRegion,
      confirmAndActivate: vi
        .fn()
        .mockResolvedValue({ ok: true, status: 'activated', region: initialState.activeRegion }),
      acknowledgeRestart: vi.fn().mockResolvedValue({ ok: true }),
      retryDeferredStartup: vi.fn().mockResolvedValue({ ok: true, startupPhase: 'ready' }),
      onStateChanged: vi.fn(() => () => {})
    }
  }
  return { setPendingAuthRegion }
}

function Harness({ open }: { open: boolean }) {
  const { selectedRegion, canShowRegionTabs } = useRegionAuthSwitcher({
    open,
    suggestedRegion: null,
    logPrefix: '[TestSwitcher]'
  })
  return (
    <div>
      <div data-testid="selected-region">{selectedRegion}</div>
      <div data-testid="can-show-tabs">{String(canShowRegionTabs)}</div>
    </div>
  )
}

describe('useRegionAuthSwitcher (未确权态显式锁定 pendingAuthRegion 回归)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetAppRegionStoreForTesting()
  })

  afterEach(() => {
    cleanup()
    delete (window as any).electronAPI
  })

  it('未确权态 (confirmed=false) 即使 selectedRegion === activeRegion (cn)，弹窗打开后也必须显式调用 setPendingAuthRegion("cn")', async () => {
    const { setPendingAuthRegion } = installRegionBridge(
      createRegionState({
        activeRegion: 'cn',
        confirmed: false,
        canSwitchInAuth: true
      })
    )

    render(<Harness open={true} />)

    await waitFor(() => {
      expect(setPendingAuthRegion).toHaveBeenCalledWith('cn')
    })
  })

  it('已确权态 (confirmed=true, source=user_preference) 退出登录后隐藏选区 Tab 且不调用 setPendingAuthRegion', async () => {
    const { setPendingAuthRegion } = installRegionBridge(
      createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: true,
        canSwitchInAuth: false
      })
    )

    const { rerender, getByTestId } = render(<Harness open={false} />)
    await waitFor(() => {
      expect((window as any).electronAPI.region.getState).toHaveBeenCalled()
    })
    setPendingAuthRegion.mockClear()

    rerender(<Harness open={true} />)
    await Promise.resolve()

    expect(getByTestId('can-show-tabs').textContent).toBe('false')
    expect(setPendingAuthRegion).not.toHaveBeenCalledWith('cn')
  })
})
