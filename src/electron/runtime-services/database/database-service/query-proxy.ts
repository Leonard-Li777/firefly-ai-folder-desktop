import { DatabaseInitMixin } from './init'

import {
  type FileInfo,
  type WorkspaceDirectory,
  type Unit,
  type UnitCreationData,
  type VideoChunkRecord,
  type WorkspaceConfig,
  type LocalWorkflowRecord,
  parseWorkspaceConfig
} from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { resolveTagDisplayNamesSSOT } from './tag-display-ssot'
import {
  findTagCodeTwoStage,
  normalizeSupportedLocale,
  rebuildDebugTagViews,
  seedTagAliasesSingleTable
} from '.././database'
import { omniClient } from '../../../services/omni-client'

import Database from 'better-sqlite3'
import * as fs from 'fs'
import * as path from 'path'

import { FileDao } from '.././dao'
import type { AnalysisTaskType } from '.././dao'
import {
  SQLITE_IN_CHUNK_SIZE,
  type BodyFtsDirtyHook,
  type CompressedBodyRow,
  type DecodedBodyFtsEntry,
  type FtsBatchWriteResult
} from '../dao/file-dao/shared'
import { FtsProjectionService } from '../fts-projection'
import { decompressText } from '../../../utils/text-compressor'
import { recordMainThreadOpDuration } from '@pro/perf/event-loop-monitor'
import { AccessTimeBatchUpdater } from '.././access-time-batch-updater'
import type { IIgnoreRule } from '@firefly/types/settings-types'
import type { IdleTaskHandle } from '@pro/perf/scheduler'
import type { DatabaseQueryProxyHost, IdleCheckpointRecord } from './query-proxy-host'
import {
  addDirectory as addDirectoryImpl,
  addFileFromPath as addFileFromPathImpl,
  addFilesFromPathsBatch as addFilesFromPathsBatchImpl,
  getFilesByWorkspaceId as getFilesByWorkspaceIdImpl,
  getWorkspaceFilesForDiffScan as getWorkspaceFilesForDiffScanImpl,
  upsertPreparedFilesBatch as upsertPreparedFilesBatchImpl,
  bumpJ13WorkspaceGeneration,
  getJ13WorkspaceGeneration,
  type PreparedFileUpsertInput,
  type UpsertPreparedFilesBatchOptions,
  type UpsertPreparedFilesBatchResult
} from './query-proxy-batch-ingest'
import {
  resetWorkspaceDirectoryAnalysis as resetWorkspaceDirectoryAnalysisImpl,
  refreshWorkspaceFilesIgnoredState as refreshWorkspaceFilesIgnoredStateImpl,
  scheduleIdleCheckpoint as scheduleIdleCheckpointImpl,
  getLastIdleCheckpoint as getLastIdleCheckpointImpl,
  runIdleCheckpointNow as runIdleCheckpointNowImpl,
  checkpointBeforeClose as checkpointBeforeCloseImpl,
  resetAllAnalysisData as resetAllAnalysisDataImpl,
  deleteAnalysisQueueItems as deleteAnalysisQueueItemsImpl,
  updateFileStatus as updateFileStatusImpl,
  updateFileStatusByPath as updateFileStatusByPathImpl
} from './query-proxy-maintenance'
import {
  deleteTagGlobally as deleteTagGloballyImpl,
  batchApplyTags as batchApplyTagsImpl,
  resolveBatchTagScopeMode as resolveBatchTagScopeModeImpl
} from './query-proxy-tag-batch'
import {
  runIncrementalVacuumIfNeeded,
  runPhaseBVacuum,
  type PhaseBVacuumResult
} from '../fts-body-upgrade'

export {
  bumpJ13WorkspaceGeneration,
  getJ13WorkspaceGeneration,
  type PreparedFileUpsertInput,
  type UpsertPreparedFilesBatchOptions,
  type UpsertPreparedFilesBatchResult
}

/**
 * DatabaseService 查询代理 mixin（Ticket 07）。
 * 承载 DAO 转发、批量标签、标签展示名、向量代理与视频片段代理。
 * 全部代码自 database-service.ts 原样搬移，未改动查询语义。
 */
export class DatabaseQueryProxyMixin extends DatabaseInitMixin {
  /** [DB-15] 空闲 checkpoint 去重句柄（同一时刻只允许一个 PASSIVE 片） */
  private idleCheckpointHandle: IdleTaskHandle | null = null
  /** [DB-15] 低频 optimize 计数（每 10 次空闲 checkpoint 执行一次，避免批量尾段段合并尖峰） */
  private idleCheckpointCount = 0
  /** [DB-15] 最近一次空闲 checkpoint 结果：W4 压测观测 (busy, log, checkpointed) */
  private lastIdleCheckpointRecord: IdleCheckpointRecord | null = null

  private getQueryProxyHost(): DatabaseQueryProxyHost {
    const self = this
    return {
      get db() {
        return self._db
      },
      get dbPath() {
        return self.dbPath
      },
      get currentLanguage() {
        return self.currentLanguage
      },
      get isBodyFtsContentless() {
        return self.isBodyFtsContentless
      },
      get isIntegrityCheckRunning() {
        return self.isIntegrityCheckRunning
      },
      get isQuarantined() {
        return self.isQuarantined
      },
      acquireMaintenanceLock: () => this.acquireMaintenanceLock(),
      releaseMaintenanceLock: () => this.releaseMaintenanceLock(),
      cancelScheduledFtsBodyBackfill: () => this.cancelScheduledFtsBodyBackfill(),
      assertNotQuarantined: () => this.assertNotQuarantined(),
      addDirectory: (dirPath, existingWorkspaceId) =>
        this.addDirectory(dirPath, existingWorkspaceId),
      findRootWorkspaceDirectory: p => this.findRootWorkspaceDirectory(p),
      clearDimensionsCache: () => this.clearDimensionsCache(),
      resolveDimensionCode: (dimensionId, dimensionName) =>
        this.resolveDimensionCode(dimensionId, dimensionName),
      resolveTagCode: (tagName, viaParentCode) => this.resolveTagCode(tagName, viaParentCode),
      resolveBatchTagProvenanceGroup: (tagCode, viaParentCode, isControlled) =>
        this.resolveBatchTagProvenanceGroup(tagCode, viaParentCode, isControlled),
      resolveBatchTagScopeMode: (parentCode, cache, db) =>
        this.resolveBatchTagScopeMode(parentCode, cache, db),
      scheduleIdleCheckpoint: reason => this.scheduleIdleCheckpoint(reason),
      getIdleCheckpointHandle: () => this.idleCheckpointHandle ?? null,
      setIdleCheckpointHandle: handle => {
        this.idleCheckpointHandle = handle
      },
      incrementIdleCheckpointCount: () => {
        this.idleCheckpointCount = (this.idleCheckpointCount ?? 0) + 1
        return this.idleCheckpointCount
      },
      getLastIdleCheckpointRecord: () => this.lastIdleCheckpointRecord ?? null,
      setLastIdleCheckpointRecord: record => {
        this.lastIdleCheckpointRecord = record
      }
    }
  }

  // --- DAO Forwarding Methods ---

  async addFileFromPath(
    filePath: string,
    rootPath: string,
    existingWorkspaceId?: number,
    skipHash = false
  ): Promise<number | null> {
    this.assertNotQuarantined()
    return addFileFromPathImpl(
      this.getQueryProxyHost(),
      filePath,
      rootPath,
      existingWorkspaceId,
      skipHash
    )
  }

  /**
   * [Issue 04 Step 2] 物理文件移动后的数据库更新：改走 FileSystemMutationDao，
   * 单事务原子更新 workspace_files(path/name/directory_id/mtime_ms/modified_at)，
   * name 变更由 FileSystemMutationDao 在同一事务内显式调用 syncFTSTags 重建 files_meta_fts / files_pinyin_fts
   * （创世基线已废除 trg_workspace_files_fts_update 内联写触发器）。
   * @param oldPath 原绝对路径
   * @param newPath 新绝对路径
   * @param statMtimeMs 移动后文件 mtime_ms（Math.trunc(stats.mtimeMs)，FileGuard 围栏锚点）
   */
  async updateFilePath(oldPath: string, newPath: string, statMtimeMs?: number): Promise<void> {
    this.assertNotQuarantined()
    await this.addDirectory(path.dirname(newPath))
    this.fsMutationDao.updateFilePathAtomic(oldPath, newPath, statMtimeMs)
  }

  async addDirectory(dirPath: string, existingWorkspaceId?: number): Promise<number> {
    this.assertNotQuarantined()
    return addDirectoryImpl(this.getQueryProxyHost(), dirPath, existingWorkspaceId)
  }

