/**
 * Bounded In-Memory Decision LRU Cache (§2.5)
 *
 * Key = (request_fingerprint, taxonomy_version, template_version, model_asset_hash, calibration_hash)
 * where request_fingerprint = SHA256(canonical(sanitized_state, questions, options, language))
 * MUST be computed AFTER deterministic sanitization & truncation.
 *
 * Only caches terminal `auto` / `abstain` results where `stateTruncated === false` (not true)
 * and tier === 'tier2_cpu_onnx'. Never caches `review`, truncated results, or Tier 3 fallbacks.
 * Atomic calibration hot-swap clears old entries & activates the new calibration hash together.
 */

import * as crypto from 'node:crypto'
import {
  canonicalJsonSerialize,
  normalizeDecisionQuestionImmutable,
  resolveDecisionTemplateLanguage,
  sanitizeDecisionState,
  type DecisionBatchEvalItem,
  type DecisionBatchResult,
  type DecisionEvaluateOptions,
  type DecisionQuestion,
  type DecisionRuntimePort,
  type DecisionTemplateLanguage,
  type DecisionVersionSnapshot
} from './decision-runtime-port'

export interface DecisionCacheKeyVersions {
  /** 工作区 ID（8 字段缓存键第 1 段，缺省为 'default'） */
  workspaceId?: string | number
  /** i18n 模板内容哈希（8 字段缓存键第 2 段，缺省为 ''） */
  i18nContentHash?: string
  taxonomyVersion: string
  templateVersion: string
  modelAssetHash: string
  calibrationHash: string
  /** 多桶校准文件 `calibrations.json` 的 SHA-256（缺省为空串以向后兼容老调用方） */
  calibrationsSha256?: string
}

export interface DecisionLruCacheEntry {
  key: string
  requestFingerprint: string
  snapshot: DecisionVersionSnapshot
  result: DecisionBatchResult
  cachedAt: number
}

/**
 * T3 稳定语义指纹：
 * - 在不可变副本上对 `q.options` 按统一码点/字节序排列且 `DECISION_ESCAPE_OPTION_KEY` 置尾（绝不原地 mutate 入参）；
 * - 白名单纳入 `q.targetText` 与按 key 字典序定点量化后的 `q.optionPriorLogits`（与 Rust T0a 逐位同构）。
 */
