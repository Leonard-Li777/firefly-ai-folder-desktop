/**
 * OmniService 拓扑变更、优雅停止与视觉资产重载逻辑
 */
import { ChildProcess, spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { normalizeVaultSlotId } from '../../resource-arbiter/adapters/live-adapters'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { existsAsync, statOrNull } from '../../../infra/fs'
import { Agent as UndiciAgent, Dispatcher } from 'undici'
import {
  ResourceLocator,
  logger,
  LogCategory,
  APP_PORTS,
  findAvailablePort,
  isPathEqual,
  PluginPathResolver,
  resolveActiveModelPaths,
  BUILTIN_PLUGIN_CATALOG_META,
  BuiltinSharedResourceId,
  CHILD_MODEL_ENV_KEYS_TO_PURGE,
  ServiceDiscoveryFile,
  ServiceDiscoveryFileV1,
  readReadyMarkerSync,
  isPidAlive,
  killProcessTree,
  SSE_CONNECT_TIMEOUT_MS,
  SSE_READ_WATCHDOG_MS,
  DORMANT_MAX_ATTEMPTS,
  ConnectedTargetIdentity,
  readWithWatchdog,
  sleepCancellable,
  SseWatchdogTimeoutError,
  isTestEnvironment
} from '@firefly/shared'
import { MagikaFileCategory } from '@firefly/types'
import { resolveAnalysisTimeoutBudget } from '../analysis-timeout-policy'
import {
  isConnectionRefusedError,
  isTransientStatusFetchError,
  isTransientStatusHttpCode,
  shouldForceKillBeforeRespawn,
  shouldTriggerRestartOnFetchError,
  STATUS_VERIFY_BACKOFF_MS,
  STATUS_VERIFY_MAX_ATTEMPTS,
  STATUS_VERIFY_TIMEOUT_MS
} from './mount-verify-classify'
import { isLocalDevRuntime } from '../../../main/worktree-env'
import { OmniInstanceLock, OmniTokenManager } from '../omni-security'
import { OmniPerceptionHttpError, type VisualVocabStatusTelemetry } from './types'
import type { AssetsReloadResult } from '../visual-vocab-txn'
import type {
  OmniRuntimeStatus,
  OmniBenchmarkResponse,
  PerceptionSlotResult,
  OmniExtractionResponse,
  OmniGeoReversePoint,
  OmniGeoReverseItem,
  OmniGeoReverseResponse,
  OmniPerceptionOptions,
  OmniExtractOptions,
  OmniPerceptionBenchmarkResponse,
  OmniTagChainItem,
  OmniResolveParentRequest,
  OmniResolveParentResponse,
  OmniRamTagItem,
  BinaryAnalysisInfo,
  OmniPerceptionResponse,
  OmniVideoChunkItem,
  OmniAudioTranscribeResponse,
  OmniAudioConvertResponse,
  OmniVisionTagsResponse,
  OmniVisionInspectResponse,
  OmniFsAdsResponse,
  OmniIndexedDocument,
  OmniIndexResponse,
  OmniFusedResult,
  OmniHybridSearchResponse,
  ClusteringMode,
  OmniClusterDocument,
  OmniClusterGroup,
  OmniClusterTreeResult,
  OmniClusterResponse,
  OmniHowNetSlot,
  OmniHowNetDescribeResult,
  OmniExtractedEntity,
  OmniStructuredSummary,
  OmniDocumentChunk,
  OmniTextAnalysisResult,
  InspectControlledTagItem,
  InspectControlledTagResult,
  InspectControlledTagsResponse
} from './types'
import { broadcastOmniStatus } from './helpers'
import {
  OmniStatusEvent,
  FireflyReadyFrame,
  parseOmniStatusEvent,
  parseFireflyReadyLine,
  verifyOmniSameOrigin
} from './omni-status-contract'
import {
  buildCoverUrl,
  buildExtractRequestBody,
  buildPerceiveRequestBody
} from './request-serialization'
import {
  classifyOmniCrash,
  computeNextDmlCrashMarker,
  serializeDmlCrashMarker,
  shouldForceCpuFromMarker
} from './ort-dml-crash-guard'
import {
  ServeContractCache,
  buildServeContractMismatchDetail,
  probeServeContract
} from './omni-binary-contract'
import { omniRestartDetailed } from './omni-service-restart'
import {
  OmniService,
  type VerifyInstanceResult,
  type OmniFetchOptions,
  type OmniFetchKind,
  type LaunchContext
} from './omni-service'

/**
 * 独立视觉资产热重载入口（POST /api/v1/assets/reload），与 /api/v1/taxonomy/reload-policies 物理隔离
 */
export async function omniLauncherReloadVisualAssets(
  host: any,
  langOpt?: string
): Promise<AssetsReloadResult> {
  try {
    const lang =
      (typeof langOpt === 'string' && langOpt.trim()) ||
      host.getConfigValue('DEFAULT_LANGUAGE') ||
      ''
    const qs = lang.trim() ? `?lang=${encodeURIComponent(lang.trim())}` : ''
    const res = await host.omniFetch(`${host.baseUrl}/api/v1/assets/reload${qs}`, {
      kind: 'call',
      method: 'POST',
      timeoutMs: 15_000,
      internal: true
    })
    const json = (await res.json().catch(() => null)) as Record<string, any> | null
    if (!res.ok || json?.success === false) {
      const errMsg =
        (typeof json?.error?.message === 'string' && json.error.message) || `HTTP ${res.status}`
      return { success: false, error: errMsg }
    }
    const tagger = json?.assets?.tagger as
      | {
          status?: string
          activeStatus?: string
          activeEncoderId?: number
          byEncoder?: Record<string, any>
        }
      | undefined
    const activeEncoderId =
      typeof tagger?.activeEncoderId === 'number' ? tagger.activeEncoderId : undefined
    const resolvedActiveStatus =
      tagger?.activeStatus ??
      (activeEncoderId !== undefined
        ? tagger?.byEncoder?.[String(activeEncoderId)]?.status
        : undefined) ??
      tagger?.status
    if (resolvedActiveStatus === 'ok') {
      host.visualTaggerAvailable = true
    }

    const recoveredIds = new Set<number>()
    if (tagger?.byEncoder && typeof tagger.byEncoder === 'object') {
      for (const [k, slot] of Object.entries(tagger.byEncoder)) {
        if (slot?.status === 'ok') {
          const id = typeof slot?.encoderId === 'number' ? slot.encoderId : Number(k)
          if (Number.isInteger(id) && id > 0) {
            recoveredIds.add(id)
          }
        }
      }
    }
    if (resolvedActiveStatus === 'ok' && activeEncoderId !== undefined) {
      recoveredIds.add(activeEncoderId)
    }
    for (const encId of recoveredIds) {
      host.notifyVisualTaggerRecovered(encId)
    }

    return {
      success: true,
      activeStatus: resolvedActiveStatus,
      byEncoder: tagger?.byEncoder
    }
  } catch (err: any) {
    return { success: false, error: err?.message || String(err) }
  }
}

/**
 * 双向核验 /api/v1/engine/status 中的 mountManifest 与 visualVocab / mobileClipVocab
 */
export async function omniLauncherVerifyMountManifestStatus(
  host: any,
  expected?: {
    manifestPath: string | null
    sharedDir: string | null
    expectedResourceIds: string[]
    strict: boolean
  }
): Promise<{
  ok: boolean
  error?: string
  /** true 表示失败源于超时/网络等瞬时故障（重试耗尽），不代表挂载清单不一致 */
  transient?: boolean
  statusData?: Record<string, any>
  visualVocabStatus?: string
  visualVocab?: VisualVocabStatusTelemetry
}> {
  return host.verifyMountManifestStatusAttempt(expected, 1)
}

/**
 * 单次核验实现；瞬时故障（超时/网络/5xx/半截响应）按预算重试，
 * 确定性不一致立即返回，避免把忙碌引擎误判为清单错误。
 */
export async function omniLauncherVerifyMountManifestStatusAttempt(
  host: any,
  expected:
    | {
        manifestPath: string | null
        sharedDir: string | null
        expectedResourceIds: string[]
        strict: boolean
      }
    | undefined,
  attempt: number
): Promise<{
  ok: boolean
  error?: string
  transient?: boolean
  statusData?: Record<string, any>
  visualVocabStatus?: string
  visualVocab?: VisualVocabStatusTelemetry
}> {
  const target = expected ?? host.lastExpectedMounts
  try {
    const lang = (host.getConfigValue('DEFAULT_LANGUAGE') || '').trim()
    const qs = lang ? `?lang=${encodeURIComponent(lang)}` : ''
    const res = await host.omniFetch(`${host.baseUrl}/api/v1/engine/status${qs}`, {
      kind: 'probe',
      timeoutMs: STATUS_VERIFY_TIMEOUT_MS,
      internal: true
    })
    if (!res.ok) {
      const transient = isTransientStatusHttpCode(res.status)
      if (transient && attempt < STATUS_VERIFY_MAX_ATTEMPTS) {
        await host.sleepStatusVerifyBackoff(attempt)
        return host.verifyMountManifestStatusAttempt(expected, attempt + 1)
      }
      return {
        ok: false,
        transient,
        error: `/api/v1/engine/status 响应异常: HTTP ${res.status}`
      }
    }
    const data = (await res.json()) as Record<string, any>
    const mm = data?.mountManifest

    if (target?.manifestPath) {
      if (!mm || typeof mm !== 'object') {
        return { ok: false, error: 'Omni 未返回 mountManifest 遥测对象', statusData: data }
      }
      if (mm.strict !== true || mm.mode !== 'manifest_single_track') {
        return {
          ok: false,
          error: `Omni 未以单轨 strict 清单模式运行 (mode=${mm.mode}, strict=${mm.strict}, error=${mm.error || 'none'})`,
          statusData: data
        }
      }
      if (mm.manifestPath && !isPathEqual(mm.manifestPath, target.manifestPath)) {
        return {
          ok: false,
          error: `Omni 挂载清单路径不一致: expected=${target.manifestPath}, actual=${mm.manifestPath}`,
          statusData: data
        }
      }
      if (mm.error) {
        return { ok: false, error: `Omni 挂载清单校验报错: ${mm.error}`, statusData: data }
      }

      // 将 /api/v1/engine/status 的 mountManifest / visualVocab 遥测分级写回兼容状态（v1.9 §2.3 & §3.4）
      try {
        const { modularResourceService } = await import('../modular-resource-service-core')
        await modularResourceService.applyEngineStatusCompatWriteback({
          mountManifest: {
            mountedResources: Array.isArray(mm.activeResourceIds) ? mm.activeResourceIds : [],
            rejectedMounts: Array.isArray(mm.rejectedMounts) ? mm.rejectedMounts : []
          },
          visualVocab: data?.visualVocab
        })
      } catch (wbErr) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] 运行期兼容遥测写回异常（忽略）:', wbErr)
      }

      const actualActiveSet = new Set<string>(
        Array.isArray(mm.activeResourceIds) ? mm.activeResourceIds : []
      )
      const rejectedList = Array.isArray(mm.rejectedMounts) ? mm.rejectedMounts : []
      for (const reqId of target.expectedResourceIds) {
        const rej = rejectedList.find((r: any) => r?.resourceId === reqId)
        if (rej) {
          return {
            ok: false,
            error: `资源 ${reqId} 被 Rust 运行时门禁拒绝: ${rej.reason || '未知原因'}`,
            statusData: data
          }
        }
        if (!actualActiveSet.has(reqId)) {
          return {
            ok: false,
            error: `预期激活资源 ${reqId} 未出现在 Omni activeResourceIds 中`,
            statusData: data
          }
        }
      }

      const visualVocab = data?.visualVocab as VisualVocabStatusTelemetry | undefined
      const visualVocabStatus =
        typeof visualVocab?.activeStatus === 'string' ? visualVocab.activeStatus : undefined
      return {
        ok: true,
        statusData: data,
        visualVocabStatus,
        visualVocab
      }
    }

    const visualVocabEarly = data?.visualVocab as VisualVocabStatusTelemetry | undefined
    const visualVocabStatusEarly =
      typeof visualVocabEarly?.activeStatus === 'string' ? visualVocabEarly.activeStatus : undefined
    return {
      ok: true,
      statusData: data,
      visualVocabStatus: visualVocabStatusEarly,
      visualVocab: visualVocabEarly
    }
  } catch (err: any) {
    // 半截响应导致的 JSON 解析失败同样属于瞬时故障，应重试而非判死。
    const transient = isTransientStatusFetchError(err) || err?.name === 'SyntaxError'
    if (transient && attempt < STATUS_VERIFY_MAX_ATTEMPTS) {
      await host.sleepStatusVerifyBackoff(attempt)
      return host.verifyMountManifestStatusAttempt(expected, attempt + 1)
    }
    return {
      ok: false,
      transient,
      error: `查询 /api/v1/engine/status 异常: ${err?.message || String(err)}`
    }
  }
}