  async resetWorkspaceDirectoryAnalysis(directoryPath: string): Promise<string[]> {
    this.assertNotQuarantined()
    return resetWorkspaceDirectoryAnalysisImpl(this.getQueryProxyHost(), directoryPath)
  }

  // --- DAO Methods ---
  async getFileAnalysisResult(p: string) {
    if (!this.tryEnsureInitialized()) return null
    return this.fileDao.getFileAnalysisResult(p)
  }
  async getDirectoryAnalysisResult(p: string) {
    if (!this.tryEnsureInitialized()) return null
    return this.fileDao.getDirectoryAnalysisResult(p)
  }
  async updateFileAnalysisResult(id: string, r: any) {
    this.assertNotQuarantined()
    try {
      return await this.fileDao.updateFileAnalysisResult(id, r)
    } catch (err) {
      void this.reportRuntimeCorruption(err)
      throw err
    }
  }
  async resolveUniqueSmartName(
    smartName: string,
    excludeFingerprint: string,
    workspaceId: number
  ): Promise<string> {
    return this.fileDao.resolveUniqueSmartName(smartName, excludeFingerprint, workspaceId)
  }
  async updateAnalysisStage(fileFingerprint: string, stage: number): Promise<void> {
    this.assertNotQuarantined()
    return this.fileDao.updateAnalysisStage(fileFingerprint, stage)
  }
  /**
   * 补齐单个文件的「已分析完成」标记（幂等）。
   * 供分析管道在提前结束的路径上回写状态，避免队列已完成但 is_analyzed 仍为 0。
   */
  async markFileAnalyzed(workspaceId: number, filePath: string): Promise<number> {
    this.assertNotQuarantined()
    return this.fileDao.markFileAnalyzed(workspaceId, filePath)
  }
  async updateAnalysisStageAndQuality(
    fileFingerprint: string,
    stage: number,
    qualityData?: {
      qualityScore?: number | null
      qualityConfidence?: number | null
      qualityReasoning?: string | null
      qualityCriteria?: any | null
    }
  ): Promise<void> {
    this.assertNotQuarantined()
    return this.fileDao.updateAnalysisStageAndQuality(fileFingerprint, stage, qualityData)
  }
  syncFTSTags(fingerprint: string): void {
    this.assertNotQuarantined()
    if (this.fileDao) {
      this.fileDao.syncFTSTags(fingerprint)
    }
  }

  /** P1-D 方案 B：分批刷新 pinyin_state=0 的脏文件（后台调用，非冷启动全库同步） */
  syncPinyinPendingBatch(limit = 200): number {
    if (this.isQuarantined) return 0
    return this.fileDao ? this.fileDao.syncPinyinPendingBatch(limit) : 0
  }

  syncFTSTagsBatch(fingerprints: string[]): void {
    this.assertNotQuarantined()
    if (this.fileDao) {
      const start = performance.now()
      this.fileDao.syncFTSTagsBatch(fingerprints)
      recordMainThreadOpDuration('fts_sync.tags_batch', performance.now() - start)
    }
  }

  // --- Ticket 02: Double-Epoch Cold Body FTS Hooks & Batch Proxies ---

  /** 返回当前主库连接单调代际号（quarantine 进出不自增） */
  getDbEpoch(): number {
    return this.dbEpoch
  }

  /** 返回当前是否处于只读隔离态（供 FTS 异步通道判定回插退避） */
  isDatabaseQuarantined(): boolean {
    return this.isQuarantined
  }

  /** 动态注册冷正文 FTS 脏指纹回调（DatabaseService 建连/重连后通过 getter 自动继承） */
  setBodyFtsDirtyHook(hook: BodyFtsDirtyHook | null): void {
    this.bodyFtsDirtyHook = hook
  }

  /** 注册关库/切区前同步排空钩子（在 dbEpoch++ 与 _db.close() 之前执行） */
  setBeforeCloseHook(
    hook: ((ctx?: { reason?: 'close' | 'switch' | 'checkpoint' | 'reset' }) => void) | null
  ): void {
    this.beforeCloseHook = hook
  }

  /**
   * 预查压缩 BLOB 总字节长度（不触发 SQLite 大 BLOB 拷贝），
   * 内置 450 条 IN 分片保护，供异步 FTS 通道识别 > 2MB 超大单行并拆为单篇独占读。
   */
  getCompressedBodySizes(
    fingerprints: string[],
    expectedEpoch?: number
  ): Array<{ fileFingerprint: string; totalBytes: number }> {
    if (!this._db || fingerprints.length === 0) return []
    if (expectedEpoch !== undefined && this.dbEpoch !== expectedEpoch) return []
    const uniqueFps = Array.from(new Set(fingerprints.filter(Boolean)))
    if (uniqueFps.length === 0) return []
    const out: Array<{ fileFingerprint: string; totalBytes: number }> = []
    for (let i = 0; i < uniqueFps.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueFps.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this._db
        .prepare(
          `SELECT file_fingerprint AS fileFingerprint,
                  COALESCE(LENGTH(content), 0)
                + COALESCE(LENGTH(multimodal_content), 0)
                + COALESCE(LENGTH(ocr), 0)
                + COALESCE(LENGTH(lrc), 0)
                + COALESCE(LENGTH(asr), 0) AS totalBytes
           FROM file_contents
           WHERE file_fingerprint IN (${placeholders})`
        )
        .all(...chunk) as Array<{ fileFingerprint: string; totalBytes: number }>
      out.push(...rows)
    }
    return out
  }

  /**
   * 读取一批文件的压缩正文 BLOB（零主线程同步解压），内置 450 条 IN 分片保护，
   * 供异步 FTS 通道在事务外解压采样。
   */
  readCompressedBodyRows(fingerprints: string[], expectedEpoch?: number): CompressedBodyRow[] {
    if (!this._db || fingerprints.length === 0) return []
    if (expectedEpoch !== undefined && this.dbEpoch !== expectedEpoch) return []
    const uniqueFps = Array.from(new Set(fingerprints.filter(Boolean)))
    if (uniqueFps.length === 0) return []
    const out: CompressedBodyRow[] = []
    for (let i = 0; i < uniqueFps.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueFps.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this._db
        .prepare(
          `SELECT f.id AS fileId,
                  f.file_fingerprint AS fileFingerprint,
                  fc.content AS content,
                  fc.multimodal_content AS multimodalContent,
                  fc.ocr AS ocr,
                  fc.lrc AS lrc,
                  fc.asr AS asr
           FROM files f
           LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
           WHERE f.file_fingerprint IN (${placeholders})`
        )
        .all(...chunk) as CompressedBodyRow[]
      out.push(...rows)
    }
    return out
  }

  /**
   * 短事务写入已解压采样的冷正文 FTS 批次。
   * 写前复检 quarantine / 连接存活 / dbEpoch；事务内逐行复检 files 存在性，严禁复活已删文件。
   */
  syncBodyFtsBatch(entries: DecodedBodyFtsEntry[], expectedEpoch?: number): FtsBatchWriteResult {
    if (this.isQuarantined) {
      return { written: 0, skipped: entries.length, abortedReason: 'quarantined' }
    }
    if (!this._db) {
      return { written: 0, skipped: entries.length, abortedReason: 'db_closed' }
    }
    if (expectedEpoch !== undefined && this.dbEpoch !== expectedEpoch) {
      return { written: 0, skipped: entries.length, abortedReason: 'epoch_mismatch' }
    }
    if (entries.length === 0) {
      return { written: 0, skipped: 0 }
    }

    const db = this._db
    const projection = new FtsProjectionService(db)
    const checkExistsStmt = db.prepare('SELECT id FROM files WHERE file_fingerprint = ?')
    let written = 0
    let skipped = 0

    const txStart = performance.now()
    const runTx = db.transaction(() => {
      if (this.isQuarantined) {
        return 'quarantined' as const
      }
      if (this._db !== db || (expectedEpoch !== undefined && this.dbEpoch !== expectedEpoch)) {
        return 'epoch_mismatch' as const
      }
      for (const entry of entries) {
        const current = checkExistsStmt.get(entry.fileFingerprint) as { id: number } | undefined
        if (!current) {
          skipped += 1
          continue
        }
        projection.syncBodyFts(current.id, {
          fileFingerprint: entry.fileFingerprint,
          content: entry.content,
          multimodalContent: entry.multimodalContent,
          ocr: entry.ocr,
          lrc: entry.lrc,
          asr: entry.asr
        })
        written += 1
      }
      return undefined
    })

    const abortedReason = runTx()
    recordMainThreadOpDuration('fts_sync.body_tx', performance.now() - txStart)
    if (abortedReason) {
      return { written: 0, skipped: entries.length, abortedReason }
    }
    return { written, skipped }
  }

