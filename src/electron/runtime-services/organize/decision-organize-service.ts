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
}

export interface ControlledOrganizeDecision {
  targetPath: string
  isUnclassified: boolean
  route: DecisionRouteAction
  candidateTruncated: boolean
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
    tier: batch.tier,
    confidence: answer.confidence,
    degradeChain: batch.degradeChain
  }
}
