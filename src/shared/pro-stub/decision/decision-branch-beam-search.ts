/**
 * Decision Branch Beam Search CE 存根（`@pro/decision/decision-branch-beam-search`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号与类型签名；
 * 开源社区版不执行大目录树多跳束搜索，保守降级为 `abstain` 交由上层常规流程处理。
 */

import { applyDecisionGuards, type GuardedDecisionResult } from '@runtime/ai/apply-decision-guards'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionEvaluateOptions,
  type DecisionRuntimePort
} from '@runtime/ai/decision-runtime-port'
import type { GroupConformalRiskConfig, GroupCrcKeyParts } from './decision-group-crc'

export const DECISION_STAY_AT_PARENT_KEY = 'stay_at_parent' as const
export const MAX_CHOICE_NON_ESCAPE_OPTIONS = 11
export const MAX_SINGLE_BRANCH_CHILDREN = 10
export const DEFAULT_BEAM_WIDTH = 2
export const DEFAULT_MAX_DEPTH = 4
export const DEFAULT_BEAM_PRUNED_MASS_DELTA = 0.15
export const DEFAULT_TIE_EPSILON = 1e-6

export interface DecisionTreeNode {
  readonly id: string
  readonly description: string
  readonly rrfScore?: number
  readonly children?: readonly DecisionTreeNode[]
}

export interface BeamRecallCoverage {
  readonly candidatePoolPruned: boolean
  readonly tiePruned: boolean
  readonly beamPrunedMass: number
}

export interface BeamCandidateLeaf {
  readonly leafId: string
  readonly path: readonly string[]
  readonly depth: number
  readonly jointScore: number
  readonly stayedAtParent: boolean
}

export interface BranchBeamSearchInput {
  questionIdPrefix: string
  instructions: string
  state: string | Record<string, unknown>
  rootBranches: readonly DecisionTreeNode[]
  port: DecisionRuntimePort
  crcConfig?: GroupConformalRiskConfig
  singleHopCrcKeyParts?: GroupCrcKeyParts
  activeCalibrationVersion?: string
  beamWidth?: number
  maxDepth?: number
  beamPrunedMassDelta?: number
  tieEpsilon?: number
  evaluateOptions?: DecisionEvaluateOptions
  stateTruncated?: boolean
}

export interface BranchBeamSearchResult {
  readonly guarded: GuardedDecisionResult
  readonly winningLeaf?: BeamCandidateLeaf
  readonly allLeaves: readonly BeamCandidateLeaf[]
  readonly recallCoverage: BeamRecallCoverage
  readonly depth: number
  readonly branchCount: number
  readonly multiHopKey?: string
  readonly multiHopLambda?: number
  readonly uncalibratedDepthReview: boolean
  readonly subQuestionsIssued: number
  readonly maxOptionsPerQuestion: number
}

export function preFilterNodesByRrf(
  nodes: readonly DecisionTreeNode[],
  limit: number,
  _tieEpsilon: number = DEFAULT_TIE_EPSILON
): { kept: DecisionTreeNode[]; pruned: boolean; tiePruned: boolean } {
  return {
    kept: nodes.slice(0, Math.max(0, limit)),
    pruned: nodes.length > limit,
    tiePruned: false
  }
}

export function deduplicateLeavesByMax(leaves: readonly BeamCandidateLeaf[]): BeamCandidateLeaf[] {
  return [...leaves]
}

export function computeBeamPrunedMass(
  survivingLeaves: readonly BeamCandidateLeaf[],
  _prunedLeaves: readonly BeamCandidateLeaf[]
): {
  dedupSurviving: BeamCandidateLeaf[]
  beamPrunedMass: number
} {
  return {
    dedupSurviving: [...survivingLeaves],
    beamPrunedMass: 0
  }
}

export function resolveMultiHopLambda(
  _crcConfig: GroupConformalRiskConfig | undefined,
  depth: number,
  branchCount: number,
  _activeCalibrationVersion?: string
): {
  multiHopKey: string
  calibrated: boolean
  lambda?: number
} {
  return {
    multiHopKey: `${Math.max(2, Math.floor(depth))}:${Math.max(1, Math.floor(branchCount))}`,
    calibrated: false
  }
}

export async function runBranchBeamSearch(
  input: BranchBeamSearchInput
): Promise<BranchBeamSearchResult> {
  const guarded = applyDecisionGuards({
    baseRoute: 'abstain',
    baseSelectedId: DECISION_ESCAPE_OPTION_KEY,
    baseProbability: 0,
    baseProbabilities: {},
    escapeSelected: true,
    stateTruncated: input.stateTruncated ?? false,
    source: 'fallback',
    degradedReason: 'pro_branch_beam_search_unavailable'
  })

  return {
    guarded,
    allLeaves: Object.freeze([]),
    recallCoverage: Object.freeze({
      candidatePoolPruned: false,
      tiePruned: false,
      beamPrunedMass: 0
    }),
    depth: 0,
    branchCount: input.rootBranches.length,
    uncalibratedDepthReview: false,
    subQuestionsIssued: 0,
    maxOptionsPerQuestion: 0
  }
}
