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
  const { selectedRegion } = useRegionAuthSwitcher({
    open,
    suggestedRegion: null,
    logPrefix: '[TestSwitcher]'
  })
  return <div data-testid="selected-region">{selectedRegion}</div>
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

  it('已确权且可切区态 (confirmed=true) 且 selectedRegion === activeRegion 时，不冗余调用 setPendingAuthRegion', async () => {
    const { setPendingAuthRegion } = installRegionBridge(
      createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'region_file',
        canSwitchInAuth: true
      })
    )

    // 先以 open=false 挂载完成异步 regionState 水合，再打开弹窗验证已确权态行为
    const { rerender } = render(<Harness open={false} />)
    await waitFor(() => {
      expect((window as any).electronAPI.region.getState).toHaveBeenCalled()
    })
    setPendingAuthRegion.mockClear()

    rerender(<Harness open={true} />)
    await Promise.resolve()

    expect(setPendingAuthRegion).not.toHaveBeenCalledWith('cn')
  })
})
