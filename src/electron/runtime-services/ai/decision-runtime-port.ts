/**
 * DecisionRuntimePort — Unified Phase 1 Decision Model Port (Track A: apps/omni Rust ort)
 *
 * Strictly implements docs/specs/decision-model-plugin-and-distillation-spec.md (§2.3, §3.2, §5, §6).
 * - Complete §3.2 strongly typed contract (Choice / Noul active in Phase 1; Score reserved).
 * - Deterministic canonical JSON serialization with hard depth/array/byte limits.
 * - Phase 1 runtime tier fence: rejects tier0_gpu_high / tier1_gpu_6gb at construction & deserialization.
 * - Strict 1-to-1 response validation, mutual exclusion by primitive, finite/sum=1 probability checks,
 *   and forced review when Choice candidateTruncated !== false.
 * - Any validation error fail-safes the entire batch to tier3_deterministic_fallback (subReason: 'schema_invalid').
 * - Batch-aggregated logger.warn & rolling 1-hour metric decision_tier3_ratio_1h (excludes active cancellations).
 */

import { logger, LogCategory } from '@firefly/shared'

// ============================================================================
// §3.2 Unified Strong-Typed Decision Contract
// ============================================================================

export type DecisionPrimitiveType = 'choice' | 'noul' | 'score'

export type DecisionRouteAction = 'auto' | 'review' | 'abstain'

export type DecisionRuntimeTier =
  | 'tier0_gpu_high' // Phase 2 reserved
  | 'tier1_gpu_6gb' // Phase 2 reserved
  | 'tier2_cpu_onnx' // Phase 1 active
  | 'tier3_deterministic_fallback'

export type DecisionDegradeReason =
  | 'MODEL_NOT_INSTALLED'
  | 'VRAM_BUDGET_EXCEEDED' // Phase 2 reserved
  | 'ENGINE_SLOT_BUSY_OR_TIMEOUT' // Phase 2 reserved
  | 'MODEL_COOLDOWN_ACTIVE' // Phase 2 reserved
  | 'ENGINE_PROTOCOL_UNSUPPORTED' // Phase 2 reserved
  | 'ENGINE_SHARED_PREFIX_DEGRADED' // Phase 2 reserved
  | 'CONTEXT_LIMIT_EXCEEDED'
  | 'CALIBRATION_UNAVAILABLE'
  | 'CALIBRATION_ASSET_CORRUPT'
  | 'STALE_VERSION_DISCARDED'
  | 'RUNTIME_INFERENCE_ERROR'

export const DECISION_ESCAPE_OPTION_KEY = 'none_of_the_above' as const

export const DECISION_EVALUATE_ENDPOINT = '/api/v1/decision/evaluate' as const

export const PHASE1_FORBIDDEN_TIERS: ReadonlySet<string> = new Set([
  'tier0_gpu_high',
  'tier1_gpu_6gb'
])

export type DecisionEscapeStrategy = 'explicit_option' | 'builtin_unknown' | 'softmax_threshold'

export type DecisionTemplateLanguage = 'zh' | 'en'

export interface DecisionOptionSpec {
  /** Must come from controlled whitelist code or protocol escape key DECISION_ESCAPE_OPTION_KEY */
  key: string
  description: string
}

export interface DecisionQuestion {
  id: string
  type: DecisionPrimitiveType
  instructions: string
  options?: DecisionOptionSpec[]
  /** Choice required: explicitly set by trusted recall layer; only explicit false is treated as complete */
  candidateTruncated?: boolean
  rubric?: string[] // score reserved
}

export interface DecisionAnswer {
  questionId: string
  type: DecisionPrimitiveType
  choiceKey?: string
  noulProbability?: number
  noulLogitMargin?: number
  expectedScore?: number // score reserved
  probabilities: Record<string, number>
  confidence: number
  route: DecisionRouteAction
  candidateTruncated?: boolean
  stateTruncated?: boolean
}

export interface DecisionDegradeEntry {
  from: DecisionRuntimeTier
  to?: DecisionRuntimeTier
  reason: DecisionDegradeReason
  subReason?: string
}

export interface DecisionBatchResult {
  tier: DecisionRuntimeTier
  degradeChain: DecisionDegradeEntry[]
  answers: Record<string, DecisionAnswer>
}

