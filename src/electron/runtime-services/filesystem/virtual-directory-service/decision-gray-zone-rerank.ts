/**
 * Phase 2 Gray-Zone Decision Rerank (§2.5 / Ticket 05)
 *
 * Strictly mounted in HybridSearchArbiter Phase 2 (after `onPhase1` and `zvec` fusion pool):
 * - Zero impact on Phase 1 pure local SQLite `<= 50 ms` first-screen path.
 * - Explicitly does NOT perform search query intent routing.
 * - Only reranks the uncertain middle gray-zone slice (high-score direct pass, low-score direct drop).
 * - Hard timeout budget: `AbortSignal.timeout(250)` linked with external `signal`.
 * - Architecture-differentiated `K_rerank`:
 *   - `late-interaction`: capped to `8..12` (default `10`).
 *   - `early-fusion`: capped to `<= 4`, or skipped entirely when `earlyFusionP95Ms > timeoutMs`.
 * - Rank score: uses same-model same-batch `noulLogitMargin` when
 *   `noulLogitMarginAvailable === true`, otherwise falls back to calibrated `noulProbability`
 *   (via `getSameBatchNoulRankScore`).
 * - Any timeout, abort, unavailability, or error 100% silently falls back to the original fusion order.
 */

import { LogCategory, logger } from '@firefly/shared'
import {
  sanitizeUntrustedText,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../../ai/decision-runtime-port'
import { getSameBatchNoulRankScore } from '../../clustering/decision-clustering-arbiter'
import type { HybridRankedCandidate, NameMapEntry } from './hybrid-search-host'

export const DECISION_RERANK_TIMEOUT_MS = 250
export const DECISION_RERANK_LATE_INTERACTION_MIN_K = 8
export const DECISION_RERANK_LATE_INTERACTION_MAX_K = 12
export const DECISION_RERANK_LATE_INTERACTION_DEFAULT_K = 10
export const DECISION_RERANK_EARLY_FUSION_MAX_K = 4

export type DecisionRerankArchitecture = 'late-interaction' | 'early-fusion'

export interface DecisionGrayZoneRerankConfig {
  port: DecisionRuntimePort
  /** Optional runtime readiness gate; when returning false, rerank is skipped with zero overhead */
  isEnabled?: () => boolean
  architecture?: DecisionRerankArchitecture
  /** Desired gray-zone candidate cap; clamped per architecture rules */
  kRerank?: number
  /** From model manifest.json (`manifest.noul_logit_margin_available === true`) */
  noulLogitMarginAvailable?: boolean
  /** Measured P95 latency for early-fusion models; skips rerank if over timeout budget */
  earlyFusionP95Ms?: number
  /** Timeout budget in ms (hard-capped at 250 ms) */
  timeoutMs?: number
  /** Candidates with `score >= topScore * grayZoneHighRatio` (or literal exact match) stay pinned above */
  grayZoneHighRatio?: number
  /** Candidates with `score < topScore * grayZoneLowRatio` stay untouched below */
  grayZoneLowRatio?: number
  /** Optional custom state builder for candidate metadata */
  buildCandidateState?: (candidate: HybridRankedCandidate, nameEntry?: NameMapEntry) => string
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

/**
 * Selects only the uncertain middle gray-zone slice from an already fused candidate list.
 * High-confidence exact/top hits stay pinned at the top; low-score tail stays untouched.
 */
export function selectGrayZoneSlice(
  candidates: readonly HybridRankedCandidate[],
  opts: {
    kRerank: number
    grayZoneHighRatio?: number
    grayZoneLowRatio?: number
  }
): GrayZoneSlice | null {
  if (candidates.length < 2 || opts.kRerank <= 0) return null

  const topScore = candidates[0]?.score ?? 0
  if (!Number.isFinite(topScore) || topScore <= 0) return null

  const highRatio = opts.grayZoneHighRatio ?? 0.92
  const lowRatio = opts.grayZoneLowRatio ?? 0.25
  const highCutoff = topScore * highRatio
  const lowCutoff = topScore * lowRatio

  // Skip exact/literal pinned hits and strictly high-confidence direct-pass top items
  let startIndex = 0
  while (startIndex < candidates.length) {
    const c = candidates[startIndex]
    const isDirectPass =
      c.exactRank === 1 || (c.realNameBoost !== undefined && c.realNameBoost >= 0.85)
    if (isDirectPass || c.score >= highCutoff) {
      startIndex += 1
    } else {
      break
    }
  }

  if (startIndex >= candidates.length) return null

  let endIndex = startIndex
  while (endIndex < candidates.length && endIndex - startIndex < opts.kRerank) {
    const c = candidates[endIndex]
    if (c.score < lowCutoff) {
      break
    }
    endIndex += 1
  }

  if (endIndex - startIndex < 2) return null

  return {
    startIndex,
    endIndex,
    items: candidates.slice(startIndex, endIndex)
  }
}

function createLinkedTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const safeTimeoutMs = Math.max(1, Math.min(DECISION_RERANK_TIMEOUT_MS, Math.floor(timeoutMs)))
  const timeoutSignal = AbortSignal.timeout(safeTimeoutMs)

  if (!externalSignal) {
    return { signal: timeoutSignal, cleanup: () => {} }
  }

  if (typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([externalSignal, timeoutSignal]),
      cleanup: () => {}
    }
  }

  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(externalSignal.reason)
  const onTimeoutAbort = () => controller.abort(timeoutSignal.reason)
  if (externalSignal.aborted) {
    controller.abort(externalSignal.reason)
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (timeoutSignal.aborted) {
    controller.abort(timeoutSignal.reason)
  } else {
    timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      externalSignal.removeEventListener('abort', onExternalAbort)
      timeoutSignal.removeEventListener('abort', onTimeoutAbort)
    }
  }
}

