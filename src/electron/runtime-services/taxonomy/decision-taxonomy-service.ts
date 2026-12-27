/**
 * Decision Taxonomy Service (§2.5, §3.2, §6 Pitfall 2)
 *
 * Covers:
 * 1. Low-confidence non-visual tag review (`Noul`, gray-zone `[0.35, 0.70]` + multi-select dimensions)
 * 2. 11 text-judgeable single-select dimensions (`Choice`):
 *    - Strictly excludes all 25 rule-owned dimensions (`classifyDimensionMutexScope(code) === 'single'`)
 *    - Excludes display-layer file-type mutex & visual-only single-select dimensions
 *    - Dynamically resolves `via_parent_code` for multi-parent `builtin.language_segmentation` via
 *      `controlled-topology.ts` `getMultiParentRule` / `resolveControlledParent` (never hardcoded!)
 *    - Guards `builtin.all_ages` completeness for content rating
 * 3. Controlled persistence mapping:
 *    - `@pitfall: 按 manifest.escape_strategy 构造拒识，持久化必须映射为 SENTINEL_NAMES.UNCLASSIFIED 并经 normalizeAndAssertPipelineTagInput + ensureTagPath`
 */

import {
  SENTINEL_NAMES,
  classifyDimensionMutexScope,
  ensureTagPath,
  getMultiParentRule,
  resolveControlledParent,
  type TagPathStoreDb,
  type TopologyContext
} from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionAnswer,
  type DecisionOptionSpec,
  type DecisionQuestion
} from '../ai/decision-runtime-port'

// ============================================================================
// 11 Text-Judgeable Single-Select Dimensions (§2.5)
// ============================================================================

export const TEXT_SINGLE_SELECT_DIMENSION_CODES: readonly string[] = [
  'builtin.file_source',
  'builtin.language_segmentation',
  'builtin.security_level',
  'builtin.document_quality',
  // @pitfall: id 101 (builtin.document_subdivision) 归属 RULE_SUBDIVISION_DIMENSION_IDS（规则自有维度，不进入文本决策模型），严禁重新加入本集合
  'builtin.source_of_work',
  'builtin.license_and_permit_categories',
  'builtin.operating_platform',
  'builtin.runtime_framework',
  'builtin.content_rating',
  'builtin.erotic_scale',
  'builtin.time_season'
] as const

export const TEXT_SINGLE_SELECT_DIMENSION_SET: ReadonlySet<string> = new Set(
  TEXT_SINGLE_SELECT_DIMENSION_CODES
)

/**
 * Display-layer file-type mutex codes never sent to any decision model.
 */
export const DISPLAY_LAYER_MUTEX_CODES: ReadonlySet<string> = new Set(['builtin.file_type'])

/**
 * Safety rating sentinel code whose completeness must be guarded.
 */
export const ALL_AGES_TAG_CODE = 'builtin.all_ages' as const

export const LOW_CONFIDENCE_GRAY_ZONE_MIN = 0.35 as const
export const LOW_CONFIDENCE_GRAY_ZONE_MAX = 0.7 as const

/**
 * Checks whether a dimension is eligible for Phase 1 text Choice decision model.
 * - Rejects display-layer mutex codes (e.g. `builtin.file_type`)
 * - Rejects all 25 rule-owned dimensions (`classifyDimensionMutexScope(code) === 'rule'`)
 * - Requires `classifyDimensionMutexScope(code) === 'single'`
 * - Requires membership in the 11 text-judgeable single-select dimensions
 */
export function isEligibleTextSingleSelectDimension(dimensionCode?: string | null): boolean {
  if (!dimensionCode) return false
  if (DISPLAY_LAYER_MUTEX_CODES.has(dimensionCode)) return false
  const scope = classifyDimensionMutexScope(dimensionCode)
  if (scope !== 'single') return false
  return TEXT_SINGLE_SELECT_DIMENSION_SET.has(dimensionCode)
}

/**
 * Filter a list of candidate dimensions to only eligible Phase 1 text single-select dimensions.
 * Guarantees 25 rule-owned dimensions and display-layer mutex dimensions never enter the model.
 */
export function filterEligibleTextSingleSelectDimensions(
  dimensionCodes: readonly string[]
): string[] {
  return dimensionCodes.filter(code => isEligibleTextSingleSelectDimension(code))
}

/**
 * Dynamically resolve `via_parent_code` for a multi-parent dimension (e.g. `builtin.language_segmentation`)
 * by delegating to `controlled-topology.ts` `getMultiParentRule` & `resolveControlledParent`.
 * Never hardcodes a single parent code.
 */
