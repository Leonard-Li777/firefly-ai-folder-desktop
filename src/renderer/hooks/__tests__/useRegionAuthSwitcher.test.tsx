/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, renderHook, act, waitFor, cleanup } from '@testing-library/react'
import {
  _resetAppRegionStoreForTesting,
  applyAppRegionStateSnapshot,
  type AppRegionStateSnapshot
} from '../../lib/app-region'
import {
  _resetInFlightRegionProbeForTesting,
  runSharedRegionProbe
} from '../../lib/region-startup-gate'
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
    activationEstablished: false,
    offlineLicenseEvidence: false,
    hasEverLoggedIn: false,
    startupDegraded: false,
    hasAppEnvProbeConflict: false,
    suggestedRegion: null,
    hydrated: true,
    ...overrides
  }
}

function installRegionBridge(
  initialState: AppRegionStateSnapshot,
  options?: {
    setPendingAuthRegion?: ReturnType<typeof vi.fn>
    getState?: ReturnType<typeof vi.fn>
  }
) {
  let stateListener: ((state: AppRegionStateSnapshot) => void) | null = null
  const setPendingAuthRegion =
    options?.setPendingAuthRegion ?? vi.fn().mockResolvedValue({ ok: true })
  const getState = options?.getState ?? vi.fn().mockResolvedValue({ ok: true, state: initialState })
  ;(window as any).electronAPI = {
    region: {
      getState,
      probe: vi
        .fn()
        .mockResolvedValue({ ok: true, result: { online: true, suggestedRegion: 'cn' } }),
      setPendingAuthRegion,
      confirmAndActivate: vi
        .fn()
        .mockResolvedValue({ ok: true, status: 'activated', region: initialState.activeRegion }),
      acknowledgeRestart: vi.fn().mockResolvedValue({ ok: true }),
      retryDeferredStartup: vi.fn().mockResolvedValue({ ok: true, startupPhase: 'ready' }),
      onStateChanged: vi.fn((cb: (state: AppRegionStateSnapshot) => void) => {
        stateListener = cb
        return () => {
          stateListener = null
        }
      })
    }
  }
  return {
    setPendingAuthRegion,
    getState,
    emitState: (next: AppRegionStateSnapshot) => {
      act(() => {
        stateListener?.(next)
      })
    }
  }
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

describe('useRegionAuthSwitcher (未确权态显式锁定 & Ticket 04 五项实施期核心不变量)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetAppRegionStoreForTesting()
    _resetInFlightRegionProbeForTesting()
  })

  afterEach(() => {
    cleanup()
    _resetInFlightRegionProbeForTesting()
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

  it('不变量 ①：未激活 app_env_file 存在在途探针时，waitPendingRegionSync 必须等待在途探针并显式调用 refreshAppRegionState() 刷新最新快照', async () => {
    let resolveProbe!: (v: any) => void
    const probePromise = runSharedRegionProbe(
      () =>
        new Promise(resolve => {
          resolveProbe = resolve
        }),
      { timeoutMs: 2000 }
    )

    const initialState = createRegionState({
      activeRegion: 'cn',
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: false,
      hasAppEnvProbeConflict: false,
      suggestedRegion: null
    })
    const refreshedState = createRegionState({
      activeRegion: 'cn',
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: true,
      hasAppEnvProbeConflict: true,
      suggestedRegion: 'intl'
    })
    const getState = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, state: initialState })
      .mockResolvedValueOnce({ ok: true, state: refreshedState })

    installRegionBridge(initialState, { getState })

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[Invariant1]' })
    )

    await waitFor(() => {
      expect(result.current.regionState.hydrated).toBe(true)
    })

    let syncSettled = false
    const syncPromise = result.current.waitPendingRegionSync().then(res => {
      syncSettled = true
      return res
    })

    // 探针未结束前，waitPendingRegionSync 处于等待态
    await Promise.resolve()
    expect(syncSettled).toBe(false)

    // 探针完成 -> 释放 Step 1 并触发显式 refreshAppRegionState()
    resolveProbe({ ok: true, result: { online: true, suggestedRegion: 'intl' } })
    await probePromise
    const syncResult = await syncPromise

    expect(syncResult.status).toBe('ok')
    expect(getState).toHaveBeenCalledTimes(2)
    await waitFor(() => {
      expect(result.current.regionState.hasAppEnvProbeConflict).toBe(true)
    })
  })

  it('不变量 ②：canSwitchInAuth=false 时即使存在残留 pendingAuthRegion，selectedRegion 也恒回落 activeRegion', async () => {
    const lockedWithStalePending = createRegionState({
      activeRegion: 'cn',
      pendingAuthRegion: 'intl',
      confirmed: true,
      source: 'user_preference',
      confirmedBy: 'login',
      canSwitchInAuth: false
    })
    installRegionBridge(lockedWithStalePending)

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, suggestedRegion: 'intl', logPrefix: '[Invariant2]' })
    )

    await waitFor(() => {
      expect(result.current.regionState.hydrated).toBe(true)
    })
    expect(result.current.canShowRegionTabs).toBe(false)
    expect(result.current.selectedRegion).toBe('cn')
  })

  it('不变量 ③：superseded 到达时旧 attempt 严禁放行认证 IPC，且绝不误回滚新 attempt 的选中状态', async () => {
    let resolveFirst!: (val: any) => void
    let resolveSecond!: (val: any) => void
    let callIdx = 0
    const setPendingAuthRegion = vi.fn().mockImplementation((region: string | null) => {
      if (region === null) return Promise.resolve({ ok: true })
      callIdx += 1
      if (callIdx === 1) {
        return new Promise(resolve => {
          resolveFirst = resolve
        })
      }
      if (callIdx === 2) {
        return new Promise(resolve => {
          resolveSecond = resolve
        })
      }
      return Promise.resolve({ ok: true })
    })

    installRegionBridge(
      createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'cn'
      }),
      { setPendingAuthRegion }
    )

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[Invariant3]' })
    )
    await waitFor(() => {
      expect(result.current.canShowRegionTabs).toBe(true)
    })

    // Attempt 1: 切 intl（挂起中）并启动 waitPendingRegionSync
    act(() => {
      result.current.selectRegionTab('intl')
    })
    const oldBarrierPromise = result.current.waitPendingRegionSync()

    // Attempt 2: 用户快速切回 cn（顶替 Attempt 1）
    act(() => {
      result.current.selectRegionTab('cn')
    })

    // 即使 Attempt 1 稍后返回失败，也必须归类 superseded，严禁回滚 Attempt 2
    await act(async () => {
      resolveFirst({ ok: false, code: 'ERR_REGION_LOCKED' })
      const oldRes = await oldBarrierPromise
      expect(oldRes.status).toBe('superseded')
    })

    expect(result.current.selectedRegion).toBe('cn')

    await act(async () => {
      resolveSecond({ ok: true })
    })
    const newRes = await result.current.waitPendingRegionSync()
    expect(newRes).toEqual({ status: 'ok', targetRegion: 'cn' })
  })

  it('不变量 ④ (ADR-0062)：慢探针晚于弹窗打开后到达，仅动态露出双区 Tab 与冲突提示，绝不静默翻转已渲染表单 selectedRegion', async () => {
    const initialState = createRegionState({
      activeRegion: 'cn',
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: false,
      hasAppEnvProbeConflict: false,
      suggestedRegion: null
    })
    const { emitState } = installRegionBridge(initialState)

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[Invariant4]' })
    )

    await waitFor(() => {
      expect(result.current.regionState.hydrated).toBe(true)
    })
    expect(result.current.selectedRegion).toBe('cn')
    expect(result.current.canShowRegionTabs).toBe(false)
    expect(result.current.showConflictNotice).toBe(false)

    // 慢探针晚到推送冲突态
    emitState(
      createRegionState({
        activeRegion: 'cn',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'intl'
      })
    )

    expect(result.current.canShowRegionTabs).toBe(true)
    expect(result.current.showConflictNotice).toBe(true)
    // 严禁静默翻转表单 selectedRegion（仍为 cn）
    expect(result.current.selectedRegion).toBe('cn')

    // 当用户主动切到建议区域 Tab（intl）后，不再重复提示切换到该区域；切回 cn 时恢复提示
    act(() => {
      result.current.selectRegionTab('intl')
    })
    expect(result.current.selectedRegion).toBe('intl')
    expect(result.current.showConflictNotice).toBe(false)

    act(() => {
      result.current.selectRegionTab('cn')
    })
    expect(result.current.selectedRegion).toBe('cn')
    expect(result.current.showConflictNotice).toBe(true)
  })

  it('不变量 ⑤：Step 3 隐式补发 setPendingAuthRegion 失败时，回滚 selectedRegion 为 activeRegion、刷新状态并阻断认证', async () => {
    const setPendingAuthRegion = vi
      .fn()
      .mockResolvedValueOnce({ ok: true }) // 初始自动同步或首调
      .mockResolvedValueOnce({ ok: false, code: 'ERR_REGION_LOCKED' }) // Step 3 隐式补发失败

    const conflictState = createRegionState({
      activeRegion: 'cn',
      pendingAuthRegion: null,
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: true,
      hasAppEnvProbeConflict: true,
      suggestedRegion: 'intl'
    })
    const { getState } = installRegionBridge(conflictState, { setPendingAuthRegion })

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[Invariant5]' })
    )

    await waitFor(() => {
      expect(result.current.selectedRegion).toBe('intl')
    })

    // 此时快照中 pendingAuthRegion 仍为 null（与 selectedRegion='intl' 不一致），触发 Step 3 隐式补发失败
    let syncRes: any
    await act(async () => {
      syncRes = await result.current.waitPendingRegionSync()
    })

    expect(syncRes.status).toBe('failed')
    expect(syncRes.code).toBe('ERR_REGION_LOCKED')
    expect(result.current.selectedRegion).toBe('cn')
    expect(getState.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('默认 Tab 零点击直提闭环：探针先返回冲突、默认选中 intl、用户未点 Tab 直接调用 waitPendingRegionSync 隐式补发 setPendingAuthRegion("intl") 并返回 ok', async () => {
    const setPendingAuthRegion = vi.fn().mockImplementation(async (region: string | null) => {
      if (region === 'intl') {
        applyAppRegionStateSnapshot({ pendingAuthRegion: 'intl' })
      }
      return { ok: true }
    })

    installRegionBridge(
      createRegionState({
        activeRegion: 'cn',
        pendingAuthRegion: null,
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'intl'
      }),
      { setPendingAuthRegion }
    )

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[ZeroClick]' })
    )

    await waitFor(() => {
      expect(result.current.canShowRegionTabs).toBe(true)
      expect(result.current.selectedRegion).toBe('intl')
    })

    const syncRes = await result.current.waitPendingRegionSync()
    expect(syncRes).toEqual({ status: 'ok', targetRegion: 'intl' })
    expect(setPendingAuthRegion).toHaveBeenCalledWith('intl')
  })

  it('P0 #1 回归：同步失败回滚至 activeRegion 后清理 latestSyncPromiseRef，再次以 activeRegion 调用 waitPendingRegionSync 返回 ok 不死锁', async () => {
    const setPendingAuthRegion = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'ERR_REGION_LOCKED' })

    const conflictState = createRegionState({
      activeRegion: 'cn',
      pendingAuthRegion: null,
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: true,
      hasAppEnvProbeConflict: true,
      suggestedRegion: 'cn'
    })
    installRegionBridge(conflictState, { setPendingAuthRegion })

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[RollbackNoDeadlock]' })
    )

    await waitFor(() => {
      expect(result.current.canShowRegionTabs).toBe(true)
      expect(result.current.selectedRegion).toBe('cn')
    })

    // 切 intl 触发同步失败并自动回滚至 activeRegion ('cn')
    await act(async () => {
      result.current.selectRegionTab('intl')
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(result.current.selectedRegion).toBe('cn')
    })

    // 已落定的失败 Promise 不应阻塞后续以 activeRegion ('cn') 发起的 waitPendingRegionSync
    const retryRes = await result.current.waitPendingRegionSync()
    expect(retryRes).toEqual({ status: 'ok', targetRegion: 'cn' })
  })

  it('在途 setPendingAuthRegion 于 Step 1 refreshAppRegionState 期间失败回滚时，waitPendingRegionSync 必须返回 failed 而非误放行 ok', async () => {
    const initial = createRegionState({
      activeRegion: 'cn',
      pendingAuthRegion: null,
      confirmed: true,
      source: 'app_env_file',
      canSwitchInAuth: true,
      hasAppEnvProbeConflict: true,
      suggestedRegion: null,
      activationEstablished: false
    })

    let resolvePendingSync!: (val: { ok: boolean; code?: string }) => void
    const pendingSyncPromise = new Promise<{ ok: boolean; code?: string }>(resolve => {
      resolvePendingSync = resolve
    })

    const refreshResolvers: Array<(val: { ok: true; state: AppRegionStateSnapshot }) => void> = []
    let getStateCalls = 0
    const getState = vi.fn().mockImplementation(() => {
      getStateCalls += 1
      if (getStateCalls === 1) {
        return Promise.resolve({ ok: true, state: initial })
      }
      return new Promise<{ ok: true; state: AppRegionStateSnapshot }>(resolve => {
        refreshResolvers.push(resolve)
      })
    })
    const setPendingAuthRegion = vi.fn().mockReturnValue(pendingSyncPromise)

    installRegionBridge(initial, { getState, setPendingAuthRegion })

    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[Step1FailRace]' })
    )

    await waitFor(() => {
      expect(result.current.canShowRegionTabs).toBe(true)
      expect(result.current.selectedRegion).toBe('cn')
    })

    // 点击切换到 intl（挂起 setPendingAuthRegion）
    act(() => {
      result.current.selectRegionTab('intl')
    })
    expect(result.current.selectedRegion).toBe('intl')

    // 立即发起 waitPendingRegionSync（此时进入 Step 1 挂起在 refreshAppRegionState）
    const waitPromise = result.current.waitPendingRegionSync()

    // 在 Step 1 挂起期间，在途 setPendingAuthRegion 失败并回滚 selectedRegionRef 至 'cn'
    await act(async () => {
      resolvePendingSync({ ok: false, code: 'ERR_REGION_LOCKED' })
      await Promise.resolve()
      await Promise.resolve()
    })

    // 然后 Step 1 与回滚触发的所有 refreshAppRegionState 完成
    await act(async () => {
      while (refreshResolvers.length > 0) {
        const resolve = refreshResolvers.shift()!
        resolve({ ok: true, state: initial })
      }
      await Promise.resolve()
    })

    const syncRes = await waitPromise
    expect(syncRes.status).toBe('failed')
    expect(syncRes.code).toBe('ERR_REGION_LOCKED')
  })

  it('Ticket 06 (v1.9.1): 未激活 app_env_file 且无冲突时弹窗打开单次触发 force 补探，重渲染不重复触发，关闭重开可再触发 1 次，且命中冲突不翻转已渲染表单', async () => {
    const initial = createRegionState({
      activeRegion: 'intl',
      pendingAuthRegion: null,
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: false,
      hasAppEnvProbeConflict: false,
      suggestedRegion: 'intl'
    })
    const { emitState } = installRegionBridge(initial)
    const probeMock = (window as any).electronAPI.region.probe as ReturnType<typeof vi.fn>

    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) =>
        useRegionAuthSwitcher({ open, logPrefix: '[ModalForceRetry]' }),
      { initialProps: { open: true } }
    )

    await waitFor(() => {
      expect(probeMock).toHaveBeenCalledTimes(1)
    })
    expect(probeMock).toHaveBeenCalledWith({ force: true })
    expect(result.current.selectedRegion).toBe('intl')

    // 同次打开内重渲染不得重复触发
    rerender({ open: true })
    await act(async () => {
      await Promise.resolve()
    })
    expect(probeMock).toHaveBeenCalledTimes(1)

    // 补探命中冲突经 region:stateChanged 回传：动态露出双区 Tab，但严守 ADR-0062 不翻转已渲染 selectedRegion
    emitState({
      ...initial,
      canSwitchInAuth: true,
      hasAppEnvProbeConflict: true,
      suggestedRegion: 'cn'
    })
    await waitFor(() => {
      expect(result.current.canShowRegionTabs).toBe(true)
      expect(result.current.showConflictNotice).toBe(true)
    })
    expect(result.current.selectedRegion).toBe('intl')

    // 关闭弹窗后若恢复为无冲突态并再次打开，允许再次触发 1 次
    emitState(initial)
    rerender({ open: false })
    rerender({ open: true })
    await waitFor(() => {
      expect(probeMock).toHaveBeenCalledTimes(2)
    })
  })

  it('Ticket 06 (v1.9.1): 已激活、已命中冲突或非 app_env_file 场景打开弹窗均不触发 force 补探', async () => {
    for (const state of [
      createRegionState({
        activeRegion: 'intl',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: true,
        canSwitchInAuth: false,
        hasAppEnvProbeConflict: false
      }),
      createRegionState({
        activeRegion: 'intl',
        confirmed: true,
        source: 'app_env_file',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'cn'
      }),
      createRegionState({
        activeRegion: 'cn',
        confirmed: false,
        source: 'unconfirmed',
        activationEstablished: false,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: false
      })
    ]) {
      _resetAppRegionStoreForTesting()
      _resetInFlightRegionProbeForTesting()
      installRegionBridge(state)
      const probeMock = (window as any).electronAPI.region.probe as ReturnType<typeof vi.fn>
      const { unmount } = renderHook(() =>
        useRegionAuthSwitcher({ open: true, logPrefix: '[NoRetry]' })
      )
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(probeMock).not.toHaveBeenCalled()
      unmount()
    }
  })

  it('AC-2: 零 region:stateChanged 事件时，打开弹窗的 probe({ force: true }) 通过返回 state 兜底露出双区 Tab 且不翻转 selectedRegion', async () => {
    const initial = createRegionState({
      activeRegion: 'intl',
      pendingAuthRegion: null,
      confirmed: true,
      source: 'app_env_file',
      activationEstablished: false,
      canSwitchInAuth: false,
      hasAppEnvProbeConflict: false,
      suggestedRegion: 'intl'
    })
    installRegionBridge(initial)
    const probeMock = (window as any).electronAPI.region.probe as ReturnType<typeof vi.fn>
    probeMock.mockResolvedValue({
      ok: true,
      result: { online: true, suggestedRegion: 'cn' },
      state: {
        ...initial,
        canSwitchInAuth: true,
        hasAppEnvProbeConflict: true,
        suggestedRegion: 'cn'
      }
    })

    // 注意：全程不调用 emitState，完全验证 probe() 返回 state 写回兜底链路
    const { result } = renderHook(() =>
      useRegionAuthSwitcher({ open: true, logPrefix: '[AC2StateWriteback]' })
    )

    await waitFor(() => {
      expect(probeMock).toHaveBeenCalledWith({ force: true })
      expect(result.current.canShowRegionTabs).toBe(true)
      expect(result.current.showConflictNotice).toBe(true)
    })
    // 严守 ADR-0062：不静默翻转已渲染的 selectedRegion
    expect(result.current.selectedRegion).toBe('intl')
  })
})
