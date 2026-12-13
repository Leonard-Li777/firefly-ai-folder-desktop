/**
 * V4.1.1 存量库 FTS5 无内容可删表在线升级、断点回填、增量 merge 与双阶段空间回收引擎
 *
 * 严格遵循 docs/specs/startup-probe-taxonomy-tree-and-fts-perf-spec.md §2.2 / §3.1：
 * 1. 内核版本逐段整数门禁（sqlite_version() >= 3.43.0，严禁字符串字典序比较）；
 * 2. 单事务原子换表（DROP + CREATE content='', contentless_delete=1 + 幂等重建三表删除触发器 + 写状态键）；
 * 3. 时间片断点安全回填（每行短事务原位重读 + decompressText + syncBodyFts 采样，瞬时锁 3 次重试、确定性坏行记 skipped_count 并推进游标保终止性）；
 * 4. 回填完先置 done='1' 再增量 ('merge', -N)/('merge', N) 整理碎段（失败绝不回滚 done）；
 * 5. Phase B 低峰/手动存储优化（空间校验 + releaseTaxonomyDb 2s + busy_timeout=0 wal_checkpoint(TRUNCATE) + optimize -> auto_vacuum=INCREMENTAL -> VACUUM -> TRUNCATE -> pending='0'）与常态 incremental_vacuum(500)。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type Database from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'
import { decompressText } from '../../utils/text-compressor'
import { FtsProjectionService } from './fts-projection'

export const FTS_BODY_REBUILD_CURSOR_KEY = 'fts_body_rebuild_cursor'
export const FTS_BODY_REBUILD_DONE_KEY = 'fts_body_rebuild_done'
export const FTS_BODY_VACUUM_PENDING_KEY = 'fts_body_vacuum_pending'
export const FTS_BODY_REBUILD_SKIPPED_COUNT_KEY = 'fts_body_rebuild_skipped_count'
export const FTS_BODY_VACUUM_LAST_ATTEMPT_KEY = 'fts_body_vacuum_last_attempt_at'

export const FTS_BODY_CONTENTLESS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS files_body_fts USING fts5(
  file_fingerprint UNINDEXED,
  content,
  multimodal_content,
  ocr,
  lrc,
  asr,
  tokenize='trigram',
  content='',
  contentless_delete=1
);`

export const TRG_FILES_FTS_DELETE_DDL = `
DROP TRIGGER IF EXISTS trg_files_fts_delete;
CREATE TRIGGER trg_files_fts_delete AFTER DELETE ON files BEGIN
  DELETE FROM files_meta_fts WHERE rowid = old.id;
  DELETE FROM files_body_fts WHERE rowid = old.id;
  DELETE FROM files_pinyin_fts WHERE rowid = old.id;
END;`

const DEFAULT_SLICE_TIME_BUDGET_MS = 9
const DEFAULT_SLICE_MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024
const DEFAULT_SLICE_BATCH_LIMIT = 50
const MAX_TRANSIENT_RETRIES_PER_ROW = 3
const PHASE_B_THROTTLE_MS = 24 * 60 * 60 * 1000

/**
 * 逐段整数校验 SQLite 版本是否 >= 3.43.0（contentless_delete=1 最低版本门禁）。
 * 严禁使用字符串字典序比较。
 */
export function isSqliteContentlessDeleteSupported(versionStr: string): boolean {
  const parts = String(versionStr || '')
    .trim()
    .split('.')
    .map(seg => Number.parseInt(seg, 10))
  const major = parts[0]
  const minor = parts[1]
  if (!Number.isFinite(major) || !Number.isFinite(minor)) {
    return false
  }
  return major > 3 || (major === 3 && minor >= 43)
}

/** 读取当前 SQLite 连接版本号 */
export function getSqliteVersion(db: Database.Database): string {
  const row = db.prepare('SELECT sqlite_version() AS v').get() as { v?: string } | undefined
  return String(row?.v || '')
}

