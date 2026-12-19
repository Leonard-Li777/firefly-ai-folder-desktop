import { DatabaseMigrationMixin } from './migration'

import {
  type FileInfo,
  type LanguageCode,
  type WorkspaceDirectory,
  type Unit,
  type UnitCreationData,
  type VideoChunkRecord,
  type WorkspaceConfig,
  type LocalWorkflowRecord,
  parseWorkspaceConfig
} from '@firefly/types'
import {
  LogCategory,
  logger,
  isTestEnvironment,
  getCanonicalConceptName,
  isTagAdmissible,
  resolveRuntimeMaterializedPath,
  CONTROLLED_CONCEPTS,
  CONTROLLED_DIMENSION_ROOT_CODES,
  concept,
  isControlledConcept,
  isControlledDimensionApplicableInDomain,
  getParentDimensionCodeOfTag,
  CONTROLLED_CONCEPT_DETAILS,
  classifyDimensionMutexScope,
  resolveMediaDomain,
  getFileCategory,
  CONTROLLED_CODE_TO_CANONICAL_NAME,
  DIMENSION_CODES,
  type TagProvenanceGroup
} from '@firefly/shared'
import {
  ensureDimensionTreeSnapshotTable,
  ensureWeMMAvSegmentSchema,
  findTagCodeTwoStage,
  getDatabaseConfig,
  migrations,
  rebuildDebugTagViews,
  registerDatabaseFunctions,
  DatabaseNotReadyError,
  prepareRegionDatabaseBeforeOpen
} from '.././database'
import {
  isRegionConfirmed,
  requireConfirmedRegion,
  setMountedDbRegion,
  type AppRegion
} from '../../../main/worktree-env'
import { isActivationEstablishedSync, isDatabaseGateReady } from '../../../main/region-lifecycle'
import { omniClient } from '../../../services/omni-client'

import Database from 'better-sqlite3'
import { calculateFileFingerprint, normalizeFileExtension } from '@firefly/shared'
import * as fs from 'fs'
import * as path from 'path'
import { t } from '@app/languages'

import {
  WorkspaceDao,
  FileDao,
  TagUnitDao,
  QueueDao,
  LocalWorkflowDao,
  FileSystemMutationDao,
  VisualTaggerStateDao
} from '.././dao'
import type { AnalysisTaskType } from '.././dao'
import type { BodyFtsDirtyHook } from '../dao/file-dao/shared'
import { DeterministicCodeGenerator, configureControlledPreResolver } from '@firefly/core-engine'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { AccessTimeBatchUpdater } from '.././access-time-batch-updater'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { ConfigDbManager } from '../../config/config-db-manager'
import { getSchedulerService, type IdleTaskHandle } from '@pro/perf/scheduler'
import {
  FTS_BODY_REBUILD_CURSOR_KEY,
  FTS_BODY_REBUILD_DONE_KEY,
  healFtsBodyRebuildState,
  isBodyFtsIndexReady,
  isFilesBodyFtsContentless,
  runFtsBodyBackfillSlice,
  runFtsBodyIncrementalMerge,
  swapFilesBodyFtsToContentless
} from '../fts-body-upgrade'
import {
  confirmAndQuarantineCorruptDb,
  handleRuntimeSqliteCorruptionError,
  runAsyncDbQuickCheck,
  type AsyncDbQuickCheckDeps,
  type ConfirmQuarantineResult,
  type QuickCheckOutcome
} from '../dirty-exit-sentinel'

/** [J-10] 空闲拼音回填所需的最小 DAO 接缝（便于单测注入，不拖入整个 FileDao） */
export interface J10PinyinFileDao {
  syncPinyinPendingBatch(limit?: number): number
  hasPinyinBacklog(): boolean
  syncPinyinIndexBackfill(timeBudgetMs?: number): number
}

/** [J-10] 空闲调度器接缝（与 @pro/perf/scheduler.runWhenIdle 同签名子集） */
export interface J10IdleScheduler {
  runWhenIdle(
    id: string,
    fn: () => void | Promise<void> | boolean | Promise<boolean>,
    opts?: { priority?: 'normal' | 'startup-deferred' }
  ): IdleTaskHandle
}

/**
 * [J-10 / DB-07] 启动最多同步执行 0–1 批 pending 回填（200 行）；
 * 余量全部挂到 normal 空闲通道，历史库缺口由单次有界 backfill 片承接。
 * @returns 启动同步阶段实际刷新行数（0 或 200）
 */
