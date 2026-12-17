import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))
vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))
import {
  EVENT_LOOP_DELAY_EXCEEDED_EVENT,
  MAX_TRACKED_OPS,
  OVERFLOW_OP_KEY,
  type EventLoopDelayHistogramLike,
  type EventLoopDelaySample,
  getRecentEventLoopDelaySample,
  recordMainThreadOpDuration,
  startEventLoopDelayMonitor,
  stopEventLoopDelayMonitor
} from '@pro/perf/event-loop-monitor'
import { TagReconciliationSaver, setTagSaverSlowOpObserver } from '@firefly/core-engine'
import {
  DEFAULT_SQLITE_PRAGMAS,
  WAL_AUTOCHECKPOINT_PAGES,
  WAL_EXPERIMENT_ALERT_PAGES,
  applySqliteConnectionPragmas,
  enforceWalExperimentFallbackIfNeeded
} from '../database-service/sqlite-connection-setup'
import { runIdleCheckpointNow } from '../database-service/query-proxy-maintenance'
import type { DatabaseQueryProxyHost } from '../database-service/query-proxy-host'

class FakeHistogram implements EventLoopDelayHistogramLike {
  enabled = false
  resetCalls = 0
  p50Ns = 2_000_000
  p99Ns = 10_000_000
  maxNs = 12_000_000
  meanNs = 4_000_000
  count = 100

  enable(): void {
    this.enabled = true
  }

  disable(): void {
    this.enabled = false
  }

  reset(): void {
    this.resetCalls += 1
  }

  percentile(p: number): number {
    return p >= 99 ? this.p99Ns : this.p50Ns
  }

  get max(): number {
    return this.maxNs
  }

  get mean(): number {
    return this.meanNs
  }
}

