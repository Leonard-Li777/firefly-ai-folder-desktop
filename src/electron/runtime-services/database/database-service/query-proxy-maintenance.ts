import * as path from 'path'
import { LogCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import type { IIgnoreRule } from '@firefly/types/settings-types'
import { getSchedulerService } from '@pro/perf/scheduler'
import { recordMainThreadOpDuration } from '@pro/perf/event-loop-monitor'
import type { DatabaseQueryProxyHost, IdleCheckpointRecord } from './query-proxy-host'
import {
  FTS_BODY_REBUILD_CURSOR_KEY,
  FTS_BODY_REBUILD_DONE_KEY,
  FTS_BODY_VACUUM_PENDING_KEY,
  runIncrementalVacuumIfNeeded
} from '../fts-body-upgrade'
import { enforceWalExperimentFallbackIfNeeded } from './sqlite-connection-setup'

function isWalExperimentEnabled(db: NonNullable<DatabaseQueryProxyHost['db']>): boolean {
  if (process.env.FIREFLY_WAL_EXPERIMENT === '1' || process.env.FIREFLY_WAL_EXPERIMENT === 'true') {
    return true
  }
  try {
    return Number(db.pragma('wal_autocheckpoint', { simple: true })) === 0
  } catch {
    return false
  }
}

export async function resetWorkspaceDirectoryAnalysis(
  host: DatabaseQueryProxyHost,
  directoryPath: string
): Promise<string[]> {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')

  const sep = path.sep
  const escapeSqlLike = (value: string): string => value.replace(/[|%_]/g, match => `|${match}`)
  const escapedDirPrefix = escapeSqlLike(
    directoryPath.endsWith(sep) ? directoryPath : `${directoryPath}${sep}`
  )
  const likePattern = `${escapedDirPrefix}%`

  // 1. 先一次性提取受影响的目录 ID 列表（ESCAPE '|' 转义通配符，保持原生路径分隔符）
  const dirRows = db
    .prepare(`SELECT id FROM workspace_directories WHERE path = ? OR path LIKE ? ESCAPE '|'`)
    .all(directoryPath, likePattern) as { id: number }[]
  const dirIds = dirRows.map(r => r.id)

  if (dirIds.length === 0) return []

  const batchSize = 500

  // 1.1 提取当前重置目录集内的全量文件指纹
  const allFingerprintsSet = new Set<string>()
  for (let i = 0; i < dirIds.length; i += batchSize) {
    const batch = dirIds.slice(i, i + batchSize)
    const placeholders = batch.map(() => '?').join(',')
    const fpRows = db
      .prepare(
        `SELECT DISTINCT file_fingerprint FROM workspace_files WHERE directory_id IN (${placeholders}) AND file_fingerprint IS NOT NULL`
      )
      .all(...batch) as { file_fingerprint: string }[]
    for (const r of fpRows) {
      allFingerprintsSet.add(r.file_fingerprint)
    }
  }
  const allFingerprints = Array.from(allFingerprintsSet)

  // 1.2 [RV-03 / #77] 跨工作区孤儿文件过滤
  // 独占孤儿指纹 = 仅被当前重置目录集引用，未被其他工作区目录共享的指纹。
  // 共享文件（被其他工作区引用）只重置 workspace_files.is_analyzed，不清除全局摘要与向量。
  // 用已查出的 dirIdSet 配合走索引的 file_fingerprint IN (...) 在内存过滤，
  // 规避 SQLite 999 变量上限并消除重复 LIKE 扫表。
  const dirIdSet = new Set<number>(dirIds)
  const orphanFingerprintsSet = new Set<string>()
  for (let i = 0; i < allFingerprints.length; i += batchSize) {
    const batch = allFingerprints.slice(i, i + batchSize)
    const fpPlaceholders = batch.map(() => '?').join(',')
    const refRows = db
      .prepare(
        `SELECT file_fingerprint, directory_id
           FROM workspace_files
           WHERE file_fingerprint IN (${fpPlaceholders})`
      )
      .all(...batch) as { file_fingerprint: string; directory_id: number }[]
    const sharedInBatch = new Set<string>()
    for (const r of refRows) {
      if (!dirIdSet.has(r.directory_id)) {
        sharedInBatch.add(r.file_fingerprint)
      }
    }
    for (const fp of batch) {
      if (!sharedInBatch.has(fp)) {
        orphanFingerprintsSet.add(fp)
      }
    }
  }
  const orphanFingerprints = Array.from(orphanFingerprintsSet)

  // 1.3 收集独占孤儿切片指纹（Omni 向量库中以 ${fp}:c${chunkIndex} 存储）
  const orphanFingerprintsToDelete: string[] = [...orphanFingerprints]
  if (orphanFingerprints.length > 0) {
    for (let i = 0; i < orphanFingerprints.length; i += batchSize) {
      const batch = orphanFingerprints.slice(i, i + batchSize)
      const placeholders = batch.map(() => '?').join(',')
      try {
        const chunkRows = db
          .prepare(
            `SELECT file_fingerprint, chunk_index FROM file_video_chunks WHERE file_fingerprint IN (${placeholders})`
          )
          .all(...batch) as Array<{ file_fingerprint: string; chunk_index: number }>
        for (const row of chunkRows) {
          orphanFingerprintsToDelete.push(`${row.file_fingerprint}:c${row.chunk_index}`)
        }
      } catch (chunkErr) {
        logger.warn(LogCategory.DATABASE_SERVICE, '重置目录查询孤儿切片指纹失败:', chunkErr)
      }
    }
  }

  // 2. 事务内批量重置
  db.transaction(() => {
    // 2.1 全量重置：目录与文件的分析状态（含共享文件，只重置 workspace 层标记）
    for (let i = 0; i < dirIds.length; i += batchSize) {
      const batch = dirIds.slice(i, i + batchSize)
      const placeholders = batch.map(() => '?').join(',')

      db.prepare(
        `UPDATE workspace_directories SET is_analyzed = 0, context_analysis = NULL, last_analyzed_at = NULL WHERE id IN (${placeholders})`
      ).run(...batch)

      db.prepare(
        `UPDATE workspace_files SET is_analyzed = 0, last_analyzed_at = NULL, analysis_error = NULL WHERE directory_id IN (${placeholders})`
      ).run(...batch)
    }

    // 2.2 仅对独占孤儿文件：清除全局摘要与索引数据，防止跨工作区误伤
    if (orphanFingerprints.length > 0) {
      for (let i = 0; i < orphanFingerprints.length; i += batchSize) {
        const batch = orphanFingerprints.slice(i, i + batchSize)
        const placeholders = batch.map(() => '?').join(',')

        db.prepare(
          `UPDATE files
              SET description = NULL,
                  author = NULL,
                  language = NULL,
                  is_hit = 0,
                  last_hit_at = NULL,
                  canonical_vector_state = NULL,
                  canonical_text = NULL,
                  canonical_text_hash = NULL,
                  raw_smart_name = NULL,
                  smart_name_source = NULL,
                  smart_name_template_source = NULL,
                  smart_name = (SELECT name FROM workspace_files wf WHERE wf.file_fingerprint = files.file_fingerprint LIMIT 1)
              WHERE file_fingerprint IN (${placeholders})`
        ).run(...batch)

        db.prepare(
          `UPDATE file_contents
              SET content = NULL,
                  multimodal_content = NULL,
                  lrc = NULL,
                  ocr = NULL,
                  asr = NULL,
                  exif = NULL,
                  analysis_stats = NULL,
                  quality_score = NULL,
                  quality_confidence = NULL,
                  quality_criteria = NULL,
                  quality_reasoning = NULL,
                  grouping_reason = NULL,
                  grouping_confidence = NULL,
                  meta = CASE
                    WHEN json_valid(meta) AND json_type(meta) = 'object'
                      THEN json_remove(meta, '$.perception')
                    ELSE '{}'
                  END
              WHERE file_fingerprint IN (${placeholders})`
        ).run(...batch)

        // P1-5：同步清理孤儿指纹在 files_body_fts 中的残留正文索引
        try {
          db.prepare(
            `DELETE FROM files_body_fts WHERE rowid IN (SELECT id FROM files WHERE file_fingerprint IN (${placeholders}))`
          ).run(...batch)
        } catch {
          // 兼容未创建 files_body_fts 表的最小单测夹具
        }

        db.prepare(
          `DELETE FROM file_tag_relations WHERE file_fingerprint IN (${placeholders})`
        ).run(...batch)

        // [RV-03] 清理 file_video_segments：防止切片 completed 状态残留导致重置后调度器跳过重新分析
        // 注：file_video_segments 创世 DDL 外键列名为 file_fingerprint (REFERENCES files(file_fingerprint))
        db.prepare(
          `DELETE FROM file_video_segments WHERE file_fingerprint IN (${placeholders})`
        ).run(...batch)

        // 清理视频分块记录，确保再次分析时切片重新计算
        db.prepare(`DELETE FROM file_video_chunks WHERE file_fingerprint IN (${placeholders})`).run(
          ...batch
        )

        try {
          db.prepare(
            `DELETE FROM file_tags_private WHERE file_fingerprint IN (${placeholders})`
          ).run(...batch)
        } catch {
          // 忽略非必选私有标签表异常
        }
      }
    }

    // 2.3 清理分析队列中属于当前重置目录的条目
    for (let i = 0; i < dirIds.length; i += batchSize) {
      const batch = dirIds.slice(i, i + batchSize)
      const placeholders = batch.map(() => '?').join(',')
      db.prepare(
        `DELETE FROM analysis_queue 
            WHERE (item_type = 'directory' AND item_id IN (${placeholders}))
               OR (item_type = 'file' AND item_id IN (SELECT id FROM workspace_files WHERE directory_id IN (${placeholders})))`
      ).run(...batch, ...batch)
    }
  })()

  // 仅返回独占孤儿指纹供 Phase 2 删除 Omni 向量（共享文件向量不得删除）
  return orphanFingerprintsToDelete
}

/**
 * SC-4：排除规则变更后异步分批重算 workspace_files.is_ignored 预计算列。
 * 每批 2000 行分事务更新，严禁长事务锁死主库阻塞并发读写（实施铁律 4）。
 * @returns { totalChecked, updatedToIgnored, updatedToActive } 统计（无翻转则 0 写盘）
 */
export async function refreshWorkspaceFilesIgnoredState(
  host: DatabaseQueryProxyHost,
  rules?: IIgnoreRule[]
): Promise<{
  totalChecked: number
  updatedToIgnored: number
  updatedToActive: number
}> {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')
  const activeRules = rules && rules.length > 0 ? rules : loadIgnoreRules()

  const rows = db.prepare(`SELECT id, path, name, is_ignored FROM workspace_files`).all() as Array<{
    id: number
    path: string
    name: string
    is_ignored: number
  }>

  const BATCH_SIZE = 2000
  let updatedToIgnored = 0
  let updatedToActive = 0
  let totalChecked = 0

  const toIgnoreIds: number[] = []
  const toActiveIds: number[] = []
  for (const row of rows) {
    totalChecked++
    const newIgnored = shouldIgnoreFile(row.path, row.name, activeRules) ? 1 : 0
    if (newIgnored !== row.is_ignored) {
      if (newIgnored === 1) toIgnoreIds.push(row.id)
      else toActiveIds.push(row.id)
    }
  }

  const now = new Date().toISOString()
  const updateStmt = db.prepare(
    `UPDATE workspace_files SET is_ignored = ?, modified_at = ? WHERE id = ?`
  )
  const runBatch = (ids: number[], target: number) => {
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE)
      db.transaction(() => {
        for (const id of batch) updateStmt.run(target, now, id)
      })()
    }
  }

  runBatch(toIgnoreIds, 1)
  runBatch(toActiveIds, 0)
  updatedToIgnored = toIgnoreIds.length
  updatedToActive = toActiveIds.length

  logger.info(
    LogCategory.DATABASE_SERVICE,
    `[SC-4] 排除规则变更刷新 is_ignored: 检查 ${totalChecked} 行, 标记忽略 ${updatedToIgnored}, 恢复活跃 ${updatedToActive}`
  )
  return { totalChecked, updatedToIgnored, updatedToActive }
}

