/**
 * 主进程写微事务执行器（AnalysisWriteSetBatchDispatcher）
 *
 * 完整落实 Spec §5（事务外 Pre-step 异步 stat + 事务内 8 步 SAVEPOINT 写集）、
 * §6（两层 FileGuard 过期围栏 + COMMIT 尾钩子与扇出）、
 * §8.3（50ms / 执行域分档批上限 4|32 攒批 + setImmediate 分片 + YIELD_FOR_UI 双端联动，ADR-0092）。
 *
 * @doc-anchor: docs/specs/stage2-analysis-pipeline-worker-optimization-spec.md#5-提交协议事务外前置--事务内-8-步写集
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { Database, Statement } from 'better-sqlite3'
import { LogCategory, logger, ensureTagPath, isControlledTagCode } from '@firefly/shared'
import { getCachedStatement } from '@pro/perf/statement-cache'
import { CanonicalDao } from '../../database/dao/canonical-dao'
import { resolveMergedFileGroupInTx } from '../../database/dao/file-dao/file-crud'
import {
  ensureSmartNameExtension,
  resolveUniqueSmartNameWithDb
} from '../../database/dao/file-dao/smart-name-unique'
import { FtsProjectionService } from '../../database/fts-projection'
import { classifyWorkerErrorKind, type AnalysisErrorKind } from './worker-error-classifier'
import type { AnalysisWriteSet, VideoSegmentWriteSet } from './protocol'

/** 攒批窗口（ms，Spec §8.3.1） */
export const COALESCE_WINDOW_MS = 50

/** Wave 2：零拷贝 Uint8Array → Buffer 视图，避免大 BLOB 二次内存分配 */
export function toZeroCopyBuffer(u8: Uint8Array | null | undefined): Buffer | null {
  if (!u8) return null
  return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)
}

function cachedStmt(db: Database, sql: string): Statement<any[]> {
  return getCachedStatement(db, sql) as unknown as Statement<any[]>
}
/** 单批最大文件数（Spec §9.3） */
export const MAX_WRITE_BATCH_SIZE = 32
/** FAT32 时间戳容差（ms，Spec §6.2） */
export const FILE_GUARD_MTIME_TOLERANCE_MS = 2000
/** COMMIT 尾钩子尾部防抖窗口（ms，Spec §6.3 v2.4：≥ 3000ms） */
export const TAIL_HOOK_DEBOUNCE_MS = 3000

export interface WriteAckItem {
  queueId: number
  fileFingerprint?: string
  result: 'ok' | 'stale' | 'error'
  errorKind?: AnalysisErrorKind
  reason?: string
  source?: 'degraded'
}

/**
 * W4/J-13 让锁重排哨兵：executeBatch 在 Pre-step 异步 stat 恢复后复检到 YIELD_FOR_UI
 * 暂停时，将本批 unshift 回 pendingWriteSets，并给空回执数组打 `deferredByPause` 标记，
 * doFlush 据此跳过指标上报并 break。保持 `WriteAckItem[]` 形状不动以兼容既有调用方
 * （如 worker-orchestrator.test.ts 的 `acks.find(...)`）。
 * 严禁在暂停态继续进入 stale 写库 / 主写批撞锁，亦严禁污染 BATCH_METRICS。
 */
export interface DeferredAckBatch extends Array<WriteAckItem> {
  deferredByPause?: true
}

export type ExecuteBatchResult = DeferredAckBatch

export interface TailHookBatchContext {
  canonicalVectorWakeups: string[]
  workspaceDeletes: number[]
}

export interface WriteSetBatchDispatcherDeps {
  getDb: () => Database | null | undefined
  onWriteAck?: (ack: WriteAckItem) => void
  onWakeCanonicalMaintenance?: (fingerprints: string[]) => void
  onTriggerCloudSync?: (delayMs: number) => void
  onWorkspaceDeletes?: (workspaceFileIds: number[]) => void
  /**
   * 事务 COMMIT 后落库的受控码回调（主进程接 50ms 微批聚合器，子进程接 TAIL_HOOK 分片回传）。
   */
  onControlledCodesPersisted?: (codes: string[]) => void
  /**
   * 单批写微事务执行完成回调（含 Pre-step stat 全程耗时，工单 05 ≤10ms 量化验收采集点）。
   * 主进程宿主与 utilityProcess 写进程子入口均经此钩子上报 BATCH_METRICS。
   */
  onBatchExecuted?: (batchSize: number, durationMs: number) => void
  /** 可注入自定义 stat（便于单测隔离文件系统） */
  statFile?: (filePath: string) => Promise<{ size: number; mtimeMs: number }>
  /** 单批最大文件数（ADR-0092 按执行域注入：本地执行器 4 / 独立写进程 32，默认 MAX_WRITE_BATCH_SIZE=32） */
  maxBatchSize?: number
  coalesceWindowMs?: number
  tailHookDebounceMs?: number
}

export class WriteSetBatchDispatcher {
  private pendingWriteSets: AnalysisWriteSet[] = []
  private readonly degradedWriteSets = new WeakSet<AnalysisWriteSet>()
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null
  /** R2 盲审建议 3：在途 flush 的唯一 promise（flush 重入早退时返回它，保证退出路径等待真实在途批） */
  private inFlightFlush: Promise<WriteAckItem[]> | null = null
  /**
   * [W4/J-13 多工作区唯一租约] 按 leaseId 追踪的让锁租约集合。
   * 兼容既有 UI 让路：缺省 leaseId='ui'；J-13 每条 main-ingest:${wsId}:${seq} 独立租约。
   * 仅当集合清空时才真正恢复调度，杜绝工作区 A 的 RESUME 提前解冻 B。
   */
  private readonly uiLeases = new Map<string, ReturnType<typeof setTimeout> | null>()
  private disposed = false

  /** COMMIT 尾钩子尾部防抖累积桶（Spec §6.3 v2.4） */
  private pendingCanonicalWakeups = new Set<string>()
  private pendingWorkspaceDeletes = new Set<number>()
  private tailHookTimer: ReturnType<typeof setTimeout> | null = null