/** 检测 files_body_fts 当前 DDL 是否已启用 content='' 且 contentless_delete=1 */
export function isFilesBodyFtsContentless(db: Database.Database): boolean {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'files_body_fts'`)
    .get() as { sql?: string | null } | undefined
  if (!row?.sql) return false
  const norm = row.sql.replace(/\s+/g, '').toLowerCase()
  return norm.includes("content=''") && norm.includes('contentless_delete=1')
}

function getSystemConfigValue(db: Database.Database, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM system_config WHERE key = ? LIMIT 1').get(key) as
      | { value?: string }
      | undefined
    return row?.value ?? null
  } catch {
    return null
  }
}

function setSystemConfigValue(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO system_config (key, value) VALUES (?, ?)').run(key, value)
}

/** 查询正文 FTS 索引是否已就绪（供搜索结果透出 bodyIndexReady） */
export function isBodyFtsIndexReady(db: Database.Database | null): boolean {
  if (!db) return true
  return getSystemConfigValue(db, FTS_BODY_REBUILD_DONE_KEY) !== '0'
}

/** 读取回填跳过的坏行计数 */
export function getFtsBodyRebuildSkippedCount(db: Database.Database): number {
  const raw = getSystemConfigValue(db, FTS_BODY_REBUILD_SKIPPED_COUNT_KEY)
  const parsed = raw !== null ? Number.parseInt(raw, 10) : 0
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * 启动期状态机自愈（Spec §3.1 状态机合法组合表）：
 * 修正缺失键、非数字/负数 cursor、非法枚举值及 done='0' && pending='0' 非法组合。
 */
export function healFtsBodyRebuildState(db: Database.Database): {
  cursor: number
  done: '0' | '1'
  pending: '0' | '1'
} {
  const rawCursor = getSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY)
  const rawDone = getSystemConfigValue(db, FTS_BODY_REBUILD_DONE_KEY)
  const rawPending = getSystemConfigValue(db, FTS_BODY_VACUUM_PENDING_KEY)

  const parsedCursor =
    rawCursor !== null && /^\d+$/.test(rawCursor) ? Number.parseInt(rawCursor, 10) : 0
  const cursor = Number.isFinite(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0
  const done: '0' | '1' = rawDone === '0' || rawDone === '1' ? rawDone : '1'
  let pending: '0' | '1' = rawPending === '0' || rawPending === '1' ? rawPending : '0'

  // 非法态自愈：回填未完成却无 VACUUM 意图 -> pending='1'
  if (done === '0' && pending === '0') {
    pending = '1'
  }

  const cursorStr = String(cursor)
  if (rawCursor !== cursorStr || rawDone !== done || rawPending !== pending) {
    db.transaction(() => {
      setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, cursorStr)
      setSystemConfigValue(db, FTS_BODY_REBUILD_DONE_KEY, done)
      setSystemConfigValue(db, FTS_BODY_VACUUM_PENDING_KEY, pending)
    })()
  }

  return { cursor, done, pending }
}

/**
 * V4.1.1 存量库单事务原子换表（Spec §2.2 / §3.1）：
 * 1. 整数校验 sqlite_version() >= 3.43.0，不满足阻断换表；
 * 2. 若已为 contentless_delete=1 则自愈状态后返回；
 * 3. 单事务内 DROP + CREATE + 重建三表 trg_files_fts_delete + 写状态键。
 */
export function swapFilesBodyFtsToContentless(
  db: Database.Database,
  options?: { sqliteVersionOverride?: string }
): { swapped: boolean; isContentless: boolean; reason?: string } {
  const version = options?.sqliteVersionOverride ?? getSqliteVersion(db)
  if (!isSqliteContentlessDeleteSupported(version)) {
    logger.error(
      LogCategory.DATABASE_SERVICE,
      `[FtsBodyUpgrade] SQLite 版本 ${version} 低于 3.43.0，阻断 files_body_fts 无内容表换表，保留旧表继续运行`
    )
    return { swapped: false, isContentless: false, reason: 'sqlite_version_unsupported' }
  }

  if (isFilesBodyFtsContentless(db)) {
    healFtsBodyRebuildState(db)
    return { swapped: false, isContentless: true }
  }

  const startMs = performance.now()
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS files_body_fts;`)
    db.exec(FTS_BODY_CONTENTLESS_DDL)
    db.exec(TRG_FILES_FTS_DELETE_DDL)
    setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, '0')
    setSystemConfigValue(db, FTS_BODY_REBUILD_DONE_KEY, '0')
    setSystemConfigValue(db, FTS_BODY_VACUUM_PENDING_KEY, '1')
    setSystemConfigValue(db, FTS_BODY_REBUILD_SKIPPED_COUNT_KEY, '0')
  })()

  const elapsedMs = Math.round(performance.now() - startMs)
  logger.info(
    LogCategory.DATABASE_SERVICE,
    `[FtsBodyUpgrade] V4.1.1 存量库 files_body_fts 原子换表完成 (${elapsedMs}ms)，等待空闲通道断点回填`
  )
  return { swapped: true, isContentless: true }
}

