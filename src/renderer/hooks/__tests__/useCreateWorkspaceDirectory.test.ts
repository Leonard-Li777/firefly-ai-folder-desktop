import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import {
  useCreateWorkspaceDirectory,
  continueCreateWorkspaceAfterAuth,
  resetCreateWorkspaceInFlightForTest
} from '../useCreateWorkspaceDirectory'
import {
  setAuthGateRuntime,
  resetAuthGateRuntime
} from '../../lib/region-startup-gate'
import { openMarketingPricingUrl } from '../../lib/marketing-link'
import { applyAppRegionStateSnapshot } from '../../lib/app-region'

vi.mock('../../components/common/Toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn()
  }
}))

vi.mock('../../lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

import { openExternalLink } from '../../lib/external-link'

describe('useCreateWorkspaceDirectory & marketing-link fail-closed (Ticket 04)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetCreateWorkspaceInFlightForTest()
    resetAuthGateRuntime()
  })

  it('探索态点击建目录直接派发 openOptionalAuth(create_workspace) 且不弹系统目录选择器', async () => {
    const openOptionalAuth = vi.fn()
    const showOpenDialog = vi.fn()
    ;(window as any).electronAPI = {
      utils: { showOpenDialog },
      addWorkspaceDirectory: vi.fn()
    }
    setAuthGateRuntime({
      session: { mode: 'idle' },
      isGuestPreviewAllowed: true,
      isAuthorizedFormalState: false,
      startupGateHydrated: true,
      hydrationFailed: false,
      cachedProbeView: 'online',
      openOptionalAuth
    })

    const { result } = renderHook(() => useCreateWorkspaceDirectory())
    await act(async () => {
      await result.current.createWorkspaceDirectory('SPEEDY')
    })

    expect(openOptionalAuth).toHaveBeenCalledWith(
      { kind: 'create_workspace', dirType: 'SPEEDY' },
      'online'
    )
    expect(showOpenDialog).not.toHaveBeenCalled()
  })

  it('跨多视图并发点击与登录续接窗口连点均受 createWorkspaceInFlight 全局锁保护，仅弹一次目录选择器', async () => {
    let resolveDialog!: (val: { canceled: boolean; filePaths: string[] }) => void
    const showOpenDialog = vi.fn(
      () =>
        new Promise<{ canceled: boolean; filePaths: string[] }>(resolve => {
          resolveDialog = resolve
        })
    )
    const addWorkspaceDirectory = vi.fn().mockResolvedValue({ ok: true })
    ;(window as any).electronAPI = {
      utils: {
        showOpenDialog,
        isPathEqual: (a: string, b: string) => a === b
      },
      addWorkspaceDirectory,
      getAllWorkspaceDirectories: vi.fn().mockResolvedValue([]),
      setCurrentWorkspaceDirectory: vi.fn().mockResolvedValue(undefined),
      license: { getStatus: vi.fn().mockRejectedValue(new Error('network blip')) }
    }

    setAuthGateRuntime({
      session: { mode: 'idle' },
      isGuestPreviewAllowed: false,
      isAuthorizedFormalState: true,
      startupGateHydrated: true,
      hydrationFailed: false
    })

    const { result: hookA } = renderHook(() => useCreateWorkspaceDirectory())
    const { result: hookB } = renderHook(() => useCreateWorkspaceDirectory())

    const p1 = continueCreateWorkspaceAfterAuth('SPEEDY')
    const p2 = hookA.current.createWorkspaceDirectory('SPEEDY')
    const p3 = hookB.current.createWorkspaceDirectory('PRIVATE')

    await Promise.resolve()
    expect(showOpenDialog).toHaveBeenCalledTimes(1)

    resolveDialog({ canceled: true, filePaths: [] })
    await Promise.all([p1, p2, p3])
    expect(showOpenDialog).toHaveBeenCalledTimes(1)
  })

  it('addWorkspaceDirectory 返回 ERR_AUTH_REQUIRED 时立即派发 PREEMPT_MANDATORY 并保留 pendingIntent', async () => {
    const dispatch = vi.fn()
    ;(window as any).electronAPI = {
      utils: {
        showOpenDialog: vi.fn().mockResolvedValue({
          canceled: false,
          filePaths: ['D:\\docs\\project']
        }),
        isPathEqual: (a: string, b: string) => a === b
      },
      addWorkspaceDirectory: vi.fn().mockResolvedValue({
        ok: false,
        code: 'ERR_AUTH_REQUIRED',
        message: '请先登录'
      })
    }

    setAuthGateRuntime({
      session: { mode: 'idle' },
      isGuestPreviewAllowed: false,
      isAuthorizedFormalState: true,
      startupGateHydrated: true,
      hydrationFailed: false,
      dispatch
    })

    const { result } = renderHook(() => useCreateWorkspaceDirectory())
    await act(async () => {
      await result.current.createWorkspaceDirectory('PRIVATE')
    })

    expect(dispatch).toHaveBeenCalledWith({
      type: 'PREEMPT_MANDATORY',
      reason: 'has_ever_logged_in',
      view: 'online',
      pendingIntent: { kind: 'create_workspace', dirType: 'PRIVATE' }
    })
  })

  it('openMarketingPricingUrl 在未绑定且 deviceBind.getStatus 异常时 fail-closed 不直跳外部支付页', async () => {
    const openLoginSpy = vi.fn()
    window.addEventListener('firefly:open-region-login', openLoginSpy)
    applyAppRegionStateSnapshot({
      activeRegion: 'cn',
      confirmed: false,
      accountLinked: false
    })
    const setPendingIntent = vi.fn().mockResolvedValue({ ok: true })
    ;(window as any).electronAPI = {
      region: {
        probe: vi.fn().mockResolvedValue({ ok: true, result: { online: true, region: 'cn' } })
      },
      deviceBind: {
        getStatus: vi.fn().mockRejectedValue(new Error('ipc down'))
      },
      purchase: {
        setPendingIntent
      }
    }

    await openMarketingPricingUrl('upgrade_pro')

    expect(openExternalLink).not.toHaveBeenCalled()
    expect(setPendingIntent).toHaveBeenCalledTimes(1)
    expect(openLoginSpy).toHaveBeenCalledTimes(1)
    window.removeEventListener('firefly:open-region-login', openLoginSpy)
  })
})
