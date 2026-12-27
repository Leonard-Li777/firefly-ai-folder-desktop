/**
 * Decision Model Plugin Lifecycle Helpers (Phase 1 Track A — CPU ONNX)
 *
 * 严格遵循 docs/specs/decision-model-plugin-and-distillation-spec.md (§3.2, §3.3, §4.1, §6 设计点 6):
 * - 平台/指令集变体隔离与三处 CPUID 门禁（在线安装、离线总包导入、启动加载）；
 * - 独立校准子资源热更新（不破坏主权重目录 .ready.json，单飞最多重拉 1 次，Keep=2/N-2 404 回退或熔断）；
 * - 安全卸载与关开关链路（取消在途任务 → POST /api/v1/decision/unload → 清 LRU → safeDeleteWithTombstone/stopOmni）；
 * - 离线总包明文目录 + Ed25519 Sign-Then-Extract 验签（不走 ffp-crypto）。
 *
 * @pitfall: 终端仅走 EdgeOne R2 / 公网 firefly-resources 或 ModelScope/HF 双源，严禁直连 firefly-resources-private；校准热更走独立子资源防破坏主目录 .ready.json；GGUF 须隔离于 {modelsDir}/_decision/
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import * as crypto from 'node:crypto'
import {
  logger,
  LogCategory,
  READY_MARKER_FILENAME,
  computeDirectoryReadyDigest,
  writeReadyMarker,
  readReadyMarker,
  type ReadyDecisionQuantVariant
} from '@firefly/shared'
import { verifyManifestSignature } from './offline-bundle-exporter'

export const DECISION_MODULE_ID = 'decision_model_cpu_onnx' as const
export const DECISION_CALIBRATION_SUBRESOURCE_ID = 'decision-calibration-cpu-onnx' as const
export const DECISION_UNLOAD_ENDPOINT = '/api/v1/decision/unload' as const
export const FORBIDDEN_PRIVATE_REPO_MARKER = 'firefly-resources-private' as const

export const DECISION_VARIANT_RESOURCE_IDS = {
  avx2: 'decision-model-cpu-onnx-avx2',
  vnni: 'decision-model-cpu-onnx-vnni',
  arm64: 'decision-model-cpu-onnx-arm64'
} as const

export type DecisionPluginResourceId =
  | (typeof DECISION_VARIANT_RESOURCE_IDS)[keyof typeof DECISION_VARIANT_RESOURCE_IDS]
  | typeof DECISION_CALIBRATION_SUBRESOURCE_ID

export type DecisionCpuGatePhase = 'online_install' | 'offline_import' | 'startup_load'

export type DecisionQuantVariant = ReadyDecisionQuantVariant

export interface CpuFeatureSnapshot {
  arch: string
  avx2: boolean
  avx512Vnni: boolean
  avxVnni: boolean
}

export interface DecisionCpuGateResult {
  ok: boolean
  phase: DecisionCpuGatePhase
  status: 'compatible' | 'pending_repair'
  tier: 'tier2_cpu_onnx' | 'tier3_deterministic_fallback'
  reason?: string
}

export interface DecisionManifestSubset {
  quant_variant: string
  arch?: string
  model_asset_hash?: string
  calibration_sha256?: string
  calibrations_sha256?: string
  allow_calibration_fallback?: boolean
}

/** 仅用于识别本模块关联资源 */
export function isDecisionModelResourceId(resourceId: string): boolean {
  return (
    resourceId === DECISION_VARIANT_RESOURCE_IDS.avx2 ||
    resourceId === DECISION_VARIANT_RESOURCE_IDS.vnni ||
    resourceId === DECISION_VARIANT_RESOURCE_IDS.arm64 ||
    resourceId === DECISION_CALIBRATION_SUBRESOURCE_ID
  )
}

/** 硬防线：严禁终端直连 firefly-resources-private 私仓 */
export function isForbiddenPrivateResourceUrl(url: string): boolean {
  return typeof url === 'string' && url.toLowerCase().includes(FORBIDDEN_PRIVATE_REPO_MARKER)
}