function isTransientSqliteLockError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toUpperCase()
  const msg = String((err as any)?.message || '').toUpperCase()
  return (
    code.includes('SQLITE_BUSY') ||
    code.includes('SQLITE_LOCKED') ||
    msg.includes('SQLITE_BUSY') ||
    msg.includes('SQLITE_LOCKED') ||
    msg.includes('DATABASE IS LOCKED')
  )
}

export interface FtsBodyBackfillSliceOptions {
  timeBudgetMs?: number
  maxDecompressedBytes?: number
  batchLimit?: number
  transientFailCounts?: Map<number, number>
  decompressFn?: (val: Buffer | string | null | undefined) => string
  nowMs?: () => number
}

export interface FtsBodyBackfillSliceResult {
  completed: boolean
  pausedForBusy: boolean
  processedRows: number
  skippedRows: number
  cursor: number
  decompressedBytes: number
}

/**
 * 执行一次时间片断点安全回填（Spec §2.2 / §3.1）：
 * - 外层仅扫描轻量主键 INNER JOIN LIMIT 50（0 行立即置 done='1' 终止）；
 * - 每行短事务内原位重读 files + file_contents 并解压采样写入 FTS；
 * - 仅 SQLITE_BUSY/SQLITE_LOCKED 不推进游标（单行连续失败 >= 3 次降级为跳过）；
 * - 确定性损坏及未识别异常记 warn/error（含 file_id/file_fingerprint），推进游标并累加 skipped_count。
 */
