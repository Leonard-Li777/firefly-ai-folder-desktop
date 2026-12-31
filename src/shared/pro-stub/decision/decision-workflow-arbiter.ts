/**
 * Decision Workflow & Identity Blueprint Gray-Zone Arbiter CE 存根
 * （`@pro/decision/decision-workflow-arbiter`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版保守直通，不执行灰区决策模型精排。
 */

import type {
  DecisionBatchResult,
  DecisionRouteAction,
  DecisionRuntimePort
} from '@runtime/ai/decision-runtime-port'

export interface WorkflowCandidateForDecision {
  workflowId: string
  name: string
  summary: string
  persona?: string
  treeSnippet?: string
  rawCosine: number
  semanticScore: number
  unlocked: boolean
}

export interface WorkflowRecommendationArbitrationInput {
  dirPath: string
  dirSemanticText: string
  countsByExt: Record<string, number>
  sampledFileNames?: Array<{ stem: string; count: number }>
  sampledSubDirNames?: string[]
  candidates: readonly WorkflowCandidateForDecision[]
  language?: string
}

export interface WorkflowRecommendationArbitrationOptions {
  maxCandidates?: number
  top1SkipCosine?: number
  marginSkipDelta?: number
  minCandidateCosine?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface WorkflowRecommendationArbitrationResult {
  applied: boolean
  skippedReason?:
    | 'insufficient_candidates'
    | 'high_confidence_fast_path'
    | 'timeout_or_aborted'
    | 'degraded_fallback'
    | 'no_actionable_decision'
  winningWorkflowId?: string
  action?: DecisionRouteAction
  confidence?: number
  escapeVetoed: boolean
  scoreOverrides: Record<string, number>
  promotedUnlockIds: string[]
  vetoedUnlockIds: string[]
  candidateCount: number
  tier?: DecisionBatchResult['tier']
  elapsedMs: number
}

export interface PerspectiveBlueprintCandidateForDecision {
  templateId: string
  name: string
  templateType: string
  paths: readonly string[]
  score: number
  rationale?: string
  targetIdentities: readonly string[]
}

export interface PerspectiveBlueprintArbitrationInput {
  naturalLanguagePrompt?: string
  selectedIdentityIds?: readonly string[]
  extensionCounts?: Record<string, number>
  topFileTags?: readonly string[]
  sampledFileNames?: readonly string[]
  candidates: readonly PerspectiveBlueprintCandidateForDecision[]
  language?: string
}

export interface PerspectiveBlueprintArbitrationOptions {
  maxCandidates?: number
  top1SkipScore?: number
  marginSkipDelta?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface PerspectiveBlueprintArbitrationResult {
  applied: boolean
  skippedReason?:
    | 'insufficient_candidates'
    | 'no_signal'
    | 'high_confidence_fast_path'
    | 'timeout_or_aborted'
    | 'degraded_fallback'
    | 'escape_selected'
    | 'no_actionable_decision'
  winningTemplateId?: string
  action?: DecisionRouteAction
  confidence?: number
  scoreOverrides: Record<string, number>
  candidateCount: number
  tier?: DecisionBatchResult['tier']
  elapsedMs: number
}

export async function arbitrateWorkflowRecommendationWithDecision(
  _port: DecisionRuntimePort,
  _input: WorkflowRecommendationArbitrationInput,
  _options: WorkflowRecommendationArbitrationOptions = {}
): Promise<WorkflowRecommendationArbitrationResult> {
  return {
    applied: false,
    skippedReason: 'degraded_fallback',
    escapeVetoed: false,
    scoreOverrides: {},
    promotedUnlockIds: [],
    vetoedUnlockIds: [],
    candidateCount: 0,
    elapsedMs: 0
  }
}

export async function arbitratePerspectiveBlueprintWithDecision(
  _port: DecisionRuntimePort,
  _input: PerspectiveBlueprintArbitrationInput,
  _options: PerspectiveBlueprintArbitrationOptions = {}
): Promise<PerspectiveBlueprintArbitrationResult> {
  return {
    applied: false,
    skippedReason: 'degraded_fallback',
    scoreOverrides: {},
    candidateCount: 0,
    elapsedMs: 0
  }
}
