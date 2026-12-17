import * as fs from 'fs'
import * as path from 'path'
import { databaseService } from '../database/database-service'
import {
  hasPendingDirtyExitCheck,
  wasDirtyExitDetectedThisSession
} from '../database/dirty-exit-sentinel'
import { sampleBodyColumnsForFts } from '../database/fts-projection'
import type { DecodedBodyFtsEntry } from '../database/dao/file-dao/shared'
import { decompressTextAsync } from '../../utils/text-compressor'
import { yieldToEventLoop } from '../../utils/yield-to-event-loop'
import { logger, LogCategory } from '@firefly/shared'

export const FTS_SYNC_DELAY_MS = 2_000
export const FTS_SYNC_MAX_WAIT_MS = 10_000
export const FTS_SYNC_CHUNK_SIZE = 6
export const FTS_SYNC_MAX_SAMPLED_CHARS = 128 * 1024
export const FTS_SYNC_LARGE_BLOB_BYTES = 2 * 1024 * 1024
export const FTS_SYNC_CLOSE_BUDGET_MS = 1_500
export const FTS_SYNC_SWITCH_BUDGET_MS = 100
export const FTS_SYNC_RECONCILE_DELAY_MS = 15_000
export const FTS_SYNC_RECONCILE_LOW_WATERMARK = 12

const QUARANTINE_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000] as const
const QUARANTINE_WARN_THROTTLE_MS = 30_000

export interface FtsSyncTestHooks {
  afterDecode?: (ctx: {
    fingerprints: string[]
    decoded: DecodedBodyFtsEntry[]
    flushEpoch: number
    dbEpoch: number
  }) => void | Promise<void>
  onBatchWritten?: (ctx: { entries: DecodedBodyFtsEntry[]; totalSampledChars: number }) => void
}

export interface FlushFtsSyncOptions {
  budgetMs?: number
  reason?: 'close' | 'switch' | 'checkpoint' | 'manual' | 'reset'
}

export interface FlushFtsSyncResult {
  truncated: boolean
  remainingCount: number
}

const pendingTagFingerprints = new Set<string>()
const pendingBodyFingerprints = new Map<string, number>()
const inFlightBodyFingerprints = new Set<string>()
const deadLetterBodyFingerprints = new Set<string>()

let bodyQueueDbEpoch: number | null = null
let ftsFlushEpoch = 0
let activeFlushPromise: Promise<void> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null
let quarantineRetryTimer: ReturnType<typeof setTimeout> | null = null
let reconcileTimer: ReturnType<typeof setTimeout> | null = null
let quarantineBackoffIndex = 0
let lastQuarantineWarnAt = 0
let lastTruncationPending = false
let ftsSyncTestHooks: FtsSyncTestHooks | null = null

export function setFtsSyncTestHooks(hooks: FtsSyncTestHooks | null): void {
  ftsSyncTestHooks = hooks
}

export function getBodyFtsSidecarPath(dbPath: string): string {
  return `${dbPath}.fts-pending.json`
}

export function hasPendingBodyFtsTruncation(): boolean {
  return lastTruncationPending
}

export function getPendingFtsSyncCount(): number {
  return pendingTagFingerprints.size + pendingBodyFingerprints.size
}

export function getPendingBodyFtsSyncCount(): number {
  return pendingBodyFingerprints.size
}

export function getInFlightBodyFtsSyncCount(): number {
  return inFlightBodyFingerprints.size
}

export function getDeadLetterBodyFtsCount(): number {
  return deadLetterBodyFingerprints.size
}

export function isDeadLetterBodyFingerprint(fingerprint: string): boolean {
  return deadLetterBodyFingerprints.has(fingerprint)
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof (timer as any).unref === 'function') {
    ;(timer as any).unref()
  }
}

function clearFlushTimers(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (maxWaitTimer !== null) {
    clearTimeout(maxWaitTimer)
    maxWaitTimer = null
  }
}

function clearQuarantineRetryTimer(): void {
  if (quarantineRetryTimer !== null) {
    clearTimeout(quarantineRetryTimer)
    quarantineRetryTimer = null
  }
}

