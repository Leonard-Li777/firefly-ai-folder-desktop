/**
 * Controlled Organize Decision Service (`Choice`, §2.5, §3.2)
 *
 * - Caps candidate options at `min(modelMaxOptions, kCap)` (default `kCap = 12` incl. escape option).
 * - Explicitly sets `candidateTruncated` (missing or `true` ALWAYS forces `review`).
 * - Maps protocol escape key `DECISION_ESCAPE_OPTION_KEY` to `SENTINEL_NAMES.UNCLASSIFIED`.
 */

import { SENTINEL_NAMES } from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchResult,
  type DecisionEscapeStrategy,
  type DecisionOptionSpec,
  type DecisionQuestion,
  type DecisionRouteAction,
  type DecisionRuntimePort
} from '../ai/decision-runtime-port'
import type { CanonicalFileCard } from '../ai/canonical-file-card'
import { UniversalDecisionRouter } from '../ai/universal-decision-router'

export const DEFAULT_ORGANIZE_K_CAP = 12 as const

export interface ControlledOrganizeInput {
  questionId: string
  state: string | Record<string, unknown>
  instructions: string
  candidates: readonly DecisionOptionSpec[]
  kCap?: number
  modelMaxOptions?: number
  escapeStrategy?: DecisionEscapeStrategy
  escapeDescription?: string
  /** Optional explicit truncation flag from upstream recall layer */
  upstreamTruncated?: boolean
  /** T5: Semantic pre-recall pruned pool with clear margin (does NOT force review when candidateTruncated is false) */
  candidatePoolPruned?: boolean
}

export interface ControlledOrganizeDecision {
  targetPath: string
  isUnclassified: boolean
  route: DecisionRouteAction
  candidateTruncated: boolean
  candidatePoolPruned?: boolean
  tier: DecisionBatchResult['tier']
  confidence: number
  degradeChain: DecisionBatchResult['degradeChain']
}

export function buildControlledOrganizeQuestion(input: ControlledOrganizeInput): {
  question: DecisionQuestion
  candidateTruncated: boolean
} {
  const kCap = input.kCap ?? DEFAULT_ORGANIZE_K_CAP
  const maxOptions = input.modelMaxOptions ? Math.min(input.modelMaxOptions, kCap) : kCap
  const needsExplicitEscape =
    (input.escapeStrategy ?? 'explicit_option') === 'explicit_option' &&
    !input.candidates.some(c => c.key === DECISION_ESCAPE_OPTION_KEY)

  const reserveSlot = needsExplicitEscape ? 1 : 0
  const maxRealCandidates = Math.max(1, maxOptions - reserveSlot)

  const truncatedByCap = input.candidates.length > maxRealCandidates
  const candidateTruncated = Boolean(input.upstreamTruncated || truncatedByCap)
  const kept = input.candidates.slice(0, maxRealCandidates)

  const options: DecisionOptionSpec[] = needsExplicitEscape
    ? [
        ...kept,
        {
          key: DECISION_ESCAPE_OPTION_KEY,
          description: input.escapeDescription ?? 'None of the candidate categories fit'
        }
      ]
    : [...kept]

  return {
    candidateTruncated,
    question: {
      id: input.questionId,
      type: 'choice',
      instructions: input.instructions,
      options,
      candidateTruncated
    }
  }
}

export async function evaluateControlledOrganize(
  port: DecisionRuntimePort,
  input: ControlledOrganizeInput,
  options?: { signal?: AbortSignal }
): Promise<ControlledOrganizeDecision> {
  const { question, candidateTruncated } = buildControlledOrganizeQuestion(input)
  const batch = await port.batchEvaluate(input.state, [question], options)
  const answer = batch.answers[input.questionId]

  if (!answer || answer.type !== 'choice') {
    return {
      targetPath: SENTINEL_NAMES.UNCLASSIFIED,
      isUnclassified: true,
      route: 'review',
      candidateTruncated,
      tier: batch.tier,
      confidence: 0,
      degradeChain: batch.degradeChain
    }
  }

  // Enforce candidateTruncated !== false -> review regardless of confidence
  const effectiveRoute: DecisionRouteAction =
    candidateTruncated || answer.candidateTruncated === true ? 'review' : answer.route

  if (
    effectiveRoute === 'abstain' ||
    !answer.choiceKey ||
    answer.choiceKey === DECISION_ESCAPE_OPTION_KEY
  ) {
    return {
      targetPath: SENTINEL_NAMES.UNCLASSIFIED,
      isUnclassified: true,
      route: effectiveRoute,
      candidateTruncated,
      tier: batch.tier,
      confidence: answer.confidence,
      degradeChain: batch.degradeChain
    }
  }

  return {
    targetPath: answer.choiceKey,
    isUnclassified: false,
    route: effectiveRoute,
    candidateTruncated,
    candidatePoolPruned: input.candidatePoolPruned,
    tier: batch.tier,
    confidence: answer.confidence,
    degradeChain: batch.degradeChain
  }
}

/**
 * T5: 经由 `UniversalDecisionRouter` 冻结门面执行受控归类决策（强制经过 48KB 批控与 `applyDecisionGuards`）。
 */
export async function evaluateControlledOrganizeViaRouter(
  router: UniversalDecisionRouter,
  input: ControlledOrganizeInput & { fileId: number; fileCard: CanonicalFileCard },
  options?: { signal?: AbortSignal }
): Promise<ControlledOrganizeDecision> {
  const { question, candidateTruncated } = buildControlledOrganizeQuestion(input)
  const [itemRes] = await router.evaluateBatch(
    'workflow_organize',
    [
      {
        taskId: input.questionId,
        fileId: input.fileId,
        scenario: 'workflow_organize',
        fileCard: input.fileCard,
        questions: [question]
      }
    ],
    options
  )
  const guarded = itemRes?.guardedAnswers[input.questionId]
  if (!guarded) {
    return {
      targetPath: SENTINEL_NAMES.UNCLASSIFIED,
      isUnclassified: true,
      route: 'review',
      candidateTruncated,
      candidatePoolPruned: input.candidatePoolPruned,
      tier: (itemRes?.tier as DecisionBatchResult['tier']) ?? 'tier3_deterministic_fallback',
      confidence: 0,
      degradeChain: []
    }
  }
  const isUnclassified =
    guarded.route === 'abstain' ||
    !guarded.selectedId ||
    guarded.selectedId === DECISION_ESCAPE_OPTION_KEY
  return {
    targetPath: isUnclassified ? SENTINEL_NAMES.UNCLASSIFIED : guarded.selectedId!,
    isUnclassified,
    route: guarded.route,
    candidateTruncated: guarded.candidateTruncated,
    candidatePoolPruned: input.candidatePoolPruned,
    tier: (itemRes.tier as DecisionBatchResult['tier']) ?? 'tier2_cpu_onnx',
    confidence: guarded.baseProbability,
    degradeChain: []
  }
}