export function scheduleJ10PinyinBackfill(
  fileDao: J10PinyinFileDao,
  scheduler: J10IdleScheduler = getSchedulerService()
): number {
  let pendingHandle: IdleTaskHandle | null = null
  const enqueuePendingSlice = (): void => {
    if (pendingHandle) return
    pendingHandle = scheduler.runWhenIdle(
      'db:j10:pinyin-pending',
      () => {
        pendingHandle = null
        try {
          if (fileDao.syncPinyinPendingBatch(200) > 0) enqueuePendingSlice()
        } catch (idleError) {
          logger.warn(LogCategory.DATABASE_SERVICE, '拼音 pending 空闲回填失败', {
            error: idleError
          })
        }
      },
      { priority: 'normal' }
    )
  }

  const pendingRefreshed = fileDao.syncPinyinPendingBatch(200)
  if (pendingRefreshed > 0) {
    enqueuePendingSlice()
  } else if (fileDao.hasPinyinBacklog()) {
    scheduler.runWhenIdle(
      'db:j10:pinyin-index-backfill',
      () => {
        try {
          fileDao.syncPinyinIndexBackfill(3_000)
        } catch (idleError) {
          logger.warn(LogCategory.DATABASE_SERVICE, '拼音索引空闲回填失败', {
            error: idleError
          })
        }
      },
      { priority: 'normal' }
    )
  }
  return pendingRefreshed
}

/**
 * DatabaseService 初始化生命周期 mixin（Ticket 07）。
 * 承载 ensureInitialized / initialize / 备份 / 语言回调 / 建表 / 兼容性表 / 前端通知。
 * 全部代码自 database-service.ts 原样搬移，仅将跨 mixin 可见成员改为 protected。
 */
export class DatabaseInitMixin extends DatabaseMigrationMixin {
  /**
   * Ticket 02：数据库主连接单调代际号。
   * 仅在 initialize 建连成功、close 关库或强制重连时自增；quarantine 进出绝不自增。
   */
  protected dbEpoch = 0
  /** Ticket 02：冷正文 FTS 脏指纹回调（由 analysis-queue-service 注入，避免 database-service 反向依赖） */
  protected bodyFtsDirtyHook: BodyFtsDirtyHook | null = null
  /** Ticket 02：关库/切区前同步排空钩子（须在 dbEpoch++ 与 _db.close() 之前执行） */
  protected beforeCloseHook:
    | ((ctx?: { reason?: 'close' | 'switch' | 'checkpoint' | 'reset' }) => void)
    | null = null

  /**
   * 门控早退用只读就绪检查（Spec §2.3）：
   * 未就绪直接返回 false，零文件副作用（严禁触发建库）。
   */
  tryEnsureInitialized(): boolean {
    return Boolean(this._db)
  }

  async ensureInitialized(): Promise<void> {
    if (this._db) return
    if (this.initPromise) {
      await this.initPromise
      return
    }
    if (!isDatabaseGateReady()) {
      const isLanguageConfirmed =
        ConfigOrchestrator.getInstance().getValue<boolean>('LANGUAGE_CONFIRMED') === true
      const regionConfirmed = isRegionConfirmed()
      const activationEstablished = isActivationEstablishedSync()
      logger.debug(
        LogCategory.DATABASE_SERVICE,
        `数据库门控未就绪 (LANGUAGE_CONFIRMED=${isLanguageConfirmed}, REGION_CONFIRMED=${regionConfirmed}, ACTIVATION_ESTABLISHED=${activationEstablished})，拒绝建库并抛 DatabaseNotReadyError`
      )
      throw new DatabaseNotReadyError(
        `数据库尚未就绪 (LANGUAGE_CONFIRMED=${isLanguageConfirmed}, REGION_CONFIRMED=${regionConfirmed}, ACTIVATION_ESTABLISHED=${activationEstablished})`
      )
    }
    const currentLang = ConfigOrchestrator.getInstance().getValue<LanguageCode>('DEFAULT_LANGUAGE')
    if (!currentLang) {
      throw new DatabaseNotReadyError(t('无法自动初始化数据库：尚未指定语言'))
    }
    await this.initialize(currentLang, requireConfirmedRegion())
  }

  /**
   * 注册迁移完成后的回调（在所有迁移执行完毕后、initialize 返回前执行）
   */
  registerPostMigrationCallback(cb: (db: Database.Database, language: LanguageCode) => void): void {
    this.postMigrationCallbacks.push(cb)
  }

  /**
   * 清理所有迁移后回调（用于语言切换等需要重新初始化的场景）
   */
  clearPostMigrationCallbacks(): void {
    this.postMigrationCallbacks = []
  }

