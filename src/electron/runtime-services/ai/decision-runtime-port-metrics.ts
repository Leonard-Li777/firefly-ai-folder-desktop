// @oss-thin-shell: Ticket 04/06 pre-split telemetry & tier-fence metrics helper extracted from decision-runtime-port.ts
/**
 * DecisionRuntimePort 滚动 1 小时降级率指标与 503 Retry-After 解析辅助模块
 *
 * 从 decision-runtime-port.ts 拆分以保持单文件 <= 1500 行，所有符号由 decision-runtime-port.ts 原样再导出。
 */

import * as fs from 'node:fs'
import path from 'node:path'
import type { DecisionBatchResult, DecisionRuntimeTier } from './decision-runtime-port'
import { ENGINE_SLOT_BUSY_OR_TIMEOUT, PHASE1_FORBIDDEN_TIERS } from './decision-runtime-port'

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
 * 校验 `{modelsDir}/_decision/` 下 Tier 1 `llama.cpp`（1.7B–4B Q4_K_M）资产就绪状态。
 */
export function inspectDecisionModelAssetReadiness(
  modelsDir?: string | null
): DecisionAssetReadinessResult {
  const trimmed = typeof modelsDir === 'string' ? modelsDir.trim() : ''
  if (!trimmed) {
    return { ready: false, decisionModelsDir: '', modelFiles: [], reason: 'models_dir_missing' }
  }
  const decisionModelsDir = path.join(trimmed, '_decision')
  let dirStat: fs.Stats
  try {
    dirStat = fs.statSync(decisionModelsDir)
  } catch {
    return { ready: false, decisionModelsDir, modelFiles: [], reason: 'decision_dir_missing' }
  }
  if (!dirStat.isDirectory()) {
    return { ready: false, decisionModelsDir, modelFiles: [], reason: 'decision_dir_missing' }
  }

  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(decisionModelsDir, { withFileTypes: true })
  } catch {
    return { ready: false, decisionModelsDir, modelFiles: [], reason: 'decision_dir_missing' }
  }

  const manifestPath = path.join(decisionModelsDir, 'manifest.json')
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object') {
        return { ready: false, decisionModelsDir, modelFiles: [], reason: 'invalid_manifest' }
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
          return { ready: false, decisionModelsDir, modelFiles: [], reason: 'invalid_manifest' }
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
      return { ready: false, decisionModelsDir, modelFiles: [], reason: 'invalid_manifest' }
    }
  }

  const modelFiles: string[] = []
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.gguf')) continue
    try {
      const st = fs.statSync(path.join(decisionModelsDir, ent.name))
      if (st.isFile() && st.size > 0) modelFiles.push(ent.name)
    } catch {
      // ignore unreadable candidate
    }
  }

  if (modelFiles.length === 0) {
    return { ready: false, decisionModelsDir, modelFiles: [], reason: 'no_gguf_asset' }
  }

  modelFiles.sort()
  return { ready: true, decisionModelsDir, modelFiles }
}

const ONE_HOUR_MS = 60 * 60 * 1000

/** background 503 有界重试总时限上限（Spec §3.3-5：<= 15s） */
export const DECISION_BACKGROUND_503_MAX_WAIT_MS = 15_000
/** Retry-After 缺失或非法时的保守默认退避（ms） */
export const DECISION_BACKGROUND_503_DEFAULT_RETRY_MS = 1_000
/** 单次 Retry-After 退避上限（ms） */
export const DECISION_BACKGROUND_503_MAX_SINGLE_DELAY_MS = 5_000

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

export type DecisionResponseHeadersLike =
  | { get(name: string): string | null }
  | Record<string, string | undefined>
  | undefined

/**
 * 解析 HTTP 503 响应中的 Retry-After（支持秒数或 HTTP-date），钳制到 [50ms, maxDelayMs]。
 */
export function parseDecisionRetryAfterMs(
  headers: DecisionResponseHeadersLike,
  nowMs: number = Date.now(),
  defaultMs: number = DECISION_BACKGROUND_503_DEFAULT_RETRY_MS,
  maxDelayMs: number = DECISION_BACKGROUND_503_MAX_SINGLE_DELAY_MS
): number {
  let raw: string | null | undefined
  if (headers) {
    if (typeof (headers as { get?: unknown }).get === 'function') {
      raw = (headers as { get(name: string): string | null }).get('retry-after')
    } else {
      const rec = headers as Record<string, string | undefined>
      raw = rec['retry-after'] ?? rec['Retry-After']
    }
  }
  if (!raw || typeof raw !== 'string') {
    return Math.min(defaultMs, maxDelayMs)
  }
  const trimmed = raw.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.max(50, Math.min(Math.round(secs * 1000), maxDelayMs))
    }
  }
  const parsedDate = Date.parse(trimmed)
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs
    return Math.max(50, Math.min(delta, maxDelayMs))
  }
  return Math.min(defaultMs, maxDelayMs)
}

/** 支持 AbortSignal 的可中断睡眠 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ============================================================================
// Phase 1–S2+ Tier Fence & S3+ Dual Asset/Config Gate (T16)
// ============================================================================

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