export interface DecisionRuntimePort {
  batchEvaluate(
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[],
    options?: { signal?: AbortSignal }
  ): Promise<DecisionBatchResult>
}

/** 5-tuple snapshot used for LRU keying & atomic CAS writeback verification (§2.2 / §2.5) */
export interface DecisionVersionSnapshot {
  fileContentVersion: string
  taxonomyVersion: string
  templateVersion: string
  modelAssetHash: string
  calibrationHash: string
}

/** Runtime subset of manifest.json consumed by Desktop (never carries EpPolicy) */
export interface DecisionRuntimeManifestSubset {
  maxCtxTokens?: number
  maxOptionsPerChoice?: number
  calibrationMode?: 'external' | 'builtin'
  noulLogitMarginAvailable?: boolean
  marginScale?: 'raw' | 'calibrated' | 'none'
  escapeStrategy?: DecisionEscapeStrategy
  reservedTokens?: string[]
  templateVersion?: string
  modelAssetHash?: string
  calibrationHash?: string
}

// ============================================================================
// Phase 1 Tier Fence
// ============================================================================

export function isPhase1AllowedTier(tier: string): tier is DecisionRuntimeTier {
  return tier === 'tier2_cpu_onnx' || tier === 'tier3_deterministic_fallback'
}

export function assertPhase1RuntimeTierAllowed(tier: string): asserts tier is DecisionRuntimeTier {
  if (PHASE1_FORBIDDEN_TIERS.has(tier)) {
    throw new Error(`DecisionRuntimePort Phase 1 fence rejected forbidden runtime tier: "${tier}"`)
  }
  if (!isPhase1AllowedTier(tier)) {
    throw new Error(`DecisionRuntimePort rejected unknown runtime tier: "${tier}"`)
  }
}

// ============================================================================
// Deterministic Canonical JSON Serialization
// ============================================================================

export interface CanonicalJsonLimits {
  maxDepth?: number
  maxArrayLength?: number
  maxBytes?: number
}

const DEFAULT_CANONICAL_LIMITS: Required<CanonicalJsonLimits> = {
  maxDepth: 12,
  maxArrayLength: 512,
  maxBytes: 64 * 1024
}

/**
 * Deterministic canonical JSON serialization:
 * - Lexicographically sorted object keys
 * - Hard caps on depth, array length, and UTF-8 byte size
 * - Rejects circular references, NaN/Infinity, BigInt, functions, symbols, and undefined array items
 */
export function canonicalJsonSerialize(value: unknown, limits: CanonicalJsonLimits = {}): string {
  const maxDepth = limits.maxDepth ?? DEFAULT_CANONICAL_LIMITS.maxDepth
  const maxArrayLength = limits.maxArrayLength ?? DEFAULT_CANONICAL_LIMITS.maxArrayLength
  const maxBytes = limits.maxBytes ?? DEFAULT_CANONICAL_LIMITS.maxBytes

  const ancestors = new Set<object>()

  const serialize = (node: unknown, depth: number): string => {
    if (depth > maxDepth) {
      throw new Error(`canonicalJsonSerialize: exceeded maxDepth (${maxDepth})`)
    }
    if (node === null) return 'null'

    const t = typeof node
    if (t === 'boolean') return node ? 'true' : 'false'
    if (t === 'string') return JSON.stringify(node)
    if (t === 'number') {
      if (!Number.isFinite(node)) {
        throw new Error(`canonicalJsonSerialize: non-finite number (${String(node)})`)
      }
      return JSON.stringify(node)
    }
    if (t === 'bigint' || t === 'function' || t === 'symbol' || t === 'undefined') {
      throw new Error(`canonicalJsonSerialize: unsupported non-JSON value type (${t})`)
    }

    if (typeof node === 'object') {
      if (ancestors.has(node)) {
        throw new Error('canonicalJsonSerialize: circular reference detected')
      }
      ancestors.add(node)
      try {
        if (Array.isArray(node)) {
          if (node.length > maxArrayLength) {
            throw new Error(
              `canonicalJsonSerialize: array length ${node.length} exceeded maxArrayLength (${maxArrayLength})`
            )
          }
          const items = node.map((item, idx) => {
            if (item === undefined) {
              throw new Error(`canonicalJsonSerialize: undefined value in array at index ${idx}`)
            }
            return serialize(item, depth + 1)
          })
          return `[${items.join(',')}]`
        }

        const proto = Object.getPrototypeOf(node)
        if (proto !== Object.prototype && proto !== null) {
          throw new Error('canonicalJsonSerialize: non-plain object is not allowed')
        }

        const record = node as Record<string, unknown>
        const keys = Object.keys(record).sort()
        const pairs: string[] = []
        for (const key of keys) {
          const val = record[key]
          if (val === undefined) {
            throw new Error(`canonicalJsonSerialize: undefined value for key "${key}"`)
          }
          pairs.push(`${JSON.stringify(key)}:${serialize(val, depth + 1)}`)
        }
        return `{${pairs.join(',')}}`
      } finally {
        ancestors.delete(node)
      }
    }

    throw new Error(`canonicalJsonSerialize: unsupported value (${String(node)})`)
  }

  const out = serialize(value, 0)
  const byteLen = Buffer.byteLength(out, 'utf8')
  if (byteLen > maxBytes) {
    throw new Error(
      `canonicalJsonSerialize: byte length ${byteLen} exceeded maxBytes (${maxBytes})`
    )
  }
  return out
}