  /**
   * 关库 / 切区有界同步排空（使用当前旧连接，绝不等待异步 Promise）。
   * 逐条同步读取压缩 BLOB → 同步解压 → 写入 files_body_fts；超出 budgetMs 时截断返回剩余指纹。
   */
  syncBodyFtsSyncByFingerprints(
    fingerprints: string[],
    budgetMs: number
  ): { processed: string[]; remaining: string[]; failed: string[] } {
    if (fingerprints.length === 0) {
      return { processed: [], remaining: [], failed: [] }
    }
    if (this.isQuarantined) {
      return { processed: [], remaining: [...fingerprints], failed: [] }
    }
    if (!this._db) {
      return { processed: [], remaining: [...fingerprints], failed: [] }
    }

    const db = this._db
    const projection = new FtsProjectionService(db)
    const selectStmt = db.prepare(
      `SELECT f.id AS fileId,
              f.file_fingerprint AS fileFingerprint,
              fc.content AS content,
              fc.multimodal_content AS multimodalContent,
              fc.ocr AS ocr,
              fc.lrc AS lrc,
              fc.asr AS asr
       FROM files f
       LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
       WHERE f.file_fingerprint = ?`
    )

    const processed: string[] = []
    const failed: string[] = []
    const remaining: string[] = []
    const start = performance.now()

    for (let i = 0; i < fingerprints.length; i++) {
      if (budgetMs <= 0 || (i > 0 && performance.now() - start >= budgetMs)) {
        for (let j = i; j < fingerprints.length; j++) {
          remaining.push(fingerprints[j])
        }
        break
      }
      const fp = fingerprints[i]
      try {
        const row = selectStmt.get(fp) as CompressedBodyRow | undefined
        if (!row) {
          processed.push(fp)
          continue
        }
        const content = decompressText(row.content as any, { strict: true }) ?? ''
        const multimodalContent =
          decompressText(row.multimodalContent as any, { strict: true }) ?? ''
        const ocr = decompressText(row.ocr as any, { strict: true }) ?? ''
        const lrc = decompressText(row.lrc as any, { strict: true }) ?? ''
        const asr = decompressText(row.asr as any, { strict: true }) ?? ''
        db.transaction(() => {
          projection.syncBodyFts(row.fileId, {
            fileFingerprint: row.fileFingerprint,
            content,
            multimodalContent,
            ocr,
            lrc,
            asr
          })
        })()
        processed.push(fp)
      } catch (err) {
        logger.warn(LogCategory.DATABASE_SERVICE, '[BodyFtsSync] 同步排空单行失败，记入坏行:', {
          fingerprint: fp,
          error: err
        })
        failed.push(fp)
      }
    }

    recordMainThreadOpDuration('fts_sync.body_sync_drain', performance.now() - start)
    return { processed, remaining, failed }
  }

  /** 记录最近一次冷正文 FTS 清空落盘时间（复用既有 system_config，零 Schema 变更） */
  recordBodyFtsCleanFlushAt(isoTimestamp: string = new Date().toISOString()): void {
    if (!this._db || this.isQuarantined) return
    try {
      this._db
        .prepare('INSERT OR REPLACE INTO system_config (key, value) VALUES (?, ?)')
        .run('fts_body_last_clean_flush_at', isoTimestamp)
    } catch (err) {
      logger.warn(LogCategory.DATABASE_SERVICE, '[BodyFtsSync] 记录 lastCleanFlushAt 失败:', err)
    }
  }

  /** 读取最近一次冷正文 FTS 清空落盘时间 */
  getBodyFtsLastCleanFlushAt(): string | null {
    if (!this._db) return null
    try {
      const row = this._db
        .prepare('SELECT value FROM system_config WHERE key = ?')
        .get('fts_body_last_clean_flush_at') as { value?: string } | undefined
      return typeof row?.value === 'string' && row.value.length > 0 ? row.value : null
    } catch {
      return null
    }
  }