const HOT_SWAP_WRITE_QUIESCE_MAX_MS = 1500
const NEVER_TOPOLOGY_EVICT_SLOTS = new Set(['decision_student_cpu', 'vision_gemma_aux'])

/**
 * 全量受管插件资源 `resource_id -> OmniSessionVault slot_id[]` 权威映射表。
 * - `perception_nsfw` 包含 `nsfw-mobilenetv2 -> vision_nsfw` 与 `nsfw-l3 -> text_nsfw_l3`；
 * - 决策核心与常驻伴随头（`decision_student_cpu` / `vision_gemma_aux`）由 `NEVER_TOPOLOGY_EVICT_SLOTS`
 *   在 `computeHotSwapAllowedSlotIds` 中强制排除，绝不纳入拓扑特权卸载白名单。
 */
export const RESOURCE_ID_TO_VAULT_SLOTS: Readonly<Record<string, readonly string[]>> = {
  'bekko-a8m': ['text_bekko'],
  'chinese-clip': ['vision_clip_zh', 'text_clip_zh'],
  'mobile-clip': ['vision_clip_en', 'text_clip_en'],
  'embeddinggemma-2-onnx': ['gemma_text', 'gemma_vision', 'gemma_multimodal_text'],
  'pocket-cpu-int8-onnx': ['llm_pocket_cpu'],
  'nsfw-mobilenetv2': ['vision_nsfw'],
  'nsfw-l3': ['text_nsfw_l3'],
  'sensevoice-onnx': ['audio_asr'],
  'moss-tts': ['audio_moss_tts'],
  'm5-tts': ['audio_m5_tts'],
  'decision-model-cpu-onnx-avx2': ['decision_student_cpu'],
  'decision-model-cpu-onnx-vnni': ['decision_student_cpu'],
  'decision-model-cpu-onnx-arm64': ['decision_student_cpu'],
  'decision-calibration-cpu-onnx': ['decision_student_cpu']
}