export function resolveMultiParentViaParentCode(
  dimensionCode: string,
  context: TopologyContext
): { viaParentCode: string | undefined; hasMultiParentRule: boolean } {
  const rule = getMultiParentRule(dimensionCode)
  if (!rule) {
    return { viaParentCode: undefined, hasMultiParentRule: false }
  }
  const viaParentCode = resolveControlledParent(dimensionCode, context)
  return { viaParentCode, hasMultiParentRule: true }
}

/**
 * Guard `builtin.all_ages` completeness for content rating candidate lists.
 */
export function assertAllAgesCompleteness(
  dimensionCode: string,
  options: readonly DecisionOptionSpec[]
): void {
  if (dimensionCode !== 'builtin.content_rating') return
  const hasAllAges = options.some(o => o.key === ALL_AGES_TAG_CODE)
  if (!hasAllAges) {
    throw new Error(
      `DecisionTaxonomyService: dimension "${dimensionCode}" missing required "${ALL_AGES_TAG_CODE}" option`
    )
  }
}

// ============================================================================
// Option 侧稳定规范别名（不随 10 种 UI 语言漂移，严禁调用 getCanonicalConceptName）
// ============================================================================

/**
 * 决策模型 Option 侧专用稳定 `en / zh` 规范描述映射表（对齐 spec §2.5 / v1.10.4）。
 *
 * - UI 展示仍由 `resolveTagDisplayNamesSSOT` 负责；
 * - 严禁调用仅支持简中的 `tag-display-ssot.ts:getCanonicalConceptName`，避免 10 语种 UI 切换导致推理输入漂移。
 */
const CANONICAL_DECISION_OPTION_ALIASES: Readonly<Record<string, string>> = {
  [DECISION_ESCAPE_OPTION_KEY]: 'None of the above / 以上均不符合',
  'builtin.file_source': 'File Source / 文件来源',
  'builtin.language_segmentation': 'Language / 语言分类',
  'builtin.security_level': 'Security Level / 保密等级',
  'builtin.document_quality': 'Document Quality / 文档质量',
  'builtin.source_of_work': 'Source of Work / 作品来源',
  'builtin.license_and_permit_categories': 'License and Permit Categories / 许可与证照类别',
  'builtin.operating_platform': 'Operating Platform / 运行平台',
  'builtin.runtime_framework': 'Runtime Framework / 运行框架',
  'builtin.content_rating': 'Content Rating / 内容分级',
  'builtin.erotic_scale': 'Erotic Scale / 尺度分级',
  'builtin.time_season': 'Season / 季节时段',
  [ALL_AGES_TAG_CODE]: 'All Ages / 全年龄',
  'builtin.original_work': 'Original Work / 原创作品',
  'builtin.reprint': 'Reprint / 转载副本',
  'builtin.public': 'Public / 公开',
  'builtin.internal': 'Internal / 内部',
  'builtin.confidential': 'Confidential / 机密',
  'builtin.chinese': 'Chinese / 中文',
  'builtin.english': 'English / 英文',
  'builtin.bilingual': 'Bilingual / 双语',
  'builtin.windows': 'Windows / Windows 平台',
  'builtin.macos': 'macOS / macOS 平台',
  'builtin.linux': 'Linux / Linux 平台',
  'builtin.android': 'Android / Android 平台',
  'builtin.ios': 'iOS / iOS 平台',
  'builtin.spring': 'Spring / 春季',
  'builtin.summer': 'Summer / 夏季',
  'builtin.autumn': 'Autumn / 秋季',
  'builtin.winter': 'Winter / 冬季'
}

/**
 * 为决策模型 Option 侧生成稳定、与 10 种 UI 语言无关的 `en / zh` 规范别名描述。
 *
 * - 优先命中内置受控规范表（覆盖 11 维文本单选维度、常见受控选项与 `none_of_the_above`）；
 * - 未命中时按 code 语义段生成稳定英文短语，并在 `fallbackName` 提供额外语义时附加；
 * - 严禁依赖 UI 语言包或 `getCanonicalConceptName`。
 */