/** 探测当前主机 CPU 架构与保守默认指令集特征（可注入覆盖以供单测） */
export function detectHostCpuFeatures(): CpuFeatureSnapshot {
  const arch = os.arch() as string
  if (arch === 'arm64' || arch === 'aarch64') {
    return { arch: 'arm64', avx2: false, avx512Vnni: false, avxVnni: false }
  }
  const cpus = os.cpus()
  const model = (cpus[0]?.model ?? '').toLowerCase()
  const hasAvx2Hint = arch === 'x64' && !model.includes('pentium') && !model.includes('celeron')
  const hasVnniHint = model.includes('vnni')
  return {
    arch: arch === 'x64' ? 'x86_64' : arch,
    avx2: hasAvx2Hint,
    avx512Vnni: hasVnniHint,
    avxVnni: hasVnniHint
  }
}

/**
 * 校验当前 CPU 是否支持指定量化变体与架构（Fail-Closed）
 */
export function currentCpuSupports(
  quantVariant: string,
  targetArch?: string,
  features: CpuFeatureSnapshot = detectHostCpuFeatures()
): boolean {
  const normalizedTargetArch =
    targetArch === 'x64' ? 'x86_64' : targetArch === 'aarch64' ? 'arm64' : targetArch
  const normalizedHostArch =
    features.arch === 'x64' ? 'x86_64' : features.arch === 'aarch64' ? 'arm64' : features.arch

  if (normalizedTargetArch && normalizedTargetArch !== normalizedHostArch) {
    return false
  }

  switch (quantVariant) {
    case 'fp32':
      return normalizedHostArch === 'x86_64' || normalizedHostArch === 'arm64'
    case 'selective_int8':
      if (normalizedHostArch === 'arm64') return true
      if (normalizedHostArch === 'x86_64') return features.avx2
      return false
    case 'vnni_int8_blockwise':
      if (normalizedHostArch !== 'x86_64') return false
      return features.avx512Vnni || features.avxVnni
    default:
      return false
  }
}

/**
 * 三处强制 CPUID 门禁（online_install / offline_import / startup_load）
 * 不兼容时 Fail-Closed 降级 Tier 3 并标 pending_repair。
 */
export function assertDecisionVariantCpuCompatible(
  phase: DecisionCpuGatePhase,
  manifest: Pick<DecisionManifestSubset, 'quant_variant' | 'arch'>,
  features?: CpuFeatureSnapshot
): DecisionCpuGateResult {
  const supported = currentCpuSupports(manifest.quant_variant, manifest.arch, features)
  if (supported) {
    return {
      ok: true,
      phase,
      status: 'compatible',
      tier: 'tier2_cpu_onnx'
    }
  }
  const reason = `cpu_unsupported:${phase}:${manifest.quant_variant}:${manifest.arch ?? 'any'}`
  logger.warn(
    LogCategory.SYSTEM,
    `[DecisionPlugin] CPUID 门禁拦截 (${phase}): 降级 Tier 3 并标记 pending_repair (${reason})`
  )
  return {
    ok: false,
    phase,
    status: 'pending_repair',
    tier: 'tier3_deterministic_fallback',
    reason
  }
}

/** 按平台与量化变体解析独立 resource_id，避免同目录覆盖与撞键 */
export function resolveDecisionResourceIdForVariant(
  quantVariant: DecisionQuantVariant,
  arch: string = os.arch()
): string {
  const norm = arch === 'x64' ? 'x86_64' : arch === 'aarch64' ? 'arm64' : arch
  if (norm === 'arm64') {
    return DECISION_VARIANT_RESOURCE_IDS.arm64
  }
  if (quantVariant === 'vnni_int8_blockwise') {
    return DECISION_VARIANT_RESOURCE_IDS.vnni
  }
  return DECISION_VARIANT_RESOURCE_IDS.avx2
}

/** 校验离线总包明文决策资产签名（Sign-Then-Extract，Ed25519） */
export function verifyDecisionOfflineBundleSignature(params: {
  manifestBytes: Buffer
  signatureHex: string
  publicKeyPem: string
}): { valid: boolean; reason?: string } {
  const { manifestBytes, signatureHex, publicKeyPem } = params
  if (!manifestBytes?.length || !signatureHex || !publicKeyPem) {
    return { valid: false, reason: 'missing_signature_or_manifest' }
  }
  const ok = verifyManifestSignature(manifestBytes, signatureHex, publicKeyPem)
  return ok ? { valid: true } : { valid: false, reason: 'SIGNATURE_INVALID' }
}