  async initialize(language: LanguageCode, region?: AppRegion): Promise<void> {
    if (!language) {
      throw new Error(t('数据库初始化必须指定语言代码'))
    }

    if (this.initPromise) return this.initPromise

    const previousLanguage = this.currentLanguage
    this.currentLanguage = language
    const isE2E = process.env.FF_E2E_MODE === '1'
    const targetRegion: AppRegion | undefined = isE2E
      ? region
      : (region ?? requireConfirmedRegion())

    this.initPromise = (async () => {
      try {
        if (this._db) return

        const config = getDatabaseConfig(language, targetRegion)
        this.dbPath = config.path

        const dir = path.dirname(this.dbPath)
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })

        // Spec §2.3：复用前经只读 SQLite 连接校验 genesis_complete 与按需损坏隔离（E2E / 内存库除外）
        let quarantinedCorrupt = false
        if (!isE2E && this.dbPath !== ':memory:') {
          const probeRes = await prepareRegionDatabaseBeforeOpen(this.dbPath)
          if (probeRes.action === 'quarantined_corrupt') {
            quarantinedCorrupt = true
          }
        }

        // 检查是否存在迁移失败的备份文件，如果是则先恢复
        const backupPath = this.getBackupPath()
        if (fs.existsSync(backupPath)) {
          logger.info(LogCategory.DATABASE_SERVICE, t('检测到迁移备份文件，正在恢复...'))
          try {
            try {
              const { omniClient } = await import('../../../services/omni-client')
              await omniClient.releaseTaxonomyDb(this.dbPath, { force: true })
            } catch (releaseErr) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                '[DatabaseService] 备份恢复前释放 Omni 只读连接失败（继续恢复）:',
                releaseErr
              )
            }
            if (this._db) {
              ;(this._db as any).close()
              this._db = null
            }
            fs.copyFileSync(backupPath, this.dbPath)
            if (fs.existsSync(backupPath + '-wal'))
              fs.copyFileSync(backupPath + '-wal', this.dbPath + '-wal')
            if (fs.existsSync(backupPath + '-shm'))
              fs.copyFileSync(backupPath + '-shm', this.dbPath + '-shm')
            this.deleteBackupFiles()
            logger.info(LogCategory.DATABASE_SERVICE, t('数据库已从备份恢复'))
          } catch (restoreError) {
            logger.error(LogCategory.DATABASE_SERVICE, t('恢复备份失败'), { error: restoreError })
          }
        }

        this._db = new Database(this.dbPath)
        this.dbEpoch += 1
        // Spec §2.2 / Ticket 04: 空库（page_count === 0）必须在首次建表与 WAL 模式之前前置 auto_vacuum = INCREMENTAL
        const initialPageCount = Number(this._db.pragma('page_count', { simple: true }) ?? 0)
        if (initialPageCount === 0) {
          this._db.pragma('auto_vacuum = INCREMENTAL')
          const autoVacuumMode = Number(this._db.pragma('auto_vacuum', { simple: true }) ?? 0)
          if (autoVacuumMode !== 2) {
            throw new Error(
              `新库设置 PRAGMA auto_vacuum = INCREMENTAL 失败: 实际值=${autoVacuumMode}`
            )
          }
        }
        registerDatabaseFunctions(this._db)
        AccessTimeBatchUpdater.getInstance().setDbProvider(() => this._db)
        this.registerIgnoreFunction()

        this.workspaceDao = new WorkspaceDao(this._db)
        this.fileDao = new FileDao(this._db, {
          getDbEpoch: () => this.dbEpoch,
          getBodyFtsDirtyHook: () => this.bodyFtsDirtyHook
        })
        this.tagUnitDao = new TagUnitDao(this._db)
        this.queueDao = new QueueDao(this._db)
        this.localWorkflowDao = new LocalWorkflowDao(this._db)
        // [Issue 04 Step 2] 文件系统变更 DAO：单事务原子更新 workspace_files（移动/重命名/前缀批量）
        this.fsMutationDao = new FileSystemMutationDao(this._db)
        this.visualTaggerStateDao = new VisualTaggerStateDao(this._db)

        this._db.pragma(`journal_mode = ${config.pragma.journal_mode}`)
        this._db.pragma(`synchronous = ${config.pragma.synchronous}`)
        this._db.pragma(`cache_size = ${config.pragma.cache_size}`)
        this._db.pragma(`mmap_size = ${config.pragma.mmap_size}`)
        this._db.pragma(`temp_store = ${config.pragma.temp_store}`)
        this._db.pragma(`foreign_keys = ${config.pragma.foreign_keys ? 'ON' : 'OFF'}`)
        const fkStatus = this._db.pragma('foreign_keys', { simple: true })
        if (config.pragma.foreign_keys && Number(fkStatus) !== 1) {
          throw new Error(`SQLite 外键约束启用失败: PRAGMA foreign_keys = ${fkStatus}`)
        }
        this._db.pragma(`busy_timeout = ${config.pragma.busy_timeout ?? 5000}`)
        this._db.pragma('case_sensitive_like = OFF')
        // [Issue 04 Step 5 / R2-8] WAL 自动 checkpoint（页阈值）与文件大小上限，防主库 WAL 无界增长。
        if (typeof config.pragma.wal_autocheckpoint === 'number') {
          this._db.pragma(`wal_autocheckpoint = ${config.pragma.wal_autocheckpoint}`)
        }
        if (typeof config.pragma.journal_size_limit === 'number') {
          this._db.pragma(`journal_size_limit = ${config.pragma.journal_size_limit}`)
        }

        if (config.migrations) {
          await this.createTables()
          await this.runMigrationsWithBackup(language)
        }

        // 确保 WeMM Stage 3 分段结构化索引与 FTS5 触发器在 runMigrations() 之后幂等就绪（兼容开发态 user_version >= 4 早期库）
        ensureWeMMAvSegmentSchema(this._db!)

