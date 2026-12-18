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
import { logger, LogCategory } from '@firefly/shared'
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
import type { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import type { WeMMWaveOrchestrator } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import type { WeMMEngineClient } from '@firefly/core-engine/av-enhance/wemm-engine-client'
import type {
  AvEnhanceEntitlementActor,
  WeMMPolicyProvider
} from '../../runtime-services/ai/av-enhance-runtime-bootstrap'
import { registerSafeIpcHandler, type IpcMainLike } from './safe-ipc-handler'
import { setRegisteredAvEnhanceRuntime } from '../../runtime-services/ai/av-enhance-runtime-registry'
import { backfillWorkspaceVideosForAvEnhance } from '../../runtime-services/ai/av-enhance-backfill'
import {
  AvEnhanceSetupService,
  toSetupModuleId,
  type AvEnhanceModuleId,
  type AvEnhanceModuleSetupState,
  type AvEnhanceSetupResult
} from '../../runtime-services/ai/av-enhance-setup-service'

export const AV_ENHANCE_CHANNELS = {
  GET_RESOLVED_CONFIG: 'av-enhance:get-resolved-config',
  LIST_PENDING_VIDEOS: 'av-enhance:list-pending-videos',
  START: 'av-enhance:start',
  PAUSE: 'av-enhance:pause',
  RETRY: 'av-enhance:retry',
  CLEAR_DEGRADATION: 'av-enhance:clear-degradation',
  PRIORITIZE: 'av-enhance:prioritize',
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
  message: string
}

export type AvEnhanceGetResolvedConfigResult =
  | { ok: true; config: ResolvedWeMMConfig }
  | AvEnhanceIpcError

export type AvEnhanceListPendingVideosResult =
  | { ok: true; items: AvEnhanceItem[] }
  | AvEnhanceIpcError

export type AvEnhanceStartResult =
  | { ok: true; jobId: string; mode: WeMMExecutionMode; pendingCount: number }
  | AvEnhanceIpcError

export type AvEnhanceSimpleResult = { ok: true } | AvEnhanceIpcError

export type AvEnhancePrioritizeIpcResult = { ok: true; version: number } | AvEnhanceIpcError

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
          isWeMMWarmResident: runtime.isWeMMWarmResident,
          embedQueryText: runtime.engineClient
            ? req => runtime.engineClient!.embedQueryText(req)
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

export function registerAvEnhanceIPCHandlers(targetIpcMain?: IpcMainLike): void {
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
        let items = rt.dao.listPendingVideos(wsId, { maxDurationSec })
        if (filter?.directoryPrefix && rt.filterItemsByDirectoryPrefix) {
          items = await rt.filterItemsByDirectoryPrefix(wsId, items, filter.directoryPrefix)
        }
        return { ok: true, items }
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
        rt.ensureEntitlementSynced?.(wsId)
        if (rt.db) {
          await backfillWorkspaceVideosForAvEnhance(rt.db, rt.dao, wsId)
        }
        return await rt.orchestrator.startWorkspaceWave(wsId, {
          maxDurationSec: filter?.maxDurationSec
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
        await rt.orchestrator.pauseWorkspace(wsId, 'user_paused')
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
        const res = await rt.orchestrator.startWorkspaceWave(wsId)
        if (!res.ok) {
          return {
            ok: false,
            code: res.code,
            reason: res.reason,
            holdingWorkspaceId: res.holdingWorkspaceId,
            message: res.message
          }
        }
        return { ok: true }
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
        const { config } = await rt.orchestrator.resolveConfigForWorkspace(wsId)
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
