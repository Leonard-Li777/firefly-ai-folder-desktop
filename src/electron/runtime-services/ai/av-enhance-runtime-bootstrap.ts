/**
 * WeMM 影音深度增强运行时装配引导层 (Spec v1.10.0 / v1.11.1)
 *
 * 职责：
 * - 在主进程数据库就绪后装配 `VideoAvEnhancementDao`、`WeMMEngineClient` 与 `WeMMWaveOrchestrator`，
 *   并注入 `setAvEnhanceIpcRuntime(...)`，消除渲染层触发「开始深度增强」时 `ERR_NOT_INITIALIZED`；
 * - 严格按依赖注入解耦，提供纯工厂 `createAvEnhanceIpcRuntime(db, deps)` 便于单测无副作用验证；
 * - 幂等绑定当前活跃 `better-sqlite3` 数据库实例（切语种/重建 DB 时自动切换至新实例）。
 */

import type { Database } from 'better-sqlite3'
import { isPathEqual, isSubPath, logger, LogCategory } from '@firefly/shared'
import type { AvEnhanceItem, WeMMCapabilitySlot } from '@firefly/types'
import {
  VideoAvEnhancementDao,
  type AccountBindingResolver
} from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import {
  WeMMEngineClient,
  type WeMMServerStatus,
  type WeMMServiceLifecycleAdapter
} from '@firefly/core-engine/av-enhance/wemm-engine-client'
import {
  WeMMWaveOrchestrator,
  type WeMMMainQueueAdapter,
  type WeMMVectorStoreAdapter,
  type WeMMVramArbiterAdapter
} from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import {
  broadcastAvEnhanceConfigChanged,
  broadcastAvEnhanceVramRecovered,
  getAvEnhanceIpcRuntime,
  setAvEnhanceIpcRuntime,
  type AvEnhanceIpcRuntime
} from '../../main/ipc-handlers/av-enhance-ipc'

export interface AvEnhanceRuntimeBootstrapDeps {
  getBaseUrl?: () => string
  getAuthToken?: () => string | null | undefined
  fetchImpl?: typeof fetch
  serviceLifecycle?: WeMMServiceLifecycleAdapter
  vramArbiter?: WeMMVramArbiterAdapter
  mainQueue?: WeMMMainQueueAdapter
  vectorStore?: WeMMVectorStoreAdapter
  resolveBoundAccountId?: AccountBindingResolver
  onConfigChanged?: (
    workspaceId: string,
    config: Parameters<typeof broadcastAvEnhanceConfigChanged>[0]['config']
  ) => void
  onVramRecovered?: (
    workspaceId: string,
    config: Parameters<typeof broadcastAvEnhanceVramRecovered>[0]['config']
  ) => void
}

interface ActiveVramLease {
  workspaceId: string
  jobId: string
  expiresAt: number
}

function getEngineBridgeLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../engine-bridge') as {
      engineBridgeService: {
        getBaseUrl: () => string
        getEngineAuthHeaders: () => Record<string, string>
        getSnapshot: () => { available?: boolean; status?: string }
        ensureManagedTokenHost: (options: {
          reason: string
          timeoutMs?: number
        }) => Promise<{ ok: boolean }>
      }
    }
  ).engineBridgeService
}

function getAnalysisQueueLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../analysis-queue-service') as {
      analysisQueueService: {
        pause: (workspaceId?: number) => Promise<void>
      }
    }
  ).analysisQueueService
}

function getOmniClientLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../../services/omni-client') as {
      omniClient: {
        upsertVector: (
          fileFingerprint: string,
          vector: number[],
          encoderId: number
        ) => Promise<unknown>
        deleteVectors: (fileFingerprints: string[]) => Promise<{ deleted?: number } | null>
      }
    }
  ).omniClient
}

function getDatabaseLazy(): Database | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { databaseService } = require('../database') as {
      databaseService?: { db?: Database | null }
    }
    return databaseService?.db ?? null
  } catch {
    return null
  }
}

function normalizeServerStatus(
  available: boolean | undefined,
  status: string | undefined
): WeMMServerStatus {
  if (!available) return 'stopped'
  if (
    status === 'ready' ||
    status === 'processing' ||
    status === 'starting' ||
    status === 'stopped' ||
    status === 'error'
  ) {
    return status
  }
  return 'stopped'
}

function createDynamicOriginFetch(getBaseUrl: () => string, baseFetch: typeof fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof input === 'string') {
      try {
        const parsed = new URL(input)
        const liveOrigin = new URL(getBaseUrl()).origin
        if (parsed.origin !== liveOrigin) {
          return baseFetch(`${liveOrigin}${parsed.pathname}${parsed.search}`, init)
        }
      } catch {
        // 保持原始 URL
      }
    }
    return baseFetch(input, init)
  }) as typeof fetch
}