// ============================================================================
// 独立校准子资源热更新（保主权重目录 .ready.json 不可变）
// ============================================================================

export interface DecisionCalibrationExpectedBinding {
  tokenizerSha256?: string
  quantVariant?: string
  templateVersion?: string
  schemaVersion?: number
}

export interface CalibrationHotUpdateRequest {
  modelAssetHash: string
  calibrationSha256: string
  /** 多桶校准文件 `calibrations.json` 的小写 SHA-256（缺省为空串以向后兼容老调用方） */
  calibrationsSha256?: string
  calibrationDir: string
  allowFallback?: boolean
  /** 可选 8 元契约期望值（传入时对 calibration.json 与 calibrations.json 强制执行全量 8 元校验） */
  expectedBinding?: DecisionCalibrationExpectedBinding
  fetchCalibrationJson: () => Promise<{ status: number; body?: string }>
  /** 可选多桶拉取回调（当 `calibrationsSha256` 非空时必填） */
  fetchCalibrationsJson?: () => Promise<{ status: number; body?: string }>
  onAtomicActivate: (
    activeCalibrationHash: string,
    calibrationJson: string,
    activeCalibrationsHash?: string,
    calibrationsJson?: string
  ) => void | Promise<void>
}

export interface CalibrationHotUpdateResult {
  status: 'updated' | 'fallback_previous' | 'circuit_broken'
  activeCalibrationHash: string | null
  activeCalibrationsHash?: string | null
  attempts: number
  reason?: string
}

interface VerifiedCalibrationRecord {
  modelAssetHash: string
  calibrationSha256: string
  calibrationsSha256?: string
  content: string
  calibrationsContent?: string
}

const DECISION_CALIBRATION_SCHEMA_VERSION = 1

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

function buildCalibrationIntegrityKey(
  modelAssetHash: string,
  calibrationSha256: string,
  calibrationsSha256?: string
): string {
  return `${modelAssetHash}:${calibrationSha256}:${(calibrationsSha256 ?? '').trim()}`
}

function expectedBucketSpecForPrimitive(primitive: unknown): string | null {
  if (primitive === 'choice') return 'k_2_12'
  if (primitive === 'noul') return 'binary'
  return null
}

function verifyCalibrationBucket8Tuple(
  entry: unknown,
  modelAssetHash: string,
  expectedBinding?: DecisionCalibrationExpectedBinding
): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return 'calibration_bucket_not_object'
  }
  const rec = entry as Record<string, unknown>
  const expectedSchema = expectedBinding?.schemaVersion ?? DECISION_CALIBRATION_SCHEMA_VERSION
  if (
    typeof rec.model_asset_hash !== 'string' ||
    rec.model_asset_hash.toLowerCase() !== modelAssetHash.toLowerCase()
  ) {
    return 'calibration_8tuple_mismatch:model_asset_hash'
  }
  if (typeof rec.tokenizer_sha256 !== 'string' || rec.tokenizer_sha256.trim().length === 0) {
    return 'calibration_8tuple_mismatch:tokenizer_sha256'
  }
  if (
    expectedBinding?.tokenizerSha256 &&
    rec.tokenizer_sha256.toLowerCase() !== expectedBinding.tokenizerSha256.toLowerCase()
  ) {
    return 'calibration_8tuple_mismatch:tokenizer_sha256'
  }
  if (typeof rec.quant_variant !== 'string' || rec.quant_variant.trim().length === 0) {
    return 'calibration_8tuple_mismatch:quant_variant'
  }
  if (expectedBinding?.quantVariant && rec.quant_variant !== expectedBinding.quantVariant) {
    return 'calibration_8tuple_mismatch:quant_variant'
  }
  if (typeof rec.template_version !== 'string' || rec.template_version.trim().length === 0) {
    return 'calibration_8tuple_mismatch:template_version'
  }
  if (
    expectedBinding?.templateVersion &&
    rec.template_version !== expectedBinding.templateVersion
  ) {
    return 'calibration_8tuple_mismatch:template_version'
  }
  if (typeof rec.language !== 'string' || rec.language.trim().length === 0) {
    return 'calibration_8tuple_mismatch:language'
  }
  const expectedBucketSpec = expectedBucketSpecForPrimitive(rec.primitive)
  if (!expectedBucketSpec) {
    return 'calibration_8tuple_mismatch:primitive'
  }
  if (rec.bucket_spec !== expectedBucketSpec) {
    return 'calibration_8tuple_mismatch:bucket_spec'
  }
  if (rec.schema_version !== expectedSchema) {
    return 'calibration_8tuple_mismatch:schema_version'
  }
  if (
    typeof rec.temperature !== 'number' ||
    !Number.isFinite(rec.temperature) ||
    rec.temperature <= 0
  ) {
    return 'calibration_invalid_temperature'
  }
  if (
    typeof rec.reject_threshold !== 'number' ||
    typeof rec.accept_threshold !== 'number' ||
    !Number.isFinite(rec.reject_threshold) ||
    !Number.isFinite(rec.accept_threshold) ||
    rec.reject_threshold > rec.accept_threshold
  ) {
    return 'calibration_invalid_thresholds'
  }
  return null
}