export interface MountManifestEntryLike {
  dir?: string
  envValue?: string
  assetDigest?: string
}

/**
 * 将 `ActiveMountsManifest.mounts` 映射为规范化 `HotSwapSlotEntry[]`，供五步原子热切槽差分使用。
 */
export function buildHotSwapSlotsFromMounts(
  mounts: Record<string, MountManifestEntryLike> | null | undefined
): HotSwapSlotEntry[] {
  if (!mounts || typeof mounts !== 'object') return []
  const bySlot = new Map<string, HotSwapSlotEntry>()
  for (const [resourceId, entry] of Object.entries(mounts)) {
    const slotIds = RESOURCE_ID_TO_VAULT_SLOTS[resourceId]
    if (!slotIds || !entry) continue
    const resolvedPath = String(entry.dir ?? entry.envValue ?? '')
    for (const rawSlotId of slotIds) {
      const slotId = normalizeVaultSlotId(rawSlotId)
      if (!slotId || bySlot.has(slotId)) continue
      bySlot.set(slotId, {
        slotId,
        resolvedPath,
        ...(typeof entry.assetDigest === 'string' && entry.assetDigest
          ? { assetDigest: entry.assetDigest }
          : {})
      })
    }
  }
  return Array.from(bySlot.values())
}

/**
 * 直接对比新旧 `ActiveMountsManifest.mounts` 产出五步原子热切槽特权卸载白名单 `allowed_slot_ids`。
 */
export function computeHotSwapAllowedSlotIdsFromMounts(
  oldMounts: Record<string, MountManifestEntryLike> | null | undefined,
  newMounts: Record<string, MountManifestEntryLike> | null | undefined
): string[] {
  return computeHotSwapAllowedSlotIds(
    buildHotSwapSlotsFromMounts(oldMounts),
    buildHotSwapSlotsFromMounts(newMounts)
  ).filter(id => !NEVER_TOPOLOGY_EVICT_SLOTS.has(id))
}

export interface HotSwapSlotEntry {
  slotId: string
  resolvedPath: string
  assetDigest?: string
}

export interface HotSwapManifestSnapshot {
  rawJson: string
  slots: HotSwapSlotEntry[]
  sharedDir?: string
  storageRoot?: string
  listenAddr?: string
  embeddingProfile?: string
}

export interface HotSwapTopologyOptions {
  oldSnapshot: HotSwapManifestSnapshot
  candidateSnapshot: HotSwapManifestSnapshot
  expectedResourceIds?: string[]
  rollbackDepth?: number
  writeQuiesceMs?: number
}

export interface HotSwapTopologyResult {
  ok: boolean
  hotSwapped: boolean
  pidPreserved: boolean
  evictedSlots: string[]
  controlPlaneMs: number
  totalMs: number
  rolledBack?: boolean
  fallbackReason?: string
  error?: string
}

/**
 * 按 `(slot_id, resolved_path / asset_digest)` 差分生成拓扑特权卸载白名单，
 * 自动过滤永不卸载的核心常驻槽位（decision_student_cpu / vision_gemma_aux）。
 */
export function computeHotSwapAllowedSlotIds(
  oldSlots: HotSwapSlotEntry[],
  newSlots: HotSwapSlotEntry[]
): string[] {
  const oldMap = new Map<string, string>()
  for (const s of oldSlots) {
    oldMap.set(normalizeVaultSlotId(s.slotId), `${s.resolvedPath}::${s.assetDigest ?? ''}`)
  }
  const newMap = new Map<string, string>()
  for (const s of newSlots) {
    newMap.set(normalizeVaultSlotId(s.slotId), `${s.resolvedPath}::${s.assetDigest ?? ''}`)
  }

  const changed = new Set<string>()
  for (const [slotId, sig] of oldMap.entries()) {
    if (newMap.get(slotId) !== sig) {
      changed.add(slotId)
    }
  }
  for (const [slotId, sig] of newMap.entries()) {
    if (oldMap.get(slotId) !== sig) {
      changed.add(slotId)
    }
  }

  return Array.from(changed).filter(id => !NEVER_TOPOLOGY_EVICT_SLOTS.has(id))
}

