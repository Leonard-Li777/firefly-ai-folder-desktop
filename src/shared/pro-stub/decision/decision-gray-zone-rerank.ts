/**
 * Community Edition (CE) fallback stub for `@pro/decision/decision-gray-zone-rerank`.
 * Returns un-reranked pass-through results without gray-zone decision reranking.
 */

import type {
  DecisionRuntimeManifestSubset,
  DecisionRuntimePort
} from '@runtime/ai/decision-runtime-port'
import type { UniversalDecisionRouter } from '@runtime/ai/universal-decision-router'
import type {
  HybridRankedCandidate,
  NameMapEntry
} from '@runtime/filesystem/virtual-directory-service/hybrid-search-host'

export const DECISION_RERANK_TIMEOUT_MS = 250
export const DECISION_RERANK_LATE_INTERACTION_MIN_K = 8
export const DECISION_RERANK_LATE_INTERACTION_MAX_K = 12
export const DECISION_RERANK_LATE_INTERACTION_DEFAULT_K = 10
export const DECISION_RERANK_EARLY_FUSION_MAX_K = 4

export type DecisionRerankArchitecture = 'late-interaction' | 'early-fusion'

export function mapScorerToRerankArch(scorerArchitecture?: string): DecisionRerankArchitecture {
  const normalized = scorerArchitecture?.trim().toLowerCase()
  if (normalized === 'cross_encoder' || normalized === 'listwise_schema') {
    return 'early-fusion'
  }
  return 'late-interaction'
}

export interface CandidateRichMetadata {
  summary?: string
  tags?: string[]
}

export interface DecisionGrayZoneRerankConfig {
  router?: UniversalDecisionRouter
  port?: DecisionRuntimePort
  isEnabled?: () => boolean
  getManifest?: () => DecisionRuntimeManifestSubset | undefined
  architecture?: DecisionRerankArchitecture
  kRerank?: number
  noulLogitMarginAvailable?: boolean
  earlyFusionP95Ms?: number
  timeoutMs?: number
  grayZoneHighRatio?: number
  grayZoneLowRatio?: number
  buildCandidateState?: (
    candidate: HybridRankedCandidate,
    nameEntry?: NameMapEntry,
    richMeta?: CandidateRichMetadata
  ) => string
}

export interface GrayZoneSlice {
  startIndex: number
  endIndex: number
  items: HybridRankedCandidate[]
}

export interface DecisionGrayZoneRerankResult {
  candidates: HybridRankedCandidate[]
  applied: boolean
  reason?:
    | 'empty'
    | 'aborted'
    | 'no_gray_zone'
    | 'early_fusion_over_budget'
    | 'fast_lane_busy_skip'
    | 'tier3_fallback'
    | 'timeout_or_error'
    | 'insufficient_answers'
  rerankedCount: number
  rankScoreKind?: 'noul_logit_margin' | 'noul_probability'
}

export function resolveEffectiveRerankK(
  architecture: DecisionRerankArchitecture,
  requestedK?: number
): number {
  if (architecture === 'early-fusion') {
    const raw =
      typeof requestedK === 'number' && Number.isFinite(requestedK)
        ? Math.floor(requestedK)
        : DECISION_RERANK_EARLY_FUSION_MAX_K
    return Math.max(1, Math.min(DECISION_RERANK_EARLY_FUSION_MAX_K, raw))
  }
  const raw =
    typeof requestedK === 'number' && Number.isFinite(requestedK)
      ? Math.floor(requestedK)
      : DECISION_RERANK_LATE_INTERACTION_DEFAULT_K
  return Math.max(
    DECISION_RERANK_LATE_INTERACTION_MIN_K,
    Math.min(DECISION_RERANK_LATE_INTERACTION_MAX_K, raw)
  )
}

export function selectGrayZoneSlice(
  _candidates: readonly HybridRankedCandidate[],
  _opts: {
    kRerank: number
    grayZoneHighRatio?: number
    grayZoneLowRatio?: number
    highConfidenceFloor?: number
  }
): GrayZoneSlice | null {
  return null
}

export async function rerankGrayZoneCandidates(params: {
  keyword: string
  candidates: readonly HybridRankedCandidate[]
  config?: DecisionGrayZoneRerankConfig
  externalSignal?: AbortSignal
  nameMap?: Map<string, NameMapEntry>
  loadCandidateRichMetadata?: (
    fingerprints: readonly string[]
  ) => Map<string, CandidateRichMetadata>
}): Promise<DecisionGrayZoneRerankResult> {
  return {
    candidates: params.candidates as HybridRankedCandidate[],
    applied: false,
    reason: 'no_gray_zone',
    rerankedCount: 0
  }
}
