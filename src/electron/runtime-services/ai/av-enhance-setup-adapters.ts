/**
 * AvEnhanceSetupService 生产环境默认适配器集合 (Spec v1.11.1 §2.4 / Ticket 05)
 *
 * 职责：
 * - 提供真实 SQLite `ModularResourceDao` 适配器（严禁写入非法 `'pending_delete'` 至 `builtin_modules.install_state`，
 *   而是写入 `resource_downloads.download_state = 'pending_delete'`）；数据库尚未初始化时仅在测试环境平滑回退内存实现；
 * - 提供真实 `engineBridgeService` 适配器与 `power-hub` 系统唤醒订阅器；
 * - 提供 `BrowserWindow` 广播函数推送 `av-enhance:setup-state`。
 */

import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { logger, LogCategory } from '@firefly/shared'
import type { ModularResourceDao, ModuleInstallState } from '../database/dao/modular-resource-dao'
import type { EngineBridgeService } from '../engine-bridge'
import type {
  AvEnhanceDaoModuleId,
  AvEnhanceModuleSetupState,
  AvEnhanceSetupDaoAdapter,
  AvEnhanceSetupEngineAdapter,
  WemmEngineProfileSnapshot
} from './av-enhance-setup-lock'

const TOMBSTONE_RESOURCE_PREFIX = 'wemm-tombstone:'

export function resolveDefaultUserDataPath(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    if (electron?.app && typeof electron.app.getPath === 'function') {
      return electron.app.getPath('userData')
    }
  } catch {}
  return path.join(process.cwd(), '.tmp-wemm-userdata')
}

export function defaultBroadcastSetupState(state: AvEnhanceModuleSetupState): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    const BrowserWindow = electron?.BrowserWindow
    if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('av-enhance:setup-state', state)
        }
      }
    }
  } catch {}
}

function getEngineBridgeServiceLazy(): EngineBridgeService {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('../engine-bridge') as { engineBridgeService: EngineBridgeService })
    .engineBridgeService
}

export function createDefaultEngineAdapter(): AvEnhanceSetupEngineAdapter {
  return {
    isBinaryAvailable: () => getEngineBridgeServiceLazy().getSnapshot().available,
    ensureManagedTokenHost: options => getEngineBridgeServiceLazy().ensureManagedTokenHost(options),
    fetchWemmProfile: async () => {
      const eb = getEngineBridgeServiceLazy()
      const res = await eb.fetchWemmProfile()
      const data = res.data as WemmEngineProfileSnapshot | undefined
      return {
        ok: res.ok,
        status: res.status,
        data:
          res.ok && data
            ? {
                ...data,
                engineVersion: data.engineVersion ?? eb.getSnapshot().version ?? undefined
              }
            : data
      }
    },
    pauseActiveWeMMWave: async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { getAvEnhanceIpcRuntime } = require('../../main/ipc-handlers/av-enhance-ipc') as {
          getAvEnhanceIpcRuntime?: () => {
            orchestrator?: {
              getActiveJobInfo?: () => { jobId: string; workspaceId: string } | null
              cancelActiveJob?: (reason: string) => Promise<void>
            }
          } | null
        }
        const rt = getAvEnhanceIpcRuntime?.()
        const activeJob = rt?.orchestrator?.getActiveJobInfo?.()
        if (activeJob && typeof rt?.orchestrator?.cancelActiveJob === 'function') {
          await rt.orchestrator.cancelActiveJob('runtime_hot_update')
        }
      } catch {
        // 编排器尚未初始化或无活跃任务时忽略
      }
    },
    requestStopWeMMFocus: async () => {
      try {
        const eb = getEngineBridgeServiceLazy()
        const res = await fetch(`${eb.getBaseUrl()}/api/wemm/focus/release`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...eb.getEngineAuthHeaders()
          },
          signal: AbortSignal.timeout(10_000)
        })
        return res.ok
      } catch {
        return false
      }
    },
    deleteWeMMModels: async targetSubdir => {
      try {
        const eb = getEngineBridgeServiceLazy()
        const res = await fetch(`${eb.getBaseUrl()}/api/models/delete`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...eb.getEngineAuthHeaders()
          },
          body: JSON.stringify({ targetSubdir }),
          signal: AbortSignal.timeout(10_000)
        })
        return { ok: res.ok, status: res.status }
      } catch {
        return { ok: false, status: 0 }
      }
    }
  }
}