function validateCalibrationJsonPayload(
  body: string,
  modelAssetHash: string,
  expectedBinding?: DecisionCalibrationExpectedBinding
): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return 'calibration_json_parse_error'
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'calibration_json_not_object'
  }
  const rec = parsed as Record<string, unknown>
  // 当传入 expectedBinding 或 payload 本身包含 8 元绑定字段时强制执行完整 8 元校验
  const hasBindingFields =
    'model_asset_hash' in rec ||
    'bucket_spec' in rec ||
    'schema_version' in rec ||
    expectedBinding !== undefined
  if (hasBindingFields) {
    return verifyCalibrationBucket8Tuple(rec, modelAssetHash, expectedBinding)
  }
  return null
}

function validateCalibrationsArrayPayload(
  body: string,
  modelAssetHash: string,
  expectedBinding?: DecisionCalibrationExpectedBinding
): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return 'calibrations_json_parse_error'
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return 'calibrations_json_empty_or_not_array'
  }
  for (const bucket of parsed) {
    const err = verifyCalibrationBucket8Tuple(bucket, modelAssetHash, expectedBinding)
    if (err) return err
  }
  return null
}

export class DecisionCalibrationHotUpdater {
  private readonly inFlight = new Map<string, Promise<CalibrationHotUpdateResult>>()
  private readonly attemptsByKey = new Map<string, number>()
  private readonly lastVerifiedByModelHash = new Map<string, VerifiedCalibrationRecord>()
  private readonly circuitBrokenModels = new Set<string>()

  public seedVerifiedCalibration(
    modelAssetHash: string,
    calibrationSha256: string,
    content: string,
    calibrationsSha256?: string,
    calibrationsContent?: string
  ): void {
    this.lastVerifiedByModelHash.set(modelAssetHash, {
      modelAssetHash,
      calibrationSha256,
      ...(calibrationsSha256 !== undefined ? { calibrationsSha256 } : {}),
      content,
      ...(calibrationsContent !== undefined ? { calibrationsContent } : {})
    })
  }

  public isCircuitBroken(modelAssetHash: string): boolean {
    return this.circuitBrokenModels.has(modelAssetHash)
  }

  public clearForModelSwitch(): void {
    this.attemptsByKey.clear()
    this.circuitBrokenModels.clear()
  }

  public async hotUpdate(req: CalibrationHotUpdateRequest): Promise<CalibrationHotUpdateResult> {
    const key = buildCalibrationIntegrityKey(
      req.modelAssetHash,
      req.calibrationSha256,
      req.calibrationsSha256
    )
    const existing = this.inFlight.get(key)
    if (existing) {
      return existing
    }

    const promise = this.executeHotUpdate(key, req).finally(() => {
      this.inFlight.delete(key)
    })
    this.inFlight.set(key, promise)
    return promise
  }

