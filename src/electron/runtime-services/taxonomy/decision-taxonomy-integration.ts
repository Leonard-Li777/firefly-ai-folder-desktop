/**
 * Decision Taxonomy Pipeline Integration (Stage 2 + Stage 3 Unified Entry)
 *
 * Wired into `preResolveAndReconcileTags` so every file type (image, PDF, Office,
 * code, text, audio, video, archive) and both Alight `simple` & Folder deep modes
 * benefit from:
 * 1. Noul low-confidence non-visual tag review (gray-zone `[0.35, 0.70]`)
 * 2. Choice controlled text single-select dimensions (`TEXT_SINGLE_SELECT_DIMENSION_CODES`)
 *
 * Safety guarantees:
 * - Zero blocking: when plugin is not installed (`!isReady()` or `tier3_deterministic_fallback`),
 *   on timeout, or on any error, 100% gracefully degrades to a no-op.
 * - Hard timeout budget (default 800 ms) linked with caller `abortSignal`.
 * - Single batched `port.batchEvaluate` call combining Noul + Choice questions.
 * - Never sends visual tags into the text Noul review.
 * - Never cascades or mutates caller references outside explicit tag review/choice updates.
 */

import { logger, LogCategory } from '@firefly/shared'
import {
  DECISION_ESCAPE_OPTION_KEY,
  sanitizeUntrustedText,
  type DecisionOptionSpec,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../ai/decision-runtime-port'
import { getDecisionRuntimeSingleton } from '../ai/decision-runtime-singleton'
import {
  ALL_AGES_TAG_CODE,
  LOW_CONFIDENCE_GRAY_ZONE_MAX,
  LOW_CONFIDENCE_GRAY_ZONE_MIN,
  TEXT_SINGLE_SELECT_DIMENSION_CODES,
  applyNoulTagReviewDecision,
  assertAllAgesCompleteness,
  buildLowConfidenceTagReviewQuestions,
  isEligibleTextSingleSelectDimension,
  mapDecisionChoiceForPersistence,
  resolveCanonicalDecisionOptionAlias,
  type LowConfidenceTagCandidate
} from './decision-taxonomy-service'

export const DECISION_TAXONOMY_DEFAULT_TIMEOUT_MS = 800

const VISUAL_SOURCE_NAMES = new Set(['visual', 'clip', 'vision', 'image_visual', 'vlm_visual'])

const DEFAULT_CANONICAL_OPTIONS_BY_DIMENSION: Readonly<Record<string, readonly string[]>> = {
  'builtin.file_source': ['builtin.original_work', 'builtin.reprint'],
  'builtin.language_segmentation': ['builtin.chinese', 'builtin.english', 'builtin.bilingual'],
  'builtin.security_level': ['builtin.public', 'builtin.internal', 'builtin.confidential'],
  'builtin.operating_platform': [
    'builtin.windows',
    'builtin.macos',
    'builtin.linux',
    'builtin.android',
    'builtin.ios'
  ],
  'builtin.content_rating': [ALL_AGES_TAG_CODE],
  'builtin.time_season': ['builtin.spring', 'builtin.summer', 'builtin.autumn', 'builtin.winter']
}

export interface DecisionTaxonomyReconciliationInput {
  preflightContext?: {
    groundTruthTags?: any[]
    fileName?: string
    fileExtension?: string
    lockedDimensions?: string[]
    [key: string]: any
  } | null
  dimResult?: {
    dimensionTags?: Record<string, any>
    tags?: any[]
    [key: string]: any
  } | null
  authors?: any[]
  fileGroup?: any
  keywords?: any[]
  language?: string | null
  abortSignal?: AbortSignal
  /** Optional override port for tests / custom wiring */
  port?: DecisionRuntimePort
  /** Optional readiness override for tests */
  isReady?: () => boolean
  /** Optional explicit candidate options per text single-select dimension */
  dimensionOptions?: Partial<Record<string, DecisionOptionSpec[]>>
  /** Hard timeout budget in ms (default 800 ms) */
  timeoutMs?: number
}

export interface DecisionTaxonomyReconciliationSummary {
  executed: boolean
  tier: string
  noulCount: number
  rejected: number
  promoted: number
  choiceCount: number
  choiceApplied: number
  latencyMs: number
  reason?:
    | 'aborted'
    | 'not_ready'
    | 'no_questions'
    | 'tier3_fallback'
    | 'timeout_or_error'
    | 'applied'
}

interface TagEntryRef {
  container: 'groundTruth' | 'dimTags' | 'flatTags'
  dimKey?: string
  index: number
  tagCode: string
  description: string
  confidence: number
  isVisual: boolean
  isMultiSelect: boolean
}

function safeTruncate(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return ''
  const trimmed = val.trim()
  if (!trimmed) return ''
  return sanitizeUntrustedText(trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed)
}

function extractTagCodeAndConfidence(entry: any): {
  tagCode: string
  description: string
  confidence: number | undefined
  isVisual: boolean
  isMultiSelect: boolean
} | null {
  if (!entry || typeof entry !== 'object') return null
  const rawCode =
    entry.tagCode || entry.tag_code || entry.code || entry.tagValue || entry.tagName || entry.name
  if (typeof rawCode !== 'string' || !rawCode.trim()) return null

  const rawConf = entry.confidence ?? entry.score ?? entry.prob
  const confidence = typeof rawConf === 'number' && Number.isFinite(rawConf) ? rawConf : undefined

  const source = typeof entry.source === 'string' ? entry.source.toLowerCase().trim() : ''
  const isVisual = entry.isVisual === true || VISUAL_SOURCE_NAMES.has(source)
  const isMultiSelect = entry.isMultiSelect === true
  const rawDesc = entry.description || entry.tagName || entry.name || entry.tagValue || rawCode

  return {
    tagCode: rawCode.trim(),
    description: typeof rawDesc === 'string' && rawDesc.trim() ? rawDesc.trim() : rawCode.trim(),
    confidence,
    isVisual,
    isMultiSelect
  }
}

function extractFileGroupLabel(fileGroup: unknown): string {
  if (typeof fileGroup === 'string') return safeTruncate(fileGroup, 64)
  if (fileGroup && typeof fileGroup === 'object') {
    const obj = fileGroup as { tagValue?: unknown; tagName?: unknown; name?: unknown }
    return safeTruncate(obj.tagValue ?? obj.tagName ?? obj.name ?? '', 64)
  }
  return ''
}

function extractLemmaList(items: unknown, maxItems = 12): string[] {
  if (!Array.isArray(items)) return []
  const out: string[] = []
  for (const item of items) {
    if (out.length >= maxItems) break
    if (typeof item === 'string') {
      const cleaned = safeTruncate(item, 64)
      if (cleaned) out.push(cleaned)
    } else if (item && typeof item === 'object') {
      const obj = item as { tagValue?: unknown; tagName?: unknown; name?: unknown }
      const cleaned = safeTruncate(obj.tagValue ?? obj.tagName ?? obj.name ?? '', 64)
      if (cleaned) out.push(cleaned)
    }
  }
  return out
}

function createLinkedTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const safeTimeoutMs = Math.max(1, Math.min(5000, Math.floor(timeoutMs)))
  const timeoutSignal = AbortSignal.timeout(safeTimeoutMs)

  if (!externalSignal) {
    return { signal: timeoutSignal, cleanup: () => {} }
  }

  if (typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([externalSignal, timeoutSignal]),
      cleanup: () => {}
    }
  }

  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(externalSignal.reason)
  const onTimeoutAbort = () => controller.abort(timeoutSignal.reason)
  if (externalSignal.aborted) {
    controller.abort(externalSignal.reason)
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (timeoutSignal.aborted) {
    controller.abort(timeoutSignal.reason)
  } else {
    timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      externalSignal.removeEventListener('abort', onExternalAbort)
      timeoutSignal.removeEventListener('abort', onTimeoutAbort)
    }
  }
}