function getOldestPendingBodyTimestamp(): number | null {
  let oldest: number | null = null
  for (const ts of pendingBodyFingerprints.values()) {
    if (oldest === null || ts < oldest) {
      oldest = ts
    }
  }
  return oldest
}

function armFlushTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void flushFtsSyncAsync()
  }, FTS_SYNC_DELAY_MS)
  unrefTimer(debounceTimer)

  if (maxWaitTimer === null) {
    const oldest = getOldestPendingBodyTimestamp()
    const elapsed = oldest === null ? 0 : Math.max(0, Date.now() - oldest)
    const remainingWait = Math.max(0, FTS_SYNC_MAX_WAIT_MS - elapsed)
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = null
      void flushFtsSyncAsync()
    }, remainingWait)
    unrefTimer(maxWaitTimer)
  }
}

function scheduleQuarantineRetry(): void {
  const now = Date.now()
  if (now - lastQuarantineWarnAt >= QUARANTINE_WARN_THROTTLE_MS) {
    lastQuarantineWarnAt = now
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 数据库处于只读隔离模式，冷正文 FTS 批量写暂缓并指数退避重试',
      {
        pendingCount: pendingBodyFingerprints.size,
        backoffMs: QUARANTINE_BACKOFF_STEPS_MS[quarantineBackoffIndex]
      }
    )
  }

  if (quarantineRetryTimer !== null) return
  const delayMs = QUARANTINE_BACKOFF_STEPS_MS[quarantineBackoffIndex]
  quarantineBackoffIndex = Math.min(
    quarantineBackoffIndex + 1,
    QUARANTINE_BACKOFF_STEPS_MS.length - 1
  )
  quarantineRetryTimer = setTimeout(() => {
    quarantineRetryTimer = null
    if (pendingBodyFingerprints.size > 0 || pendingTagFingerprints.size > 0) {
      armFlushTimer()
      void flushFtsSyncAsync()
    }
  }, delayMs)
  unrefTimer(quarantineRetryTimer)
}

function drainPendingTagsSync(): void {
  if (pendingTagFingerprints.size === 0) return
  if (
    typeof (databaseService as any).isDatabaseQuarantined === 'function' &&
    (databaseService as any).isDatabaseQuarantined()
  ) {
    return
  }
  const batch = Array.from(pendingTagFingerprints)
  pendingTagFingerprints.clear()
  try {
    databaseService.syncFTSTagsBatch(batch)
  } catch (err) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 批量同步 FTS 标签失败:', err)
  }
}

function writeSidecarAtomic(dbPath: string, fingerprints: string[]): void {
  if (!dbPath || dbPath === ':memory:' || fingerprints.length === 0) return
  const sidecarPath = getBodyFtsSidecarPath(dbPath)
  const tmpPath = `${sidecarPath}.tmp.${process.pid}.${Date.now()}`
  const merged = new Set<string>(fingerprints)

  try {
    if (fs.existsSync(sidecarPath)) {
      const raw = fs.readFileSync(sidecarPath, 'utf8')
      const parsed = JSON.parse(raw) as { fingerprints?: unknown }
      if (Array.isArray(parsed?.fingerprints)) {
        for (const fp of parsed.fingerprints) {
          if (typeof fp === 'string' && fp.length > 0) {
            merged.add(fp)
          }
        }
      }
    }
  } catch {
    // 旧侧车损坏时以最新待刷集合覆盖
  }

  const payload = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    fingerprints: Array.from(merged)
  })

  try {
    const dir = path.dirname(sidecarPath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    fs.writeFileSync(tmpPath, payload, 'utf8')
    fs.renameSync(tmpPath, sidecarPath)
  } catch (err) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 原子写入冷正文 FTS 侧车失败:', {
      sidecarPath,
      error: err
    })
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore
    }
  }
}

function removeSidecarBestEffort(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return
  const sidecarPath = getBodyFtsSidecarPath(dbPath)
  try {
    if (fs.existsSync(sidecarPath)) {
      fs.unlinkSync(sidecarPath)
    }
  } catch {
    // ignore
  }
}

