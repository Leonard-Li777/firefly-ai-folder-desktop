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
  resolveDecisionTemplateLanguage,
  sanitizeDecisionState,
  sanitizeUntrustedText,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort,
  type DecisionTemplateLanguage,
  type DecisionVersionSnapshot
} from './decision-runtime-port'

export interface DecisionCacheKeyVersions {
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

export function computeDecisionRequestFingerprint(params: {
  sanitizedState: string | Record<string, unknown>
  questions: readonly DecisionQuestion[]
  language: DecisionTemplateLanguage
}): string {
  const canonical = canonicalJsonSerialize({
    sanitizedState: params.sanitizedState,
    questions: params.questions.map(q => ({
      id: q.id,
      type: q.type,
      instructions: q.instructions,
      ...(q.options
        ? { options: q.options.map(o => ({ key: o.key, description: o.description })) }
        : {}),
      ...(q.candidateTruncated !== undefined ? { candidateTruncated: q.candidateTruncated } : {}),
      ...(q.rubric ? { rubric: q.rubric } : {})
    })),
    language: params.language
  })
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function buildDecisionLruCacheKey(
  requestFingerprint: string,
  versions: DecisionCacheKeyVersions
): string {
  return [
    requestFingerprint,
    versions.taxonomyVersion,
    versions.templateVersion,
    versions.modelAssetHash,
    versions.calibrationHash,
    versions.calibrationsSha256 ?? ''
  ].join('|')
}

/**
 * Only cache terminal Tier 2 results with NO state truncation and NO review answers.
 */
export function isDecisionResultCacheable(result: DecisionBatchResult): boolean {
  if (result.tier !== 'tier2_cpu_onnx') return false
  const answers = Object.values(result.answers)
  if (answers.length === 0) return false
  for (const a of answers) {
    if (a.stateTruncated === true) return false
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
    options?: { signal?: AbortSignal }
  ): Promise<DecisionBatchResult> {
    if (questions.length === 0) {
      return { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
    }

    const reserved = this.getReservedTokens()
    const sanitizedState = sanitizeDecisionState(state, reserved)
    const sanitizedQuestions = questions.map(q => ({
      ...q,
      instructions: sanitizeUntrustedText(q.instructions, reserved)
    }))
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
}
