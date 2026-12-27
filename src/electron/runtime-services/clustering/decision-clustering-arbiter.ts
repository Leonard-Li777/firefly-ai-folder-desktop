/**
 * Smart Clustering Edge Arbitration Service (§2.5)
 *
 * - Only triggers on borderline 10%–20% samples where Top-2 centroid distance margin is small.
 * - Pairwise `Noul` cluster merge decisions are NOT transitive: strictly forbids union-find cascading.
 * - When `noulLogitMarginAvailable === true`, prioritizes same-model same-batch `noulLogitMargin`
 *   for ranking; falls back to calibrated `noulProbability` (never derives fake logits from probabilities).
 */

import type {
  DecisionAnswer,
  DecisionBatchResult,
  DecisionQuestion,
  DecisionRouteAction,
  DecisionRuntimePort
} from '../ai/decision-runtime-port'
import { resourceArbiter } from '../resource-arbiter'

const MAX_INPROC_SLICE_MS = 30

function yieldImmediate(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export interface EdgeClusteringCandidateSample {
  sampleId: string
  /** Distance to nearest centroid (smaller = closer) */
  top1Distance: number
  /** Distance to second-nearest centroid */
  top2Distance: number
  top1ClusterId: string
  top2ClusterId: string
  state: string | Record<string, unknown>
}

export interface SelectEdgeSamplesOptions {
  /** Fraction of borderline samples to select (clamped within [0.10, 0.20], default 0.15) */
  fraction?: number
  /** Minimum Top-2 margin below which a sample qualifies as borderline (default unlimited beyond fraction) */
  maxMargin?: number
}

export interface EdgeMergePair {
  pairId: string
  clusterAId: string
  clusterBId: string
  state: string | Record<string, unknown>
  instructions: string
}

export interface EdgeMergeArbitrationResult {
  pairId: string
  clusterAId: string
  clusterBId: string
  mergeApproved: boolean
  route: DecisionRouteAction
  /** Same-model same-batch ranking score (logit margin if available, else calibrated probability) */
  rankScore: number
  rankScoreKind: 'noul_logit_margin' | 'noul_probability'
  /** Explicitly documents that pairwise Noul must never be union-find cascaded */
  forbidTransitiveCascade: true
}

/**
 * Selects only the borderline 10%–20% of samples closest to the Top-2 cluster boundary.
 */
export function selectEdgeClusteringSamples(
  samples: readonly EdgeClusteringCandidateSample[],
  options: SelectEdgeSamplesOptions = {}
): EdgeClusteringCandidateSample[] {
  if (samples.length === 0) return []
  const rawFraction = options.fraction ?? 0.15
  const fraction = Math.max(0.1, Math.min(0.2, rawFraction))
  const withMargin = samples.map(sample => ({
    sample,
    margin: Math.abs(sample.top2Distance - sample.top1Distance)
  }))

  const filtered =
    options.maxMargin !== undefined
      ? withMargin.filter(item => item.margin <= options.maxMargin!)
      : withMargin

  if (filtered.length === 0) return []

  filtered.sort((a, b) => a.margin - b.margin)
  const cap = Math.max(1, Math.ceil(samples.length * fraction))
  return filtered.slice(0, cap).map(item => item.sample)
}

/**
 * Rank score extractor for same-model same-batch `Noul` answers.
 * Never invents fake logits from probabilities.
 */
export function getSameBatchNoulRankScore(
  answer: DecisionAnswer,
  noulLogitMarginAvailable: boolean
): { score: number; kind: 'noul_logit_margin' | 'noul_probability' } {
  if (
    noulLogitMarginAvailable &&
    typeof answer.noulLogitMargin === 'number' &&
    Number.isFinite(answer.noulLogitMargin)
  ) {
    return { score: answer.noulLogitMargin, kind: 'noul_logit_margin' }
  }
  return {
    score: typeof answer.noulProbability === 'number' ? answer.noulProbability : 0.5,
    kind: 'noul_probability'
  }
}

/**
 * Arbitrate pairwise cluster merges using `Noul` within a single model & batch.
 * Strictly forbids union-find transitive cascading (`forbidTransitiveCascade: true`).
 */
export async function arbitrateEdgeClusterMerges(
  port: DecisionRuntimePort,
  pairs: readonly EdgeMergePair[],
  options: {
    noulLogitMarginAvailable?: boolean
    signal?: AbortSignal
  } = {}
): Promise<{
  tier: DecisionBatchResult['tier']
  degradeChain: DecisionBatchResult['degradeChain']
  results: EdgeMergeArbitrationResult[]
  forbidTransitiveCascade: true
}> {
  if (pairs.length === 0) {
    return {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      results: [],
      forbidTransitiveCascade: true
    }
  }

  const questions: DecisionQuestion[] = pairs.map(p => ({
    id: p.pairId,
    type: 'noul',
    instructions: p.instructions
  }))

  const batchState = {
    pairs: pairs.map(p => ({
      pairId: p.pairId,
      clusterAId: p.clusterAId,
      clusterBId: p.clusterBId,
      state: p.state
    }))
  }

  const estimatedRamMb = Math.max(32, Math.ceil((pairs.length * 0.5) / 1))
  const combinedController = new AbortController()
  const onExternalAbort = () => combinedController.abort(options.signal?.reason ?? 'aborted')
  if (options.signal?.aborted) combinedController.abort(options.signal.reason ?? 'aborted')
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })

  const admission = await resourceArbiter.admit({
    callerId: 'decision_clustering_arbiter',
    priority: 'P2',
    targets: ['inproc_ram_burst'],
    targetModes: { inproc_ram_burst: 'cpu_ram' },
    targetDemands: { inproc_ram_burst: { ramMb: estimatedRamMb, vramMb: 0 } },
    executionProvider: 'cpu',
    cancelable: true,
    onPreempt: reason => combinedController.abort(reason)
  })
  if (!admission.admitted) {
    options.signal?.removeEventListener('abort', onExternalAbort)
    return {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      results: [],
      forbidTransitiveCascade: true
    }
  }
  const lease = admission.lease

  try {
    const batch = await port.batchEvaluate(batchState, questions, {
      signal: combinedController.signal
    })
    const marginAllowed = options.noulLogitMarginAvailable === true

    const results: EdgeMergeArbitrationResult[] = []
    let sliceStart = Date.now()
    for (let i = 0; i < pairs.length; i++) {
      if (combinedController.signal.aborted) {
        break
      }
      const pair = pairs[i]
      const answer = batch.answers[pair.pairId]
      if (!answer || answer.type !== 'noul') {
        results.push({
          pairId: pair.pairId,
          clusterAId: pair.clusterAId,
          clusterBId: pair.clusterBId,
          mergeApproved: false,
          route: 'review',
          rankScore: 0,
          rankScoreKind: 'noul_probability',
          forbidTransitiveCascade: true
        })
      } else {
        const { score, kind } = getSameBatchNoulRankScore(answer, marginAllowed)
        results.push({
          pairId: pair.pairId,
          clusterAId: pair.clusterAId,
          clusterBId: pair.clusterBId,
          mergeApproved: answer.route === 'auto',
          route: answer.route,
          rankScore: score,
          rankScoreKind: kind,
          forbidTransitiveCascade: true
        })
      }
      // Slice 2: 单片 <= 30ms + setImmediate 微让出，片边界检查 AbortSignal
      if (Date.now() - sliceStart >= MAX_INPROC_SLICE_MS) {
        await yieldImmediate()
        sliceStart = Date.now()
      }
    }

    // Sort descending by same-batch rank score
    results.sort((a, b) => b.rankScore - a.rankScore)

    return {
      tier: batch.tier,
      degradeChain: batch.degradeChain,
      results,
      forbidTransitiveCascade: true
    }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort)
    await lease.release()
  }
}