  private async executeHotUpdate(
    key: string,
    req: CalibrationHotUpdateRequest
  ): Promise<CalibrationHotUpdateResult> {
    const prevAttempts = this.attemptsByKey.get(key) ?? 0
    if (prevAttempts >= 1) {
      return this.fallbackOrBreak(req, prevAttempts, 'max_auto_refetch_reached')
    }

    const attempts = prevAttempts + 1
    this.attemptsByKey.set(key, attempts)

    try {
      const resp = await req.fetchCalibrationJson()
      if (resp.status === 404) {
        return this.fallbackOrBreak(req, attempts, 'calibration_asset_404_evicted')
      }
      if (resp.status < 200 || resp.status >= 300 || typeof resp.body !== 'string') {
        return this.fallbackOrBreak(req, attempts, `calibration_http_${resp.status}`)
      }

      const actualHash = sha256Hex(resp.body)
      if (actualHash !== req.calibrationSha256) {
        return this.fallbackOrBreak(req, attempts, 'calibration_sha256_mismatch')
      }

      const calPayloadErr = validateCalibrationJsonPayload(
        resp.body,
        req.modelAssetHash,
        req.expectedBinding
      )
      if (calPayloadErr) {
        return this.fallbackOrBreak(req, attempts, calPayloadErr)
      }

      // 多桶 calibrations.json 同步拉取、哈希与 8 元绑定校验
      const expectedCalibrationsSha = (req.calibrationsSha256 ?? '').trim()
      let actualCalibrationsHash: string | undefined
      let calibrationsBody: string | undefined

      if (expectedCalibrationsSha.length > 0 || req.fetchCalibrationsJson) {
        if (!req.fetchCalibrationsJson) {
          return this.fallbackOrBreak(req, attempts, 'calibrations_fetcher_missing')
        }
        const calsResp = await req.fetchCalibrationsJson()
        if (calsResp.status === 404) {
          return this.fallbackOrBreak(req, attempts, 'calibrations_asset_404_evicted')
        }
        if (calsResp.status < 200 || calsResp.status >= 300 || typeof calsResp.body !== 'string') {
          return this.fallbackOrBreak(req, attempts, `calibrations_http_${calsResp.status}`)
        }
        actualCalibrationsHash = sha256Hex(calsResp.body)
        if (
          expectedCalibrationsSha.length > 0 &&
          actualCalibrationsHash !== expectedCalibrationsSha
        ) {
          return this.fallbackOrBreak(req, attempts, 'calibrations_sha256_mismatch')
        }
        const calsPayloadErr = validateCalibrationsArrayPayload(
          calsResp.body,
          req.modelAssetHash,
          req.expectedBinding
        )
        if (calsPayloadErr) {
          return this.fallbackOrBreak(req, attempts, calsPayloadErr)
        }
        calibrationsBody = calsResp.body
      }

      // 独立子目录 + 独立 .ready.json 原子提交（严禁碰主权重目录）
      await fs.promises.mkdir(req.calibrationDir, { recursive: true })
      const calPath = path.join(req.calibrationDir, 'calibration.json')
      const calsPath = path.join(req.calibrationDir, 'calibrations.json')
      const stamp = `${process.pid}-${Date.now()}`
      const calTmpPath = `${calPath}.tmp-${stamp}`
      const calsTmpPath = `${calsPath}.tmp-${stamp}`

      const prevCalBackup = fs.existsSync(calPath)
        ? await fs.promises.readFile(calPath, 'utf8')
        : null
      const prevCalsBackup = fs.existsSync(calsPath)
        ? await fs.promises.readFile(calsPath, 'utf8')
        : null

      try {
        await fs.promises.writeFile(calTmpPath, resp.body, 'utf8')
        if (calibrationsBody !== undefined) {
          await fs.promises.writeFile(calsTmpPath, calibrationsBody, 'utf8')
        }

        await fs.promises.rename(calTmpPath, calPath)
        if (calibrationsBody !== undefined) {
          await fs.promises.rename(calsTmpPath, calsPath)
        }

        const digestResult = await computeDirectoryReadyDigest(req.calibrationDir)
        await writeReadyMarker(req.calibrationDir, {
          resourceId: DECISION_CALIBRATION_SUBRESOURCE_ID,
          sharedSubDir: DECISION_CALIBRATION_SUBRESOURCE_ID,
          digestResult,
          modelAssetHash: req.modelAssetHash,
          calibrationSha256: actualHash
        })
      } catch (commitErr) {
        // 任一落盘或 .ready.json 提交失败，回滚磁盘上的旧校准文件
        await fs.promises.rm(calTmpPath, { force: true }).catch(() => {})
        await fs.promises.rm(calsTmpPath, { force: true }).catch(() => {})
        if (prevCalBackup !== null) {
          await fs.promises.writeFile(calPath, prevCalBackup, 'utf8').catch(() => {})
        }
        if (prevCalsBackup !== null) {
          await fs.promises.writeFile(calsPath, prevCalsBackup, 'utf8').catch(() => {})
        }
        throw commitErr
      }

      this.lastVerifiedByModelHash.set(req.modelAssetHash, {
        modelAssetHash: req.modelAssetHash,
        calibrationSha256: actualHash,
        ...(actualCalibrationsHash !== undefined
          ? { calibrationsSha256: actualCalibrationsHash }
          : {}),
        content: resp.body,
        ...(calibrationsBody !== undefined ? { calibrationsContent: calibrationsBody } : {})
      })
      this.circuitBrokenModels.delete(req.modelAssetHash)

      // 原子切换校准版本 + 失效 LRU（无多桶时保持 2 参调用兼容老调用方）
      if (actualCalibrationsHash !== undefined) {
        await req.onAtomicActivate(actualHash, resp.body, actualCalibrationsHash, calibrationsBody)
      } else {
        await req.onAtomicActivate(actualHash, resp.body)
      }

      return {
        status: 'updated',
        activeCalibrationHash: actualHash,
        activeCalibrationsHash: actualCalibrationsHash ?? null,
        attempts
      }
    } catch (err: any) {
      return this.fallbackOrBreak(req, attempts, err?.message || 'calibration_hot_update_error')
    }
  }