export function runFtsBodyBackfillSlice(
  db: Database.Database,
  options?: FtsBodyBackfillSliceOptions
): FtsBodyBackfillSliceResult {
  const timeBudgetMs = options?.timeBudgetMs ?? DEFAULT_SLICE_TIME_BUDGET_MS
  const maxDecompressedBytes = options?.maxDecompressedBytes ?? DEFAULT_SLICE_MAX_DECOMPRESSED_BYTES
  const batchLimit = options?.batchLimit ?? DEFAULT_SLICE_BATCH_LIMIT
  const transientFailCounts = options?.transientFailCounts ?? new Map<number, number>()
  const decompress = options?.decompressFn ?? decompressText
  const nowMs = options?.nowMs ?? (() => performance.now())

  const state = healFtsBodyRebuildState(db)
  if (state.done === '1') {
    return {
      completed: true,
      pausedForBusy: false,
      processedRows: 0,
      skippedRows: 0,
      cursor: state.cursor,
      decompressedBytes: 0
    }
  }

  let cursor = state.cursor
  const idRows = db
    .prepare(
      `SELECT f.id
       FROM files f
       INNER JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
       WHERE f.id > ?
       ORDER BY f.id ASC
       LIMIT ?`
    )
    .all(cursor, batchLimit) as Array<{ id: number }>

  if (idRows.length === 0) {
    db.transaction(() => {
      setSystemConfigValue(db, FTS_BODY_REBUILD_DONE_KEY, '1')
    })()
    const totalSkipped = getFtsBodyRebuildSkippedCount(db)
    logger.info(
      LogCategory.DATABASE_SERVICE,
      `[FtsBodyUpgrade] 正文 FTS 回填完成（cursor=${cursor}，累计跳过 ${totalSkipped} 行）`
    )
    return {
      completed: true,
      pausedForBusy: false,
      processedRows: 0,
      skippedRows: 0,
      cursor,
      decompressedBytes: 0
    }
  }

  const projection = new FtsProjectionService(db)
  const sliceStart = nowMs()
  let processedRows = 0
  let skippedRows = 0
  let decompressedBytes = 0

  const selectRowStmt = db.prepare(
    `SELECT f.file_fingerprint, fc.content, fc.multimodal_content, fc.ocr, fc.lrc, fc.asr
     FROM files f
     LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
     WHERE f.id = ?`
  )

  for (const { id: fileId } of idRows) {
    let rowFingerprint = ''
    let rowBytes = 0
    try {
      db.transaction(() => {
        const row = selectRowStmt.get(fileId) as
          | {
              file_fingerprint?: string
              content?: Buffer | string | null
              multimodal_content?: Buffer | string | null
              ocr?: Buffer | string | null
              lrc?: Buffer | string | null
              asr?: Buffer | string | null
            }
          | undefined

        if (!row || !row.file_fingerprint) {
          setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, String(fileId))
          return
        }
        rowFingerprint = row.file_fingerprint

        const allNull =
          row.content == null &&
          row.multimodal_content == null &&
          row.ocr == null &&
          row.lrc == null &&
          row.asr == null
        if (allNull) {
          setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, String(fileId))
          return
        }

        const content = row.content != null ? decompress(row.content) : ''
        const multimodalContent =
          row.multimodal_content != null ? decompress(row.multimodal_content) : ''
        const ocr = row.ocr != null ? decompress(row.ocr) : ''
        const lrc = row.lrc != null ? decompress(row.lrc) : ''
        const asr = row.asr != null ? decompress(row.asr) : ''

        rowBytes = content.length + multimodalContent.length + ocr.length + lrc.length + asr.length

        projection.syncBodyFts(fileId, {
          fileFingerprint: row.file_fingerprint,
          content,
          multimodalContent,
          ocr,
          lrc,
          asr
        })
        setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, String(fileId))
      })()

      transientFailCounts.delete(fileId)
      cursor = fileId
      processedRows += 1
      decompressedBytes += rowBytes
    } catch (err: unknown) {
      if (isTransientSqliteLockError(err)) {
        const nextFailCount = (transientFailCounts.get(fileId) ?? 0) + 1
        transientFailCounts.set(fileId, nextFailCount)
        if (nextFailCount < MAX_TRANSIENT_RETRIES_PER_ROW) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[FtsBodyUpgrade] 回填行遇到瞬时锁竞争，暂缓重试 (${nextFailCount}/${MAX_TRANSIENT_RETRIES_PER_ROW})`,
            {
              file_id: fileId,
              file_fingerprint: rowFingerprint,
              error: (err as any)?.message ?? err
            }
          )
          return {
            completed: false,
            pausedForBusy: true,
            processedRows,
            skippedRows,
            cursor,
            decompressedBytes
          }
        }
        // 同一行连续 3 次锁错仍失败，降级为确定性跳过并推进游标（游标推进事务本身遇锁错时延后重试，保留计数）
        logger.error(
          LogCategory.DATABASE_SERVICE,
          `[FtsBodyUpgrade] 回填行连续 ${MAX_TRANSIENT_RETRIES_PER_ROW} 次瞬时失败，降级跳过以保终止性`,
          {
            file_id: fileId,
            file_fingerprint: rowFingerprint,
            error_type: (err as any)?.code || (err as any)?.name || 'UnknownError',
            error: (err as any)?.message ?? err
          }
        )
      } else {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[FtsBodyUpgrade] 回填行遭遇确定性损坏或异常，跳过并推进游标`,
          {
            file_id: fileId,
            file_fingerprint: rowFingerprint,
            error_type: (err as any)?.code || (err as any)?.name || 'UnknownError',
            error: (err as any)?.message ?? err
          }
        )
      }

      try {
        db.transaction(() => {
          const nextSkipped = getFtsBodyRebuildSkippedCount(db) + 1
          setSystemConfigValue(db, FTS_BODY_REBUILD_SKIPPED_COUNT_KEY, String(nextSkipped))
          setSystemConfigValue(db, FTS_BODY_REBUILD_CURSOR_KEY, String(fileId))
        })()
      } catch (skipTxErr) {
        if (isTransientSqliteLockError(skipTxErr)) {
          return {
            completed: false,
            pausedForBusy: true,
            processedRows,
            skippedRows,
            cursor,
            decompressedBytes
          }
        }
        throw skipTxErr
      }
      transientFailCounts.delete(fileId)
      cursor = fileId
      skippedRows += 1
    }

    // 每行事务提交后检查批间让出预算（时间片 8-10ms 或累计解压字节 8MB）
    if (nowMs() - sliceStart >= timeBudgetMs || decompressedBytes >= maxDecompressedBytes) {
      break
    }
  }

  return {
    completed: false,
    pausedForBusy: false,
    processedRows,
    skippedRows,
    cursor,
    decompressedBytes
  }
}

