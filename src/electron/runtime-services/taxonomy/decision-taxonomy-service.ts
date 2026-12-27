/**
 * Decision Taxonomy Service Thin Re-Export Facade (Open-Core Shell)
 *
 * 核心算法实现归属 Pro 私有仓 `@pro/decision/decision-taxonomy-service`
 * （Lite 社区版自动降级至 `src/shared/pro-stub/decision/decision-taxonomy-service.ts`）。
 */

export {
  TEXT_SINGLE_SELECT_DIMENSION_CODES,
  TEXT_SINGLE_SELECT_DIMENSION_SET,
  DISPLAY_LAYER_MUTEX_CODES,
  ALL_AGES_TAG_CODE,
  LOW_CONFIDENCE_GRAY_ZONE_MIN,
  LOW_CONFIDENCE_GRAY_ZONE_MAX,
  DECISION_MAX_CHOICE_OPTIONS_BEFORE_ESCAPE,
  DECISION_PRE_RECALL_TIE_MARGIN_DELTA,
  LEGACY_FAKE_BUILTIN_TAG_ALIASES,
  isEligibleTextSingleSelectDimension,
  filterEligibleTextSingleSelectDimensions,
  resolveMultiParentViaParentCode,
  assertAllAgesCompleteness,
  resolveCanonicalDecisionOptionAlias,
  buildLowConfidenceTagReviewQuestions,
  applyNoulTagReviewDecision,
  mapDecisionChoiceForPersistence,
  getRealChildTagCodesForDimension,
  preRecallTopKOptionsForDimension,
  expandTagCodesForQuery,
  normalizeReadTagCode,
  dedupAliasAwareWriteInTx
} from '@pro/decision/decision-taxonomy-service'

export type {
  LowConfidenceTagCandidate,
  NoulTagReviewThresholds,
  NoulTagReviewDisposition,
  PersistControlledChoiceOptions,
  MappedControlledChoice
} from '@pro/decision/decision-taxonomy-service'