  private async fallbackOrBreak(
    req: CalibrationHotUpdateRequest,
    attempts: number,
    reason: string
  ): Promise<CalibrationHotUpdateResult> {
    const canFallback = req.allowFallback !== false
    const previous = this.lastVerifiedByModelHash.get(req.modelAssetHash)
    if (canFallback && previous && previous.modelAssetHash === req.modelAssetHash) {
      logger.warn(
        LogCategory.SYSTEM,
        `[DecisionPlugin] 校准热更失败 (${reason})，回退同 model_asset_hash 上一版校准件: ${previous.calibrationSha256}`
      )
      if (previous.calibrationsSha256 !== undefined) {
        await req.onAtomicActivate(
          previous.calibrationSha256,
          previous.content,
          previous.calibrationsSha256,
          previous.calibrationsContent
        )
      } else {
        await req.onAtomicActivate(previous.calibrationSha256, previous.content)
      }
      return {
        status: 'fallback_previous',
        activeCalibrationHash: previous.calibrationSha256,
        activeCalibrationsHash: previous.calibrationsSha256 ?? null,
        attempts,
        reason
      }
    }
    this.circuitBrokenModels.add(req.modelAssetHash)
    logger.warn(
      LogCategory.SYSTEM,
      `[DecisionPlugin] 校准热更失败且无可用回退 (${reason})，进入熔断禁用态`
    )
    return {
      status: 'circuit_broken',
      activeCalibrationHash: null,
      activeCalibrationsHash: null,
      attempts,
      reason
    }
  }
}

/** 验证独立校准目录 .ready.json 与主权重目录解耦且未损坏 */
export async function readDecisionReadyMarker(dirPath: string) {
  return readReadyMarker(dirPath)
}

export function hasDecisionReadyMarkerFile(dirPath: string): boolean {
  return fs.existsSync(path.join(dirPath, READY_MARKER_FILENAME))
}

// ============================================================================
// 安全卸载 / 关开关 / 变体切换链路
// ============================================================================