function atomicWriteFileSync(filePath: string, content: string): void {
  const tmpPath = `${filePath}.hotswap.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, content, 'utf-8')
  let lastErr: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath)
      return
    } catch (err: any) {
      lastErr = err
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
        try {
          fs.unlinkSync(tmpPath)
        } catch {
          // ignore cleanup error
        }
        throw err
      }
      // Windows 杀软/句柄瞬时占用时短暂自旋重试
      const until = Date.now() + 25 * (attempt + 1)
      while (Date.now() < until) {
        // busy wait <= 75ms
      }
    }
  }
  try {
    fs.unlinkSync(tmpPath)
  } catch {
    // ignore cleanup error
  }
  throw lastErr
}

/**
 * 免重启五步原子热切槽（锁定 sharedDir / 存储根 / 监听地址未变）：
 * ① 递增 backgroundRevision + 开受影响 embedding_profile 写入静默窗 (<= 1500ms) + 原地原子覆写 manifest；
 * ② 按差分生成 allowed_slot_ids 走拓扑特权卸载；
 * ③ POST /api/config；
 * ④ POST /api/v1/assets/reload；
 * ⑤ verifyMountManifestStatusAttempt + slot.epoch >= targetEpoch & 无 Loading 残留核验；
 * 任一步异常原子回滚旧代（rollbackDepth <= 1），否则退回 omniRestartDetailed。
 */
export async function omniLauncherHotSwapTopology(
  host: any,
  opts: HotSwapTopologyOptions
): Promise<HotSwapTopologyResult> {
  const t0 = Date.now()
  const rollbackDepth = opts.rollbackDepth ?? 0
  const manifestPath: string | null = host?.currentMountManifestPath ?? null
  if (!manifestPath) {
    return {
      ok: false,
      hotSwapped: false,
      pidPreserved: false,
      evictedSlots: [],
      controlPlaneMs: 0,
      totalMs: Date.now() - t0,
      fallbackReason: 'missing_manifest_path'
    }
  }

  // 锁定前置条件：sharedDir / 存储根 / 监听地址未变
  if (
    (opts.oldSnapshot.sharedDir &&
      opts.candidateSnapshot.sharedDir &&
      !isPathEqual(opts.oldSnapshot.sharedDir, opts.candidateSnapshot.sharedDir)) ||
    (opts.oldSnapshot.storageRoot &&
      opts.candidateSnapshot.storageRoot &&
      !isPathEqual(opts.oldSnapshot.storageRoot, opts.candidateSnapshot.storageRoot)) ||
    (opts.oldSnapshot.listenAddr &&
      opts.candidateSnapshot.listenAddr &&
      opts.oldSnapshot.listenAddr !== opts.candidateSnapshot.listenAddr)
  ) {
    return {
      ok: false,
      hotSwapped: false,
      pidPreserved: false,
      evictedSlots: [],
      controlPlaneMs: 0,
      totalMs: Date.now() - t0,
      fallbackReason: 'root_or_addr_changed'
    }
  }

  const allowedSlotIds = computeHotSwapAllowedSlotIds(
    opts.oldSnapshot.slots,
    opts.candidateSnapshot.slots
  )

  // Step 1: 递增 backgroundRevision、开启写入静默窗（<= 1500ms）、原地原子覆写 manifest
  const quiesceMs = Math.min(
    HOT_SWAP_WRITE_QUIESCE_MAX_MS,
    Math.max(0, opts.writeQuiesceMs ?? 1500)
  )
  const profileChanged =
    opts.oldSnapshot.embeddingProfile !== opts.candidateSnapshot.embeddingProfile
  try {
    if (typeof host.bumpBackgroundRevision === 'function') {
      host.bumpBackgroundRevision('topology_hot_swap')
    }
    if (profileChanged && typeof host.quiesceEmbeddingWrites === 'function') {
      await host.quiesceEmbeddingWrites({
        oldProfile: opts.oldSnapshot.embeddingProfile,
        targetProfile: opts.candidateSnapshot.embeddingProfile,
        timeoutMs: quiesceMs,
        staleErrorCode: 'EMBEDDING_PROFILE_STALE'
      })
    }
    atomicWriteFileSync(manifestPath, opts.candidateSnapshot.rawJson)
  } catch (step1Err: any) {
    return {
      ok: false,
      hotSwapped: false,
      pidPreserved: false,
      evictedSlots: [],
      controlPlaneMs: 0,
      totalMs: Date.now() - t0,
      error: `热切槽 Step1 失败: ${step1Err?.message || String(step1Err)}`
    }
  }

  const tControl = Date.now()
  const evictedSlots: string[] = []
  const targetEpochs = new Map<string, number>()

  const rollbackToOld = async (reason: string): Promise<HotSwapTopologyResult> => {
    let rolledBack = false
    if (rollbackDepth < 1) {
      try {
        atomicWriteFileSync(manifestPath, opts.oldSnapshot.rawJson)
        if (opts.oldSnapshot.embeddingProfile) {
          await host.omniFetch(`${host.baseUrl}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ embedding_profile: opts.oldSnapshot.embeddingProfile }),
            timeoutMs: 3000,
            internal: true
          })
        }
        await host.omniFetch(`${host.baseUrl}/api/v1/assets/reload`, {
          method: 'POST',
          timeoutMs: 5000,
          internal: true
        })
        rolledBack = true
      } catch (rbErr) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] 热切槽原地回滚失败，将退回进程重启:', rbErr)
      }
    }
    return {
      ok: false,
      hotSwapped: false,
      pidPreserved: false,
      evictedSlots,
      controlPlaneMs: Date.now() - tControl,
      totalMs: Date.now() - t0,
      rolledBack,
      fallbackReason: reason,
      error: reason
    }
  }

  try {
    // 采样卸载前 epoch，供 Step 2 幂等 expected_epoch 与 Step 5 校验 slot.epoch >= targetEpoch
    const preEpochs = new Map<string, number>()
    const preMemRes = await host.omniFetch(`${host.baseUrl}/v1/runtime/memory`, {
      kind: 'probe',
      timeoutMs: 2500,
      internal: true
    })
    if (preMemRes.ok) {
      const preMem = (await preMemRes.json()) as {
        slots?: Array<{ slot_id?: string; epoch?: number; state?: string }>
      }
      for (const s of preMem.slots ?? []) {
        if (s.slot_id) {
          const normId = normalizeVaultSlotId(s.slot_id)
          if (allowedSlotIds.includes(normId)) {
            const baseEpoch = typeof s.epoch === 'number' ? s.epoch : 0
            preEpochs.set(normId, baseEpoch)
            targetEpochs.set(normId, s.state === 'ready' ? baseEpoch + 1 : baseEpoch)
          }
        }
      }
    }

    // Step 2: 拓扑特权白名单卸载差分槽位（带 expected_epoch + request_id 幂等契约）
    for (const slotId of allowedSlotIds) {
      const preEpoch = preEpochs.get(slotId) ?? 0
      const evictRes = await host.omniFetch(`${host.baseUrl}/v1/runtime/evict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot_id: slotId,
          expected_epoch: preEpoch,
          request_id: `hotswap-${slotId}-${preEpoch}-${Date.now()}`,
          min_idle_ms: 0,
          force_topology: true,
          allowed_slot_ids: allowedSlotIds
        }),
        timeoutMs: 3000,
        internal: true
      })
      if (!evictRes.ok && evictRes.status !== 404) {
        return await rollbackToOld(`Step2 特权卸载 ${slotId} 失败: HTTP ${evictRes.status}`)
      }
      if (evictRes.ok && typeof evictRes.json === 'function') {
        try {
          const evictPayload = (await evictRes.json()) as { status?: string; reason?: string }
          if (
            evictPayload?.status === 'skipped_busy' ||
            evictPayload?.status === 'epoch_mismatch'
          ) {
            return await rollbackToOld(
              `Step2 特权卸载 ${slotId} 未生效: ${evictPayload.status}${evictPayload.reason ? ` (${evictPayload.reason})` : ''}`
            )
          }
        } catch {
          // 非 JSON 响应忽略
        }
      }
      evictedSlots.push(slotId)
    }

    // Step 3: POST /api/config
    if (opts.candidateSnapshot.embeddingProfile) {
      const cfgRes = await host.omniFetch(`${host.baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embedding_profile: opts.candidateSnapshot.embeddingProfile }),
        timeoutMs: 3000,
        internal: true
      })
      if (!cfgRes.ok) {
        return await rollbackToOld(`Step3 /api/config 失败: HTTP ${cfgRes.status}`)
      }
    }

    // Step 4: POST /api/v1/assets/reload
    const reloadRes = await host.omniFetch(`${host.baseUrl}/api/v1/assets/reload`, {
      method: 'POST',
      timeoutMs: 5000,
      internal: true
    })
    if (!reloadRes.ok) {
      return await rollbackToOld(`Step4 /api/v1/assets/reload 失败: HTTP ${reloadRes.status}`)
    }

    // Step 5: 双向核验 mountManifest 状态 + slot.epoch >= targetEpoch 且无 Loading 残留
    if (typeof host.verifyMountManifestStatusAttempt === 'function') {
      const verifyRes = await host.verifyMountManifestStatusAttempt(
        opts.expectedResourceIds
          ? { manifestPath, expectedResourceIds: opts.expectedResourceIds }
          : undefined,
        1
      )
      if (!verifyRes?.ok) {
        return await rollbackToOld(`Step5 挂载清单核验失败: ${verifyRes?.error || 'unknown'}`)
      }
    }

    const postMemRes = await host.omniFetch(`${host.baseUrl}/v1/runtime/memory`, {
      kind: 'probe',
      timeoutMs: 2500,
      internal: true
    })
    if (postMemRes.ok) {
      const postMem = (await postMemRes.json()) as {
        slots?: Array<{ slot_id?: string; epoch?: number; state?: string }>
      }
      for (const s of postMem.slots ?? []) {
        if (!s.slot_id) continue
        const normId = normalizeVaultSlotId(s.slot_id)
        if (!allowedSlotIds.includes(normId)) continue
        if (s.state === 'loading' || s.state === 'Loading') {
          return await rollbackToOld(`Step5 检测到槽位 ${normId} 仍处于 Loading 残留`)
        }
        const minEpoch = targetEpochs.get(normId) ?? 0
        if (typeof s.epoch === 'number' && s.epoch < minEpoch) {
          return await rollbackToOld(
            `Step5 槽位 ${normId} epoch=${s.epoch} 未达到 targetEpoch=${minEpoch}`
          )
        }
      }
    }

    return {
      ok: true,
      hotSwapped: true,
      pidPreserved: true,
      evictedSlots,
      controlPlaneMs: Date.now() - tControl,
      totalMs: Date.now() - t0
    }
  } catch (err: any) {
    return await rollbackToOld(`热切槽异常: ${err?.message || String(err)}`)
  }
}

