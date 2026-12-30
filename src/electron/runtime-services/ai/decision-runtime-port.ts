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

import * as fs from 'node:fs'
import path from 'node:path'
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
  | 'ENGINE_SLOT_BUSY_OR_TIMEOUT' // T0b interactive fast-lane busy skip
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

/** T0b 快车道槽位忙/超时精确子原因码（严禁计入 decision_tier3_ratio_1h 异常故障率） */
export const ENGINE_SLOT_BUSY_OR_TIMEOUT = 'ENGINE_SLOT_BUSY_OR_TIMEOUT' as const

/** T0b 决策推理优先级：interactive 走 try_acquire 瞬退快车道，background 走后台排队 */
export type DecisionPriority = 'interactive' | 'background'

export interface DecisionEvaluateOptions {
  signal?: AbortSignal
  priority?: DecisionPriority
  /** 可选单次请求超时（毫秒）；未指定时使用端口默认 timeoutMs */
  timeoutMs?: number
}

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
  /** Noul Siamese right-tower target text (T0a / T3) */
  targetText?: string
  /** Optional calibrated prior logits keyed by option key (quantized identically to Rust T0a) */
  optionPriorLogits?: Record<string, number>
  /** Optional temperature tau for optionPriorLogits clamping (default 1.0, limit = min(tau, 1.0)) */
  optionPriorTau?: number
  rubric?: string[] // score reserved
}

export type DecisionAnswerSource = 'model' | 'fallback' | 'prototype_broadcast'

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
  /** Answer provenance for LRU cache gating (only 'model' is cacheable) */
  source?: DecisionAnswerSource
  /** Per-question degrade/isolation reason (e.g. 'context_limit_single_question', 'schema_invalid') */
  degradedReason?: string
  /** Omni Choice dual-output pre-prior baseline fields (zero extra forward pass) */
  baseSelectedId?: string
  baseRoute?: DecisionRouteAction
  baseProbability?: number
  /** T14b：叠加 optionPriorLogits 前的完整基础分布（供 Group-CRC 离线分位门控，免受在线先验扰动） */
  baseProbabilities?: Record<string, number>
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

export interface DecisionBatchEvalItem {
  itemId: string
  state: string | Record<string, unknown>
  questions: DecisionQuestion[]
  language?: DecisionTemplateLanguage
}

