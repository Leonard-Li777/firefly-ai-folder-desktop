/**
 * Decision Idle Backfill Queue & 6-Tuple Atomic CAS Thin Re-Export Facade (Open-Core Shell)
 *
 * 核心算法实现归属 Pro 私有仓 `@pro/decision/decision-idle-backfill`
 * （Lite 社区版自动降级至 `src/shared/pro-stub/decision/decision-idle-backfill.ts`）。
 */

export {
  CANONICAL_TEXT_NULL_SENTINEL,
  DECISION_COLD_START_BATCH_LIMIT,
  DECISION_COLD_START_MAX_CONCURRENCY,
  DECISION_IDLE_CANCEL_BUDGET_MS,
  DECISION_COLD_START_RESTART_WATERMARK_KEY,
  buildFileContentVersion,
  isCanonicalTextHashMissing,
  commitDecisionWritebackWithCas,
  DecisionIdleBackfillQueue
} from '@pro/decision/decision-idle-backfill'

export type {
  DecisionSixTupleVersionSnapshot,
  DecisionWritebackSource,
  DecisionCurrentRecordState,
  DecisionCasSqliteDb,
  DecisionCasWritebackRequest,
  DecisionCasMismatchedField,
  DecisionCasWritebackOutcome,
  DecisionIdleBackfillTask,
  DecisionIdleBackfillBatchReport,
  DecisionIdleBackfillQueueOptions
} from '@pro/decision/decision-idle-backfill'