/**
 * 窗口聚合批量去抖同步 FTS 标签，将短时间内同一批文件的重复同步去重合并为单次事务。
 */
export function queueFtsSync(fingerprint: string): void {
  if (!fingerprint) return
  pendingTagFingerprints.add(fingerprint)
  armFlushTimer()
}

/**
 * 将冷正文 FTS 脏指纹入队：
 * - 入口先清除 deadLetter（允许重新分析修复坏 BLOB 后重新索引）；
 * - 永不对 inFlight 去重（确保并发 v2 写入不会被正在解压的 v1 吞并）；
 * - dbEpoch 切换时清理旧代际待刷状态。
 */
export function queueBodyFtsSync(fingerprint: string, dbEpoch?: number): void {
  if (!fingerprint) return

  if (dbEpoch !== undefined) {
    const currentDbEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : undefined
    if (
      dbEpoch < (bodyQueueDbEpoch ?? 0) ||
      (currentDbEpoch !== undefined && dbEpoch !== currentDbEpoch)
    ) {
      return
    }
    if (bodyQueueDbEpoch !== null && dbEpoch > bodyQueueDbEpoch) {
      pendingBodyFingerprints.clear()
      inFlightBodyFingerprints.clear()
      deadLetterBodyFingerprints.clear()
      quarantineBackoffIndex = 0
    }
    bodyQueueDbEpoch = dbEpoch
  }

  deadLetterBodyFingerprints.delete(fingerprint)

  if (!pendingBodyFingerprints.has(fingerprint)) {
    pendingBodyFingerprints.set(fingerprint, Date.now())
  }
  armFlushTimer()
}

function selectNextBodyBatch(dbEpoch: number): Array<{ fp: string; enqueuedAt: number }> {
  const candidates: Array<{ fp: string; enqueuedAt: number }> = []
  for (const [fp, enqueuedAt] of pendingBodyFingerprints.entries()) {
    candidates.push({ fp, enqueuedAt })
    if (candidates.length >= FTS_SYNC_CHUNK_SIZE) break
  }
  if (candidates.length <= 1) return candidates

  const getSizes = (databaseService as any).getCompressedBodySizes
  if (typeof getSizes !== 'function') return candidates

  const sizes = getSizes.call(
    databaseService,
    candidates.map(c => c.fp),
    dbEpoch
  ) as Array<{ fileFingerprint: string; totalBytes: number }>
  const sizeMap = new Map(sizes.map(s => [s.fileFingerprint, s.totalBytes]))

  const firstBytes = sizeMap.get(candidates[0].fp) ?? 0
  if (firstBytes > FTS_SYNC_LARGE_BLOB_BYTES) {
    return [candidates[0]]
  }

  const normalBatch: Array<{ fp: string; enqueuedAt: number }> = []
  for (const item of candidates) {
    const bytes = sizeMap.get(item.fp) ?? 0
    if (bytes > FTS_SYNC_LARGE_BLOB_BYTES) {
      // 超大压缩 BLOB 留到下一轮单篇独占读，防止批量同步 memcpy 尖峰
      break
    }
    normalBatch.push(item)
  }
  return normalBatch.length > 0 ? normalBatch : [candidates[0]]
}

function sliceBySampledChars(
  entries: Array<{ entry: DecodedBodyFtsEntry; sampledChars: number }>
): Array<{ entries: DecodedBodyFtsEntry[]; totalSampledChars: number }> {
  const batches: Array<{ entries: DecodedBodyFtsEntry[]; totalSampledChars: number }> = []
  let currentEntries: DecodedBodyFtsEntry[] = []
  let currentChars = 0

  for (const item of entries) {
    if (
      currentEntries.length > 0 &&
      currentChars + item.sampledChars > FTS_SYNC_MAX_SAMPLED_CHARS
    ) {
      batches.push({ entries: currentEntries, totalSampledChars: currentChars })
      currentEntries = []
      currentChars = 0
    }
    currentEntries.push(item.entry)
    currentChars += item.sampledChars
  }
  if (currentEntries.length > 0) {
    batches.push({ entries: currentEntries, totalSampledChars: currentChars })
  }
  return batches
}