  /**
   * 轨道 B 增量自愈查询（零全表 BLOB 解压）：
   * 仅查 (缺失 files_body_fts rowid) ∪ (workspace_files.last_analyzed_at >= lastCleanFlushAt)。
   */
  queryBodyFtsReconcileCandidates(lastCleanFlushAtIso?: string | null, limit = 500): string[] {
    if (!this._db) return []
    const fallbackIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    const sinceIso = lastCleanFlushAtIso || this.getBodyFtsLastCleanFlushAt() || fallbackIso
    try {
      const hasDocsize = Boolean(
        this._db
          .prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files_body_fts_docsize'`
          )
          .get()
      )
      const missingClause = hasDocsize
        ? `NOT EXISTS (SELECT 1 FROM files_body_fts_docsize d WHERE d.id = f.id)`
        : `NOT EXISTS (SELECT 1 FROM files_body_fts b WHERE b.rowid = f.id)`

      const rows = this._db
        .prepare(
          `SELECT DISTINCT f.file_fingerprint AS fp
           FROM files f
           LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
           WHERE (
             (
               (fc.content IS NOT NULL OR fc.multimodal_content IS NOT NULL OR fc.ocr IS NOT NULL OR fc.lrc IS NOT NULL OR fc.asr IS NOT NULL)
               AND ${missingClause}
             )
             OR EXISTS (
               SELECT 1 FROM workspace_files wf
               WHERE wf.file_fingerprint = f.file_fingerprint
                 AND wf.last_analyzed_at IS NOT NULL
                 AND wf.last_analyzed_at >= ?
             )
           )
           LIMIT ?`
        )
        .all(sinceIso, limit) as Array<{ fp: string }>
      return rows.map(r => r.fp).filter(Boolean)
    } catch (err) {
      logger.warn(LogCategory.DATABASE_SERVICE, '[BodyFtsSync] 轨道 B 增量对账查询失败:', err)
      return []
    }
  }

  clearDimensionsCache(): void {
    if (this.fileDao) {
      this.fileDao.clearDimensionsCache()
    }
  }
  async getAllFiles(limit?: number, offset?: number) {
    return this.fileDao.getAllFiles(limit, offset)
  }
  async searchFilesFTS(q: string, wsId?: number) {
    try {
      return await this.fileDao.searchFilesFTS(q, wsId)
    } catch (err) {
      void this.reportRuntimeCorruption(err)
      throw err
    }
  }
  async searchVirtualDirectoryFiles(keyword: string, virtualDirectoryId?: number): Promise<any[]> {
    return this.fileDao.searchVirtualDirectoryFTS(keyword, virtualDirectoryId)
  }
  async countAnalyzedFilesByWorkspace(wsId: number): Promise<number> {
    return this.fileDao.countAnalyzedFilesByWorkspace(wsId)
  }
  async getAnalyzedFilesByWorkspace(wsId: number, limit?: number) {
    return this.fileDao.getAnalyzedFilesByWorkspace(wsId, limit)
  }
  async getAnalyzedFileByContentHash(h: string) {
    return this.fileDao.getAnalyzedFileByContentHash(h)
  }
  async getFileByPath(p: string) {
    return this.fileDao.getFileByPath(p)
  }
  /**
   * 按文件 ID 或路径获取文件分析数据（供外部 API 与技能调用）
   */
  async getFileAnalysisData(fileIdOrPath: number | string, _fields?: string[]) {
    if (
      typeof fileIdOrPath === 'string' &&
      (fileIdOrPath.includes('/') || fileIdOrPath.includes('\\'))
    ) {
      return this.fileDao.getFileByPath(fileIdOrPath)
    }
    const id = Number(fileIdOrPath)
    if (!id || isNaN(id)) return null
    const path = this.fileDao.getFilePathById(id)
    if (!path) return null
    return this.fileDao.getFileByPath(path)
  }
  /**
   * 分页获取文件分析数据（供外部 API 与技能调用）。
   * - 显式传入 fields 且不含 'content' 时，仅走共享热列投影（0 BLOB 读取）；
   * - 未传 fields（兼容既有外部 Skill 缺省文本消费，默认 limit=20）或显式含 'content' 时，按需回查 fc.content；
   * - 严禁在此无声钳制 limit（防调用方误判尾页静默丢数据），超限拦截由 HTTP 路由层 400 fail-fast 承担。
   */
  async getPagedFileAnalysisData(limit = 20, offset = 0, fields?: string[]) {
    const normalizedFields = Array.isArray(fields)
      ? fields.map(f => f.trim()).filter(Boolean)
      : undefined
    const includeContent =
      !normalizedFields || normalizedFields.length === 0 || normalizedFields.includes('content')
    return this.fileDao.getAllFiles(limit, offset, { includeContent })
  }
  /**
   * 按工作区路径取文件指纹（轻量查询，不加载 contents）。
   *
   * 供只有路径、需要指纹的场景使用（如 Stage 5 高维修正解析队列项指纹）。
   * 服务层不应自行拼 SQL——指纹所在表与列名属 DAO 的领域知识。
   */
  getFileFingerprintByPath(filePath: string): string | null {
    return this.fileDao.getFileFingerprintByPath(filePath)
  }
  async getFilesByParentPath(p: string, wsId: number) {
    return this.fileDao.getFilesByParentPath(p, wsId)
  }
  /**
   * SC-2：目录增量扫描专用存量读取（零 LEFT JOIN files，直击 idx_wf_diff_cover 覆盖索引）。
   * 仅返回增量 diff 所需字段，根治「未分析文件 files.size 为 NULL → LEFT JOIN 后恒失配重扫」Bug。
   * file_size/mtime_ms 为切片A 预计算列，未分析文件（file_fingerprint IS NULL）亦有物理值可比对。
   */
  async getWorkspaceFilesForDiffScan(wsId: number, dirId: number) {
    return getWorkspaceFilesForDiffScanImpl(this.getQueryProxyHost(), wsId, dirId)
  }
  /**
   * SC-4：排除规则变更后异步分批重算 workspace_files.is_ignored 预计算列。
   * 每批 2000 行分事务更新，严禁长事务锁死主库阻塞并发读写（实施铁律 4）。
   * @returns { totalChecked, updatedToIgnored, updatedToActive } 统计（无翻转则 0 写盘）
   */
  async refreshWorkspaceFilesIgnoredState(rules?: IIgnoreRule[]): Promise<{
    totalChecked: number
    updatedToIgnored: number
    updatedToActive: number
  }> {
    this.assertNotQuarantined()
    return refreshWorkspaceFilesIgnoredStateImpl(this.getQueryProxyHost(), rules)
  }
  async getFilesByWorkspaceId(workspaceId: number) {
    return getFilesByWorkspaceIdImpl(this.getQueryProxyHost(), workspaceId)
  }
  async updateFileMetadata(p: string, s: fs.Stats) {
    this.assertNotQuarantined()
    return this.fileDao.updateFileMetadata(p, s)
  }
  async updateFileHitStatus(h: string, h2: boolean) {
    this.assertNotQuarantined()
    return this.fileDao.updateFileHitStatus(h, h2)
  }
  async updateFileThumbnail(p: string, t: string | null) {
    this.assertNotQuarantined()
    return this.fileDao.updateFileThumbnail(p, t)
  }
  async resetFileAnalysis(p: string) {
    this.assertNotQuarantined()
    return this.fileDao.resetFileAnalysis(p)
  }
  async updateFileModifiedTime(p: string, m: Date) {
    this.assertNotQuarantined()
    return this.updateFileMetadata(p, await fs.promises.stat(p))
  }

  // --- Workspace Methods ---
  private workspaceWhitelistListeners = new Set<() => void>()

  /** 注册工作区白名单变更监听器（供 ff-thumb:// 协议事件驱动刷新，零循环依赖） */
  onWorkspaceWhitelistChanged(listener: () => void): () => void {
    this.workspaceWhitelistListeners.add(listener)
    return () => {
      this.workspaceWhitelistListeners.delete(listener)
    }
  }

  private emitWorkspaceWhitelistChanged(): void {
    for (const listener of this.workspaceWhitelistListeners) {
      try {
        listener()
      } catch (err) {
        logger.warn(LogCategory.DATABASE, '[DatabaseService] 工作区白名单监听器回调异常:', err)
      }
    }
  }

  async addWorkspaceDirectory(d: WorkspaceDirectory) {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return null
    const wsId = await this.workspaceDao.add(d)
    await this.addDirectory(d.path, wsId)
    this.emitWorkspaceWhitelistChanged()
    return wsId
  }
  async getAllWorkspaceDirectories() {
    await this.ensureInitialized()
    if (!this.workspaceDao) return []
    return this.workspaceDao.getAll()
  }
  async getWorkspaceDirectoriesWithStats() {
    await this.ensureInitialized()
    if (!this.workspaceDao) return []
    return this.workspaceDao.getAllWithStats()
  }
  async getCurrentWorkspaceDirectory() {
    await this.ensureInitialized()
    if (!this.workspaceDao) return null
    return this.workspaceDao.getCurrent()
  }
  async setCurrentWorkspaceDirectory(p: string) {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return
    return this.workspaceDao.setCurrent(p)
  }
  async deleteWorkspaceDirectory(p: string) {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return
    const wsId = await this.getWorkspaceIdByPath(p)
    const deleted = await this.workspaceDao.delete(p)
    if (typeof wsId === 'number' && wsId > 0) {
      bumpJ13WorkspaceGeneration(wsId)
    }
    this.emitWorkspaceWhitelistChanged()
    return deleted
  }
  async updateWorkspaceDirectoryAutoWatch(id: number, a: boolean) {
    this.assertNotQuarantined()
    if (!this.workspaceDao) return
    return this.workspaceDao.updateAutoWatch(id, a)
  }
  async updateAutoWatch(id: number, a: boolean) {
    return this.updateWorkspaceDirectoryAutoWatch(id, a)
  }
  async updateWorkspaceDirectoryLastScan(id: number) {
    this.assertNotQuarantined()
    if (!this.workspaceDao) return
    return this.workspaceDao.updateLastScan(id)
  }
  async updateWorkspaceWhitelistPatterns(
    workspaceId: number,
    patterns: string[]
  ): Promise<boolean> {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return false
    return this.workspaceDao.updateWhitelistPatterns(workspaceId, patterns)
  }
  async calculateWhitelistImpact(workspaceId: number, patterns: string[]) {
    await this.ensureInitialized()
    if (!this.workspaceDao) return { totalFiles: 0, includedFiles: 0, excludedFiles: 0 }
    return this.workspaceDao.calculateWhitelistImpact(workspaceId, patterns)
  }
  async updateWorkspaceBoundWorkflow(
    workspaceId: number,
    workflowId: string | null
  ): Promise<boolean> {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return false
    return this.workspaceDao.updateBoundWorkflow(workspaceId, workflowId)
  }
  deleteAnalysisQueueItems(ids: number[]): void {
    this.assertNotQuarantined()
    deleteAnalysisQueueItemsImpl(this.getQueryProxyHost(), ids)
  }
  async getWorkspaceDirectoryById(id: number) {
    if (!this.workspaceDao) return null
    return this.workspaceDao.getById(id)
  }
  async getWorkspaceDirectoryByPath(p: string) {
    if (!this.workspaceDao) return null
    return this.workspaceDao.getByPath(p)
  }
  async findRootWorkspaceDirectory(p: string) {
    if (!this.workspaceDao) return null
    return this.workspaceDao.findRoot(p)
  }
  async getWorkspaceIdByPath(p: string) {
    if (!this.workspaceDao) return null
    return (await this.workspaceDao.findRoot(p))?.id || null
  }

  /**
   * 获取工作区专有配置 (已就绪强类型或待配置对象)
   */
  async getWorkspaceConfig(workspaceId: number): Promise<WorkspaceConfig> {
    await this.ensureInitialized()
    if (!this.workspaceDao) return parseWorkspaceConfig(null)
    return this.workspaceDao.getConfig(workspaceId)
  }

  /**
   * 更新工作区专有配置
   */
  async updateWorkspaceConfig(workspaceId: number, config: WorkspaceConfig): Promise<boolean> {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.workspaceDao) return false
    return this.workspaceDao.updateConfig(workspaceId, config)
  }

  /**
   * 检查工作区是否已配置就绪 (调度前置门闩硬校验)
   */
  async isWorkspaceConfigReady(workspaceId: number): Promise<boolean> {
    await this.ensureInitialized()
    if (!this.workspaceDao) return false
    return this.workspaceDao.isConfigReady(workspaceId)
  }

  /**
   * 确保工作区配置处于就绪状态 (若为 pending，自适应赋予默认未绑定工作流的就绪策略)
   */
  async ensureWorkspaceConfigReady(workspaceId: number): Promise<boolean> {
    await this.ensureInitialized()
    if (!this.workspaceDao) return false
    return this.workspaceDao.ensureConfigReady(workspaceId)
  }

  // --- Local Workflow Methods ---
  async getLocalWorkflowById(id: string): Promise<LocalWorkflowRecord | undefined> {
    await this.ensureInitialized()
    if (!this.localWorkflowDao) return undefined
    return this.localWorkflowDao.getById(id)
  }

  async getAllLocalWorkflows(): Promise<LocalWorkflowRecord[]> {
    await this.ensureInitialized()
    if (!this.localWorkflowDao) return []
    return this.localWorkflowDao.getAll()
  }

  async saveLocalWorkflow(
    record: Omit<LocalWorkflowRecord, 'created_at' | 'modified_at'>
  ): Promise<boolean> {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.localWorkflowDao) return false
    return this.localWorkflowDao.upsert(record)
  }

  async deleteLocalWorkflow(id: string): Promise<boolean> {
    this.assertNotQuarantined()
    await this.ensureInitialized()
    if (!this.localWorkflowDao) return false
    return this.localWorkflowDao.delete(id)
  }

  // --- Tag & Unit Methods ---
  async createUnit(d: UnitCreationData) {
    this.assertNotQuarantined()
    return this.tagUnitDao.createUnit(d)
  }
  async getUnit(id: number) {
    return this.tagUnitDao.getUnit(id)
  }
  async updateUnit(id: number, p: Partial<Unit>) {
    this.assertNotQuarantined()
    return this.tagUnitDao.updateUnit(id, p)
  }
  async deleteUnit(id: number) {
    this.assertNotQuarantined()
    return this.tagUnitDao.deleteUnit(id)
  }
  async getUnitsForFile(id: number) {
    return this.tagUnitDao.getUnitsForFile(id)
  }
  async createFileUnitRelation(id: number, uid: number) {
    this.assertNotQuarantined()
    return this.tagUnitDao.createFileUnitRelation(id, uid)
  }
  async getUnitsForPath(p: string) {
    return this.tagUnitDao.getUnitsForPath(p)
  }
  async getFileTagsByFileId(f: string) {
    return this.tagUnitDao.getFileTagsByFileId(f)
  }

  // --- Queue Methods ---
  getAnalysisQueue() {
    return this.queueDao.getAnalysisQueue()
  }
  /** 抢占式提取队头待办任务（普通分析恒优先于高维修正，ADR-0046 / CONTEXT.md 抢占式单队列调度） */
  fetchNextQueueItem(taskType?: AnalysisTaskType) {
    return this.queueDao.fetchNextQueueItem(taskType)
  }
  async enqueueAnalysis(item: {
    item_id: number | null
    item_type?: 'file' | 'directory'
    task_type?: AnalysisTaskType
    status: string
    progress?: number
    force_reanalyze?: boolean
    meta?: Record<string, any>
  }): Promise<number> {
    this.assertNotQuarantined()
    return this.queueDao.enqueueAnalysis(item)
  }
  enqueueAnalysisSync(item: {
    item_id: number | null
    item_type?: 'file' | 'directory'
    task_type?: AnalysisTaskType
    status: string
    progress?: number
    force_reanalyze?: boolean
    meta?: Record<string, any>
  }): number {
    this.assertNotQuarantined()
    return this.queueDao.enqueueAnalysis(item)
  }
  updateAnalysisQueue(item: {
    id: number
    status?: string
    progress?: number
    error?: string | null
    result?: string | null
    taskType?: AnalysisTaskType
    task_type?: AnalysisTaskType
    filterTaskType?: AnalysisTaskType
  }) {
    this.assertNotQuarantined()
    return this.queueDao.updateAnalysisQueue(item)
  }
  clearNonCompletedAnalysis() {
    this.assertNotQuarantined()
    return this.queueDao.clearNonCompletedAnalysis()
  }
  clearPendingAnalysis(taskType?: AnalysisTaskType) {
    this.assertNotQuarantined()
    return this.queueDao.clearPendingAnalysis(taskType)
  }
  retryFailedAnalysis(taskType?: AnalysisTaskType) {
    this.assertNotQuarantined()
    return this.queueDao.retryFailedAnalysis(taskType)
  }
  deleteAnalysis(id: number) {
    this.assertNotQuarantined()
    return this.queueDao.deleteAnalysis(id)
  }

  async addFilesFromPathsBatch(
    fileInfos: { filePath: string; stats: fs.Stats }[],
    workspaceId: number
  ): Promise<void> {
    this.assertNotQuarantined()
    return addFilesFromPathsBatchImpl(this.getQueryProxyHost(), fileInfos, workspaceId)
  }

  // --- Misc Methods ---
  getDbPath(): string {
    return this.dbPath
  }

  async runPhaseBStorageOptimization(options?: {
    forceIgnoreThrottle?: boolean
  }): Promise<PhaseBVacuumResult> {
    if (!this._db || !this.dbPath) {
      return { executed: false, skippedReason: 'db_not_initialized' }
    }
    if (this.isQuarantined) {
      return { executed: false, skippedReason: 'db_quarantined' }
    }
    return runPhaseBVacuum({
      db: this._db,
      dbPath: this.dbPath,
      isIntegrityCheckRunning: () => this.isIntegrityCheckRunning,
      acquireMaintenanceLock: () => this.acquireMaintenanceLock(),
      releaseMaintenanceLock: () => this.releaseMaintenanceLock(),
      releaseTaxonomyDb: targetPath =>
        omniClient.releaseTaxonomyDb(targetPath, { force: true, throwOnError: true }),
      forceIgnoreThrottle: options?.forceIgnoreThrottle
    })
  }

  async addFile(file: FileInfo) {
    this.assertNotQuarantined()
    return this.addFileFromPath(file.path, '')
  }
  async isConnected() {
    return this._db !== null
  }
  async close(options?: { reason?: 'close' | 'switch' }) {
    this.cancelScheduledFtsBodyBackfill()
    this.idleCheckpointHandle?.cancel()
    this.idleCheckpointHandle = null
    try {
      this.beforeCloseHook?.({ reason: options?.reason ?? 'close' })
    } catch (e) {
      logger.error(LogCategory.DATABASE_SERVICE, '关闭数据库前执行 FTS 同步排空失败:', e)
    }
    try {
      AccessTimeBatchUpdater.getInstance().flush()
    } catch (e) {
      logger.error(LogCategory.DATABASE_SERVICE, '关闭数据库前刷新 accessed_at 失败:', e)
    }
    if (this._db) {
      this.dbEpoch += 1
      ;(this._db as any).close()
      this._db = null
      this.initPromise = null
    }
    try {
      const { setMountedDbRegion } = await import('../../../main/worktree-env')
      setMountedDbRegion(null)
    } catch {}
  }

  /**
   * [DB-15] 大批量导入 / 重置收尾后挂起一次空闲 PASSIVE checkpoint。
   * PASSIVE 不阻塞读写；同一时刻只保留一个空闲片，忙时把机会让给交互写与查询。
   */
  scheduleIdleCheckpoint(reason: string): void {
    scheduleIdleCheckpointImpl(this.getQueryProxyHost(), reason)
  }

  /** W4 压测读取最近一次空闲 checkpoint 的 (busy, log, checkpointed) 原始值 */
  getLastIdleCheckpoint(): IdleCheckpointRecord | null {
    return getLastIdleCheckpointImpl(this.getQueryProxyHost())
  }

  private runIdleCheckpointNow(reason: string): void {
    runIdleCheckpointNowImpl(this.getQueryProxyHost(), reason)
  }

  /**
   * [Issue 04 Step 5 / R2-8] 退出时序：应用关闭前对主库执行安全 checkpoint。
   * 须在 Omni 子进程已停止（释放只读连接池）之后调用；用 busy_timeout=1500 包裹，
   * 并发只读游标未清空时 PASSIVE 立即安全放行，杜绝退出卡死。
   */
  async checkpointBeforeClose(): Promise<void> {
    try {
      this.beforeCloseHook?.({ reason: 'checkpoint' })
    } catch (e) {
      logger.warn(LogCategory.DATABASE_SERVICE, 'checkpointBeforeClose 前执行 FTS 排空失败:', e)
    }
    return checkpointBeforeCloseImpl(this.getQueryProxyHost())
  }

  async resetAllAnalysisData(): Promise<void> {
    return resetAllAnalysisDataImpl(this.getQueryProxyHost(), () => {
      try {
        this.beforeCloseHook?.({ reason: 'reset' })
      } catch (e) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          'resetAllAnalysisData 前执行 FTS 重置钩子失败:',
          e
        )
      }
    })
  }

  /**
   * 根据 ID 更新 workspace_files 的 status 状态
   */
  async updateFileStatus(fileId: number, status: number): Promise<void> {
    this.assertNotQuarantined()
    return updateFileStatusImpl(this.getQueryProxyHost(), fileId, status)
  }

  /**
   * 根据路径更新 workspace_files 的 status 状态
   */
  async updateFileStatusByPath(filePath: string, status: number): Promise<void> {
    this.assertNotQuarantined()
    return updateFileStatusByPathImpl(this.getQueryProxyHost(), filePath, status)
  }

  /**
   * 全局直接删除指定维度标签（同时兼容模型 B 受控标签 `omw.*`/`hownet.*`/`builtin.*` 与私有标签 `file_tags_private`）。
   *
   * 精确分支优先：
   * - 若传入 `options.codePath` / `options.codePaths`，仅删除对应物化路径及其子树下的 `file_tag_relations`
   *   （防删除 `文档 > 小说 > 题材 > 美食` 时误杀其他分支同名标签），并回收孤儿 `tag_paths` 与无引用的私有标签；
   * - 否则按 `options.code` / `file_tags_private` / 受控概念字典 / `tag_aliases` 反查目标 `tag_code` 删除关联。
   *
   * 严禁 0 命中时伪造 `true`：仅当实际删除了至少 1 条关联或私有标签记录时才返回 `true`。
   */
  async deleteTagGlobally(
    dimensionId: number | string,
    tagName: string,
    options?: {
      code?: string
      codePath?: string
      codePaths?: string[]
      viaParentCode?: string
    }
  ): Promise<boolean> {
    this.assertNotQuarantined()
    return deleteTagGloballyImpl(this.getQueryProxyHost(), dimensionId, tagName, options)
  }

  /**
   * 批量应用/解除维度标签
   */
  async batchApplyTags(
    operation: import('@firefly/types').BatchTagOperation
  ): Promise<import('@firefly/types').BatchTagResult> {
    this.assertNotQuarantined()
    return batchApplyTagsImpl(this.getQueryProxyHost(), operation)
  }

  /**
   * S2 互斥收拢的作用域判定（规格 §3.2 `resolveScopeMode`，是 `classifyDimensionMutexScope` 的写库侧包装）
   */
  protected resolveBatchTagScopeMode(
    parentCode: string,
    cache: Map<string, 'single' | 'multi' | 'skip'>,
    db: Database.Database
  ): 'single' | 'multi' | 'skip' {
    return resolveBatchTagScopeModeImpl(parentCode, cache, db)
  }

  /**
   * 多语言展示层标签名解析器 (Tag Display Resolver)
   * ADR-0038 / Issue #682 / tag-aliases-lang-tables：
   * 1. 受控 + 动态标签展示名统一查主库当前语言分表 tag_aliases（本地持久化镜像，零网络）；
   * 2. 用户/扩展标签兜底读取本地 file_tags_private.name；
   * 3. 彻底废除对 omw_lexical_entries 等只读语义表的裸 SQL 查询与 TaxonomyAliasCache 内存总线。
   *
   * @param tagCodes 需要解析显示名称的标签 code 数组
   * @param locale 当前目标语言代码 (如 'zh-CN', 'en-US')，缺省为当前系统语言
   */
  public getCurrentLanguage(): string {
    return this.currentLanguage
  }

  public resolveTagDisplayNames(
    tagCodes: string[],
    locale?: string,
    dbInstance?: Database.Database
  ): Record<string, string> {
    if (!tagCodes || tagCodes.length === 0) return {}
    const activeDb = dbInstance ?? this._db ?? null
    return resolveTagDisplayNamesSSOT(
      activeDb,
      tagCodes,
      locale || this.currentLanguage || undefined
    )
  }

  /**
   * 按 lemma 快速查询受控标签 tag_code (反查，走当前语言分表 lemma 索引)
   * 优先级：omw.* > builtin.*（与旧 TaxonomyAliasCache 反查映射规则一致）
   *
   * ADR-0048 两阶段跨语言反查：当前语言分表未命中时走 Unicode LID 异语分表反查，
   * 异语命中后反查当前语言 is_canonical = 1 规范名就地本地化（与 Rust 侧
   * resolve_controlled_tag_two_stage 对齐，Q2 选项 A）。
   *
   * @returns 命中的受控 code；`localized` 为异语命中时的当前语言规范展示名（同语种命中时为 undefined）
   */
  public findTagCodeByLemma(
    lemma: string,
    locale?: string
  ): { tagCode: string; localized?: string } | undefined {
    if (!lemma || !this._db) return undefined
    try {
      return findTagCodeTwoStage(this._db, lemma, locale, this.currentLanguage)
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, 'findTagCodeByLemma 反查失败:', error)
      return undefined
    }
  }

  /**
   * 运行时「首见回源」：把从 Omni inspectTags 回源命中的受控词补写进 tag_aliases 单表镜像。
   *
   * 防污染闸（Issue 02 Step 3 / Spec §B L326-344）：只放行受控前缀 omw.* / hownet.* / builtin.*，
   * 非受控码（_ext.* / user.* / custom.*）一律 logger.warn 后过滤，绝不入表（撞 CHECK 物理免疫）。
   *
   * R2-4 成对规范名三步 Upsert（单事务）：
   *   ① 写 is_canonical=1 前先降级同 (locale,tag_code) 下不同的旧规范名（防撞 uq_tag_aliases_one_canonical）；
   *   ② 规范名 ON CONFLICT DO UPDATE 且 count=MAX(不回退)；
   *   ③ 同义词 is_canonical=0 绝不清空既有 is_canonical=1。
   *
   * @param rows 回源命中的别名行（tagCode + lemma + isCanonical；同义词对由调用方成对传入）
   * @param locale 目标语言，如 zh-CN
   * @returns 实际写入行数（过滤非受控后）
   */
  public seedTagAliasRows(
    rows: Array<{
      tagCode: string
      lemma: string
      isCanonical?: boolean
      n?: number
      count?: number
    }>,
    locale?: string
  ): number {
    if (!this._db || this.isQuarantined) return 0
    try {
      return seedTagAliasesSingleTable(this._db, locale || this.currentLanguage || 'zh-CN', rows)
    } catch (error) {
      logger.warn(LogCategory.DATABASE_SERVICE, 'seedTagAliasRows 补写单表失败:', error)
      return 0
    }
  }

  /**
   * 按 tag_code 快速查询当前语言规范展示名（单表 tag_aliases，优先规范名）
   */
  public findLemmaByTagCode(tagCode: string, locale?: string): string | undefined {
    if (!tagCode || !this._db) return undefined
    const safeLocale = normalizeSupportedLocale(locale || this.currentLanguage || 'zh-CN')
    try {
      const rows = this._db
        .prepare(
          `SELECT lemma FROM tag_aliases
           WHERE locale = ? AND tag_code = ? AND is_canonical = 1
           ORDER BY count DESC
           LIMIT 1`
        )
        .all(safeLocale, tagCode) as { lemma: string }[]
      return rows[0]?.lemma
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, 'findLemmaByTagCode 查询失败:', error)
      return undefined
    }
  }

  /**
   * AI 分析完成后将 dense 向量写入 Omni zvec（替代旧 file_vectors BLOB 堆表）
   * `encoderId` 必填：向量真实编码器出处（zvec v3 encoder_id），由调用方从 perceive 响应原样透传，
   * 禁止本层按档位或语言补默认值。
   */
  public async upsertFileVectorToOmni(
    fileFingerprint: string,
    embedding: number[] | Float32Array | null | undefined,
    encoderId: number
  ): Promise<boolean> {
    if (!fileFingerprint || !embedding) return false
    const vector = embedding instanceof Float32Array ? Array.from(embedding) : embedding
    if (!Array.isArray(vector) || vector.length === 0) return false
    const res = await omniClient.upsertVector(fileFingerprint, vector, encoderId)
    return !!res?.success
  }

  /**
   * 批量将切片或文件 dense 向量写入 Omni zvec
   * 每个条目必须携带自己的 `encoderId`（视频切片与主向量可能不同源），禁止本层统一猜测。
   */
  public async upsertFileVectorsToOmni(
    items: Array<{ fileFingerprint: string; vector: number[] | Float32Array; encoderId: number }>
  ): Promise<boolean> {
    if (!items || items.length === 0) return true
    const validItems: Array<{ fileFingerprint: string; vector: number[]; encoderId: number }> = []
    for (const item of items) {
      if (!item.fileFingerprint || !item.vector) continue
      const v = item.vector instanceof Float32Array ? Array.from(item.vector) : item.vector
      if (Array.isArray(v) && v.length > 0) {
        validItems.push({
          fileFingerprint: item.fileFingerprint,
          vector: v,
          encoderId: item.encoderId
        })
      }
    }
    if (validItems.length === 0) return true
    const res = await omniClient.upsertVectors(validItems)
    return !!res?.success
  }

  /**
   * 批量写入视频时序切片记录
   */
  insertVideoChunks(chunks: VideoChunkRecord[]): void {
    this.assertNotQuarantined()
    this.ensureInitialized()
    this.fileDao!.insertVideoChunks(chunks)
  }

  /**
   * [Issue 04 Step 3 / FIN-12] 每完成一段，单事务内按 [startSec, endSec) 区间替换 chunks。
   * 分段续跑只重算未完成段，已完成段 chunks 在 DB 中稳定留存。
   */
  replaceVideoChunksInRange(
    fileFingerprint: string,
    chunks: VideoChunkRecord[],
    startSec: number,
    endSec: number
  ): void {
    this.assertNotQuarantined()
    this.ensureInitialized()
    this.fileDao!.replaceVideoChunksInRange(fileFingerprint, chunks, startSec, endSec)
  }

  /**
   * 按指纹获取视频时序切片记录
   */
  getVideoChunks(fileFingerprint: string): Array<{
    id?: number
    fileFingerprint: string
    chunkIndex: number
    startSec: number
    endSec: number
    repPtsSec: number
    meta: Record<string, any>
    samplingIntervalSeconds: number
    createdAt?: string
  }> {
    this.ensureInitialized()
    return this.fileDao!.getVideoChunks(fileFingerprint)
  }

  getVideoChunkTags(fileFingerprint: string) {
    this.ensureInitialized()
    return this.fileDao!.getVideoChunkTags(fileFingerprint)
  }

  getAggregatedVideoChunkTags(
    fileFingerprint: string,
    opts?: {
      minFrequency?: number
      minConfidence?: number
      highConfidenceBypass?: number
      limit?: number | null
      sortBy?: 'time' | 'score'
    }
  ) {
    this.ensureInitialized()
    return this.fileDao!.getAggregatedVideoChunkTags(fileFingerprint, opts)
  }

  getVideoChunkTagsByFilePath(
    filePath: string,
    opts?: {
      minFrequency?: number
      minConfidence?: number
      highConfidenceBypass?: number
      limit?: number | null
      sortBy?: 'time' | 'score'
      locale?: string
    }
  ): Array<ReturnType<FileDao['getAggregatedVideoChunkTags']>[number] & { tagName: string }> {
    this.ensureInitialized()
    const rows = this.fileDao!.getVideoChunkTagsByFilePath(filePath, opts)
    if (rows.length === 0) return []
    // Egress 展示名反查（Code-First v1.8.2）：统一走 resolveTagDisplayNamesSSOT，
    // 未命中任何字典时受控词保留原 code（触发上层读修复微批），孤儿私有词保留 ''（由 UI 过滤空芯片）
    const displayMap = this.resolveTagDisplayNames(
      rows.map(r => r.tagCode),
      opts?.locale
    )
    return rows.map(r => ({
      ...r,
      tagName: Object.prototype.hasOwnProperty.call(displayMap, r.tagCode)
        ? displayMap[r.tagCode]
        : r.tagCode
    }))
  }

  /**
   * 按指纹删除视频时序切片记录
   */
  deleteVideoChunks(fileFingerprint: string): void {
    this.assertNotQuarantined()
    this.ensureInitialized()
    this.fileDao!.deleteVideoChunks(fileFingerprint)
  }

  /**
   * 启动时清理残留的 processing 状态，保护崩溃后任务安全恢复 (ISS-25 / ISS-37)
   */
  getVideoSegments(fileId: string) {
    return this.fileDao.getVideoSegments(fileId)
  }

  getIncompleteVideoFiles() {
    return this.fileDao.getIncompleteVideoFiles()
  }

  getWorkspaceIdsWithPendingVideoSegments(): number[] {
    return this.fileDao?.getWorkspaceIdsWithPendingVideoSegments() ?? []
  }

  getPendingVideoSegmentsForWorkspace(workspaceId: number, maxStartPtsSec: number) {
    return this.fileDao?.getPendingVideoSegmentsForWorkspace(workspaceId, maxStartPtsSec) ?? []
  }

  getWorkspacePendingBackfillVideos(workspaceId: number, effectiveLimitSec: number) {
    return this.fileDao?.getWorkspacePendingBackfillVideos(workspaceId, effectiveLimitSec) ?? []
  }

  skipWorkspacePendingVideoBackfill(workspaceId: number, scope?: 'all' | 'failed'): number {
    return this.fileDao?.skipWorkspacePendingVideoBackfill(workspaceId, scope) ?? 0
  }

  clearVideoBackfillClearedMeta(workspaceId: number, fileFingerprint?: string): number {
    return this.fileDao?.clearVideoBackfillClearedMeta(workspaceId, fileFingerprint) ?? 0
  }

  resetFailedVideoSegmentsForWorkspace(workspaceId: number, effectiveLimitSec: number): number {
    return this.fileDao?.resetFailedVideoSegmentsForWorkspace(workspaceId, effectiveLimitSec) ?? 0
  }

  resetUpgradedVideoSegmentsForWorkspace(
    workspaceId: number,
    effectiveLimitSec: number,
    expectedParamsHash: string,
    isReusableFn: (seg: { status?: string; params_hash?: string }, expectedHash: string) => boolean
  ): number {
    return (
      this.fileDao?.resetUpgradedVideoSegmentsForWorkspace(
        workspaceId,
        effectiveLimitSec,
        expectedParamsHash,
        isReusableFn
      ) ?? 0
    )
  }

  unlockVideoSegments(): number {
    return this.fileDao?.unlockVideoSegments() ?? 0
  }

  lockPendingVideoSegments(fileId?: string): number {
    return this.fileDao?.lockPendingVideoSegments(fileId) ?? 0
  }

  resetDanglingVideoSegmentsOnStartup(): void {
    if (this.fileDao) {
      this.fileDao.resetDanglingVideoSegmentsOnStartup()
    }
  }

  upsertVideoSegment(segment: Parameters<FileDao['upsertVideoSegment']>[0]): void {
    this.assertNotQuarantined()
    this.fileDao?.upsertVideoSegment(segment)
  }

  pruneVideoSegmentsFromIndex(fileId: string, fromSegmentIndex: number): number {
    this.assertNotQuarantined()
    return this.fileDao?.pruneVideoSegmentsFromIndex(fileId, fromSegmentIndex) ?? 0
  }

  markVideoSegmentProcessing(fileId: string, segmentIndex: number): boolean {
    this.assertNotQuarantined()
    return this.fileDao?.markVideoSegmentProcessing(fileId, segmentIndex) ?? false
  }

  markVideoSegmentFailedOrPending(fileId: string, segmentIndex: number, errorMsg: string): void {
    this.assertNotQuarantined()
    this.fileDao?.markVideoSegmentFailedOrPending(fileId, segmentIndex, errorMsg)
  }

  markVideoSegmentTerminalFailed(fileId: string, segmentIndex: number, errorMsg: string): void {
    this.assertNotQuarantined()
    this.fileDao?.markVideoSegmentTerminalFailed(fileId, segmentIndex, errorMsg)
  }

  rollbackVideoSegmentProcessing(fileId: string, segmentIndex: number): void {
    if (this.isQuarantined) return
    this.fileDao?.rollbackVideoSegmentProcessing(fileId, segmentIndex)
  }

  resetEmptyCompletedVideoSegment(fileId: string, segmentIndex: number): boolean {
    this.assertNotQuarantined()
    return this.fileDao?.resetEmptyCompletedVideoSegment(fileId, segmentIndex) ?? false
  }

  getVideoCoverageStatsBatch(fileIds: string[]) {
    return this.fileDao?.getVideoCoverageStatsBatch(fileIds) ?? new Map()
  }

  markVideoSegmentCompleted(
    fileId: string,
    segmentIndex: number,
    stats: {
      frameCount: number
      visualEmbeddedCount: number
      asrTranscriptChars: number
      paramsHash?: string
    }
  ): void {
    this.assertNotQuarantined()
    this.fileDao?.markVideoSegmentCompleted(fileId, segmentIndex, stats)
  }

  /**
   * 视觉打标器状态代际 DAO 代理 (Spec v2.12 §3.3 / Ticket 09)
   */
  getVisualTaggerState(encoderId: number) {
    return this.visualTaggerStateDao?.getState(encoderId) ?? null
  }

  getVisualTaggerGeneration(encoderId: number): number {
    return this.visualTaggerStateDao?.getCurrentGeneration(encoderId) ?? 0
  }

  recordQueueVisualFailureTx(params: {
    queueId: number
    errorMessage: string
    failureCode: string
    encoderId: number
    expectedFingerprint?: string | null
    markStateNonOk?: boolean
  }): { failureGeneration: number } {
    this.assertNotQuarantined()
    if (!this.visualTaggerStateDao) {
      return { failureGeneration: 0 }
    }
    return this.visualTaggerStateDao.recordQueueVisualFailureTx(params)
  }

  recordVideoSegmentVisualFailureTx(params: {
    fileId: string
    segmentIndex: number
    errorMessage: string
    failureCode: string
    encoderId: number
    expectedFingerprint?: string | null
    markStateNonOk?: boolean
  }): { failureGeneration: number } {
    this.assertNotQuarantined()
    if (!this.visualTaggerStateDao) {
      return { failureGeneration: 0 }
    }
    return this.visualTaggerStateDao.recordVideoSegmentVisualFailureTx(params)
  }

  observeTaggerHealthyOrFingerprintChangedTx(
    encoderId: number,
    expectedFingerprint?: string | null,
    currentAppVersion?: string | null
  ): {
    bumped: boolean
    appVersionChanged: boolean
    previousGeneration: number
    currentGeneration: number
  } {
    this.assertNotQuarantined()
    if (!this.visualTaggerStateDao) {
      return {
        bumped: false,
        appVersionChanged: false,
        previousGeneration: 0,
        currentGeneration: 0
      }
    }
    return this.visualTaggerStateDao.observeTaggerHealthyOrFingerprintChangedTx(
      encoderId,
      expectedFingerprint,
      currentAppVersion
    )
  }

  incrementQueueRetryCount(id: number): number {
    this.assertNotQuarantined()
    return this.queueDao?.incrementRetryCountSync(id) ?? 1
  }

  requeueEligibleFailedItemsTx(params: {
    activeEncoderId: number
    currentGeneration: number
    limit?: number
    includeNeedsAppUpdate?: boolean
  }): { requeuedQueueCount: number; requeuedSegmentCount: number } {
    this.assertNotQuarantined()
    if (!this.visualTaggerStateDao) {
      return { requeuedQueueCount: 0, requeuedSegmentCount: 0 }
    }
    return this.visualTaggerStateDao.requeueEligibleFailedItemsTx(params)
  }

  /**
   * 切换语言时重建只读调试视图的展示路径（模型 B 下 name_path 物化已退役，零数据行写入）
   */
  public rebuildDebugTagViewsForLanguage(locale: string): void {
    rebuildDebugTagViews(this._db!, locale)
  }

  /* ==================== W4/J-13 批量入库（两段式） ==================== */

  /**
   * [J-13 / DB-02] 批量预写入库：异步准备（stat / 指纹 / 同路径去重）与同步短事务分离。
   *
   * 三段硬约束（§4.2 防幽灵行）：
   * 1. 同工作区 FIFO 串行 + 每路径单调序号：准备期被覆盖的旧条目进入事务前一律丢弃；
   * 2. 每批事务首句存在性守卫：workspace / 目标目录已在批间删除则中止剩余批次；
   * 3. 批间 setImmediate 复检取消信号与工作区代际，禁止复活准备期已被删除的文件。
   *
   * 写锁协议（§5.1）：每批前在事务外 `await sendYieldAndWaitAck(leaseId, 200)`（50ms ACK 超时
   * 尽力而为继续 + warn 留痕），`finally` 必发同 leaseId RESUME；短事务一律 `.immediate()`，
   * 严禁默认 deferred BEGIN 触发 SQLITE_BUSY_SNAPSHOT。SQL 采用
   * `ON CONFLICT(workspace_id, path) DO UPDATE SET ... COALESCE(...) RETURNING id`，
   * skipHash 的 null 指纹绝不抹掉既有值，且幂等返回真实数字 id。
   */
  async upsertPreparedFilesBatch(
    inputs: PreparedFileUpsertInput[],
    options: UpsertPreparedFilesBatchOptions
  ): Promise<UpsertPreparedFilesBatchResult> {
    this.assertNotQuarantined()
    return upsertPreparedFilesBatchImpl(this.getQueryProxyHost(), inputs, options)
  }

  /* ==================== S6.1 损坏媒体分模态 422 原子熔断 ==================== */

  /**
   * 损坏媒体分模态 `422 INPUT_REJECTED` 原子熔断（锚定 `file_contents.analysis_stats`，零 Schema 迁移）。
   * 按模态走两条固定文本 SQL，配合嵌套 `CASE` 守卫与 `json_patch` 原子写入，
   * 兼容 `NULL` / 空串 / 坏 JSON / 非对象 JSON 及既有 `attempted_empty` 键。
   */
  markCorruptInputAttemptedEmpty(
    fileFingerprint: string,
    modality: 'video' | 'audio',
    analyzerVer: string
  ): boolean {
    this.assertNotQuarantined()
    return markCorruptInputAttemptedEmptyOnDb(this._db, fileFingerprint, modality, analyzerVer)
  }

  /**
   * 手动重分析时幂等清除 `file_contents.analysis_stats.attempted_empty` 中 6 个损坏媒体熔断键。
   * 嵌套 `CASE` 守卫确保 `NULL` / 空串 / 坏 JSON / 非对象行安全不报错。
   */
  clearCorruptInputAttemptedEmpty(fileFingerprint: string): boolean {
    this.assertNotQuarantined()
    return clearCorruptInputAttemptedEmptyOnDb(this._db, fileFingerprint)
  }
}

