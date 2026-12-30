/**
 * WeMM 影音深度增强主进程 IPC 处理与推送事件 (Spec v1.10.0 · §3.4 / Ticket 07)
 *
 * 暴露通道：
 * - `av-enhance:get-resolved-config`
 * - `av-enhance:list-pending-videos`
 * - `av-enhance:start`
 * - `av-enhance:pause`
 * - `av-enhance:retry`
 * - `av-enhance:clear-degradation`
 * - `av-enhance:prioritize`
 *
 * 推送事件：
 * - `av-enhance:config-changed`
 * - `av-enhance:vram-recovered`
 *
 * 契约：所有错误返回稳定错误 key（`av_enhance.error.*`），严禁将原始 stack trace 透传给渲染层。
 */

import { app, BrowserWindow } from 'electron'
import {
  extractAnalysisElapsedMs,
  isPathEqual,
  isSubPath,
  logger,
  LogCategory
} from '@firefly/shared'
import type {
  AvEnhanceItem,
  MemoryBudgetSnapshot,
  ResolvedWeMMConfig,
  WeMMExecutionMode,
  WeMMIpcErrorCode,
  WeMMVramProfile
} from '@firefly/types'
import { resolveWeMMBackfillConfig } from '@firefly/core-engine/av-enhance/wemm-config-resolver'
import type { Database } from 'better-sqlite3'
import {
  computeStage3WindowProgress,
  type VideoAvEnhancementDao
} from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import type { WeMMWaveOrchestrator } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import {
  probeTopExternalVramConsumers,
  type VramConsumerInfo
} from '@firefly/core-engine/av-enhance/vram-top-consumers'
import type { WeMMEngineClient } from '@firefly/core-engine/av-enhance/wemm-engine-client'
import type {
  AvEnhanceEntitlementActor,
  WeMMPolicyProvider
} from '../../runtime-services/ai/av-enhance-runtime-bootstrap'
import { registerSafeIpcHandler, type IpcMainLike } from './safe-ipc-handler'
import { setRegisteredAvEnhanceRuntime } from '../../runtime-services/ai/av-enhance-runtime-registry'
import { backfillWorkspaceVideosForAvEnhance } from '../../runtime-services/ai/av-enhance-backfill'
import { idleBackfillCoordinator } from '../../runtime-services/system/idle-backfill-coordinator'
import {
  AvEnhanceSetupService,
  toSetupModuleId,
  type AvEnhanceModuleId,
  type AvEnhanceModuleSetupState,
  type AvEnhanceSetupResult
} from '../../runtime-services/ai/av-enhance-setup-service'
import { moduleHibernationCoordinator } from '../../runtime-services/hibernation/module-hibernation-coordinator'

export const AV_ENHANCE_CHANNELS = {
  GET_RESOLVED_CONFIG: 'av-enhance:get-resolved-config',
  LIST_PENDING_VIDEOS: 'av-enhance:list-pending-videos',
  GET_ACTIVE_PROGRESS: 'av-enhance:get-active-progress',
  START: 'av-enhance:start',
  PAUSE: 'av-enhance:pause',
  RETRY: 'av-enhance:retry',
  CLEAR_DEGRADATION: 'av-enhance:clear-degradation',
  PRIORITIZE: 'av-enhance:prioritize',
  SKIP_WORKSPACE: 'av-enhance:skip-workspace',
  SETUP_GET_STATE: 'av-enhance:setup-get-state',
  SETUP_INSTALL: 'av-enhance:setup-install',
  SETUP_CANCEL: 'av-enhance:setup-cancel',
  SETUP_UNINSTALL: 'av-enhance:setup-uninstall'
} as const

export const AV_ENHANCE_EVENTS = {
  CONFIG_CHANGED: 'av-enhance:config-changed',
  VRAM_RECOVERED: 'av-enhance:vram-recovered',
  SETUP_STATE: 'av-enhance:setup-state'
} as const

export interface AvEnhanceListFilter {
  directoryPrefix?: string
  maxDurationSec?: number
  preferredQueue?: 'stage2' | 'stage3'
  preemptRunning?: boolean
}

export interface AvEnhanceConfigChangedEvent {
  workspaceId: string
  config: ResolvedWeMMConfig
}

export interface AvEnhanceVramRecoveredEvent {
  workspaceId: string
  config: ResolvedWeMMConfig
}

export type AvEnhanceIpcError = {
  ok: false
  code: WeMMIpcErrorCode | 'ERR_NOT_INITIALIZED' | 'ERR_INTERNAL'
  reason?: string
  holdingWorkspaceId?: string
  topVramConsumers?: VramConsumerInfo[]
  message: string
}

export type AvEnhanceGetResolvedConfigResult =
  | { ok: true; config: ResolvedWeMMConfig }
  | AvEnhanceIpcError

export interface AvEnhanceDisplayItem extends AvEnhanceItem {
  /** AI / 用户智能文件名（来自 `files.smart_name`） */
  smartName?: string | null
  /** 物理真实文件名（来自 `workspace_files.name`，缺失时由 `workspace_files.path` 提取 basename） */
  fileName?: string | null
  /** 物理完整路径（来自 `workspace_files.path`） */
  filePath?: string | null
  /** 已记录的总分析耗时（毫秒，来自 `file_contents.analysis_stats`） */
  totalElapsedMs?: number | null
}

export type AvEnhanceListPendingVideosResult =
  | { ok: true; items: AvEnhanceDisplayItem[] }
  | AvEnhanceIpcError

export type AvEnhanceStartResult =
  | { ok: true; jobId: string; mode: WeMMExecutionMode; pendingCount: number }
  | AvEnhanceIpcError