  private readonly maxBatchSize: number
  private readonly coalesceWindowMs: number
  private readonly tailHookDebounceMs: number
  private readonly statFile: (filePath: string) => Promise<{ size: number; mtimeMs: number }>

  constructor(private readonly deps: WriteSetBatchDispatcherDeps) {
    if (deps.maxBatchSize === undefined) {
      this.maxBatchSize = MAX_WRITE_BATCH_SIZE
    } else if (typeof deps.maxBatchSize === 'number' && Number.isFinite(deps.maxBatchSize)) {
      const truncated = Math.trunc(deps.maxBatchSize)
      const clamped = Math.min(MAX_WRITE_BATCH_SIZE, Math.max(1, truncated))
      if (clamped !== truncated) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[WriteSetDispatcher] maxBatchSize=${deps.maxBatchSize} 超出合法区间 [1, ${MAX_WRITE_BATCH_SIZE}]，已夹取为 ${clamped}`
        )
      }
      this.maxBatchSize = clamped
    } else {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[WriteSetDispatcher] maxBatchSize=${String(deps.maxBatchSize)} 非有限数值，已回退默认值 ${MAX_WRITE_BATCH_SIZE}`
      )
      this.maxBatchSize = MAX_WRITE_BATCH_SIZE
    }
    this.coalesceWindowMs = deps.coalesceWindowMs ?? COALESCE_WINDOW_MS
    this.tailHookDebounceMs = deps.tailHookDebounceMs ?? TAIL_HOOK_DEBOUNCE_MS
    this.statFile = deps.statFile ?? (p => fs.stat(p))
  }

  /** 将 Worker 产出的写集加入攒批缓冲 */
  enqueue(writeSet: AnalysisWriteSet, options?: { source?: 'degraded' }): void {
    if (this.disposed) return
    if (options?.source === 'degraded') {
      this.degradedWriteSets.add(writeSet)
    }
    this.pendingWriteSets.push(writeSet)
    if (this.isPausedForUi()) return
    if (this.pendingWriteSets.length >= this.maxBatchSize) {
      this.clearCoalesceTimer()
      void this.flush()
    } else if (!this.coalesceTimer) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null
        void this.flush()
      }, this.coalesceWindowMs)
      this.coalesceTimer.unref?.()
    }
  }

  /**
   * Spec §8.3.2 + W4/J-13：YIELD_FOR_UI 双端联动 —— 暂停从缓冲开启新事务。
   * `timeoutMs` 到期仅自动释放本租约（防异常断链永久挂死）；其他租约仍保持暂停。
   */
  pauseForUi(timeoutMs: number, leaseId = 'ui'): void {
    this.clearCoalesceTimer()
    const existing = this.uiLeases.get(leaseId)
    if (existing) clearTimeout(existing)
    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        this.uiLeases.delete(leaseId)
        if (this.uiLeases.size === 0 && this.pendingWriteSets.length > 0 && !this.disposed) {
          setImmediate(() => void this.flush())
        }
      }, timeoutMs)
      timer.unref?.()
      this.uiLeases.set(leaseId, timer)
    } else {
      this.uiLeases.set(leaseId, null)
    }
  }

  /** 释放单个租约；集合清空后才真正恢复写微事务调度（兼容无参调用释放 'ui' 租约） */
  resumeFromUi(leaseId = 'ui'): void {
    const timer = this.uiLeases.get(leaseId)
    if (timer) clearTimeout(timer)
    this.uiLeases.delete(leaseId)
    if (this.uiLeases.size > 0) return
    if (this.pendingWriteSets.length > 0 && !this.disposed) {
      setImmediate(() => void this.flush())
    }
  }

  isPausedForUi(): boolean {
    return this.uiLeases.size > 0
  }

  /** 供单测/宿主断言租约隔离：当前活跃租约 ID 列表 */
  getActiveUiLeaseIds(): string[] {
    return Array.from(this.uiLeases.keys())
  }

  /**
   * W4/J-13：等待在途 flush 彻底落地（写锁释放）后再回发 YIELD_ACK。
   * 无在途批时立即返回；重入 await 同一 promise，保证 ACK 与真实在途批严格串行。
   */
  async waitForInFlightFlush(): Promise<void> {
    if (!this.inFlightFlush) return
    try {
      await this.inFlightFlush
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[WriteSetDispatcher] 等待在途批落地失败:', err)
    }
  }

  getPendingCount(): number {
    return this.pendingWriteSets.length
  }

  /** 立即冲刷当前缓冲（供单测与 dispose 调用） */
  async flush(): Promise<WriteAckItem[]> {
    // R2 盲审建议 3：重入早退时返回**在途 flush 的同一 promise**，
    // 保证 SHUTDOWN 等退出路径 await flush() 必然等真实在途批完成（防关库竞态）
    if (this.inFlightFlush) {
      return this.inFlightFlush
    }
    if (this.isPausedForUi() || this.pendingWriteSets.length === 0) {
      return []
    }
    this.clearCoalesceTimer()
    const flushPromise = this.doFlush()
    this.inFlightFlush = flushPromise
    try {
      return await flushPromise
    } finally {
      this.inFlightFlush = null
    }
  }

  private async doFlush(): Promise<WriteAckItem[]> {
    const allAcks: WriteAckItem[] = []

    while (this.pendingWriteSets.length > 0 && !this.isPausedForUi()) {
      const batch = this.pendingWriteSets.splice(0, this.maxBatchSize)
      const batchStartMs = performance.now()
      const batchAcks = await this.executeBatch(batch)
      // W4/J-13：executeBatch 内在途 stat 恢复后若已让锁，返回 deferredByPause 哨兵——
      // 严禁把未真正落库的批计入 BATCH_METRICS 污染持锁时长验收。
      if ('deferredByPause' in batchAcks) break
      const degradedQueueIds = new Set<number>()
      for (const item of batch) {
        if (this.degradedWriteSets.has(item)) {
          degradedQueueIds.add(item.queueId)
        }
      }
      if (degradedQueueIds.size > 0) {
        for (const ack of batchAcks) {
          if (degradedQueueIds.has(ack.queueId)) {
            ack.source = 'degraded'
          }
        }
      }
      try {
        this.deps.onBatchExecuted?.(batch.length, performance.now() - batchStartMs)
      } catch (metricErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[WriteSetDispatcher] onBatchExecuted 指标回调异常:',
          metricErr
        )
      }
      allAcks.push(...batchAcks)
      for (const ack of batchAcks) {
        this.deps.onWriteAck?.(ack)
      }
      // Spec §8.3 / §9.3：每批写完让出事件循环一个 tick，确保 UI/IPC/TTS 响应
      if (this.pendingWriteSets.length > 0 && !this.isPausedForUi()) {
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
    return allAcks
  }

  /**
   * 直接同步/异步执行一批写集（Pre-step 异步 stat + 批级 BEGIN IMMEDIATE 8 步 SAVEPOINT 事务）
   * W4/J-13：返回 DeferredByPause 哨兵表示 stat 恢复期间发生让锁，本批已原序回队未落库。
   */
  async executeBatch(batch: AnalysisWriteSet[]): Promise<ExecuteBatchResult> {
    if (batch.length === 0) return []
    const db = this.deps.getDb()
    if (!db) {
      return batch.map(item => ({
        queueId: item.queueId,
        fileFingerprint: item.fileFingerprint,
        result: 'error',
        errorKind: 'SQLITE_BUSY',
        reason: 'database_unavailable'
      }))
    }

    // ==================== B2 Pre-step（事务外，并发异步 stat，零 WAL 锁） ====================
    const settled = await Promise.allSettled(batch.map(item => this.statFile(item.physicalPath)))

    // W4/J-13 让锁复检：async stat 挂起期间 UI/主进程入库可能已发起 YIELD_FOR_UI——
    // 若已暂停，本批原序 unshift 回队，严禁进入下方 stale 写库与 BEGIN IMMEDIATE 撞锁。
    if (this.isPausedForUi()) {
      this.pendingWriteSets.unshift(...batch)
      const deferred: DeferredAckBatch = []
      deferred.deferredByPause = true
      return deferred
    }

    const results: WriteAckItem[] = []
    const validBatch: AnalysisWriteSet[] = []
    const stalePreStepItems: Array<{
      queueId: number
      reason: 'file_stat_failed' | 'file_changed'
    }> = []

    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]
      const statRes = settled[i]
      if (statRes.status === 'rejected') {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[WriteSetDispatcher] Pre-step stat 失败 (queueId=${item.queueId}, path=${item.physicalPath}):`,
          statRes.reason
        )
        results.push({
          queueId: item.queueId,
          fileFingerprint: item.fileFingerprint,
          result: 'stale',
          reason: 'file_stat_failed'
        })
        stalePreStepItems.push({ queueId: item.queueId, reason: 'file_stat_failed' })
        continue
      }
      const currentStat = statRes.value
      const sizeChanged = Math.abs(currentStat.size - item.guard.size) > 0
      const mtimeChanged =
        Math.abs(currentStat.mtimeMs - item.guard.mtimeMs) > FILE_GUARD_MTIME_TOLERANCE_MS
      if (sizeChanged || mtimeChanged) {
        results.push({
          queueId: item.queueId,
          fileFingerprint: item.fileFingerprint,
          result: 'stale',
          reason: 'file_changed'
        })
        stalePreStepItems.push({ queueId: item.queueId, reason: 'file_changed' })
        continue
      }
      validBatch.push(item)
    }

    // 对 Pre-step 判 stale 的队列行做状态闭环（防止永久卡在 analyzing）
    if (stalePreStepItems.length > 0) {
      try {
        db.exec('BEGIN IMMEDIATE')
        for (const stale of stalePreStepItems) {
          if (stale.reason === 'file_stat_failed') {
            db.prepare(
              `UPDATE analysis_queue
               SET status = 'failed', error = 'file_stat_failed',
                   end_time = CURRENT_TIMESTAMP, claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(stale.queueId)
          } else {
            db.prepare(
              `UPDATE analysis_queue
               SET status = 'pending', claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(stale.queueId)
          }
        }
        db.exec('COMMIT')
      } catch (e) {
        try {
          if (db.inTransaction) db.exec('ROLLBACK')
        } catch (rbErr) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] Pre-step 闭环回滚失败:',
            rbErr
          )
        }
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[WriteSetDispatcher] Pre-step stale 队列闭环失败:',
          e
        )
      }
    }

    if (validBatch.length === 0) {
      return results
    }

    // ==================== B3 + B4 事务内 8 步写集（每文件独立 SAVEPOINT） ====================
    const canonicalDao = new CanonicalDao(db)
    const ftsProjection = new FtsProjectionService(db)
    const committedFingerprints: string[] = []
    const fanOutAnalyzedFingerprints: string[] = []
    const wakeupFingerprints: string[] = []
    const persistedControlledCodes = new Set<string>()
    const workspaceDeletes: number[] = []
    const batchReservedByWs = new Map<number, Map<string, string>>()

    try {
      db.exec('BEGIN IMMEDIATE')

      for (let idx = 0; idx < validBatch.length; idx++) {
        const file = validBatch[idx]
        const spName = `sp_file_${idx}`
        db.exec(`SAVEPOINT ${spName}`)

        try {
          // Step 1: tag_paths 前置（按 (tagCode, codePath) 去重幂等 ensureTagPath 校验末段一致并回填 pathIdMap）
          const pathIdMap = new Map<string, number>()
          if (file.tagRelations && file.tagRelations.length > 0) {
            for (const rel of file.tagRelations) {
              const pairKey = `${rel.tagCode}::${rel.codePath}`
              if (pathIdMap.has(pairKey)) continue
              try {
                const pathId = ensureTagPath(db, rel.codePath, rel.tagCode)
                pathIdMap.set(pairKey, pathId)
              } catch (tagPathErr) {
                // Spec §5.5：非法或末段错位的标签路径丢弃并警告，不阻断整批
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[WriteSetDispatcher][CONSTRAINT] Step 1 ensureTagPath 跳过非法/错位路径 (${rel.tagCode} @ ${rel.codePath}):`,
                  tagPathErr
                )
              }
            }
          }

          // Step 2: 逻辑层 FileGuard（对齐 Pre-step FAT32 2s 容差；markAnalyzed=false 时保持 is_analyzed 不变；可选同步 thumbnail_path）
          const shouldMarkAnalyzed = file.markAnalyzed !== false ? 1 : 0
          const guardRes = cachedStmt(
            db,
            `UPDATE workspace_files
             SET status = 1,
                 is_analyzed = CASE WHEN ? = 1 THEN 1 ELSE is_analyzed END,
                 last_analyzed_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE last_analyzed_at END,
                 thumbnail_path = CASE WHEN ? IS NOT NULL THEN ? ELSE thumbnail_path END
             WHERE id = ? AND file_size = ? AND ABS(mtime_ms - ?) <= ?`
          ).run(
            shouldMarkAnalyzed,
            shouldMarkAnalyzed,
            file.thumbnailPath ?? null,
            file.thumbnailPath ?? null,
            file.workspaceFileId,
            file.guard.size,
            file.guard.mtimeMs,
            FILE_GUARD_MTIME_TOLERANCE_MS
          )

          if (guardRes.changes === 0) {
            db.exec(`ROLLBACK TO ${spName}`)
            db.exec(`RELEASE ${spName}`)
            const rowExists = db
              .prepare(`SELECT 1 FROM workspace_files WHERE id = ?`)
              .get(file.workspaceFileId)
            if (!rowExists) {
              results.push({
                queueId: file.queueId,
                fileFingerprint: file.fileFingerprint,
                result: 'stale',
                reason: 'workspace_row_gone'
              })
              workspaceDeletes.push(file.workspaceFileId)
              db.prepare(
                `UPDATE analysis_queue
                 SET status = 'failed', error = 'workspace_row_gone',
                     end_time = CURRENT_TIMESTAMP, claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
                 WHERE id = ? AND status = 'analyzing'`
              ).run(file.queueId)
            } else {
              results.push({
                queueId: file.queueId,
                fileFingerprint: file.fileFingerprint,
                result: 'stale',
                reason: 'workspace_row_changed'
              })
              db.prepare(
                `UPDATE analysis_queue
                 SET status = 'pending', claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
                 WHERE id = ? AND status = 'analyzing'`
              ).run(file.queueId)
            }
            // 严禁在 FOR EACH 循环内 RETURN；继续处理同批后续文件
            continue
          }

          // Step 3: files UPSERT（仅写 §5.3 白名单字段；可选支持 simple 模式 machineSmartName 写入白名单，严禁覆盖 user 覆写）
          const fu = file.filesUpdate
          const fallbackFileName = file.fileName || path.basename(file.physicalPath)
          const effectiveExt = fu.extension || path.extname(fallbackFileName)
          const normalizedMachineName =
            file.machineSmartName?.source === 'machine' &&
            file.machineSmartName.smartName.trim().length > 0
              ? ensureSmartNameExtension(
                  file.machineSmartName.smartName,
                  effectiveExt,
                  fallbackFileName
                )
              : null
          const wsReserved =
            file.guard.workspaceId != null
              ? (batchReservedByWs.get(file.guard.workspaceId) ??
                (() => {
                  const m = new Map<string, string>()
                  batchReservedByWs.set(file.guard.workspaceId, m)
                  return m
                })())
              : undefined
          const machineName =
            normalizedMachineName && file.guard.workspaceId != null
              ? resolveUniqueSmartNameWithDb(
                  db,
                  normalizedMachineName,
                  file.fileFingerprint,
                  file.guard.workspaceId,
                  wsReserved
                )
              : normalizedMachineName
          const machineRawName = normalizedMachineName
            ? file.machineSmartName?.rawSmartName?.trim()
              ? ensureSmartNameExtension(
                  file.machineSmartName.rawSmartName,
                  effectiveExt,
                  fallbackFileName
                )
              : normalizedMachineName
            : null
          // @pitfall: 覆写 file_group 必须经 resolveMergedFileGroupInTx 合并保留 user_ignored_extensions，且保留 user 更名后的 extension | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
          const mergedFileGroup = resolveMergedFileGroupInTx(
            db,
            file.fileFingerprint,
            fu.fileGroup ?? null
          )
          const fileRow = db
            .prepare(
              `INSERT INTO files (
                 file_fingerprint, description, size, extension, file_group, author, language, meta,
                 smart_name, raw_smart_name, smart_name_source, modified_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(file_fingerprint) DO UPDATE SET
                 description = COALESCE(excluded.description, files.description),
                 size = COALESCE(excluded.size, files.size),
                 extension = CASE
                   WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.extension
                   ELSE excluded.extension
                 END,
                 file_group = COALESCE(NULLIF(excluded.file_group, ''), files.file_group),
                 author = COALESCE(excluded.author, files.author),
                 language = COALESCE(excluded.language, files.language),
                 meta = COALESCE(excluded.meta, files.meta),
                 smart_name = CASE
                   WHEN excluded.smart_name IS NOT NULL
                        AND (files.smart_name IS NULL OR trim(files.smart_name) = '' OR COALESCE(files.smart_name_source, '') != 'user')
                     THEN excluded.smart_name
                   ELSE files.smart_name
                 END,
                 raw_smart_name = CASE
                   WHEN excluded.smart_name IS NOT NULL
                        AND (files.smart_name IS NULL OR trim(files.smart_name) = '' OR COALESCE(files.smart_name_source, '') != 'user')
                     THEN excluded.raw_smart_name
                   ELSE files.raw_smart_name
                 END,
                 smart_name_source = CASE
                   WHEN excluded.smart_name IS NOT NULL
                        AND (files.smart_name IS NULL OR trim(files.smart_name) = '' OR COALESCE(files.smart_name_source, '') != 'user')
                     THEN 'machine'
                   ELSE files.smart_name_source
                 END,
                 modified_at = CURRENT_TIMESTAMP
               RETURNING id, smart_name, description, author`
            )
            .get(
              file.fileFingerprint,
              fu.description ?? null,
              fu.size ?? file.guard.size,
              fu.extension,
              mergedFileGroup,
              fu.author ?? null,
              fu.language ?? null,
              fu.meta ?? '{}',
              machineName,
              machineRawName,
              machineName ? 'machine' : null
            ) as {
            id: number
            smart_name: string | null
            description: string | null
            author: string | null
          }

          // 同步更新 workspace_files.file_fingerprint（若尚未绑定）
          cachedStmt(
            db,
            `UPDATE workspace_files SET file_fingerprint = ? WHERE id = ? AND (file_fingerprint IS NULL OR file_fingerprint = '')`
          ).run(file.fileFingerprint, file.workspaceFileId)

          // canonical 状态推进：必须走 CanonicalDao 裸执行，绝不嵌套事务
          const hasSemanticChange =
            Boolean(file.canonicalVectorWakeup) ||
            Boolean(file.fileContents) ||
            Boolean(file.tagRelations && file.tagRelations.length > 0)
          if (hasSemanticChange) {
            canonicalDao.updateCanonicalVectorState(file.fileFingerprint, 'pending')
            wakeupFingerprints.push(file.fileFingerprint)
          }

          // Step 4: file_contents UPSERT（BLOB 与 compressText 同源）
          if (file.fileContents) {
            const fc = file.fileContents
            cachedStmt(
              db,
              `INSERT INTO file_contents (
                 file_fingerprint, content, multimodal_content, ocr, lrc, asr, exif,
                 analysis_stats, quality_score, quality_confidence, quality_criteria,
                 quality_reasoning, grouping_reason, grouping_confidence, meta
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(file_fingerprint) DO UPDATE SET
                 content = COALESCE(excluded.content, file_contents.content),
                 multimodal_content = COALESCE(excluded.multimodal_content, file_contents.multimodal_content),
                 ocr = COALESCE(excluded.ocr, file_contents.ocr),
                 lrc = COALESCE(excluded.lrc, file_contents.lrc),
                 asr = COALESCE(excluded.asr, file_contents.asr),
                 exif = COALESCE(excluded.exif, file_contents.exif),
                 analysis_stats = CASE
                   WHEN excluded.analysis_stats IS NULL THEN file_contents.analysis_stats
                   WHEN json_valid(excluded.analysis_stats) AND json_type(excluded.analysis_stats) = 'object'
                        AND json_valid(file_contents.analysis_stats) AND json_type(file_contents.analysis_stats) = 'object'
                     THEN json_set(
                       excluded.analysis_stats,
                       '$.retag_epoch',
                       CASE
                         WHEN COALESCE(CAST(json_extract(file_contents.analysis_stats, '$.retag_epoch') AS INTEGER), 0)
                              > COALESCE(CAST(json_extract(excluded.analysis_stats, '$.retag_epoch') AS INTEGER), 0)
                           THEN CAST(json_extract(file_contents.analysis_stats, '$.retag_epoch') AS INTEGER)
                         ELSE json_extract(excluded.analysis_stats, '$.retag_epoch')
                       END,
                       '$.appliedCapabilities',
                       CASE
                         WHEN json_type(file_contents.analysis_stats, '$.appliedCapabilities') = 'object'
                              AND json_type(excluded.analysis_stats, '$.appliedCapabilities') = 'object'
                           THEN json_patch(
                             json(json_extract(file_contents.analysis_stats, '$.appliedCapabilities')),
                             json(json_extract(excluded.analysis_stats, '$.appliedCapabilities'))
                           )
                         WHEN json_type(excluded.analysis_stats, '$.appliedCapabilities') = 'object'
                           THEN json(json_extract(excluded.analysis_stats, '$.appliedCapabilities'))
                         WHEN json_type(file_contents.analysis_stats, '$.appliedCapabilities') = 'object'
                           THEN json(json_extract(file_contents.analysis_stats, '$.appliedCapabilities'))
                         ELSE NULL
                       END,
                       '$.attempted_empty',
                       CASE
                         WHEN json_type(excluded.analysis_stats, '$.attempted_empty') = 'object'
                           THEN json(json_extract(excluded.analysis_stats, '$.attempted_empty'))
                         WHEN json_type(file_contents.analysis_stats, '$.attempted_empty') = 'object'
                           THEN json(json_extract(file_contents.analysis_stats, '$.attempted_empty'))
                         ELSE NULL
                       END
                     )
                   ELSE excluded.analysis_stats
                 END,
                 quality_score = COALESCE(excluded.quality_score, file_contents.quality_score),
                 quality_confidence = COALESCE(excluded.quality_confidence, file_contents.quality_confidence),
                 quality_criteria = COALESCE(excluded.quality_criteria, file_contents.quality_criteria),
                 quality_reasoning = COALESCE(excluded.quality_reasoning, file_contents.quality_reasoning),
                 grouping_reason = COALESCE(excluded.grouping_reason, file_contents.grouping_reason),
                 grouping_confidence = COALESCE(excluded.grouping_confidence, file_contents.grouping_confidence),
                 meta = CASE
                   WHEN excluded.meta IS NULL OR trim(excluded.meta) = '' OR trim(excluded.meta) = '{}'
                     THEN file_contents.meta
                   WHEN json_valid(file_contents.meta) AND json_type(file_contents.meta) = 'object'
                        AND json_valid(excluded.meta) AND json_type(excluded.meta) = 'object'
                     THEN json_patch(file_contents.meta, excluded.meta)
                   ELSE excluded.meta
                 END`
            ).run(
              file.fileFingerprint,
              toZeroCopyBuffer(fc.contentBlob),
              toZeroCopyBuffer(fc.multimodalContentBlob),
              toZeroCopyBuffer(fc.ocrBlob),
              toZeroCopyBuffer(fc.lrcBlob),
              toZeroCopyBuffer(fc.asrBlob),
              toZeroCopyBuffer(fc.exifBlob),
              fc.analysisStats ?? null,
              fc.qualityScore ?? null,
              fc.qualityConfidence ?? null,
              fc.qualityCriteria ?? null,
              fc.qualityReasoning ?? null,
              fc.groupingReason ?? null,
              fc.groupingConfidence ?? null,
              fc.meta ?? '{}'
            )
          }

          // Step 4b: 可选视频 0 号切片首段 UPSERT（支持首次 INSERT 与重试覆写）
          if (file.videoSeg0Upsert) {
            const seg0 = file.videoSeg0Upsert
            const nowSegMs = Date.now()
            cachedStmt(
              db,
              `INSERT INTO file_video_segments (
                 id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec,
                 frame_count, visual_embedded_count, asr_transcript_chars,
                 status, attempt_count, params_hash, error_message, created_at, updated_at
               ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
               ON CONFLICT(file_fingerprint, segment_index) DO UPDATE SET
                 start_pts_sec = excluded.start_pts_sec,
                 end_pts_sec = excluded.end_pts_sec,
                 frame_count = excluded.frame_count,
                 visual_embedded_count = excluded.visual_embedded_count,
                 asr_transcript_chars = excluded.asr_transcript_chars,
                 status = excluded.status,
                 attempt_count = file_video_segments.attempt_count + 1,
                 params_hash = excluded.params_hash,
                 error_message = excluded.error_message,
                 updated_at = excluded.updated_at`
            ).run(
              `${file.fileFingerprint}#seg0`,
              file.fileFingerprint,
              seg0.startPtsSec,
              seg0.endPtsSec,
              seg0.frameCount,
              seg0.visualEmbeddedCount,
              seg0.asrTranscriptChars,
              seg0.status,
              seg0.paramsHash,
              seg0.errorMessage ?? null,
              nowSegMs,
              nowSegMs
            )
          }

          // Step 5: file_tag_relations 集合替换（优先 clearTagGroups + AND source != 'user' 纵深防御，兼容 replaceSource）
          if (file.tagRelations !== undefined) {
            const clearGroups = file.tagClearPolicy?.clearTagGroups
            if (clearGroups && clearGroups.length > 0) {
              const placeholders = clearGroups.map(() => '?').join(', ')
              db.prepare(
                `DELETE FROM file_tag_relations
                 WHERE file_fingerprint = ? AND tag_group IN (${placeholders}) AND source != 'user'`
              ).run(file.fileFingerprint, ...clearGroups)
            } else {
              const replaceSource =
                file.tagClearPolicy?.replaceSource ?? file.tagReplaceSource ?? 'ai'
              db.prepare(
                `DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND source = ?`
              ).run(file.fileFingerprint, replaceSource)
            }

            const sortedRels = [...file.tagRelations].sort((a, b) => {
              const cmpTag = a.tagCode.localeCompare(b.tagCode)
              return cmpTag !== 0 ? cmpTag : a.viaParentCode.localeCompare(b.viaParentCode)
            })
            const nowMs = Date.now()
            const insertRelStmt = db.prepare(
              `INSERT OR REPLACE INTO file_tag_relations
                 (file_fingerprint, tag_code, via_parent_code, path_id, tag_group,
                  confidence, source, sync_status, created_at, updated_at, meta)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
            )
            for (const rel of sortedRels) {
              const pathId = pathIdMap.get(`${rel.tagCode}::${rel.codePath}`)
              if (pathId === undefined) {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[WriteSetDispatcher] Step 5b 跳过无有效 path_id 的标签 (${rel.tagCode} @ ${rel.codePath})`
                )
                continue
              }
              insertRelStmt.run(
                file.fileFingerprint,
                rel.tagCode,
                rel.viaParentCode,
                pathId,
                rel.tagGroup,
                rel.confidence,
                rel.source,
                nowMs,
                nowMs,
                rel.meta ?? '{}'
              )
              if (isControlledTagCode(rel.tagCode)) {
                persistedControlledCodes.add(rel.tagCode)
              }
              if (rel.codePath) {
                for (const seg of rel.codePath.split('/')) {
                  if (isControlledTagCode(seg)) {
                    persistedControlledCodes.add(seg)
                  }
                }
              }
            }
          }

          // Step 6: FTS 同步（热元数据 + 冷正文直写明文；syncMetaFts 同事务置 pinyin_state=0 交 P1-D 异步回填）
          ftsProjection.syncMetaFts(fileRow.id, {
            fileFingerprint: file.fileFingerprint,
            name: path.basename(file.fileName, path.extname(file.fileName)),
            smartName: fileRow.smart_name ?? '',
            description: fileRow.description ?? '',
            author: fileRow.author ?? ''
          })
          if (file.fileContents) {
            const fc = file.fileContents
            if (
              fc.plainContent ||
              fc.plainMultimodalContent ||
              fc.plainOcr ||
              fc.plainLrc ||
              fc.plainAsr
            ) {
              ftsProjection.syncBodyFts(fileRow.id, {
                fileFingerprint: file.fileFingerprint,
                content: fc.plainContent,
                multimodalContent: fc.plainMultimodalContent,
                ocr: fc.plainOcr,
                lrc: fc.plainLrc,
                asr: fc.plainAsr
              })
            }
          }

          // Step 7: workspace_files 确认更新（清空历史错误）
          cachedStmt(db, `UPDATE workspace_files SET analysis_error = NULL WHERE id = ?`).run(
            file.workspaceFileId
          )

          // Step 8: analysis_queue 状态更新（仅更新既有列；仅 status === 'completed' 写 end_time，pending 保持 end_time IS NULL）
          const targetQueueStatus = file.queueUpdate?.status ?? 'completed'
          if (targetQueueStatus === 'completed') {
            cachedStmt(
              db,
              `UPDATE analysis_queue
               SET status = 'completed', end_time = CURRENT_TIMESTAMP, claimed_at = NULL,
                   result = ?, progress = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(file.queueUpdate?.result ?? null, file.queueUpdate?.progress ?? 100, file.queueId)
          } else {
            cachedStmt(
              db,
              `UPDATE analysis_queue
               SET status = 'pending', end_time = NULL, claimed_at = NULL,
                   result = ?, progress = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(file.queueUpdate?.result ?? null, file.queueUpdate?.progress ?? 50, file.queueId)
          }

          db.exec(`RELEASE ${spName}`)
          if (wsReserved && fileRow.smart_name?.trim()) {
            wsReserved.set(fileRow.smart_name.trim().toLowerCase(), file.fileFingerprint)
          }
          committedFingerprints.push(file.fileFingerprint)
          if (shouldMarkAnalyzed === 1) {
            fanOutAnalyzedFingerprints.push(file.fileFingerprint)
          }
          if (file.workspaceDeletes && file.workspaceDeletes.length > 0) {
            workspaceDeletes.push(...file.workspaceDeletes)
          }
          results.push({
            queueId: file.queueId,
            fileFingerprint: file.fileFingerprint,
            result: 'ok'
          })
        } catch (fileErr) {
          const { kind } = classifyWorkerErrorKind(fileErr)
          // Spec §5.2：仅 SQLITE_FULL / SQLITE_CORRUPT / SQLITE_BUSY 整批回滚，单文件错误只回滚 SAVEPOINT
          if (kind === 'DISK_FULL' || kind === 'SQLITE_BUSY' || kind === 'SQLITE_CORRUPT') {
            throw fileErr
          }
          try {
            db.exec(`ROLLBACK TO ${spName}`)
            db.exec(`RELEASE ${spName}`)
          } catch (rbErr) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[WriteSetDispatcher] SAVEPOINT 回滚失败 (${spName}):`,
              rbErr
            )
          }
          const errReason = fileErr instanceof Error ? fileErr.message : String(fileErr)
          // 状态闭环：单文件 SAVEPOINT 回滚后在批级事务内落库 failed + claimed_at=NULL，防永久卡 analyzing
          db.prepare(
            `UPDATE analysis_queue
             SET status = 'failed', error = ?, end_time = CURRENT_TIMESTAMP,
                 claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND status = 'analyzing'`
          ).run(errReason, file.queueId)
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[WriteSetDispatcher] 单文件写集失败已回滚 (queueId=${file.queueId}, kind=${kind}):`,
            fileErr
          )
          results.push({
            queueId: file.queueId,
            fileFingerprint: file.fileFingerprint,
            result: 'error',
            errorKind: kind,
            reason: errReason
          })
        }
      }

      db.exec('COMMIT')
    } catch (batchErr) {
      try {
        if (db.inTransaction) db.exec('ROLLBACK')
      } catch (rbErr) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[WriteSetDispatcher] 批级事务回滚失败:', rbErr)
      }
      const { kind, retryable } = classifyWorkerErrorKind(batchErr)
      const batchReason = batchErr instanceof Error ? batchErr.message : String(batchErr)
      logger.error(
        LogCategory.ANALYSIS_QUEUE,
        `[WriteSetDispatcher] 批级写事务失败已回滚 (kind=${kind}):`,
        batchErr
      )
      // 批级回滚状态闭环：仅针对 validBatch 落库退回 pending(可重试) 或 failed(不可重试)，保留 Pre-step results
      try {
        db.exec('BEGIN IMMEDIATE')
        for (const item of validBatch) {
          if (retryable) {
            db.prepare(
              `UPDATE analysis_queue
               SET status = 'pending', claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(item.queueId)
          } else {
            db.prepare(
              `UPDATE analysis_queue
               SET status = 'failed', error = ?, end_time = CURRENT_TIMESTAMP,
                   claimed_at = NULL, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status = 'analyzing'`
            ).run(batchReason, item.queueId)
          }
        }
        db.exec('COMMIT')
      } catch (closeErr) {
        try {
          if (db.inTransaction) db.exec('ROLLBACK')
        } catch (rbErr2) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] 批级失败闭环回滚失败:',
            rbErr2
          )
        }
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[WriteSetDispatcher] 批级失败闭环更新队列失败:',
          closeErr
        )
      }
      // 保留 Pre-step 已产出的 stale 回执，仅对 validBatch 追加 error 回执
      const validIds = new Set(validBatch.map(v => v.queueId))
      const preservedPreStepResults = results.filter(r => !validIds.has(r.queueId))
      return [
        ...preservedPreStepResults,
        ...validBatch.map(item => ({
          queueId: item.queueId,
          fileFingerprint: item.fileFingerprint,
          result: 'error' as const,
          errorKind: kind,
          reason: batchReason
        }))
      ]
    }

    // ==================== B5 COMMIT 后非事务尾钩子（Spec §6.3） ====================
    if (fanOutAnalyzedFingerprints.length > 0) {
      this.runPostCommitFanOut(db, fanOutAnalyzedFingerprints)
    }
    if (persistedControlledCodes.size > 0) {
      const codes = Array.from(persistedControlledCodes)
      try {
        this.deps.onControlledCodesPersisted?.(codes)
      } catch (err) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[WriteSetDispatcher] onControlledCodesPersisted 回调失败:',
          err
        )
      }
    }
    this.scheduleTailHooks(wakeupFingerprints, workspaceDeletes)

    return results
  }

  /** Spec §5.6：视频分段独立事务（不参与 8 步文件事务；B7 严禁拆事务，仅事务外解析 meta + cachedStmt） */
  commitVideoSegment(seg: VideoSegmentWriteSet): WriteAckItem {
    const db = this.deps.getDb()
    if (!db) {
      return {
        queueId: seg.queueId,
        result: 'error',
        errorKind: 'SQLITE_BUSY',
        reason: 'database_unavailable'
      }
    }

    // B7（ADR-0092）：将 JSON.parse(chunk.meta) 与区间边界计算提取至 BEGIN IMMEDIATE 之前，
    // 缩短 SQLite 写锁持有窗口，同时严格维持 Spec §5.6 单事务区间替换 + 标记 completed 原子性。
    const segControlledCodes = new Set<string>()
    let minIdx = Infinity
    let maxIdx = -Infinity
    let invalidMetaCount = 0
    let firstInvalidChunkIndex: number | null = null
    let firstParseErr: unknown = null
    for (const chunk of seg.chunks) {
      if (chunk.chunkIndex < minIdx) minIdx = chunk.chunkIndex
      if (chunk.chunkIndex > maxIdx) maxIdx = chunk.chunkIndex
      if (chunk.meta) {
        try {
          const parsed = typeof chunk.meta === 'string' ? JSON.parse(chunk.meta) : chunk.meta
          const visualTags = Array.isArray(parsed?.visual_tags) ? parsed.visual_tags : []
          for (const vt of visualTags) {
            const code = typeof vt?.code === 'string' ? vt.code.trim() : ''
            if (code && isControlledTagCode(code)) {
              segControlledCodes.add(code)
            }
          }
        } catch (parseErr) {
          invalidMetaCount++
          if (firstInvalidChunkIndex === null) {
            firstInvalidChunkIndex = chunk.chunkIndex
            firstParseErr = parseErr
          }
        }
      }
    }
    if (invalidMetaCount > 0) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[WriteSetDispatcher] 视频切片 meta JSON 解析失败 ${invalidMetaCount} 条，已跳过受控码提取 (fp=${seg.fileFingerprint}, firstChunkIndex=${firstInvalidChunkIndex}):`,
        firstParseErr
      )
    }

    try {
      db.exec('BEGIN IMMEDIATE')
      if (seg.chunks.length > 0) {
        cachedStmt(
          db,
          `DELETE FROM file_video_chunks
           WHERE file_fingerprint = ? AND chunk_index BETWEEN ? AND ?`
        ).run(seg.fileFingerprint, minIdx, maxIdx)

        const insertChunk = cachedStmt(
          db,
          `INSERT INTO file_video_chunks
             (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta, sampling_interval_seconds)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        for (const chunk of seg.chunks) {
          insertChunk.run(
            seg.fileFingerprint,
            chunk.chunkIndex,
            chunk.startSec,
            chunk.endSec,
            chunk.repPtsSec ?? null,
            chunk.meta ?? '{}',
            chunk.samplingIntervalSeconds ?? 1.0
          )
        }
      }
      cachedStmt(
        db,
        `UPDATE file_video_segments
         SET status = 'completed', updated_at = ?
         WHERE id = ? AND status = 'processing'`
      ).run(Date.now(), seg.segmentId)
      db.exec('COMMIT')
      if (segControlledCodes.size > 0) {
        try {
          this.deps.onControlledCodesPersisted?.(Array.from(segControlledCodes))
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] 视频段 onControlledCodesPersisted 回调失败:',
            err
          )
        }
      }
      return { queueId: seg.queueId, fileFingerprint: seg.fileFingerprint, result: 'ok' }
    } catch (err) {
      try {
        if (db.inTransaction) db.exec('ROLLBACK')
      } catch (rbErr) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[WriteSetDispatcher] 视频段事务回滚失败:', rbErr)
      }
      const { kind } = classifyWorkerErrorKind(err)
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[WriteSetDispatcher] 视频段事务失败 (segmentId=${seg.segmentId}, kind=${kind}):`,
        err
      )
      return {
        queueId: seg.queueId,
        result: 'error',
        errorKind: kind,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /** Spec §6.3：同指纹多工作区扇出（失败不回滚主事务，仅记录告警） */
  private runPostCommitFanOut(db: Database, fingerprints: string[]): void {
    try {
      const stmt = db.prepare(
        `UPDATE workspace_files
         SET is_analyzed = 1, last_analyzed_at = CURRENT_TIMESTAMP
         WHERE file_fingerprint = ? AND is_analyzed = 0`
      )
      for (const fp of new Set(fingerprints)) {
        stmt.run(fp)
      }
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[WriteSetDispatcher] 同指纹多工作区扇出失败:', err)
    }
  }

  /** Spec §6.3 v2.4：尾部防抖（≥ 3000ms）批量唤醒 canonicalMaintenance + cloudSyncWorker */
  private scheduleTailHooks(wakeupFingerprints: string[], workspaceDeletes: number[]): void {
    for (const fp of wakeupFingerprints) this.pendingCanonicalWakeups.add(fp)
    for (const id of workspaceDeletes) this.pendingWorkspaceDeletes.add(id)

    if (this.pendingCanonicalWakeups.size === 0 && this.pendingWorkspaceDeletes.size === 0) {
      return
    }
    if (this.tailHookTimer) {
      clearTimeout(this.tailHookTimer)
    }
    this.tailHookTimer = setTimeout(() => {
      this.tailHookTimer = null
      this.flushTailHooks()
    }, this.tailHookDebounceMs)
    this.tailHookTimer.unref?.()
  }

  /** 立即冲刷尾钩子（供退出清理与测试调用） */
  flushTailHooks(): TailHookBatchContext {
    if (this.tailHookTimer) {
      clearTimeout(this.tailHookTimer)
      this.tailHookTimer = null
    }
    const wakeups = Array.from(this.pendingCanonicalWakeups)
    const deletes = Array.from(this.pendingWorkspaceDeletes)
    this.pendingCanonicalWakeups.clear()
    this.pendingWorkspaceDeletes.clear()

    if (wakeups.length > 0) {
      setImmediate(() => {
        try {
          this.deps.onWakeCanonicalMaintenance?.(wakeups)
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] 唤醒 canonicalMaintenance 失败:',
            err
          )
        }
        try {
          this.deps.onTriggerCloudSync?.(2000)
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] 唤醒 cloudSyncWorker 失败:',
            err
          )
        }
      })
    }
    if (deletes.length > 0) {
      setImmediate(() => {
        try {
          this.deps.onWorkspaceDeletes?.(deletes)
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[WriteSetDispatcher] 处理 workspaceDeletes 尾钩子失败:',
            err
          )
        }
      })
    }
    return { canonicalVectorWakeups: wakeups, workspaceDeletes: deletes }
  }

  dispose(): void {
    this.disposed = true
    this.clearCoalesceTimer()
    for (const timer of this.uiLeases.values()) {
      if (timer) clearTimeout(timer)
    }
    this.uiLeases.clear()
    if (this.tailHookTimer) {
      clearTimeout(this.tailHookTimer)
      this.tailHookTimer = null
    }
    this.pendingWriteSets = []
    this.pendingCanonicalWakeups.clear()
    this.pendingWorkspaceDeletes.clear()
  }

  private clearCoalesceTimer(): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = null
    }
  }
}
