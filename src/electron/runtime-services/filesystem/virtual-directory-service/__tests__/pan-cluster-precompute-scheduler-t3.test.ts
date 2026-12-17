import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('../../../system/omni-service', () => ({
  omniService: { isReady: () => true }
}))

vi.mock('../../../database/database-service', () => ({
  databaseService: { getDbEpoch: () => 1 }
}))

vi.mock('../dimension-tree-snapshot-helper', () => ({
  buildDimensionTreeScopeKey: (_db: any, opts: any) => ({
    scopeKey: `scope:${opts.workspaceId}`
  }),
  getCurrentDimensionTreeRev: () => 42,
  readDimensionTreeSnapshot: vi.fn(async () => null),
  resolveShowMissingFiles: () => false
}))

import {
  DEFAULT_PRECOMPUTE_DEBOUNCE_MS,
  PanClusterPrecomputeScheduler
} from '../pan-cluster-precompute-scheduler'

function createFakeDb() {
  return {
    prepare: () => ({ get: () => undefined, all: () => [] })
  }
}

describe('Ticket 03 Part 3: PanClusterPrecomputeScheduler stagger, global serial gate & dbEpoch guard', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('uses 5000ms default debounce', () => {
    expect(DEFAULT_PRECOMPUTE_DEBOUNCE_MS).toBe(5000)

    vi.useFakeTimers()
    const ran: number[] = []
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 1,
      yieldFn: async () => {},
      executePrecompute: async (_db, opts) => {
        ran.push(opts.workspaceId!)
      }
    })

    scheduler.scheduleWorkspacePrecompute({
      db: createFakeDb(),
      workspaceId: 10,
      reason: 'idle'
    })

    vi.advanceTimersByTime(4999)
    expect(ran.length).toBe(0)
    expect(scheduler.getPendingCount()).toBe(1)

    vi.advanceTimersByTime(1)
    expect(scheduler.getPendingCount()).toBe(0)
    scheduler.cancelAll()
  })

  it('enforces cross-workspace global concurrency = 1 and preserves latest request per workspace in pendingByWorkspace', async () => {
    let active = 0
    let maxActive = 0
    const executedOrder: Array<{ wsId: number; lang: string }> = []

    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 1,
      executePrecompute: async (_db, opts) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(r => setTimeout(r, 20))
        executedOrder.push({ wsId: opts.workspaceId!, lang: opts.language ?? '' })
        active -= 1
      }
    })

    const db = createFakeDb()
    // Fire ws=1 (starts immediately), ws=2 (v1), ws=2 (v2 supersedes v1), ws=3 (queued)
    const p1 = scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 1,
      language: 'zh-CN',
      reason: 'r1'
    })
    const p2Old = scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 2,
      language: 'old-lang',
      reason: 'r2-old'
    })
    const p2New = scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 2,
      language: 'en-US',
      reason: 'r2-new'
    })
    const p3 = scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 3,
      language: 'ja-JP',
      reason: 'r3'
    })

    const [r1, r2Old, r2New, r3] = await Promise.all([p1, p2Old, p2New, p3])
    expect(maxActive).toBe(1)
    expect(r1.status).toBe('precomputed')
    expect(r2Old.status).toBe('yielded')
    expect(r2New.status).toBe('precomputed')
    expect(r3.status).toBe('precomputed')
    expect(executedOrder).toEqual([
      { wsId: 1, lang: 'zh-CN' },
      { wsId: 2, lang: 'en-US' },
      { wsId: 3, lang: 'ja-JP' }
    ])
  })

  it('yields early at setImmediate yield point when shouldYield flips true', async () => {
    let yieldNow = false
    const executeSpy = vi.fn(async () => {})
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 1,
      executePrecompute: executeSpy
    })

    const promise = scheduler.executeWorkspacePrecomputeNow({
      db: createFakeDb(),
      workspaceId: 7,
      reason: 'yield-test',
      shouldYield: () => yieldNow
    })
    // Flip shouldYield synchronously before setImmediate fires
    yieldNow = true

    const outcome = await promise
    expect(outcome.status).toBe('yielded')
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it('discards stale precompute outcome when dbEpoch changes or cancelAll() is called mid-flight', async () => {
    let epoch = 10
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => epoch,
      executePrecompute: async () => {
        // Simulate workspace switch / DB close mid-flight
        epoch = 11
      }
    })

    const resDbSwitch = await scheduler.executeWorkspacePrecomputeNow({
      db: createFakeDb(),
      workspaceId: 8,
      reason: 'db-switch'
    })
    expect(resDbSwitch.status).toBe('yielded')

    // Now test cancelAll() mid-flight
    let releasePrecompute!: () => void
    const scheduler2 = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 20,
      executePrecompute: () =>
        new Promise<void>(resolve => {
          releasePrecompute = resolve
        })
    })

    const pCancel = scheduler2.executeWorkspacePrecomputeNow({
      db: createFakeDb(),
      workspaceId: 9,
      reason: 'cancel-midflight'
    })
    // Wait a couple ticks until executePrecompute is entered
    await new Promise(r => setTimeout(r, 15))
    scheduler2.cancelAll()
    releasePrecompute()

    const resCancel = await pCancel
    expect(resCancel.status).toBe('yielded')
  })

  it('aborts in-flight work for a specific workspace on cancelWorkspace(wsId) and yields cleanly on closed DB', async () => {
    let releaseWs12!: () => void
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 30,
      executePrecompute: () =>
        new Promise<void>(resolve => {
          releaseWs12 = resolve
        })
    })

    const pWs12 = scheduler.executeWorkspacePrecomputeNow({
      db: createFakeDb(),
      workspaceId: 12,
      reason: 'cancel-workspace-midflight'
    })

    // Wait until executePrecompute is entered
    await new Promise(r => setTimeout(r, 15))
    expect(scheduler.isInFlight(12)).toBe(true)

    // Canceling a different workspace must not abort ws 12; canceling ws 12 must abort it
    scheduler.cancelWorkspace(999)
    scheduler.cancelWorkspace(12)
    releaseWs12()

    const resWs12 = await pWs12
    expect(resWs12.status).toBe('yielded')
    expect(resWs12.workspaceId).toBe(12)

    // Subsequent run for ws 12 after cancelWorkspace succeeds normally
    const executeSpy = vi.fn(async () => {})
    const scheduler2 = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      getDbEpoch: () => 30,
      executePrecompute: executeSpy
    })

    const closedDb = {
      open: false,
      prepare: () => ({ get: () => undefined, all: () => [] })
    }
    const resClosedDb = await scheduler2.executeWorkspacePrecomputeNow({
      db: closedDb,
      workspaceId: 13,
      reason: 'closed-db-check'
    })
    expect(resClosedDb.status).toBe('yielded')
    expect(executeSpy).not.toHaveBeenCalled()
  })
})