        // 换库/切区重开时同步重绑 AvEnhance runtime 的 db 句柄，防止 wemm-search-integration 因 db_handle_mismatch 静默跳过 Route 5
        try {
          void import('../../ai/av-enhance-runtime-registry')
            .then(({ getRegisteredAvEnhanceRuntime }) => {
              const existing = getRegisteredAvEnhanceRuntime()
              if (existing && existing.db !== this._db && this._db) {
                return import('../../ai/av-enhance-runtime-bootstrap').then(
                  ({ initializeAvEnhanceRuntime }) => {
                    if (this._db) {
                      initializeAvEnhanceRuntime(this._db)
                    }
                  }
                )
              }
              return undefined
            })
            .catch(() => {})
        } catch {
          // ignore
        }

        // 确保过渡期兼容表存在 (兼容已有老库不用强制删库自愈)
        this.ensureCompatibilityTables()

        this.cleanupOrphanQueueItems()

        // [J-10 / DB-07] 启动链路最多同步执行 0–1 批 pending 回填（200 行），
        // 余量统一交给 @pro/perf/scheduler 的 normal 空闲通道；严禁回到 50×200 同步写事务。
        try {
          scheduleJ10PinyinBackfill(this.fileDao)
        } catch (pinyinError) {
          logger.warn(LogCategory.DATABASE_SERVICE, '拼音索引启动回填调度失败（不影响启动）', {
            error: pinyinError
          })
        }

        // 执行迁移后回调（如：从本地 JSON 加载初始配置）
        for (const cb of this.postMigrationCallbacks) {
          try {
            cb(this._db!, language)
          } catch (cbError) {
            logger.error(LogCategory.DATABASE_SERVICE, '迁移后回调执行失败:', cbError)
          }
        }

        // Issue 02 Step 4：将 Fix-14 统一预解析闸口注入 core-engine saver。
        // IO 全部由 Desktop 宿主提供（core-engine 严禁反向依赖 desktop/src）：
        // 本地覆盖索引 → Omni inspectTags 回源 → R2-4 单表成对 Upsert。
        configureControlledPreResolver({
          findLocalCode: (lemma, locale) => {
            if (!this._db) return undefined
            return findTagCodeTwoStage(this._db, lemma, locale, this.currentLanguage)?.tagCode
          },
          inspectTags: async (lemmas, locale) => {
            const resp = await omniClient.inspectTags(
              lemmas.map(tagName => ({ tagName, targetParentCode: '' })),
              locale
            )
            if (!resp?.success) return null
            return resp.results
          },
          seedAliasRows: (rows, locale) => (this as any).seedTagAliasRows(rows, locale) as number,
          onControlledCodesPersisted: codes => {
            if (codes.length === 0) return
            void import('../../config/hydration-microbatch')
              .then(({ controlledCodeHydrationMicrobatch }) => {
                controlledCodeHydrationMicrobatch.enqueue(codes)
              })
              .catch(() => {})
          },
          onDegradedLocale: locale => {
            void import('../../config/config-db-manager')
              .then(({ ConfigDbManager }) => {
                ConfigDbManager.getInstance().markLocalePendingHydration(locale)
              })
              .catch(() => {})
          }
        })