export interface DecisionRuntimePort {
  batchEvaluate(
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[],
    options?: DecisionEvaluateOptions
  ): Promise<DecisionBatchResult>
  batchEvaluateItems?(
    items: readonly DecisionBatchEvalItem[],
    options?: DecisionEvaluateOptions
  ): Promise<Record<string, DecisionBatchResult>>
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
export type DecisionScorerArchitecture = 'siamese' | 'cross_encoder' | 'listwise_schema'

/** scorer_architecture 到搜索重排架构的确定性映射（§3.2） */
export type DecisionRerankArchitecture = 'late-interaction' | 'early-fusion'

export interface DecisionRuntimeManifestSubset {
  /** 单 item 编码上下文上限（与 maxSeqLen / max_seq_len 独立配置，严禁隐式自动联动） */
  maxCtxTokens?: number
  max_ctx_tokens?: number
  /** S1+ 模型序列长度预算（v1.0 默认 96，v1.5/v2.0 为 256；与 maxCtxTokens 独立解耦） */
  maxSeqLen?: number
  max_seq_len?: number
  maxOptionsPerChoice?: number
  calibrationMode?: 'external' | 'builtin'
  noulLogitMarginAvailable?: boolean
  marginScale?: 'raw' | 'calibrated' | 'none'
  escapeStrategy?: DecisionEscapeStrategy
  reservedTokens?: string[]
  reserved_tokens?: string[]
  templateVersion?: string
  template_version?: string
  modelAssetHash?: string
  model_asset_hash?: string
  calibrationHash?: string
  calibration_sha256?: string
  calibrationsSha256?: string
  calibrations_sha256?: string
  reviewAdoptionGatePassed?: boolean
  review_adoption_gate_passed?: boolean
  scorerArchitecture?: DecisionScorerArchitecture | string
  scorer_architecture?: DecisionScorerArchitecture | string
  /** S1+ v1.5 `[N+U]` 共享句向量矩阵快路径标志（缺省 false 走 v1.0 兼容分支） */
  supportsSharedOptionEmbs?: boolean
  supports_shared_option_embs?: boolean
}

/**
 * 计算单题卡片模板 Token 预算（`floor(0.85 * max_seq_len)`），严格与 `max_ctx_tokens` 解耦：
 * - v1.0 `max_seq_len = 96` -> `80`（与 DECISION_CARD_V10_MAX_TOKENS 对齐）
 * - v1.5/v2.0 `max_seq_len = 256` -> `216`（与 DECISION_CARD_V15_MAX_TOKENS 对齐）
 */
export function computeDecisionCardTokenBudget(maxSeqLen?: number): number {
  const effectiveSeq =
    typeof maxSeqLen === 'number' && Number.isFinite(maxSeqLen) && maxSeqLen >= 16
      ? Math.floor(maxSeqLen)
      : 96
  if (effectiveSeq === 96) return 80
  if (effectiveSeq === 256) return 216
  return Math.max(16, Math.floor(0.85 * effectiveSeq))
}

/**
 * 归一化 `scorer_architecture` 到 `DecisionRerankArchitecture`：
 * - `'cross_encoder'` / `'listwise_schema'` -> `'early-fusion'`（<= 4 条）
 * - `'siamese'` / 缺省 / 历史 `'siamese_*'` -> `'late-interaction'`（默认 10 条）
 */
export function resolveDecisionRerankArchitecture(
  scorerArchitecture?: string | null
): DecisionRerankArchitecture {
  const normalized = (scorerArchitecture ?? '').trim().toLowerCase()
  if (normalized === 'cross_encoder' || normalized === 'listwise_schema') {
    return 'early-fusion'
  }
  return 'late-interaction'
}

// ============================================================================
// T3: Immutable Option Sorting & Fixed-Point optionPriorLogits Quantization
// ============================================================================

const OPTION_PRIOR_QUANT_SCALE = 10_000

function compareCodePointOrder(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 在不可变副本上按统一码点/字节序排列非逃生选项，并将 `DECISION_ESCAPE_OPTION_KEY` 固定置尾。
 * 严禁原地修改调用方传入的 `options` 数组。
 */
export function sortDecisionOptionsImmutable(
  options: readonly DecisionOptionSpec[]
): DecisionOptionSpec[] {
  const nonEscape: DecisionOptionSpec[] = []
  const escapeItems: DecisionOptionSpec[] = []
  for (const opt of options) {
    const copy: DecisionOptionSpec = { key: opt.key, description: opt.description }
    if (opt.key === DECISION_ESCAPE_OPTION_KEY) {
      escapeItems.push(copy)
    } else {
      nonEscape.push(copy)
    }
  }
  nonEscape.sort((a, b) => compareCodePointOrder(a.key, b.key))
  return [...nonEscape, ...escapeItems]
}

/**
 * 与 Omni Rust (`T0a` decision_runtime.rs) 逐位一致的定点量化规则：
 * - `limit = min(tau, 1.0)`
 * - `clamped = clamp(v, -limit, limit)`
 * - `units = floor(clamped * 10000 + 0.5)`
 * - `units === 0 ? 0 : units / 10000`（彻底消除 `-0.0` 与 `1e-12` 浮点抖动）
 */
export function quantizeOptionPriorLogit(value: number, tau = 1.0): number {
  if (!Number.isFinite(value)) return 0
  const effectiveTau = Number.isFinite(tau) && tau > 0 ? tau : 1.0
  const limit = Math.min(effectiveTau, 1.0)
  const clamped = Math.max(-limit, Math.min(limit, value))
  const units = Math.floor(clamped * OPTION_PRIOR_QUANT_SCALE + 0.5)
  return units === 0 ? 0 : units / OPTION_PRIOR_QUANT_SCALE
}

/** 按 key 字典序归一化并定点量化 `optionPriorLogits` */
export function canonicalizeOptionPriorLogits(
  priors: Record<string, number> | undefined,
  tau = 1.0
): Record<string, number> | undefined {
  if (!priors) return undefined
  const keys = Object.keys(priors).sort(compareCodePointOrder)
  const out: Record<string, number> = {}
  for (const k of keys) {
    const v = priors[k]
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = quantizeOptionPriorLogit(v, tau)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 在不可变副本上完成文本清洗、选项排序与先验定点量化 */
export function normalizeDecisionQuestionImmutable(
  q: DecisionQuestion,
  reservedTokens: readonly string[] = []
): DecisionQuestion {
  return {
    ...q,
    instructions: sanitizeUntrustedText(q.instructions, reservedTokens),
    ...(q.targetText !== undefined
      ? { targetText: sanitizeUntrustedText(q.targetText, reservedTokens) }
      : {}),
    ...(q.options
      ? {
          options: sortDecisionOptionsImmutable(
            q.options.map(o => ({
              key: o.key,
              description: sanitizeUntrustedText(o.description, reservedTokens)
            }))
          )
        }
      : {}),
    ...(q.optionPriorLogits
      ? {
          optionPriorLogits: canonicalizeOptionPriorLogits(
            q.optionPriorLogits,
            q.optionPriorTau ?? 1.0
          )
        }
      : {})
  }
}

// ============================================================================
// Phase 1–S2+ Tier Fence & S3+ Dual Asset/Config Gate (T16)
// ============================================================================

/** 运行时阶段特性配置（Phase 1–S2+ 恒禁止 Tier 0/1；仅 S3+ 允许受控解封 Tier 1 llama.cpp） */
export type DecisionRuntimePhase = 'phase1' | 's0_plus' | 's1_plus' | 's2_plus' | 's3_plus'

export interface DecisionAssetReadinessResult {
  ready: boolean
  decisionModelsDir: string
  modelFiles: string[]
  reason?:
    | 'models_dir_missing'
    | 'decision_dir_missing'
    | 'no_gguf_asset'
    | 'manifest_missing_model'
    | 'invalid_manifest'
}

export interface DecisionRuntimeTierGateContext {
  /** 当前运行时阶段（缺省为 'phase1'，Phase 1–S2+ 恒拒绝 tier0_gpu_high / tier1_gpu_6gb） */
  runtimePhase?: DecisionRuntimePhase
  /** S3+ Tier 1 llama.cpp 级联开关（缺省 false） */
  enableTier1LlamaCascade?: boolean
  /** 硬件达标标志（如 6GB+ VRAM / 达标端侧设备；缺省 false） */
  deviceEligible?: boolean
  /** 模型根目录，将校验 `{modelsDir}/_decision/` 资产就绪状态 */
  modelsDir?: string
  /** 可选自定义资产检查器（默认执行磁盘 `{modelsDir}/_decision/` 校验） */
  assetReadinessChecker?: (modelsDir: string) => DecisionAssetReadinessResult
}

/**
 * 校验 `{modelsDir}/_decision/` 下 Tier 1 `llama.cpp`（1.7B–4B Q4_K_M）资产就绪状态：
 * - `{modelsDir}/_decision/` 必须存在且为目录；
 * - 若存在 `manifest.json`，校验其为合法 JSON 且若声明 `modelFile`/`model_file` 则对应非空文件必须存在；
 * - 目录内至少包含 1 个非空 `.gguf` 权重文件。
 */
export function inspectDecisionModelAssetReadiness(
  modelsDir?: string | null
): DecisionAssetReadinessResult {
  const trimmed = typeof modelsDir === 'string' ? modelsDir.trim() : ''
  if (!trimmed) {
    return {
      ready: false,
      decisionModelsDir: '',
      modelFiles: [],
      reason: 'models_dir_missing'
    }
  }
  const decisionModelsDir = path.join(trimmed, '_decision')
  let dirStat: fs.Stats
  try {
    dirStat = fs.statSync(decisionModelsDir)
  } catch {
    return {
      ready: false,
      decisionModelsDir,
      modelFiles: [],
      reason: 'decision_dir_missing'
    }
  }
  if (!dirStat.isDirectory()) {
    return {
      ready: false,
      decisionModelsDir,
      modelFiles: [],
      reason: 'decision_dir_missing'
    }
  }

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(decisionModelsDir, { withFileTypes: true })
  } catch {
    return {
      ready: false,
      decisionModelsDir,
      modelFiles: [],
      reason: 'decision_dir_missing'
    }
  }

  // 若存在 manifest.json，验证结构与声明的权重文件
  const manifestPath = path.join(decisionModelsDir, 'manifest.json')
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object') {
        return {
          ready: false,
          decisionModelsDir,
          modelFiles: [],
          reason: 'invalid_manifest'
        }
      }
      const declaredModel =
        typeof parsed.modelFile === 'string'
          ? parsed.modelFile
          : typeof parsed.model_file === 'string'
            ? parsed.model_file
            : null
      if (declaredModel) {
        const resolvedRoot = path.resolve(decisionModelsDir)
        const declaredPath = path.resolve(resolvedRoot, declaredModel)
        const rel = path.relative(resolvedRoot, declaredPath)
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          return {
            ready: false,
            decisionModelsDir,
            modelFiles: [],
            reason: 'invalid_manifest'
          }
        }
        try {
          const st = fs.statSync(declaredPath)
          if (!st.isFile() || st.size <= 0) {
            return {
              ready: false,
              decisionModelsDir,
              modelFiles: [],
              reason: 'manifest_missing_model'
            }
          }
        } catch {
          return {
            ready: false,
            decisionModelsDir,
            modelFiles: [],
            reason: 'manifest_missing_model'
          }
        }
      }
    } catch {
      return {
        ready: false,
        decisionModelsDir,
        modelFiles: [],
        reason: 'invalid_manifest'
      }
    }
  }

  const modelFiles: string[] = []
  for (const ent of entries) {
    if (!ent.isFile()) continue
    if (!ent.name.toLowerCase().endsWith('.gguf')) continue
    try {
      const st = fs.statSync(path.join(decisionModelsDir, ent.name))
      if (st.isFile() && st.size > 0) {
        modelFiles.push(ent.name)
      }
    } catch {
      // ignore unreadable candidate
    }
  }

  if (modelFiles.length === 0) {
    return {
      ready: false,
      decisionModelsDir,
      modelFiles: [],
      reason: 'no_gguf_asset'
    }
  }

  modelFiles.sort()
  return {
    ready: true,
    decisionModelsDir,
    modelFiles
  }
}

