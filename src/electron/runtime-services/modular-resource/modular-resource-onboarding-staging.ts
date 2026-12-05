/**
 * ModularResourceService 无库首装暂存态（DB-less Onboarding Mode）
 *
 * 背景（ADR-0083 / universal-package-dynamic-dual-region-routing-spec.md §2.3）：
 * 单一通用母包将选区与建库延后到欢迎向导之后（REGION_CONFIRMED=false 时 databaseService.db 为 null，
 * 且严禁在 userData 下创建任何 .db 文件）。但欢迎向导 Step 5 需要完整执行核心检索引擎与选配插件的
 * 在线下载、离线包导入、smokeTest 挂载快照、状态激活与后台下载队列。
 *
 * 设计：
 * 1. 当正式区域主库尚未初始化时，按需创建纯内存 SQLite 暂存库（`:memory:`，零 .db 文件落盘），
 *    加载创世基线 GENESIS_V1_SCHEMA，100% 复用既有 DAO、下载管线、离线导入与 Omni 挂载快照逻辑；
 * 2. 关键状态变更（安装完成、激活、离线导入、卸载、终态进度落盘）同步原子落盘至
 *    `<pluginsRootDir>/_onboarding_state.json`，防止用户在欢迎向导完成与登录选区之间退出应用导致状态丢失；
 * 3. 当用户完成登录/离线授权、bootRegion() 建立正式区域主库（firefly-ai-folder_v4_{cn|intl}.db）后，
 *    同步在单事务内将内存暂存库或磁盘 `_onboarding_state.json` 的状态无损回灌至正式主库，
 *    释放内存暂存库并清理暂存 JSON；即使后台选配插件正处于下载中途也能无缝切到正式主库继续写入。
 *
 * 适用边界说明：
 * `offline_package_jobs` 暂未纳入快照（欢迎向导无库首装期仅承接 `OfflinePackageService` 直接导入，
 * 不开放导出；未来若离线导入接入 `BundlePromoter` 持久化任务表，需同步将 `offline_package_jobs` 纳入快照）。
 */

import * as fs from 'fs'
import * as path from 'path'
import BetterSqlite3 from 'better-sqlite3'
import type { Database } from 'better-sqlite3'
import { logger, LogCategory, EXCLUSIVE_CAPABILITY_SLOTS } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../database/database'

export const ONBOARDING_STATE_FILENAME = '_onboarding_state.json'

export interface StagedModuleRow {
  id: string
  install_state: string
  selected_variant: string | null
  install_path: string | null
  installed_at: number | null
  last_activated_at: number | null
  user_consent: number
  user_config: string | null
  config_json: string | null
  error_message: string | null
}

export interface StagedResourceRow {
  resource_id: string
  asset_name: string
  target_local_path: string
  active_source_key: string
  active_url: string | null
  expected_bytes: number
  downloaded_bytes: number
  expected_sha256: string
  actual_sha256: string | null
  etag: string | null
  last_modified: string | null
  download_state: string
  error_message: string | null
  created_at: number
  updated_at: number
}

export interface StagedBindingRow {
  module_id: string
  resource_id: string
  created_at: number
}

export interface StagedEpochRow {
  epoch: number
  module_id: string
  text_dim: number
  image_dim: number
  status: string
  created_at: number
  reindex_cursor: string | null
}

export interface OnboardingStagingSnapshot {
  version: 1
  updatedAt: number
  modules: StagedModuleRow[]
  resources: StagedResourceRow[]
  bindings: StagedBindingRow[]
  epochs: StagedEpochRow[]
}

const EXCLUSIVE_SLOT_SET = new Set<string>(EXCLUSIVE_CAPABILITY_SLOTS as readonly string[])

/**
 * 创建纯内存首装暂存库（零磁盘 .db 文件副作用）
 */
export function createOnboardingStagingDb(): Database {
  const db = new BetterSqlite3(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    db.exec(GENESIS_V1_SCHEMA)
    return db
  } catch (err) {
    try {
      db.close()
    } catch {}
    throw err
  }
}

/**
 * 从暂存库中提取所有有业务变更的模块化资源行快照
 */
