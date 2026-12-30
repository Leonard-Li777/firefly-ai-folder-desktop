import type Database from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'

export const DECISION_TRACE_VAULT_MAX_ENTRIES = 20_000 as const
export const DECISION_TRACE_VAULT_MAX_TOMBSTONES = 20_000 as const
export const DECISION_TRACE_VAULT_RELEASE_TTL_MS = 30 * 60 * 1000 // 30 minutes
export const DECISION_TRACE_VAULT_TOMBSTONE_TTL_MS = 30 * 60 * 1000

interface TombstoneRecord {
  expiresAtMs: number
  taskId?: string
  runSeq?: number
}

export interface DecisionTraceVaultKey {
  workspaceId: number | string
  vdirId: number
  fileId: number
}

export interface DecisionTraceVaultEntry {
  taskId: string
  runSeq: number
  recommendedFolder: string
  /** Opaque pre-trimmed serialized JSON string produced by Pro (<= 300B UTF-8). */
  serializedTrace: string
  pinned: boolean
  expiresAtMs: number | null
  insertedAtMs: number
}

export interface DecisionTraceVaultStats {
  totalEntries: number
  pinnedEntries: number
  tombstones: number
  droppedOnFull: number
}

export interface MergeTraceRowResult {
  status:
    | 'merged'
    | 'overridden'
    | 'skipped_invalid_meta'
    | 'skipped_invalid_trace'
    | 'skipped_mismatch_entry'
    | 'skipped_not_found'
  reason?: string
}

export function normalizeVaultFolderPath(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return ''
  const unified = rawPath.replace(/\\/g, '/').trim()
  const collapsed = unified.replace(/\/+/g, '/')
  if (collapsed === '/' || collapsed === '') return collapsed
  return collapsed.replace(/^\/+|\/+$/g, '')
}

function buildEntryKey(workspaceId: number | string, vdirId: number, fileId: number): string {
  return `${String(workspaceId)}::${vdirId}::${fileId}`
}

function buildTombstoneKey(workspaceId: number | string, fileId: number): string {
  return `${String(workspaceId)}::${fileId}`
}

/**
 * Open-Core 主进程有界 `RecentDecisionTraceVault`：
 * - 零 Pro 依赖，仅存储不透明的 `serializedTrace: string`；
 * - 硬容量上限 `maxEntries = 20_000`（含 `pinnedEntries`）；全钉住满载时降级丢弃 + warn；
 * - 任务存活期间钉住条目免于 LRU 驱逐；`releaseTask(taskId)` 后起算 30min TTL；
 * - `runSeq` 仅随 orchestrator 重新仲裁递增；
 * - 手动拖改通过 `tombstoneFile(workspaceId, fileId)` 逐出并写入 per-key 墓碑，
 *   绝不递增任务级 `runSeq`，不影响同任务兄弟文件 trace。
 */
export class RecentDecisionTraceVault {
  private readonly maxEntries: number
  private readonly maxTombstones: number
  private readonly releaseTtlMs: number
  private readonly tombstoneTtlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, DecisionTraceVaultEntry>()
  private readonly activeTasks = new Set<string>()
  private readonly runSeqByScope = new Map<string, number>()
  private readonly tombstones = new Map<string, TombstoneRecord>()
  private droppedOnFullCount = 0

  constructor(options?: {
    maxEntries?: number
    maxTombstones?: number
    releaseTtlMs?: number
    tombstoneTtlMs?: number
    now?: () => number
  }) {
    this.maxEntries =
      typeof options?.maxEntries === 'number' &&
      Number.isFinite(options.maxEntries) &&
      options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : DECISION_TRACE_VAULT_MAX_ENTRIES
    this.maxTombstones =
      typeof options?.maxTombstones === 'number' &&
      Number.isFinite(options.maxTombstones) &&
      options.maxTombstones > 0
        ? Math.floor(options.maxTombstones)
        : DECISION_TRACE_VAULT_MAX_TOMBSTONES
    this.releaseTtlMs = options?.releaseTtlMs ?? DECISION_TRACE_VAULT_RELEASE_TTL_MS
    this.tombstoneTtlMs = options?.tombstoneTtlMs ?? DECISION_TRACE_VAULT_TOMBSTONE_TTL_MS
    this.now = options?.now ?? (() => Date.now())
  }

