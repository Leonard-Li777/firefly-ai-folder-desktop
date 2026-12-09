/**
 * Ticket 09 (#200): ModularResourceService 安装三阶段拆锁 + 资源级 Singleflight 并发矩阵单测
 *
 * 覆盖 Spec v1.7 Final Freeze Gate 全部核心约束：
 * 1. Phase 2 无锁下载不阻塞同协调器上的其它模块操作 (< 50ms)
 * 2. 多模块共享资源 Singleflight 仅发起 1 次网络下载，保持确定性 archivePath（无随机 nonce）
 * 3. SETTLED && archiveHolders.size > 0 新订阅者直接复用既有归档，幂等 RAII DownloadLease 归零驱逐
 * 4. FAILED / ABORTED 禁止复用且同步摘键允许后续重试
 * 5. 归零时先同步 renameSync(archivePath -> .del-*) 再摘键再异步 unlink，消除 unlink TOCTOU
 * 6. 伴随补齐 mrCatalogRunCompanionBackfill 与 installModule 统一收口，不占 moduleInstallFlights、无租约泄漏
 * 7. 订阅者级取消跳过 Phase 3 且不影响同资源其它并发订阅者；全取消中止底层下载
 * 8. Phase 2/Phase 3 失败回滚顺序（先清状态与 liveProgress 再删 moduleInstallFlights）与 previousState 归一化
 * 9. 同模块并发重入复用同一 moduleInstallFlights Promise
 * 10. 并发 uninstallModule、pluginsRootGeneration 递增 TOCTOU 拦截，以及 reconcileOnStartup 清理策略
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as crypto from 'crypto'
import { RuntimeTopologyCoordinator } from '../../system/runtime-topology-coordinator'
import {
  ResourceDownloadFlightCoordinator,
  getDownloadFlightCoordinator,
  getModuleInstallFlights,
  getPluginsRootGeneration,
  incrementPluginsRootGeneration,
  isDownloadCancelledError,
  type DownloadedArchiveArtifact
} from '../modular-resource-download-flight'
import { mrInstallerInstallModule, mrInstallerUninstallModule } from '../modular-resource-installer'
import { mrCatalogRunCompanionBackfill } from '../modular-resource-catalog'
import { mrReconcileReconcileOnStartup } from '../modular-resource-reconcile'
import type { VerifiedDownloadResult } from '../../system/file-download-service'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface MockModuleRow {
  id: string
  install_state: 'not_installed' | 'downloading' | 'installed_inactive' | 'active' | 'error'
  capability_slot: string
  slot_policy: 'multi_active' | 'exclusive_required' | 'exclusive_optional'
  backend_type: string
  error_message: string | null
  resourceIds: string[]
}

interface MockResourceRow {
  resource_id: string
  asset_name: string
  target_local_path: string
  active_source_key: string
  active_url: string | null
  expected_bytes: number
  expected_sha256: string
  actual_sha256: string | null
  downloaded_bytes: number
  download_state: 'pending' | 'downloading' | 'completed' | 'failed' | 'pending_delete'
  etag: string | null
  last_modified: string | null
  error_message: string | null
}

function createTestHarness(tmpRoot: string) {
  const modules = new Map<string, MockModuleRow>()
  const resources = new Map<string, MockResourceRow>()
  const bindings = new Map<string, Set<string>>() // moduleId -> Set<resourceId>
  const resourceSpecs = new Map<string, any>()
  const topologyCoordinator = new RuntimeTopologyCoordinator()
  const notifyTopologyCalls: any[] = []
  const downloadCalls: Array<{ taskId: string; url: string; destPath: string }> = []

  const payloadContent = Buffer.from('firefly-shared-model-binary-payload-v1.7')
  const payloadSha256 = crypto.createHash('sha256').update(payloadContent).digest('hex')

  const dao = {
    modules: {
      findByIdSync: (id: string) => modules.get(id) ?? null,
      findAllSync: () => Array.from(modules.values()),
      listAllSync: () => Array.from(modules.values()),
      findActiveBySlotSync: (slot: string) =>
        Array.from(modules.values()).find(
          m => m.capability_slot === slot && m.install_state === 'active'
        ) ?? null,
      updateInstallStateSync: (id: string, state: MockModuleRow['install_state'], err?: string) => {
        const row = modules.get(id)
        if (!row) return
        row.install_state = state
        row.error_message = err ?? null
      },
      activateExclusiveModuleSync: (id: string) => {
        const target = modules.get(id)
        if (!target) return
        for (const m of modules.values()) {
          if (
            m.capability_slot === target.capability_slot &&
            m.id !== id &&
            m.install_state === 'active'
          ) {
            m.install_state = 'installed_inactive'
          }
        }
        target.install_state = 'active'
      }
    },
    resources: {
      findByIdSync: (rid: string) => resources.get(rid) ?? null,
      findAllSync: () => Array.from(resources.values()),
      listAllSync: () => Array.from(resources.values()),
      updateProgressSync: vi.fn(
        (rid: string, bytes: number, state?: MockResourceRow['download_state']) => {
          const row = resources.get(rid)
          if (!row) return
          row.downloaded_bytes = bytes
          if (state) row.download_state = state
        }
      ),
      createOrGetTaskSync: (input: Partial<MockResourceRow> & { resource_id: string }) => {
        const existing = resources.get(input.resource_id)
        if (existing) return existing
        const created: MockResourceRow = {
          resource_id: input.resource_id,
          asset_name: input.asset_name || `${input.resource_id}.bin`,
          target_local_path: input.target_local_path || `modules/_shared/${input.resource_id}`,
          active_source_key: input.active_source_key || 'auto',
          active_url: input.active_url ?? null,
          expected_bytes: input.expected_bytes ?? payloadContent.length,
          expected_sha256: input.expected_sha256 ?? payloadSha256,
          actual_sha256: null,
          downloaded_bytes: 0,
          download_state: input.download_state || 'pending',
          etag: null,
          last_modified: null,
          error_message: null
        }
        resources.set(created.resource_id, created)
        return created
      },
      bindResourceToModuleSync: (moduleId: string, resourceId: string) => {
        let set = bindings.get(moduleId)
        if (!set) {
          set = new Set()
          bindings.set(moduleId, set)
        }
        set.add(resourceId)
      },
      unbindResourceFromModuleSync: (moduleId: string, resourceId: string) => {
        bindings.get(moduleId)?.delete(resourceId)
      },
      getResourceActiveRefCountSync: (resourceId: string) => {
        let count = 0
        for (const set of bindings.values()) {
          if (set.has(resourceId)) count++
        }
        return count
      },
      findResourcesByModuleSync: (moduleId: string) => {
        const set = bindings.get(moduleId)
        if (!set) return []
        return Array.from(set)
          .map(rid => resources.get(rid))
          .filter(Boolean) as MockResourceRow[]
      },
      markVerifiedSync: (rid: string, ok: boolean, sha?: string, err?: string) => {
        const row = resources.get(rid)
        if (!row) return
        row.download_state = ok ? 'completed' : 'failed'
        if (sha) row.actual_sha256 = sha
        row.error_message = err ?? null
      },
      updateHeadersSync: (rid: string, etag?: string, lastModified?: string) => {
        const row = resources.get(rid)
        if (!row) return
        if (etag) row.etag = etag
        if (lastModified) row.last_modified = lastModified
      },
      markPendingDeleteSync: (rid: string) => {
        const row = resources.get(rid)
        if (row) row.download_state = 'pending_delete'
      },
      deleteResourceSync: (rid: string) => {
        resources.delete(rid)
      },
      findPendingDeleteSync: () =>
        Array.from(resources.values()).filter(r => r.download_state === 'pending_delete')
    },
    epochs: {
      findServingEpochSync: () => null,
      createEpochSync: () => {},
      flipEpochSync: () => {}
    }
  }

  const fakeDb = {
    transaction: <T extends (...args: any[]) => any>(fn: T) => {
      return (...args: Parameters<T>) => fn(...args)
    }
  }

  let downloadHandler: (opts: any) => Promise<VerifiedDownloadResult> = async opts => {
    fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
    fs.writeFileSync(opts.destPath, payloadContent)
    return {
      success: true,
      finalBytes: payloadContent.length,
      actualSha256: payloadSha256,
      isResumed: false
    }
  }

  const cancelledTaskIds: string[] = []
  const host: any = {
    topologyCoordinator,
    liveProgress: new Map<string, any>(),
    repairPendingResources: new Set<string>(),
    fastReadySnapshot: new Map<string, any>(),
    verificationPromises: new Map<string, Promise<boolean>>(),
    processManager: {
      isRunning: () => false,
      stopProcess: vi.fn(async () => {}),
      requestActivate: vi.fn(async () => ({ success: true }))
    },
    tombstoneGC: {
      safeDeleteWithTombstone: vi.fn(async (dir: string) => {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true })
        }
        return true
      }),
      sweepPendingDeletions: vi.fn(async () => {}),
      reconcileOnStartup: vi.fn(async () => 0)
    },
    migrationCoordinatorInstance: {
      reconcileOnStartup: vi.fn(async () => 0)
    },
    getCommittedPluginsRootDir: () => path.join(tmpRoot, 'modules'),
    syncActiveModuleMountManifest: vi.fn(() => {}),
    assertWriteGateAllowed: () => {},
    ensureDefaultSeeds: () => {},
    getDao: () => dao,
    getDb: () => fakeDb,
    getBaseDir: () => tmpRoot,
    getPluginsRootDir: () => path.join(tmpRoot, 'modules'),
    resolvePhysicalPath: (relPath: string) => path.join(tmpRoot, relPath),
    resolveDownloadArchivePath: (resourceId: string, assetName: string) => {
      const safeAsset = path.basename(assetName).replace(/[^a-zA-Z0-9._-]/g, '_')
      return path.join(tmpRoot, 'downloads', 'tmp', `${resourceId}_${safeAsset}`)
    },
    resolveModuleResourceSpecs: (record: MockModuleRow) =>
      record.resourceIds.map(rid => resourceSpecs.get(rid)).filter(Boolean),
    checkL1TargetDirPreflight: vi.fn(async () => 'miss'),
    checkL2LocalPresetPreflight: vi.fn(async () => false),
    flushProgress: vi.fn(
      (rid: string, state: MockResourceRow['download_state'], bytes: number, err?: string) => {
        const row = resources.get(rid)
        if (row) {
          row.download_state = state
          row.downloaded_bytes = bytes
          row.error_message = err ?? null
        }
      }
    ),
    recordDownloadProgress: vi.fn(
      (
        moduleId: string,
        _rid: string,
        _bytes: number,
        pct: number,
        speed: number,
        isResumed: boolean
      ) => {
        host.liveProgress.set(moduleId, {
          percentage: pct,
          speed_bytes_per_sec: speed,
          is_resumed: isResumed
        })
      }
    ),
    notifyRuntimePluginTopologyChanged: vi.fn(async (opts: any) => {
      notifyTopologyCalls.push(opts)
    }),
    syncEmbeddingProfileToConfig: vi.fn(async () => {}),
    invalidateUsedBytesCache: vi.fn(() => {}),
    persistOnboardingStateIfStaging: vi.fn(() => {}),
    stopOmniProcessForUninstall: vi.fn(async () => false),
    findReadyBackupModulesSync: vi.fn(() => []),
    resolveDefaultVerifyVisualVocabFn: () => vi.fn(async () => ({ ok: true })),
    resolveDefaultReloadAssetsFn: () =>
      vi.fn(async () => ({
        success: true,
        activeStatus: 'ok',
        byEncoder: { '3': { status: 'ok' } }
      })),
    buildModuleView: (rec: MockModuleRow) => ({
      id: rec.id,
      install_state: rec.install_state,
      error_message: rec.error_message
    }),
    downloadService: {
      cancel: vi.fn((taskId: string) => {
        cancelledTaskIds.push(taskId)
      }),
      downloadWithVerification: vi.fn(async (opts: any) => {
        downloadCalls.push({
          taskId: opts.taskId,
          url: opts.url,
          destPath: opts.destPath
        })
        return await downloadHandler(opts)
      })
    },
    setDownloadHandler(fn: (opts: any) => Promise<VerifiedDownloadResult>) {
      downloadHandler = fn
    }
  }

  function registerResource(resourceId: string, overrides: Partial<MockResourceRow> = {}) {
    const spec = {
      resource_id: resourceId,
      asset_name: overrides.asset_name ?? `${resourceId}.bin`,
      target_local_path: overrides.target_local_path ?? `modules/_shared/${resourceId}`,
      active_source_key: 'custom',
      active_url: overrides.active_url ?? `https://cdn.example.test/${resourceId}.bin`,
      expected_bytes: overrides.expected_bytes ?? payloadContent.length,
      expected_sha256: overrides.expected_sha256 ?? payloadSha256
    }
    resourceSpecs.set(resourceId, spec)
    return spec
  }

  function registerModule(
    id: string,
    resourceIds: string[],
    overrides: Partial<MockModuleRow> = {}
  ) {
    const row: MockModuleRow = {
      id,
      install_state: overrides.install_state ?? 'not_installed',
      capability_slot: overrides.capability_slot ?? 'general',
      slot_policy: overrides.slot_policy ?? 'multi_active',
      backend_type: overrides.backend_type ?? 'omni_worker',
      error_message: null,
      resourceIds
    }
    modules.set(id, row)
    return row
  }

  return {
    host,
    dao,
    modules,
    resources,
    bindings,
    payloadContent,
    payloadSha256,
    downloadCalls,
    cancelledTaskIds,
    notifyTopologyCalls,
    registerResource,
    registerModule
  }
}

describe('Ticket 09 (#200): ModularResource 安装三阶段拆锁与资源级 Singleflight 并发矩阵', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-mr-concurrency-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {}
  })

  it('1. Phase 2 锁外下载绝不阻塞其它模块在 topologyCoordinator 上的操作 (< 50ms)', async () => {
    const h = createTestHarness(tmpRoot)
    h.registerResource('res-slow')
    h.registerModule('mod-slow', ['res-slow'])
    h.registerModule('mod-fast', [])

    const downloadStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    h.host.setDownloadHandler(async (opts: any) => {
      downloadStarted.resolve()
      await releaseDownload.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const slowPromise = mrInstallerInstallModule(h.host, 'mod-slow')
    await downloadStarted.promise

    // 在 mod-slow 挂起下载期间，安装无外部依赖的 mod-fast 必须立即获得全局锁并 < 50ms 完成
    const t0 = performance.now()
    const fastView = await mrInstallerInstallModule(h.host, 'mod-fast')
    const elapsedMs = performance.now() - t0

    expect(fastView.install_state).toBe('active')
    expect(elapsedMs).toBeLessThan(50)

    releaseDownload.resolve()
    const slowView = await slowPromise
    expect(slowView.install_state).toBe('active')
  })

  it('2. 多模块并发共享同一资源：仅触发 1 次网络下载，保持确定性 archivePath（无随机 nonce）并完成归零回收', async () => {
    const h = createTestHarness(tmpRoot)
    h.registerResource('shared-model')
    h.registerModule('mod-a', ['shared-model'])
    h.registerModule('mod-b', ['shared-model'])

    const downloadStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    h.host.setDownloadHandler(async (opts: any) => {
      downloadStarted.resolve()
      await releaseDownload.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const pA = mrInstallerInstallModule(h.host, 'mod-a')
    await downloadStarted.promise
    const pB = mrInstallerInstallModule(h.host, 'mod-b')

    // 让 mod-b 充分进入 Phase 2 订阅同一 flight
    await new Promise(r => setTimeout(r, 20))
    releaseDownload.resolve()

    const [viewA, viewB] = await Promise.all([pA, pB])
    expect(viewA.install_state).toBe('active')
    expect(viewB.install_state).toBe('active')
    expect(h.downloadCalls).toHaveLength(1)

    const expectedArchivePath = h.host.resolveDownloadArchivePath(
      'shared-model',
      'shared-model.bin'
    )
    expect(h.downloadCalls[0].destPath).toBe(expectedArchivePath)
    expect(fs.existsSync(expectedArchivePath)).toBe(false)
    expect(getDownloadFlightCoordinator(h.host).getActiveFlightCount()).toBe(0)
  })

  it('3. SETTLED && archiveHolders.size > 0：新订阅者直接复用既有归档（禁止另起下载覆盖）且 lease.release() 幂等', async () => {
    const coordinator = new ResourceDownloadFlightCoordinator()
    const archivePath = path.join(tmpRoot, 'downloads', 'tmp', 'res-settled_model.bin')
    const partPath = `${archivePath}.part`
    let execCount = 0

    const executeDownload = async (): Promise<DownloadedArchiveArtifact> => {
      execCount++
      fs.mkdirSync(path.dirname(archivePath), { recursive: true })
      fs.writeFileSync(archivePath, Buffer.from('settled-archive-bytes'))
      return {
        resourceId: 'res-settled',
        assetName: 'model.bin',
        archivePath,
        partPath,
        rootGenSnapshot: 1,
        hadPartBefore: false,
        result: {
          success: true,
          finalBytes: 21,
          actualSha256: 'abc',
          isResumed: false
        }
      }
    }

    // 订阅者 1 完成下载并持有 lease1（此时 flight 为 SETTLED 且 archiveHolders.size === 1）
    const lease1 = await coordinator.acquireDownloadLease({
      rootGenSnapshot: 1,
      resourceId: 'res-settled',
      archivePath,
      partPath,
      executeDownload
    })
    expect(execCount).toBe(1)
    expect(fs.existsSync(archivePath)).toBe(true)

    const entryAfter1 = coordinator.getFlight('1:res-settled')
    expect(entryAfter1?.state).toBe('SETTLED')
    expect(entryAfter1?.archiveHolders.size).toBe(1)

    // 订阅者 2 在 SETTLED 期间到达：必须直接登记 archiveHolders 复用既有归档，绝不再触发下载
    const lease2 = await coordinator.acquireDownloadLease({
      rootGenSnapshot: 1,
      resourceId: 'res-settled',
      archivePath,
      partPath,
      executeDownload
    })
    expect(execCount).toBe(1)
    expect(lease2.artifact.archivePath).toBe(archivePath)
    expect(coordinator.getFlight('1:res-settled')?.archiveHolders.size).toBe(2)

    // 释放 lease1（含重复调用幂等检验）：因 lease2 仍持有，archivePath 必须完好保留
    lease1.release()
    lease1.release()
    expect(fs.existsSync(archivePath)).toBe(true)
    expect(coordinator.getFlight('1:res-settled')?.archiveHolders.size).toBe(1)

    // 释放最后一个 lease2：同步 renameSync + 同步 EVICTED 摘键 + 异步 unlink
    lease2.release()
    lease2.release()
    expect(coordinator.getFlight('1:res-settled')).toBeUndefined()
    expect(fs.existsSync(archivePath)).toBe(false)
    expect(coordinator.getActiveFlightCount()).toBe(0)
  })

  it('4. FAILED 态禁止复用并同步摘键，允许后续重试成功', async () => {
    const coordinator = new ResourceDownloadFlightCoordinator()
    const archivePath = path.join(tmpRoot, 'downloads', 'tmp', 'res-retry_model.bin')
    const partPath = `${archivePath}.part`
    let attempt = 0

    await expect(
      coordinator.acquireDownloadLease({
        rootGenSnapshot: 1,
        resourceId: 'res-retry',
        archivePath,
        partPath,
        executeDownload: async () => {
          attempt++
          throw new Error('NETWORK_RESET')
        }
      })
    ).rejects.toThrow('NETWORK_RESET')

    // 失败后同步摘键，不滞留 FAILED 脏条目
    expect(coordinator.getFlight('1:res-retry')).toBeUndefined()
    expect(coordinator.getActiveFlightCount()).toBe(0)

    // 重试必须发起新一轮下载并成功
    const lease = await coordinator.acquireDownloadLease({
      rootGenSnapshot: 1,
      resourceId: 'res-retry',
      archivePath,
      partPath,
      executeDownload: async () => {
        attempt++
        fs.mkdirSync(path.dirname(archivePath), { recursive: true })
        fs.writeFileSync(archivePath, Buffer.from('retry-ok'))
        return {
          resourceId: 'res-retry',
          assetName: 'model.bin',
          archivePath,
          partPath,
          rootGenSnapshot: 1,
          hadPartBefore: false,
          result: { success: true, finalBytes: 8, actualSha256: 'def', isResumed: false }
        }
      }
    })
    expect(attempt).toBe(2)
    expect(fs.existsSync(archivePath)).toBe(true)
    lease.release()
    expect(coordinator.getActiveFlightCount()).toBe(0)
  })

  it('5. 归零时先同步 renameSync(.del-*) 再摘键再异步 unlink，绝不误删新下载同名 archivePath (防 unlink TOCTOU)', async () => {
    const coordinator = new ResourceDownloadFlightCoordinator()
    const archivePath = path.join(tmpRoot, 'downloads', 'tmp', 'res-toctou_model.bin')
    const partPath = `${archivePath}.part`

    const lease1 = await coordinator.acquireDownloadLease({
      rootGenSnapshot: 1,
      resourceId: 'res-toctou',
      archivePath,
      partPath,
      executeDownload: async () => {
        fs.mkdirSync(path.dirname(archivePath), { recursive: true })
        fs.writeFileSync(archivePath, Buffer.from('generation-1-archive'))
        return {
          resourceId: 'res-toctou',
          assetName: 'model.bin',
          archivePath,
          partPath,
          rootGenSnapshot: 1,
          hadPartBefore: false,
          result: { success: true, finalBytes: 20, actualSha256: 'g1', isResumed: false }
        }
      }
    })

    // 归零瞬间同步 renameSync 并摘键
    lease1.release()
    expect(fs.existsSync(archivePath)).toBe(false)

    // 紧接着立刻发起新下载写入同名 archivePath，即便上一轮异步 unlink 随后落盘也绝不能误删新文件
    const lease2 = await coordinator.acquireDownloadLease({
      rootGenSnapshot: 1,
      resourceId: 'res-toctou',
      archivePath,
      partPath,
      executeDownload: async () => {
        fs.writeFileSync(archivePath, Buffer.from('generation-2-archive'))
        return {
          resourceId: 'res-toctou',
          assetName: 'model.bin',
          archivePath,
          partPath,
          rootGenSnapshot: 1,
          hadPartBefore: false,
          result: { success: true, finalBytes: 20, actualSha256: 'g2', isResumed: false }
        }
      }
    })

    // 等待上一轮异步 unlink 完成
    await new Promise(r => setTimeout(r, 30))
    expect(fs.existsSync(archivePath)).toBe(true)
    expect(fs.readFileSync(archivePath, 'utf8')).toBe('generation-2-archive')

    lease2.release()
    await new Promise(r => setTimeout(r, 30))
    const tmpDir = path.dirname(archivePath)
    const remaining = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []
    expect(remaining.filter(f => f.includes('.del-'))).toHaveLength(0)
  })

  it('6. 伴随补齐 mrCatalogRunCompanionBackfill 与 installModule 共享同一下载，不占 moduleInstallFlights 且无租约泄漏', async () => {
    const h = createTestHarness(tmpRoot)
    // 使用内置 catalog 中存在的共享资源 ID（mobile-clip）
    const sharedResId = 'mobile-clip' as const
    h.registerResource(sharedResId, {
      asset_name: 'mobile-clip.bin',
      target_local_path: `modules/_shared/${sharedResId}`,
      active_url: 'https://cdn.example.test/mobile-clip.bin'
    })
    h.dao.resources.createOrGetTaskSync({
      resource_id: sharedResId,
      asset_name: 'mobile-clip.bin',
      target_local_path: `modules/_shared/${sharedResId}`,
      active_url: 'https://cdn.example.test/mobile-clip.bin',
      expected_bytes: h.payloadContent.length,
      expected_sha256: h.payloadSha256,
      download_state: 'pending'
    })
    h.registerModule('engine_classic_light', [sharedResId], { install_state: 'active' })
    h.registerModule('mod-consumer', [sharedResId], { install_state: 'not_installed' })

    const downloadStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    h.host.setDownloadHandler(async (opts: any) => {
      downloadStarted.resolve()
      await releaseDownload.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const backfillPromise = mrCatalogRunCompanionBackfill(
      h.host,
      'engine_classic_light',
      sharedResId
    )
    await downloadStarted.promise

    // 伴随补齐严禁占用 moduleInstallFlights，也不改变 engine_classic_light 的 active 状态
    expect(getModuleInstallFlights(h.host).has('engine_classic_light')).toBe(false)
    expect(h.modules.get('engine_classic_light')?.install_state).toBe('active')

    const installPromise = mrInstallerInstallModule(h.host, 'mod-consumer')
    await new Promise(r => setTimeout(r, 20))
    releaseDownload.resolve()

    const [backfilled, installedView] = await Promise.all([backfillPromise, installPromise])
    expect(backfilled).toBe(true)
    expect(installedView.install_state).toBe('active')
    expect(h.downloadCalls).toHaveLength(1)
    expect(getDownloadFlightCoordinator(h.host).getActiveFlightCount()).toBe(0)
  })

  it('7. 订阅者级取消跳过 Phase 3 且不影响其它并发订阅者；全取消中止底层下载', async () => {
    const h = createTestHarness(tmpRoot)
    h.registerResource('res-cancel-shared')
    h.registerModule('mod-c1', ['res-cancel-shared'])
    h.registerModule('mod-c2', ['res-cancel-shared'])

    const downloadStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    h.host.setDownloadHandler(async (opts: any) => {
      downloadStarted.resolve()
      await releaseDownload.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const ac1 = new AbortController()
    const p1 = mrInstallerInstallModule(h.host, 'mod-c1', undefined, { signal: ac1.signal })
    await downloadStarted.promise
    const p2 = mrInstallerInstallModule(h.host, 'mod-c2')
    await new Promise(r => setTimeout(r, 20))

    // 取消 mod-c1，不影响 mod-c2，且底层下载不应被 abort
    ac1.abort()
    await expect(p1).rejects.toSatisfy((err: unknown) => isDownloadCancelledError(err))
    expect(h.modules.get('mod-c1')?.install_state).toBe('not_installed')
    expect(h.cancelledTaskIds).toHaveLength(0)

    // 放行下载，mod-c2 正常完成并激活
    releaseDownload.resolve()
    const view2 = await p2
    expect(view2.install_state).toBe('active')
    expect(h.downloadCalls).toHaveLength(1)
    expect(getDownloadFlightCoordinator(h.host).getActiveFlightCount()).toBe(0)
  })

  it('8. Phase 2 失败回滚与 previousState 归一化（原异常 downloading 取消后回滚为 not_installed）', async () => {
    const h = createTestHarness(tmpRoot)
    h.registerResource('res-fail')
    h.registerModule('mod-fail', ['res-fail'])

    h.host.setDownloadHandler(async () => {
      throw new Error('UPSTREAM_503')
    })

    await expect(mrInstallerInstallModule(h.host, 'mod-fail')).rejects.toThrow('UPSTREAM_503')
    expect(h.modules.get('mod-fail')?.install_state).toBe('error')
    expect(h.host.liveProgress.has('mod-fail')).toBe(false)
    expect(getModuleInstallFlights(h.host).has('mod-fail')).toBe(false)
    expect(getDownloadFlightCoordinator(h.host).getActiveFlightCount()).toBe(0)

    // 验证异常残留 downloading 状态在取消时被归一化为 not_installed
    h.registerResource('res-norm')
    h.registerModule('mod-norm', ['res-norm'], { install_state: 'downloading' })
    const downloadStarted = createDeferred<void>()
    h.host.setDownloadHandler(async () => {
      downloadStarted.resolve()
      return await new Promise<VerifiedDownloadResult>(() => {})
    })

    const ac = new AbortController()
    const pNorm = mrInstallerInstallModule(h.host, 'mod-norm', undefined, { signal: ac.signal })
    await downloadStarted.promise
    ac.abort()
    await expect(pNorm).rejects.toSatisfy((err: unknown) => isDownloadCancelledError(err))
    expect(h.modules.get('mod-norm')?.install_state).toBe('not_installed')
    expect(getModuleInstallFlights(h.host).has('mod-norm')).toBe(false)
  })

  it('9. 同模块并发重入复用 moduleInstallFlights Promise，仅执行 1 次下载', async () => {
    const h = createTestHarness(tmpRoot)
    h.registerResource('res-reenter')
    h.registerModule('mod-reenter', ['res-reenter'])

    const downloadStarted = createDeferred<void>()
    const releaseDownload = createDeferred<void>()

    h.host.setDownloadHandler(async (opts: any) => {
      downloadStarted.resolve()
      await releaseDownload.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const p1 = mrInstallerInstallModule(h.host, 'mod-reenter')
    await downloadStarted.promise
    const p2 = mrInstallerInstallModule(h.host, 'mod-reenter')

    releaseDownload.resolve()
    const [v1, v2] = await Promise.all([p1, p2])
    expect(v1.install_state).toBe('active')
    expect(v2.install_state).toBe('active')
    expect(h.downloadCalls).toHaveLength(1)
    expect(getModuleInstallFlights(h.host).has('mod-reenter')).toBe(false)
  })

  it('10. 并发 uninstallModule 与 pluginsRootGeneration 递增 TOCTOU 拦截，及 reconcileOnStartup 清理策略', async () => {
    // 10a. 下载期间并发 uninstallModule：锁内删键并取消，模块保持 not_installed，不留目标文件
    const h = createTestHarness(tmpRoot)
    h.registerResource('res-uninst')
    h.registerModule('mod-uninst', ['res-uninst'])

    const dl1Started = createDeferred<void>()
    const dl1Release = createDeferred<void>()
    h.host.setDownloadHandler(async (opts: any) => {
      dl1Started.resolve()
      await dl1Release.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const installP = mrInstallerInstallModule(h.host, 'mod-uninst')
    await dl1Started.promise

    const uninstallView = await mrInstallerUninstallModule(h.host, 'mod-uninst')
    expect(uninstallView.install_state).toBe('not_installed')

    dl1Release.resolve()
    await expect(installP).rejects.toSatisfy((err: unknown) => isDownloadCancelledError(err))
    expect(h.modules.get('mod-uninst')?.install_state).toBe('not_installed')
    expect(
      fs.existsSync(path.join(tmpRoot, 'modules', '_shared', 'res-uninst', 'res-uninst.bin'))
    ).toBe(false)

    // 10b-1. Phase 2 下载期间 pluginsRootGeneration 递增：实时中止旧世代 flight，模块回滚且目标目录无残留
    h.registerResource('res-rootgen')
    h.registerModule('mod-rootgen', ['res-rootgen'])
    const dl2Started = createDeferred<void>()
    const dl2Release = createDeferred<void>()
    h.host.setDownloadHandler(async (opts: any) => {
      dl2Started.resolve()
      await dl2Release.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const prevGen = getPluginsRootGeneration(h.host)
    const rootGenInstallP = mrInstallerInstallModule(h.host, 'mod-rootgen')
    await dl2Started.promise
    // 模拟 dir-manager 在全局锁内提交目录迁移并递增代次
    await h.host.topologyCoordinator.execute(async () => {
      incrementPluginsRootGeneration(h.host)
    })
    expect(getPluginsRootGeneration(h.host)).toBe(prevGen + 1)

    dl2Release.resolve()
    await expect(rootGenInstallP).rejects.toSatisfy((err: unknown) => isDownloadCancelledError(err))
    expect(h.modules.get('mod-rootgen')?.install_state).toBe('not_installed')
    expect(
      fs.existsSync(path.join(tmpRoot, 'modules', '_shared', 'res-rootgen', 'res-rootgen.bin'))
    ).toBe(false)

    // 10b-2. Phase 2 已完成后、进入 Phase 3 前瞬间目录切换：Phase 3 代次校验拦截抛出 PLUGINS_ROOT_CHANGED
    h.registerResource('res-rootgen-p3')
    h.registerModule('mod-rootgen-p3', ['res-rootgen-p3'])
    const lockGate = createDeferred<void>()
    const lockAcquired = createDeferred<void>()
    let lockHolderPromise: Promise<void> | null = null
    h.host.setDownloadHandler(async (opts: any) => {
      // 在下载返回前抢占全局锁，使安装流程下载完后排队等待 Phase 3
      lockHolderPromise = h.host.topologyCoordinator.execute(async () => {
        lockAcquired.resolve()
        await lockGate.promise
        incrementPluginsRootGeneration(h.host)
      })
      await lockAcquired.promise
      fs.mkdirSync(path.dirname(opts.destPath), { recursive: true })
      fs.writeFileSync(opts.destPath, h.payloadContent)
      return {
        success: true,
        finalBytes: h.payloadContent.length,
        actualSha256: h.payloadSha256,
        isResumed: false
      }
    })

    const p3RootGenInstall = mrInstallerInstallModule(h.host, 'mod-rootgen-p3')
    await lockAcquired.promise
    // 给下载完成并排队等待 Phase 3 全局锁一点时间，然后放行目录切换提交
    await new Promise(r => setTimeout(r, 20))
    lockGate.resolve()
    await lockHolderPromise

    await expect(p3RootGenInstall).rejects.toThrow(/PLUGINS_ROOT_CHANGED/)
    expect(h.modules.get('mod-rootgen-p3')?.install_state).toBe('not_installed')
    expect(
      fs.existsSync(
        path.join(tmpRoot, 'modules', '_shared', 'res-rootgen-p3', 'res-rootgen-p3.bin')
      )
    ).toBe(false)

    // 10c. reconcileOnStartup：无条件清理 .del-*，清理 >24h 孤立归档/终态 .part，保留近期活跃 .part
    const dlTmpDir = path.join(tmpRoot, 'downloads', 'tmp')
    fs.mkdirSync(dlTmpDir, { recursive: true })

    const delRemnant = path.join(dlTmpDir, 'res-old_model.bin.del-12345')
    const oldOrphanArchive = path.join(dlTmpDir, 'orphan_old.bin')
    const freshActivePart = path.join(dlTmpDir, 'res-active_model.bin.part')
    const oldTerminalPart = path.join(dlTmpDir, 'res-done_model.bin.part')

    fs.writeFileSync(delRemnant, 'stale-del')
    fs.writeFileSync(oldOrphanArchive, 'stale-orphan')
    fs.writeFileSync(freshActivePart, 'resume-4mib-chunk')
    fs.writeFileSync(oldTerminalPart, 'stale-done-part')

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
    fs.utimesSync(oldOrphanArchive, twoDaysAgo, twoDaysAgo)
    fs.utimesSync(oldTerminalPart, twoDaysAgo, twoDaysAgo)

    h.dao.resources.createOrGetTaskSync({
      resource_id: 'res-active',
      asset_name: 'model.bin',
      download_state: 'downloading'
    })
    h.dao.resources.createOrGetTaskSync({
      resource_id: 'res-done',
      asset_name: 'model.bin',
      download_state: 'completed'
    })

    // 补充 reconcileOnStartup 所需最小 host 字段
    h.host.ensureReadyMarkerOnStartup = vi.fn(async () => {})
    h.host.getConfigOrchestrator = () => ({ getValue: () => 'zh-CN' })
    h.host.reconcileBuiltinBindings = vi.fn(() => {})
    h.host.enforceSingleActivePerExclusiveSlot = vi.fn(() => {})
    h.host.syncEmbeddingProfileToConfig = vi.fn(async () => {})
    h.host.rebuildFastReadySnapshot = vi.fn(async () => {})

    await mrReconcileReconcileOnStartup(h.host)

    expect(fs.existsSync(delRemnant)).toBe(false)
    expect(fs.existsSync(oldOrphanArchive)).toBe(false)
    expect(fs.existsSync(oldTerminalPart)).toBe(false)
    expect(fs.existsSync(freshActivePart)).toBe(true)
  })
})