export function extractOnboardingSnapshotFromDb(db: Database): OnboardingStagingSnapshot {
  const modules = db
    .prepare(
      `SELECT
        id, install_state, selected_variant, install_path, installed_at,
        last_activated_at, user_consent, user_config, config_json, error_message
       FROM builtin_modules
       WHERE install_state != 'not_installed'
          OR selected_variant IS NOT NULL
          OR install_path IS NOT NULL
          OR installed_at IS NOT NULL
          OR last_activated_at IS NOT NULL
          OR user_consent != 0
          OR user_config IS NOT NULL
          OR config_json IS NOT NULL
          OR error_message IS NOT NULL`
    )
    .all() as StagedModuleRow[]

  const resources = db
    .prepare(
      `SELECT
        resource_id, asset_name, target_local_path, active_source_key, active_url,
        expected_bytes, downloaded_bytes, expected_sha256, actual_sha256,
        etag, last_modified, download_state, error_message, created_at, updated_at
       FROM resource_downloads`
    )
    .all() as StagedResourceRow[]

  const bindings = db
    .prepare(
      `SELECT module_id, resource_id, created_at
       FROM module_resource_downloads`
    )
    .all() as StagedBindingRow[]

  const epochs = db
    .prepare(
      `SELECT epoch, module_id, text_dim, image_dim, status, created_at, reindex_cursor
       FROM embedding_epochs
       ORDER BY epoch ASC`
    )
    .all() as StagedEpochRow[]

  return {
    version: 1,
    updatedAt: Date.now(),
    modules,
    resources,
    bindings,
    epochs
  }
}

export function isSnapshotEmpty(snapshot: OnboardingStagingSnapshot): boolean {
  return (
    snapshot.modules.length === 0 &&
    snapshot.resources.length === 0 &&
    snapshot.bindings.length === 0 &&
    snapshot.epochs.length === 0
  )
}

export function getOnboardingStateFilePath(pluginsRootDir: string): string {
  return path.join(pluginsRootDir, ONBOARDING_STATE_FILENAME)
}

/**
 * 将内存暂存库快照原子落盘到 `<pluginsRootDir>/_onboarding_state.json`
 */
export function persistOnboardingStagingSnapshot(
  stagingDb: Database,
  pluginsRootDir: string
): boolean {
  if (!pluginsRootDir) return false
  try {
    const snapshot = extractOnboardingSnapshotFromDb(stagingDb)
    if (isSnapshotEmpty(snapshot)) {
      // 若内存暂存态已清空（例如用户卸载了全部首装模块），必须同步清理磁盘旧快照防止跨进程「幽灵复活」
      removeOnboardingStagingSnapshot(pluginsRootDir)
      return false
    }
    if (!fs.existsSync(pluginsRootDir)) {
      fs.mkdirSync(pluginsRootDir, { recursive: true })
    }
    const targetPath = getOnboardingStateFilePath(pluginsRootDir)
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf-8')
    try {
      fs.renameSync(tmpPath, targetPath)
    } catch (renameErr) {
      // Windows 极少数并发覆盖下退避一次直接写回
      try {
        fs.copyFileSync(tmpPath, targetPath)
        fs.unlinkSync(tmpPath)
      } catch {
        try {
          fs.unlinkSync(tmpPath)
        } catch {}
        throw renameErr
      }
    }
    return true
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, '[ModularResource] 写入无库首装暂存快照失败:', err)
    return false
  }
}

/**
 * 读取磁盘 `_onboarding_state.json`（损坏或版本不匹配时记录告警并返回 null）
 */
export function readOnboardingStagingSnapshot(
  pluginsRootDir: string
): OnboardingStagingSnapshot | null {
  if (!pluginsRootDir) return null
  const filePath = getOnboardingStateFilePath(pluginsRootDir)
  if (!fs.existsSync(filePath)) return null
  try {
    const raw = fs.readFileSync(filePath, 'utf-8')
    const parsed = JSON.parse(raw)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.modules) ||
      !Array.isArray(parsed.resources) ||
      !Array.isArray(parsed.bindings) ||
      !Array.isArray(parsed.epochs)
    ) {
      logger.warn(LogCategory.SYSTEM, `[ModularResource] 首装暂存快照格式非法，已忽略: ${filePath}`)
      return null
    }
    return parsed as OnboardingStagingSnapshot
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, `[ModularResource] 读取首装暂存快照失败 (${filePath}):`, err)
    return null
  }
}