  public getCurrentRunSeq(workspaceId: number | string, vdirId: number): number {
    return this.runSeqByScope.get(`${String(workspaceId)}::${vdirId}`) ?? 0
  }

  /** 仅由 orchestrator 重新仲裁时调用递增 */
  public bumpRunSeq(workspaceId: number | string, vdirId: number): number {
    const scope = `${String(workspaceId)}::${vdirId}`
    const next = (this.runSeqByScope.get(scope) ?? 0) + 1
    this.runSeqByScope.set(scope, next)
    return next
  }

  public pinTask(taskId: string): void {
    if (!taskId) return
    this.activeTasks.add(taskId)
    for (const entry of this.entries.values()) {
      if (entry.taskId === taskId) {
        entry.pinned = true
        entry.expiresAtMs = null
      }
    }
  }

  public releaseTask(taskId: string): void {
    if (!taskId) return
    this.activeTasks.delete(taskId)
    const expiresAt = this.now() + this.releaseTtlMs
    for (const entry of this.entries.values()) {
      if (entry.taskId === taskId) {
        entry.pinned = false
        entry.expiresAtMs = expiresAt
      }
    }
  }

  /**
   * 写入 per-key 墓碑并逐出 `(workspaceId, fileId)` 对应的所有缓存 trace。
   * 绑定 `(taskId, runSeq)`：若未显式传入，则从被逐出的最新条目推断；
   * 后续新仲裁趟次（`runSeq` 严格递增）不会被旧拖改墓碑静默吞掉。
   * 严禁递增任务级 `runSeq`，确保同任务兄弟文件 trace 不受影响。
   */
  public tombstoneFile(
    workspaceId: number | string,
    fileId: number,
    taskId?: string,
    runSeq?: number
  ): number {
    const tKey = buildTombstoneKey(workspaceId, fileId)
    const prefix = `${String(workspaceId)}::`
    const suffix = `::${fileId}`
    let evicted = 0
    let inferredTaskId = taskId
    let inferredRunSeq = runSeq
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        if (inferredRunSeq === undefined || entry.runSeq > inferredRunSeq) {
          inferredRunSeq = entry.runSeq
          inferredTaskId = taskId ?? entry.taskId
        }
        this.entries.delete(key)
        evicted += 1
      }
    }
    if (this.tombstones.has(tKey)) {
      this.tombstones.delete(tKey)
    } else if (this.tombstones.size >= this.maxTombstones) {
      const oldestKey = this.tombstones.keys().next().value
      if (oldestKey !== undefined) {
        this.tombstones.delete(oldestKey)
      }
    }
    this.tombstones.set(tKey, {
      expiresAtMs: this.now() + this.tombstoneTtlMs,
      taskId: inferredTaskId,
      runSeq: inferredRunSeq
    })
    return evicted
  }

  public isTombstoned(
    workspaceId: number | string,
    fileId: number,
    taskId?: string,
    runSeq?: number
  ): boolean {
    const tKey = buildTombstoneKey(workspaceId, fileId)
    const tomb = this.tombstones.get(tKey)
    if (tomb === undefined) return false
    if (this.now() >= tomb.expiresAtMs) {
      this.tombstones.delete(tKey)
      return false
    }
    // 墓碑绑定 (taskId, runSeq)：新仲裁趟次（runSeq 严格递增）不受旧拖改墓碑影响
    if (tomb.runSeq !== undefined && runSeq !== undefined) {
      if (runSeq > tomb.runSeq) {
        this.tombstones.delete(tKey)
        return false
      }
      if (tomb.taskId !== undefined && taskId !== undefined && taskId !== tomb.taskId) {
        return runSeq <= tomb.runSeq
      }
      return runSeq <= tomb.runSeq
    }
    return true
  }

  private pruneExpired(): void {
    const current = this.now()
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (!entry.pinned && entry.expiresAtMs !== null && current >= entry.expiresAtMs) {
        this.entries.delete(key)
      }
    }
    for (const [tKey, tomb] of Array.from(this.tombstones.entries())) {
      if (current >= tomb.expiresAtMs) {
        this.tombstones.delete(tKey)
      }
    }
  }

  private evictOneUnpinnedLru(): boolean {
    for (const [key, entry] of this.entries.entries()) {
      if (!entry.pinned) {
        this.entries.delete(key)
        return true
      }
    }
    return false
  }

  public put(
    key: DecisionTraceVaultKey,
    payload: {
      taskId: string
      runSeq: number
      recommendedFolder: string
      serializedTrace: string
    }
  ): boolean {
    this.pruneExpired()
    if (this.isTombstoned(key.workspaceId, key.fileId, payload.taskId, payload.runSeq)) {
      return false
    }
    const mapKey = buildEntryKey(key.workspaceId, key.vdirId, key.fileId)
    if (this.entries.has(mapKey)) {
      this.entries.delete(mapKey)
    } else if (this.entries.size >= this.maxEntries) {
      const evicted = this.evictOneUnpinnedLru()
      if (!evicted) {
        this.droppedOnFullCount += 1
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[RecentDecisionTraceVault] Hard cap ${this.maxEntries} reached with all entries pinned; dropping new trace for fileId=${key.fileId} taskId=${payload.taskId}`
        )
        return false
      }
    }
    const pinned = this.activeTasks.has(payload.taskId)
    const now = this.now()
    this.entries.set(mapKey, {
      taskId: payload.taskId,
      runSeq: payload.runSeq,
      recommendedFolder: normalizeVaultFolderPath(payload.recommendedFolder),
      serializedTrace: payload.serializedTrace,
      pinned,
      expiresAtMs: pinned ? null : now + this.releaseTtlMs,
      insertedAtMs: now
    })
    return true
  }

  public get(key: DecisionTraceVaultKey): DecisionTraceVaultEntry | undefined {
    const mapKey = buildEntryKey(key.workspaceId, key.vdirId, key.fileId)
    const entry = this.entries.get(mapKey)
    if (!entry) return undefined
    // O(1) lazy single-key expiration check (avoid full Array.from scan on every get)
    if (!entry.pinned && entry.expiresAtMs !== null && this.now() >= entry.expiresAtMs) {
      this.entries.delete(mapKey)
      return undefined
    }
    // Refresh LRU position
    this.entries.delete(mapKey)
    this.entries.set(mapKey, entry)
    return entry
  }

  public delete(key: DecisionTraceVaultKey): boolean {
    return this.entries.delete(buildEntryKey(key.workspaceId, key.vdirId, key.fileId))
  }

  public clear(): void {
    this.entries.clear()
    this.activeTasks.clear()
    this.runSeqByScope.clear()
    this.tombstones.clear()
    this.droppedOnFullCount = 0
  }

  public getStats(): DecisionTraceVaultStats {
    let pinnedEntries = 0
    for (const e of this.entries.values()) {
      if (e.pinned) pinnedEntries += 1
    }
    return {
      totalEntries: this.entries.size,
      pinnedEntries,
      tombstones: this.tombstones.size,
      droppedOnFull: this.droppedOnFullCount
    }
  }
}

export const recentDecisionTraceVault = new RecentDecisionTraceVault()

/**
 * 在既有 `_vdirWriteLocks` -> `BEGIN IMMEDIATE` 事务内安全合流单行 `decisionTrace`：
 * - 先在 TS 侧 `JSON.parse` 预校验 `serializedTrace`，异常仅跳过单行 + warn，绝不抛错回滚整批；
 * - SQLite 侧强制守卫 `json_valid(COALESCE(NULLIF(meta,''),'{}')) = 1 AND json_type(COALESCE(NULLIF(meta,''),'{}')) = 'object'`；
 *   畸形 `meta` 或非对象（如 `[]` / 数字 / 字符串）原值一字不动 + warn；
 * - 三等值谓词：`entry.taskId === commitTaskId && entry.runSeq === commitRunSeq && norm(recommendedFolder) === norm(targetFolder)`；
 * - 目录失配时跳过正常 `assignedBy` 合流，写 `overridden: true` + `finalFolder` 并触发负反馈回调。
 */
export function mergeDecisionTraceRowInSqlite(
  db: Database.Database,
  params: {
    virtualDirectoryId: number
    fileId: number
    relativePath: string
    targetFolder: string
    entry: DecisionTraceVaultEntry
    commitTaskId: string
    commitRunSeq: number
    onOverrideMismatch?: (info: {
      virtualDirectoryId: number
      fileId: number
      recommendedFolder: string
      finalFolder: string
      taskId: string
    }) => void
  }
): MergeTraceRowResult {
  const {
    virtualDirectoryId,
    fileId,
    relativePath,
    targetFolder,
    entry,
    commitTaskId,
    commitRunSeq,
    onOverrideMismatch
  } = params

  if (entry.taskId !== commitTaskId || entry.runSeq !== commitRunSeq) {
    return { status: 'skipped_mismatch_entry', reason: 'task_or_run_seq_mismatch' }
  }

  // TS 侧 JSON.parse 预校验（坏 payload 仅跳单行，不回滚整批事务）
  let parsedTrace: unknown
  try {
    parsedTrace = JSON.parse(entry.serializedTrace)
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[RecentDecisionTraceVault] Invalid serializedTrace JSON for fileId=${fileId}; skipping row: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return { status: 'skipped_invalid_trace', reason: 'json_parse_error' }
  }
  if (!parsedTrace || typeof parsedTrace !== 'object' || Array.isArray(parsedTrace)) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[RecentDecisionTraceVault] serializedTrace is not a plain JSON object for fileId=${fileId}; skipping row`
    )
    return { status: 'skipped_invalid_trace', reason: 'not_object' }
  }

  // 读取该行当前 meta 有效性（不改写畸形 meta 或非对象 meta）
  const checkRow = db
    .prepare(
      `SELECT
         json_valid(COALESCE(NULLIF(meta, ''), '{}')) AS is_valid,
         CASE
           WHEN json_valid(COALESCE(NULLIF(meta, ''), '{}')) = 1
             THEN json_type(COALESCE(NULLIF(meta, ''), '{}'))
           ELSE NULL
         END AS j_type
       FROM virtual_directory_files
       WHERE virtual_directory_id = ? AND file_id = ? AND relative_path = ?`
    )
    .get(virtualDirectoryId, fileId, relativePath) as
    | { is_valid: number; j_type: string | null }
    | undefined

  if (!checkRow) {
    return { status: 'skipped_not_found' }
  }
  if (checkRow.is_valid !== 1 || checkRow.j_type !== 'object') {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[RecentDecisionTraceVault] Preserving invalid/non-object meta for vdir=${virtualDirectoryId} fileId=${fileId} (valid=${checkRow.is_valid}, type=${checkRow.j_type})`
    )
    return {
      status: 'skipped_invalid_meta',
      reason: `valid=${checkRow.is_valid},type=${checkRow.j_type}`
    }
  }

  const normRec = normalizeVaultFolderPath(entry.recommendedFolder)
  const normTarget = normalizeVaultFolderPath(targetFolder)

  if (normRec !== normTarget) {
    // 目录失配：跳过正常 assignedBy 合流，写 overridden: true + finalFolder + decisionTrace
    const stmt = db.prepare(
      `UPDATE virtual_directory_files
       SET meta = json_set(
         COALESCE(NULLIF(meta, ''), '{}'),
         '$.decisionTrace', json(?),
         '$.overridden', json('true'),
         '$.finalFolder', ?
       )
       WHERE virtual_directory_id = ?
         AND file_id = ?
         AND relative_path = ?
         AND json_valid(COALESCE(NULLIF(meta, ''), '{}')) = 1
         AND json_type(COALESCE(NULLIF(meta, ''), '{}')) = 'object'`
    )
    stmt.run(entry.serializedTrace, normTarget, virtualDirectoryId, fileId, relativePath)
    onOverrideMismatch?.({
      virtualDirectoryId,
      fileId,
      recommendedFolder: normRec,
      finalFolder: normTarget,
      taskId: commitTaskId
    })
    return { status: 'overridden' }
  }

  // 正常三等值合流：仅经 json_set 写入 $.decisionTrace 单槽，保留 assignedBy / rejectedFolderIds 等所有既有键
  const stmt = db.prepare(
    `UPDATE virtual_directory_files
     SET meta = json_set(
       COALESCE(NULLIF(meta, ''), '{}'),
       '$.decisionTrace', json(?)
     )
     WHERE virtual_directory_id = ?
       AND file_id = ?
       AND relative_path = ?
       AND json_valid(COALESCE(NULLIF(meta, ''), '{}')) = 1
       AND json_type(COALESCE(NULLIF(meta, ''), '{}')) = 'object'`
  )
  stmt.run(entry.serializedTrace, virtualDirectoryId, fileId, relativePath)
  return { status: 'merged' }
}