function buildSanitizedState(input: DecisionTaxonomyReconciliationInput): {
  state: Record<string, unknown>
  safeFileName: string
  fileGroupStr: string
} {
  const safeFileName = safeTruncate(input.preflightContext?.fileName ?? '', 120) || 'unknown'
  const fileExt = safeTruncate(input.preflightContext?.fileExtension ?? '', 24)
  const fileGroupStr = extractFileGroupLabel(input.fileGroup) || 'unknown'
  const language = safeTruncate(input.language ?? 'zh-CN', 16) || 'zh-CN'

  const existingGroundTruth = extractLemmaList(input.preflightContext?.groundTruthTags, 16)
  const existingFlatTags = extractLemmaList(input.dimResult?.tags, 16)
  const keywords = extractLemmaList(input.keywords, 12)
  const authors = extractLemmaList(input.authors, 6)

  const state: Record<string, unknown> = {
    file_name: safeFileName,
    ...(fileExt ? { file_extension: fileExt } : {}),
    file_group: fileGroupStr,
    language,
    ...(existingGroundTruth.length > 0 ? { ground_truth_tags: existingGroundTruth } : {}),
    ...(existingFlatTags.length > 0 ? { candidate_tags: existingFlatTags } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(authors.length > 0 ? { authors } : {})
  }

  return { state, safeFileName, fileGroupStr }
}

function collectNoulCandidates(input: DecisionTaxonomyReconciliationInput): {
  refs: Map<string, TagEntryRef>
  candidates: LowConfidenceTagCandidate[]
} {
  const refs = new Map<string, TagEntryRef>()
  const candidates: LowConfidenceTagCandidate[] = []

  const maybePush = (
    container: TagEntryRef['container'],
    dimKey: string | undefined,
    index: number,
    entry: any
  ): void => {
    const info = extractTagCodeAndConfidence(entry)
    if (!info || info.confidence === undefined) return
    if (info.isVisual) return
    const inGrayZone =
      info.confidence >= LOW_CONFIDENCE_GRAY_ZONE_MIN &&
      info.confidence <= LOW_CONFIDENCE_GRAY_ZONE_MAX
    if (!inGrayZone && !info.isMultiSelect) return

    const id = `noul_${container}_${dimKey ?? 'flat'}_${index}`
    refs.set(id, {
      container,
      dimKey,
      index,
      tagCode: info.tagCode,
      description: info.description,
      confidence: info.confidence,
      isVisual: false,
      isMultiSelect: info.isMultiSelect
    })
    candidates.push({
      id,
      tagCode: info.tagCode,
      description: resolveCanonicalDecisionOptionAlias(info.tagCode, info.description),
      confidence: info.confidence,
      isVisual: false,
      isMultiSelect: info.isMultiSelect
    })
  }

  const gt = input.preflightContext?.groundTruthTags
  if (Array.isArray(gt)) {
    for (let i = 0; i < gt.length; i += 1) {
      maybePush('groundTruth', undefined, i, gt[i])
    }
  }

  const flat = input.dimResult?.tags
  if (Array.isArray(flat)) {
    for (let i = 0; i < flat.length; i += 1) {
      maybePush('flatTags', undefined, i, flat[i])
    }
  }

  const dimTags = input.dimResult?.dimensionTags
  if (dimTags && typeof dimTags === 'object') {
    for (const [dimKey, val] of Object.entries(dimTags)) {
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i += 1) {
          maybePush('dimTags', dimKey, i, val[i])
        }
      }
    }
  }

  return { refs, candidates }
}

