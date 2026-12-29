/**
 * Decision Taxonomy Pipeline Integration CE 存根（`@pro/decision/decision-taxonomy-integration`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版安全空操作降级。
 */

import type { DecisionRuntimePort } from '@runtime/ai/decision-runtime-port'
import { DecisionIdleBackfillQueue, type DecisionIdleBackfillTask } from './decision-idle-backfill'

export const DECISION_TAXONOMY_DEFAULT_TIMEOUT_MS = 2500

let taxonomyIdleBackfillQueue: DecisionIdleBackfillQueue | null = null

export function getTaxonomyIdleBackfillQueue(): DecisionIdleBackfillQueue {
  if (!taxonomyIdleBackfillQueue) {
    taxonomyIdleBackfillQueue = new DecisionIdleBackfillQueue()
  }
  return taxonomyIdleBackfillQueue
}

export function enqueueTaxonomyIdleBackfill(_task: DecisionIdleBackfillTask): void {
  // CE 存根：安全空操作降级
}

export interface DecisionTaxonomyReconciliationInput {
  fileFingerprint: string
  filePath?: string
  fileName?: string
  extension?: string
  mediaKind?: 'image' | 'video' | 'audio' | 'document' | 'text' | 'code' | 'archive' | 'other'
  textContext?: string
  multimodalContent?: string | null
  groundTruthTags?: Array<{
    tagName?: string
    tagCode?: string
    code?: string
    confidence: number
    group?: string
    viaParentCode?: string
  }>
  dimResult?: {
    tags?: Array<{
      name?: string
      tagName?: string
      code?: string
      tagCode?: string
      confidence?: number
      viaParentCode?: string
      dimensionCode?: string
      group?: string
    }>
    [key: string]: unknown
  } | null
  timeoutMs?: number
  abortSignal?: AbortSignal
  port?: DecisionRuntimePort
}

export interface DecisionTaxonomyReconciliationSummary {
  executed: boolean
  skippedReason?: 'not_ready' | 'no_candidates' | 'timeout' | 'aborted' | 'degraded' | 'error'
  tier?: string
  reviewedCount: number
  promotedCount: number
  rejectedCount: number
  choiceAssignedCount: number
  elapsedMs: number
}

export async function runDecisionTaxonomyReconciliation(
  _input: DecisionTaxonomyReconciliationInput
): Promise<DecisionTaxonomyReconciliationSummary> {
  return {
    executed: false,
    skippedReason: 'not_ready',
    reviewedCount: 0,
    promotedCount: 0,
    rejectedCount: 0,
    choiceAssignedCount: 0,
    elapsedMs: 0
  }
}