/**
 * 全局单飞异步刷新循环：
 * 1) 首次 await 前同步刷盘热标签批次（兼容既有同步计时器契约）；
 * 2) 冷正文按 <= 6 条（>2MB BLOB 单篇独占）读取 → 事务外异步解压 → 采样 → 按 <= 128K 字符切短事务写入；
 * 3) 写前复检双代际 (ftsFlushEpoch + dbEpoch) 与 quarantine；
 * 4) 坏 BLOB 入死信不回插；quarantine 回插 + 30s 限频告警 + 指数退避。
 */
export function flushFtsSyncAsync(): Promise<void> {
  clearFlushTimers()
  // 保持与既有 fts-sync-hooks.test.ts 同步计时器语义完全兼容：首个 await 前完成热标签同步刷盘
  drainPendingTagsSync()

  if (activeFlushPromise) {
    return activeFlushPromise
  }
  if (pendingBodyFingerprints.size === 0) {
    return Promise.resolve()
  }

  let myPromise: Promise<void>
  const run = async (): Promise<void> => {
    const myFlushEpoch = ftsFlushEpoch
    const myDbEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : 0

    let quarantinedAbort = false

    try {
      while (pendingBodyFingerprints.size > 0) {
        if (ftsFlushEpoch !== myFlushEpoch) {
          break
        }
        const currentDbEpoch =
          typeof (databaseService as any).getDbEpoch === 'function'
            ? (databaseService as any).getDbEpoch()
            : myDbEpoch
        if (currentDbEpoch !== myDbEpoch) {
          break
        }
        if (
          typeof (databaseService as any).isDatabaseQuarantined === 'function' &&
          (databaseService as any).isDatabaseQuarantined()
        ) {
          quarantinedAbort = true
          scheduleQuarantineRetry()
          break
        }

        const batchItems = selectNextBodyBatch(myDbEpoch)
        const batchFps = batchItems.map(item => item.fp)
        const enqueuedAtMap = new Map(batchItems.map(item => [item.fp, item.enqueuedAt]))

        for (const fp of batchFps) {
          pendingBodyFingerprints.delete(fp)
          inFlightBodyFingerprints.add(fp)
        }

        try {
          const readRows = (databaseService as any).readCompressedBodyRows
          if (typeof readRows !== 'function') {
            break
          }
          const rows = readRows.call(databaseService, batchFps, myDbEpoch) as Array<{
            fileId: number
            fileFingerprint: string
            content: Buffer | string | null
            multimodalContent: Buffer | string | null
            ocr: Buffer | string | null
            lrc: Buffer | string | null
            asr: Buffer | string | null
          }>

          if (rows.length === 0) {
            continue
          }

          const decodeSettled = await Promise.allSettled(
            rows.map(async row => {
              const [content, multimodalContent, ocr, lrc, asr] = await Promise.all([
                decompressTextAsync(row.content as any, { strict: true }),
                decompressTextAsync(row.multimodalContent as any, { strict: true }),
                decompressTextAsync(row.ocr as any, { strict: true }),
                decompressTextAsync(row.lrc as any, { strict: true }),
                decompressTextAsync(row.asr as any, { strict: true })
              ])
              const sampled = sampleBodyColumnsForFts({
                content: content ?? '',
                multimodalContent: multimodalContent ?? '',
                ocr: ocr ?? '',
                lrc: lrc ?? '',
                asr: asr ?? ''
              })
              const sampledChars =
                sampled.content.length +
                sampled.multimodal_content.length +
                sampled.ocr.length +
                sampled.lrc.length +
                sampled.asr.length

              const entry: DecodedBodyFtsEntry = {
                fileId: row.fileId,
                fileFingerprint: row.fileFingerprint,
                content: sampled.content,
                multimodalContent: sampled.multimodal_content,
                ocr: sampled.ocr,
                lrc: sampled.lrc,
                asr: sampled.asr
              }
              return { entry, sampledChars }
            })
          )

          const decodedList: Array<{ entry: DecodedBodyFtsEntry; sampledChars: number }> = []
          for (let i = 0; i < decodeSettled.length; i++) {
            const res = decodeSettled[i]
            const row = rows[i]
            if (res.status === 'fulfilled') {
              decodedList.push(res.value)
            } else {
              deadLetterBodyFingerprints.add(row.fileFingerprint)
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                '[分析队列] 冷正文 BLOB 解压失败，已隔离至死信集合（不再回插）:',
                {
                  fingerprint: row.fileFingerprint,
                  error: res.reason
                }
              )
            }
          }

          if (ftsSyncTestHooks?.afterDecode) {
            await ftsSyncTestHooks.afterDecode({
              fingerprints: batchFps,
              decoded: decodedList.map(d => d.entry),
              flushEpoch: myFlushEpoch,
              dbEpoch: myDbEpoch
            })
          }

          // 写前双代际复检：若期间发生同步排空或切库/关库，直接丢弃陈旧解压结果
          const epochAfterDecode =
            typeof (databaseService as any).getDbEpoch === 'function'
              ? (databaseService as any).getDbEpoch()
              : myDbEpoch
          if (ftsFlushEpoch !== myFlushEpoch || epochAfterDecode !== myDbEpoch) {
            break
          }

          if (decodedList.length === 0) {
            continue
          }

          const txSlices = sliceBySampledChars(decodedList)
          let sliceAborted = false

          for (let sIdx = 0; sIdx < txSlices.length; sIdx++) {
            const slice = txSlices[sIdx]
            const preWriteEpoch =
              typeof (databaseService as any).getDbEpoch === 'function'
                ? (databaseService as any).getDbEpoch()
                : myDbEpoch
            if (ftsFlushEpoch !== myFlushEpoch || preWriteEpoch !== myDbEpoch) {
              sliceAborted = true
              break
            }

            const writeResult = databaseService.syncBodyFtsBatch(slice.entries, myDbEpoch)
            if (writeResult.abortedReason === 'quarantined') {
              // 仅在 dbEpoch 与 ftsFlushEpoch 一致时回插未写入条目
              const postQuarantineEpoch =
                typeof (databaseService as any).getDbEpoch === 'function'
                  ? (databaseService as any).getDbEpoch()
                  : myDbEpoch
              if (ftsFlushEpoch === myFlushEpoch && postQuarantineEpoch === myDbEpoch) {
                for (let remIdx = sIdx; remIdx < txSlices.length; remIdx++) {
                  for (const entry of txSlices[remIdx].entries) {
                    if (!pendingBodyFingerprints.has(entry.fileFingerprint)) {
                      pendingBodyFingerprints.set(
                        entry.fileFingerprint,
                        enqueuedAtMap.get(entry.fileFingerprint) ?? Date.now()
                      )
                    }
                  }
                }
              }
              quarantinedAbort = true
              scheduleQuarantineRetry()
              sliceAborted = true
              break
            }
            if (
              writeResult.abortedReason === 'epoch_mismatch' ||
              writeResult.abortedReason === 'db_closed'
            ) {
              sliceAborted = true
              break
            }

            quarantineBackoffIndex = 0
            ftsSyncTestHooks?.onBatchWritten?.({
              entries: slice.entries,
              totalSampledChars: slice.totalSampledChars
            })

            if (sIdx + 1 < txSlices.length) {
              await yieldToEventLoop()
            }
          }

          if (sliceAborted) {
            break
          }

          if (pendingBodyFingerprints.size > 0) {
            await yieldToEventLoop()
          }
        } finally {
          for (const fp of batchFps) {
            inFlightBodyFingerprints.delete(fp)
          }
        }
      }
    } finally {
      if (activeFlushPromise === myPromise) {
        activeFlushPromise = null
      }

      const currentDbEpoch =
        typeof (databaseService as any).getDbEpoch === 'function'
          ? (databaseService as any).getDbEpoch()
          : myDbEpoch
      const isSameEpoch = ftsFlushEpoch === myFlushEpoch && currentDbEpoch === myDbEpoch

      if (
        !quarantinedAbort &&
        isSameEpoch &&
        pendingBodyFingerprints.size === 0 &&
        pendingTagFingerprints.size === 0
      ) {
        if (typeof (databaseService as any).recordBodyFtsCleanFlushAt === 'function') {
          ;(databaseService as any).recordBodyFtsCleanFlushAt(new Date().toISOString())
        }
      } else if (
        !quarantinedAbort &&
        (pendingBodyFingerprints.size > 0 || pendingTagFingerprints.size > 0)
      ) {
        // 防单飞吞并：若等待期间有新入队且最老待刷年龄已达 maxWait，立即续跑；否则重挂定时器
        const oldest = getOldestPendingBodyTimestamp()
        if (oldest !== null && Date.now() - oldest >= FTS_SYNC_MAX_WAIT_MS) {
          void flushFtsSyncAsync()
        } else {
          armFlushTimer()
        }
      }
    }
  }

  myPromise = run().finally(() => {
    if (activeFlushPromise === myPromise) {
      activeFlushPromise = null
    }
  })
  activeFlushPromise = myPromise
  return myPromise
}