function truncateAndSanitize(
  input: string,
  maxChars: number,
  reservedTokens: readonly string[] = []
): string {
  const truncated = input.length > maxChars ? input.slice(0, maxChars) : input
  return sanitizeUntrustedText(truncated, reservedTokens)
}

function defaultCandidateState(candidate: HybridRankedCandidate, nameEntry?: NameMapEntry): string {
  const parts: string[] = []
  if (nameEntry?.name) parts.push(`name:${truncateAndSanitize(nameEntry.name, 120)}`)
  if (nameEntry?.smartName) {
    parts.push(`smart_name:${truncateAndSanitize(nameEntry.smartName, 120)}`)
  }
  if (candidate.matchedPinyinText) {
    parts.push(`pinyin:${truncateAndSanitize(candidate.matchedPinyinText, 64)}`)
  }
  if (candidate.matchedChunk?.snippet) {
    parts.push(`snippet:${truncateAndSanitize(candidate.matchedChunk.snippet, 240)}`)
  }
  if (parts.length === 0) {
    parts.push(`fp:${candidate.fileFingerprint.slice(0, 16)}`)
  }
  return parts.join(' | ')
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('decision rerank aborted'))
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(signal.reason ?? new Error('decision rerank aborted')),
      { once: true }
    )
  })
}

