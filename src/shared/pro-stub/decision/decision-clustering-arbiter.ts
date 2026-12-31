/**
 * Smart Clustering Edge Arbitration CE 存根（`@pro/decision/decision-clustering-arbiter`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版保守直通、不执行高熵抽样与无冲突团合并。
 */

import type {
  DecisionAnswer,
  DecisionBatchResult,
  DecisionRouteAction,
  DecisionRuntimePort
} from '@runtime/ai/decision-runtime-port'

export interface EdgeClusteringCandidateSample {
  sampleId: string
  top1Distance: number
  top2Distance: number
  top1ClusterId: string
  top2ClusterId: string
  state: string | Record<string, unknown>
}

export interface SelectEdgeSamplesOptions {
  minRatio?: number
  maxRatio?: number
  marginThreshold?: number
}

export interface EdgeMergePair {
  pairId: string
  clusterAId: string
  clusterBId: string
  clusterAName: string
  clusterBName: string
  clusterACard?: string
  clusterBCard?: string
  state?: string | Record<string, unknown>
  language?: string
  clusterASize?: number
  clusterBSize?: number
}

export interface ClusterCutPairCandidate {
  pairId: string
  clusterAId: string
  clusterBId: string
  similarity: number
}

export interface SelectHighEntropyCutOptions {
  maxFraction?: number
  maxPairs?: number
  centerSimilarity?: number
}

export interface GreedyCliqueMergeResult {
  acceptedMerges: EdgeMergeArbitrationResult[]
  rejectedByConflict: string[]
  rejectedByMaxLeafSize: string[]
  finalClusterGroups: string[][]
}

export interface EdgeMergeArbitrationResult {
  pairId: string
  clusterAId: string
  clusterBId: string
  mergeApproved: boolean
  route: DecisionRouteAction
  rankScore: number
  rankScoreKind: 'noul_logit_margin' | 'calibrated_probability'
  rawAnswer?: DecisionAnswer
}

export function selectEdgeClusteringSamples(
  _samples: EdgeClusteringCandidateSample[],
  _options: SelectEdgeSamplesOptions = {}
): EdgeClusteringCandidateSample[] {
  return []
}

export function selectHighEntropyCutPairs<T extends ClusterCutPairCandidate>(
  _pairs: readonly T[],
  _options: SelectHighEntropyCutOptions = {}
): T[] {
  return []
}

export function resolveGreedyConflictFreeCliqueMerges(
  _results: readonly EdgeMergeArbitrationResult[],
  _clusterSizes: ReadonlyMap<string, number>,
  _options: { maxLeafSize?: number } = {}
): GreedyCliqueMergeResult {
  return {
    acceptedMerges: [],
    rejectedByConflict: [],
    rejectedByMaxLeafSize: [],
    finalClusterGroups: []
  }
}

export function getSameBatchNoulRankScore(
  _answer: DecisionAnswer | undefined,
  _noulLogitMarginAvailable: boolean
): { score: number; kind: 'noul_logit_margin' | 'calibrated_probability' } {
  return { score: 0, kind: 'calibrated_probability' }
}

export async function arbitrateEdgeClusterMerges(
  _port: DecisionRuntimePort,
  pairs: EdgeMergePair[],
  _options: {
    noulLogitMarginAvailable?: boolean
    mergeThreshold?: number
    maxBatchSize?: number
    language?: string
  } = {}
): Promise<{
  results: EdgeMergeArbitrationResult[]
  forbidTransitiveCascade: true
}> {
  return {
    results: pairs.map(pair => ({
      pairId: pair.pairId,
      clusterAId: pair.clusterAId,
      clusterBId: pair.clusterBId,
      mergeApproved: false,
      route: 'review',
      rankScore: 0,
      rankScoreKind: 'calibrated_probability'
    })),
    forbidTransitiveCascade: true
  }
}

export interface BoundaryClusterDescriptor {
  clusterId: string
  clusterName: string
  size: number
  topTags: readonly string[]
}

export interface BoundaryFileInput {
  fingerprint: string
  fileId?: number
  fileName: string
  filePath?: string
  tags: readonly string[]
  currentClusterId: string
}

export interface BoundaryReassignmentCandidate {
  fingerprint: string
  fileId?: number
  fileName: string
  filePath?: string
  tags: readonly string[]
  fromClusterId: string
  ownAffinity: number
  bestAltClusterId: string
  bestAltAffinity: number
  candidateClusterIds: string[]
}

export interface SelectBoundaryCandidatesOptions {
  maxFiles?: number
  minSourceClusterSize?: number
  maxCandidateClusters?: number
  weakOwnAffinityThreshold?: number
  minAltAffinityThreshold?: number
  tightMarginThreshold?: number
}

export interface BoundaryReassignmentDecision {
  fingerprint: string
  fromClusterId: string
  toClusterId: string
  reassignApproved: boolean
  route: DecisionRouteAction
  confidence: number
}

export interface BoundaryReassignmentArbitrationOptions {
  confidenceThreshold?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface BoundaryReassignmentArbitrationResult {
  tier: DecisionBatchResult['tier']
  degradeChain: DecisionBatchResult['degradeChain']
  decisions: BoundaryReassignmentDecision[]
  evaluatedCount: number
  approvedCount: number
}

export function selectBoundaryClusterCandidates(
  _clusters: readonly BoundaryClusterDescriptor[],
  _files: readonly BoundaryFileInput[],
  _options: SelectBoundaryCandidatesOptions = {}
): BoundaryReassignmentCandidate[] {
  return []
}

export async function arbitrateBoundaryClusterReassignment(
  _port: DecisionRuntimePort,
  _clusters: readonly BoundaryClusterDescriptor[],
  _candidates: readonly BoundaryReassignmentCandidate[],
  _options: BoundaryReassignmentArbitrationOptions = {}
): Promise<BoundaryReassignmentArbitrationResult> {
  return {
    tier: 'tier3_deterministic_fallback',
    degradeChain: [],
    decisions: [],
    evaluatedCount: 0,
    approvedCount: 0
  }
}