/**
 * 清理已消费的磁盘 `_onboarding_state.json`
 */
export function removeOnboardingStagingSnapshot(pluginsRootDir: string): void {
  if (!pluginsRootDir) return
  const filePath = getOnboardingStateFilePath(pluginsRootDir)
  if (!fs.existsSync(filePath)) return
  try {
    fs.unlinkSync(filePath)
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, `[ModularResource] 清理首装暂存快照失败 (${filePath}):`, err)
  }
}

/**
 * 在单 SQLite 事务内将首装暂存快照无损回灌至目标库（正式区域主库或跨进程重建的内存暂存库）。
 *
 * 前置条件：调用方已完成 `ensureDefaultSeeds()`，保证 `builtin_modules` 种子行已存在。
 * 幂等保护：
 * - 不降级目标库中已处于 `completed` 的资源行；
 * - 激活排他槽位模块前先将目标库中同槽位其它 `active` 行降级为 `installed_inactive`，避免触发 `ux_exclusive_active_slot`；
 * - 目标库已存在 `serving` 向量代际时不覆盖 `embedding_epochs`，避免触发 `ux_one_serving_epoch`。
 */
export function applyOnboardingSnapshotToDb(
  targetDb: Database,
  snapshot: OnboardingStagingSnapshot
): {
  appliedModules: number
  appliedResources: number
  appliedBindings: number
  appliedEpochs: number
} {
  if (isSnapshotEmpty(snapshot)) {
    return { appliedModules: 0, appliedResources: 0, appliedBindings: 0, appliedEpochs: 0 }
  }

  let appliedModules = 0
  let appliedResources = 0
  let appliedBindings = 0
  let appliedEpochs = 0

  const tx = targetDb.transaction(() => {
    // 1. 回灌 resource_downloads（保护目标库已 completed 的记录不被降级）
    const findExistingRes = targetDb.prepare(
      'SELECT download_state FROM resource_downloads WHERE resource_id = ?'
    )
    const upsertRes = targetDb.prepare(
      `INSERT INTO resource_downloads (
        resource_id, asset_name, target_local_path, active_source_key, active_url,
        expected_bytes, downloaded_bytes, expected_sha256, actual_sha256,
        etag, last_modified, download_state, error_message, created_at, updated_at
      ) VALUES (
        @resource_id, @asset_name, @target_local_path, @active_source_key, @active_url,
        @expected_bytes, @downloaded_bytes, @expected_sha256, @actual_sha256,
        @etag, @last_modified, @download_state, @error_message, @created_at, @updated_at
      )
      ON CONFLICT(resource_id) DO UPDATE SET
        asset_name = excluded.asset_name,
        target_local_path = excluded.target_local_path,
        active_source_key = excluded.active_source_key,
        active_url = excluded.active_url,
        expected_bytes = excluded.expected_bytes,
        downloaded_bytes = excluded.downloaded_bytes,
        expected_sha256 = excluded.expected_sha256,
        actual_sha256 = excluded.actual_sha256,
        etag = excluded.etag,
        last_modified = excluded.last_modified,
        download_state = excluded.download_state,
        error_message = excluded.error_message,
        updated_at = excluded.updated_at`
    )

    for (const res of snapshot.resources) {
      const existing = findExistingRes.get(res.resource_id) as
        | { download_state: string }
        | undefined
      if (existing?.download_state === 'completed' && res.download_state !== 'completed') {
        continue
      }
      upsertRes.run(res)
      appliedResources++
    }

    // 2. 回灌 builtin_modules 状态（严格守卫排他槽位唯一激活索引）
    const findExistingMod = targetDb.prepare(
      'SELECT id, capability_slot, slot_policy FROM builtin_modules WHERE id = ?'
    )
    const deactivateExclusivePeers = targetDb.prepare(
      `UPDATE builtin_modules
       SET install_state = 'installed_inactive'
       WHERE capability_slot = ? AND install_state = 'active' AND id != ?`
    )
    const updateMod = targetDb.prepare(
      `UPDATE builtin_modules
       SET install_state = @install_state,
           selected_variant = @selected_variant,
           install_path = @install_path,
           installed_at = @installed_at,
           last_activated_at = @last_activated_at,
           user_consent = @user_consent,
           user_config = @user_config,
           config_json = @config_json,
           error_message = @error_message
       WHERE id = @id`
    )

    for (const mod of snapshot.modules) {
      const existing = findExistingMod.get(mod.id) as
        | { id: string; capability_slot: string; slot_policy: string }
        | undefined
      if (!existing) continue

      if (mod.install_state === 'active' && EXCLUSIVE_SLOT_SET.has(existing.capability_slot)) {
        deactivateExclusivePeers.run(existing.capability_slot, mod.id)
      }

      updateMod.run(mod)
      appliedModules++
    }

    // 3. 回灌 module_resource_downloads 绑定（仅双方均存在时写入，防外键报错）
    const hasMod = targetDb.prepare('SELECT 1 FROM builtin_modules WHERE id = ?')
    const hasRes = targetDb.prepare('SELECT 1 FROM resource_downloads WHERE resource_id = ?')
    const insertBinding = targetDb.prepare(
      `INSERT OR IGNORE INTO module_resource_downloads (module_id, resource_id, created_at)
       VALUES (@module_id, @resource_id, @created_at)`
    )

    for (const bind of snapshot.bindings) {
      if (hasMod.get(bind.module_id) && hasRes.get(bind.resource_id)) {
        insertBinding.run(bind)
        appliedBindings++
      }
    }

    // 4. 回灌 embedding_epochs（仅目标库无 serving 代际时写入）
    if (snapshot.epochs.length > 0) {
      const existingServing = targetDb
        .prepare("SELECT epoch FROM embedding_epochs WHERE status = 'serving' LIMIT 1")
        .get()
      if (!existingServing) {
        const insertEpoch = targetDb.prepare(
          `INSERT OR IGNORE INTO embedding_epochs (
            epoch, module_id, text_dim, image_dim, status, created_at, reindex_cursor
          ) VALUES (
            @epoch, @module_id, @text_dim, @image_dim, @status, @created_at, @reindex_cursor
          )`
        )
        for (const ep of snapshot.epochs) {
          const info = insertEpoch.run(ep)
          if (info.changes > 0) {
            appliedEpochs++
          }
        }
      }
    }
  })

  tx()
  return { appliedModules, appliedResources, appliedBindings, appliedEpochs }
}

