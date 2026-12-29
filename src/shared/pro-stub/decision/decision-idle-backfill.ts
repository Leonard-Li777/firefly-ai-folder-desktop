/**
 * Decision Idle Backfill Queue & 6-Tuple Atomic CAS Writeback CE 存根（`@pro/decision/decision-idle-backfill`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版不执行后台闲时回填与 6 元 CAS 写回。
 */

import type { DecisionVersionSnapshot } from '@runtime/ai/decision-runtime-port'

export interface DecisionSixTupleVersionSnapshot extends DecisionVersionSnapshot {
  effectiveCalibrationHash?: string
  effectivePriorHash?: string
}

export const CANONICAL_TEXT_NULL_SENTINEL = '__NULL__' as const
export const DECISION_COLD_START_BATCH_LIMIT = 25 as const
export const DECISION_COLD_START_MAX_CONCURRENCY = 2 as const
export const DECISION_IDLE_CANCEL_BUDGET_MS = 300 as const
export const DECISION_COLD_START_RESTART_WATERMARK_KEY = 'decision_cold_start_watermark_v1' as const

export type DecisionWritebackSource =
  | 'user'
  | 'rule_preflight'
  | 'decision_model'
  | 'cloud_ai'
  | string

export interface DecisionCurrentRecordState {
  version: DecisionSixTupleVersionSnapshot
  source: DecisionWritebackSource
  tagGroup?: string
  workspaceId?: number | string
  decisionVersion: number
  isUserLocked?: boolean
}

export interface DecisionCasSqliteDb {
  transaction<T>(fn: () => T): () => T
}

export interface DecisionCasWritebackRequest<TResult = void> {
  db: DecisionCasSqliteDb
  expectedSnapshot: DecisionSixTupleVersionSnapshot
  incomingDecisionVersion: number
  workspaceId?: number | string
  requiresCanonicalText?: boolean
  readCurrentInTx: () => DecisionCurrentRecordState | null | undefined
  writeInTx: () => TResult
}

export type DecisionCasMismatchedField =
  | keyof DecisionVersionSnapshot
  | 'effectiveCalibrationHash'
  | 'effectivePriorHash'
  | 'workspaceId'

export type DecisionCasWritebackOutcome<TResult = void> =
  | { status: 'committed'; value: TResult }
  | { status: 'discarded'; reason: 'RECORD_NOT_FOUND' }
  | { status: 'discarded'; reason: 'USER_EDIT_PROTECTED' }
  | { status: 'discarded'; reason: 'CANONICAL_TEXT_MISSING_REVIEW_ONLY' }
  | {
      status: 'discarded'
      reason: 'STALE_VERSION_DISCARDED'
      mismatchedFields: DecisionCasMismatchedField[]
    }
  | {
      status: 'discarded'
      reason: 'STALE_DECISION_VERSION'
      currentDecisionVersion: number
      incomingDecisionVersion: number
    }

export function buildFileContentVersion(
  fileFingerprint: string,
  mtimeMs: number,
  canonicalTextHash: string | null | undefined
): string {
  const hashPart =
    typeof canonicalTextHash === 'string' && canonicalTextHash.trim().length > 0
      ? canonicalTextHash.trim()
      : CANONICAL_TEXT_NULL_SENTINEL
  return `${fileFingerprint}|${mtimeMs}|${hashPart}`
}

export function isCanonicalTextHashMissing(
  fileContentVersionOrHash: string | null | undefined
): boolean {
  if (fileContentVersionOrHash === null || fileContentVersionOrHash === undefined) return true
  const trimmed = fileContentVersionOrHash.trim()
  if (trimmed.length === 0 || trimmed === CANONICAL_TEXT_NULL_SENTINEL) return true
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|')
    const hashPart = parts[parts.length - 1]?.trim() ?? ''
    return hashPart.length === 0 || hashPart === CANONICAL_TEXT_NULL_SENTINEL
  }
  return false
}

export function commitDecisionWritebackWithCas<TResult = void>(
  _req: DecisionCasWritebackRequest<TResult>
): DecisionCasWritebackOutcome<TResult> {
  return { status: 'discarded', reason: 'RECORD_NOT_FOUND' }
}

export interface DecisionIdleBackfillTask {
  id: string
  watermarkKey: string
  workspaceId?: number | string
  fileId?: number | string
  run: (signal: AbortSignal) => Promise<void | { casStale?: boolean }>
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
  debounceMs?: number
  maxCasRetries?: number
}

export class DecisionIdleBackfillQueue {
  private readonly processedWatermarks = new Set<string>()

  constructor(_options: DecisionIdleBackfillQueueOptions = {}) {}

  getProcessedWatermarks(): string[] {
    return Array.from(this.processedWatermarks)
  }

  enqueueCoalesced(_task: DecisionIdleBackfillTask): void {}

  shutdown(): void {}

  async cancelActiveBatch(): Promise<{ cancelled: boolean; elapsedMs: number }> {
    return { cancelled: false, elapsedMs: 0 }
  }

  async runBatch(tasks: DecisionIdleBackfillTask[]): Promise<DecisionIdleBackfillBatchReport> {
    return {
      enqueued: tasks.length,
      executed: 0,
      skippedByWatermark: 0,
      deferredByBatchCap: 0,
      cancelled: 0,
      failed: 0
    }
  }
}
