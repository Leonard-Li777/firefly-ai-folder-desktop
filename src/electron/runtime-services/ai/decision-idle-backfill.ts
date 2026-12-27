/**
 * Decision Idle Backfill Queue & 5-Tuple Atomic CAS Writeback (§2.2, §3.3, §6 Pitfall 4)
 *
 * @pitfall: 写回前必须原子 CAS 重验 file/taxonomy/template/model/calibration 五元版本与标签来源，严禁覆盖用户手动修改
 */

import type { DecisionVersionSnapshot } from './decision-runtime-port'

// ============================================================================
// Cold-Start Throttling Constants (§3.3)
// ============================================================================

/** Max items processed in a single cold-start idle backfill batch (no full-DB sync storm) */
export const DECISION_COLD_START_BATCH_LIMIT = 25 as const

/** Max concurrent in-flight decision tasks during idle backfill */
export const DECISION_COLD_START_MAX_CONCURRENCY = 2 as const

/** Cooperative cancellation latency target budget (ms) */
export const DECISION_IDLE_CANCEL_BUDGET_MS = 300 as const

/** Restart dedup watermark key for plugin install/upgrade tracking */
export const DECISION_COLD_START_RESTART_WATERMARK_KEY = 'decision_cold_start_watermark_v1' as const

// ============================================================================
// 5-Tuple Atomic CAS Writeback (Single SQLite Transaction)
// ============================================================================

export type DecisionWritebackSource =
  | 'tier3_deterministic_fallback'
  | 'tier2_cpu_onnx'
  | 'user'
  | 'manual'

export interface DecisionCurrentRecordState {
  version: DecisionVersionSnapshot
  source: DecisionWritebackSource | string
  decisionVersion: number
  isUserLocked?: boolean
}

export interface DecisionCasSqliteDb {
  transaction<T>(fn: () => T): () => T
}

export interface DecisionCasWritebackRequest<TResult = void> {
  db: DecisionCasSqliteDb
  /** Captured 5-tuple snapshot when the async task was submitted */
  expectedSnapshot: DecisionVersionSnapshot
  /** Monotonic decision version carried by this async writeback */
  incomingDecisionVersion: number
  /** Cooperative abort signal checked inside the transaction right before commit */
  signal?: AbortSignal
  /** Read current DB row state INSIDE the same transaction */
  readCurrentInTx: () => DecisionCurrentRecordState | null
  /** Execute writeback INSIDE the same transaction */
  writeInTx: () => TResult
}

export type DecisionCasWritebackOutcome<TResult = void> =
  | { status: 'committed'; value: TResult }
  | {
      status: 'discarded'
      reason: 'STALE_VERSION_DISCARDED' | 'USER_EDIT_PROTECTED' | 'CANCELLED'
      mismatchedFields?: Array<keyof DecisionVersionSnapshot | 'decisionVersion'>
    }

/**
 * Atomic compare-and-swap writeback inside a single SQLite transaction.
 * Rejects stale 5-tuple snapshots, active cancellation, and any attempt to overwrite user/manual edits.
 */
export function commitDecisionWritebackWithCas<TResult = void>(
  req: DecisionCasWritebackRequest<TResult>
): DecisionCasWritebackOutcome<TResult> {
  const tx = req.db.transaction((): DecisionCasWritebackOutcome<TResult> => {
    if (req.signal?.aborted) {
      return { status: 'discarded', reason: 'CANCELLED' }
    }

    const current = req.readCurrentInTx()
    if (!current) {
      return {
        status: 'discarded',
        reason: 'STALE_VERSION_DISCARDED',
        mismatchedFields: ['fileContentVersion']
      }
    }

    // Source priority iron rule: NEVER overwrite user / manual edits
    if (current.isUserLocked === true || current.source === 'user' || current.source === 'manual') {
      return { status: 'discarded', reason: 'USER_EDIT_PROTECTED' }
    }

    // 5-tuple exact version check
    const mismatchedFields: Array<keyof DecisionVersionSnapshot | 'decisionVersion'> = []
    if (current.version.fileContentVersion !== req.expectedSnapshot.fileContentVersion) {
      mismatchedFields.push('fileContentVersion')
    }
    if (current.version.taxonomyVersion !== req.expectedSnapshot.taxonomyVersion) {
      mismatchedFields.push('taxonomyVersion')
    }
    if (current.version.templateVersion !== req.expectedSnapshot.templateVersion) {
      mismatchedFields.push('templateVersion')
    }
    if (current.version.modelAssetHash !== req.expectedSnapshot.modelAssetHash) {
      mismatchedFields.push('modelAssetHash')
    }
    if (current.version.calibrationHash !== req.expectedSnapshot.calibrationHash) {
      mismatchedFields.push('calibrationHash')
    }
    if (mismatchedFields.length > 0) {
      return {
        status: 'discarded',
        reason: 'STALE_VERSION_DISCARDED',
        mismatchedFields
      }
    }

    // Monotonic version guard for same-source upgrades
    if (
      current.source === 'tier2_cpu_onnx' &&
      req.incomingDecisionVersion <= current.decisionVersion
    ) {
      return {
        status: 'discarded',
        reason: 'STALE_VERSION_DISCARDED',
        mismatchedFields: ['decisionVersion']
      }
    }

    if (req.signal?.aborted) {
      return { status: 'discarded', reason: 'CANCELLED' }
    }

    const value = req.writeInTx()
    return { status: 'committed', value }
  })

  return tx()
}