/**
 * 解析当前真实的区域主库实例（不含无库首装内存暂存库）
 */
export function mrStagingResolveRealDb(host: any): Database | null {
  if (host.customDb) return host.customDb
  if (host.customDbGetter) {
    const db = host.customDbGetter()
    if (db) return db
  }
  try {
    // 容错在未通过 configureRuntimeDependencies 显式注入时的动态加载
    const { databaseService } = require('../database/database-service')
    if (databaseService?.db) {
      return databaseService.db
    }
  } catch {}
  return null
}

/**
 * 当前是否正运行于无库首装内存暂存态（正式区域主库尚未就绪）
 */
export function mrStagingIsUsingStagingDb(host: any): boolean {
  return host.stagingDb !== null && mrStagingResolveRealDb(host) === null
}

/**
 * 在无库首装态下将内存暂存库快照原子落盘到 `<pluginsRootDir>/_onboarding_state.json`
 */
export function mrStagingPersistIfActive(host: any): void {
  if (!host.stagingDb || mrStagingResolveRealDb(host) !== null) return
  persistOnboardingStagingSnapshot(host.stagingDb, host.getPluginsRootDir())
}

/**
 * 将内存暂存库同步交接至正式区域主库（含异常保底落盘，绝不静默丢状态）
 */
function handoffMemoryStagingToRealDb(
  host: any,
  realDb: Database
): { synced: boolean; error?: unknown } {
  const oldStaging: Database = host.stagingDb
  host.stagingDb = null
  host.isHydratingStagingDb = true
  try {
    // 先在正式区域主库补齐内置目录种子，再原子回灌首装暂存态
    host.ensureDefaultSeeds()
    const snapshot = extractOnboardingSnapshotFromDb(oldStaging)
    const res = applyOnboardingSnapshotToDb(realDb, snapshot)
    removeOnboardingStagingSnapshot(host.getPluginsRootDir())
    logger.info(
      LogCategory.SYSTEM,
      '[ModularResourceService] 正式区域主库已就绪，已将内存首装暂存态无损同步至正式主库',
      res
    )
    return { synced: true }
  } catch (err) {
    // 禁止静默丢状态：关闭内存暂存库前先保底落盘至 _onboarding_state.json，供后续重试或对账消费
    persistOnboardingStagingSnapshot(oldStaging, host.getPluginsRootDir())
    logger.warn(
      LogCategory.SYSTEM,
      '[ModularResourceService] 内存首装暂存态同步至正式主库失败（已保底落盘 _onboarding_state.json）:',
      err
    )
    return { synced: false, error: err }
  } finally {
    try {
      oldStaging.close()
    } catch {}
    host.isHydratingStagingDb = false
  }
}