export function isPhase1AllowedTier(tier: string): tier is DecisionRuntimeTier {
  return tier === 'tier2_cpu_onnx' || tier === 'tier3_deterministic_fallback'
}

/**
 * T16 双重闸口：
 * 1. 运行时阶段特性配置校验：Phase 1–S2+（含缺省）恒拒绝 `tier0_gpu_high` / `tier1_gpu_6gb`（零绕过）；
 * 2. S3+ 仅允许在 `enableTier1LlamaCascade === true`、`deviceEligible === true` 且
 *    `{modelsDir}/_decision/` 资产就绪时解封 `tier1_gpu_6gb`（`tier0_gpu_high` 仍恒拒绝）。
 */
export function assertPhase1RuntimeTierAllowed(
  tier: string,
  gateContext?: DecisionRuntimeTierGateContext
): asserts tier is DecisionRuntimeTier {
  if (isPhase1AllowedTier(tier)) {
    return
  }

  if (PHASE1_FORBIDDEN_TIERS.has(tier)) {
    const phase: DecisionRuntimePhase = gateContext?.runtimePhase ?? 'phase1'
    if (phase !== 's3_plus') {
      throw new Error(
        `DecisionRuntimePort Phase 1 fence rejected forbidden runtime tier: "${tier}" (phase=${phase})`
      )
    }

    if (tier !== 'tier1_gpu_6gb') {
      throw new Error(
        `DecisionRuntimePort S3+ tier gate rejected unsupported tier: "${tier}" (only tier1_gpu_6gb is eligible in S3+)`
      )
    }

    if (gateContext?.enableTier1LlamaCascade !== true) {
      throw new Error(
        `DecisionRuntimePort S3+ tier gate rejected "${tier}": enableTier1LlamaCascade is disabled`
      )
    }

    if (gateContext?.deviceEligible !== true) {
      throw new Error(
        `DecisionRuntimePort S3+ tier gate rejected "${tier}": device is not eligible for Tier 1 llama.cpp`
      )
    }

    const checker = gateContext.assetReadinessChecker ?? inspectDecisionModelAssetReadiness
    const readiness = checker(gateContext.modelsDir ?? '')
    if (!readiness.ready) {
      throw new Error(
        `DecisionRuntimePort S3+ asset gate rejected "${tier}": _decision asset not ready (${readiness.reason ?? 'unknown'})`
      )
    }
    return
  }

  throw new Error(`DecisionRuntimePort rejected unknown runtime tier: "${tier}"`)
}