/**
 * [DB-15] 大批量导入 / 重置收尾后挂起一次空闲 PASSIVE checkpoint。
 * PASSIVE 不阻塞读写；同一时刻只保留一个空闲片，忙时把机会让给交互写与查询。
 */
export function scheduleIdleCheckpoint(host: DatabaseQueryProxyHost, reason: string): void {
  if (!host.db || host.getIdleCheckpointHandle()) return
  const handle = getSchedulerService().runWhenIdle(
    'db:wal-checkpoint-passive',
    () => {
      host.setIdleCheckpointHandle(null)
      runIdleCheckpointNow(host, reason)
    },
    { priority: 'normal' }
  )
  host.setIdleCheckpointHandle(handle)
}

/** W4 压测读取最近一次空闲 checkpoint 的 (busy, log, checkpointed) 原始值 */
export function getLastIdleCheckpoint(host: DatabaseQueryProxyHost): IdleCheckpointRecord | null {
  return host.getLastIdleCheckpointRecord()
}

export function runIdleCheckpointNow(host: DatabaseQueryProxyHost, reason: string): void {
  const db = host.db
  if (!db) return
  try {
    const checkpointStart = performance.now()
    const raw = db.pragma('wal_checkpoint(PASSIVE)') as unknown
    recordMainThreadOpDuration('wal.checkpoint.passive', performance.now() - checkpointStart)
    const row = (Array.isArray(raw) ? raw[0] : raw) as
      | { busy?: number | bigint; log?: number | bigint; checkpointed?: number | bigint }
      | undefined
    const record: IdleCheckpointRecord = {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
      reason,
      at: Date.now()
    }
    host.setLastIdleCheckpointRecord(record)
    enforceWalExperimentFallbackIfNeeded(db, record.log, isWalExperimentEnabled(db))
    // 低频 optimize：批量尾段不做全表段合并，避免把空闲片撑爆 50ms 预算；后台体检进行中延后 optimize
    if (!host.isIntegrityCheckRunning && host.incrementIdleCheckpointCount() % 10 === 0) {
      db.pragma('optimize')
    }
    // Spec §2.2 常态增量回收：空闲且未体检/未熔断时检查 freelist 占比并按 500 页分片回收
    if (!host.isIntegrityCheckRunning && !host.isQuarantined) {
      runIncrementalVacuumIfNeeded(db, {
        isIntegrityCheckRunning: () => Boolean(host.isIntegrityCheckRunning),
        acquireMaintenanceLock: () =>
          host.acquireMaintenanceLock ? host.acquireMaintenanceLock() : true,
        releaseMaintenanceLock: () => host.releaseMaintenanceLock?.()
      })
    }
    logger.debug(LogCategory.DATABASE_SERVICE, '空闲 WAL checkpoint 完成 (PASSIVE)', {
      reason,
      result: record
    })
  } catch (e) {
    logger.warn(LogCategory.DATABASE_SERVICE, '空闲 WAL checkpoint 失败(非致命，安全放行):', e)
  }
}