/**
 * 后台增量执行 FTS5 ('merge', -N) -> 多次 ('merge', N) 整理碎段（Spec §2.2）：
 * 仅在 done='1' 后调用；失败仅记 warn，绝不回滚 done 或重跑回填。
 */
export function runFtsBodyIncrementalMerge(
  db: Database.Database,
  options?: { pagesPerStep?: number; maxSteps?: number }
): { mergedSteps: number; finished: boolean; failed: boolean } {
  const pages = Math.max(1, Math.floor(options?.pagesPerStep ?? 16))
  const maxSteps = Math.max(1, Math.floor(options?.maxSteps ?? 64))
  let mergedSteps = 0

  try {
    const mergeStmt = db.prepare(
      `INSERT INTO files_body_fts(files_body_fts, rank) VALUES('merge', ?)`
    )
    const totalChangesStmt = db.prepare('SELECT total_changes() AS tc')

    mergeStmt.run(-pages)
    for (let step = 0; step < maxSteps; step++) {
      const before = Number((totalChangesStmt.get() as { tc?: number })?.tc ?? 0)
      mergeStmt.run(pages)
      const after = Number((totalChangesStmt.get() as { tc?: number })?.tc ?? 0)
      mergedSteps += 1
      if (after - before < 2) {
        return { mergedSteps, finished: true, failed: false }
      }
    }
    return { mergedSteps, finished: false, failed: false }
  } catch (err) {
    logger.warn(
      LogCategory.DATABASE_SERVICE,
      '[FtsBodyUpgrade] 增量 FTS merge 失败（不影响 bodyIndexReady=true 状态）:',
      err
    )
    return { mergedSteps, finished: false, failed: true }
  }
}

function getFreeBytesForPath(targetPath: string): number | null {
  try {
    const dir = fs.existsSync(targetPath)
      ? fs.statSync(targetPath).isDirectory()
        ? targetPath
        : path.dirname(targetPath)
      : path.dirname(targetPath)
    if (typeof fs.statfsSync !== 'function') return null
    const st = fs.statfsSync(dir)
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return null
  }
}

export interface PhaseBVacuumDeps {
  db: Database.Database
  dbPath: string
  isIntegrityCheckRunning: () => boolean
  acquireMaintenanceLock: () => boolean
  releaseMaintenanceLock: () => void
  releaseTaxonomyDb: (dbPath?: string) => Promise<unknown>
  getFreeBytes?: (targetPath: string) => number | null
  tempDir?: string
  now?: () => number
  forceIgnoreThrottle?: boolean
  releaseTimeoutMs?: number
}

export interface PhaseBVacuumResult {
  executed: boolean
  skippedReason?: string
}

