import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as crypto from 'crypto'
import JSZip from 'jszip'
import Database from 'better-sqlite3'
import {
  OfflinePackageService,
  OfflinePackageVerificationError,
  signManifest,
  toOfflineImportRejection
} from '../offline-package-service'
import type { IOfflinePackageHostService, OfflinePackageManifest } from '../offline-package-base'
import { BundlePromoter, PromotionError } from '../bundle-promoter'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { ModularResourceDao } from '../../database/dao/modular-resource-dao'
import { OfflinePackageDao } from '../offline-package-dao'
import { computeResourceDirSha256 } from '../deterministic-hasher'
import { getPendingApplyDir, readPendingApplyMeta } from '../../system/visual-vocab-txn'
import type { PreflightBatchFn } from '../preflight-batch-client'

function createKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  return { publicKey, privateKey }
}

function createTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

async function buildSignedSinglePackage(opts: {
  archivePath: string
  privateKey: string
  manifest: Record<string, unknown>
  files: Record<string, Buffer | string>
}): Promise<void> {
  const zip = new JSZip()
  const manifestJson = JSON.stringify(opts.manifest, null, 2)
  const sig = signManifest(manifestJson, opts.privateKey)
  zip.file('manifest.json', manifestJson)
  zip.file('manifest.sig', sig)
  for (const [entryPath, content] of Object.entries(opts.files)) {
    zip.file(entryPath, content)
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  fs.writeFileSync(opts.archivePath, buf)
}

describe('Ticket 05: 离线四层导入门禁流水线与 BundlePromoter 复用门禁', () => {
  let tmpDir: string
  let pluginsRoot: string
  let db: Database.Database
  let dao: ModularResourceDao
  let hostService: IOfflinePackageHostService
  let svc: OfflinePackageService
  const prevDesktopVer = process.env.FIREFLY_DESKTOP_VERSION

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ticket05-'))
    pluginsRoot = path.join(tmpDir, 'plugins')
    fs.mkdirSync(pluginsRoot, { recursive: true })
    db = createTestDb()
    dao = new ModularResourceDao(db)
    process.env.FIREFLY_DESKTOP_VERSION = '4.0.2'

    hostService = {
      getDao: () => dao,
      getDb: () => db,
      getPluginsRootDir: () => pluginsRoot,
      resolvePhysicalPath: (rel: string) => path.resolve(pluginsRoot, rel),
      getModule: (moduleId: string) => {
        const row = dao.modules.findByIdSync(moduleId)
        if (!row) return null
        return {
          id: row.id,
          name: row.id,
          version: row.version,
          installState: row.install_state as any,
          capabilitySlot: row.capability_slot as any,
          slotPolicy: row.slot_policy as any,
          backendType: row.backend_type as any,
          resources: []
        } as any
      }
    }
    svc = new OfflinePackageService(hostService)
  })

  afterEach(() => {
    if (prevDesktopVer === undefined) {
      delete process.env.FIREFLY_DESKTOP_VERSION
    } else {
      process.env.FIREFLY_DESKTOP_VERSION = prevDesktopVer
    }
    try {
      db.close()
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('AC-1: Layer 1 PLUGIN_CONTRACT_TOO_OLD 与 TOO_NEW / DESKTOP_VERSION 在零解压阶段精准双向分流', async () => {
    const { publicKey, privateKey } = createKeyPair()

    // 1) plugin_contract_version 过旧 -> REDOWNLOAD_PACKAGE_REQUIRED，且零解压（_staging 不创建）
    const oldPkg = path.join(tmpDir, 'too-old.ffp')
    await buildSignedSinglePackage({
      archivePath: oldPkg,
      privateKey,
      manifest: {
        version: 1,
        created_at: new Date().toISOString(),
        module: {
          module_id: 'plugin_test_old',
          name: 'Test Old',
          version: '1.0.0',
          min_desktop_version: '4.0.0',
          plugin_contract_version: 1
        },
        resources: [
          {
            resource_id: 'res_test_old',
            asset_name: 'model.bin',
            target_local_path: '_shared/res_test_old/model.bin'
          }
        ]
      },
      files: { '_shared/res_test_old/model.bin': 'dummy' }
    })

    const t0 = Date.now()
    let caughtOld: unknown
    try {
      await svc.importOfflinePackage(oldPkg, {
        rootPublicKey: publicKey,
        contractRange: { min: 2, max: 3 }
      })
    } catch (e) {
      caughtOld = e
    }
    const elapsedOld = Date.now() - t0
    expect(caughtOld).toBeInstanceOf(OfflinePackageVerificationError)
    expect(toOfflineImportRejection(caughtOld).userErrorCode).toBe('REDOWNLOAD_PACKAGE_REQUIRED')
    expect(fs.existsSync(path.join(pluginsRoot, '_staging'))).toBe(false)
    expect(elapsedOld).toBeLessThan(1000)

    // 2) plugin_contract_version 过新 -> UPDATE_DESKTOP_REQUIRED
    const newPkg = path.join(tmpDir, 'too-new.ffp')
    await buildSignedSinglePackage({
      archivePath: newPkg,
      privateKey,
      manifest: {
        version: 1,
        created_at: new Date().toISOString(),
        module: {
          module_id: 'plugin_test_new',
          name: 'Test New',
          version: '1.0.0',
          min_desktop_version: '4.0.0',
          plugin_contract_version: 999
        },
        resources: [
          {
            resource_id: 'res_test_new',
            asset_name: 'model.bin',
            target_local_path: '_shared/res_test_new/model.bin'
          }
        ]
      },
      files: { '_shared/res_test_new/model.bin': 'dummy' }
    })

    let caughtNew: unknown
    try {
      await svc.importOfflinePackage(newPkg, { rootPublicKey: publicKey })
    } catch (e) {
      caughtNew = e
    }
    expect(toOfflineImportRejection(caughtNew).userErrorCode).toBe('UPDATE_DESKTOP_REQUIRED')
    expect(fs.existsSync(path.join(pluginsRoot, '_staging'))).toBe(false)

    // 3) min_desktop_version 高于当前桌面端 -> UPDATE_DESKTOP_REQUIRED
    const highDesktopPkg = path.join(tmpDir, 'high-desktop.ffp')
    await buildSignedSinglePackage({
      archivePath: highDesktopPkg,
      privateKey,
      manifest: {
        version: 1,
        created_at: new Date().toISOString(),
        module: {
          module_id: 'plugin_test_desktop',
          name: 'Test Desktop',
          version: '1.0.0',
          min_desktop_version: '9.9.9',
          plugin_contract_version: 1
        },
        resources: [
          {
            resource_id: 'res_test_desktop',
            asset_name: 'model.bin',
            target_local_path: '_shared/res_test_desktop/model.bin'
          }
        ]
      },
      files: { '_shared/res_test_desktop/model.bin': 'dummy' }
    })

    let caughtDesktop: unknown
    try {
      await svc.importOfflinePackage(highDesktopPkg, { rootPublicKey: publicKey })
    } catch (e) {
      caughtDesktop = e
    }
    expect(toOfflineImportRejection(caughtDesktop).userErrorCode).toBe('UPDATE_DESKTOP_REQUIRED')
  })

  it('AC-1 & AC-10: Layer 2 FFPC_KEY_EPOCH_TOO_OLD / TOO_NEW 精准双向分流且零残留零脏写', async () => {
    const { publicKey, privateKey } = createKeyPair()
    const pkgPath = path.join(tmpDir, 'ffpc-pkg.ffp')
    await buildSignedSinglePackage({
      archivePath: pkgPath,
      privateKey,
      manifest: {
        version: 1,
        created_at: new Date().toISOString(),
        module: {
          module_id: 'plugin_ffpc_test',
          name: 'FFPC Test',
          version: '2.0.0'
        },
        resources: [
          {
            resource_id: 'res_ffpc_1',
            asset_name: 'res_ffpc_1',
            target_local_path: '_shared/res_ffpc_1'
          }
        ]
      },
      files: { '_shared/res_ffpc_1/model.ffpc': Buffer.from('FFPC-DUMMY') }
    })

    const oldEpochFn: PreflightBatchFn = async req => ({
      overallCompatState: 'incompatible',
      results: req.items.map(item => ({
        resourceId: item.resourceId,
        ok: false,
        compatState: 'incompatible',
        diagnosticCode: 'FFPC_KEY_EPOCH_TOO_OLD',
        message: 'key_epoch 0 retired'
      }))
    })

    let errOld: unknown
    try {
      await svc.importOfflinePackage(pkgPath, {
        rootPublicKey: publicKey,
        preflightFn: oldEpochFn
      })
    } catch (e) {
      errOld = e
    }
    expect(toOfflineImportRejection(errOld).userErrorCode).toBe('REDOWNLOAD_PACKAGE_REQUIRED')
    // 正式目录与 SQLite 零变更，staging 零残留
    expect(fs.existsSync(path.join(pluginsRoot, '_shared/res_ffpc_1'))).toBe(false)
    expect(dao.modules.findByIdSync('plugin_ffpc_test')).toBeNull()
    const stagingParent = path.join(pluginsRoot, '_staging')
    if (fs.existsSync(stagingParent)) {
      expect(fs.readdirSync(stagingParent)).toHaveLength(0)
    }

    const newEpochFn: PreflightBatchFn = async req => ({
      overallCompatState: 'incompatible',
      results: req.items.map(item => ({
        resourceId: item.resourceId,
        ok: false,
        compatState: 'incompatible',
        diagnosticCode: 'FFPC_KEY_EPOCH_TOO_NEW',
        message: 'key_epoch 99 unsupported'
      }))
    })

    let errNew: unknown
    try {
      await svc.importOfflinePackage(pkgPath, {
        rootPublicKey: publicKey,
        preflightFn: newEpochFn
      })
    } catch (e) {
      errNew = e
    }
    expect(toOfflineImportRejection(errNew).userErrorCode).toBe('UPDATE_DESKTOP_REQUIRED')
    expect(dao.modules.findByIdSync('plugin_ffpc_test')).toBeNull()
  })

  it('AC-7 & AC-12b: 健康高版本降级被 DOWNGRADE_REJECTED 拦截，upgrade_required 放行修复降级，EBUSY 走 .pending-apply 且不改 DB', async () => {
    const { publicKey, privateKey } = createKeyPair()

    // 预置本地已安装 2.0.0 版本
    dao.modules.upsertModuleSync({
      id: 'plugin_downgrade',
      version: '2.0.0',
      capability_slot: 'general' as any,
      slot_policy: 'multi_active' as any,
      backend_type: 'builtin' as any,
      install_state: 'active' as any,
      user_config: null,
      user_consent: 0
    })
    const existingDir = path.join(pluginsRoot, '_shared/res_dg')
    fs.mkdirSync(existingDir, { recursive: true })
    fs.writeFileSync(path.join(existingDir, 'old.txt'), 'v2')

    const v1Pkg = path.join(tmpDir, 'v1.ffp')
    await buildSignedSinglePackage({
      archivePath: v1Pkg,
      privateKey,
      manifest: {
        version: 1,
        created_at: new Date().toISOString(),
        module: {
          module_id: 'plugin_downgrade',
          name: 'DG',
          version: '1.5.0'
        },
        resources: [
          {
            resource_id: 'res_dg',
            asset_name: 'res_dg',
            target_local_path: '_shared/res_dg'
          }
        ]
      },
      files: { '_shared/res_dg/new.txt': 'v1.5' }
    })

    // 1) 健康态降级拦截
    let errDg: unknown
    try {
      await svc.importOfflinePackage(v1Pkg, {
        rootPublicKey: publicKey,
        getModuleCompatStatus: () => 'current'
      })
    } catch (e) {
      errDg = e
    }
    expect(toOfflineImportRejection(errDg).userErrorCode).toBe('DOWNGRADE_REJECTED')

    // 2) upgrade_required 允许修复降级，且遇 EBUSY 落盘 .pending-apply 且不提前改 DB
    const busyRename = async () => {
      const err: NodeJS.ErrnoException = new Error('EBUSY: resource busy or locked')
      err.code = 'EBUSY'
      throw err
    }

    const res = await svc.importOfflinePackage(v1Pkg, {
      rootPublicKey: publicKey,
      getModuleCompatStatus: () => 'upgrade_required',
      preflightBuildId: 'build-1234',
      preflightFn: async req => ({
        overallCompatState: 'compatible_outdated',
        results: req.items.map(i => ({
          resourceId: i.resourceId,
          ok: true,
          compatState: 'compatible_outdated',
          diagnosticCode: 'VISUAL_VOCAB_OUTDATED'
        }))
      }),
      renameDirFn: busyRename
    })

    expect(res.deferredApply).toBe(true)
    expect(res.compatState).toBe('compatible_outdated')
    expect(res.outdatedResources).toHaveLength(1)
    expect(res.outdatedResources?.[0].resourceId).toBe('res_dg')
    // DB 版本仍为 2.0.0（暂存期不提前改 DB）
    expect(dao.modules.findByIdSync('plugin_downgrade')?.version).toBe('2.0.0')
    // .pending-apply 已落盘且持久化 hashPolicy=allow_outdated_offline & purpose=manual-import
    const pendingDir = getPendingApplyDir(existingDir)
    expect(fs.existsSync(pendingDir)).toBe(true)
    const meta = readPendingApplyMeta(pendingDir)
    expect(meta?.purpose).toBe('manual-import')
    expect(meta?.hashPolicy).toBe('allow_outdated_offline')
    expect(meta?.moduleVersions?.[0]?.moduleId).toBe('plugin_downgrade')
    expect(meta?.moduleVersions?.[0]?.version).toBe('1.5.0')
  })

  it('AC-6: BundlePromoter 对 reusedResourceIds 100% 触发单次 preflightBatch 只读门禁（不兼容硬拒，滞后上报）', async () => {
    const offlineDao = new OfflinePackageDao(db)
    const stagingDir = path.join(tmpDir, 'promoter-staging')
    const baseDir = path.join(tmpDir, 'promoter-base')
    fs.mkdirSync(stagingDir, { recursive: true })
    fs.mkdirSync(baseDir, { recursive: true })

    // 预置已落盘共享资源（reused），写入真实目录 SHA-256 使 partitionResourcesByDiskState 归类为 reused
    const sharedDir = path.join(baseDir, 'modules', '_shared', 'shared_res')
    fs.mkdirSync(sharedDir, { recursive: true })
    fs.writeFileSync(path.join(sharedDir, 'model.ffpc'), 'REUSED-OLD')
    const sharedSha = await computeResourceDirSha256(sharedDir)
    const nowTs = Date.now()
    db.prepare(
      `INSERT INTO resource_downloads (
        resource_id, asset_name, target_local_path, active_source_key, active_url,
        download_state, expected_bytes, downloaded_bytes, expected_sha256, actual_sha256, created_at, updated_at
      ) VALUES (?, ?, ?, 'auto', '', 'completed', 10, 10, ?, ?, ?, ?)`
    ).run(
      'shared_res',
      'shared_res',
      'modules/_shared/shared_res',
      sharedSha,
      sharedSha,
      nowTs,
      nowTs
    )

    // staging 中放入新资源（created）
    const createdStageDir = path.join(stagingDir, 'modules', '_shared', 'new_res')
    fs.mkdirSync(createdStageDir, { recursive: true })
    fs.writeFileSync(path.join(createdStageDir, 'model.ffpc'), 'NEW-OK')
    const reusedStageDir = path.join(stagingDir, 'modules', '_shared', 'shared_res')
    fs.mkdirSync(reusedStageDir, { recursive: true })
    fs.writeFileSync(path.join(reusedStageDir, 'model.ffpc'), 'REUSED-OLD')

    offlineDao.createJob({
      job_id: 'job-1',
      job_type: 'IMPORT',
      status: 'PREPARED',
      archive_path: path.join(tmpDir, 'b1.ffp'),
      total_modules: 1
    })
    offlineDao.createJob({
      job_id: 'job-2',
      job_type: 'IMPORT',
      status: 'PREPARED',
      archive_path: path.join(tmpDir, 'b2.ffp'),
      total_modules: 1
    })

    // 准备暂存区模块目录
    const stagedModDir = path.join(stagingDir, 'mod_promoter_1')
    fs.mkdirSync(stagedModDir, { recursive: true })
    fs.writeFileSync(path.join(stagedModDir, 'manifest.json'), JSON.stringify({ version: '1.0.0' }))

    const incomingModules = [
      {
        moduleId: 'mod_promoter_1',
        version: '1.0.0',
        manifestRawBytes: JSON.stringify({ version: '1.0.0' }),
        capability_slot: 'general',
        slot_policy: 'multi_active',
        backend_type: 'builtin',
        resources: [
          {
            resource_id: 'shared_res',
            asset_name: 'shared_res',
            target_local_path: 'modules/_shared/shared_res',
            expected_sha256: sharedSha
          },
          {
            resource_id: 'new_res',
            asset_name: 'new_res',
            target_local_path: 'modules/_shared/new_res'
          }
        ]
      }
    ]

    // 1) reused 资源返回 incompatible -> 整包硬拒，零写入
    const seenIds: string[] = []
    let batchCalls = 0
    const rejectReusedFn: PreflightBatchFn = async req => {
      batchCalls++
      seenIds.push(...req.items.map(i => i.resourceId))
      return {
        overallCompatState: 'incompatible',
        results: req.items.map(i =>
          i.resourceId === 'shared_res'
            ? {
                resourceId: i.resourceId,
                ok: false,
                compatState: 'incompatible',
                diagnosticCode: 'FFPC_KEY_EPOCH_TOO_OLD'
              }
            : { resourceId: i.resourceId, ok: true, compatState: 'current' }
        )
      }
    }

    await expect(
      BundlePromoter.executePromotion({
        jobId: 'job-1',
        stagingDir,
        baseDir,
        incomingModules,
        dao: offlineDao,
        db,
        preflightFn: rejectReusedFn
      })
    ).rejects.toThrow(PromotionError)

    expect(batchCalls).toBe(1)
    expect(seenIds.sort()).toEqual(['new_res', 'shared_res'])
    expect(fs.existsSync(path.join(baseDir, 'modules', '_shared', 'new_res'))).toBe(false)
    expect(dao.modules.findByIdSync('mod_promoter_1')).toBeNull()

    // 2) reused 资源返回 compatible_outdated -> 放行并上报 compatible_outdated + outdatedResources
    const outdatedReusedFn: PreflightBatchFn = async req => ({
      overallCompatState: 'compatible_outdated',
      results: req.items.map(i =>
        i.resourceId === 'shared_res'
          ? {
              resourceId: i.resourceId,
              ok: true,
              compatState: 'compatible_outdated',
              diagnosticCode: 'VISUAL_VOCAB_OUTDATED'
            }
          : { resourceId: i.resourceId, ok: true, compatState: 'current' }
      )
    })

    const result = await BundlePromoter.executePromotion({
      jobId: 'job-2',
      stagingDir,
      baseDir,
      incomingModules,
      dao: offlineDao,
      db,
      preflightFn: outdatedReusedFn
    })

    expect(result.ok).toBe(true)
    expect(result.compatState).toBe('compatible_outdated')
    expect(result.reusedResourceIds).toContain('shared_res')
    expect(result.createdResourceIds).toContain('new_res')
    expect(result.outdatedResources.map(o => o.resourceId)).toContain('shared_res')
  })
})
