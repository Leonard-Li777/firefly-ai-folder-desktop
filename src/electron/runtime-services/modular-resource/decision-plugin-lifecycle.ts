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

export interface CalibrationHotUpdateRequest {
  modelAssetHash: string
  calibrationSha256: string
  calibrationDir: string
  allowFallback?: boolean
  fetchCalibrationJson: () => Promise<{ status: number; body?: string }>
  onAtomicActivate: (activeCalibrationHash: string, calibrationJson: string) => void | Promise<void>
}

export interface CalibrationHotUpdateResult {
  status: 'updated' | 'fallback_previous' | 'circuit_broken'
  activeCalibrationHash: string | null
  attempts: number
  reason?: string
}

interface VerifiedCalibrationRecord {
  modelAssetHash: string
  calibrationSha256: string
  content: string
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

export class DecisionCalibrationHotUpdater {
  private readonly inFlight = new Map<string, Promise<CalibrationHotUpdateResult>>()
  private readonly attemptsByKey = new Map<string, number>()
  private readonly lastVerifiedByModelHash = new Map<string, VerifiedCalibrationRecord>()
  private readonly circuitBrokenModels = new Set<string>()

  public seedVerifiedCalibration(
    modelAssetHash: string,
    calibrationSha256: string,
    content: string
  ): void {
    this.lastVerifiedByModelHash.set(modelAssetHash, {
      modelAssetHash,
      calibrationSha256,
      content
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
    const key = `${req.modelAssetHash}:${req.calibrationSha256}`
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

      // 独立子目录 + 独立 .ready.json 原子提交（严禁碰主权重目录）
      await fs.promises.mkdir(req.calibrationDir, { recursive: true })
      const calPath = path.join(req.calibrationDir, 'calibration.json')
      const tmpPath = `${calPath}.tmp-${process.pid}-${Date.now()}`
      await fs.promises.writeFile(tmpPath, resp.body, 'utf8')
      await fs.promises.rename(tmpPath, calPath)

      const digestResult = await computeDirectoryReadyDigest(req.calibrationDir)
      await writeReadyMarker(req.calibrationDir, {
        resourceId: DECISION_CALIBRATION_SUBRESOURCE_ID,
        sharedSubDir: DECISION_CALIBRATION_SUBRESOURCE_ID,
        digestResult,
        modelAssetHash: req.modelAssetHash,
        calibrationSha256: actualHash
      })

      this.lastVerifiedByModelHash.set(req.modelAssetHash, {
        modelAssetHash: req.modelAssetHash,
        calibrationSha256: actualHash,
        content: resp.body
      })
      this.circuitBrokenModels.delete(req.modelAssetHash)

      // 原子切换校准版本 + 失效 LRU
      await req.onAtomicActivate(actualHash, resp.body)

      return {
        status: 'updated',
        activeCalibrationHash: actualHash,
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
      await req.onAtomicActivate(previous.calibrationSha256, previous.content)
      return {
        status: 'fallback_previous',
        activeCalibrationHash: previous.calibrationSha256,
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