export interface UnloadDecisionModelOptions {
  /** 1. 取消在途异步决策任务 */
  cancelInFlightTasks?: () => Promise<void> | void
  /** 2. 调用 apps/omni POST /api/v1/decision/unload 释放 ORT 句柄 */
  requestOmniUnload?: (signal: AbortSignal) => Promise<boolean>
  /** 超时毫秒数，默认 3000ms */
  unloadTimeoutMs?: number
  /** 3. 清空进程内决策 LRU 缓存 */
  clearLruCache?: () => Promise<void> | void
  /** 4. 卸载时物理删除目标目录（返回 false 表示 EBUSY/句柄占用） */
  targetDirsToDelete?: string[]
  safeDeleteWithTombstone?: (dirPath: string) => Promise<boolean>
  /** 句柄占用或 unload 超时的最终兜底：停止 Omni 进程 */
  stopOmniProcessForUninstall?: () => Promise<boolean>
}

export interface UnloadDecisionModelResult {
  unloadedViaApi: boolean
  omniStoppedFallback: boolean
  deletedDirs: string[]
  pendingDeleteDirs: string[]
  timedOut: boolean
}

export async function unloadDecisionModelSafely(
  options: UnloadDecisionModelOptions
): Promise<UnloadDecisionModelResult> {
  // 1. 取消在途异步决策任务
  await options.cancelInFlightTasks?.()

  // 2. 调用 POST /api/v1/decision/unload（带超时）
  const timeoutMs = options.unloadTimeoutMs ?? 3000
  let unloadedViaApi = false
  let timedOut = false

  if (options.requestOmniUnload) {
    const controller = new AbortController()
    let timer: NodeJS.Timeout | undefined
    try {
      const timeoutPromise = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        options
          .requestOmniUnload(controller.signal)
          .then(ok => (ok ? ('ok' as const) : ('fail' as const))),
        timeoutPromise
      ])
      if (outcome === 'ok') {
        unloadedViaApi = true
      } else if (outcome === 'timeout') {
        timedOut = true
        logger.warn(
          LogCategory.SYSTEM,
          `[DecisionPlugin] ${DECISION_UNLOAD_ENDPOINT} 超时 (${timeoutMs}ms)，准备走兜底释放`
        )
      }
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[DecisionPlugin] ${DECISION_UNLOAD_ENDPOINT} 调用异常，准备走兜底释放:`,
        err
      )
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // 3. 清空进程内 LRU 缓存
  await options.clearLruCache?.()

  // 4. 若是卸载：尝试原子删除；若 unload 超时或删除遇 EBUSY，走 stopOmniProcessForUninstall / pending_delete 兜底
  const deletedDirs: string[] = []
  const pendingDeleteDirs: string[] = []
  let omniStoppedFallback = false

  const targetDirs = options.targetDirsToDelete ?? []
  if (targetDirs.length > 0) {
    if (!unloadedViaApi && options.stopOmniProcessForUninstall) {
      omniStoppedFallback = await options.stopOmniProcessForUninstall()
    }

    const delFn = options.safeDeleteWithTombstone
    if (delFn) {
      for (const dir of targetDirs) {
        try {
          const ok = await delFn(dir)
          if (ok) {
            deletedDirs.push(dir)
          } else {
            pendingDeleteDirs.push(dir)
          }
        } catch {
          pendingDeleteDirs.push(dir)
        }
      }
    }
  }

  return {
    unloadedViaApi,
    omniStoppedFallback,
    deletedDirs,
    pendingDeleteDirs,
    timedOut
  }
}

/** 切换 selected_variant 等价于更换 model_asset_hash：同步触发校准重校验与 LRU 清空 */
export async function handleDecisionVariantSwitch(options: {
  nextVariant: DecisionQuantVariant
  clearLruCache: () => Promise<void> | void
  revalidateCalibration: (nextResourceId: string) => Promise<void> | void
  arch?: string
}): Promise<{ nextResourceId: string }> {
  const nextResourceId = resolveDecisionResourceIdForVariant(options.nextVariant, options.arch)
  await options.clearLruCache()
  await options.revalidateCalibration(nextResourceId)
  return { nextResourceId }
}