function buildChoiceQuestions(input: DecisionTaxonomyReconciliationInput): {
  questions: DecisionQuestion[]
  questionIdToDim: Map<string, string>
} {
  const questions: DecisionQuestion[] = []
  const questionIdToDim = new Map<string, string>()

  const locked = new Set<string>(
    Array.isArray(input.preflightContext?.lockedDimensions)
      ? input.preflightContext!.lockedDimensions!.filter((d): d is string => typeof d === 'string')
      : []
  )
  const existingDimTags = input.dimResult?.dimensionTags

  for (const dimCode of TEXT_SINGLE_SELECT_DIMENSION_CODES) {
    if (!isEligibleTextSingleSelectDimension(dimCode)) continue
    if (locked.has(dimCode)) continue

    // Skip dimensions that already have a non-empty assignment
    if (existingDimTags && typeof existingDimTags === 'object') {
      const existing = existingDimTags[dimCode]
      if (Array.isArray(existing) && existing.length > 0) continue
      if (existing && !Array.isArray(existing)) continue
    }

    const explicitOptions = input.dimensionOptions?.[dimCode]
    const baseOptions: DecisionOptionSpec[] = explicitOptions
      ? explicitOptions.map(opt => ({
          key: opt.key,
          description: opt.description || resolveCanonicalDecisionOptionAlias(opt.key)
        }))
      : (DEFAULT_CANONICAL_OPTIONS_BY_DIMENSION[dimCode] ?? []).map(code => ({
          key: code,
          description: resolveCanonicalDecisionOptionAlias(code)
        }))

    if (baseOptions.length === 0) continue

    const hasEscape = baseOptions.some(o => o.key === DECISION_ESCAPE_OPTION_KEY)
    const options: DecisionOptionSpec[] = hasEscape
      ? baseOptions
      : [
          ...baseOptions,
          {
            key: DECISION_ESCAPE_OPTION_KEY,
            description: resolveCanonicalDecisionOptionAlias(DECISION_ESCAPE_OPTION_KEY)
          }
        ]

    try {
      assertAllAgesCompleteness(dimCode, options)
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[DecisionTaxonomy] Skip incomplete choice question for dimension "${dimCode}": ${err instanceof Error ? err.message : String(err)}`
      )
      continue
    }

    const qid = `choice_${dimCode}`
    questions.push({
      id: qid,
      type: 'choice',
      instructions: `Select the single most accurate controlled value for dimension "${resolveCanonicalDecisionOptionAlias(dimCode)}".`,
      options,
      candidateTruncated: false
    })
    questionIdToDim.set(qid, dimCode)
  }

  return { questions, questionIdToDim }
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('decision taxonomy aborted'))
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(signal.reason ?? new Error('decision taxonomy aborted')),
      { once: true }
    )
  })
}

/**
 * Unified Decision Model reconciliation hook invoked inside `preResolveAndReconcileTags`.
 * Safe no-op when DecisionRuntime plugin is not installed, disabled, times out, or throws.
 */
export async function runDecisionTaxonomyReconciliation(
  input: DecisionTaxonomyReconciliationInput
): Promise<DecisionTaxonomyReconciliationSummary> {
  const startedAt = Date.now()
  if (input.abortSignal?.aborted) {
    return {
      executed: false,
      tier: 'tier3_deterministic_fallback',
      noulCount: 0,
      rejected: 0,
      promoted: 0,
      choiceCount: 0,
      choiceApplied: 0,
      latencyMs: Date.now() - startedAt,
      reason: 'aborted'
    }
  }

  let port: DecisionRuntimePort | undefined = input.port
  let ready = input.isReady ? input.isReady() : port !== undefined

  if (!port) {
    try {
      const singleton = getDecisionRuntimeSingleton()
      ready = input.isReady ? input.isReady() : singleton.isReady()
      port = singleton.cachingPort
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[DecisionTaxonomy] Failed to access decision runtime singleton: ${err instanceof Error ? err.message : String(err)}`
      )
      return {
        executed: false,
        tier: 'tier3_deterministic_fallback',
        noulCount: 0,
        rejected: 0,
        promoted: 0,
        choiceCount: 0,
        choiceApplied: 0,
        latencyMs: Date.now() - startedAt,
        reason: 'not_ready'
      }
    }
  }

  if (!ready || !port) {
    return {
      executed: false,
      tier: 'tier3_deterministic_fallback',
      noulCount: 0,
      rejected: 0,
      promoted: 0,
      choiceCount: 0,
      choiceApplied: 0,
      latencyMs: Date.now() - startedAt,
      reason: 'not_ready'
    }
  }

  try {
    const { state, safeFileName, fileGroupStr } = buildSanitizedState(input)
    const { refs, candidates } = collectNoulCandidates(input)
    const noulQuestions = buildLowConfidenceTagReviewQuestions(candidates)
    const { questions: choiceQuestions, questionIdToDim } = buildChoiceQuestions(input)

    const allQuestions: DecisionQuestion[] = [...noulQuestions, ...choiceQuestions]
    if (allQuestions.length === 0) {
      return {
        executed: false,
        tier: 'tier3_deterministic_fallback',
        noulCount: 0,
        rejected: 0,
        promoted: 0,
        choiceCount: 0,
        choiceApplied: 0,
        latencyMs: Date.now() - startedAt,
        reason: 'no_questions'
      }
    }

    const timeoutMs = input.timeoutMs ?? DECISION_TAXONOMY_DEFAULT_TIMEOUT_MS
    const { signal, cleanup } = createLinkedTimeoutSignal(timeoutMs, input.abortSignal)
    let result
    try {
      result = await Promise.race([
        port.batchEvaluate(state, allQuestions, { signal }),
        rejectOnAbort(signal)
      ])
    } finally {
      cleanup()
    }

    const latencyMs = Date.now() - startedAt
    if (!result || result.tier === 'tier3_deterministic_fallback') {
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[DecisionTaxonomy] tier=tier3_deterministic_fallback file=${safeFileName} fileGroup=${fileGroupStr} noulCount=${noulQuestions.length} rejected=0 promoted=0 choiceApplied=0 latencyMs=${latencyMs}`
      )
      return {
        executed: true,
        tier: 'tier3_deterministic_fallback',
        noulCount: noulQuestions.length,
        rejected: 0,
        promoted: 0,
        choiceCount: choiceQuestions.length,
        choiceApplied: 0,
        latencyMs,
        reason: 'tier3_fallback'
      }
    }

    let rejected = 0
    let promoted = 0
    let choiceApplied = 0

    // Track removals by array so indices stay exact
    const gtRejectIdx = new Set<number>()
    const flatRejectIdx = new Set<number>()
    const dimRejectIdx = new Map<string, Set<number>>()

    for (const q of noulQuestions) {
      const answer = result.answers[q.id]
      const ref = refs.get(q.id)
      if (!answer || !ref) continue

      const disposition = applyNoulTagReviewDecision(answer)
      if (disposition === 'reject') {
        rejected += 1
        if (ref.container === 'groundTruth') {
          gtRejectIdx.add(ref.index)
        } else if (ref.container === 'flatTags') {
          flatRejectIdx.add(ref.index)
        } else if (ref.container === 'dimTags' && ref.dimKey) {
          let set = dimRejectIdx.get(ref.dimKey)
          if (!set) {
            set = new Set<number>()
            dimRejectIdx.set(ref.dimKey, set)
          }
          set.add(ref.index)
        }
      } else if (disposition === 'promote') {
        promoted += 1
        const nextConf = Math.max(
          ref.confidence,
          Math.min(0.95, typeof answer.noulProbability === 'number' ? answer.noulProbability : 0.85)
        )
        const targetArr =
          ref.container === 'groundTruth'
            ? input.preflightContext?.groundTruthTags
            : ref.container === 'flatTags'
              ? input.dimResult?.tags
              : ref.dimKey
                ? input.dimResult?.dimensionTags?.[ref.dimKey]
                : undefined
        if (
          Array.isArray(targetArr) &&
          targetArr[ref.index] &&
          typeof targetArr[ref.index] === 'object'
        ) {
          targetArr[ref.index] = {
            ...targetArr[ref.index],
            confidence: nextConf,
            decisionPromoted: true
          }
        }
      }
    }

    if (gtRejectIdx.size > 0 && Array.isArray(input.preflightContext?.groundTruthTags)) {
      input.preflightContext!.groundTruthTags = input.preflightContext!.groundTruthTags!.filter(
        (_item, idx) => !gtRejectIdx.has(idx)
      )
    }
    if (flatRejectIdx.size > 0 && Array.isArray(input.dimResult?.tags)) {
      input.dimResult!.tags = input.dimResult!.tags!.filter((_item, idx) => !flatRejectIdx.has(idx))
    }
    if (dimRejectIdx.size > 0 && input.dimResult?.dimensionTags) {
      for (const [dimKey, idxSet] of dimRejectIdx.entries()) {
        const arr = input.dimResult.dimensionTags[dimKey]
        if (Array.isArray(arr)) {
          input.dimResult.dimensionTags[dimKey] = arr.filter((_item, idx) => !idxSet.has(idx))
        }
      }
    }

    for (const [qid, dimCode] of questionIdToDim.entries()) {
      const answer = result.answers[qid]
      if (!answer || answer.type !== 'choice' || answer.route !== 'auto') continue
      const mapped = mapDecisionChoiceForPersistence(answer)
      if (mapped.isUnclassified) continue

      if (input.dimResult && typeof input.dimResult === 'object') {
        if (!input.dimResult.dimensionTags || typeof input.dimResult.dimensionTags !== 'object') {
          input.dimResult.dimensionTags = {}
        }
        input.dimResult.dimensionTags[dimCode] = [mapped.persistedTag]
        choiceApplied += 1
      } else if (input.preflightContext && typeof input.preflightContext === 'object') {
        if (!Array.isArray(input.preflightContext.groundTruthTags)) {
          input.preflightContext.groundTruthTags = []
        }
        input.preflightContext.groundTruthTags.push({
          tagValue: mapped.persistedTag,
          dimensionCode: dimCode,
          confidence: answer.confidence,
          source: 'decision_text'
        })
        choiceApplied += 1
      }
    }

    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[DecisionTaxonomy] tier=${result.tier} file=${safeFileName} fileGroup=${fileGroupStr} noulCount=${noulQuestions.length} rejected=${rejected} promoted=${promoted} choiceApplied=${choiceApplied} latencyMs=${latencyMs}`
    )

    return {
      executed: true,
      tier: result.tier,
      noulCount: noulQuestions.length,
      rejected,
      promoted,
      choiceCount: choiceQuestions.length,
      choiceApplied,
      latencyMs,
      reason: 'applied'
    }
  } catch (err) {
    const latencyMs = Date.now() - startedAt
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[DecisionTaxonomy] 决策审校降级跳过 (latencyMs=${latencyMs}):`,
      err instanceof Error ? err.message : String(err)
    )
    return {
      executed: false,
      tier: 'tier3_deterministic_fallback',
      noulCount: 0,
      rejected: 0,
      promoted: 0,
      choiceCount: 0,
      choiceApplied: 0,
      latencyMs,
      reason: 'timeout_or_error'
    }
  }
}