/**
 * 基于当前运行中的 `host.currentMountManifestPath` 与 `modularResourceService` 实时挂载快照，
 * 自动推导免重启五步原子热切槽所需的 `HotSwapTopologyOptions`（oldSnapshot + candidateSnapshot + expectedResourceIds）。
 * 若前置条件不满足（无旧清单、根目录不可用、sharedDir 发生变更、或快照不可读取），返回 `null` 退回 `omniRestartDetailed`。
 */
export async function buildHotSwapOptionsFromRuntime(
  host: any
): Promise<HotSwapTopologyOptions | null> {
  const manifestPath: string | null = host?.currentMountManifestPath ?? null
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return null
  }

  let oldRawJson: string
  let oldManifest: {
    version?: number
    pid?: number
    sharedDir?: string
    strict?: boolean
    mounts?: Record<string, { dir?: string; envValue?: string; [k: string]: unknown }>
  }
  try {
    oldRawJson = fs.readFileSync(manifestPath, 'utf-8')
    oldManifest = JSON.parse(oldRawJson)
    if (
      !oldManifest ||
      typeof oldManifest !== 'object' ||
      !oldManifest.mounts ||
      typeof oldManifest.mounts !== 'object' ||
      Array.isArray(oldManifest.mounts)
    ) {
      return null
    }
  } catch (err) {
    logger.debug(LogCategory.SYSTEM, '[OmniService] 读取当前挂载清单失败，跳过自动热切槽推导:', err)
    return null
  }

  let modularResourceService: any
  try {
    modularResourceService =
      typeof host?.getModularResourceService === 'function'
        ? host.getModularResourceService()
        : (await import('../modular-resource-service')).modularResourceService
  } catch (err) {
    logger.debug(
      LogCategory.SYSTEM,
      '[OmniService] 获取 modularResourceService 失败，跳过自动热切槽推导:',
      err
    )
    return null
  }

  if (!modularResourceService || modularResourceService.isRootUnavailable?.() === true) {
    return null
  }

  const pluginsRoot = modularResourceService.getPluginsRootDir?.() || ''
  const sharedDir = pluginsRoot ? PluginPathResolver.getSharedDirForRoot(pluginsRoot) : ''
  // 旧版 manifest 可能省略 sharedDir，仅在显式提供时强制校验其类型与路径一致性
  if (
    oldManifest.sharedDir != null &&
    (typeof oldManifest.sharedDir !== 'string' ||
      (oldManifest.sharedDir && (!sharedDir || !isPathEqual(oldManifest.sharedDir, sharedDir))))
  ) {
    return null
  }

  const resourceIdToModuleInfo = new Map<string, { moduleId: string; capabilitySlot: string }>()
  for (const mod of modularResourceService.listModules?.() || []) {
    if (mod.install_state !== 'active') continue
    for (const res of mod.resources || []) {
      resourceIdToModuleInfo.set(res.resource_id, {
        moduleId: mod.id,
        capabilitySlot: mod.capability_slot || 'general'
      })
    }
  }

  const mountable = modularResourceService.getMountableResourcesSnapshot?.() || []
  const currentLang = host?.getConfigValue?.('DEFAULT_LANGUAGE') || 'zh-CN'
  const isZh = currentLang.toLowerCase().startsWith('zh')
  const mountsRecord: Record<string, Record<string, unknown>> = {}
  const expectedResourceIds: string[] = []

  for (const item of mountable) {
    const meta =
      item.catalogMeta || BUILTIN_PLUGIN_CATALOG_META[item.resourceId as BuiltinSharedResourceId]
    if (!meta || !item.physicalDir || !fs.existsSync(item.physicalDir)) {
      continue
    }

    if (isZh && item.resourceId === 'mobile-clip') {
      if (mountable.some((m: any) => m.resourceId === 'chinese-clip')) {
        continue
      }
    } else if (!isZh && item.resourceId === 'chinese-clip') {
      if (mountable.some((m: any) => m.resourceId === 'mobile-clip')) {
        continue
      }
    }

    let envValue =
      meta.envVarType === 'file' && meta.envFileRelativePath
        ? path.join(item.physicalDir, meta.envFileRelativePath)
        : item.physicalDir

    const activePaths = resolveActiveModelPaths(item.physicalDir)
    if (activePaths?.activeFile) {
      envValue = path.join(item.physicalDir, activePaths.activeFile)
    }

    if (meta.envVarType === 'file' && !fs.existsSync(envValue)) {
      continue
    }

    const modInfo = resourceIdToModuleInfo.get(item.resourceId) || {
      moduleId: '',
      capabilitySlot: 'general'
    }
    const effectiveVisualVocabMeta = meta.visualVocabMeta
    mountsRecord[item.resourceId] = {
      resourceId: item.resourceId,
      moduleId: modInfo.moduleId,
      capabilitySlot: modInfo.capabilitySlot,
      dir: item.physicalDir,
      envVar: meta.targetEnvVar,
      envValue,
      requiredFileGroups: meta.requiredFileGroups.map((g: string[]) => [...g]),
      minPrimaryFileBytes: meta.minPrimaryFileBytes,
      ...(meta.tower ? { tower: meta.tower } : {}),
      ...(typeof meta.dim === 'number' ? { dim: meta.dim } : {}),
      ...(typeof meta.encoderId === 'number' ? { encoderId: meta.encoderId } : {}),
      ...(meta.vocabMeta ? { vocabMeta: { ...meta.vocabMeta } } : {}),
      ...(effectiveVisualVocabMeta ? { visualVocabMeta: { ...effectiveVisualVocabMeta } } : {}),
      ...(typeof item.assetDigest === 'string' && item.assetDigest
        ? { assetDigest: item.assetDigest }
        : {})
    }
    expectedResourceIds.push(item.resourceId)
  }

  const candidatePayload = {
    version: 1,
    generatedAt: Date.now(),
    pid: typeof oldManifest.pid === 'number' ? oldManifest.pid : process.pid,
    sharedDir: sharedDir || oldManifest.sharedDir || '',
    strict: true,
    mounts: mountsRecord
  }

  return {
    oldSnapshot: {
      rawJson: oldRawJson,
      slots: buildHotSwapSlotsFromMounts(oldManifest.mounts),
      sharedDir: oldManifest.sharedDir || ''
    },
    candidateSnapshot: {
      rawJson: JSON.stringify(candidatePayload, null, 2),
      slots: buildHotSwapSlotsFromMounts(mountsRecord as Record<string, MountManifestEntryLike>),
      sharedDir: candidatePayload.sharedDir
    },
    expectedResourceIds
  }
}