// ============================================================================
// Untrusted Input Sanitization & Language Routing
// ============================================================================

/** Strip/neutralize manifest.reserved_tokens literals from untrusted user text segments */
export function sanitizeUntrustedText(
  input: string,
  reservedTokens: readonly string[] = []
): string {
  if (!input || reservedTokens.length === 0) return input
  let sanitized = input
  for (const token of reservedTokens) {
    if (!token) continue
    if (sanitized.includes(token)) {
      sanitized = sanitized.split(token).join(' ')
    }
  }
  return sanitized
}

export function sanitizeDecisionState(
  state: string | Record<string, unknown>,
  reservedTokens: readonly string[] = []
): string | Record<string, unknown> {
  if (typeof state === 'string') {
    return sanitizeUntrustedText(state, reservedTokens)
  }
  const sanitizeValue = (val: unknown): unknown => {
    if (typeof val === 'string') return sanitizeUntrustedText(val, reservedTokens)
    if (Array.isArray(val)) return val.map(sanitizeValue)
    if (val && typeof val === 'object') {
      const proto = Object.getPrototypeOf(val)
      if (proto === Object.prototype || proto === null) {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[sanitizeUntrustedText(k, reservedTokens)] = sanitizeValue(v)
        }
        return out
      }
    }
    return val
  }
  return sanitizeValue(state) as Record<string, unknown>
}

/** Route @firefly/i18n-content instruction template language based on state text (zh/en) */
export function resolveDecisionTemplateLanguage(
  state: string | Record<string, unknown>
): DecisionTemplateLanguage {
  const sample = typeof state === 'string' ? state : JSON.stringify(state)
  let cjkCount = 0
  let latinCount = 0
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i)
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      cjkCount++
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      latinCount++
    }
  }
  return cjkCount > 0 && cjkCount * 2 >= latinCount ? 'zh' : 'en'
}

// ============================================================================
// Tier 3 Fallback Builder & Strong Response Validator
// ============================================================================

export function createDecisionTier3FallbackResult(
  questions: readonly DecisionQuestion[],
  reason: DecisionDegradeReason,
  subReason?: string,
  from: DecisionRuntimeTier = 'tier2_cpu_onnx'
): DecisionBatchResult {
  const answers: Record<string, DecisionAnswer> = {}
  for (const q of questions) {
    answers[q.id] = {
      questionId: q.id,
      type: q.type,
      probabilities: q.type === 'noul' ? { true: 0.5, false: 0.5 } : {},
      confidence: 0,
      route: 'review',
      ...(q.type === 'choice' ? { candidateTruncated: q.candidateTruncated !== false } : {})
    }
  }
  return {
    tier: 'tier3_deterministic_fallback',
    degradeChain: [
      {
        from,
        to: 'tier3_deterministic_fallback',
        reason,
        ...(subReason ? { subReason } : {})
      }
    ],
    answers
  }
}

export interface ValidateDecisionResponseOptions {
  /** Recompute route locally from calibrated probabilities; never trust raw model route */
  recomputeRoute?: (question: DecisionQuestion, answer: DecisionAnswer) => DecisionRouteAction
  /** Tolerance for probability simplex sum check (default 1e-3) */
  probSumTolerance?: number
}