/**
 * Phase B 物理文件收缩（Spec §2.2）：
 * 前置校验 pending==='1'、24h 节流（非手动）、!isIntegrityCheckRunning、isMaintenanceLocked、
 * DB 盘与 %TEMP% 盘空间 >= 2*liveDataBytes + walBytes、releaseTaxonomyDb(2s)、
 * !db.inTransaction + busy_timeout=0 wal_checkpoint(TRUNCATE) busy===0，
 * 随后严格按序执行 optimize -> auto_vacuum=INCREMENTAL -> VACUUM -> TRUNCATE -> pending='0'。
 */
export async function runPhaseBVacuum(deps: PhaseBVacuumDeps): Promise<PhaseBVacuumResult> {
  const { db, dbPath } = deps
  const now = deps.now ?? Date.now
  const pending = getSystemConfigValue(db, FTS_BODY_VACUUM_PENDING_KEY)
  if (pending !== '1') {
    return { executed: false, skippedReason: 'not_pending' }
  }

  if (!deps.forceIgnoreThrottle) {
    const lastAttemptRaw = getSystemConfigValue(db, FTS_BODY_VACUUM_LAST_ATTEMPT_KEY)
    const lastAttempt = lastAttemptRaw ? Number.parseInt(lastAttemptRaw, 10) : 0
    if (
      Number.isFinite(lastAttempt) &&
      lastAttempt > 0 &&
      now() - lastAttempt < PHASE_B_THROTTLE_MS
    ) {
      return { executed: false, skippedReason: 'throttled_24h' }
    }
  }

  if (deps.isIntegrityCheckRunning()) {
    return { executed: false, skippedReason: 'integrity_check_running' }
  }

  if (!deps.acquireMaintenanceLock()) {
    return { executed: false, skippedReason: 'maintenance_locked' }
  }

  try {
    setSystemConfigValue(db, FTS_BODY_VACUUM_LAST_ATTEMPT_KEY, String(now()))

    // 1. 磁盘剩余空间门禁：DB 所在盘与 %TEMP% 均需 >= 2 * liveDataBytes + walBytes
    if (dbPath && dbPath !== ':memory:') {
      const pageCount = Number(db.pragma('page_count', { simple: true }) ?? 0)
      const freelistCount = Number(db.pragma('freelist_count', { simple: true }) ?? 0)
      const pageSize = Number(db.pragma('page_size', { simple: true }) ?? 4096)
      const liveDataBytes = Math.max(0, pageCount - freelistCount) * pageSize
      let walBytes = 0
      try {
        if (fs.existsSync(`${dbPath}-wal`)) {
          walBytes = fs.statSync(`${dbPath}-wal`).size
        }
      } catch {}
      const requiredBytes = 2 * liveDataBytes + walBytes
      const getFree = deps.getFreeBytes ?? getFreeBytesForPath
      const dbFree = getFree(dbPath)
      const tempFree = getFree(deps.tempDir ?? os.tmpdir())
      if (
        (dbFree !== null && dbFree < requiredBytes) ||
        (tempFree !== null && tempFree < requiredBytes)
      ) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          '[FtsBodyUpgrade] 磁盘或临时目录可用空间不足，跳过 Phase B VACUUM',
          { requiredBytes, dbFree, tempFree }
        )
        return { executed: false, skippedReason: 'insufficient_disk_space' }
      }
    }

    // 2. 释放 Omni 只读连接池（2s 超时，失败/超时跳过）
    const timeoutMs = deps.releaseTimeoutMs ?? 2_000
    let releaseOk = false
    let timer: NodeJS.Timeout | null = null
    try {
      const res = await Promise.race([
        deps.releaseTaxonomyDb(dbPath).then(() => 'ok' as const),
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs)
          timer.unref?.()
        })
      ])
      releaseOk = res === 'ok'
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        '[FtsBodyUpgrade] Phase B VACUUM 前释放 Omni 连接失败，跳过本次收缩:',
        err
      )
      return { executed: false, skippedReason: 'release_taxonomy_failed' }
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!releaseOk) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[FtsBodyUpgrade] Phase B VACUUM 前释放 Omni 连接超时 (${timeoutMs}ms)，跳过本次收缩`
      )
      return { executed: false, skippedReason: 'release_taxonomy_timeout' }
    }

    // 2.5 释放 Omni 期间异步体检可能已启动，执行排他收缩前二次复检
    if (deps.isIntegrityCheckRunning()) {
      return { executed: false, skippedReason: 'integrity_check_running' }
    }

    // 3. 复检非事务态 + 临时 busy_timeout=0 跑 wal_checkpoint(TRUNCATE) 确认无活跃读者
    if (db.inTransaction) {
      return { executed: false, skippedReason: 'in_transaction' }
    }
    const prevBusyTimeout = Number(db.pragma('busy_timeout', { simple: true }) ?? 5000)
    let checkpointBusy = 1
    try {
      db.pragma('busy_timeout = 0')
      const rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
      checkpointBusy = Number(rows?.[0]?.busy ?? 1)
    } finally {
      try {
        db.pragma(`busy_timeout = ${prevBusyTimeout}`)
      } catch {}
    }
    if (checkpointBusy !== 0) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[FtsBodyUpgrade] wal_checkpoint(TRUNCATE) busy=${checkpointBusy}（存在活跃读者），跳过本次 Phase B VACUUM`
      )
      return { executed: false, skippedReason: 'active_readers_busy' }
    }

    // 4. 事务外严格不可交换顺序：optimize -> auto_vacuum=INCREMENTAL -> VACUUM -> TRUNCATE -> pending='0'
    if (isFilesBodyFtsContentless(db)) {
      db.exec(`INSERT INTO files_body_fts(files_body_fts) VALUES('optimize');`)
    }
    db.pragma('auto_vacuum = INCREMENTAL')
    db.exec('VACUUM')
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.transaction(() => {
      setSystemConfigValue(db, FTS_BODY_VACUUM_PENDING_KEY, '0')
    })()

    logger.info(
      LogCategory.DATABASE_SERVICE,
      '[FtsBodyUpgrade] Phase B 物理存储收缩与 auto_vacuum=INCREMENTAL 切换完成'
    )
    return { executed: true }
  } finally {
    deps.releaseMaintenanceLock()
  }
}