function createDefaultServiceLifecycle(): WeMMServiceLifecycleAdapter {
  return {
    getStatus: () => {
      try {
        const snap = getEngineBridgeLazy().getSnapshot()
        return normalizeServerStatus(snap.available, snap.status)
      } catch {
        return 'stopped'
      }
    },
    hasInstalledEngine: (slot: WeMMCapabilitySlot) => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { AvEnhanceSetupService } = require('./av-enhance-setup-service') as {
          AvEnhanceSetupService: {
            getInstance: () => {
              getSetupState: (moduleId: WeMMCapabilitySlot) => { status?: string }
            }
          }
        }
        return AvEnhanceSetupService.getInstance().getSetupState(slot).status === 'ready'
      } catch {
        return false
      }
    },
    startService: async () => {
      await getEngineBridgeLazy().ensureManagedTokenHost({
        reason: 'wemm-av-enhance',
        timeoutMs: 30_000
      })
    }
  }
}

function createDefaultVramArbiter(
  getBaseUrl: () => string,
  getAuthToken: () => string | null | undefined,
  fetchImpl: typeof fetch
): WeMMVramArbiterAdapter {
  let activeLease: ActiveVramLease | null = null

  const postFocusRelease = async (timeoutMs: number): Promise<{ ok: boolean; status: number }> => {
    try {
      const token = getAuthToken()
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (token) {
        headers['X-Firefly-Engine-Token'] = token
      }
      const res = await fetchImpl(`${getBaseUrl()}/api/wemm/focus/release`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(Math.max(timeoutMs, 5_000))
      })
      return { ok: res.ok, status: res.status }
    } catch {
      return { ok: false, status: 0 }
    }
  }

  return {
    acquireLease: async (workspaceId, jobId, ttlSec) => {
      const now = Date.now()
      if (activeLease && activeLease.expiresAt <= now) {
        activeLease = null
      }
      if (activeLease && activeLease.jobId !== jobId) {
        return {
          granted: false,
          holdingWorkspaceId: activeLease.workspaceId,
          reason: 'lease_held'
        }
      }
      activeLease = {
        workspaceId,
        jobId,
        expiresAt: now + Math.max(10, ttlSec) * 1000
      }
      return { granted: true }
    },
    renewLease: async (jobId, ttlSec) => {
      if (!activeLease || activeLease.jobId !== jobId) return false
      activeLease.expiresAt = Date.now() + Math.max(10, ttlSec) * 1000
      return true
    },
    releaseLease: async jobId => {
      if (activeLease && activeLease.jobId === jobId) {
        activeLease = null
      }
      await postFocusRelease(8_000)
    },
    evictAndAwaitReclaim: async (_slot, barrierMs) => {
      const res = await postFocusRelease(barrierMs)
      return res.ok ? { reclaimed: true } : { reclaimed: false, reason: `http_${res.status}` }
    },
    killAndRebuildSlot: async () => {
      await postFocusRelease(8_000)
    },
    stopSlotAndWaitExit: async () => {
      await postFocusRelease(8_000)
    }
  }
}