/**
 * 全量重置分析数据时调用：使所有在途异步解压/写批失活，清空内存队列与旧侧车。
 */
export function resetBodyFtsState(): void {
  clearFlushTimers()
  clearQuarantineRetryTimer()
  cancelScheduledBodyFtsReconcile()
  ftsFlushEpoch += 1
  pendingTagFingerprints.clear()
  pendingBodyFingerprints.clear()
  inFlightBodyFingerprints.clear()
  deadLetterBodyFingerprints.clear()
  quarantineBackoffIndex = 0
  lastTruncationPending = false
  const dbPath =
    typeof (databaseService as any).getDbPath === 'function'
      ? (databaseService as any).getDbPath()
      : ''
  removeSidecarBestEffort(dbPath)
}

/**
 * 同步排空入口（保留同步导出，供退出/切区/测试直接调用）：
 * 顺序：ftsFlushEpoch++ → 立即合并 pending ∪ inFlight 快照 → 用旧连接有界同步排空（绝不等待异步 Promise）
 * → 清空 pending 与 inFlight → 若截断则原子写 <dbPath>.fts-pending.json。
 */
export function flushFtsSync(options?: FlushFtsSyncOptions): FlushFtsSyncResult {
  if (options?.reason === 'reset') {
    resetBodyFtsState()
    return { truncated: false, remainingCount: 0 }
  }

  clearFlushTimers()
  clearQuarantineRetryTimer()

  // 先自增 ftsFlushEpoch，使所有悬挂的异步解压任务恢复后自动丢弃陈旧写
  ftsFlushEpoch += 1

  drainPendingTagsSync()

  const merged = new Set<string>()
  for (const fp of pendingBodyFingerprints.keys()) {
    merged.add(fp)
  }
  for (const fp of inFlightBodyFingerprints) {
    merged.add(fp)
  }
  pendingBodyFingerprints.clear()
  inFlightBodyFingerprints.clear()

  if (merged.size === 0) {
    // 退出链路可能依次触发 checkpointBeforeClose → close 两次 flushFtsSync：
    // 若首次调用已发生截断并落盘侧车，二次空队列调用绝不能覆写 lastTruncationPending，
    // 否则 quit-coordinator 会误删 .session.alive.checking 哨兵。
    return { truncated: lastTruncationPending, remainingCount: 0 }
  }

  const budgetMs =
    options?.budgetMs !== undefined
      ? options.budgetMs
      : options?.reason === 'switch'
        ? FTS_SYNC_SWITCH_BUDGET_MS
        : FTS_SYNC_CLOSE_BUDGET_MS

  const snapshot = Array.from(merged)
  const dbPath =
    typeof (databaseService as any).getDbPath === 'function'
      ? (databaseService as any).getDbPath()
      : ''
  const hasExistingSidecar = Boolean(
    dbPath && dbPath !== ':memory:' && fs.existsSync(getBodyFtsSidecarPath(dbPath))
  )

  const syncDrain = (databaseService as any).syncBodyFtsSyncByFingerprints
  if (typeof syncDrain !== 'function') {
    lastTruncationPending = hasExistingSidecar
    return { truncated: hasExistingSidecar, remainingCount: 0 }
  }

  const { remaining, failed } = syncDrain.call(databaseService, snapshot, budgetMs) as {
    processed: string[]
    remaining: string[]
    failed: string[]
  }

  for (const fp of failed) {
    deadLetterBodyFingerprints.add(fp)
  }

  if (remaining.length > 0) {
    lastTruncationPending = true
    writeSidecarAtomic(dbPath, remaining)
    return { truncated: true, remainingCount: remaining.length }
  }

  // P0-1：严禁在排空内存快照后删除磁盘上已有的旧侧车；若早期截断已落盘侧车，
  // 必须保留 lastTruncationPending = true 且不推进 lastCleanFlushAt，交由下次打开/对账的轨道 A 消费清理。
  if (hasExistingSidecar) {
    lastTruncationPending = true
    return { truncated: true, remainingCount: 0 }
  }

  lastTruncationPending = false
  if (typeof (databaseService as any).recordBodyFtsCleanFlushAt === 'function') {
    ;(databaseService as any).recordBodyFtsCleanFlushAt(new Date().toISOString())
  }
  return { truncated: false, remainingCount: 0 }
}