const MARK_CORRUPT_VIDEO_SQL = `UPDATE file_contents
SET analysis_stats = json_patch(
  CASE WHEN json_valid(analysis_stats) THEN CASE WHEN json_type(analysis_stats) = 'object' THEN analysis_stats ELSE '{}' END ELSE '{}' END,
  json_object('attempted_empty', json_object('corruptVideoFp', @fp, 'corruptVideoCode', 'INPUT_REJECTED', 'corruptVideoVer', @ver))
)
WHERE file_fingerprint = @fp AND file_fingerprint IS NOT NULL AND file_fingerprint != ''`

const MARK_CORRUPT_AUDIO_SQL = `UPDATE file_contents
SET analysis_stats = json_patch(
  CASE WHEN json_valid(analysis_stats) THEN CASE WHEN json_type(analysis_stats) = 'object' THEN analysis_stats ELSE '{}' END ELSE '{}' END,
  json_object('attempted_empty', json_object('corruptAudioFp', @fp, 'corruptAudioCode', 'INPUT_REJECTED', 'corruptAudioVer', @ver))
)
WHERE file_fingerprint = @fp AND file_fingerprint IS NOT NULL AND file_fingerprint != ''`

const CLEAR_CORRUPT_INPUT_SQL = `UPDATE file_contents
SET analysis_stats = CASE
  WHEN json_valid(analysis_stats) THEN
    CASE
      WHEN json_type(analysis_stats) = 'object' THEN
        json_remove(
          analysis_stats,
          '$.attempted_empty.corruptVideoFp',
          '$.attempted_empty.corruptVideoCode',
          '$.attempted_empty.corruptVideoVer',
          '$.attempted_empty.corruptAudioFp',
          '$.attempted_empty.corruptAudioCode',
          '$.attempted_empty.corruptAudioVer'
        )
      ELSE analysis_stats
    END
  ELSE analysis_stats
END
WHERE file_fingerprint = @fp AND file_fingerprint IS NOT NULL AND file_fingerprint != ''`

export function markCorruptInputAttemptedEmptyOnDb(
  db: any,
  fileFingerprint: string,
  modality: 'video' | 'audio',
  analyzerVer: string
): boolean {
  const fp = typeof fileFingerprint === 'string' ? fileFingerprint.trim() : ''
  const ver = typeof analyzerVer === 'string' ? analyzerVer.trim() : ''
  if (!db || !fp || !ver) return false
  const sql = modality === 'video' ? MARK_CORRUPT_VIDEO_SQL : MARK_CORRUPT_AUDIO_SQL
  const info = db.prepare(sql).run({ fp, ver })
  return (info?.changes ?? 0) > 0
}

export function clearCorruptInputAttemptedEmptyOnDb(db: any, fileFingerprint: string): boolean {
  const fp = typeof fileFingerprint === 'string' ? fileFingerprint.trim() : ''
  if (!db || !fp) return false
  const info = db.prepare(CLEAR_CORRUPT_INPUT_SQL).run({ fp })
  return (info?.changes ?? 0) > 0
}