export type AvEnhanceSimpleResult = { ok: true } | AvEnhanceIpcError

export type AvEnhancePrioritizeIpcResult = { ok: true; version: number } | AvEnhanceIpcError

export interface AvEnhanceActiveTask {
  workspaceId: string
  fileFingerprint: string
  fileName: string
  stage: 'stage2' | 'stage3'
  completedChunks: number
  totalChunks: number
  progressPct: number
}

export interface AvEnhanceActiveProgressSnapshot {
  running: boolean
  workspaceId?: string
  /** 当前活跃波次阶段（即便尚处于显存切换/启动准备期、DB 尚无 processing 行时也能准确返回） */
  currentWave?: 'stage2' | 'stage3'
  pendingCount: number
  current: AvEnhanceActiveTask | null
}

export type AvEnhanceGetActiveProgressResult =
  | ({ ok: true } & AvEnhanceActiveProgressSnapshot)
  | AvEnhanceIpcError

export interface AvEnhanceIpcRuntime {
  db?: Database
  dao: VideoAvEnhancementDao
  orchestrator: WeMMWaveOrchestrator
  engineClient?: WeMMEngineClient
  isWeMMWarmResident?: () => boolean
  policyProvider?: WeMMPolicyProvider
  entitlementActor?: AvEnhanceEntitlementActor
  /** 非阻塞 O(1) 单行快照对齐 + 投递异步收敛（严禁在 IPC 同步路径批量改写大表） */
  ensureEntitlementSynced?: (workspaceId?: string) => void
  /** 可选：在 get-resolved-config 遇到引擎未启动连接失败时按需唤醒引擎 */
  wakeEngineForProfile?: () => Promise<boolean>
  /** 可选：根据 `directoryPrefix` 过滤待增强视频列表 */
  filterItemsByDirectoryPrefix?: (
    workspaceId: string,
    items: AvEnhanceItem[],
    directoryPrefix: string
  ) => Promise<AvEnhanceItem[]> | AvEnhanceItem[]
}

let activeRuntime: AvEnhanceIpcRuntime | null = null
let runtimeExplicitlyCleared = false
let setupBeforeQuitRegistered = false

export function setAvEnhanceIpcRuntime(runtime: AvEnhanceIpcRuntime | null): void {
  activeRuntime = runtime
  runtimeExplicitlyCleared = runtime === null
  setRegisteredAvEnhanceRuntime(
    runtime
      ? {
          db: runtime.db,
          dao: runtime.dao,
          isWaveActive: () => runtime.orchestrator.isWaveActive(),
          getActiveWaveStage: () => runtime.orchestrator.getActiveWaveStage?.() ?? null,
          getActiveWaveWorkspaceId: () =>
            runtime.orchestrator.getActiveJobInfo?.()?.workspaceId ?? null,
          preemptStage2ForSearch:
            typeof runtime.orchestrator.preemptStage2ForSearch === 'function'
              ? fn => runtime.orchestrator.preemptStage2ForSearch(fn)
              : undefined,
          isWeMMWarmResident: runtime.isWeMMWarmResident,
          embedQueryText: runtime.engineClient
            ? async req => {
                let woke = false
                try {
                  return await runtime.engineClient!.embedQueryText(req)
                } catch (err) {
                  if (isEngineConnectionError(err)) {
                    woke = await tryWakeEngineForProfile(runtime)
                    if (woke) {
                      try {
                        moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
                      } catch {
                        // isolated test environment
                      }
                      return await runtime.engineClient!.embedQueryText(req)
                    }
                  }
                  throw err
                } finally {
                  if (woke) {
                    rearmEngineIdleHibernationForAvEnhance()
                  }
                }
              }
            : undefined
        }
      : null
  )
}

export function getAvEnhanceIpcRuntime(): AvEnhanceIpcRuntime | null {
  return activeRuntime
}

function stableErrorKey(code: WeMMIpcErrorCode | 'ERR_NOT_INITIALIZED' | 'ERR_INTERNAL'): string {
  switch (code) {
    case 'ERR_PRO_REQUIRED':
      return 'av_enhance.error.pro_required'
    case 'ERR_VRAM_BUSY':
      return 'av_enhance.error.vram_busy'
    case 'ERR_HARDWARE_UNSUPPORTED':
      return 'av_enhance.error.hardware_unsupported'
    case 'ERR_MODULE_MISSING':
      return 'av_enhance.error.module_missing'
    case 'ERR_ENGINE_BUSY':
      return 'av_enhance.error.engine_busy'
    case 'ERR_JOB_ALREADY_RUNNING':
      return 'av_enhance.error.job_already_running'
    case 'ERR_STALE_VERSION':
      return 'av_enhance.error.stale_version'
    case 'ERR_NOT_FOUND':
      return 'av_enhance.error.not_found'
    case 'ERR_CHUNK_OUT_OF_ORDER':
      return 'av_enhance.error.chunk_out_of_order'
    case 'ERR_NOT_INITIALIZED':
      return 'av_enhance.error.not_initialized'
    default:
      return 'av_enhance.error.internal'
  }
}

function tryLazyInitializeRuntime(): AvEnhanceIpcRuntime | null {
  if (runtimeExplicitlyCleared) return null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { initializeAvEnhanceRuntime } =
      require('../../runtime-services/ai/av-enhance-runtime-bootstrap') as {
        initializeAvEnhanceRuntime: () => AvEnhanceIpcRuntime | null
      }
    return initializeAvEnhanceRuntime()
  } catch {
    return null
  }
}