/**
 * 取消已调度的 15s 延迟双轨自愈定时器。
 */
export function cancelScheduledBodyFtsReconcile(): void {
  if (reconcileTimer !== null) {
    clearTimeout(reconcileTimer)
    reconcileTimer = null
  }
}

/**
 * 启动/切回 15s 延迟双轨自愈调度。
 */
export function scheduleBodyFtsReconcile(delayMs = FTS_SYNC_RECONCILE_DELAY_MS): void {
  cancelScheduledBodyFtsReconcile()
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null
    void runBodyFtsReconcileNow()
  }, delayMs)
  unrefTimer(reconcileTimer)
}

/**
 * 执行双轨增量自愈（低水位空闲回灌，实时分析指纹优先）：
 * - 轨道 A：读取 <dbPath>.fts-pending.json（损坏 JSON 静默丢弃并降级轨道 B）；
 * - 轨道 B：仅查缺失 rowid ∪ workspace_files.last_analyzed_at >= lastCleanFlushAt，零全表解压扫描。
 */
export async function runBodyFtsReconcileNow(): Promise<{
  trackACount: number
  trackBCount: number
}> {
  const myDbEpoch =
    typeof (databaseService as any).getDbEpoch === 'function'
      ? (databaseService as any).getDbEpoch()
      : 0
  const dbPath =
    typeof (databaseService as any).getDbPath === 'function'
      ? (databaseService as any).getDbPath()
      : ''

  const trackAFps: string[] = []
  let hasValidSidecar = false
  let trackACorruptOrFallback = false

  if (dbPath && dbPath !== ':memory:') {
    const sidecarPath = getBodyFtsSidecarPath(dbPath)
    if (fs.existsSync(sidecarPath)) {
      try {
        const raw = fs.readFileSync(sidecarPath, 'utf8')
        const parsed = JSON.parse(raw) as { fingerprints?: unknown }
        if (!Array.isArray(parsed?.fingerprints)) {
          throw new Error('Invalid sidecar fingerprints payload')
        }
        for (const fp of parsed.fingerprints) {
          if (typeof fp === 'string' && fp.length > 0) {
            trackAFps.push(fp)
          }
        }
        hasValidSidecar = true
      } catch (err) {
        trackACorruptOrFallback = true
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] 冷正文 FTS 侧车 JSON 损坏，已静默丢弃并降级轨道 B 增量对账:',
          { sidecarPath, error: err }
        )
        removeSidecarBestEffort(dbPath)
      }
    }
  }

  let trackBFps: string[] = []
  const getLastCleanFlushAt = (databaseService as any).getBodyFtsLastCleanFlushAt
  const hasCleanFlushWatermark =
    typeof getLastCleanFlushAt === 'function'
      ? Boolean(getLastCleanFlushAt.call(databaseService))
      : true
  const shouldRunTrackB =
    hasPendingDirtyExitCheck() ||
    wasDirtyExitDetectedThisSession() ||
    trackACorruptOrFallback ||
    !hasCleanFlushWatermark
  const queryCandidates = (databaseService as any).queryBodyFtsReconcileCandidates
  if (shouldRunTrackB && typeof queryCandidates === 'function') {
    trackBFps = queryCandidates.call(databaseService) as string[]
  }

  const ordered = new Set<string>()
  for (const fp of trackAFps) ordered.add(fp)
  for (const fp of trackBFps) ordered.add(fp)

  const toFeed = Array.from(ordered)
  if (toFeed.length === 0) {
    if (hasValidSidecar) {
      const currentDbEpoch =
        typeof (databaseService as any).getDbEpoch === 'function'
          ? (databaseService as any).getDbEpoch()
          : myDbEpoch
      const isQuarantined =
        typeof (databaseService as any).isDatabaseQuarantined === 'function' &&
        (databaseService as any).isDatabaseQuarantined()
      if (currentDbEpoch === myDbEpoch && !isQuarantined) {
        removeSidecarBestEffort(dbPath)
        lastTruncationPending = false
      }
    }
    return { trackACount: trackAFps.length, trackBCount: trackBFps.length }
  }

  let abortedByEpoch = false
  // 低水位空闲回灌：避免与实时分析争抢队列
  for (let i = 0; i < toFeed.length; i += FTS_SYNC_CHUNK_SIZE) {
    const currentDbEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : myDbEpoch
    if (currentDbEpoch !== myDbEpoch) {
      abortedByEpoch = true
      break
    }

    let waitRounds = 0
    while (pendingBodyFingerprints.size >= FTS_SYNC_RECONCILE_LOW_WATERMARK && waitRounds < 20) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 25)
        unrefTimer(timer)
      })
      waitRounds += 1
      const epochDuringWait =
        typeof (databaseService as any).getDbEpoch === 'function'
          ? (databaseService as any).getDbEpoch()
          : myDbEpoch
      if (epochDuringWait !== myDbEpoch) {
        abortedByEpoch = true
        break
      }
    }
    if (abortedByEpoch) break

    const slice = toFeed.slice(i, i + FTS_SYNC_CHUNK_SIZE)
    for (const fp of slice) {
      queueBodyFtsSync(fp, myDbEpoch)
    }
    if (i + FTS_SYNC_CHUNK_SIZE < toFeed.length) {
      await yieldToEventLoop()
    }
  }

  if (hasValidSidecar && !abortedByEpoch) {
    const preFlushEpoch = ftsFlushEpoch
    await flushFtsSyncAsync()
    const postFlushEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : myDbEpoch
    const isQuarantined =
      typeof (databaseService as any).isDatabaseQuarantined === 'function' &&
      (databaseService as any).isDatabaseQuarantined()
    if (
      ftsFlushEpoch === preFlushEpoch &&
      !lastTruncationPending &&
      postFlushEpoch === myDbEpoch &&
      !isQuarantined &&
      pendingBodyFingerprints.size === 0 &&
      inFlightBodyFingerprints.size === 0
    ) {
      removeSidecarBestEffort(dbPath)
      lastTruncationPending = false
    }
  }

  if (trackACorruptOrFallback && trackAFps.length === 0 && trackBFps.length > 0) {
    logger.debug(LogCategory.ANALYSIS_QUEUE, '[分析队列] 轨道 B 增量自愈已回灌冷正文 FTS 候选', {
      count: trackBFps.length
    })
  }

  return { trackACount: trackAFps.length, trackBCount: trackBFps.length }
}

/** 仅限单测重置模块状态 */
export function resetFtsSyncStateForTest(): void {
  clearFlushTimers()
  clearQuarantineRetryTimer()
  cancelScheduledBodyFtsReconcile()
  pendingTagFingerprints.clear()
  pendingBodyFingerprints.clear()
  inFlightBodyFingerprints.clear()
  deadLetterBodyFingerprints.clear()
  bodyQueueDbEpoch = null
  ftsFlushEpoch = 0
  activeFlushPromise = null
  quarantineBackoffIndex = 0
  lastQuarantineWarnAt = 0
  lastTruncationPending = false
  ftsSyncTestHooks = null
}