export function resolveCanonicalDecisionOptionAlias(code: string, fallbackName?: string): string {
  const normalizedCode = code.trim()
  if (!normalizedCode) {
    return fallbackName?.trim() || DECISION_ESCAPE_OPTION_KEY
  }

  const canonical = CANONICAL_DECISION_OPTION_ALIASES[normalizedCode]
  if (canonical) {
    return canonical
  }

  const slug = normalizedCode.replace(/^builtin\./i, '')
  const readableEn = slug
    .split(/[._-]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ')

  const trimmedFallback = fallbackName?.trim() ?? ''
  if (
    trimmedFallback &&
    trimmedFallback.toLowerCase() !== readableEn.toLowerCase() &&
    trimmedFallback.toLowerCase() !== normalizedCode.toLowerCase()
  ) {
    return readableEn ? `${readableEn} / ${trimmedFallback}` : trimmedFallback
  }

  return readableEn || normalizedCode
}

// ============================================================================
// Low-Confidence Non-Visual Tag Review (Noul)
// ============================================================================

export interface LowConfidenceTagCandidate {
  id: string
  tagCode: string
  description: string
  confidence: number
  isVisual: boolean
  isMultiSelect?: boolean
}

export interface NoulTagReviewThresholds {
  rejectThreshold?: number
  acceptThreshold?: number
}

export type NoulTagReviewDisposition = 'reject' | 'promote' | 'review'

/**
 * Build batch `Noul` questions strictly for non-visual gray-zone `[0.35, 0.70]` candidates
 * or multi-select dimensions. Visual tags are hard-isolated out in Phase 1.
 */
export function buildLowConfidenceTagReviewQuestions(
  candidates: readonly LowConfidenceTagCandidate[],
  instructionsFactory: (candidate: LowConfidenceTagCandidate) => string = c =>
    `Determine whether tag "${c.tagCode}" (${c.description}) accurately applies to this file.`
): DecisionQuestion[] {
  const eligible = candidates.filter(c => {
    if (c.isVisual) return false
    const inGrayZone =
      c.confidence >= LOW_CONFIDENCE_GRAY_ZONE_MIN && c.confidence <= LOW_CONFIDENCE_GRAY_ZONE_MAX
    return inGrayZone || c.isMultiSelect === true
  })

  return eligible.map(c => ({
    id: c.id,
    type: 'noul' as const,
    instructions: instructionsFactory(c)
  }))
}

export function applyNoulTagReviewDecision(
  answer: DecisionAnswer,
  thresholds: NoulTagReviewThresholds = {}
): NoulTagReviewDisposition {
  const rejectThreshold = thresholds.rejectThreshold ?? 0.3
  const acceptThreshold = thresholds.acceptThreshold ?? 0.7
  if (answer.type !== 'noul' || typeof answer.noulProbability !== 'number') {
    return 'review'
  }
  if (answer.noulProbability < rejectThreshold) return 'reject'
  if (answer.noulProbability > acceptThreshold) return 'promote'
  return 'review'
}

// ============================================================================
// Controlled Escape Mapping & Persistence Validation
// ============================================================================

export interface PersistControlledChoiceOptions {
  /** Optional DB handle to register/verify tag_paths via `ensureTagPath` */
  db?: TagPathStoreDb
  /** Full controlled code path (e.g. "/builtin.document/builtin.language_segmentation/...") */
  codePath?: string
  /** Optional pipeline tag input normalizer/validator hook */
  normalizeAndAssertPipelineTagInput?: (tagValue: string) => string
}

export interface MappedControlledChoice {
  persistedTag: string
  isUnclassified: boolean
  route: DecisionAnswer['route']
  pathId?: number
}

/**
 * Map a `Choice` decision answer for persistence:
 * @pitfall: 按 manifest.escape_strategy 构造拒识，持久化必须映射为 SENTINEL_NAMES.UNCLASSIFIED 并经 normalizeAndAssertPipelineTagInput + ensureTagPath
 */
export function mapDecisionChoiceForPersistence(
  answer: DecisionAnswer,
  options: PersistControlledChoiceOptions = {}
): MappedControlledChoice {
  if (
    answer.type !== 'choice' ||
    answer.route === 'abstain' ||
    !answer.choiceKey ||
    answer.choiceKey === DECISION_ESCAPE_OPTION_KEY
  ) {
    return {
      persistedTag: SENTINEL_NAMES.UNCLASSIFIED,
      isUnclassified: true,
      route: answer.route
    }
  }

  let persistedTag = answer.choiceKey
  if (options.normalizeAndAssertPipelineTagInput) {
    persistedTag = options.normalizeAndAssertPipelineTagInput(persistedTag)
  }

  // Double safety: never allow bare protocol escape key to leak into persistence
  if (persistedTag === DECISION_ESCAPE_OPTION_KEY) {
    return {
      persistedTag: SENTINEL_NAMES.UNCLASSIFIED,
      isUnclassified: true,
      route: 'abstain'
    }
  }

  let pathId: number | undefined
  if (options.db && options.codePath) {
    pathId = ensureTagPath(options.db, options.codePath, persistedTag)
  }

  return {
    persistedTag,
    isUnclassified: false,
    route: answer.route,
    ...(pathId !== undefined ? { pathId } : {})
  }
}