export async function rerankGrayZoneCandidates(params: {
  keyword: string
  candidates: readonly HybridRankedCandidate[]
  config?: DecisionGrayZoneRerankConfig
  externalSignal?: AbortSignal
  nameMap?: Map<string, NameMapEntry>
}): Promise<DecisionGrayZoneRerankResult> {
  const original = params.candidates as HybridRankedCandidate[]
  const config = params.config
  if (!config || original.length < 2) {
    return { candidates: original, applied: false, reason: 'empty', rerankedCount: 0 }
  }
  if (params.externalSignal?.aborted) {
    return { candidates: original, applied: false, reason: 'aborted', rerankedCount: 0 }
  }

  const architecture: DecisionRerankArchitecture = config.architecture ?? 'late-interaction'
  const timeoutMs = Math.max(
    1,
    Math.min(DECISION_RERANK_TIMEOUT_MS, config.timeoutMs ?? DECISION_RERANK_TIMEOUT_MS)
  )

  if (
    architecture === 'early-fusion' &&
    typeof config.earlyFusionP95Ms === 'number' &&
    config.earlyFusionP95Ms > timeoutMs
  ) {
    return {
      candidates: original,
      applied: false,
      reason: 'early_fusion_over_budget',
      rerankedCount: 0
    }
  }

  const kRerank = resolveEffectiveRerankK(architecture, config.kRerank)
  const slice = selectGrayZoneSlice(original, {
    kRerank,
    grayZoneHighRatio: config.grayZoneHighRatio,
    grayZoneLowRatio: config.grayZoneLowRatio
  })
  if (!slice) {
    return { candidates: original, applied: false, reason: 'no_gray_zone', rerankedCount: 0 }
  }

  const safeQuery = truncateAndSanitize(params.keyword, 160)
  const stateBuilder = config.buildCandidateState ?? defaultCandidateState
  const stateCandidates = slice.items.map((candidate, idx) => ({
    id: `c${idx}`,
    text: stateBuilder(candidate, params.nameMap?.get(candidate.fileFingerprint))
  }))
  const questions: DecisionQuestion[] = slice.items.map((_candidate, idx) => ({
    id: `q_${idx}`,
    type: 'noul',
    instructions: `Is candidate c${idx} directly relevant to the user search query?`
  }))

  const { signal, cleanup } = createLinkedTimeoutSignal(timeoutMs, params.externalSignal)
  try {
    const batchResult = await Promise.race([
      config.port.batchEvaluate(
        {
          query: safeQuery,
          candidates: stateCandidates
        },
        questions,
        { signal }
      ),
      rejectOnAbort(signal)
    ])

    if (signal.aborted) {
      return { candidates: original, applied: false, reason: 'aborted', rerankedCount: 0 }
    }
    if (!batchResult || batchResult.tier === 'tier3_deterministic_fallback') {
      return { candidates: original, applied: false, reason: 'tier3_fallback', rerankedCount: 0 }
    }

    const noulLogitMarginAvailable = Boolean(config.noulLogitMarginAvailable)
    let scoreKind: 'noul_logit_margin' | 'noul_probability' = 'noul_probability'
    let answeredCount = 0

    const scored = slice.items.map((item, idx) => {
      const answer = batchResult.answers[`q_${idx}`]
      if (!answer || answer.type !== 'noul') {
        return { item, originalIdx: idx, hasScore: false, score: Number.NEGATIVE_INFINITY }
      }
      answeredCount += 1
      const ranked = getSameBatchNoulRankScore(answer, noulLogitMarginAvailable)
      scoreKind = ranked.kind
      return { item, originalIdx: idx, hasScore: true, score: ranked.score }
    })

    if (answeredCount < 2) {
      return {
        candidates: original,
        applied: false,
        reason: 'insufficient_answers',
        rerankedCount: 0
      }
    }

    scored.sort((a, b) => {
      if (a.hasScore !== b.hasScore) return a.hasScore ? -1 : 1
      if (a.hasScore && b.hasScore && b.score !== a.score) return b.score - a.score
      return a.originalIdx - b.originalIdx
    })

    const nextCandidates = [...original]
    for (let i = 0; i < scored.length; i += 1) {
      nextCandidates[slice.startIndex + i] = scored[i].item
    }

    if (batchResult.tier === 'tier2_cpu_onnx') {
      logger.info(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DecisionSearchRerank] tier=tier2_cpu_onnx reranked=${slice.items.length} answered=${answeredCount} scoreKind=${scoreKind} queryLen=${safeQuery.length}`
      )
    }

    return {
      candidates: nextCandidates,
      applied: true,
      rerankedCount: slice.items.length,
      rankScoreKind: scoreKind
    }
  } catch (err: unknown) {
    logger.debug(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] Phase 2 灰区精排超时/取消/异常，无感回退原排序:',
      err instanceof Error ? err.message : String(err)
    )
    return {
      candidates: original,
      applied: false,
      reason: 'timeout_or_error',
      rerankedCount: 0
    }
  } finally {
    cleanup()
  }
}
