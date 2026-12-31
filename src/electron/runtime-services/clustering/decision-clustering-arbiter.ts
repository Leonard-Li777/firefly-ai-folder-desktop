/**
 * Smart Clustering Edge Arbitration Thin Re-Export Facade (Open-Core Shell)
 *
 * 核心算法实现归属 Pro 私有仓 `@pro/decision/decision-clustering-arbiter`
 * （Lite 社区版自动降级至 `src/shared/pro-stub/decision/decision-clustering-arbiter.ts`）。
 */

export {
  selectEdgeClusteringSamples,
  selectHighEntropyCutPairs,
  resolveGreedyConflictFreeCliqueMerges,
  getSameBatchNoulRankScore,
  arbitrateEdgeClusterMerges,
  selectBoundaryClusterCandidates,
  arbitrateBoundaryClusterReassignment
} from '@pro/decision/decision-clustering-arbiter'

export type {
  EdgeClusteringCandidateSample,
  SelectEdgeSamplesOptions,
  EdgeMergePair,
  ClusterCutPairCandidate,
  SelectHighEntropyCutOptions,
  GreedyCliqueMergeResult,
  EdgeMergeArbitrationResult,
  BoundaryClusterDescriptor,
  BoundaryFileInput,
  BoundaryReassignmentCandidate,
  SelectBoundaryCandidatesOptions,
  BoundaryReassignmentDecision,
  BoundaryReassignmentArbitrationOptions,
  BoundaryReassignmentArbitrationResult
} from '@pro/decision/decision-clustering-arbiter'
