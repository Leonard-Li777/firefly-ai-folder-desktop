import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import {
  DESKTOP_COMPAT_SNAPSHOT_FILENAME,
  applyRuntimeEngineStatusWriteback,
  computeModuleRuntimeCompatStatus,
  computeResourceCompatFingerprint,
  filterMountableResourcesAcyclic,
  readDesktopCompatSnapshot,
  recoverPendingApplyDirectories,
  runStartupAutoUpgradeQueue,
  runStartupCompatCheck,
  writeDesktopCompatSnapshotAtomic
} from '../compat-reconcile-coordinator'
import { getPendingApplyDir, stagePendingApplyDirectory } from '../../system/visual-vocab-txn'
import { PreflightBatchError, type PreflightBatchFn } from '../modular-resource-preflight'

function createDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE builtin_modules (
      id TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
    );
  `)
  return db
}

describe('Ticket 06: 冷启动分层体检、双因子缓存、分级写回与受限自动升级', () => {
  let tmpDir: string
  let sharedDir: string
  let snapshotPath: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ticket06-'))
    sharedDir = path.join(tmpDir, '_shared')
    fs.mkdirSync(sharedDir, { recursive: true })
    snapshotPath = path.join(tmpDir, DESKTOP_COMPAT_SNAPSHOT_FILENAME)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('AC-11d: 同版本二次冷启动双因子命中跳过预检且隔离态不复活；修改 .ffpc 前 178B 或 vocab_v.meta.json 触发增量预检；快照损坏自动重建', async () => {
    const resADir = path.join(sharedDir, 'res_a')
    const resBDir = path.join(sharedDir, 'res_b')
    fs.mkdirSync(resADir, { recursive: true })
    fs.mkdirSync(resBDir, { recursive: true })
    fs.writeFileSync(path.join(resADir, 'model.ffpc'), Buffer.alloc(300, 0x11))
    fs.writeFileSync(path.join(resADir, 'vocab_v.meta.json'), '{"rev":1}')
    fs.writeFileSync(path.join(resBDir, 'model.ffpc'), Buffer.alloc(300, 0x22))

    let callCount = 0
    const preflightFn: PreflightBatchFn = async req => {
      callCount++
      const results = req.items.map(item =>
        item.resourceId === 'res_b'
          ? {
              resourceId: item.resourceId,
              ok: false,
              compatState: 'incompatible' as const,
              diagnosticCode: 'FFPC_KEY_EPOCH_TOO_OLD'
            }
          : { resourceId: item.resourceId, ok: true, compatState: 'current' as const }
      )
      return {
        overallCompatState: results.some(r => r.compatState === 'incompatible')
          ? 'incompatible'
          : 'current',
        results
      }
    }

    // 1) 首次冷启动：全量预检
    const first = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.1.0',
      omniBinarySha256: 'omni-abc',
      builtinCatalogHash: 'cat-1',
      resources: [
        { resourceId: 'res_a', physicalDir: resADir },
        { resourceId: 'res_b', physicalDir: resBDir }
      ],
      preflightFn
    })
    expect(callCount).toBe(1)
    expect(first.preflightedResourceIds.sort()).toEqual(['res_a', 'res_b'])
    expect(first.snapshot.verdicts.res_b.compatState).toBe('upgrade_required')
    // 严格 2 字段快照落盘
    const rawDisk = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
    expect(Object.keys(rawDisk).sort()).toEqual(['preflightBuildId', 'verdicts'])

    // 2) 同版本二次冷启动：双因子命中跳过预检，且 res_b 隔离态不复活
    const second = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.1.0',
      omniBinarySha256: 'omni-abc',
      builtinCatalogHash: 'cat-1',
      resources: [
        { resourceId: 'res_a', physicalDir: resADir },
        { resourceId: 'res_b', physicalDir: resBDir }
      ],
      preflightFn
    })
    expect(callCount).toBe(1)
    expect(second.cacheHitResourceIds.sort()).toEqual(['res_a', 'res_b'])
    expect(second.preflightedResourceIds).toEqual([])
    expect(second.snapshot.verdicts.res_b.compatState).toBe('upgrade_required')

    // 3) 修改 res_a 的 .ffpc 前 178B 头部 -> 仅对 res_a 触发增量预检
    const patched = Buffer.alloc(300, 0x11)
    patched[10] = 0xff
    fs.writeFileSync(path.join(resADir, 'model.ffpc'), patched)
    const third = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.1.0',
      omniBinarySha256: 'omni-abc',
      builtinCatalogHash: 'cat-1',
      resources: [
        { resourceId: 'res_a', physicalDir: resADir },
        { resourceId: 'res_b', physicalDir: resBDir }
      ],
      preflightFn
    })
    expect(callCount).toBe(2)
    expect(third.preflightedResourceIds).toEqual(['res_a'])
    expect(third.cacheHitResourceIds).toEqual(['res_b'])

    // 4) 修改 vocab_v.meta.json -> 触发增量预检
    fs.writeFileSync(path.join(resADir, 'vocab_v.meta.json'), '{"rev":2}')
    const fourth = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.1.0',
      omniBinarySha256: 'omni-abc',
      builtinCatalogHash: 'cat-1',
      resources: [
        { resourceId: 'res_a', physicalDir: resADir },
        { resourceId: 'res_b', physicalDir: resBDir }
      ],
      preflightFn
    })
    expect(callCount).toBe(3)
    expect(fourth.preflightedResourceIds).toEqual(['res_a'])

    // 5) 快照 JSON 损坏 -> 自动重建不阻断启动
    fs.writeFileSync(snapshotPath, '{corrupted json!!!', 'utf8')
    expect(readDesktopCompatSnapshot(snapshotPath)).toBeNull()
    const rebuilt = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.1.0',
      omniBinarySha256: 'omni-abc',
      builtinCatalogHash: 'cat-1',
      resources: [{ resourceId: 'res_a', physicalDir: resADir }],
      preflightFn
    })
    expect(rebuilt.preflightedResourceIds).toEqual(['res_a'])
    expect(readDesktopCompatSnapshot(snapshotPath)?.verdicts.res_a.compatState).toBe('current')
  })

  it('AC-11e: 版本变更后预检遇 LOCAL_RUNTIME_UNAVAILABLE 严禁复用旧 preflightBuildId verdict，仅标内存 check_failed 且不触发自动重下', async () => {
    const resDir = path.join(sharedDir, 'res_x')
    fs.mkdirSync(resDir, { recursive: true })
    fs.writeFileSync(path.join(resDir, 'model.ffpc'), 'data')
    const fp = computeResourceCompatFingerprint(resDir)

    // 写入旧版本的快照（verdict = current）
    writeDesktopCompatSnapshotAtomic(snapshotPath, {
      preflightBuildId: 'old-build-id',
      verdicts: {
        res_x: { compatState: 'current', fingerprint: fp, updatedAt: new Date().toISOString() }
      }
    })

    const unavailableFn: PreflightBatchFn = async () => {
      throw new PreflightBatchError(
        'LOCAL_RUNTIME_UNAVAILABLE',
        'PREFLIGHT_SPAWN_FAILED',
        'omni unavailable'
      )
    }

    const res = await runStartupCompatCheck({
      snapshotPath,
      desktopVersion: '4.2.0',
      omniBinarySha256: 'omni-new',
      builtinCatalogHash: 'cat-2',
      resources: [{ resourceId: 'res_x', physicalDir: resDir }],
      preflightFn: unavailableFn
    })

    // 绝不复用旧 verdict，标为内存 check_failed，且不在 startupUpgradeRequiredResourceIds 中（不触发自动重下）
    expect(res.cacheHitResourceIds).toEqual([])
    expect(res.checkFailedResourceIds).toEqual(['res_x'])
    expect(res.startupUpgradeRequiredResourceIds).toEqual([])
    expect(res.snapshot.verdicts.res_x).toBeUndefined()
    // 磁盘上的旧快照不被覆盖（仍保留 old-build-id）
    expect(readDesktopCompatSnapshot(snapshotPath)?.preflightBuildId).toBe('old-build-id')
  })

  it('AC-11a & AC-12b: *.pending-apply 按持久化 allow_outdated_offline 复验成功落盘并提交 DB，DB 失败回滚目录保留 pending', async () => {
    const db = createDb()
    db.prepare(`INSERT INTO builtin_modules (id, version) VALUES ('mod_vis', '1.0.0')`).run()

    const destDir = path.join(sharedDir, 'chinese-clip')
    fs.mkdirSync(destDir, { recursive: true })
    fs.writeFileSync(path.join(destDir, 'marker.txt'), 'old-v1')

    const stagedSrc = path.join(tmpDir, 'staged-v2')
    fs.mkdirSync(stagedSrc, { recursive: true })
    fs.writeFileSync(path.join(stagedSrc, 'marker.txt'), 'new-v2-outdated-offline')

    await stagePendingApplyDirectory({
      stagingDir: stagedSrc,
      destDir,
      meta: {
        resourceId: 'chinese-clip',
        targetVersion: '1.5.0',
        purpose: 'manual-import',
        hashPolicy: 'allow_outdated_offline',
        preflightBuildId: 'build-1',
        createdAt: new Date().toISOString(),
        moduleVersions: [{ moduleId: 'mod_vis', version: '1.5.0' }]
      }
    })

    // 指纹计算绝不受 .pending-apply 干扰
    const fpBefore = computeResourceCompatFingerprint(destDir)
    expect(fpBefore).not.toBe('missing')

    const seenPolicies: string[] = []
    const invalidated: string[] = []

    // 1) 模拟 DB 事务失败 -> 回滚目录且保留 .pending-apply
    const failDbRes = await recoverPendingApplyDirectories({
      sharedDir,
      db,
      preflightFn: async req => {
        seenPolicies.push(req.hashPolicy)
        return {
          overallCompatState: 'compatible_outdated',
          results: [{ resourceId: 'chinese-clip', ok: true, compatState: 'compatible_outdated' }]
        }
      },
      commitModuleVersionTx: () => {
        throw new Error('SQLITE_BUSY')
      }
    })
    expect(seenPolicies).toEqual(['allow_outdated_offline'])
    expect(failDbRes[0].status).toBe('kept_on_db_error')
    expect(fs.readFileSync(path.join(destDir, 'marker.txt'), 'utf8')).toBe('old-v1')
    expect(fs.existsSync(getPendingApplyDir(destDir))).toBe(true)

    // 1.5) 本地预检服务不可用时同样保留 .pending-apply 不误删
    const unavailRes = await recoverPendingApplyDirectories({
      sharedDir,
      db,
      preflightFn: async () => {
        throw new PreflightBatchError(
          'LOCAL_RUNTIME_UNAVAILABLE',
          'PREFLIGHT_SPAWN_FAILED',
          'omni unavailable'
        )
      }
    })
    expect(unavailRes[0].status).toBe('kept_on_unavailable')
    expect(fs.existsSync(getPendingApplyDir(destDir))).toBe(true)

    // 2) 正常冷启动 -> 复验通过、换入目录、提交 DB、invalidate(r)
    const okRes = await recoverPendingApplyDirectories({
      sharedDir,
      db,
      preflightFn: async req => {
        expect(req.hashPolicy).toBe('allow_outdated_offline')
        return {
          overallCompatState: 'compatible_outdated',
          results: [{ resourceId: 'chinese-clip', ok: true, compatState: 'compatible_outdated' }]
        }
      },
      onInvalidateResource: id => invalidated.push(id)
    })

    expect(okRes[0].status).toBe('applied')
    expect(invalidated).toEqual(['chinese-clip'])
    expect(fs.readFileSync(path.join(destDir, 'marker.txt'), 'utf8')).toBe(
      'new-v2-outdated-offline'
    )
    expect(fs.existsSync(getPendingApplyDir(destDir))).toBe(false)
    const row = db.prepare(`SELECT version FROM builtin_modules WHERE id = 'mod_vis'`).get() as {
      version: string
    }
    expect(row.version).toBe('1.5.0')
    db.close()
  })

  it('两步无环减法白名单过滤：健康模块共享的健康资源不被不兼容模块误杀', () => {
    const res = filterMountableResourcesAcyclic({
      activeModules: [
        { moduleId: 'mod_healthy', requiredResourceIds: ['shared_ok', 'only_ok'] },
        { moduleId: 'mod_broken', requiredResourceIds: ['shared_ok', 'bad_res'] }
      ],
      verdicts: {
        shared_ok: {
          compatState: 'current',
          fingerprint: 'fp1',
          updatedAt: new Date().toISOString()
        },
        only_ok: {
          compatState: 'compatible_outdated',
          fingerprint: 'fp2',
          updatedAt: new Date().toISOString()
        },
        bad_res: {
          compatState: 'upgrade_required',
          fingerprint: 'fp3',
          updatedAt: new Date().toISOString()
        }
      },
      checkFailedResources: new Set()
    })

    expect(res.healthyModuleIds).toEqual(['mod_healthy'])
    expect(res.isolatedModuleIds).toEqual(['mod_broken'])
    expect(Array.from(res.mountableResourceIds).sort()).toEqual(['only_ok', 'shared_ok'])
  })

  it('AC-3c & AC-12a & AC-12d: 运行期分级写回将 ASSET_CORRUPT 持久化为 upgrade_required，瞬时故障仅标 check_failed 且成功挂载复位', async () => {
    const resVocabDir = path.join(sharedDir, 'chinese-clip')
    fs.mkdirSync(resVocabDir, { recursive: true })
    fs.writeFileSync(path.join(resVocabDir, 'vocab_v.meta.json'), '{"rev":99}')

    const checkFailed = new Set<string>(['res_recovered'])
    const writeback = await applyRuntimeEngineStatusWriteback({
      telemetry: {
        mountManifest: {
          mountedResources: ['res_recovered'],
          rejectedMounts: [
            { resourceId: 'res_transient', reasonCode: 'IO_TIMEOUT' },
            { resourceId: 'res_corrupt', reasonCode: 'FFPC_KEY_EPOCH_TOO_OLD' }
          ]
        },
        visualVocab: {
          byEncoder: {
            'chinese-clip': {
              resourceId: 'chinese-clip',
              state: 'ASSET_CORRUPT',
              reasonCode: 'ASSET_CORRUPT'
            }
          }
        }
      },
      snapshotPath,
      preflightBuildId: 'build-9',
      resolveResourceDir: id => path.join(sharedDir, id),
      checkFailedResources: checkFailed
    })

    expect(writeback.persistedUpgradeRequired.sort()).toEqual(['chinese-clip', 'res_corrupt'])
    expect(writeback.markedCheckFailed).toEqual(['res_transient'])
    expect(writeback.clearedCheckFailed).toEqual(['res_recovered'])
    expect(checkFailed.has('res_recovered')).toBe(false)
    expect(checkFailed.has('res_transient')).toBe(true)

    const diskSnap = readDesktopCompatSnapshot(snapshotPath)!
    expect(diskSnap.verdicts['chinese-clip'].compatState).toBe('upgrade_required')
    expect(diskSnap.verdicts['res_corrupt'].compatState).toBe('upgrade_required')
    expect(diskSnap.verdicts['res_transient']).toBeUndefined()
  })

  it('AC-12c: 受限自动升级队列对热重载失败置 pending_reload，远端无兼容版映射 UPDATE_DESKTOP_REQUIRED 停止重试', async () => {
    const destDir = path.join(sharedDir, 'res_auto')
    fs.mkdirSync(destDir, { recursive: true })
    fs.writeFileSync(path.join(destDir, 'model.ffpc'), 'old')

    const checkFailed = new Set<string>(['res_auto'])
    const pendingReload = new Set<string>()
    const stateEvents: Array<{ id: string; state: string; code?: string }> = []

    // 1) 热重载失败 -> 升级落盘成功但置内存态 pending_reload
    const outcomes1 = await runStartupAutoUpgradeQueue({
      startupUpgradeRequiredResourceIds: ['res_auto'],
      snapshotPath,
      preflightBuildId: 'build-10',
      checkFailedResources: checkFailed,
      pendingReloadModules: pendingReload,
      downloadToStagingFn: async () => {
        const stg = path.join(tmpDir, 'auto-stg-1')
        fs.mkdirSync(stg, { recursive: true })
        fs.writeFileSync(path.join(stg, 'model.ffpc'), 'new-v2')
        return { stagingDir: stg, destDir, moduleId: 'mod_auto', moduleVersion: '2.0.0' }
      },
      preflightFn: async req => {
        expect(req.hashPolicy).toBe('strict')
        return {
          overallCompatState: 'current',
          results: [{ resourceId: 'res_auto', ok: true, compatState: 'current' }]
        }
      },
      reloadRuntimeFn: async () => {
        throw new Error('IPC reload timeout')
      },
      onStateChange: (id, state, code) => stateEvents.push({ id, state, code })
    })

    expect(outcomes1[0].status).toBe('pending_reload')
    expect(pendingReload.has('mod_auto')).toBe(true)
    expect(checkFailed.has('res_auto')).toBe(false)
    expect(
      computeModuleRuntimeCompatStatus({
        moduleId: 'mod_auto',
        requiredResourceIds: ['res_auto'],
        verdicts: readDesktopCompatSnapshot(snapshotPath)!.verdicts,
        checkFailedResources: checkFailed
      })
    ).toBe('current')

    // 2) 远端无兼容版（FFPC_KEY_EPOCH_TOO_NEW）-> 映射 UPDATE_DESKTOP_REQUIRED 停止重试
    const outcomes2 = await runStartupAutoUpgradeQueue({
      startupUpgradeRequiredResourceIds: ['res_future'],
      snapshotPath,
      preflightBuildId: 'build-10',
      checkFailedResources: checkFailed,
      pendingReloadModules: pendingReload,
      downloadToStagingFn: async () => {
        const stg = path.join(tmpDir, 'auto-stg-2')
        fs.mkdirSync(stg, { recursive: true })
        return { stagingDir: stg, destDir: path.join(sharedDir, 'res_future') }
      },
      preflightFn: async () => ({
        overallCompatState: 'incompatible',
        results: [
          {
            resourceId: 'res_future',
            ok: false,
            compatState: 'incompatible',
            diagnosticCode: 'FFPC_KEY_EPOCH_TOO_NEW'
          }
        ]
      })
    })
    expect(outcomes2[0].status).toBe('failed')
    expect(outcomes2[0].userErrorCode).toBe('UPDATE_DESKTOP_REQUIRED')
  })

  it('跨泳道接缝回归: 兼容 Rust 原生 /api/v1/engine/status 遥测字段 (RejectedMount.reason & byEncoder[encoderId].code)', async () => {
    const snapshotPath = path.join(tmpDir, 'rust-wire-snap.json')
    const checkFailed = new Set<string>(['bekko-a8m'])

    // 严格还原 apps/omni/crates/omni-core/src/plugin_dir.rs 与 omni-vision/src/visual_vocab.rs 的真实 JSON 形态
    const wb = await applyRuntimeEngineStatusWriteback({
      telemetry: {
        mountManifest: {
          mountedResources: ['bekko-a8m'],
          rejectedMounts: [
            {
              resourceId: 'moss-tts',
              dir: '/shared/moss-tts',
              reason: '缺少文件 model.ffpc (No such file or directory)'
            },
            {
              resourceId: 'm5-tts',
              dir: '/shared/m5-tts',
              reason: 'IO_TIMEOUT: 磁盘暂忙'
            }
          ]
        },
        visualVocab: {
          activeVocabStatus: null,
          byEncoder: {
            '2': {
              encoderId: 2,
              status: 'corrupt',
              vocabStatus: null,
              code: 'ASSET_CORRUPT',
              error: 'ASSET_CORRUPT: encoder_id=2 词表丢码率超限'
            },
            '3': {
              encoderId: 3,
              status: 'stale',
              vocabStatus: null,
              code: 'VISUAL_VOCAB_STALE',
              error: 'VISUAL_VOCAB_STALE: bake_revision 低于硬下界'
            }
          }
        }
      },
      snapshotPath,
      preflightBuildId: 'build-rust-seam',
      resolveResourceDir: () => null,
      checkFailedResources: checkFailed
    })

    // moss-tts (物理缺失)、chinese-clip (encoderId=2 ASSET_CORRUPT)、mobile-clip (encoderId=3 VISUAL_VOCAB_STALE) 均持久化为 upgrade_required
    expect(wb.persistedUpgradeRequired).toEqual(
      expect.arrayContaining(['moss-tts', 'chinese-clip', 'mobile-clip'])
    )
    // m5-tts (IO_TIMEOUT) 仅标内存 check_failed，不污染持久快照
    expect(wb.markedCheckFailed).toContain('m5-tts')
    // bekko-a8m 成功挂载后清除 check_failed
    expect(wb.clearedCheckFailed).toContain('bekko-a8m')

    const persisted = readDesktopCompatSnapshot(snapshotPath)!
    expect(persisted.verdicts['moss-tts']?.compatState).toBe('upgrade_required')
    expect(persisted.verdicts['chinese-clip']?.compatState).toBe('upgrade_required')
    expect(persisted.verdicts['mobile-clip']?.compatState).toBe('upgrade_required')
    expect(persisted.verdicts['m5-tts']).toBeUndefined()
  })
})