function isFiniteUnitProb(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
}

function defaultRecomputeRoute(
  question: DecisionQuestion,
  answer: DecisionAnswer
): DecisionRouteAction {
  if (question.type === 'choice') {
    // §3.2: candidateTruncated missing or true ALWAYS forces review regardless of confidence
    if (question.candidateTruncated !== false || answer.candidateTruncated === true) {
      return 'review'
    }
    if (answer.choiceKey === DECISION_ESCAPE_OPTION_KEY) {
      return 'abstain'
    }
    const topProb = answer.choiceKey ? (answer.probabilities[answer.choiceKey] ?? 0) : 0
    return topProb >= 0.7 ? 'auto' : 'review'
  }
  if (question.type === 'noul') {
    const p = answer.noulProbability ?? 0.5
    if (p > 0.7) return 'auto'
    if (p < 0.3) return 'abstain'
    return 'review'
  }
  return 'review'
}

/**
 * Strongly validates a raw DecisionBatchResult against request questions.
 * - Rejects forbidden Phase 1 tiers (`tier0_gpu_high`, `tier1_gpu_6gb`)
 * - Enforces exact 1-to-1 `questionId` match
 * - Enforces primitive field mutual exclusion
 * - Rejects NaN / Infinity / out-of-range / sum != 1 probabilities
 * - Forces `route = 'review'` when `choice.candidateTruncated !== false`
 * - Fails safe the entire batch to Tier 3 (`subReason: 'schema_invalid'`) on ANY violation
 */