export function computeDecisionRequestFingerprint(params: {
  sanitizedState: string | Record<string, unknown>
  questions: readonly DecisionQuestion[]
  language: DecisionTemplateLanguage
}): string {
  const canonical = canonicalJsonSerialize({
    sanitizedState: params.sanitizedState,
    questions: params.questions.map(q => {
      const norm = normalizeDecisionQuestionImmutable(q)
      return {
        id: norm.id,
        type: norm.type,
        instructions: norm.instructions,
        ...(norm.targetText !== undefined ? { targetText: norm.targetText } : {}),
        ...(norm.options
          ? { options: norm.options.map(o => ({ key: o.key, description: o.description })) }
          : {}),
        ...(norm.optionPriorLogits ? { optionPriorLogits: norm.optionPriorLogits } : {}),
        ...(norm.candidateTruncated !== undefined
          ? { candidateTruncated: norm.candidateTruncated }
          : {}),
        ...(norm.rubric ? { rubric: norm.rubric } : {})
      }
    }),
    language: params.language
  })
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * 8 字段内存 LRU 键（严禁纳入全局 `sidecarSeq`）：
 * `{workspaceId}|{i18nContentHash}|{requestFingerprint}|{taxonomyVersion}|{templateVersion}|{modelAssetHash}|{calibrationHash}|{calibrationsSha256}`
 */
export function buildDecisionLruCacheKey(
  requestFingerprint: string,
  versions: DecisionCacheKeyVersions
): string {
  return [
    String(versions.workspaceId ?? 'default'),
    versions.i18nContentHash ?? '',
    requestFingerprint,
    versions.taxonomyVersion,
    versions.templateVersion,
    versions.modelAssetHash,
    versions.calibrationHash,
    versions.calibrationsSha256 ?? ''
  ].join('|')
}

/**
 * 严格缓存门禁（T3 + T16）：
 * 必须同时满足：
 * - `tier === 'tier2_cpu_onnx'` 或 S3+ 达标级联 `tier === 'tier1_gpu_6gb'`
 * - 全部答案 `a.source === 'model'`（严禁 `'fallback'` / `'prototype_broadcast'` 写缓存）
 * - 全部答案无 `stateTruncated === true`
 * - 全部答案 `a.degradedReason === undefined`
 * - 全部答案 `route` 为 `'auto'` 或 `'abstain'`
 */
export function isDecisionResultCacheable(result: DecisionBatchResult): boolean {
  if (result.tier !== 'tier2_cpu_onnx' && result.tier !== 'tier1_gpu_6gb') return false
  const answers = Object.values(result.answers)
  if (answers.length === 0) return false
  for (const a of answers) {
    if (a.source !== 'model') return false
    if (a.stateTruncated === true) return false
    if (a.degradedReason !== undefined) return false
    if (a.route !== 'auto' && a.route !== 'abstain') return false
  }
  return true
}

export class DecisionLruCache {
  private readonly maxEntries: number
  private readonly map = new Map<string, DecisionLruCacheEntry>()
  private activeCalibrationHash: string | null = null
  private activeCalibrationsSha256: string | null = null
  private activeModelAssetHash: string | null = null

  constructor(maxEntries = 1024) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  public get size(): number {
    return this.map.size
  }

  public getActiveCalibrationHash(): string | null {
    return this.activeCalibrationHash
  }

  public getActiveCalibrationsSha256(): string | null {
    return this.activeCalibrationsSha256
  }

  public getActiveModelAssetHash(): string | null {
    return this.activeModelAssetHash
  }

  public get(key: string): DecisionLruCacheEntry | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    // Refresh recency (O(1) LRU promotion)
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  public set(
    key: string,
    requestFingerprint: string,
    snapshot: DecisionVersionSnapshot,
    result: DecisionBatchResult
  ): boolean {
    if (!isDecisionResultCacheable(result)) {
      return false
    }
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
    this.map.set(key, {
      key,
      requestFingerprint,
      snapshot: { ...snapshot },
      result: structuredClone(result),
      cachedAt: Date.now()
    })
    return true
  }

  /** Atomic calibration hot-swap / variant switch: clear cache & switch active 3-tuple hashes */
  public invalidateAndSwapCalibration(
    nextCalibrationHash: string,
    nextModelAssetHash?: string,
    nextCalibrationsSha256?: string
  ): void {
    this.map.clear()
    this.activeCalibrationHash = nextCalibrationHash
    if (nextCalibrationsSha256 !== undefined) {
      this.activeCalibrationsSha256 = nextCalibrationsSha256
    }
    if (nextModelAssetHash !== undefined) {
      this.activeModelAssetHash = nextModelAssetHash
    }
  }

  public clear(): void {
    this.map.clear()
  }
}

export interface CachingDecisionRuntimePortOptions {
  inner: DecisionRuntimePort
  cache: DecisionLruCache
  getVersions: () => DecisionCacheKeyVersions
  getReservedTokens?: () => readonly string[]
  getFileContentVersion?: () => string
}

/**
 * Wrapper around DecisionRuntimePort adding sanitize-then-hash bounded LRU dedup.
 * Note: cache hit != permission to write back; callers must still pass atomic CAS (§2.2).
 */
export class CachingDecisionRuntimePort implements DecisionRuntimePort {
  private readonly inner: DecisionRuntimePort
  public readonly cache: DecisionLruCache
  private readonly getVersions: () => DecisionCacheKeyVersions
  private readonly getReservedTokens: () => readonly string[]
  private readonly getFileContentVersion: () => string

  constructor(options: CachingDecisionRuntimePortOptions) {
    this.inner = options.inner
    this.cache = options.cache
    this.getVersions = options.getVersions
    this.getReservedTokens = options.getReservedTokens ?? (() => [])
    this.getFileContentVersion = options.getFileContentVersion ?? (() => 'unknown')
  }

  public async batchEvaluate(
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[],
    options?: DecisionEvaluateOptions
  ): Promise<DecisionBatchResult> {
    if (questions.length === 0) {
      return { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
    }

    const reserved = this.getReservedTokens()
    const sanitizedState = sanitizeDecisionState(state, reserved)
    const sanitizedQuestions = questions.map(q => normalizeDecisionQuestionImmutable(q, reserved))
    const language = resolveDecisionTemplateLanguage(sanitizedState)
    const versions = this.getVersions()

    let cacheKey: string | undefined
    let fingerprint: string | undefined
    try {
      fingerprint = computeDecisionRequestFingerprint({
        sanitizedState,
        questions: sanitizedQuestions,
        language
      })
      cacheKey = buildDecisionLruCacheKey(fingerprint, versions)
      const hit = this.cache.get(cacheKey)
      if (hit) {
        return structuredClone(hit.result)
      }
    } catch {
      // Non-canonical input bypasses LRU and delegates directly to inner port
    }

    const result = await this.inner.batchEvaluate(sanitizedState, sanitizedQuestions, options)
    if (cacheKey && fingerprint && isDecisionResultCacheable(result)) {
      this.cache.set(
        cacheKey,
        fingerprint,
        {
          fileContentVersion: this.getFileContentVersion(),
          ...versions
        },
        result
      )
    }
    return result
  }

  /**
   * 单 Item 粒度 LRU 查/写（T3）：
   * 仅将未命中 item 子集打包发起单次 `inner.batchEvaluateItems` 请求。
   */
  public async batchEvaluateItems(
    items: readonly DecisionBatchEvalItem[],
    options?: DecisionEvaluateOptions
  ): Promise<Record<string, DecisionBatchResult>> {
    const results: Record<string, DecisionBatchResult> = {}
    if (items.length === 0) return results

    const reserved = this.getReservedTokens()
    const versions = this.getVersions()

    const missed: Array<{
      item: DecisionBatchEvalItem
      cacheKey?: string
      fingerprint?: string
    }> = []

    for (const rawItem of items) {
      if (rawItem.questions.length === 0) {
        results[rawItem.itemId] = { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
        continue
      }
      const sanitizedState = sanitizeDecisionState(rawItem.state, reserved)
      const sanitizedQuestions = rawItem.questions.map(q =>
        normalizeDecisionQuestionImmutable(q, reserved)
      )
      const language = rawItem.language ?? resolveDecisionTemplateLanguage(sanitizedState)

      let cacheKey: string | undefined
      let fingerprint: string | undefined
      try {
        fingerprint = computeDecisionRequestFingerprint({
          sanitizedState,
          questions: sanitizedQuestions,
          language
        })
        cacheKey = buildDecisionLruCacheKey(fingerprint, versions)
        const hit = this.cache.get(cacheKey)
        if (hit) {
          results[rawItem.itemId] = structuredClone(hit.result)
          continue
        }
      } catch {
        // Non-canonical input bypasses LRU
      }

      missed.push({
        item: {
          itemId: rawItem.itemId,
          state: sanitizedState,
          questions: sanitizedQuestions,
          language
        },
        cacheKey,
        fingerprint
      })
    }

    if (missed.length === 0) return results

    let fetched: Record<string, DecisionBatchResult>
    if (this.inner.batchEvaluateItems) {
      fetched = await this.inner.batchEvaluateItems(
        missed.map(m => m.item),
        options
      )
    } else {
      fetched = {}
      const entries = await Promise.all(
        missed.map(async m => {
          const r = await this.inner.batchEvaluate(m.item.state, m.item.questions, options)
          return [m.item.itemId, r] as const
        })
      )
      for (const [id, r] of entries) fetched[id] = r
    }

    for (const m of missed) {
      const res = fetched[m.item.itemId]
      if (!res) continue
      results[m.item.itemId] = res
      if (m.cacheKey && m.fingerprint && isDecisionResultCacheable(res)) {
        this.cache.set(
          m.cacheKey,
          m.fingerprint,
          {
            fileContentVersion: this.getFileContentVersion(),
            ...versions
          },
          res
        )
      }
    }

    return results
  }
}
