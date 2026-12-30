/**
 * 无库首装暂存态（DB-less Onboarding Mode）单元测试
 *
 * 覆盖 ADR-0083 / universal-package-dynamic-dual-region-routing-spec.md §2.3 延迟建库场景：
 * 1. REGION_CONFIRMED=false（databaseService.db 为 null）期间零 .db 落盘，ModularResourceService 正常安装、激活、列表与挂载快照；
 * 2. 同进程内 bootRegion() 打开正式区域主库后，内存暂存态无损同步至正式主库并释放内存库、清理 _onboarding_state.json；
 * 3. 跨 await 持有的 getDao() 代理在正式库就绪后自动切换指向正式库，不报连接已关闭错误；
 * 4. 跨进程重启后（进程 1 首装退出 → 进程 2 登录建库），从 _onboarding_state.json 无损回灌正式主库；
 * 5. 排他槽位与已有 serving epoch 的幂等保护，不触发唯一索引冲突。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { ModularResourceService } from '../../system/modular-resource-service-core'
import {
  ONBOARDING_STATE_FILENAME,
  applyOnboardingSnapshotToDb,
  readOnboardingStagingSnapshot
} from '../modular-resource-onboarding-staging'

function createFreshRealDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function listDbFilesRecursively(dir: string): string[] {
  const results: string[] = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listDbFilesRecursively(full))
    } else if (
      entry.name.endsWith('.db') ||
      entry.name.endsWith('.db-wal') ||
      entry.name.endsWith('.db-shm')
    ) {
      results.push(full)
    }
  }
  return results
}

describe('ModularResourceService 无库首装暂存态与延迟建库交接', () => {
  let tmpRoot: string
  let pluginsRoot: string
  let servicesToCleanup: ModularResourceService[]
  let dbsToClose: Database.Database[]

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-onboarding-staging-'))
    pluginsRoot = path.join(tmpRoot, 'modules')
    fs.mkdirSync(pluginsRoot, { recursive: true })
    servicesToCleanup = []
    dbsToClose = []
  })

  afterEach(() => {
    for (const svc of servicesToCleanup) {
      svc.cleanupForTesting()
    }
    for (const db of dbsToClose) {
      try {
        db.close()
      } catch {}
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {}
  })

  it('AC 1: databaseService.db 为 null 时不抛「数据库尚未初始化」，零 .db 落盘且可正常查询/写入/落盘暂存 JSON', () => {
    let realDb: Database.Database | null = null
    const service = new ModularResourceService({
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.configureRuntimeDependencies({ getDb: () => realDb })

    // 1. 列表查询不抛错且完成默认种子补灌
    const modules = service.listModules()
    expect(modules.length).toBeGreaterThan(0)
    expect(service.isUsingStagingDb()).toBe(true)

    // 2. 写入模拟已安装资源、模块激活态与 serving epoch
    const dao = service.getDao()
    dao.resources.createOrGetTaskSync({
      resource_id: 'gemma-embed',
      asset_name: 'gemma-embed.zip',
      target_local_path: 'modules/_shared/gemma-embed',
      active_source_key: 'auto',
      active_url: 'https://example.com/gemma-embed.zip',
      expected_bytes: 1024,
      expected_sha256: 'a'.repeat(64),
      download_state: 'completed'
    })
    dao.resources.bindResourceToModuleSync('engine_gemma_unified', 'gemma-embed')
    dao.modules.activateExclusiveModuleSync('engine_gemma_unified')
    dao.epochs.createEpochSync({
      epoch: 1,
      module_id: 'engine_gemma_unified',
      text_dim: 768,
      image_dim: 768,
      status: 'serving',
      reindex_cursor: null
    })
    service.persistOnboardingStateIfStaging()

    // 3. 验证磁盘绝对零 .db 文件，但存在 _onboarding_state.json
    expect(listDbFilesRecursively(tmpRoot)).toEqual([])
    const stateFile = path.join(pluginsRoot, ONBOARDING_STATE_FILENAME)
    expect(fs.existsSync(stateFile)).toBe(true)

    const snapshot = readOnboardingStagingSnapshot(pluginsRoot)
    expect(snapshot).not.toBeNull()
    expect(
      snapshot!.modules.some(m => m.id === 'engine_gemma_unified' && m.install_state === 'active')
    ).toBe(true)
    expect(
      snapshot!.resources.some(
        r => r.resource_id === 'gemma-embed' && r.download_state === 'completed'
      )
    ).toBe(true)
    expect(snapshot!.epochs).toHaveLength(1)
  })

  it('AC 2 & AC 3: 同进程 bootRegion 打开正式区域主库后，暂存态无损同步且既有 dao 代理无缝切换至正式库', () => {
    let realDb: Database.Database | null = null
    const service = new ModularResourceService({
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.configureRuntimeDependencies({ getDb: () => realDb })

    // 在无库阶段先获取 dao 代理（模拟下载任务在 await 前捕获 dao）
    const longLivedDao = service.getDao()
    service.ensureDefaultSeeds()
    longLivedDao.resources.createOrGetTaskSync({
      resource_id: 'gemma-embed',
      asset_name: 'gemma-embed.zip',
      target_local_path: 'modules/_shared/gemma-embed',
      active_source_key: 'auto',
      active_url: 'https://example.com/gemma-embed.zip',
      expected_bytes: 2048,
      expected_sha256: 'b'.repeat(64),
      download_state: 'completed'
    })
    longLivedDao.resources.bindResourceToModuleSync('engine_gemma_unified', 'gemma-embed')
    longLivedDao.modules.activateExclusiveModuleSync('engine_gemma_unified')
    longLivedDao.epochs.createEpochSync({
      epoch: 1,
      module_id: 'engine_gemma_unified',
      text_dim: 768,
      image_dim: 768,
      status: 'serving',
      reindex_cursor: null
    })
    service.persistOnboardingStateIfStaging()
    expect(service.isUsingStagingDb()).toBe(true)

    // 模拟用户完成登录选区，bootRegion() 建立正式区域主库
    realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    service.syncPendingOnboardingStateToRealDb()

    // 1. 已切至正式库，暂存 JSON 已清理
    expect(service.isUsingStagingDb()).toBe(false)
    expect(fs.existsSync(path.join(pluginsRoot, ONBOARDING_STATE_FILENAME))).toBe(false)

    // 2. 正式库内模块、资源、绑定与 epoch 完整落库
    const modInReal = realDb
      .prepare('SELECT id, install_state FROM builtin_modules WHERE id = ?')
      .get('engine_gemma_unified') as { id: string; install_state: string } | undefined
    expect(modInReal?.install_state).toBe('active')

    const resInReal = realDb
      .prepare('SELECT resource_id, download_state FROM resource_downloads WHERE resource_id = ?')
      .get('gemma-embed') as { resource_id: string; download_state: string } | undefined
    expect(resInReal?.download_state).toBe('completed')

    const epochInReal = realDb
      .prepare("SELECT epoch, module_id, status FROM embedding_epochs WHERE status = 'serving'")
      .get() as { epoch: number; module_id: string; status: string } | undefined
    expect(epochInReal?.module_id).toBe('engine_gemma_unified')

    // 3. 此前在无库阶段捕获的 longLivedDao 继续写入不报错，且直接落到正式库
    longLivedDao.modules.updateInstallStateSync('perception_nsfw', 'active')
    const nsfwInReal = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('perception_nsfw') as { install_state: string } | undefined
    expect(nsfwInReal?.install_state).toBe('active')
  })

  it('AC 4: 跨进程恢复（进程 1 首装后退出，进程 2 直接登录建库）自动消费 _onboarding_state.json 回灌正式主库', () => {
    // 进程 1：无库首装并落盘暂存 JSON
    const proc1Service = new ModularResourceService({
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(proc1Service)
    proc1Service.configureRuntimeDependencies({ getDb: () => null })
    proc1Service.ensureDefaultSeeds()
    const dao1 = proc1Service.getDao()
    dao1.modules.activateExclusiveModuleSync('engine_classic_light')
    dao1.epochs.createEpochSync({
      epoch: 1,
      module_id: 'engine_classic_light',
      text_dim: 384,
      image_dim: 512,
      status: 'serving',
      reindex_cursor: null
    })
    proc1Service.persistOnboardingStateIfStaging()
    proc1Service.cleanupForTesting()

    expect(fs.existsSync(path.join(pluginsRoot, ONBOARDING_STATE_FILENAME))).toBe(true)

    // 进程 2：全新实例 + 正式主库直接就绪（从未创建 stagingDb）
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const proc2Service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(proc2Service)

    proc2Service.syncPendingOnboardingStateToRealDb()

    const mod = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_classic_light') as { install_state: string } | undefined
    expect(mod?.install_state).toBe('active')
    expect(fs.existsSync(path.join(pluginsRoot, ONBOARDING_STATE_FILENAME))).toBe(false)
  })

  it('AC 5: 目标库已存在同槽位激活模块与 serving epoch 时，回灌不触发唯一约束冲突', () => {
    const targetDb = createFreshRealDb()
    dbsToClose.push(targetDb)
    const service = new ModularResourceService({
      db: targetDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.ensureDefaultSeeds()

    // 目标库先激活 classic_light 并拥有 epoch=1
    const dao = service.getDao()
    dao.modules.activateExclusiveModuleSync('engine_classic_light')
    dao.epochs.createEpochSync({
      epoch: 1,
      module_id: 'engine_classic_light',
      text_dim: 384,
      image_dim: 512,
      status: 'serving',
      reindex_cursor: null
    })

    // 回灌一个包含 gemma_unified active 与另一个 serving epoch 的快照
    const res = applyOnboardingSnapshotToDb(targetDb, {
      version: 1,
      updatedAt: Date.now(),
      modules: [
        {
          id: 'engine_gemma_unified',
          install_state: 'active',
          selected_variant: null,
          install_path: null,
          installed_at: Date.now(),
          last_activated_at: Date.now(),
          user_consent: 0,
          user_config: null,
          config_json: null,
          error_message: null
        }
      ],
      resources: [],
      bindings: [],
      epochs: [
        {
          epoch: 1,
          module_id: 'engine_gemma_unified',
          text_dim: 768,
          image_dim: 768,
          status: 'serving',
          created_at: Date.now(),
          reindex_cursor: null
        }
      ]
    })

    expect(res.appliedModules).toBe(1)
    expect(res.appliedEpochs).toBe(0) // 不覆盖已有 serving epoch
    const activeBase = targetDb
      .prepare(
        "SELECT id FROM builtin_modules WHERE capability_slot = 'base_embedding' AND install_state = 'active'"
      )
      .all() as Array<{ id: string }>
    expect(activeBase).toEqual([{ id: 'engine_gemma_unified' }])
  })

  it('AC 6: 无库首装期清空全部模块状态后，persistOnboardingStateIfStaging 同步删除旧 _onboarding_state.json 防幽灵复活', () => {
    const service = new ModularResourceService({
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.configureRuntimeDependencies({ getDb: () => null })

    const dao = service.getDao()
    service.ensureDefaultSeeds()
    dao.modules.updateInstallStateSync('perception_nsfw', 'active')
    service.persistOnboardingStateIfStaging()

    const stateFile = path.join(pluginsRoot, ONBOARDING_STATE_FILENAME)
    expect(fs.existsSync(stateFile)).toBe(true)

    // 模拟卸载清空为初始态（无任何已安装模块与资源）
    service
      .getDb()
      .prepare(
        `UPDATE builtin_modules
         SET install_state = 'not_installed',
             installed_at = NULL,
             last_activated_at = NULL
         WHERE id = 'perception_nsfw'`
      )
      .run()
    service.persistOnboardingStateIfStaging()

    expect(fs.existsSync(stateFile)).toBe(false)
  })

  it('AC 7: reconcileBuiltinModuleBindingsSync 在对账前自动消费跨进程 _onboarding_state.json', () => {
    // 进程 1 落盘暂存快照
    const proc1 = new ModularResourceService({
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(proc1)
    proc1.configureRuntimeDependencies({ getDb: () => null })
    proc1.ensureDefaultSeeds()
    proc1.getDao().modules.activateExclusiveModuleSync('engine_gemma_unified')
    proc1.persistOnboardingStateIfStaging()
    proc1.cleanupForTesting()

    // 进程 2 直接调 reconcileBuiltinModuleBindingsSync（未先显式调 syncPendingOnboardingStateToRealDb）
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const proc2 = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(proc2)

    proc2.reconcileBuiltinModuleBindingsSync()

    const mod = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_gemma_unified') as { install_state: string } | undefined
    expect(mod?.install_state).toBe('active')
    expect(fs.existsSync(path.join(pluginsRoot, ONBOARDING_STATE_FILENAME))).toBe(false)
  })

  it('AC 8: 热更新重启后 resource_downloads 残留无主 downloading 且磁盘物理资产完好时，reconcileOnStartup 自愈为 completed 且保留 engine_gemma_unified 为 active', async () => {
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.ensureDefaultSeeds()

    const gemmaDir = path.join(pluginsRoot, '_shared', 'emb-391b9a03')
    fs.mkdirSync(gemmaDir, { recursive: true })
    fs.writeFileSync(path.join(gemmaDir, 'tokenizer.json'), Buffer.alloc(120_000, 1))
    fs.writeFileSync(path.join(gemmaDir, 'model_q4.onnx'), Buffer.alloc(1024, 2))
    fs.writeFileSync(path.join(gemmaDir, '.ready.json'), '{"version":1}')

    const dao = service.getDao()
    dao.resources.createOrGetTaskSync({
      resource_id: 'embeddinggemma-2-onnx',
      asset_name: 'emb-pro-391b9a03-1.1.1.zip',
      target_local_path: 'modules/_shared/emb-391b9a03',
      active_source_key: 'auto',
      download_state: 'downloading',
      expected_bytes: 293127351,
      expected_sha256: 'abc'
    })
    dao.resources.updateProgressSync('embeddinggemma-2-onnx', 293127351, 'downloading')
    dao.resources.bindResourceToModuleSync('engine_gemma_unified', 'embeddinggemma-2-onnx')
    dao.modules.activateExclusiveModuleSync('engine_gemma_unified')

    await service.reconcileOnStartup()

    const mod = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_gemma_unified') as { install_state: string } | undefined
    const res = realDb
      .prepare('SELECT download_state FROM resource_downloads WHERE resource_id = ?')
      .get('embeddinggemma-2-onnx') as { download_state: string } | undefined
    expect(res?.download_state).toBe('completed')
    expect(mod?.install_state).toBe('active')
  })

  it('AC 9: 后台对账重下在飞期间触发 reconcileOnStartup，不把既有物理目录完好的 active 模块打回 not_installed', async () => {
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.ensureDefaultSeeds()

    const gemmaDir = path.join(pluginsRoot, '_shared', 'emb-391b9a03')
    fs.mkdirSync(gemmaDir, { recursive: true })
    fs.writeFileSync(path.join(gemmaDir, 'current.json'), Buffer.alloc(120_000, 1))

    const dao = service.getDao()
    dao.resources.createOrGetTaskSync({
      resource_id: 'embeddinggemma-2-onnx',
      asset_name: 'emb-pro-391b9a03-1.1.1.zip',
      target_local_path: 'modules/_shared/emb-391b9a03',
      active_source_key: 'auto',
      download_state: 'downloading',
      expected_bytes: 293127351,
      expected_sha256: 'abc'
    })
    dao.resources.bindResourceToModuleSync('engine_gemma_unified', 'embeddinggemma-2-onnx')
    dao.modules.activateExclusiveModuleSync('engine_gemma_unified')

    // 模拟当前进程存在 embeddinggemma-2-onnx 的在飞下载
    const { getDownloadFlightCoordinator } = await import('../modular-resource-download-flight')
    const coordinator = getDownloadFlightCoordinator(service)
    let resolveFlight!: (v: any) => void
    const flightPromise = coordinator.acquireDownloadLease({
      rootGenSnapshot: 0,
      resourceId: 'embeddinggemma-2-onnx',
      archivePath: path.join(tmpRoot, 'downloads', 'tmp', 'emb.zip'),
      partPath: path.join(tmpRoot, 'downloads', 'tmp', 'emb.zip.part'),
      executeDownload: () =>
        new Promise(resolve => {
          resolveFlight = resolve
        })
    })

    try {
      await service.reconcileOnStartup()

      const mod = realDb
        .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
        .get('engine_gemma_unified') as { install_state: string } | undefined
      const res = realDb
        .prepare('SELECT download_state FROM resource_downloads WHERE resource_id = ?')
        .get('embeddinggemma-2-onnx') as { download_state: string } | undefined
      expect(res?.download_state).toBe('downloading')
      expect(mod?.install_state).toBe('active')
    } finally {
      resolveFlight({
        resourceId: 'embeddinggemma-2-onnx',
        assetName: 'emb-pro-391b9a03-1.1.1.zip',
        archivePath: path.join(tmpRoot, 'downloads', 'tmp', 'emb.zip'),
        partPath: path.join(tmpRoot, 'downloads', 'tmp', 'emb.zip.part'),
        rootGenSnapshot: 0,
        result: { finalBytes: 100, actualSha256: 'abc', isResumed: false },
        hadPartBefore: false
      })
      const lease = await flightPromise
      lease.release()
    }
  })

  it('AC 10: reconcileOnStartup 跳过由 AvEnhanceSetupService 独立管理的 WeMM media_enhance 槽位，不因无绑定资源误重置为 not_installed', async () => {
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.ensureDefaultSeeds()

    const dao = service.getDao()
    dao.modules.updateInstallStateSync('wemm-stage2-omni-0.9b', 'downloading')
    dao.modules.activateExclusiveModuleSync('wemm-stage3-video-2b')

    await service.reconcileOnStartup()

    const embedRow = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('wemm-stage2-omni-0.9b') as { install_state: string } | undefined
    const videoRow = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('wemm-stage3-video-2b') as { install_state: string } | undefined

    expect(embedRow?.install_state).toBe('downloading')
    expect(videoRow?.install_state).toBe('active')
  })

  it('AC 11: 同 userData 跨区域切换（共享 modules/_shared 物理资产已完整落盘，但新区域库 builtin_modules 为 not_installed 且无 Epoch）自动逆向自愈并遵守独占槽位约束', async () => {
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.setConfigOrchestrator({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'DEFAULT_LANGUAGE') return 'en-US'
        return undefined
      },
      updateValue: async () => {}
    })
    service.ensureDefaultSeeds()

    // 模拟 CN 已在共享 modules/_shared 下安装完 engine_gemma_unified + engine_classic_light + perception_nsfw 物理目录
    const { BUILTIN_PLUGIN_CATALOG_META } = await import('@firefly/shared')
    const writeReadyResource = (resourceId: keyof typeof BUILTIN_PLUGIN_CATALOG_META) => {
      const meta = BUILTIN_PLUGIN_CATALOG_META[resourceId]
      const dir = path.join(pluginsRoot, '_shared', meta.sharedSubDir)
      fs.mkdirSync(dir, { recursive: true })
      const minBytes = Math.max(meta.minPrimaryFileBytes ?? 0, 128 * 1024) + 1024
      const groups = meta.requiredFileGroups ?? [['model.onnx']]
      const selectedGroup = groups[0] ?? ['model.onnx']
      for (const fname of selectedGroup) {
        const full = path.join(dir, fname)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        if (fname === 'current.json') {
          fs.writeFileSync(full, JSON.stringify({ activeFile: 'model.ffp' }))
          fs.writeFileSync(path.join(dir, 'model.ffp'), Buffer.alloc(minBytes, 1))
        } else {
          fs.writeFileSync(full, Buffer.alloc(minBytes, 1))
        }
      }
      fs.writeFileSync(path.join(dir, '.ready.json'), JSON.stringify({ version: '1.0.0' }))
    }

    writeReadyResource('embeddinggemma-2-onnx')
    writeReadyResource('bekko-a8m')
    writeReadyResource('chinese-clip')
    writeReadyResource('mobile-clip')
    writeReadyResource('nsfw-mobilenetv2')
    writeReadyResource('nsfw-l3')

    // 初始 INTL 区域库所有模块均为 not_installed 且无 serving epoch
    service.reconcileBuiltinModuleBindingsSync()
    const beforeGemma = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_gemma_unified') as { install_state: string }
    expect(beforeGemma.install_state).toBe('not_installed')

    // 并发双调单飞保护：共享同一次 in-flight 执行，绝不把已激活的首选底座误降级为 installed_inactive
    const [healedA, healedB] = await Promise.all([
      service.healInstalledModulesFromDisk(),
      service.healInstalledModulesFromDisk()
    ])
    expect(healedA).toEqual(
      expect.arrayContaining(['engine_gemma_unified', 'engine_classic_light', 'perception_nsfw'])
    )
    expect(healedB).toEqual(healedA)

    const gemmaRow = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_gemma_unified') as { install_state: string }
    const classicRow = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('engine_classic_light') as { install_state: string }
    const nsfwRow = realDb
      .prepare('SELECT install_state FROM builtin_modules WHERE id = ?')
      .get('perception_nsfw') as { install_state: string }
    const epochRow = realDb
      .prepare(
        "SELECT epoch, module_id, text_dim, image_dim, status FROM embedding_epochs WHERE status = 'serving'"
      )
      .get() as
      | { epoch: number; module_id: string; text_dim: number; image_dim: number; status: string }
      | undefined

    // AI_EMBEDDING_PROFILE=gemma_unified -> gemma 激活，classic 落 installed_inactive 严守独占槽位
    expect(gemmaRow.install_state).toBe('active')
    expect(classicRow.install_state).toBe('installed_inactive')
    expect(nsfwRow.install_state).toBe('active')
    expect(epochRow).toEqual({
      epoch: 1,
      module_id: 'engine_gemma_unified',
      text_dim: 768,
      image_dim: 768,
      status: 'serving'
    })
  })

  it('AC 12: embedding_epochs 已存在非 serving 的 epoch=1 时，磁盘逆向自愈递增分配 epoch=2 不抛主键冲突', async () => {
    const realDb = createFreshRealDb()
    dbsToClose.push(realDb)
    const service = new ModularResourceService({
      db: realDb,
      baseDir: tmpRoot,
      pluginsRootDir: pluginsRoot
    })
    servicesToCleanup.push(service)
    service.setConfigOrchestrator({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified'
        if (key === 'DEFAULT_LANGUAGE') return 'en-US'
        return undefined
      },
      updateValue: async () => {}
    })
    service.ensureDefaultSeeds()

    // 预先插入一条 retired 的 epoch=1
    service.getDao().epochs.createEpochSync({
      epoch: 1,
      module_id: 'engine_classic_light',
      text_dim: 384,
      image_dim: 512,
      status: 'retired',
      reindex_cursor: null
    })

    const { BUILTIN_PLUGIN_CATALOG_META } = await import('@firefly/shared')
    const meta = BUILTIN_PLUGIN_CATALOG_META['embeddinggemma-2-onnx']
    const dir = path.join(pluginsRoot, '_shared', meta.sharedSubDir)
    fs.mkdirSync(dir, { recursive: true })
    const minBytes = Math.max(meta.minPrimaryFileBytes ?? 0, 128 * 1024) + 1024
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ activeFile: 'model.ffp' }))
    fs.writeFileSync(path.join(dir, 'model.ffp'), Buffer.alloc(minBytes, 1))
    fs.writeFileSync(path.join(dir, '.ready.json'), JSON.stringify({ version: '1.0.0' }))

    service.reconcileBuiltinModuleBindingsSync()
    const healed = await service.healInstalledModulesFromDisk()
    expect(healed).toContain('engine_gemma_unified')

    const servingRow = realDb
      .prepare("SELECT epoch, module_id, status FROM embedding_epochs WHERE status = 'serving'")
      .get() as { epoch: number; module_id: string; status: string } | undefined
    expect(servingRow).toEqual({
      epoch: 2,
      module_id: 'engine_gemma_unified',
      status: 'serving'
    })
  })
})
