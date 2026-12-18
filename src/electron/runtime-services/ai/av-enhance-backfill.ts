/**
 * WeMM 影音深度增强：视频增量入队钩子与两步有界游标存量懒回填（Spec v1.6.3 §2.4 / Ticket 04）
 *
 * 契约：
 * - 增量入队（enqueueVideoToAvEnhanceIfReady）与回填锁完全解耦，绝不被回填 inFlight 阻塞；
 * - 存量回填采用工作区级独立 inFlight 防重入锁 + 30s 硬租约 + 单调 leaseToken 围栏 + 完成后 5s TTL 节流；
 * - 两步有界游标分页（wf.id > ? ORDER BY wf.id ASC LIMIT 200），依托现有 idx_workspace_files_workspace_id
 *   与 files(file_fingerprint) UNIQUE，绝不修改 Schema 或引入新索引；
 * - 严格剔除 durationSec <= 0 / NaN / 非视频 / file_fingerprint 为空的脏行；
 * - 首片（<= 200 条）同步执行确保首屏立即可见，剩余批次通过 setImmediate 异步续补，批间让出事件循环。
 */

import * as zlib from 'node:zlib'
import type { Database } from 'better-sqlite3'
import { logger, LogCategory, resolveVideoDurationSec } from '@firefly/shared'
import type { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import { decompressJson } from '../../utils/text-compressor'
import { getRegisteredAvEnhanceRuntime } from './av-enhance-runtime-registry'

const DEFAULT_BACKFILL_BATCH_SIZE = 200
const DEFAULT_BACKFILL_LEASE_MS = 30_000
const DEFAULT_BACKFILL_TTL_MS = 5_000

interface BackfillLeaseEntry {
  leaseToken: number
  expiresAt: number
}

const inFlightLeases = new Map<string, BackfillLeaseEntry>()
const lastCompletedAt = new Map<string, number>()
let monotonicLeaseSeq = 1

export function resetAvEnhanceBackfillStateForTest(): void {
  inFlightLeases.clear()
  lastCompletedAt.clear()
  monotonicLeaseSeq = 1
}

export function getActiveBackfillLeaseForTest(
  workspaceId: string | number
): { leaseToken: number; expiresAt: number } | undefined {
  return inFlightLeases.get(String(workspaceId))
}

/**
 * 增量入队钩子：供主分析队列 `stage2-video-seg0-runner.ts` 通过 `setImmediate` fire-and-forget 调用。
 * - 不受 backfill inFlight 锁阻塞；
 * - WeMM runtime 未就绪或入队失败仅记录 warn 并返回 false，绝不抛错影响主分析队列。
 */
export function enqueueVideoToAvEnhanceIfReady(
  workspaceId: string | number,
  fileFingerprint: string,
  durationSec: number
): boolean {
  const wsKey = String(workspaceId ?? '').trim()
  const fp = typeof fileFingerprint === 'string' ? fileFingerprint.trim() : ''
  if (!wsKey || !fp || !Number.isFinite(durationSec) || durationSec <= 0) {
    return false
  }
  const runtime = getRegisteredAvEnhanceRuntime()
  if (!runtime) {
    return false
  }
  try {
    runtime.dao.enqueueVideoForEnhancement(wsKey, fp, durationSec)
    return true
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[AvEnhanceBackfill] 增量入队失败，已跳过 (workspace=${wsKey}, fp=${fp}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return false
  }
}

function parseMetadataPayload(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  if (typeof raw === 'object' && !(raw instanceof Uint8Array) && !Buffer.isBuffer(raw)) {
    return raw as Record<string, unknown>
  }
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    if (buf.length === 0) return null
    // 优先走统一无损解压器（兼容 0x00 RAW UTF-8 / 0x01 Zlib Deflate 1 字节魔数头与明文回退）
    const decoded = decompressJson<Record<string, unknown>>(buf)
    if (decoded && typeof decoded === 'object') {
      return decoded
    }
    // 兜底：无魔数头的裸 zlib 负载
    try {
      const inflated = zlib.inflateSync(buf).toString('utf8')
      const parsed = JSON.parse(inflated)
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
    } catch {
      return null
    }
    return null
  }
  if (typeof raw === 'string') {
    const decoded = decompressJson<Record<string, unknown>>(raw)
    if (decoded && typeof decoded === 'object') {
      return decoded
    }
  }
  return null
}

function extractVideoDurationSecFromRow(row: { exif?: unknown; meta?: unknown }): number {
  const exifObj = parseMetadataPayload(row.exif)
  if (exifObj) {
    const d = resolveVideoDurationSec(exifObj)
    if (Number.isFinite(d) && d > 0) return d
  }
  const metaObj = parseMetadataPayload(row.meta)
  if (metaObj) {
    const d = resolveVideoDurationSec(metaObj)
    if (Number.isFinite(d) && d > 0) return d
  }
  return 0
}

export interface BackfillWorkspaceVideosOptions {
  batchSize?: number
  leaseMs?: number
  ttlMs?: number
  nowFn?: () => number
  /** 为 true 时等待全部批次完成（常用于单测）；默认 false 仅同步完成首批后后台 setImmediate 续补 */
  awaitFullCompletion?: boolean
  /** 单测专用钩子：每批提交前触发，用于确定性模拟租约过期与接管 */
  onBeforeBatchCommit?: (batchIndex: number, leaseToken: number) => Promise<void> | void
}

export interface BackfillWorkspaceVideosResult {
  skipped: 'none' | 'in_flight' | 'ttl'
  leaseToken: number
  firstBatchEnqueued: number
  totalEnqueued: number
  batchesExecuted: number
  remainingScheduled: boolean
  abortedByLeaseLoss: boolean
}

function isLeaseOwner(wsKey: string, leaseToken: number): boolean {
  return inFlightLeases.get(wsKey)?.leaseToken === leaseToken
}

function releaseLeaseIfOwner(
  wsKey: string,
  leaseToken: number,
  markCompleted: boolean,
  nowMs: number
): void {
  if (!isLeaseOwner(wsKey, leaseToken)) {
    return
  }
  inFlightLeases.delete(wsKey)
  if (markCompleted) {
    lastCompletedAt.set(wsKey, nowMs)
  }
}

/**
 * 存量视频两步有界游标懒回填：
 * - 步骤 1：`wf.id > ? ORDER BY wf.id ASC LIMIT batchSize` 拉取有效视频指纹与元数据；
 * - 步骤 2：在批内查 `video_av_enhancements (workspace_id = String(workspaceId), seg_index = 0)` 剔除已入队项，
 *   并在单短事务内幂等批量写入 `enqueueVideoForEnhancement`；
 * - 批间 `setImmediate` 让出事件循环；每次提交与释锁前严格核对 `leaseToken` 围栏。
 */
export async function backfillWorkspaceVideosForAvEnhance(
  db: Database,
  dao: VideoAvEnhancementDao,
  workspaceId: string | number,
  options: BackfillWorkspaceVideosOptions = {}
): Promise<BackfillWorkspaceVideosResult> {
  const wsKey = String(workspaceId ?? '').trim()
  if (!wsKey) {
    return {
      skipped: 'ttl',
      leaseToken: 0,
      firstBatchEnqueued: 0,
      totalEnqueued: 0,
      batchesExecuted: 0,
      remainingScheduled: false,
      abortedByLeaseLoss: false
    }
  }

  const batchSize = Math.max(
    1,
    Math.min(500, Math.floor(options.batchSize ?? DEFAULT_BACKFILL_BATCH_SIZE))
  )
  const leaseMs = Math.max(1, options.leaseMs ?? DEFAULT_BACKFILL_LEASE_MS)
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_BACKFILL_TTL_MS)
  const nowFn = options.nowFn ?? Date.now
  const now = nowFn()

  const lastDone = lastCompletedAt.get(wsKey)
  if (lastDone !== undefined && now - lastDone < ttlMs) {
    return {
      skipped: 'ttl',
      leaseToken: 0,
      firstBatchEnqueued: 0,
      totalEnqueued: 0,
      batchesExecuted: 0,
      remainingScheduled: false,
      abortedByLeaseLoss: false
    }
  }

  const activeLease = inFlightLeases.get(wsKey)
  if (activeLease && activeLease.expiresAt > now) {
    return {
      skipped: 'in_flight',
      leaseToken: 0,
      firstBatchEnqueued: 0,
      totalEnqueued: 0,
      batchesExecuted: 0,
      remainingScheduled: false,
      abortedByLeaseLoss: false
    }
  }

  const leaseToken = monotonicLeaseSeq++ // gitleaks:allow
  inFlightLeases.set(wsKey, { leaseToken, expiresAt: now + leaseMs })

  // workspace_files.workspace_id 在 DDL 中为 INTEGER；数值字符串按数字绑定以稳定命中 idx_workspace_files_workspace_id
  const wfWorkspaceBind = /^\d+$/.test(wsKey) ? Number(wsKey) : wsKey

  let cursorId = 0
  let totalEnqueued = 0
  let batchesExecuted = 0
  let abortedByLeaseLoss = false

  try {
    const step1Stmt = db.prepare(
      `SELECT wf.id AS wf_id, wf.file_fingerprint AS file_fingerprint, fc.exif AS exif, fc.meta AS meta
       FROM workspace_files wf
       JOIN files f ON f.file_fingerprint = wf.file_fingerprint
       LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
       WHERE wf.workspace_id = ?
         AND wf.id > ?
         AND wf.file_fingerprint IS NOT NULL
         AND wf.file_fingerprint <> ''
         AND (
           LOWER(TRIM(f.file_group)) = 'video'
           OR (
             LTRIM(f.file_group) LIKE '{%'
             AND CASE
               WHEN json_valid(f.file_group) = 1
                 THEN LOWER(TRIM(CAST(json_extract(f.file_group, '$.group') AS TEXT)))
             END = 'video'
           )
         )
       ORDER BY wf.id ASC
       LIMIT ?`
    )

    const runSingleBatch = async (
      batchIndex: number
    ): Promise<{ hasMore: boolean; enqueued: number }> => {
      const rows = step1Stmt.all(wfWorkspaceBind, cursorId, batchSize) as Array<{
        wf_id: number
        file_fingerprint: string
        exif: unknown
        meta: unknown
      }>

      if (rows.length === 0) {
        return { hasMore: false, enqueued: 0 }
      }

      cursorId = rows[rows.length - 1].wf_id

      // 同批内去重（同工作区下可能有多份副本指向同一 file_fingerprint）
      const candidateByFp = new Map<string, number>()
      for (const row of rows) {
        const fp = row.file_fingerprint?.trim()
        if (!fp || candidateByFp.has(fp)) continue
        const durationSec = extractVideoDurationSecFromRow(row)
        if (Number.isFinite(durationSec) && durationSec > 0) {
          candidateByFp.set(fp, durationSec)
        }
      }

      let enqueuedThisBatch = 0
      if (candidateByFp.size > 0) {
        const fps = Array.from(candidateByFp.keys())
        const placeholders = fps.map(() => '?').join(',')
        const existingRows = db
          .prepare(
            `SELECT file_fingerprint FROM video_av_enhancements
           WHERE workspace_id = ? AND seg_index = 0 AND file_fingerprint IN (${placeholders})`
          )
          .all(wsKey, ...fps) as Array<{ file_fingerprint: string }>
        const existingSet = new Set(existingRows.map(r => r.file_fingerprint))

        const toInsert: Array<{ fp: string; durationSec: number }> = []
        for (const [fp, durationSec] of candidateByFp) {
          if (!existingSet.has(fp)) {
            toInsert.push({ fp, durationSec })
          }
        }

        if (options.onBeforeBatchCommit) {
          await options.onBeforeBatchCommit(batchIndex, leaseToken)
        }

        // 围栏校验：提交前确认 leaseToken 仍为当前持有者，失配即退
        if (!isLeaseOwner(wsKey, leaseToken)) {
          abortedByLeaseLoss = true
          return { hasMore: false, enqueued: 0 }
        }

        if (toInsert.length > 0) {
          const commitBatch = db.transaction(
            (items: Array<{ fp: string; durationSec: number }>) => {
              for (const item of items) {
                dao.enqueueVideoForEnhancement(wsKey, item.fp, item.durationSec)
              }
            }
          )
          commitBatch(toInsert)
          enqueuedThisBatch = toInsert.length
        }
      } else if (options.onBeforeBatchCommit) {
        await options.onBeforeBatchCommit(batchIndex, leaseToken)
        if (!isLeaseOwner(wsKey, leaseToken)) {
          abortedByLeaseLoss = true
          return { hasMore: false, enqueued: 0 }
        }
      }

      batchesExecuted += 1
      totalEnqueued += enqueuedThisBatch
      return { hasMore: rows.length >= batchSize, enqueued: enqueuedThisBatch }
    }

    const first = await runSingleBatch(0)
    const firstBatchEnqueued = first.enqueued

    if (abortedByLeaseLoss) {
      return {
        skipped: 'none',
        leaseToken,
        firstBatchEnqueued,
        totalEnqueued,
        batchesExecuted,
        remainingScheduled: false,
        abortedByLeaseLoss: true
      }
    }

    if (!first.hasMore) {
      releaseLeaseIfOwner(wsKey, leaseToken, true, nowFn())
      return {
        skipped: 'none',
        leaseToken,
        firstBatchEnqueued,
        totalEnqueued,
        batchesExecuted,
        remainingScheduled: false,
        abortedByLeaseLoss: false
      }
    }

    const drainRemaining = async (): Promise<void> => {
      let batchIndex = 1
      try {
        while (true) {
          await new Promise<void>(resolve => setImmediate(resolve))
          if (!isLeaseOwner(wsKey, leaseToken)) {
            abortedByLeaseLoss = true
            return
          }
          const next = await runSingleBatch(batchIndex++)
          if (abortedByLeaseLoss) {
            return
          }
          if (!next.hasMore) {
            releaseLeaseIfOwner(wsKey, leaseToken, true, nowFn())
            return
          }
        }
      } catch (err) {
        logger.warn(
          LogCategory.AI_SERVICE,
          `[AvEnhanceBackfill] 存量视频后台续补异常 (workspace=${wsKey}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        releaseLeaseIfOwner(wsKey, leaseToken, false, nowFn())
      }
    }

    if (options.awaitFullCompletion) {
      await drainRemaining()
      return {
        skipped: 'none',
        leaseToken,
        firstBatchEnqueued,
        totalEnqueued,
        batchesExecuted,
        remainingScheduled: false,
        abortedByLeaseLoss
      }
    }

    // 异步续补剩余批次（不阻塞首屏 IPC 返回）
    void drainRemaining()
    return {
      skipped: 'none',
      leaseToken,
      firstBatchEnqueued,
      totalEnqueued,
      batchesExecuted,
      remainingScheduled: true,
      abortedByLeaseLoss: false
    }
  } catch (err) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[AvEnhanceBackfill] 存量视频回填首批异常 (workspace=${wsKey}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    releaseLeaseIfOwner(wsKey, leaseToken, false, nowFn())
    return {
      skipped: 'none',
      leaseToken,
      firstBatchEnqueued: 0,
      totalEnqueued,
      batchesExecuted,
      remainingScheduled: false,
      abortedByLeaseLoss
    }
  }
}