/**
 * 响应插件拓扑变更（激活、切换、卸载、后台修复完成）：
 * 优先走免重启五步原子热切槽；不满足前提或回滚后退回重启 Omni 刷新单轨清单并执行真实能力探活
 */
export async function omniLauncherHandleTopologyChanged(
  host: any,
  opts: {
    moduleId?: string
    reason: string
    restartPolicy: 'restart' | 'ensure-running' | 'none'
    hotSwap?: HotSwapTopologyOptions
  }
): Promise<void> {
  if (!host.managedLifecycleActive || opts.restartPolicy === 'none') {
    return
  }

  let ok = false
  if (opts.restartPolicy === 'ensure-running' && !host.process) {
    const alive = await host.checkHealth().catch(() => false)
    if (alive) {
      ok = true
    } else {
      const seqBeforeStart = host.stopIntentSeq ?? 0
      if (host.shutdownLatched || (host.externalStopCount ?? 0) > 0) {
        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] 拓扑变更 (${opts.reason}, module=${opts.moduleId || 'none'}, policy=${opts.restartPolicy}) 因外部停机/关机中止，跳过回滚`
        )
        return
      }
      ok = await host.start()
      if (
        !ok &&
        (host.shutdownLatched ||
          (host.externalStopCount ?? 0) > 0 ||
          (host.stopIntentSeq ?? 0) !== seqBeforeStart)
      ) {
        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] 拓扑变更 (${opts.reason}, module=${opts.moduleId || 'none'}, policy=${opts.restartPolicy}) 拉起期间被外部停机/关机取消，跳过回滚`
        )
        return
      }
    }
  } else {
    let hotSwapped = false
    if (host.process && host.currentMountManifestPath) {
      try {
        const effectiveHotSwap = opts.hotSwap ?? (await buildHotSwapOptionsFromRuntime(host))
        if (effectiveHotSwap) {
          const hsRes = await omniLauncherHotSwapTopology(host, effectiveHotSwap)
          if (hsRes.ok && hsRes.hotSwapped) {
            hotSwapped = true
            ok = true
            if (effectiveHotSwap.expectedResourceIds) {
              host.lastExpectedMounts = [...effectiveHotSwap.expectedResourceIds]
            }
            logger.info(
              LogCategory.SYSTEM,
              `[OmniService] 免重启五步原子热切槽成功 (controlPlaneMs=${hsRes.controlPlaneMs}, totalMs=${hsRes.totalMs}, evicted=${hsRes.evictedSlots.join(',') || 'none'})`
            )
          } else {
            logger.warn(
              LogCategory.SYSTEM,
              `[OmniService] 热切槽未收敛 (${hsRes.fallbackReason || hsRes.error || 'unknown'})，退回 omniRestartDetailed`
            )
          }
        }
      } catch (hotSwapErr: unknown) {
        const errMsg = hotSwapErr instanceof Error ? hotSwapErr.message : String(hotSwapErr)
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] 热切槽推导或执行异常 (${errMsg})，退回 omniRestartDetailed`
        )
      }
    }
    if (!hotSwapped) {
      const res = await omniRestartDetailed(host)
      if (res.outcome === 'cancelled') {
        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] 拓扑变更 (${opts.reason}, module=${opts.moduleId || 'none'}, policy=${opts.restartPolicy}) 重启被外部停机/关机取消，跳过回滚`
        )
        return
      }
      ok = res.ok
    }
  }

  if (!ok) {
    const detail = host.lastMountValidationError || 'Omni 引擎重启或单轨挂载清单双向校验失败'
    logger.error(
      LogCategory.SYSTEM,
      `[OmniService] 拓扑变更 (${opts.reason}, module=${opts.moduleId || 'none'}, policy=${opts.restartPolicy}) 引擎拉起失败: ${detail}`
    )
    throw new Error(detail)
  }

  // 针对主动切换/激活的独占能力执行实时健康冒烟验证（防止仅进程存活而推理链断链）
  const isActivationCheck = opts.reason === 'module_change' && Boolean(opts.moduleId)
  if (!isActivationCheck || !opts.moduleId) {
    return
  }

  if (opts.moduleId === 'engine_classic_light' || opts.moduleId === 'engine_gemma_unified') {
    const profile = opts.moduleId === 'engine_gemma_unified' ? 'gemma_unified' : 'classic_light'
    const smoke = await host.runSmokeTest({ profile })
    if (!smoke.success) {
      const err = new Error(smoke.error || `向量底座 ${opts.moduleId} 激活冒烟失败`)
      if (smoke.errorCode) {
        ;(err as any).code = smoke.errorCode
      }
      throw err
    }
  } else if (opts.moduleId === 'tts_moss_onnx' || opts.moduleId === 'tts_m5_onnx') {
    const expectedEngine = opts.moduleId === 'tts_m5_onnx' ? 'express-voice-24k' : 'clone-voice-48k'
    const hibernationTargetId = opts.moduleId === 'tts_m5_onnx' ? 'tts-m5-onnx' : 'tts-moss-onnx'

    // 1. 先探活 /api/audio/tts/status 确认挂载路由激活且模型包已安装 (installed)
    const statusDeadline = Date.now() + 5_000
    let lastError = ''
    let installedOrReady = false

    while (Date.now() < statusDeadline) {
      try {
        const statusRes = await host.omniFetch(`${host.baseUrl}/api/audio/tts/status`, {
          kind: 'probe',
          timeoutMs: 2000,
          internal: true
        })
        if (statusRes.ok) {
          const ttsStatus = (await statusRes.json()) as {
            ready?: boolean
            installed?: boolean
            total_voices?: number
            engine?: string
          }
          const engineMatched = ttsStatus.engine === expectedEngine
          const hasCapability =
            ttsStatus.installed === true ||
            ttsStatus.ready === true ||
            (ttsStatus.installed === undefined && (ttsStatus.total_voices ?? 0) > 0)
          if (engineMatched && hasCapability) {
            installedOrReady = true
            break
          }
          lastError = `ready=${Boolean(ttsStatus?.ready)}, installed=${String(ttsStatus?.installed)}, engine=${ttsStatus?.engine || 'none'}`
        } else {
          lastError = `HTTP ${statusRes.status}`
        }
      } catch (err: any) {
        lastError = err?.message || String(err)
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }

    if (!installedOrReady) {
      throw new Error(`TTS 引擎挂载验证未通过 (expected=${expectedEngine}, details: ${lastError})`)
    }

    // 2. 冒烟正式接入统一休眠协调器（懒加载模式下经 withHibernationGate 按需激活会话并确认 ready）
    try {
      const [{ moduleHibernationCoordinator }, { engineBridgeService }] = await Promise.all([
        import('../../hibernation/module-hibernation-coordinator'),
        import('../../engine-bridge')
      ])
      moduleHibernationCoordinator.setOmniLifecycleProvider(host)
      if (!moduleHibernationCoordinator.getEngineBridgeService()) {
        moduleHibernationCoordinator.setEngineBridgeService(engineBridgeService)
      }
      moduleHibernationCoordinator.forceResetExternalHibernated(
        hibernationTargetId,
        host.getGeneration()
      )
      await moduleHibernationCoordinator.withHibernationGate(
        {
          targetId: hibernationTargetId,
          clusterId: 'tts_media',
          livenessSourceKey: 'task_progress'
        },
        async () => {
          const statusRes = await host.omniFetch(`${host.baseUrl}/api/audio/tts/status`, {
            kind: 'probe',
            timeoutMs: 3000,
            internal: true
          })
          if (!statusRes.ok) {
            throw new Error(`HTTP ${statusRes.status}`)
          }
          const ttsStatus = (await statusRes.json()) as {
            ready?: boolean
            engine?: string
          }
          if (!ttsStatus?.ready || ttsStatus.engine !== expectedEngine) {
            throw new Error(
              `ready=${Boolean(ttsStatus?.ready)}, engine=${ttsStatus?.engine || 'none'}`
            )
          }
        }
      )
    } catch (smokeErr: any) {
      throw new Error(
        `TTS 引擎协调器冒烟未通过 (expected=${expectedEngine}, details: ${smokeErr?.message || String(smokeErr)})`
      )
    }
  }
}