function createDefaultMainQueueAdapter(): WeMMMainQueueAdapter {
  let paused = false
  return {
    setEnginePaused: async nextPaused => {
      paused = nextPaused
      if (nextPaused) {
        try {
          await getAnalysisQueueLazy().pause()
        } catch (err) {
          logger.warn(
            LogCategory.AI_SERVICE,
            `[AvEnhanceRuntime] 暂停主分析队列失败（已降级继续）: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }
    },
    isEnginePaused: () => paused
  }
}

function createDefaultVectorStoreAdapter(): WeMMVectorStoreAdapter {
  return {
    upsertVector: async ({ vectorKey, embedding, encoderId }) => {
      const res = await getOmniClientLazy().upsertVector(vectorKey, embedding, encoderId)
      if (!res) {
        throw new Error(`OmniClient upsertVector returned empty result for ${vectorKey}`)
      }
    },
    deleteVectors: async vectorKeys => {
      if (vectorKeys.length === 0) return { deletedCount: 0 }
      const res = await getOmniClientLazy().deleteVectors(vectorKeys)
      return { deletedCount: res?.deleted ?? vectorKeys.length }
    }
  }
}

function toWorkspaceNumericOrText(workspaceId: string): number | string {
  const num = Number(workspaceId)
  return Number.isInteger(num) && String(num) === workspaceId ? num : workspaceId
}

const FALLBACK_ENGINE_BASE_URL = 'http://127.0.0.1:18765'

function tryGetEngineBaseUrl(): string {
  try {
    return getEngineBridgeLazy().getBaseUrl()
  } catch {
    return FALLBACK_ENGINE_BASE_URL
  }
}

function tryGetEngineAuthToken(): string | undefined {
  try {
    return getEngineBridgeLazy().getEngineAuthHeaders()['X-Firefly-Engine-Token']
  } catch {
    return undefined
  }
}

export function createAvEnhanceIpcRuntime(
  db: Database,
  deps: AvEnhanceRuntimeBootstrapDeps = {}
): AvEnhanceIpcRuntime {
  const getBaseUrl = deps.getBaseUrl ?? tryGetEngineBaseUrl
  const getAuthToken = deps.getAuthToken ?? tryGetEngineAuthToken
  const rawFetch = deps.fetchImpl ?? globalThis.fetch
  const dynamicFetch = deps.fetchImpl
    ? deps.fetchImpl
    : createDynamicOriginFetch(getBaseUrl, rawFetch)

  const dao = new VideoAvEnhancementDao(db, {
    resolveBoundAccountId: deps.resolveBoundAccountId
  })

  const engineClient = new WeMMEngineClient({
    baseUrl: getBaseUrl(),
    getAuthToken,
    fetchImpl: dynamicFetch,
    serviceLifecycle: deps.serviceLifecycle ?? createDefaultServiceLifecycle()
  })

  const vramArbiter =
    deps.vramArbiter ?? createDefaultVramArbiter(getBaseUrl, getAuthToken, dynamicFetch)
  const mainQueue = deps.mainQueue ?? createDefaultMainQueueAdapter()
  const vectorStore = deps.vectorStore ?? createDefaultVectorStoreAdapter()

  const resolveMediaFile = async (workspaceId: string, fileFingerprint: string) => {
    try {
      const wsParam = toWorkspaceNumericOrText(workspaceId)
      const row = db
        .prepare(
          `SELECT wf.path AS mediaPath, w.path AS rootPath, f.language AS locale
           FROM workspace_files wf
           JOIN workspaces w ON w.workspace_id = wf.workspace_id
           LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
           WHERE wf.workspace_id = ? AND wf.file_fingerprint = ?
           LIMIT 1`
        )
        .get(wsParam, fileFingerprint) as
        | { mediaPath: string; rootPath: string; locale: string | null }
        | undefined
      if (!row || !row.mediaPath || !row.rootPath) {
        return null
      }
      return {
        mediaPath: row.mediaPath,
        allowedRoots: [row.rootPath],
        locale: row.locale ?? undefined
      }
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[AvEnhanceRuntime] resolveMediaFile 查询失败 (workspace=${workspaceId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return null
    }
  }

  const filterItemsByDirectoryPrefix = (
    workspaceId: string,
    items: AvEnhanceItem[],
    directoryPrefix: string
  ): AvEnhanceItem[] => {
    const trimmedPrefix = directoryPrefix.trim()
    if (!trimmedPrefix || items.length === 0) return items
    try {
      const wsParam = toWorkspaceNumericOrText(workspaceId)
      const stmt = db.prepare(
        'SELECT path FROM workspace_files WHERE workspace_id = ? AND file_fingerprint = ? LIMIT 1'
      )
      return items.filter(item => {
        const row = stmt.get(wsParam, item.fileFingerprint) as { path?: string } | undefined
        if (!row?.path) return false
        return isPathEqual(row.path, trimmedPrefix) || isSubPath(trimmedPrefix, row.path)
      })
    } catch {
      return items
    }
  }

  const orchestrator = new WeMMWaveOrchestrator({
    dao,
    engineClient,
    vramArbiter,
    mainQueue,
    vectorStore,
    resolveMediaFile,
    callbacks: {
      onConfigChanged: (workspaceId, config) => {
        if (deps.onConfigChanged) {
          deps.onConfigChanged(workspaceId, config)
        } else {
          broadcastAvEnhanceConfigChanged({ workspaceId, config })
        }
      },
      onVramRecovered: (workspaceId, config) => {
        if (deps.onVramRecovered) {
          deps.onVramRecovered(workspaceId, config)
        } else {
          broadcastAvEnhanceVramRecovered({ workspaceId, config })
        }
      }
    }
  })

  return {
    dao,
    orchestrator,
    filterItemsByDirectoryPrefix
  }
}

let initializedDb: Database | null = null

/**
 * 幂等初始化主进程 AvEnhance IPC 运行时。
 * 若传入或全局 `databaseService.db` 尚未就绪则返回 `null`（绝不抛异常阻断启动）。
 */
export function initializeAvEnhanceRuntime(db?: Database | null): AvEnhanceIpcRuntime | null {
  const targetDb = db ?? getDatabaseLazy()
  if (!targetDb) {
    return null
  }
  const existing = getAvEnhanceIpcRuntime()
  if (existing && initializedDb === targetDb) {
    return existing
  }
  const runtime = createAvEnhanceIpcRuntime(targetDb)
  setAvEnhanceIpcRuntime(runtime)
  initializedDb = targetDb
  logger.info(LogCategory.AI_SERVICE, '[AvEnhanceRuntime] 已完成 WeMM 影音深度增强主进程运行时装配')
  return runtime
}

export function resetAvEnhanceRuntimeForTest(): void {
  initializedDb = null
  setAvEnhanceIpcRuntime(null)
}