/**
 * [Issue 04 Step 5 / R2-8] 退出时序：应用关闭前对主库执行安全 checkpoint。
 * 须在 Omni 子进程已停止（释放只读连接池）之后调用；用 busy_timeout=1500 包裹，
 * 并发只读游标未清空时 PASSIVE 立即安全放行，杜绝退出卡死。
 */
export async function checkpointBeforeClose(host: DatabaseQueryProxyHost): Promise<void> {
  const db = host.db
  if (db) host.getIdleCheckpointHandle()?.cancel()
  host.setIdleCheckpointHandle(null)
  try {
    if (!db) return
    db.pragma('busy_timeout = 1500')
    db.pragma('optimize')
    db.pragma('wal_checkpoint(PASSIVE)')
    logger.debug(LogCategory.DATABASE_SERVICE, '退出前 WAL checkpoint 完成 (PASSIVE)')
  } catch (e) {
    logger.warn(LogCategory.DATABASE_SERVICE, '退出前 WAL checkpoint 失败(非致命，安全放行):', e)
  }
}

export async function resetAllAnalysisData(
  host: DatabaseQueryProxyHost,
  onBeforeReset?: () => void
): Promise<void> {
  host.assertNotQuarantined?.()
  const db = host.db
  if (!db) throw new Error('数据库未初始化')

  // Spec §2.2 / Ticket 04: 先获取 isMaintenanceLocked 再取消在途回填排期，防获取锁失败时误取消既有排期
  const lockAcquired = host.acquireMaintenanceLock ? host.acquireMaintenanceLock() : true
  if (!lockAcquired) {
    throw new Error('数据库维护任务进行中，请稍后重试重置操作')
  }
  host.cancelScheduledFtsBodyBackfill?.()
  onBeforeReset?.()

  try {
    host.clearDimensionsCache()
    db.transaction(() => {
      db.prepare(
        `UPDATE workspace_files SET is_analyzed = 0, last_analyzed_at = NULL, analysis_error = NULL`
      ).run()
      // 创世 Baseline V1：files 表无 category 列（V4 规范化后由 extension/file_group 承载）
      db.prepare(
        `UPDATE files SET description = NULL, file_group = NULL, author = NULL, language = NULL, is_hit = 0, last_hit_at = NULL, smart_name_source = NULL, smart_name_template_source = NULL, smart_name = (SELECT name FROM workspace_files wf WHERE wf.file_fingerprint = files.file_fingerprint LIMIT 1)`
      ).run()
      db.prepare('DELETE FROM file_contents').run()
      db.prepare('DELETE FROM file_tag_relations').run()
      db.prepare('DELETE FROM file_tags_private').run()
      db.prepare('DELETE FROM analysis_queue').run()
      db.prepare('DELETE FROM dimension_tree_snapshots').run()
      db.prepare('DELETE FROM pan_cluster_snapshots').run()

      // Spec §2.2 / Ticket 04: 按 isBodyFtsContentless 双分支清空 files_body_fts，杜绝无内容表 DELETE 抛错
      if (host.isBodyFtsContentless) {
        db.exec(`INSERT INTO files_body_fts(files_body_fts) VALUES('delete-all');`)
      } else {
        db.exec(`DELETE FROM files_body_fts;`)
      }
      const upsertCfg = db.prepare(
        `INSERT INTO system_config (key, value, updated_at)
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      upsertCfg.run(FTS_BODY_REBUILD_CURSOR_KEY, '0')
      upsertCfg.run(FTS_BODY_REBUILD_DONE_KEY, '1')
      upsertCfg.run(FTS_BODY_VACUUM_PENDING_KEY, '1')
      // Spec §3.3 铁律：清空分析数据仅重置文件业务状态，坚决不删除 file_video_chunks，保护切片时序与向量资产
    })()
    // [DB-15] 全量重置是大事务尾段，收尾 checkpoint 走空闲通道
    host.scheduleIdleCheckpoint('resetAllAnalysisData')
    logger.info(LogCategory.DATABASE_SERVICE, t('所有AI分析数据已重置'))
  } catch (error) {
    logger.error(LogCategory.DATABASE_SERVICE, t('重置所有AI分析数据失败'), { error })
    throw error
  } finally {
    host.releaseMaintenanceLock?.()
  }
}

export function deleteAnalysisQueueItems(host: DatabaseQueryProxyHost, ids: number[]): void {
  const db = host.db
  if (!db || ids.length === 0) return
  const CHUNK_SIZE = 500
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(',')
    db.prepare(`DELETE FROM analysis_queue WHERE id IN (${placeholders})`).run(...chunk)
  }
}

/**
 * 根据 ID 更新 workspace_files 的 status 状态
 */
export async function updateFileStatus(
  host: DatabaseQueryProxyHost,
  fileId: number,
  status: number
): Promise<void> {
  const db = host.db
  if (!db) return
  try {
    db.prepare('UPDATE workspace_files SET status = ?, modified_at = ? WHERE id = ?').run(
      status,
      new Date().toISOString(),
      fileId
    )
  } catch (error) {
    logger.error(LogCategory.DATABASE_SERVICE, '更新文件状态失败', { error, fileId, status })
  }
}

/**
 * 根据路径更新 workspace_files 的 status 状态
 */
export async function updateFileStatusByPath(
  host: DatabaseQueryProxyHost,
  filePath: string,
  status: number
): Promise<void> {
  const db = host.db
  if (!db) return
  try {
    db.prepare('UPDATE workspace_files SET status = ?, modified_at = ? WHERE path = ?').run(
      status,
      new Date().toISOString(),
      filePath
    )
  } catch (error) {
    logger.error(LogCategory.DATABASE_SERVICE, '根据路径更新文件状态失败', {
      error,
      filePath,
      status
    })
  }
}