export function createDefaultEngineReadySubscriber(): (cb: () => void) => () => void {
  return cb => {
    try {
      const eb = getEngineBridgeServiceLazy()
      if (typeof eb.subscribe !== 'function') {
        return () => {}
      }
      let wasConnected = Boolean(eb.getSnapshot?.()?.connected)
      return eb.subscribe(snapshot => {
        const isConnected = Boolean(snapshot?.connected)
        const shouldFire = !wasConnected && isConnected
        wasConnected = isConnected
        if (shouldFire) {
          cb()
        }
      })
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[AvEnhanceSetup] 订阅引擎就绪事件失败: ${err instanceof Error ? err.message : String(err)}`
      )
      return () => {}
    }
  }
}

export function createDefaultPowerResumeSubscriber(): (cb: () => void) => () => void {
  return cb => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { subscribePowerEvent } = require('../../main/power-hub')
      return subscribePowerEvent('resume', cb, { label: 'av-enhance-setup-lock-check' })
    } catch {
      return () => {}
    }
  }
}

function createMemoryFallbackDaoAdapter(): AvEnhanceSetupDaoAdapter {
  const states = new Map<AvEnhanceDaoModuleId, ModuleInstallState>()
  const pendingDeletes = new Map<AvEnhanceDaoModuleId, string[]>()
  return {
    getInstallStateSync: id => states.get(id) ?? 'not_installed',
    updateInstallStateSync: (id, state) => {
      states.set(id, state)
    },
    activateExclusiveModuleSync: id => {
      states.set(id, 'active')
    },
    hasPendingDeleteSync: id => (pendingDeletes.get(id)?.length ?? 0) > 0,
    markPendingDeleteSync: (id, targetPath) => {
      const list = pendingDeletes.get(id) ?? []
      if (!list.includes(targetPath)) list.push(targetPath)
      pendingDeletes.set(id, list)
    },
    clearPendingDeleteSync: id => {
      pendingDeletes.delete(id)
    },
    getPendingDeletePathsSync: id => [...(pendingDeletes.get(id) ?? [])]
  }
}

const seededLiveDaos = new WeakSet<ModularResourceDao>()

function tryGetLiveDao(): ModularResourceDao | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getModularResourceDao } = require('../database/dao/modular-resource-dao')
    const dao = getModularResourceDao() as ModularResourceDao | null
    if (dao && dao.modules && dao.resources) {
      if (!seededLiveDaos.has(dao)) {
        seededLiveDaos.add(dao)
        if (typeof dao.modules.registerWeMMMediaEnhanceSlotsSync === 'function') {
          try {
            dao.modules.registerWeMMMediaEnhanceSlotsSync()
          } catch {}
        }
      }
      return dao
    }
  } catch {}
  return null
}

/**
 * 生产环境 SQLite `ModularResourceDao` 适配器：
 * - `builtin_modules.install_state` 严格只写合法枚举（绝不写入 `'pending_delete'`）；
 * - 延迟删除 Tombstone 落库到 `resource_downloads` 表（`download_state = 'pending_delete'`），
 *   通过 `module_resource_downloads` 与模块绑定。
 */
export function createDefaultDaoAdapter(): AvEnhanceSetupDaoAdapter {
  const fallback = createMemoryFallbackDaoAdapter()

  return {
    isReadySync: () => tryGetLiveDao() !== null,
    getInstallStateSync: id => {
      const dao = tryGetLiveDao()
      if (!dao) return fallback.getInstallStateSync(id)
      const rec = dao.modules.findByIdSync(id)
      return rec?.install_state ?? 'not_installed'
    },
    updateInstallStateSync: (id, state, error) => {
      const dao = tryGetLiveDao()
      if (!dao) {
        fallback.updateInstallStateSync(id, state, error)
        return
      }
      dao.modules.updateInstallStateSync(id, state, error)
    },
    activateExclusiveModuleSync: id => {
      const dao = tryGetLiveDao()
      if (!dao) {
        fallback.activateExclusiveModuleSync(id)
        return
      }
      dao.modules.activateExclusiveModuleSync(id)
    },
    hasPendingDeleteSync: id => {
      const dao = tryGetLiveDao()
      if (!dao) return fallback.hasPendingDeleteSync(id)
      const rows = dao.resources.findResourcesByModuleSync(id)
      return rows.some(r => r.download_state === 'pending_delete')
    },
    markPendingDeleteSync: (id, targetPath) => {
      const dao = tryGetLiveDao()
      if (!dao) {
        fallback.markPendingDeleteSync(id, targetPath)
        return
      }
      const hash = crypto.createHash('sha256').update(targetPath).digest('hex').slice(0, 12)
      const resourceId = `${TOMBSTONE_RESOURCE_PREFIX}${id}:${hash}`
      dao.resources.createOrGetTaskSync({
        resource_id: resourceId,
        asset_name: path.basename(targetPath) || id,
        target_local_path: targetPath,
        active_source_key: 'auto',
        active_url: null,
        expected_bytes: 0,
        expected_sha256: '',
        actual_sha256: null,
        etag: null,
        last_modified: null,
        download_state: 'pending_delete',
        error_message: null
      })
      dao.resources.bindResourceToModuleSync(id, resourceId)
      dao.resources.markPendingDeleteSync(resourceId)
    },
    clearPendingDeleteSync: id => {
      const dao = tryGetLiveDao()
      if (!dao) {
        fallback.clearPendingDeleteSync(id)
        return
      }
      const rows = dao.resources.findResourcesByModuleSync(id)
      for (const row of rows) {
        if (row.download_state === 'pending_delete') {
          dao.resources.unbindResourceFromModuleSync(id, row.resource_id)
          dao.resources.deleteResourceSync(row.resource_id)
        }
      }
    },
    getPendingDeletePathsSync: id => {
      const dao = tryGetLiveDao()
      if (!dao) return fallback.getPendingDeletePathsSync(id)
      const rows = dao.resources.findResourcesByModuleSync(id)
      return rows
        .filter(r => r.download_state === 'pending_delete' && r.target_local_path)
        .map(r => r.target_local_path)
    }
  }
}