export function validateDecisionBatchResponse(
  questions: readonly DecisionQuestion[],
  raw: unknown,
  options: ValidateDecisionResponseOptions = {}
): { result: DecisionBatchResult; valid: boolean; error?: string } {
  const tolerance = options.probSumTolerance ?? 1e-3
  const recomputeRoute = options.recomputeRoute ?? defaultRecomputeRoute

  const fail = (error: string) => ({
    result: createDecisionTier3FallbackResult(
      questions,
      'RUNTIME_INFERENCE_ERROR',
      'schema_invalid'
    ),
    valid: false,
    error
  })

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('response_not_object')
  }

  const rawObj = raw as Record<string, unknown>
  if (typeof rawObj.tier !== 'string') {
    return fail('missing_tier')
  }
  try {
    assertPhase1RuntimeTierAllowed(rawObj.tier)
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'invalid_tier')
  }

  const rawAnswers = rawObj.answers
  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
    return fail('answers_not_object')
  }
  const answersMap = rawAnswers as Record<string, unknown>

  const questionById = new Map<string, DecisionQuestion>()
  for (const q of questions) {
    if (questionById.has(q.id)) {
      return fail(`duplicate_request_question_id:${q.id}`)
    }
    questionById.set(q.id, q)
  }

  const answerKeys = Object.keys(answersMap)
  if (answerKeys.length !== questionById.size) {
    return fail(`question_id_count_mismatch:expected=${questionById.size},got=${answerKeys.length}`)
  }

  const validatedAnswers: Record<string, DecisionAnswer> = {}

  for (const key of answerKeys) {
    const q = questionById.get(key)
    if (!q) {
      return fail(`unexpected_question_id:${key}`)
    }
    const item = answersMap[key]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return fail(`answer_not_object:${key}`)
    }
    const a = item as Record<string, unknown>
    if (a.questionId !== key) {
      return fail(`answer_question_id_mismatch:${key}`)
    }
    if (a.type !== q.type) {
      return fail(`answer_type_mismatch:${key}`)
    }
    if (!isFiniteUnitProb(a.confidence)) {
      return fail(`invalid_confidence:${key}`)
    }
    if (!a.probabilities || typeof a.probabilities !== 'object' || Array.isArray(a.probabilities)) {
      return fail(`invalid_probabilities_map:${key}`)
    }

    const probs: Record<string, number> = {}
    let sum = 0
    for (const [pk, pv] of Object.entries(a.probabilities as Record<string, unknown>)) {
      if (!isFiniteUnitProb(pv)) {
        return fail(`invalid_probability_value:${key}:${pk}`)
      }
      probs[pk] = pv
      sum += pv
    }

    if (rawObj.tier === 'tier2_cpu_onnx') {
      if (Math.abs(sum - 1) > tolerance) {
        return fail(`probability_sum_not_one:${key}:${sum}`)
      }
    }

    if (q.type === 'choice') {
      if (a.noulProbability !== undefined || a.expectedScore !== undefined) {
        return fail(`choice_field_mutex_violation:${key}`)
      }
      if (typeof a.choiceKey !== 'string') {
        return fail(`choice_missing_choiceKey:${key}`)
      }
      const allowedKeys = new Set((q.options ?? []).map(o => o.key))
      allowedKeys.add(DECISION_ESCAPE_OPTION_KEY)
      if (!allowedKeys.has(a.choiceKey)) {
        return fail(`choice_key_not_in_options:${key}:${a.choiceKey}`)
      }
      const answer: DecisionAnswer = {
        questionId: key,
        type: 'choice',
        choiceKey: a.choiceKey,
        probabilities: probs,
        confidence: a.confidence,
        route: 'review',
        candidateTruncated: q.candidateTruncated !== false || a.candidateTruncated === true,
        ...(typeof a.stateTruncated === 'boolean' ? { stateTruncated: a.stateTruncated } : {})
      }
      // Enforce forced review when candidateTruncated is missing or true
      answer.route =
        q.candidateTruncated !== false || answer.candidateTruncated === true
          ? 'review'
          : recomputeRoute(q, answer)
      validatedAnswers[key] = answer
    } else if (q.type === 'noul') {
      if (a.choiceKey !== undefined || a.expectedScore !== undefined) {
        return fail(`noul_field_mutex_violation:${key}`)
      }
      if (!isFiniteUnitProb(a.noulProbability)) {
        return fail(`noul_invalid_probability:${key}`)
      }
      if (!('true' in probs) || !('false' in probs)) {
        return fail(`noul_missing_true_false_probs:${key}`)
      }
      if (
        a.noulLogitMargin !== undefined &&
        (typeof a.noulLogitMargin !== 'number' || !Number.isFinite(a.noulLogitMargin))
      ) {
        return fail(`noul_invalid_logit_margin:${key}`)
      }
      const answer: DecisionAnswer = {
        questionId: key,
        type: 'noul',
        noulProbability: a.noulProbability,
        ...(typeof a.noulLogitMargin === 'number' ? { noulLogitMargin: a.noulLogitMargin } : {}),
        probabilities: probs,
        confidence: a.confidence,
        route: 'review',
        ...(typeof a.stateTruncated === 'boolean' ? { stateTruncated: a.stateTruncated } : {})
      }
      answer.route = recomputeRoute(q, answer)
      validatedAnswers[key] = answer
    } else {
      // score reserved
      if (a.choiceKey !== undefined || a.noulProbability !== undefined) {
        return fail(`score_field_mutex_violation:${key}`)
      }
      if (
        a.expectedScore !== undefined &&
        (typeof a.expectedScore !== 'number' || !Number.isFinite(a.expectedScore))
      ) {
        return fail(`score_invalid_expectedScore:${key}`)
      }
      validatedAnswers[key] = {
        questionId: key,
        type: 'score',
        ...(typeof a.expectedScore === 'number' ? { expectedScore: a.expectedScore } : {}),
        probabilities: probs,
        confidence: a.confidence,
        route: 'review',
        ...(typeof a.stateTruncated === 'boolean' ? { stateTruncated: a.stateTruncated } : {})
      }
    }
  }

  const rawDegrade = Array.isArray(rawObj.degradeChain) ? rawObj.degradeChain : []
  const degradeChain: DecisionDegradeEntry[] = []
  for (const d of rawDegrade) {
    if (!d || typeof d !== 'object') continue
    const dd = d as Record<string, unknown>
    if (typeof dd.from === 'string' && typeof dd.reason === 'string') {
      if (
        PHASE1_FORBIDDEN_TIERS.has(dd.from) ||
        (typeof dd.to === 'string' && PHASE1_FORBIDDEN_TIERS.has(dd.to))
      ) {
        return fail(`degrade_chain_contains_forbidden_tier`)
      }
      degradeChain.push({
        from: dd.from as DecisionRuntimeTier,
        ...(typeof dd.to === 'string' ? { to: dd.to as DecisionRuntimeTier } : {}),
        reason: dd.reason as DecisionDegradeReason,
        ...(typeof dd.subReason === 'string' ? { subReason: dd.subReason } : {})
      })
    }
  }

  return {
    valid: true,
    result: {
      tier: rawObj.tier,
      degradeChain,
      answers: validatedAnswers
    }
  }
}