function requireRuntime(): AvEnhanceIpcRuntime | AvEnhanceIpcError {
  if (!activeRuntime) {
    const initialized = tryLazyInitializeRuntime()
    if (initialized) {
      return initialized
    }
    return {
      ok: false,
      code: 'ERR_NOT_INITIALIZED',
      message: stableErrorKey('ERR_NOT_INITIALIZED')
    }
  }
  return activeRuntime
}

function extractBasenameFromPath(filePath: string | null | undefined): string | null {
  const trimmed = filePath?.trim()
  if (!trimmed) return null
  const normalized = trimmed.replace(/[\\/]+$/, '')
  if (!normalized) return null
  const lastSep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  const base = lastSep >= 0 ? normalized.slice(lastSep + 1) : normalized
  return base || null
}

function enrichPendingVideoItemsWithFileNames(
  db: Database,
  workspaceId: string,
  items: AvEnhanceItem[],
  directoryPrefix?: string
): AvEnhanceDisplayItem[] {
  if (items.length === 0) return []
  const uniqueFps = Array.from(
    new Set(
      items.map(item => item.fileFingerprint?.trim()).filter((fp): fp is string => Boolean(fp))
    )
  )
  if (uniqueFps.length === 0) return items

  const trimmedPrefix = directoryPrefix?.trim() || ''
  const wsParam =
    /^(0|[1-9]\d*)$/.test(workspaceId) && Number.isSafeInteger(Number(workspaceId))
      ? Number(workspaceId)
      : workspaceId
  const metaByFp = new Map<
    string,
    {
      smartName: string | null
      fileName: string | null
      filePath: string | null
      totalElapsedMs: number | null
      matchedPrefix: boolean
    }
  >()
  const CHUNK_SIZE = 500

  try {
    for (let i = 0; i < uniqueFps.length; i += CHUNK_SIZE) {
      const chunk = uniqueFps.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT wf.file_fingerprint AS file_fingerprint,
                  wf.name AS file_name,
                  wf.path AS file_path,
                  f.smart_name AS smart_name,
                  fc.analysis_stats AS analysis_stats
           FROM workspace_files wf
           LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
           LEFT JOIN file_contents fc ON fc.file_fingerprint = wf.file_fingerprint
           WHERE wf.workspace_id = ?
             AND wf.file_fingerprint IN (${placeholders})
           ORDER BY wf.id ASC`
        )
        .all(wsParam, ...chunk) as Array<{
        file_fingerprint: string
        file_name: string | null
        file_path: string | null
        smart_name: string | null
        analysis_stats: string | null
      }>

      for (const row of rows) {
        const fp = row.file_fingerprint?.trim()
        if (!fp) continue
        const filePath = row.file_path?.trim() || null
        const fileName = row.file_name?.trim() || extractBasenameFromPath(filePath)
        const smartName = row.smart_name?.trim() || null
        const totalElapsedMs = extractAnalysisElapsedMs(row.analysis_stats)
        const matchedPrefix = Boolean(
          trimmedPrefix &&
          filePath &&
          (isPathEqual(filePath, trimmedPrefix) || isSubPath(trimmedPrefix, filePath))
        )

        const existing = metaByFp.get(fp)
        if (!existing) {
          metaByFp.set(fp, { smartName, fileName, filePath, totalElapsedMs, matchedPrefix })
        } else if (matchedPrefix && !existing.matchedPrefix) {
          // 同指纹在多个目录存在副本时，优先绑定命中当前 directoryPrefix 筛选条件的路径
          metaByFp.set(fp, {
            smartName: smartName ?? existing.smartName,
            fileName: fileName ?? existing.fileName,
            filePath: filePath ?? existing.filePath,
            totalElapsedMs: totalElapsedMs ?? existing.totalElapsedMs,
            matchedPrefix: true
          })
        } else if (
          (!existing.fileName && fileName) ||
          (!existing.smartName && smartName) ||
          (!existing.filePath && filePath) ||
          (existing.totalElapsedMs == null && totalElapsedMs != null)
        ) {
          metaByFp.set(fp, {
            smartName: existing.smartName ?? smartName,
            fileName: existing.fileName ?? fileName,
            filePath: existing.filePath ?? filePath,
            totalElapsedMs: existing.totalElapsedMs ?? totalElapsedMs,
            matchedPrefix: existing.matchedPrefix
          })
        }
      }
    }

    // 兜底：若部分指纹在 workspace_files 中暂无记录（如文件移动/索引滞后），仍回查 files.smart_name
    const missingFps = uniqueFps.filter(fp => !metaByFp.has(fp))
    for (let i = 0; i < missingFps.length; i += CHUNK_SIZE) {
      const chunk = missingFps.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const fileRows = db
        .prepare(
          `SELECT f.file_fingerprint, f.smart_name, fc.analysis_stats
           FROM files f
           LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
           WHERE f.file_fingerprint IN (${placeholders})`
        )
        .all(...chunk) as Array<{
        file_fingerprint: string
        smart_name: string | null
        analysis_stats: string | null
      }>

      for (const row of fileRows) {
        const fp = row.file_fingerprint?.trim()
        const smartName = row.smart_name?.trim() || null
        const totalElapsedMs = extractAnalysisElapsedMs(row.analysis_stats)
        if (!fp || (!smartName && totalElapsedMs == null) || metaByFp.has(fp)) continue
        metaByFp.set(fp, {
          smartName,
          fileName: null,
          filePath: null,
          totalElapsedMs,
          matchedPrefix: false
        })
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] enrichPendingVideoItemsWithFileNames 查询失败 (workspace=${workspaceId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return items
  }

  return items.map(item => {
    const fp = item.fileFingerprint?.trim()
    const meta = fp ? metaByFp.get(fp) : undefined
    if (!meta) return item
    return {
      ...item,
      smartName: meta.smartName,
      fileName: meta.fileName,
      filePath: meta.filePath,
      totalElapsedMs: meta.totalElapsedMs
    }
  })
}

function normalizeWorkspaceId(workspaceId: unknown): string | null {
  if (typeof workspaceId === 'string' && workspaceId.trim().length > 0) {
    return workspaceId.trim()
  }
  if (typeof workspaceId === 'number' && Number.isFinite(workspaceId)) {
    return String(workspaceId)
  }
  return null
}

/** 向所有未销毁的渲染窗口广播 `av-enhance:config-changed` */
export function broadcastAvEnhanceConfigChanged(payload: AvEnhanceConfigChangedEvent): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(AV_ENHANCE_EVENTS.CONFIG_CHANGED, payload)
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] 广播 ${AV_ENHANCE_EVENTS.CONFIG_CHANGED} 失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/** 向所有未销毁的渲染窗口广播 `av-enhance:vram-recovered` */
export function broadcastAvEnhanceVramRecovered(payload: AvEnhanceVramRecoveredEvent): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(AV_ENHANCE_EVENTS.VRAM_RECOVERED, payload)
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] 广播 ${AV_ENHANCE_EVENTS.VRAM_RECOVERED} 失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/** Stage 3 检查点或落盘完成后向渲染窗口广播 `file-analysis-updated`，驱动预览区时间轴实时增量刷新 */
export function broadcastAvEnhanceStage3Updated(payload: {
  workspaceId: string
  fileFingerprint: string
  status: 'stage3_checkpoint' | 'stage3_done'
}): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('file-analysis-updated', {
          fileFingerprint: payload.fileFingerprint,
          status: payload.status,
          source: 'av_enhance'
        })
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] 广播 file-analysis-updated 失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

async function resolveConfigFallbackFromEngine(): Promise<ResolvedWeMMConfig | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { engineBridgeService } = require('../../runtime-services/engine-bridge') as {
      engineBridgeService: {
        fetchWemmProfile: () => Promise<{ ok: boolean; status: number; data?: any }>
      }
    }
    const res = await engineBridgeService.fetchWemmProfile()
    if (!res.ok || !res.data?.snapshot) return null
    const raw = res.data
    const s = raw.snapshot
    const normalizedPlatform = s.platform === 'windows' ? 'win32' : String(s.platform || '')
    const budgetMb =
      typeof s.budgetMb === 'number'
        ? s.budgetMb
        : typeof s.budgetBytes === 'number'
          ? Math.round(s.budgetBytes / (1024 * 1024))
          : 0
    const currentUsageMb =
      typeof s.currentUsageMb === 'number'
        ? s.currentUsageMb
        : typeof s.currentUsageBytes === 'number'
          ? Math.round(s.currentUsageBytes / (1024 * 1024))
          : 0
    const snapshot: MemoryBudgetSnapshot = {
      platform: normalizedPlatform,
      platformProbeRegistered: Boolean(raw.probeSupported ?? s.probeSupported),
      isUnifiedMemory: Boolean(s.isUnifiedMemory),
      budgetMb,
      currentUsageMb,
      physicalVramMb: typeof s.physicalVramMb === 'number' ? s.physicalVramMb : 0,
      physicalRamMb: typeof s.physicalRamMb === 'number' ? s.physicalRamMb : 0,
      freeRamMb: typeof s.freeRamMb === 'number' ? s.freeRamMb : 0,
      source: s.source ?? raw.source ?? 'unknown',
      confidence: s.confidence ?? raw.confidence ?? 'low',
      sampledAt: typeof s.sampledAtMs === 'number' ? s.sampledAtMs : Date.now(),
      memoryPressure: s.pressure ?? s.memoryPressure,
      quarantined: Boolean(raw.quarantined)
    }
    let fallbackTier: 'free' | 'pro' = 'free'
    let fallbackPolicy = undefined
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getActiveWeMMPolicyProvider } =
        require('../../runtime-services/ai/av-enhance-runtime-bootstrap') as {
          getActiveWeMMPolicyProvider: () => WeMMPolicyProvider
        }
      const provider = getActiveWeMMPolicyProvider()
      fallbackTier = provider.resolveEffectiveWeMMTier().tier
      fallbackPolicy = provider.getQuotaPolicy()
    } catch {
      // fallback to free + default policy
    }
    return resolveWeMMBackfillConfig(
      snapshot,
      fallbackTier,
      { gpuSlotQuarantined: Boolean(raw.quarantined) },
      raw.profile as Partial<WeMMVramProfile> | undefined,
      fallbackPolicy
    )
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] 引擎 /api/wemm/profile 回退解析失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return null
  }
}

function isEngineConnectionError(err: unknown): boolean {
  const errObj = err as { code?: unknown; cause?: { code?: unknown; message?: unknown } } | null
  const codes = [errObj?.code, errObj?.cause?.code].filter(
    (c): c is string => typeof c === 'string'
  )
  if (
    codes.some(code =>
      /^(ECONNREFUSED|ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)$/i.test(code)
    )
  ) {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  const causeMsg = typeof errObj?.cause?.message === 'string' ? errObj.cause.message : ''
  return /fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|ERR_ENGINE_UNREACHABLE|other side closed/i.test(
    `${msg} ${causeMsg}`
  )
}

async function tryWakeEngineForProfile(rt?: AvEnhanceIpcRuntime): Promise<boolean> {
  if (typeof rt?.wakeEngineForProfile === 'function') {
    try {
      return Boolean(await rt.wakeEngineForProfile())
    } catch (err) {
      logger.warn(
        LogCategory.MAIN,
        `[AvEnhanceIPC] wakeEngineForProfile 回调异常: ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }
  }
  try {
    const mod = await import('../../runtime-services/engine-bridge')
    const engineBridgeService = mod?.engineBridgeService as
      | {
          ensureManagedTokenHost?: (options: {
            explicit: boolean
          }) => Promise<{ ok: boolean; code?: string }>
        }
      | undefined
    if (typeof engineBridgeService?.ensureManagedTokenHost !== 'function') {
      return false
    }
    const res = await engineBridgeService.ensureManagedTokenHost({ explicit: true })
    return Boolean(res?.ok)
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      `[AvEnhanceIPC] 按需唤醒引擎失败: ${err instanceof Error ? err.message : String(err)}`
    )
    return false
  }
}

