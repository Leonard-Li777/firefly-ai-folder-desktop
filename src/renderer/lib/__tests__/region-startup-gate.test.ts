import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  AUTH_SYNC_PROBE_WAIT_MS,
  RENDERER_PROBE_TIMEOUT_MS,
  _resetInFlightRegionProbeForTesting,
  getInFlightRegionProbe,
  runSharedRegionProbe,
  waitForInFlightRegionProbe
} from '../region-startup-gate'

describe('region-startup-gate (Ticket 06 · v1.9.1 probeGeneration 代次隔离)', () => {
  beforeEach(() => {
    _resetInFlightRegionProbeForTesting()
    vi.useRealTimers()
  })

  afterEach(() => {
    _resetInFlightRegionProbeForTesting()
    vi.useRealTimers()
  })

  it('超时常量对齐：RENDERER_PROBE_TIMEOUT_MS === 4_000 且 AUTH_SYNC_PROBE_WAIT_MS === 1_500', () => {
    expect(RENDERER_PROBE_TIMEOUT_MS).toBe(4_000)
    expect(AUTH_SYNC_PROBE_WAIT_MS).toBe(1_500)
  })

  it('三态合并规则：(non-force, non-force) 复用，(non-force, force) 替换，(force, any) 复用', async () => {
    let resolveP1!: (val: {
      ok: boolean
      result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' }
    }) => void
    let resolveP2!: (val: {
      ok: boolean
      result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' }
    }) => void

    const fn1 = vi.fn(
      () =>
        new Promise<{ ok: boolean; result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' } }>(
          resolve => {
            resolveP1 = resolve
          }
        )
    )
    const fn2 = vi.fn(
      () =>
        new Promise<{ ok: boolean; result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' } }>(
          resolve => {
            resolveP2 = resolve
          }
        )
    )
    const fn3 = vi.fn()

    const p1 = runSharedRegionProbe(fn1, { timeoutMs: 4_000 })
    const p1Reuse = runSharedRegionProbe(fn3, { timeoutMs: 4_000 })
    expect(p1Reuse).toBe(p1)
    expect(fn3).not.toHaveBeenCalled()

    // (non-force, force) -> 递增代次替换新 slot
    const p2 = runSharedRegionProbe(fn2, { timeoutMs: 4_000, force: true })
    expect(p2).not.toBe(p1)
    expect(getInFlightRegionProbe()).toBe(p2)

    // (force, non-force) 与 (force, force) 均复用当前 force slot
    expect(runSharedRegionProbe(fn3, { timeoutMs: 4_000, force: false })).toBe(p2)
    expect(runSharedRegionProbe(fn3, { timeoutMs: 4_000, force: true })).toBe(p2)
    expect(fn3).not.toHaveBeenCalled()

    await Promise.resolve()
    resolveP2({ ok: true, result: { online: true, suggestedRegion: 'cn' } })
    resolveP1({ ok: true, result: { online: false } })
    await Promise.all([p1, p2])
    expect(getInFlightRegionProbe()).toBeNull()
  })

  it('旧代次无论早于还是晚于新代次落定，均不得触发 onSettled 且不得误清活跃槽', async () => {
    let resolveOld!: (val: {
      ok: boolean
      result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' }
    }) => void
    let resolveNew!: (val: {
      ok: boolean
      result?: { online: boolean; suggestedRegion?: 'cn' | 'intl' }
    }) => void
    const oldOnSettled = vi.fn()
    const newOnSettled = vi.fn()

    const oldPromise = runSharedRegionProbe(
      () =>
        new Promise(resolve => {
          resolveOld = resolve
        }),
      { timeoutMs: 4_000, onSettled: oldOnSettled }
    )

    const newPromise = runSharedRegionProbe(
      () =>
        new Promise(resolve => {
          resolveNew = resolve
        }),
      { timeoutMs: 4_000, force: true, onSettled: newOnSettled }
    )

    await Promise.resolve()
    // 旧代次先于新代次落定：不触发 oldOnSettled，且活跃槽仍为 newPromise
    resolveOld({ ok: true, result: { online: false } })
    await oldPromise
    expect(oldOnSettled).not.toHaveBeenCalled()
    expect(getInFlightRegionProbe()).toBe(newPromise)

    // 新代次落定：触发 newOnSettled 并清空活跃槽
    resolveNew({ ok: true, result: { online: true, suggestedRegion: 'cn' } })
    await newPromise
    expect(newOnSettled).toHaveBeenCalledTimes(1)
    expect(newOnSettled).toHaveBeenCalledWith({
      online: true,
      suggestedRegion: 'cn',
      timedOut: false
    })
    expect(getInFlightRegionProbe()).toBeNull()
  })

  it('waitForInFlightRegionProbe 在 1_500ms 预算内自动跟随 non-force -> force 代次替换', async () => {
    let resolveOld!: (val: { ok: boolean; result?: { online: boolean } }) => void
    let resolveNew!: (val: { ok: boolean; result?: { online: boolean } }) => void
    let newSettled = false

    void runSharedRegionProbe(
      () =>
        new Promise(resolve => {
          resolveOld = resolve
        }),
      { timeoutMs: 4_000 }
    )

    const waitPromise = waitForInFlightRegionProbe(1_500)

    // 等待期间发生 non-force -> force 代次替换
    const newPromise = runSharedRegionProbe(
      () =>
        new Promise(resolve => {
          resolveNew = resolve
        }),
      { timeoutMs: 4_000, force: true }
    ).then(res => {
      newSettled = true
      return res
    })

    // 即使旧探针不先结束，新探针结束后 waitPromise 立即跟随完成
    setTimeout(() => {
      resolveNew({ ok: true, result: { online: true } })
    }, 20)

    const waited = await waitPromise
    await newPromise
    expect(waited).toBe(true)
    expect(newSettled).toBe(true)

    resolveOld({ ok: true, result: { online: false } })
  })
})