        // Issue 01 目标 4：建库/迁移与初始语言别名准备完成后，按当前语言重建动态调试视图（ST-P2-5：仅开发态或语言变化时重建）。
        // 视图仅供开发调试直查（零数据行写入），业务读侧一律 JOIN tag_paths；
        // 语言沿用 initialize 入参（与切语言链路同源），非法值由 rebuildDebugTagViews 内部白名单回退。
        if (
          (typeof __IS_DEV__ !== 'undefined' && __IS_DEV__) ||
          (previousLanguage !== undefined && previousLanguage !== language)
        ) {
          try {
            rebuildDebugTagViews(this._db!, language)
          } catch (viewError) {
            logger.warn(LogCategory.DATABASE_SERVICE, '重建调试标签视图失败（不影响启动）', {
              error: viewError
            })
          }
        }
        if (targetRegion && this._db) {
          setMountedDbRegion(targetRegion)
        }
        if (quarantinedCorrupt) {
          void this.notifyFrontend(
            'warning',
            t('本地数据异常已备份，部分数据可能需重新同步'),
            false
          )
        }
      } catch (error) {
        logger.error(
          LogCategory.DATABASE_SERVICE,
          `[FATAL_STARTUP_ERROR] ${t('数据库初始化失败')}`,
          {
            error,
            dbPath: this.dbPath
          }
        )
        if (this._db) {
          try {
            ;(this._db as any).close()
          } catch {
            // ignore
          }
          this._db = null
        }
        this.initPromise = null
        throw error
      }
    })()

    return this.initPromise
  }

  /**
   * 清理分析队列中的孤儿项
   */
  public cleanupOrphanQueueItems(): void {
    if (!this._db) return
    try {
      this._db.transaction(() => {
        this._db!.prepare(
          `
          DELETE FROM analysis_queue 
          WHERE item_type = 'file' 
          AND item_id NOT IN (SELECT id FROM workspace_files)
        `
        ).run()

        this._db!.prepare(
          `
          DELETE FROM analysis_queue 
          WHERE item_type = 'directory' 
          AND item_id NOT IN (SELECT id FROM workspace_directories)
        `
        ).run()
      })()
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, t('清理分析队列孤儿项失败'), { error })
    }
  }

  protected async createTables(): Promise<void> {
    if (!this._db) throw new Error('数据库未初始化')
    try {
      this._db.pragma('foreign_keys = ON')
      const userVersion = this._db.pragma('user_version', { simple: true }) as number

      if (userVersion === 0) {
        logger.info(
          LogCategory.DATABASE_SERVICE,
          t('全新安装，准备执行架构初始化 (Genesis Baseline V1)...')
        )
      }
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, t('创建数据表失败'), { error })
      throw error
    }
  }

  /**
   * 确保表结构自愈（ADR-0038 创世卫生：剔除只读语义表与向量堆表）
   */
  protected ensureCompatibilityTables(): void {
    if (!this._db) return
    try {
      // 创世期卫生：仅当历史库残留已废弃只读/堆表时才触发 DROP，避免常规启动无谓元数据写锁
      const legacyTable = this._db
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN (
             'file_vectors', 'antonym_pairs', 'hownet_word_concepts', 'hownet_concepts',
             'hownet_words', 'omw_sense_relations', 'omw_relations', 'omw_lexical_entries',
             'omw_synsets', 'omw_languages'
           ) LIMIT 1`
        )
        .get()
      if (legacyTable) {
        this._db.exec(`
          DROP TABLE IF EXISTS file_vectors;
          DROP TABLE IF EXISTS antonym_pairs;
          DROP TABLE IF EXISTS hownet_word_concepts;
          DROP TABLE IF EXISTS hownet_concepts;
          DROP TABLE IF EXISTS hownet_words;
          DROP TABLE IF EXISTS omw_sense_relations;
          DROP TABLE IF EXISTS omw_relations;
          DROP TABLE IF EXISTS omw_lexical_entries;
          DROP TABLE IF EXISTS omw_synsets;
          DROP TABLE IF EXISTS omw_languages;
        `)
      }

      // 历史存量语言字段归一化为 BCP 47 规范格式：先轻量探测，仅在存在非规范语言值时单遍 UPDATE，避免每次启动 4 轮全表扫
      const hasLegacyLang = this._db
        .prepare(
          `SELECT 1 FROM files WHERE language IN (
             'zh', 'zh_CN', 'zh-cn',
             'en', 'en_US', 'en-us',
             'ja', 'ja_JP', 'ja-jp',
             'ko', 'ko_KR', 'ko-kr'
           ) LIMIT 1`
        )
        .get()
      if (hasLegacyLang) {
        this._db.exec(`
          UPDATE files
          SET language = CASE language
            WHEN 'zh' THEN 'zh-CN'
            WHEN 'zh_CN' THEN 'zh-CN'
            WHEN 'zh-cn' THEN 'zh-CN'
            WHEN 'en' THEN 'en-US'
            WHEN 'en_US' THEN 'en-US'
            WHEN 'en-us' THEN 'en-US'
            WHEN 'ja' THEN 'ja-JP'
            WHEN 'ja_JP' THEN 'ja-JP'
            WHEN 'ja-jp' THEN 'ja-JP'
            WHEN 'ko' THEN 'ko-KR'
            WHEN 'ko_KR' THEN 'ko-KR'
            WHEN 'ko-kr' THEN 'ko-KR'
            ELSE language
          END
          WHERE language IN (
            'zh', 'zh_CN', 'zh-cn',
            'en', 'en_US', 'en-us',
            'ja', 'ja_JP', 'ja-jp',
            'ko', 'ko_KR', 'ko-kr'
          );
        `)
      }

      // 开发/既有 version=1 本地库若早于 dimension_tree_snapshots 建表前生成，
      // 通过单一事实源 GENESIS_DIMENSION_TREE_SNAPSHOT_DDL 原位幂等补建（不新增 ALTER TABLE 迁移）
      if (ensureDimensionTreeSnapshotTable(this._db)) {
        logger.info(
          LogCategory.DATABASE_SERVICE,
          '检测到既有库缺失 dimension_tree_snapshots，已按创世 DDL 自愈补建'
        )
      }

      // Spec §2.2 / Ticket 04: 检测 files_body_fts 无内容表状态并按需排期 V4.1.1 在线原子换表与断点回填
      this.isBodyFtsContentless = isFilesBodyFtsContentless(this._db)
      if (!this.isBodyFtsContentless) {
        this.scheduleFtsBodyUpgradeAndBackfill()
      } else {
        const healState = healFtsBodyRebuildState(this._db)
        if (healState.done === '0') {
          this.scheduleFtsBodyBackfill()
        } else {
          try {
            const vacPending = this._db
              .prepare(`SELECT value FROM system_config WHERE key = 'fts_body_vacuum_pending'`)
              .get() as { value?: string } | undefined
            if (vacPending?.value === '1') {
              this.schedulePhaseBAutoOptimization()
            }
          } catch {
            // 忽略待收缩标记探查异常
          }
        }
      }
    } catch (error) {
      logger.warn(LogCategory.DATABASE_SERVICE, '确保兼容表结构自愈失败:', error)
    }
  }

  /**
   * 读路径可查询正文 FTS 索引是否已就绪（Spec §2.2）。
   */
  public isBodyIndexReady(): boolean {
    return isBodyFtsIndexReady(this._db)
  }

  /**
   * 触发正文 FTS 索引清空并重新走断点回填（供 Slice 3A fts_index_corrupt 独立修复与手动重建复用）。
   */
  public triggerFtsBodyRebuild(reason = 'manual'): boolean {
    if (!this._db || this.isQuarantined) return false
    if (!this.acquireMaintenanceLock()) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[FtsBodyUpgrade] 触发正文 FTS 重建跳过（维护锁被占用）: reason=${reason}`
      )
      return false
    }
    this.cancelScheduledFtsBodyBackfill()
    try {
      const db = this._db
      db.transaction(() => {
        if (this.isBodyFtsContentless) {
          db.exec(`INSERT INTO files_body_fts(files_body_fts) VALUES('delete-all');`)
        } else {
          db.exec(`DELETE FROM files_body_fts;`)
        }
        const upsert = db.prepare(
          `INSERT INTO system_config (key, value, updated_at)
           VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
        )
        upsert.run(FTS_BODY_REBUILD_CURSOR_KEY, '0')
        upsert.run(FTS_BODY_REBUILD_DONE_KEY, '0')
      })()
    } finally {
      this.releaseMaintenanceLock()
    }
    logger.info(
      LogCategory.DATABASE_SERVICE,
      `[FtsBodyUpgrade] 已清空 files_body_fts 并重置游标，排期后台重建: reason=${reason}`
    )
    this.scheduleFtsBodyBackfill()
    return true
  }

  /**
   * V4.1.1 存量库无条件排期至主窗口可交互后的首个空闲 tick 执行单事务原子换表（Spec §2.2）。
   */
  protected scheduleFtsBodyUpgradeAndBackfill(): void {
    if (!this._db || this.ftsBodySwapHandle) return
    const generation = this.ftsBodyBackfillGeneration
    this.ftsBodySwapHandle = getSchedulerService().runWhenIdle(
      'db:fts-body-v411-swap',
      () => {
        this.ftsBodySwapHandle = null
        if (!this._db || this.isQuarantined || generation !== this.ftsBodyBackfillGeneration) return
        // 前置确认分析队列无正在运行的写任务
        try {
          const activeRow = this._db
            .prepare(`SELECT 1 FROM analysis_queue WHERE status = 'processing' LIMIT 1`)
            .get()
          if (activeRow) {
            this.scheduleFtsBodyUpgradeAndBackfill()
            return
          }
        } catch {
          // 忽略队列探查异常，由维护锁兜底
        }
        if (!this.acquireMaintenanceLock()) {
          this.scheduleFtsBodyUpgradeAndBackfill()
          return
        }
        let swapResult: { swapped: boolean; isContentless: boolean; reason?: string }
        try {
          swapResult = swapFilesBodyFtsToContentless(this._db)
          this.isBodyFtsContentless = swapResult.isContentless
        } catch (err) {
          logger.error(LogCategory.DATABASE_SERVICE, '[FtsBodyUpgrade] 原子换表失败:', err)
          return
        } finally {
          this.releaseMaintenanceLock()
        }
        if (swapResult.isContentless && !isBodyFtsIndexReady(this._db)) {
          this.scheduleFtsBodyBackfill()
        }
      },
      { priority: 'startup-deferred' }
    )
  }

  /**
   * 后台空闲通道时间片断点回填（Spec §2.2）。
   */
  protected scheduleFtsBodyBackfill(): void {
    if (!this._db || this.ftsBodyBackfillHandle || this.isQuarantined) return
    const generation = this.ftsBodyBackfillGeneration
    this.ftsBodyBackfillHandle = getSchedulerService().runWhenIdle(
      'db:fts-body-backfill',
      () => {
        this.ftsBodyBackfillHandle = null
        if (!this._db || this.isQuarantined || generation !== this.ftsBodyBackfillGeneration) return
        if (!this.acquireMaintenanceLock()) {
          this.scheduleFtsBodyBackfill()
          return
        }
        let sliceRes: { completed: boolean }
        try {
          sliceRes = runFtsBodyBackfillSlice(this._db, {
            transientFailCounts: this.ftsBodyTransientFailCounts
          })
          this.ftsBodyBackfillErrorRetries = 0
        } catch (err) {
          const code = String((err as any)?.code ?? '')
          const msg = String((err as any)?.message ?? err ?? '')
          const isLockErr =
            code.startsWith('SQLITE_BUSY') ||
            code.startsWith('SQLITE_LOCKED') ||
            /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg)
          logger.warn(LogCategory.DATABASE_SERVICE, '[FtsBodyUpgrade] 回填时间片执行异常:', err)
          if (isLockErr && this.ftsBodyBackfillErrorRetries < 5) {
            this.ftsBodyBackfillErrorRetries += 1
            this.scheduleFtsBodyBackfill()
          }
          return
        } finally {
          this.releaseMaintenanceLock()
        }
        if (generation !== this.ftsBodyBackfillGeneration) return
        if (!sliceRes.completed) {
          this.scheduleFtsBodyBackfill()
        } else {
          this.scheduleFtsBodyIncrementalMerge()
        }
      },
      { priority: 'normal' }
    )
  }

  /**
   * 回填完成后后台分步执行 FTS5 增量 merge（失败仅 warn，绝不重置 done）。
   */
  protected scheduleFtsBodyIncrementalMerge(): void {
    if (!this._db || this.isQuarantined || this.ftsBodyMergeHandle) return
    const generation = this.ftsBodyBackfillGeneration
    this.ftsBodyMergeHandle = getSchedulerService().runWhenIdle(
      'db:fts-body-merge',
      () => {
        this.ftsBodyMergeHandle = null
        if (!this._db || this.isQuarantined || generation !== this.ftsBodyBackfillGeneration) return
        if (this.isIntegrityCheckRunning) return
        if (!this.acquireMaintenanceLock()) return
        let res: { finished: boolean; failed: boolean }
        try {
          res = runFtsBodyIncrementalMerge(this._db, { pagesPerStep: 16, maxSteps: 8 })
        } finally {
          this.releaseMaintenanceLock()
        }
        if (!res.finished && !res.failed && generation === this.ftsBodyBackfillGeneration) {
          this.scheduleFtsBodyIncrementalMerge()
        } else if (generation === this.ftsBodyBackfillGeneration) {
          this.schedulePhaseBAutoOptimization()
        }
      },
      { priority: 'normal' }
    )
  }

  /**
   * 后台空闲自动触发 Phase B VACUUM（Spec §2.2：仅在系统空闲 >= 120s 且全部窗口最小化/隐藏时执行，由 runPhaseBVacuum 负责 24h 节流与安全门控）。
   */
  protected schedulePhaseBAutoOptimization(): void {
    if (!this._db || this.isQuarantined || this.ftsBodyPhaseBVacuumHandle) return
    const generation = this.ftsBodyBackfillGeneration
    this.ftsBodyPhaseBVacuumHandle = getSchedulerService().runWhenIdle(
      'db:fts-body-phase-b-vacuum',
      async () => {
        this.ftsBodyPhaseBVacuumHandle = null
        if (!this._db || this.isQuarantined || this.isIntegrityCheckRunning) return
        if (generation !== this.ftsBodyBackfillGeneration) return
        let readyForAutoVacuum = false
        try {
          const { powerMonitor, BrowserWindow } = await import('electron')
          const idleSec = powerMonitor?.getSystemIdleTime?.() ?? 0
          const windows = BrowserWindow?.getAllWindows?.() ?? []
          const anyActiveVisible = windows.some(
            w => !w.isDestroyed() && w.isVisible() && !w.isMinimized()
          )
          readyForAutoVacuum = idleSec >= 120 && !anyActiveVisible
        } catch {
          return
        }
        if (!readyForAutoVacuum) {
          // 窗口仍活跃或空闲不足：5 分钟后 unref 重探，不阻断进程退出
          if (!this.ftsBodyPhaseBRetryTimer) {
            this.ftsBodyPhaseBRetryTimer = setTimeout(() => {
              this.ftsBodyPhaseBRetryTimer = null
              this.schedulePhaseBAutoOptimization()
            }, 5 * 60_000)
            this.ftsBodyPhaseBRetryTimer.unref?.()
          }
          return
        }
        try {
          await (this as any).runPhaseBStorageOptimization?.()
        } catch (err) {
          logger.warn(LogCategory.DATABASE_SERVICE, '[FtsBodyUpgrade] 自动 Phase B 收缩异常:', err)
        }
      },
      { priority: 'normal' }
    )
  }

  /**
   * 构造异步主库体检依赖包（供脏退出 15s 延迟体检、运行期反应式钩子、设置页手动深度诊断统一复用，Spec §2.3）。
   */
  public buildAsyncQuickCheckDeps(userDataDir?: string): AsyncDbQuickCheckDeps | null {
    if (!this._db || !this.dbPath || this.dbPath === ':memory:') return null
    let resolvedUserData = userDataDir
    if (!resolvedUserData) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { app } = require('electron') as typeof import('electron')
        resolvedUserData = app?.getPath?.('userData')
      } catch {
        resolvedUserData = path.dirname(this.dbPath)
      }
    }
    const dbRef = this._db
    return {
      dbPath: this.dbPath,
      userDataDir: resolvedUserData || path.dirname(this.dbPath),
      isGenesisComplete: () => {
        try {
          const row = dbRef
            .prepare(`SELECT value FROM system_config WHERE key = 'genesis_complete'`)
            .get() as { value?: string } | undefined
          return row?.value === '1'
        } catch {
          return false
        }
      },
      setIntegrityCheckRunning: running => {
        this.isIntegrityCheckRunning = running
      },
      quickCheckDb: targetPath => omniClient.quickCheckDb(targetPath),
      triggerFtsBodyRebuild: reason => this.triggerFtsBodyRebuild(reason),
      setQuarantined: quarantined => {
        this.isQuarantined = quarantined
      },
      setOmniQuarantineDispatchBlocked: blocked => {
        omniClient.setQuarantineDispatchBlocked(blocked)
      },
      releaseTaxonomyDb: targetPath => omniClient.releaseTaxonomyDb(targetPath, { force: true }),
      pauseAnalysisQueue: async () => {
        try {
          const { analysisQueueService } = await import('../../analysis-queue-service')
          analysisQueueService?.pause?.()
        } catch (err) {
          logger.warn(LogCategory.DATABASE_SERVICE, '[DirtyExitSentinel] 暂停分析队列失败:', err)
        }
      },
      notifyRepairRequired: async detail => {
        await this.notifyFrontend(
          'error',
          t('检测到本地数据库损坏，已进入只读保护模式，请确认后隔离修复并重启'),
          true,
          'db-corrupt-quarantine'
        )
        try {
          const { BrowserWindow } = await import('electron')
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
              win.webContents.send('database:quarantined', {
                code: 'DB_QUARANTINED',
                repairHint: 'restart_or_restore',
                detail
              })
            }
          }
        } catch {
          // 忽略无窗口场景
        }
      }
    }
  }

  /**
   * 设置页手动深度诊断统一入口（复用同一 Omni 异步体检通道）。
   */
  public async runDeepIntegrityCheck(): Promise<QuickCheckOutcome | null> {
    const deps = this.buildAsyncQuickCheckDeps()
    if (!deps) return null
    return runAsyncDbQuickCheck(deps)
  }

  /**
   * 运行期常规读写捕获 SQLITE_CORRUPT / SQLITE_NOTADB 时的反应式异步核验钩子。
   */
  public reportRuntimeCorruption(err: unknown): Promise<QuickCheckOutcome> | null {
    const deps = this.buildAsyncQuickCheckDeps()
    if (!deps) return null
    return handleRuntimeSqliteCorruptionError(err, deps)
  }

  /**
   * 用户确认损坏修复后的零 EBUSY 隔离与封顶重启闭环（Spec §2.3 / Ticket 05）。
   */
  public async confirmQuarantineAndRelaunch(
    userDataDir?: string
  ): Promise<ConfirmQuarantineResult | null> {
    if (!this.dbPath || this.dbPath === ':memory:') return null
    let resolvedUserData = userDataDir
    if (!resolvedUserData) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { app } = require('electron') as typeof import('electron')
        resolvedUserData = app?.getPath?.('userData')
      } catch {
        resolvedUserData = path.dirname(this.dbPath)
      }
    }
    return confirmAndQuarantineCorruptDb({
      dbPath: this.dbPath,
      userDataDir: resolvedUserData || path.dirname(this.dbPath),
      releaseTaxonomyDb: targetPath =>
        omniClient.releaseTaxonomyDb(targetPath, { force: true, throwOnError: true }),
      stopOmniService: async () => {
        const { omniService } = await import('../../system/omni-service')
        await omniService.stop()
      },
      closeDatabase: async () => {
        await (this as any).close()
      },
      relaunchApp: () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { executeSingleFlightRelaunch } =
          require('../../../main/region-lifecycle') as typeof import('../../../main/region-lifecycle')
        executeSingleFlightRelaunch()
      }
    })
  }

  /**
   * 通用的前端通知方法
   */
  protected async notifyFrontend(
    type: 'info' | 'success' | 'warning' | 'error',
    message: string,
    sticky = false,
    id?: string,
    autoClose?: number
  ): Promise<void> {
    try {
      const { BrowserWindow } = await import('electron')
      const windows = BrowserWindow.getAllWindows()
      if (windows && windows.length > 0) {
        windows.forEach(win => {
          if (!win.isDestroyed())
            win.webContents.send('system:notification', { type, message, sticky, id, autoClose })
        })
      }
    } catch (e) {
      logger.warn(LogCategory.DATABASE_SERVICE, t('发送前端通知失败'), { error: e, message })
    }
  }

  protected registerIgnoreFunction(): void {
    if (!this._db) return

    let ignoreRulesCache: any[] | null = null
    let lastFetched = 0
    const CACHE_TTL = 5000 // 5 seconds TTL

    this._db.function('should_ignore_file', (filePath: string, fileName: string) => {
      try {
        const now = Date.now()
        if (!ignoreRulesCache || now - lastFetched > CACHE_TTL) {
          ignoreRulesCache = loadIgnoreRules() || []
          lastFetched = now
        }

        return shouldIgnoreFile(filePath, fileName, ignoreRulesCache) ? 1 : 0
      } catch (err) {
        return 0
      }
    })
  }
}