describe('Ticket 04: event-loop slow-op attribution & WAL baseline', () => {
  afterEach(() => {
    stopEventLoopDelayMonitor()
    setTagSaverSlowOpObserver(null)
    vi.useRealTimers()
  })

  it('aggregates 50x8ms sub-threshold calls + spikes, folds >32 keys into __other__, and resets every histogram window', () => {
    vi.useFakeTimers()
    const histogram = new FakeHistogram()
    const reported: Array<{ event: string; props: Record<string, unknown> }> = []
    const warnCalls: string[] = []

    const started = startEventLoopDelayMonitor({
      force: true,
      windowMs: 1000,
      thresholdMs: 50,
      minReportIntervalMs: 1000,
      createHistogram: () => histogram,
      logger: {
        warn: (msg: string) => warnCalls.push(msg)
      },
      reporter: (event, props) => reported.push({ event, props })
    })
    expect(started).toBe(true)

    // Window 1: exceeded (p99 = 80ms)
    histogram.p99Ns = 80_000_000
    histogram.maxNs = 120_000_000

    // 50 high-frequency 8ms calls -> total 400ms (topTotalOp)
    for (let i = 0; i < 50; i += 1) {
      recordMainThreadOpDuration('frequent.small_sync', 8)
    }
    // Single spikes -> topSlowOps top 3 by maxMs
    recordMainThreadOpDuration('spike.alpha', 95)
    recordMainThreadOpDuration('spike.beta', 70)
    recordMainThreadOpDuration('spike.gamma', 55)

    // Fill remaining unique op slots beyond MAX_TRACKED_OPS (32)
    for (let i = 0; i < MAX_TRACKED_OPS + 5; i += 1) {
      recordMainThreadOpDuration(`bulk.op_${i}`, i === MAX_TRACKED_OPS + 4 ? 110 : 1)
    }

    vi.advanceTimersByTime(1000)

    const sample1 = getRecentEventLoopDelaySample() as EventLoopDelaySample
    expect(sample1).not.toBeNull()
    expect(sample1.exceeded).toBe(true)
    expect(histogram.resetCalls).toBe(2)

    // __other__ must capture the 110ms overflow spike without dropping it
    expect(sample1.topSlowOps).toBeDefined()
    expect(sample1.topSlowOps!.length).toBe(3)
    expect(sample1.topSlowOps![0].op).toBe(OVERFLOW_OP_KEY)
    expect(sample1.topSlowOps![0].maxMs).toBe(110)
    expect(sample1.topSlowOps![1].op).toBe('spike.alpha')
    expect(sample1.topSlowOps![1].maxMs).toBe(95)
    expect(sample1.topSlowOps![2].op).toBe('spike.beta')
    expect(sample1.topSlowOps![2].maxMs).toBe(70)

    // frequent.small_sync (50 * 8ms = 400ms) must be topTotalOp
    expect(sample1.topTotalOp).toEqual({
      op: 'frequent.small_sync',
      count: 50,
      maxMs: 8,
      totalMs: 400
    })
    expect(typeof sample1.processCpuUserDeltaMs).toBe('number')
    expect(typeof sample1.processCpuSystemDeltaMs).toBe('number')

    // Reporter & warn received attribution fields
    expect(reported.length).toBe(1)
    expect(reported[0].event).toBe(EVENT_LOOP_DELAY_EXCEEDED_EVENT)
    expect(reported[0].props.topTotalOp).toEqual(sample1.topTotalOp)
    expect(warnCalls.length).toBe(1)
    expect(warnCalls[0]).toContain('topTotalOp=frequent.small_sync')

    // Window 2: non-exceeded (p99 = 10ms) with a new op; must NOT leak Window 1 ops
    histogram.p99Ns = 10_000_000
    recordMainThreadOpDuration('window2.quiet_op', 5)
    vi.advanceTimersByTime(1000)

    const sample2 = getRecentEventLoopDelaySample() as EventLoopDelaySample
    expect(sample2.exceeded).toBe(false)
    expect(histogram.resetCalls).toBe(3)
    expect(sample2.topSlowOps).toEqual([{ op: 'window2.quiet_op', count: 1, maxMs: 5, totalMs: 5 }])
    expect(sample2.topTotalOp).toEqual({
      op: 'window2.quiet_op',
      count: 1,
      maxMs: 5,
      totalMs: 5
    })

    // Window 3: no ops recorded -> after non-exceeded Window 2 reset, maps must be empty
    vi.advanceTimersByTime(1000)
    const sample3 = getRecentEventLoopDelaySample() as EventLoopDelaySample
    expect(histogram.resetCalls).toBe(4)
    expect(sample3.topSlowOps).toBeUndefined()
    expect(sample3.topTotalOp).toBeUndefined()
  })

  it('TagReconciliationSaver reports saveTags duration only when observer is injected', () => {
    const observed: Array<{ op: string; durationMs: number }> = []
    const fakeStmt = {
      run: vi.fn(() => ({ changes: 1 })),
      get: vi.fn(() => undefined),
      all: vi.fn(() => [])
    }
    const fakeDb = {
      transaction: <T extends (...args: any[]) => any>(fn: T) => fn,
      prepare: vi.fn(() => fakeStmt)
    } as unknown as Database.Database

    const sampleTag = {
      tag_code: 'topic.finance',
      tag_name: 'Finance',
      dimension_code: 'topic',
      confidence: 0.9,
      source: 'ai'
    } as any

    // Without observer: runs cleanly with zero overhead
    TagReconciliationSaver.saveTags(fakeDb, 'file-1', [sampleTag])
    expect(observed.length).toBe(0)

    // With observer injected: reports tag_saver.save_tags
    setTagSaverSlowOpObserver((op, durationMs) => {
      observed.push({ op, durationMs })
    })
    TagReconciliationSaver.saveTags(fakeDb, 'file-1', [sampleTag])
    expect(observed.length).toBe(1)
    expect(observed[0].op).toBe('tag_saver.save_tags')
    expect(observed[0].durationMs).toBeGreaterThanOrEqual(0)
  })

  it('keeps Phase 1 WAL autocheckpoint baseline at 1000 and enforces >8000 pages experiment fallback', () => {
    expect(WAL_AUTOCHECKPOINT_PAGES).toBe(1000)
    expect(WAL_EXPERIMENT_ALERT_PAGES).toBe(8000)
    expect(DEFAULT_SQLITE_PRAGMAS.wal_autocheckpoint).toBe(1000)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-wal-t4-'))
    const dbPath = path.join(tmpDir, 'test.sqlite')
    const db = new Database(dbPath)
    try {
      applySqliteConnectionPragmas(db)
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(1000)

      // Simulate experiment group setting wal_autocheckpoint = 0
      db.pragma('wal_autocheckpoint = 0')
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0)

      // Below or at 8000 pages -> no fallback
      expect(enforceWalExperimentFallbackIfNeeded(db, 8000, true)).toBe(false)
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0)

      // Experiment disabled -> no fallback even if >8000
      expect(enforceWalExperimentFallbackIfNeeded(db, 9500, false)).toBe(false)
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0)

      // Experiment enabled & >8000 pages -> automatically reverts to 1000
      expect(enforceWalExperimentFallbackIfNeeded(db, 8001, true)).toBe(true)
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(1000)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('records wal.checkpoint.passive duration inside runIdleCheckpointNow', () => {
    vi.useFakeTimers()
    const histogram = new FakeHistogram()
    startEventLoopDelayMonitor({
      force: true,
      windowMs: 1000,
      thresholdMs: 50,
      createHistogram: () => histogram
    })

    const fakeDb = {
      pragma: vi.fn((sql: string) => {
        if (sql.includes('wal_checkpoint')) {
          return [{ busy: 0, log: 12, checkpointed: 12 }]
        }
        return undefined
      })
    } as unknown as Database.Database

    const host = {
      db: fakeDb,
      isIntegrityCheckRunning: true, // skip optimize/vacuum side effects
      isQuarantined: false,
      setLastIdleCheckpointRecord: vi.fn(),
      incrementIdleCheckpointCount: vi.fn(() => 1)
    } as unknown as DatabaseQueryProxyHost

    runIdleCheckpointNow(host, 'test-idle')
    vi.advanceTimersByTime(1000)

    const sample = getRecentEventLoopDelaySample()
    expect(sample?.topSlowOps?.some(op => op.op === 'wal.checkpoint.passive')).toBe(true)
  })
})