/**
 * 正式区域主库就绪后，将内存暂存库或跨进程遗留的 `_onboarding_state.json` 同步回灌至正式主库。
 */
export function mrStagingSyncPendingToRealDb(host: any): { synced: boolean; error?: unknown } {
  const realDb = mrStagingResolveRealDb(host)
  if (!realDb || host.isHydratingStagingDb) {
    return { synced: false }
  }

  if (host.stagingDb) {
    return handoffMemoryStagingToRealDb(host, realDb)
  }

  // 跨进程场景：进程 1 在欢迎向导装完插件后退出，进程 2 直接完成登录选区并建库
  const pluginsRootDir = host.getPluginsRootDir()
  const diskSnapshot = readOnboardingStagingSnapshot(pluginsRootDir)
  if (!diskSnapshot) {
    return { synced: false }
  }

  host.isHydratingStagingDb = true
  try {
    host.ensureDefaultSeeds()
    const res = applyOnboardingSnapshotToDb(realDb, diskSnapshot)
    removeOnboardingStagingSnapshot(pluginsRootDir)
    logger.info(
      LogCategory.SYSTEM,
      '[ModularResourceService] 已将跨进程首装暂存快照同步至正式区域主库',
      res
    )
    return { synced: true }
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      '[ModularResourceService] 跨进程首装暂存快照回灌正式主库失败（保留快照待下次重试）:',
      err
    )
    return { synced: false, error: err }
  } finally {
    host.isHydratingStagingDb = false
  }
}

/**
 * 解析 ModularResourceService 当前活跃 Database：
 * - 正式区域主库已就绪：若存在内存暂存库则先原子交接再返回正式主库；
 * - 正式区域主库未就绪（延迟建库期）：按需创建纯内存暂存库（零 .db 落盘）并回灌磁盘快照。
 */
export function mrStagingResolveDb(host: any): Database {
  const realDb = mrStagingResolveRealDb(host)
  if (realDb) {
    if (host.stagingDb && !host.isHydratingStagingDb) {
      handoffMemoryStagingToRealDb(host, realDb)
    }
    return realDb
  }

  if (!host.stagingDb) {
    const memDb = createOnboardingStagingDb()
    host.stagingDb = memDb
    if (!host.isHydratingStagingDb) {
      host.isHydratingStagingDb = true
      try {
        host.ensureDefaultSeeds()
        const diskSnapshot = readOnboardingStagingSnapshot(host.getPluginsRootDir())
        if (diskSnapshot) {
          applyOnboardingSnapshotToDb(memDb, diskSnapshot)
        }
        logger.info(
          LogCategory.SYSTEM,
          '[ModularResourceService] 正式区域主库尚未就绪，已启用无库首装内存暂存库（零 .db 落盘）'
        )
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[ModularResourceService] 初始化无库首装暂存库异常:', err)
      } finally {
        host.isHydratingStagingDb = false
      }
    }
  }
  return host.stagingDb
}