// ============================================================================
// Bounded Idle Backfill Queue with Cold-Start Throttling & Cooperative Cancel
// ============================================================================

export interface DecisionIdleBackfillTask {
  id: string
  /** Restart dedup watermark key (e.g. `${fileId}:${fileContentVersion}:${modelAssetHash}`) */
  watermarkKey: string
  snapshot: DecisionVersionSnapshot
  run: (signal: AbortSignal) => Promise<void>
}

export interface DecisionIdleBackfillBatchReport {
  enqueued: number
  executed: number
  skippedByWatermark: number
  deferredByBatchCap: number
  cancelled: number
  failed: number
}

export interface DecisionIdleBackfillQueueOptions {
  batchLimit?: number
  maxConcurrency?: number
  initialWatermarks?: Iterable<string>
}

export class DecisionIdleBackfillQueue {
  private readonly batchLimit: number
  private readonly maxConcurrency: number
  private readonly processedWatermarks: Set<string>
  private activeController: AbortController | null = null
  private inFlightPromise: Promise<DecisionIdleBackfillBatchReport> | null = null

  constructor(options: DecisionIdleBackfillQueueOptions = {}) {
    this.batchLimit = Math.max(1, options.batchLimit ?? DECISION_COLD_START_BATCH_LIMIT)
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DECISION_COLD_START_MAX_CONCURRENCY)
    this.processedWatermarks = new Set(options.initialWatermarks ?? [])
  }

  public getProcessedWatermarks(): string[] {
    return Array.from(this.processedWatermarks)
  }

  public isRunning(): boolean {
    return this.inFlightPromise !== null
  }

  /** Cooperative cancel; resolves once active boundary yields (< 300ms target) */
  public async cancelAll(): Promise<void> {
    if (this.activeController) {
      this.activeController.abort()
    }
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => {})
    }
  }

  /** Run a single throttled idle batch; never triggers unbounded full-DB scans */
  public runBatch(
    tasks: readonly DecisionIdleBackfillTask[]
  ): Promise<DecisionIdleBackfillBatchReport> {
    const controller = new AbortController()
    this.activeController = controller

    const runPromise = this.executeBatch(tasks, controller.signal).finally(() => {
      if (this.activeController === controller) {
        this.activeController = null
      }
      if (this.inFlightPromise === runPromise) {
        this.inFlightPromise = null
      }
    })
    this.inFlightPromise = runPromise
    return runPromise
  }

  private async executeBatch(
    tasks: readonly DecisionIdleBackfillTask[],
    signal: AbortSignal
  ): Promise<DecisionIdleBackfillBatchReport> {
    const report: DecisionIdleBackfillBatchReport = {
      enqueued: tasks.length,
      executed: 0,
      skippedByWatermark: 0,
      deferredByBatchCap: 0,
      cancelled: 0,
      failed: 0
    }

    const deduped: DecisionIdleBackfillTask[] = []
    const batchSeen = new Set<string>()
    for (const task of tasks) {
      if (this.processedWatermarks.has(task.watermarkKey) || batchSeen.has(task.watermarkKey)) {
        report.skippedByWatermark++
        continue
      }
      batchSeen.add(task.watermarkKey)
      if (deduped.length >= this.batchLimit) {
        report.deferredByBatchCap++
        continue
      }
      deduped.push(task)
    }

    let cursor = 0
    const worker = async (): Promise<void> => {
      while (true) {
        if (signal.aborted) {
          return
        }
        const idx = cursor++
        if (idx >= deduped.length) {
          return
        }
        const task = deduped[idx]
        if (signal.aborted) {
          report.cancelled++
          return
        }
        try {
          await task.run(signal)
          if (signal.aborted) {
            report.cancelled++
            return
          }
          this.processedWatermarks.add(task.watermarkKey)
          report.executed++
        } catch {
          if (signal.aborted) {
            report.cancelled++
            return
          }
          report.failed++
        }
      }
    }

    const workers: Promise<void>[] = []
    const workerCount = Math.min(this.maxConcurrency, deduped.length)
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker())
    }
    await Promise.all(workers)

    // Count remaining unstarted tasks as cancelled when aborted
    if (signal.aborted) {
      const remaining = deduped.length - (report.executed + report.cancelled + report.failed)
      if (remaining > 0) {
        report.cancelled += remaining
      }
    }

    return report
  }
}
