/**
 * Decision Taxonomy Service CE 存根（`@pro/decision/decision-taxonomy-service`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版保守直通。
 */

import { SENTINEL_NAMES, type TagPathStoreDb, type TopologyContext } from '@firefly/shared'
import type {
  DecisionAnswer,
  DecisionOptionSpec,
  DecisionQuestion
} from '@runtime/ai/decision-runtime-port'

export const TEXT_SINGLE_SELECT_DIMENSION_CODES: readonly string[] = []
export const TEXT_SINGLE_SELECT_DIMENSION_SET: ReadonlySet<string> = new Set()
export const DISPLAY_LAYER_MUTEX_CODES: ReadonlySet<string> = new Set(['builtin.file_type'])
export const ALL_AGES_TAG_CODE = 'builtin.all_ages' as const
export const LOW_CONFIDENCE_GRAY_ZONE_MIN = 0.35 as const
export const LOW_CONFIDENCE_GRAY_ZONE_MAX = 0.7 as const
export const DECISION_MAX_CHOICE_OPTIONS_BEFORE_ESCAPE = 11 as const
export const DECISION_PRE_RECALL_TIE_MARGIN_DELTA = 0.05 as const
export const LEGACY_FAKE_BUILTIN_TAG_ALIASES: Readonly<Record<string, string>> = Object.freeze({})

export interface LowConfidenceTagCandidate {
  tagId: string
  tagCode: string
  tagName: string
  confidence: number
  isVisualTag?: boolean
  isMultiSelect?: boolean
}

export interface NoulTagReviewThresholds {
  rejectBelow?: number
  promoteAbove?: number
}

export type NoulTagReviewDisposition = 'reject' | 'promote' | 'review'

export interface PersistControlledChoiceOptions {
  db: TagPathStoreDb
  dimensionCode: string
  answer: DecisionAnswer
  fileContext?: TopologyContext
  optionNameMap?: ReadonlyMap<string, string>
  optionCodeMap?: ReadonlyMap<string, string>
}

export interface MappedControlledChoice {
  isUnclassified: boolean
  persistedTagName: string
  persistedTagCode?: string
  viaParentCode?: string
  ensuredTagId?: number
  route: DecisionAnswer['route']
}

export function isEligibleTextSingleSelectDimension(_dimensionCode?: string | null): boolean {
  return false
}

export function filterEligibleTextSingleSelectDimensions(
  _dimensionCodes: readonly string[]
): string[] {
  return []
}

export function resolveMultiParentViaParentCode(
  dimensionCode: string,
  _context?: TopologyContext
): string {
  return dimensionCode
}

export function assertAllAgesCompleteness(
  _dimensionCode: string,
  options: readonly DecisionOptionSpec[]
): DecisionOptionSpec[] {
  return [...options]
}

export function resolveCanonicalDecisionOptionAlias(code: string, _fallbackName?: string): string {
  return code
}

export function buildLowConfidenceTagReviewQuestions(
  _candidates: readonly LowConfidenceTagCandidate[],
  _instructionTemplate?: (tag: LowConfidenceTagCandidate) => string
): Array<{ candidate: LowConfidenceTagCandidate; question: DecisionQuestion }> {
  return []
}

export function applyNoulTagReviewDecision(
  _answer: DecisionAnswer | undefined,
  _thresholds: NoulTagReviewThresholds = {}
): NoulTagReviewDisposition {
  return 'review'
}

export function mapDecisionChoiceForPersistence(
  options: PersistControlledChoiceOptions
): MappedControlledChoice {
  return {
    isUnclassified: true,
    persistedTagName: SENTINEL_NAMES.UNCLASSIFIED,
    route: options.answer.route
  }
}

export function getRealChildTagCodesForDimension(_dimensionCode: string): string[] {
  return []
}

export function preRecallTopKOptionsForDimension(
  options: readonly DecisionOptionSpec[],
  _priorScores?: ReadonlyMap<string, number>,
  _maxOptionsBeforeEscape: number = DECISION_MAX_CHOICE_OPTIONS_BEFORE_ESCAPE,
  _tieMarginDelta: number = DECISION_PRE_RECALL_TIE_MARGIN_DELTA
): {
  options: DecisionOptionSpec[]
  candidatePoolPruned: boolean
  candidateTruncated: boolean
  boundaryMargin?: number
} {
  return {
    options: [...options],
    candidatePoolPruned: false,
    candidateTruncated: false
  }
}

export function expandTagCodesForQuery(tagCode: string): string[] {
  return tagCode ? [tagCode] : []
}

export function normalizeReadTagCode(tagCode: string): string {
  return tagCode
}

export function dedupAliasAwareWriteInTx(_params: {
  db: { transaction<T>(fn: () => T): () => T }
  canonicalCode: string
  readExistingCodesInTx: () => readonly string[]
  deleteCodeInTx: (code: string) => void
  insertCodeInTx: (code: string) => void
}): { inserted: boolean; replacedLegacyAliases: string[] } {
  return { inserted: false, replacedLegacyAliases: [] }
}