// ============================================================================
// Rolling 1-Hour Metric: decision_tier3_ratio_1h
// ============================================================================

const ONE_HOUR_MS = 60 * 60 * 1000

interface MetricSample {
  ts: number
  isTier3: boolean
}

export class DecisionTier3RatioTracker {
  private readonly samples: MetricSample[] = []
  private readonly now: () => number

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  public record(result: DecisionBatchResult): void {
    // §2.2: active cancellations must NOT inflate decision_tier3_ratio_1h
    const isAborted = result.degradeChain.some(e => e.subReason === 'aborted')
    if (isAborted) return
    const ts = this.now()
    this.prune(ts)
    this.samples.push({
      ts,
      isTier3: result.tier === 'tier3_deterministic_fallback'
    })
  }

  public getRatio(): number {
    this.prune(this.now())
    if (this.samples.length === 0) return 0
    const tier3Count = this.samples.filter(s => s.isTier3).length
    return tier3Count / this.samples.length
  }

  public getCounts(): { total: number; tier3: number; ratio: number } {
    this.prune(this.now())
    const total = this.samples.length
    const tier3 = this.samples.filter(s => s.isTier3).length
    return { total, tier3, ratio: total === 0 ? 0 : tier3 / total }
  }

  public reset(): void {
    this.samples.length = 0
  }

  private prune(nowTs: number): void {
    const cutoff = nowTs - ONE_HOUR_MS
    while (this.samples.length > 0 && this.samples[0].ts < cutoff) {
      this.samples.shift()
    }
  }
}

// ============================================================================
// HttpDecisionRuntimePort (connects to apps/omni POST /api/v1/decision/evaluate)
// ============================================================================

export type DecisionFetchFn = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body: string
    signal?: AbortSignal
  }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export interface HttpDecisionRuntimePortOptions {
  baseUrl: string
  /** Optional initial active tier assertion (Phase 1 rejects tier0/tier1) */
  initialTier?: DecisionRuntimeTier
  isModelInstalled?: () => boolean
  getCalibrationState?: () => 'ready' | 'unavailable' | 'corrupt'
  getManifest?: () => DecisionRuntimeManifestSubset | undefined
  fetchFn?: DecisionFetchFn
  timeoutMs?: number
  ratioTracker?: DecisionTier3RatioTracker
  validateOptions?: ValidateDecisionResponseOptions
  canonicalLimits?: CanonicalJsonLimits
}

export class HttpDecisionRuntimePort implements DecisionRuntimePort {
  private readonly baseUrl: string
  private readonly isModelInstalled: () => boolean
  private readonly getCalibrationState: () => 'ready' | 'unavailable' | 'corrupt'
  private readonly getManifest: () => DecisionRuntimeManifestSubset | undefined
  private readonly fetchFn: DecisionFetchFn
  private readonly timeoutMs: number
  public readonly ratioTracker: DecisionTier3RatioTracker
  private readonly validateOptions?: ValidateDecisionResponseOptions
  private readonly canonicalLimits?: CanonicalJsonLimits