function notifyEngineActiveForAvEnhance(): void {
  try {
    moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
    moduleHibernationCoordinator.cancelIdleHibernation('analysis_suite')
  } catch {
    // isolated test environment
  }
}

function rearmEngineIdleHibernationForAvEnhance(): void {
  try {
    moduleHibernationCoordinator.scheduleIdleHibernation('analysis_suite')
  } catch {
    // isolated test environment
  }
}

async function runWithEngineAutoWake<T>(
  rt: AvEnhanceIpcRuntime,
  opLabel: string,
  wsId: string,
  fn: () => Promise<T>,
  options?: { rearmIdleOnWake?: boolean }
): Promise<{ result: T; woke: boolean }> {
  try {
    return { result: await fn(), woke: false }
  } catch (err) {
    if (!isEngineConnectionError(err)) {
      throw err
    }
    logger.info(
      LogCategory.MAIN,
      `[AvEnhanceIPC] ${opLabel} 检测到本地 AI 引擎未启动，尝试按需唤醒后重试 (workspace=${wsId})`
    )
    const woke = await tryWakeEngineForProfile(rt)
    if (!woke) {
      throw err
    }
    try {
      moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
    } catch {
      // isolated test environment
    }
    try {
      return { result: await fn(), woke: true }
    } finally {
      if (options?.rearmIdleOnWake) {
        rearmEngineIdleHibernationForAvEnhance()
      }
    }
  }
}