/**
 * 两阶段停机协议：同步段先捕获身份并断开 SSE / watcher -> SIGTERM 优雅落盘（<=1.5s）-> taskkill /T /F + SIGKILL -> 按 pid/instanceId 撤销发现文件
 */
export async function omniLauncherStop(host: any, options?: { internal?: boolean }): Promise<void> {
  const isExternal = !options?.internal
  let externalCountTracked = false
  const decExternalStopCount = () => {
    if (!externalCountTracked) return
    externalCountTracked = false
    host.externalStopCount = Math.max(0, (host.externalStopCount ?? 1) - 1)
  }

  // 在复用 stopPromise 之前的最前端同步段登记外部停机意图与引用计数
  if (isExternal) {
    host.stopIntentSeq = (host.stopIntentSeq ?? 0) + 1
    host.externalStopCount = (host.externalStopCount ?? 0) + 1
    externalCountTracked = true
    host.queuedFollowupRestart = false
    if (host.configRestartTimer) {
      clearTimeout(host.configRestartTimer)
      host.configRestartTimer = null
    }
  }

  try {
    // 并发重入合并：若已有停机流程在途，直接复用同一 Promise，防止后发空 stop() 覆盖 stopPromise 并提前复位 isIntentionalStopping
    if (host.stopPromise) {
      const targetStopPromise: Promise<void> = host.stopPromise
      if (isExternal) {
        void targetStopPromise.then(decExternalStopCount, decExternalStopCount)
      }
      return await targetStopPromise
    }

    // 同步段：先局部捕获 childPid 与 lastInstanceId，再清空连接状态并递增代际
    const child = host.process
    const childPid = child?.pid
    const lastInstanceId =
      host.connectedTarget?.instanceId || host.expectedIdentity?.instanceId || undefined

    host.isIntentionalStopping = true
    host.isStarting = false
    if (host.currentLaunchCtx && host.currentLaunchCtx.child === child) {
      host.currentLaunchCtx.intentionalKill = true
    }
    ++host.stopEpoch
    ++host.connectionEpoch
    host.stopController.abort()
    host.unmountDiscoveryWatcher()
    host.eventStreamAbortController?.abort()
    host.reconnectAbortController?.abort()
    host.activeLoopEpoch = null
    host.cachedVersion = null
    host.connectedTarget = null
    host.expectedIdentity = null
    host.lastVerifiedAtMs = 0
    host.unhealthySince = null
    host.lastFailureAt = null
    host.lastStatusEvent = null
    host.visualVocabWarmingPending = false
    host.visualVocabRefreshInFlight = false
    host.visualVocabRefreshQueued = false

    const nextGen = ++host.currentGeneration
    host.emitLifecycleInactive(nextGen)

    if (host.restartTimeout) {
      clearTimeout(host.restartTimeout)
      host.restartTimeout = null
    }
    const manifestToCleanup = host.currentMountManifestPath
    host.currentMountManifestPath = null

    const runAsyncStop = async (): Promise<void> => {
      try {
        if (child) {
          const pid = child.pid
          host.process = null
          try {
            const { processReaper } = require('../../../main/process-reaper')
            processReaper.unregisterChild(pid)
          } catch {}

          const waitChildClose = new Promise<void>(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve()
              return
            }
            const onDone = () => resolve()
            child.once('close', onDone)
            child.once('exit', onDone)
          })

          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM')
            }
          } catch {}

          await Promise.race([
            waitChildClose,
            new Promise<void>(resolve => setTimeout(resolve, 1500))
          ])

          if (child.exitCode === null && child.signalCode === null) {
            host.forceKillProcessTree(child, 'stop_graceful_timeout')
            await Promise.race([
              waitChildClose,
              new Promise<void>(resolve => setTimeout(resolve, 2000))
            ])
          }
        }

        if (childPid) {
          await host.getDiscoveryFile()?.revoke({ pid: childPid, instanceId: lastInstanceId })
        }

        if (host.instanceLock) {
          host.instanceLock.release()
          host.instanceLock = null
        }
        if (host.tokenManager) {
          host.tokenManager.removeToken()
          host.tokenManager = null
        }
        host.unlinkManifestSafe(manifestToCleanup)
        await host.waitForPortReleased(3000)
        // 主动推送"未运行"状态至渲染进程（基础AI引擎 Footer 展示）
        broadcastOmniStatus({ running: false, version: null })
      } finally {
        host.isIntentionalStopping = false
      }
    }

    const p = runAsyncStop()
    host.stopPromise = p
    if (isExternal) {
      void p.then(decExternalStopCount, decExternalStopCount)
    }
    try {
      await p
    } finally {
      if (host.stopPromise === p) {
        host.stopPromise = null
      }
    }
  } finally {
    decExternalStopCount()
  }
}