/**
 * 常态增量空间回收（Spec §2.2）：
 * 前置 PRAGMA auto_vacuum === 2，空闲时 freelist_count / page_count > 0.2 分片执行 PRAGMA incremental_vacuum(500)。
 */
export function runIncrementalVacuumIfNeeded(
  db: Database.Database,
  options?: {
    pagesPerRun?: number
    freelistRatioThreshold?: number
    isIntegrityCheckRunning?: () => boolean
    acquireMaintenanceLock?: () => boolean
    releaseMaintenanceLock?: () => void
  }
): { executed: boolean; skippedReason?: string } {
  if (options?.isIntegrityCheckRunning?.()) {
    return { executed: false, skippedReason: 'integrity_check_running' }
  }
  const autoVacuum = Number(db.pragma('auto_vacuum', { simple: true }) ?? 0)
  if (autoVacuum !== 2) {
    return { executed: false, skippedReason: 'auto_vacuum_not_incremental' }
  }
  const pageCount = Number(db.pragma('page_count', { simple: true }) ?? 0)
  const freelistCount = Number(db.pragma('freelist_count', { simple: true }) ?? 0)
  const threshold = options?.freelistRatioThreshold ?? 0.2
  if (pageCount <= 0 || freelistCount / pageCount <= threshold) {
    return { executed: false, skippedReason: 'freelist_below_threshold' }
  }

  if (options?.acquireMaintenanceLock && !options.acquireMaintenanceLock()) {
    return { executed: false, skippedReason: 'maintenance_locked' }
  }
  try {
    const pages = Math.max(1, Math.floor(options?.pagesPerRun ?? 500))
    db.pragma(`incremental_vacuum(${pages})`)
    return { executed: true }
  } finally {
    options?.releaseMaintenanceLock?.()
  }
}