export function registerAvEnhanceIPCHandlers(targetIpcMain?: IpcMainLike): void {
  try {
    moduleHibernationCoordinator.setAvEnhanceActiveChecker(() =>
      AvEnhanceSetupService.hasAnyInFlightTasks()
    )
  } catch {
    // isolated test environment
  }
  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.GET_RESOLVED_CONFIG,
    async (_event, workspaceId: string): Promise<AvEnhanceGetResolvedConfigResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) {
        const fallbackConfig = await resolveConfigFallbackFromEngine()
        if (fallbackConfig) {
          return { ok: true, config: fallbackConfig }
        }
        return rt
      }
      try {
        rt.ensureEntitlementSynced?.(wsId)
        const { config } = await rt.orchestrator.resolveConfigForWorkspace(wsId)
        return { ok: true, config }
      } catch (err) {
        if (isEngineConnectionError(err)) {
          const woke = await tryWakeEngineForProfile(rt)
          if (woke) {
            try {
              moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
            } catch {
              // isolated test environment
            }
            try {
              const { config } = await rt.orchestrator.resolveConfigForWorkspace(wsId)
              return { ok: true, config }
            } catch (retryErr) {
              logger.warn(
                LogCategory.MAIN,
                `[AvEnhanceIPC] get-resolved-config 唤醒引擎后重试仍失败 (workspace=${wsId}): ${
                  retryErr instanceof Error ? retryErr.message : String(retryErr)
                }`
              )
              return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
            } finally {
              rearmEngineIdleHibernationForAvEnhance()
            }
          }
          logger.info(
            LogCategory.MAIN,
            `[AvEnhanceIPC] get-resolved-config 跳过：本地 AI 引擎尚未就绪 (workspace=${wsId})`
          )
          return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
        }
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] get-resolved-config 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.LIST_PENDING_VIDEOS,
    async (
      _event,
      workspaceId: string,
      filter?: AvEnhanceListFilter
    ): Promise<AvEnhanceListPendingVideosResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        rt.ensureEntitlementSynced?.(wsId)
        if (rt.db) {
          await backfillWorkspaceVideosForAvEnhance(rt.db, rt.dao, wsId)
        }
        const maxDurationSec =
          typeof filter?.maxDurationSec === 'number' && Number.isFinite(filter.maxDurationSec)
            ? filter.maxDurationSec
            : 600
        let items: AvEnhanceItem[] = rt.dao.listPendingVideos(wsId, { maxDurationSec })
        if (filter?.directoryPrefix && rt.filterItemsByDirectoryPrefix) {
          items = await rt.filterItemsByDirectoryPrefix(wsId, items, filter.directoryPrefix)
        }
        const enrichedItems: AvEnhanceDisplayItem[] = rt.db
          ? enrichPendingVideoItemsWithFileNames(rt.db, wsId, items, filter?.directoryPrefix)
          : items
        return { ok: true, items: enrichedItems }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] list-pending-videos 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.GET_ACTIVE_PROGRESS,
    async (): Promise<AvEnhanceGetActiveProgressResult> => {
      const rt = getAvEnhanceIpcRuntime()
      if (!rt) {
        return { ok: true, running: false, pendingCount: 0, current: null }
      }
      try {
        const activeJob = rt.orchestrator.getActiveJobInfo()
        if (!activeJob) {
          return { ok: true, running: false, pendingCount: 0, current: null }
        }
        const wsId = activeJob.workspaceId
        let current: AvEnhanceActiveTask | null = null
        let pendingCount = 0

        if (rt.db) {
          const procRow = rt.db
            .prepare(
              `SELECT workspace_id, file_fingerprint, seg_index, start_sec, end_sec, video_duration_sec,
                      stage2_status, stage2_chunk_count, stage2_committed_chunk_count, stage2_error_code,
                      stage3_status, stage3_error_code, stage3_summary_json, has_audio_stream, has_effective_audio,
                      priority, version, updated_at
               FROM video_av_enhancements
               WHERE workspace_id = ?
                 AND (stage2_status = 'processing' OR stage3_status = 'processing')
               ORDER BY updated_at DESC
               LIMIT 1`
            )
            .get(wsId) as
            | {
                workspace_id: string
                file_fingerprint: string
                seg_index: number
                start_sec: number
                end_sec: number
                video_duration_sec: number
                stage2_status: string
                stage2_chunk_count: number
                stage2_committed_chunk_count: number
                stage2_error_code: string
                stage3_status: string
                stage3_error_code: string
                stage3_summary_json: string | null
                has_audio_stream: number
                has_effective_audio: number
                priority: number
                version: number
              }
            | undefined

          const countRow = rt.db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM video_av_enhancements
               WHERE workspace_id = ?
                 AND stage2_status != 'processing'
                 AND stage3_status != 'processing'
                 AND (stage2_status = 'pending' OR stage3_status = 'pending')`
            )
            .get(wsId) as { cnt?: number } | undefined
          pendingCount = Number(countRow?.cnt ?? 0)

          if (procRow) {
            const syntheticItem = {
              workspaceId: String(procRow.workspace_id),
              fileFingerprint: procRow.file_fingerprint,
              segIndex: procRow.seg_index,
              startSec: procRow.start_sec,
              endSec: procRow.end_sec,
              videoDurationSec: procRow.video_duration_sec,
              stage2Status: procRow.stage2_status as AvEnhanceItem['stage2Status'],
              stage2ChunkCount: procRow.stage2_chunk_count,
              stage2CommittedChunkCount: procRow.stage2_committed_chunk_count,
              stage2ErrorCode: procRow.stage2_error_code as AvEnhanceItem['stage2ErrorCode'],
              stage3Status: procRow.stage3_status as AvEnhanceItem['stage3Status'],
              stage3ErrorCode: procRow.stage3_error_code as AvEnhanceItem['stage3ErrorCode'],
              hasAudioStream: procRow.has_audio_stream !== 0,
              hasEffectiveAudio: procRow.has_effective_audio !== 0,
              priority: procRow.priority,
              version: procRow.version
            } as AvEnhanceItem
            const [enriched] = enrichPendingVideoItemsWithFileNames(rt.db, wsId, [syntheticItem])
            const displayName =
              enriched?.smartName?.trim() || enriched?.fileName?.trim() || procRow.file_fingerprint
            const stage: 'stage2' | 'stage3' =
              procRow.stage3_status === 'processing' ? 'stage3' : 'stage2'
            // 按整部视频（同 file_fingerprint 的全部切片）聚合进度，避免长视频每跨一个 5 分钟切片就从 0% 重头开始
            const aggRow = rt.db
              .prepare(
                `SELECT
                   COUNT(*) AS seg_total,
                   SUM(CASE WHEN stage3_status IN ('done', 'skipped') THEN 1 ELSE 0 END) AS stage3_done,
                   SUM(MAX(1, COALESCE(stage2_chunk_count, 1))) AS total_chunks,
                   SUM(
                     CASE
                       WHEN stage2_status = 'done' THEN MAX(1, COALESCE(stage2_chunk_count, 1))
                       ELSE MAX(0, COALESCE(stage2_committed_chunk_count, 0))
                     END
                   ) AS completed_chunks
                 FROM video_av_enhancements
                 WHERE workspace_id = ? AND file_fingerprint = ?`
              )
              .get(wsId, procRow.file_fingerprint) as
              | {
                  seg_total?: number
                  stage3_done?: number
                  total_chunks?: number
                  completed_chunks?: number
                }
              | undefined
            const totalChunks = Math.max(
              1,
              Number(aggRow?.total_chunks ?? procRow.stage2_chunk_count ?? 1)
            )
            let completedChunks = Math.max(
              0,
              Math.min(
                totalChunks,
                Number(aggRow?.completed_chunks ?? procRow.stage2_committed_chunk_count ?? 0)
              )
            )
            let resolvedTotalChunks = totalChunks
            let progressPct: number

            if (stage === 'stage3') {
              const stage3Rows = rt.db
                .prepare(
                  `SELECT start_sec, end_sec, stage3_status, stage3_summary_json
                   FROM video_av_enhancements
                   WHERE workspace_id = ? AND file_fingerprint = ?`
                )
                .all(wsId, procRow.file_fingerprint) as Array<{
                start_sec: number
                end_sec: number
                stage3_status: string
                stage3_summary_json: string | null
              }>
              let stage3CompletedWindows = 0
              let stage3TotalWindows = 0
              for (const s3Row of stage3Rows) {
                const prog = computeStage3WindowProgress(s3Row)
                stage3CompletedWindows += prog.completedWindows
                stage3TotalWindows += prog.totalWindows
              }
              if (stage3TotalWindows > 0) {
                completedChunks = Math.min(stage3TotalWindows, stage3CompletedWindows)
                resolvedTotalChunks = stage3TotalWindows
                progressPct =
                  completedChunks > 0
                    ? Math.min(
                        99,
                        Math.max(1, Math.round((completedChunks / resolvedTotalChunks) * 100))
                      )
                    : 0
              } else {
                const totalSegs = Math.max(1, Number(aggRow?.seg_total ?? 1))
                const doneSegs = Math.max(
                  0,
                  Math.min(totalSegs - 1, Number(aggRow?.stage3_done ?? 0))
                )
                completedChunks = doneSegs
                resolvedTotalChunks = totalSegs
                progressPct = Math.min(
                  99,
                  Math.max(1, Math.round(((doneSegs + 0.05) / totalSegs) * 100))
                )
              }
            } else {
              progressPct = Math.min(100, Math.round((completedChunks / resolvedTotalChunks) * 100))
            }

            current = {
              workspaceId: wsId,
              fileFingerprint: procRow.file_fingerprint,
              fileName: displayName,
              stage,
              completedChunks,
              totalChunks: resolvedTotalChunks,
              progressPct
            }
          }
        }

        const currentWave =
          typeof rt.orchestrator.getActiveWaveStage === 'function'
            ? (rt.orchestrator.getActiveWaveStage() ?? undefined)
            : undefined

        return {
          ok: true,
          running: true,
          workspaceId: wsId,
          currentWave,
          pendingCount,
          current
        }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] get-active-progress 失败: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: true, running: false, pendingCount: 0, current: null }
      }
    },
    targetIpcMain
  )

  const hasProGlobalPause = () =>
    typeof (idleBackfillCoordinator as any)?.requestGlobalPause === 'function'
  const runWeMMStartWithGlobalResume = async <T extends { ok: boolean }>(
    wsId: string,
    run: () => Promise<T>
  ): Promise<T | AvEnhanceIpcError> => {
    const wsNum = Number.isFinite(Number(wsId)) ? Number(wsId) : undefined
    const exec = async () => {
      try {
        ;(
          await import('../../runtime-services/analysis-queue-service')
        ).analysisQueueService.clearSystemQuotaPause()
      } catch {
        /* isolated test */
      }
      const value = await run()
      return { started: Boolean(value.ok), value }
    }
    if (!hasProGlobalPause()) return (await exec()).value
    const gate = await idleBackfillCoordinator.runWithGlobalResume('av_enhance', wsNum, exec)
    return gate.resumed
      ? gate.value!
      : { ok: false, code: 'ERR_ENGINE_BUSY', message: stableErrorKey('ERR_ENGINE_BUSY') }
  }

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.START,
    async (
      _event,
      workspaceId: string,
      filter?: AvEnhanceListFilter
    ): Promise<AvEnhanceStartResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        return await runWeMMStartWithGlobalResume(wsId, async () => {
          rt.ensureEntitlementSynced?.(wsId)
          if (rt.db) await backfillWorkspaceVideosForAvEnhance(rt.db, rt.dao, wsId)
          const { result: res, woke } = await runWithEngineAutoWake(rt, 'start', wsId, () =>
            rt.orchestrator.startWorkspaceWave(wsId, {
              maxDurationSec: filter?.maxDurationSec,
              preferredQueue: filter?.preferredQueue,
              preemptRunning: filter?.preemptRunning
            })
          )
          if (res.ok) {
            notifyEngineActiveForAvEnhance()
          } else {
            if (woke) rearmEngineIdleHibernationForAvEnhance()
            if (res.code === 'ERR_VRAM_BUSY') {
              const topVramConsumers = await probeTopExternalVramConsumers(3).catch(() => [])
              if (topVramConsumers.length > 0) return { ...res, topVramConsumers }
            }
          }
          return res
        })
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] start 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.PAUSE,
    async (_event, workspaceId: string): Promise<AvEnhanceSimpleResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        if (hasProGlobalPause()) {
          await idleBackfillCoordinator.requestGlobalPause(
            'av_enhance',
            Number.isFinite(Number(wsId)) ? Number(wsId) : undefined
          )
        } else {
          await rt.orchestrator.pauseWorkspace(wsId, 'user_paused')
        }
        return { ok: true }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] pause 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.RETRY,
    async (_event, workspaceId: string): Promise<AvEnhanceSimpleResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        return await runWeMMStartWithGlobalResume(wsId, async () => {
          rt.ensureEntitlementSynced?.(wsId)
          const { result: res, woke } = await runWithEngineAutoWake(rt, 'retry', wsId, () =>
            rt.orchestrator.retryWorkspaceWave(wsId)
          )
          if (!res.ok) {
            if (woke) rearmEngineIdleHibernationForAvEnhance()
            const topVramConsumers =
              res.code === 'ERR_VRAM_BUSY'
                ? await probeTopExternalVramConsumers(3).catch(() => [])
                : []
            return {
              ok: false,
              code: res.code,
              reason: res.reason,
              holdingWorkspaceId: res.holdingWorkspaceId,
              ...(topVramConsumers.length > 0 ? { topVramConsumers } : {}),
              message: res.message
            }
          }
          notifyEngineActiveForAvEnhance()
          return { ok: true }
        })
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] retry 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.CLEAR_DEGRADATION,
    async (_event, workspaceId: string): Promise<AvEnhanceSimpleResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        rt.orchestrator.clearDegradation(wsId)
        const {
          result: { config }
        } = await runWithEngineAutoWake(
          rt,
          'clear-degradation',
          wsId,
          () => rt.orchestrator.resolveConfigForWorkspace(wsId),
          { rearmIdleOnWake: true }
        )
        broadcastAvEnhanceConfigChanged({ workspaceId: wsId, config })
        return { ok: true }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] clear-degradation 失败 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.SKIP_WORKSPACE,
    async (
      _event,
      workspaceId: string,
      queue: 'stage2' | 'stage3' = 'stage2'
    ): Promise<{ ok: true; skipped: number } | AvEnhanceIpcError> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        const safeQueue: 'stage2' | 'stage3' = queue === 'stage3' ? 'stage3' : 'stage2'
        const res = rt.dao.skipWorkspaceQueue(wsId, safeQueue)
        return { ok: true, skipped: res.skipped }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] skip-workspace 失败 (workspace=${wsId}, queue=${queue}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.PRIORITIZE,
    async (
      _event,
      workspaceId: string,
      fileFingerprint: string,
      segIndex: number,
      version: number
    ): Promise<AvEnhancePrioritizeIpcResult> => {
      const wsId = normalizeWorkspaceId(workspaceId)
      if (!wsId || typeof fileFingerprint !== 'string' || !fileFingerprint.trim()) {
        return { ok: false, code: 'ERR_NOT_FOUND', message: stableErrorKey('ERR_NOT_FOUND') }
      }
      const rt = requireRuntime()
      if ('ok' in rt) return rt
      try {
        const res = rt.dao.prioritize(wsId, fileFingerprint, segIndex, version)
        if (!res.ok) {
          return { ok: false, code: res.code, message: stableErrorKey(res.code) }
        }
        return { ok: true, version: res.version }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] prioritize 失败 (workspace=${wsId}, file=${fileFingerprint}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  setImmediate(() => {
    void AvEnhanceSetupService.getInstance()
      .reconcileOnStartup()
      .catch(err => {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] 启动静默对账 reconcileOnStartup 失败: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      })
  })

  if (!setupBeforeQuitRegistered && app && typeof app.once === 'function') {
    setupBeforeQuitRegistered = true
    app.once('before-quit', () => {
      AvEnhanceSetupService.getInstance().dispose()
    })
  }

  const GET_STATE_RECONCILE_BUDGET_MS = 1_500
  const awaitReconcileWithBudget = async (setupService: AvEnhanceSetupService): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const reconcilePromise = setupService.reconcileOnStartup().catch(err => {
      logger.warn(
        LogCategory.MAIN,
        `[AvEnhanceIPC] get-state 触发补对账失败: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    })
    const timeoutPromise = new Promise<void>(resolve => {
      timer = setTimeout(resolve, GET_STATE_RECONCILE_BUDGET_MS)
    })
    try {
      await Promise.race([reconcilePromise, timeoutPromise])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
    }
  }

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.SETUP_GET_STATE,
    async (
      _event,
      rawModuleId?: string
    ): Promise<
      | { ok: true; states: Record<AvEnhanceModuleId, AvEnhanceModuleSetupState> }
      | { ok: true; state: AvEnhanceModuleSetupState }
      | { ok: false; errorCode: 'ERR_NOT_FOUND'; code: 'ERR_NOT_FOUND'; message: string }
      | AvEnhanceIpcError
    > => {
      try {
        const setupService = AvEnhanceSetupService.getInstance()
        if (rawModuleId !== undefined && rawModuleId !== null) {
          const moduleId = toSetupModuleId(String(rawModuleId))
          if (!moduleId) {
            return {
              ok: false,
              errorCode: 'ERR_NOT_FOUND',
              code: 'ERR_NOT_FOUND',
              message: stableErrorKey('ERR_NOT_FOUND')
            }
          }
          if (!setupService.hasReconciledStartup(moduleId)) {
            await awaitReconcileWithBudget(setupService)
          }
          return { ok: true, state: setupService.getSetupState(moduleId) }
        }
        if (!setupService.hasReconciledStartup()) {
          await awaitReconcileWithBudget(setupService)
        }
        return { ok: true, states: setupService.getAllSetupStates() }
      } catch (err) {
        logger.warn(
          LogCategory.MAIN,
          `[AvEnhanceIPC] setup-get-state 失败: ${err instanceof Error ? err.message : String(err)}`
        )
        return { ok: false, code: 'ERR_INTERNAL', message: stableErrorKey('ERR_INTERNAL') }
      }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.SETUP_INSTALL,
    async (
      _event,
      rawModuleId: string
    ): Promise<AvEnhanceSetupResult | { ok: false; errorCode: 'ERR_NOT_FOUND' }> => {
      const moduleId = toSetupModuleId(String(rawModuleId ?? ''))
      if (!moduleId) {
        return {
          ok: false,
          errorCode: 'ERR_NOT_FOUND'
        }
      }
      return AvEnhanceSetupService.getInstance().install(moduleId)
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.SETUP_CANCEL,
    async (
      _event,
      rawModuleId: string
    ): Promise<{ ok: true } | { ok: false; errorCode: 'ERR_NOT_FOUND' }> => {
      const moduleId = toSetupModuleId(String(rawModuleId ?? ''))
      if (!moduleId) {
        return {
          ok: false,
          errorCode: 'ERR_NOT_FOUND'
        }
      }
      AvEnhanceSetupService.getInstance().cancel(moduleId)
      return { ok: true }
    },
    targetIpcMain
  )

  registerSafeIpcHandler(
    AV_ENHANCE_CHANNELS.SETUP_UNINSTALL,
    async (
      _event,
      rawModuleId: string
    ): Promise<AvEnhanceSetupResult | { ok: false; errorCode: 'ERR_NOT_FOUND' }> => {
      const moduleId = toSetupModuleId(String(rawModuleId ?? ''))
      if (!moduleId) {
        return {
          ok: false,
          errorCode: 'ERR_NOT_FOUND'
        }
      }
      return AvEnhanceSetupService.getInstance().uninstall(moduleId)
    },
    targetIpcMain
  )
}