export function isRuntimeTierAllowed(
  tier: string,
  gateContext?: DecisionRuntimeTierGateContext
): tier is DecisionRuntimeTier {
  try {
    assertPhase1RuntimeTierAllowed(tier, gateContext)
    return true
  } catch {
    return false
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

function isValidDecisionRoute(v: unknown): v is DecisionRouteAction {
  return v === 'auto' || v === 'review' || v === 'abstain'
}

function makeIsolatedQuestionAnswer(
  q: DecisionQuestion,
  degradedReason: string,
  stateTruncated?: boolean
): DecisionAnswer {
  return {
    questionId: q.id,
    type: q.type,
    probabilities: {},
    confidence: 0,
    route: 'review',
    source: 'fallback',
    degradedReason,
    ...(q.type === 'choice' ? { candidateTruncated: q.candidateTruncated !== false } : {}),
    ...(typeof stateTruncated === 'boolean' ? { stateTruncated } : {})
  }
}

/**
 * Strongly validates a raw DecisionBatchResult against request questions (T3 5-Step Protocol):
 * 1. Top-level response structure (only top-level corruption fails the entire batch to Tier 3).
 * 2. `questionId` membership & uniqueness (no array-index pairing; missing IDs isolated per-question as review + schema_invalid).
 * 3. `type` matches request question.
 * 4. `degradedReason === 'CONTEXT_LIMIT_EXCEEDED'` short-circuits probability/sum/choiceKey/noulProbability checks
 *    and maps to `degradedReason = 'context_limit_single_question'`.
 * 5. Remaining questions validate finite [0,1] probabilities, whitelist, simplex sum, mutex, and strong enum `route`;
 *    valid answers directly trust Omni's authoritative `a.route` (never overridden by hardcoded 0.7/0.3), while enforcing
 *    forced `review` when `choice.candidateTruncated !== false`. Single-question schema errors isolate only that question.
 */
export function validateDecisionBatchResponse(
  questions: readonly DecisionQuestion[],
  raw: unknown,
  options: ValidateDecisionResponseOptions = {}
): { result: DecisionBatchResult; valid: boolean; error?: string; isolatedQuestionIds?: string[] } {
  const tolerance = options.probSumTolerance ?? 1e-3
  const customRecomputeRoute = options.recomputeRoute

  const failBatch = (error: string) => ({
    result: createDecisionTier3FallbackResult(
      questions,
      'RUNTIME_INFERENCE_ERROR',
      'schema_invalid'
    ),
    valid: false,
    error
  })

  // Step 1: Top-level structure
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return failBatch('response_not_object')
  }

  const rawObj = raw as Record<string, unknown>
  if (typeof rawObj.tier !== 'string') {
    return failBatch('missing_tier')
  }
  try {
    assertPhase1RuntimeTierAllowed(rawObj.tier)
  } catch (err) {
    return failBatch(err instanceof Error ? err.message : 'invalid_tier')
  }

  const rawAnswers = rawObj.answers
  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) {
    return failBatch('answers_not_object')
  }
  const answersMap = rawAnswers as Record<string, unknown>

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
        return failBatch('degrade_chain_contains_forbidden_tier')
      }
      degradeChain.push({
        from: dd.from as DecisionRuntimeTier,
        ...(typeof dd.to === 'string' ? { to: dd.to as DecisionRuntimeTier } : {}),
        reason: dd.reason as DecisionDegradeReason,
        ...(typeof dd.subReason === 'string' ? { subReason: dd.subReason } : {})
      })
    }
  }

  // Step 2: Build request question map (detect duplicate request IDs)
  const questionById = new Map<string, DecisionQuestion>()
  for (const q of questions) {
    if (questionById.has(q.id)) {
      return failBatch(`duplicate_request_question_id:${q.id}`)
    }
    questionById.set(q.id, q)
  }

  const validatedAnswers: Record<string, DecisionAnswer> = {}
  const isolatedErrors: string[] = []
  const isolatedQuestionIds: string[] = []

  const isolate = (
    q: DecisionQuestion,
    reason: string,
    errDetail: string,
    stateTruncated?: boolean
  ) => {
    validatedAnswers[q.id] = makeIsolatedQuestionAnswer(q, reason, stateTruncated)
    isolatedErrors.push(errDetail)
    isolatedQuestionIds.push(q.id)
  }

  // Detect unexpected / unknown answer keys (never pair by array index)
  for (const key of Object.keys(answersMap)) {
    if (!questionById.has(key)) {
      isolatedErrors.push(`unexpected_question_id:${key}`)
    }
  }

  for (const q of questions) {
    const key = q.id
    if (!Object.prototype.hasOwnProperty.call(answersMap, key)) {
      isolate(q, 'schema_invalid', `missing_question_id:${key}`)
      continue
    }
    const item = answersMap[key]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      isolate(q, 'schema_invalid', `answer_not_object:${key}`)
      continue
    }
    const a = item as Record<string, unknown>
    if (a.questionId !== key) {
      isolate(q, 'schema_invalid', `answer_question_id_mismatch:${key}`)
      continue
    }

    // Step 3: Primitive type match
    if (a.type !== q.type) {
      isolate(q, 'schema_invalid', `answer_type_mismatch:${key}`)
      continue
    }

    const stateTruncated = typeof a.stateTruncated === 'boolean' ? a.stateTruncated : undefined

    // Step 4: CONTEXT_LIMIT_EXCEEDED short-circuit (exempt from prob/sum/choiceKey/noulProbability checks)
    const rawDegradedReason = typeof a.degradedReason === 'string' ? a.degradedReason : undefined
    if (
      rawDegradedReason === 'CONTEXT_LIMIT_EXCEEDED' ||
      rawDegradedReason === 'context_limit_single_question'
    ) {
      validatedAnswers[key] = makeIsolatedQuestionAnswer(
        q,
        'context_limit_single_question',
        stateTruncated
      )
      continue
    }

    // Step 5: Probability, whitelist, mutex, and authoritative route enum validation
    if (!isValidDecisionRoute(a.route)) {
      isolate(q, 'schema_invalid', `invalid_route:${key}:${String(a.route)}`, stateTruncated)
      continue
    }
    if (!isFiniteUnitProb(a.confidence)) {
      isolate(q, 'schema_invalid', `invalid_confidence:${key}`, stateTruncated)
      continue
    }
    if (!a.probabilities || typeof a.probabilities !== 'object' || Array.isArray(a.probabilities)) {
      isolate(q, 'schema_invalid', `invalid_probabilities_map:${key}`, stateTruncated)
      continue
    }

    const probs: Record<string, number> = {}
    let sum = 0
    let probErr: string | undefined
    for (const [pk, pv] of Object.entries(a.probabilities as Record<string, unknown>)) {
      if (!isFiniteUnitProb(pv)) {
        probErr = `invalid_probability_value:${key}:${pk}`
        break
      }
      probs[pk] = pv
      sum += pv
    }
    if (probErr) {
      isolate(q, 'schema_invalid', probErr, stateTruncated)
      continue
    }

    if (rawObj.tier === 'tier2_cpu_onnx' && Math.abs(sum - 1) > tolerance) {
      isolate(q, 'schema_invalid', `probability_sum_not_one:${key}:${sum}`, stateTruncated)
      continue
    }

    const resolvedSource: DecisionAnswerSource =
      a.source === 'fallback' || a.source === 'prototype_broadcast' || a.source === 'model'
        ? a.source
        : rawObj.tier === 'tier2_cpu_onnx'
          ? 'model'
          : 'fallback'

    if (q.type === 'choice') {
      if (a.noulProbability !== undefined || a.expectedScore !== undefined) {
        isolate(q, 'schema_invalid', `choice_field_mutex_violation:${key}`, stateTruncated)
        continue
      }
      if (typeof a.choiceKey !== 'string') {
        isolate(q, 'schema_invalid', `choice_missing_choiceKey:${key}`, stateTruncated)
        continue
      }
      const allowedKeys = new Set((q.options ?? []).map(o => o.key))
      allowedKeys.add(DECISION_ESCAPE_OPTION_KEY)
      if (!allowedKeys.has(a.choiceKey)) {
        isolate(
          q,
          'schema_invalid',
          `choice_key_not_in_options:${key}:${a.choiceKey}`,
          stateTruncated
        )
        continue
      }
      const isTruncated = q.candidateTruncated !== false || a.candidateTruncated === true
      const validBaseSelectedId =
        typeof a.baseSelectedId === 'string' && allowedKeys.has(a.baseSelectedId)
          ? a.baseSelectedId
          : undefined
      const validBaseRoute =
        a.baseRoute === 'auto' || a.baseRoute === 'review' || a.baseRoute === 'abstain'
          ? (a.baseRoute as DecisionRouteAction)
          : undefined
      const validBaseProb = isFiniteUnitProb(a.baseProbability) ? a.baseProbability : undefined
      let validBaseProbs: Record<string, number> | undefined
      if (
        a.baseProbabilities !== null &&
        typeof a.baseProbabilities === 'object' &&
        !Array.isArray(a.baseProbabilities)
      ) {
        const bp: Record<string, number> = {}
        let bpValid = true
        for (const [k, v] of Object.entries(a.baseProbabilities as Record<string, unknown>)) {
          if (typeof v !== 'number' || !isFiniteUnitProb(v)) {
            bpValid = false
            break
          }
          bp[k] = v
        }
        if (bpValid && Object.keys(bp).length > 0) {
          validBaseProbs = bp
        }
      }
      const answer: DecisionAnswer = {
        questionId: key,
        type: 'choice',
        choiceKey: a.choiceKey,
        probabilities: probs,
        confidence: a.confidence,
        route: isTruncated ? 'review' : a.route,
        candidateTruncated: isTruncated,
        source: resolvedSource,
        ...(rawDegradedReason ? { degradedReason: rawDegradedReason } : {}),
        ...(stateTruncated !== undefined ? { stateTruncated } : {}),
        ...(validBaseSelectedId !== undefined ? { baseSelectedId: validBaseSelectedId } : {}),
        ...(validBaseRoute !== undefined ? { baseRoute: validBaseRoute } : {}),
        ...(validBaseProb !== undefined ? { baseProbability: validBaseProb } : {}),
        ...(validBaseProbs !== undefined ? { baseProbabilities: validBaseProbs } : {})
      }
      if (!isTruncated && customRecomputeRoute) {
        answer.route = customRecomputeRoute(q, answer)
      }
      validatedAnswers[key] = answer
    } else if (q.type === 'noul') {
      if (a.choiceKey !== undefined || a.expectedScore !== undefined) {
        isolate(q, 'schema_invalid', `noul_field_mutex_violation:${key}`, stateTruncated)
        continue
      }
      if (!isFiniteUnitProb(a.noulProbability)) {
        isolate(q, 'schema_invalid', `noul_invalid_probability:${key}`, stateTruncated)
        continue
      }
      if (!('true' in probs) || !('false' in probs)) {
        isolate(q, 'schema_invalid', `noul_missing_true_false_probs:${key}`, stateTruncated)
        continue
      }
      if (
        a.noulLogitMargin !== undefined &&
        (typeof a.noulLogitMargin !== 'number' || !Number.isFinite(a.noulLogitMargin))
      ) {
        isolate(q, 'schema_invalid', `noul_invalid_logit_margin:${key}`, stateTruncated)
        continue
      }
      const answer: DecisionAnswer = {
        questionId: key,
        type: 'noul',
        noulProbability: a.noulProbability,
        ...(typeof a.noulLogitMargin === 'number' ? { noulLogitMargin: a.noulLogitMargin } : {}),
        probabilities: probs,
        confidence: a.confidence,
        route: a.route,
        source: resolvedSource,
        ...(rawDegradedReason ? { degradedReason: rawDegradedReason } : {}),
        ...(stateTruncated !== undefined ? { stateTruncated } : {})
      }
      if (customRecomputeRoute) {
        answer.route = customRecomputeRoute(q, answer)
      }
      validatedAnswers[key] = answer
    } else {
      if (a.choiceKey !== undefined || a.noulProbability !== undefined) {
        isolate(q, 'schema_invalid', `score_field_mutex_violation:${key}`, stateTruncated)
        continue
      }
      if (
        a.expectedScore !== undefined &&
        (typeof a.expectedScore !== 'number' || !Number.isFinite(a.expectedScore))
      ) {
        isolate(q, 'schema_invalid', `score_invalid_expectedScore:${key}`, stateTruncated)
        continue
      }
      validatedAnswers[key] = {
        questionId: key,
        type: 'score',
        ...(typeof a.expectedScore === 'number' ? { expectedScore: a.expectedScore } : {}),
        probabilities: probs,
        confidence: a.confidence,
        route: a.route,
        source: resolvedSource,
        ...(rawDegradedReason ? { degradedReason: rawDegradedReason } : {}),
        ...(stateTruncated !== undefined ? { stateTruncated } : {})
      }
    }
  }

  return {
    valid: isolatedErrors.length === 0,
    ...(isolatedErrors.length > 0 ? { error: isolatedErrors.join('; ') } : {}),
    ...(isolatedQuestionIds.length > 0 ? { isolatedQuestionIds } : {}),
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

/** 判断结果是否属于 T0b 交互快车道忙瞬退（ENGINE_SLOT_BUSY_OR_TIMEOUT） */
export function isFastLaneBusySkipResult(result: DecisionBatchResult): boolean {
  return result.degradeChain.some(
    e => e.reason === ENGINE_SLOT_BUSY_OR_TIMEOUT || e.subReason === ENGINE_SLOT_BUSY_OR_TIMEOUT
  )
}

export class DecisionTier3RatioTracker {
  private readonly samples: MetricSample[] = []
  private readonly fastLaneBusySkipTimestamps: number[] = []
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
    // T0b / §2.3.3: ENGINE_SLOT_BUSY_OR_TIMEOUT 必须独立计入 fast_lane_busy_skip，严禁污染异常故障率
    if (isFastLaneBusySkipResult(result)) {
      this.fastLaneBusySkipTimestamps.push(ts)
      return
    }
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

  public getFastLaneBusySkipCount(): number {
    this.prune(this.now())
    return this.fastLaneBusySkipTimestamps.length
  }

  public getBusySkipRatio(): number {
    this.prune(this.now())
    const skip = this.fastLaneBusySkipTimestamps.length
    const denom = this.samples.length + skip
    return denom === 0 ? 0 : skip / denom
  }

  public getBusySkipMetrics(): {
    fastLaneBusySkip: number
    busySkipRatio: number
    alert: boolean
  } {
    this.prune(this.now())
    const fastLaneBusySkip = this.fastLaneBusySkipTimestamps.length
    const denom = this.samples.length + fastLaneBusySkip
    const busySkipRatio = denom === 0 ? 0 : fastLaneBusySkip / denom
    return {
      fastLaneBusySkip,
      busySkipRatio,
      alert: busySkipRatio > 0.2
    }
  }

  public getCounts(): {
    total: number
    tier3: number
    ratio: number
  } {
    this.prune(this.now())
    const total = this.samples.length
    const tier3 = this.samples.filter(s => s.isTier3).length
    return {
      total,
      tier3,
      ratio: total === 0 ? 0 : tier3 / total
    }
  }

  public reset(): void {
    this.samples.length = 0
    this.fastLaneBusySkipTimestamps.length = 0
  }

  private prune(nowTs: number): void {
    const cutoff = nowTs - ONE_HOUR_MS
    while (this.samples.length > 0 && this.samples[0].ts < cutoff) {
      this.samples.shift()
    }
    while (
      this.fastLaneBusySkipTimestamps.length > 0 &&
      this.fastLaneBusySkipTimestamps[0] < cutoff
    ) {
      this.fastLaneBusySkipTimestamps.shift()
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
    options?: DecisionEvaluateOptions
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

    const normalizedQuestions = questions.map(q =>
      normalizeDecisionQuestionImmutable(q, reservedTokens)
    )
    const priority: DecisionPriority = options?.priority ?? 'background'
    const payload = {
      state: sanitizedState,
      serializedState,
      language,
      priority,
      questions: normalizedQuestions
    }

    const controller = new AbortController()
    let timedOut = false
    const onExternalAbort = () => controller.abort()
    if (options?.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const effectiveTimeoutMs = options?.timeoutMs ?? this.timeoutMs
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeoutMs)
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
      const isInteractiveTimeout = !isAborted && timedOut && priority === 'interactive'
      const reason: DecisionDegradeReason = isInteractiveTimeout
        ? ENGINE_SLOT_BUSY_OR_TIMEOUT
        : 'RUNTIME_INFERENCE_ERROR'
      const subReason = isAborted
        ? 'aborted'
        : isInteractiveTimeout
          ? ENGINE_SLOT_BUSY_OR_TIMEOUT
          : timedOut
            ? 'timeout'
            : 'network_error'
      const fallback = createDecisionTier3FallbackResult(questions, reason, subReason)
      if (isAborted || isInteractiveTimeout) {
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

  /**
   * 批量多锚点评估（T0a / T3）：单次 HTTP 请求下发 `batchItems`，
   * 逐 item 独立校验响应，严禁将单 item 或单题错误连坐到同批其他 item。
   */
  public async batchEvaluateItems(
    items: readonly DecisionBatchEvalItem[],
    options?: DecisionEvaluateOptions
  ): Promise<Record<string, DecisionBatchResult>> {
    const out: Record<string, DecisionBatchResult> = {}
    if (items.length === 0) return out

    const failAll = (reason: DecisionDegradeReason, subReason?: string) => {
      for (const item of items) {
        const fb = createDecisionTier3FallbackResult(item.questions, reason, subReason)
        this.ratioTracker.record(fb)
        out[item.itemId] = fb
      }
      return out
    }

    if (options?.signal?.aborted) {
      return failAll('RUNTIME_INFERENCE_ERROR', 'aborted')
    }
    if (!this.isModelInstalled()) {
      return failAll('MODEL_NOT_INSTALLED')
    }
    const calState = this.getCalibrationState()
    if (calState === 'unavailable') return failAll('CALIBRATION_UNAVAILABLE')
    if (calState === 'corrupt') return failAll('CALIBRATION_ASSET_CORRUPT')

    const manifest = this.getManifest()
    const reservedTokens = manifest?.reservedTokens ?? []
    const wireItems: Array<{
      itemId: string
      state: string | Record<string, unknown>
      serializedState: string
      stateText: string
      language: DecisionTemplateLanguage
      questions: DecisionQuestion[]
    }> = []
    const normalizedByItemId = new Map<string, DecisionQuestion[]>()

    for (const item of items) {
      const sanitizedState = sanitizeDecisionState(item.state, reservedTokens)
      const language = item.language ?? resolveDecisionTemplateLanguage(sanitizedState)
      let serializedState: string
      try {
        serializedState =
          typeof sanitizedState === 'string'
            ? sanitizedState
            : canonicalJsonSerialize(sanitizedState, this.canonicalLimits)
      } catch (err) {
        const fb = createDecisionTier3FallbackResult(
          item.questions,
          'CONTEXT_LIMIT_EXCEEDED',
          err instanceof Error ? err.message : 'canonical_serialize_failed'
        )
        this.recordAndLogDegrade(fb, item.questions.length)
        out[item.itemId] = fb
        continue
      }
      const normQs = item.questions.map(q => normalizeDecisionQuestionImmutable(q, reservedTokens))
      normalizedByItemId.set(item.itemId, normQs)
      wireItems.push({
        itemId: item.itemId,
        state: sanitizedState,
        serializedState,
        stateText: serializedState,
        language,
        questions: normQs
      })
    }

    if (wireItems.length === 0) return out

    const priority: DecisionPriority = options?.priority ?? 'background'
    const controller = new AbortController()
    let timedOut = false
    const onExternalAbort = () => controller.abort()
    if (options?.signal) {
      options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const effectiveTimeoutMs = options?.timeoutMs ?? this.timeoutMs
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeoutMs)
    timer.unref?.()

    try {
      const resp = await this.fetchFn(`${this.baseUrl}${DECISION_EVALUATE_ENDPOINT}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchItems: wireItems, priority }),
        signal: controller.signal
      })

      if (!resp.ok) {
        for (const w of wireItems) {
          const fb = createDecisionTier3FallbackResult(
            w.questions,
            'RUNTIME_INFERENCE_ERROR',
            `http_${resp.status}`
          )
          this.recordAndLogDegrade(fb, w.questions.length)
          out[w.itemId] = fb
        }
        return out
      }

      const rawJson = (await resp.json()) as Record<string, unknown> | null
      const rawItemsMap =
        rawJson &&
        typeof rawJson === 'object' &&
        !Array.isArray(rawJson) &&
        rawJson.items &&
        typeof rawJson.items === 'object'
          ? (rawJson.items as Record<string, unknown>)
          : null
      const isFlatBatchResult =
        !rawItemsMap &&
        rawJson !== null &&
        typeof rawJson === 'object' &&
        !Array.isArray(rawJson) &&
        typeof rawJson.tier === 'string' &&
        rawJson.answers !== null &&
        typeof rawJson.answers === 'object'

      for (const w of wireItems) {
        const qs = normalizedByItemId.get(w.itemId) ?? w.questions
        let rawItem: unknown = rawItemsMap ? rawItemsMap[w.itemId] : undefined
        if (rawItem === undefined && isFlatBatchResult && rawJson) {
          const allAnswers = rawJson.answers as Record<string, unknown>
          const itemAnswers: Record<string, unknown> = {}
          for (const q of qs) {
            if (Object.prototype.hasOwnProperty.call(allAnswers, q.id)) {
              itemAnswers[q.id] = allAnswers[q.id]
            }
          }
          rawItem = {
            tier: rawJson.tier,
            degradeChain: rawJson.degradeChain ?? [],
            answers: itemAnswers
          }
        }
        const { result, valid, error } = validateDecisionBatchResponse(
          qs,
          rawItem,
          this.validateOptions
        )
        if (!valid) {
          this.recordAndLogDegrade(result, qs.length, error)
        } else {
          this.ratioTracker.record(result)
        }
        out[w.itemId] = result
      }
      return out
    } catch (err) {
      const isAborted = Boolean(options?.signal?.aborted)
      const isInteractiveTimeout = !isAborted && timedOut && priority === 'interactive'
      const reason: DecisionDegradeReason = isInteractiveTimeout
        ? ENGINE_SLOT_BUSY_OR_TIMEOUT
        : 'RUNTIME_INFERENCE_ERROR'
      const subReason = isAborted
        ? 'aborted'
        : isInteractiveTimeout
          ? ENGINE_SLOT_BUSY_OR_TIMEOUT
          : timedOut
            ? 'timeout'
            : 'network_error'
      for (const w of wireItems) {
        const fb = createDecisionTier3FallbackResult(w.questions, reason, subReason)
        if (isAborted || isInteractiveTimeout) {
          this.ratioTracker.record(fb)
        } else {
          this.recordAndLogDegrade(
            fb,
            w.questions.length,
            err instanceof Error ? err.message : undefined
          )
        }
        out[w.itemId] = fb
      }
      return out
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
