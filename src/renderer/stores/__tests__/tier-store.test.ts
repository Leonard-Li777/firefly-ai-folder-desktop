import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { UserTier, type ComputedLimits } from '@firefly/types'

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

vi.mock('../../components/common/Toast', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn()
  }
}))

import { useTierStore } from '../tier-store'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeProLimits(overrides?: Partial<ComputedLimits>): ComputedLimits {
  return {
    analysis_quota_total: 9999,
    video_max_duration_seconds: 3600,
    speedy_dir_slot_limit: 5,
    private_dir_slot_limit: 5,
    vdir_slot_limit: 10,
    vdir_slot_limit_by_workspace: { ws_1: 10 },
    can_offline: true,
    sync_analysis_to_cloud: false,
    telemetry: false,
    training_data_collection: false,
    ...overrides
  }
}

function makeProfile(
  tier: UserTier,
  firecores: number,
  limits: ComputedLimits,
  refCode: string | null = 'REF001'
) {
  return {
    tier,
    firecores,
    ref_code: refCode,
    entitlements: [{ code: 'offline_mode' }],
    counters: { analyzed: 12 },
    computed_limits: limits,
    subscription: { plan: tier, status: 'active' }
  }
}

describe('tier-store 并发与解绑边界守卫 (#241)', () => {
  let deviceUnboundCallback: (() => void) | null = null
  const mockGetProfile = vi.fn()
  const mockSyncFromCloud = vi.fn()
  const mockLogout = vi.fn()

  beforeEach(() => {
    deviceUnboundCallback = null
    mockGetProfile.mockReset()
    mockSyncFromCloud.mockReset()
    mockLogout.mockReset().mockResolvedValue(undefined)

    const win = globalThis.window ?? ({} as Window & typeof globalThis)
    ;(globalThis as any).window = win
    ;(win as any).dispatchEvent = vi.fn()
    ;(win as any).electronAPI = {
      deviceBind: {
        logout: mockLogout
      },
      userTier: {
        getProfile: mockGetProfile,
        syncFromCloud: mockSyncFromCloud,
        removeProfileChanged: vi.fn(),
        onProfileChanged: vi.fn(),
        removeTransactionFailed: vi.fn(),
        onTransactionFailed: vi.fn(),
        removeDeviceUnbound: vi.fn(),
        onDeviceUnbound: vi.fn((cb: () => void) => {
          deviceUnboundCallback = cb
        })
      }
    }

    useTierStore.setState({
      tier: UserTier.FREE,
      firecores: 0,
      refCode: null,
      entitlements: [],
      counters: {},
      computed_limits: {
        analysis_quota_total: 0,
        video_max_duration_seconds: 300,
        speedy_dir_slot_limit: 0,
        private_dir_slot_limit: 0,
        vdir_slot_limit: 0,
        vdir_slot_limit_by_workspace: {},
        can_offline: false,
        sync_analysis_to_cloud: true,
        telemetry: true,
        training_data_collection: true
      },
      subscription: undefined,
      isLoading: false,
      isDeviceBindOpen: false
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('syncFromCloud 乱序回包时由 syncCloudSeq 拦截，旧回包不得覆盖较新云端状态', async () => {
    const first = createDeferred<any>()
    const second = createDeferred<any>()
    mockSyncFromCloud.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const p1 = useTierStore.getState().syncFromCloud()
    const p2 = useTierStore.getState().syncFromCloud()

    const newerProfile = makeProfile(
      UserTier.PRO,
      888,
      makeProLimits({ analysis_quota_total: 5000 })
    )
    const staleProfile = makeProfile(
      UserTier.FREE,
      10,
      makeProLimits({ can_offline: false, analysis_quota_total: 50 })
    )

    // 第二次请求先返回
    second.resolve(newerProfile)
    await p2
    expect(useTierStore.getState().tier).toBe(UserTier.PRO)
    expect(useTierStore.getState().firecores).toBe(888)
    expect(useTierStore.getState().computed_limits.analysis_quota_total).toBe(5000)

    // 第一次旧请求后返回，必须被 syncCloudSeq 丢弃
    first.resolve(staleProfile)
    await p1
    expect(useTierStore.getState().tier).toBe(UserTier.PRO)
    expect(useTierStore.getState().firecores).toBe(888)
    expect(useTierStore.getState().computed_limits.can_offline).toBe(true)
    expect(useTierStore.getState().computed_limits.analysis_quota_total).toBe(5000)
  })

  it('logout 与 onDeviceUnbound 均同步重置 computed_limits 为默认免费基线', async () => {
    useTierStore.setState({
      tier: UserTier.PRO,
      firecores: 500,
      refCode: 'PRO_REF',
      entitlements: [{ code: 'offline_mode' }],
      counters: { analyzed: 9 },
      computed_limits: makeProLimits()
    })

    await useTierStore.getState().logout()
    const afterLogout = useTierStore.getState()
    expect(afterLogout.tier).toBe(UserTier.FREE)
    expect(afterLogout.computed_limits.can_offline).toBe(false)
    expect(afterLogout.computed_limits.analysis_quota_total).toBe(0)
    expect(afterLogout.computed_limits.video_max_duration_seconds).toBe(300)
    expect(afterLogout.computed_limits.vdir_slot_limit_by_workspace).toEqual({})

    // 重新置为 PRO 并触发 onDeviceUnbound
    mockGetProfile.mockResolvedValueOnce(null)
    const cleanup = useTierStore.getState().registerProfileListener()
    useTierStore.setState({
      tier: UserTier.PRO,
      firecores: 600,
      computed_limits: makeProLimits()
    })

    expect(deviceUnboundCallback).toBeTypeOf('function')
    deviceUnboundCallback!()

    const afterUnbound = useTierStore.getState()
    expect(afterUnbound.tier).toBe(UserTier.FREE)
    expect(afterUnbound.firecores).toBe(0)
    expect(afterUnbound.computed_limits.can_offline).toBe(false)
    expect(afterUnbound.computed_limits.analysis_quota_total).toBe(0)
    expect(afterUnbound.computed_limits.vdir_slot_limit_by_workspace).toEqual({})
    cleanup?.()
  })

  it('fetchProfile 失败分支在被新请求抢占时等待 activeProfilePromise，不误用过期错误覆盖状态', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = createDeferred<any>()
    const second = createDeferred<any>()
    mockGetProfile.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const p1 = useTierStore.getState().fetchProfile()
    const p2 = useTierStore.getState().fetchProfile()

    let p1Settled = false
    const p1Done = p1.then(() => {
      p1Settled = true
    })

    // 旧请求先抛错：不得把 isLoading 置 false，且 p1 应继续等待 p2 完成
    first.reject(new Error('stale network failure'))
    await Promise.resolve()
    await Promise.resolve()

    expect(p1Settled).toBe(false)
    expect(useTierStore.getState().isLoading).toBe(true)

    // 新请求随后成功返回 PRO 权益
    const proProfile = makeProfile(UserTier.PRO, 320, makeProLimits())
    second.resolve(proProfile)
    await Promise.all([p1Done, p2])

    expect(p1Settled).toBe(true)
    expect(useTierStore.getState().isLoading).toBe(false)
    expect(useTierStore.getState().tier).toBe(UserTier.PRO)
    expect(useTierStore.getState().computed_limits.can_offline).toBe(true)
    expect(consoleSpy).toHaveBeenCalled()
  })

  it('syncFromCloud 期间触发 logout 后旧云端请求失败不死锁且不卡住 isLoading', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const pendingSync = createDeferred<any>()
    mockSyncFromCloud.mockReturnValueOnce(pendingSync.promise)

    const syncPromise = useTierStore.getState().syncFromCloud()
    await useTierStore.getState().logout()

    pendingSync.reject(new Error('network reset after logout'))
    await syncPromise

    const state = useTierStore.getState()
    expect(state.isLoading).toBe(false)
    expect(state.tier).toBe(UserTier.FREE)
    expect(state.computed_limits.can_offline).toBe(false)
    expect(consoleSpy).toHaveBeenCalled()
  })
})