  constructor(options: HttpDecisionRuntimePortOptions) {
    if (options.initialTier) {
      assertPhase1RuntimeTierAllowed(options.initialTier)
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.isModelInstalled = options.isModelInstalled ?? (() => true)
    this.getCalibrationState = options.getCalibrationState ?? (() => 'ready')
    this.getManifest = options.getManifest ?? (() => undefined)
    this.fetchFn = options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.timeoutMs = options.timeoutMs ?? 5000
    this.ratioTracker = options.ratioTracker ?? new DecisionTier3RatioTracker()
    this.validateOptions = options.validateOptions
    this.canonicalLimits = options.canonicalLimits
  }

  public async batchEvaluate(
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[],
    options?: { signal?: AbortSignal }
  ): Promise<DecisionBatchResult> {
    if (questions.length === 0) {
      return { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
    }

    if (options?.signal?.aborted) {
      const aborted = createDecisionTier3FallbackResult(
        questions,
        'RUNTIME_INFERENCE_ERROR',
        'aborted'
      )
      this.ratioTracker.record(aborted)
      return aborted
    }

    if (!this.isModelInstalled()) {
      const fallback = createDecisionTier3FallbackResult(questions, 'MODEL_NOT_INSTALLED')
      this.recordAndLogDegrade(fallback, questions.length)
      return fallback
    }

    const calState = this.getCalibrationState()
    if (calState === 'unavailable') {
      const fallback = createDecisionTier3FallbackResult(questions, 'CALIBRATION_UNAVAILABLE')
      this.recordAndLogDegrade(fallback, questions.length)
      return fallback
    }
    if (calState === 'corrupt') {
      const fallback = createDecisionTier3FallbackResult(questions, 'CALIBRATION_ASSET_CORRUPT')
      this.recordAndLogDegrade(fallback, questions.length)
      return fallback
    }

    const manifest = this.getManifest()
    const reservedTokens = manifest?.reservedTokens ?? []
    const sanitizedState = sanitizeDecisionState(state, reservedTokens)
    const language = resolveDecisionTemplateLanguage(sanitizedState)

    let serializedState: string
    try {
      serializedState =
        typeof sanitizedState === 'string'
          ? sanitizedState
          : canonicalJsonSerialize(sanitizedState, this.canonicalLimits)
    } catch (err) {
      const fallback = createDecisionTier3FallbackResult(
        questions,
        'CONTEXT_LIMIT_EXCEEDED',
        err instanceof Error ? err.message : 'canonical_serialize_failed'
      )
      this.recordAndLogDegrade(fallback, questions.length)
      return fallback
    }

    const payload = {
      state: sanitizedState,
      serializedState,
      language,
      questions: questions.map(q => ({
        ...q,
        instructions: sanitizeUntrustedText(q.instructions, reservedTokens)
      }))
    }

    const controller = new AbortController()
    let timedOut = false
    const onExternalAbort = () => controller.abort()
    if (options?.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    timer.unref?.()

    try {
      const resp = await this.fetchFn(`${this.baseUrl}${DECISION_EVALUATE_ENDPOINT}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      })

      if (!resp.ok) {
        const fallback = createDecisionTier3FallbackResult(
          questions,
          'RUNTIME_INFERENCE_ERROR',
          `http_${resp.status}`
        )
        this.recordAndLogDegrade(fallback, questions.length)
        return fallback
      }

      const rawJson = await resp.json()
      const { result, valid, error } = validateDecisionBatchResponse(
        questions,
        rawJson,
        this.validateOptions
      )
      if (!valid) {
        this.recordAndLogDegrade(result, questions.length, error)
      } else {
        this.ratioTracker.record(result)
      }
      return result
    } catch (err) {
      const isAborted = Boolean(options?.signal?.aborted)
      const subReason = isAborted ? 'aborted' : timedOut ? 'timeout' : 'network_error'
      const fallback = createDecisionTier3FallbackResult(
        questions,
        'RUNTIME_INFERENCE_ERROR',
        subReason
      )
      if (isAborted) {
        this.ratioTracker.record(fallback)
      } else {
        this.recordAndLogDegrade(
          fallback,
          questions.length,
          err instanceof Error ? err.message : undefined
        )
      }
      return fallback
    } finally {
      clearTimeout(timer)
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  }

  private recordAndLogDegrade(
    result: DecisionBatchResult,
    questionCount: number,
    detail?: string
  ): void {
    this.ratioTracker.record(result)
    const primary = result.degradeChain[0]
    const ratio = this.ratioTracker.getRatio()
    if (questionCount > 1) {
      logger.warn(
        LogCategory.SYSTEM,
        `[DecisionRuntime] 批次降级 Tier 3 (${questionCount} questions): reason=${primary?.reason ?? 'unknown'} subReason=${primary?.subReason ?? '-'} decision_tier3_ratio_1h=${ratio.toFixed(3)}${detail ? ` detail=${detail}` : ''}`
      )
    } else {
      logger.debug(
        LogCategory.SYSTEM,
        `[DecisionRuntime] 单项降级 Tier 3: reason=${primary?.reason ?? 'unknown'} subReason=${primary?.subReason ?? '-'} decision_tier3_ratio_1h=${ratio.toFixed(3)}`
      )
    }
  }
}
