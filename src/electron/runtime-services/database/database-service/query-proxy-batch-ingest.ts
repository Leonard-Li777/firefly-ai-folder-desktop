import * as fs from 'fs'
import * as path from 'path'
import type Database from 'better-sqlite3'
import {
  LogCategory,
  logger,
  calculateFileFingerprint,
  normalizeFileExtension,
  DB_WRITE_CONCURRENCY_BOUNDARIES
} from '@firefly/shared'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { getWriterLeaseHandshake } from './writer-lease-seam'
import { getCachedStatement } from '@pro/perf/statement-cache'
import type { DatabaseQueryProxyHost } from './query-proxy-host'

/* ==================== W4/J-13 批量入库两段式契约 ==================== */

/** J-13 异步准备阶段最小输入（路径为原生分隔符，BINARY 精确匹配，严禁归一化） */
export interface PreparedFileUpsertInput {
  filePath: string
  /** 调用方已算好的指纹（watcher/目录处理器复用，避免重复哈希 I/O） */
  fileFingerprint?: string | null
  /**
   * true = 复用既有指纹，事务内传 null 由 SQL COALESCE 保留旧值。
   * 严禁把 skipHash 的 null 直接写库抹掉已分析指纹（会触发 trg_wf_update_orphan_gc 误删资产）。
   */
  skipHash?: boolean
}

/** J-13 落库选项 */
export interface UpsertPreparedFilesBatchOptions {
  workspaceId: number
  /** 遇错即停（directory-processor 语义）默认 true；逐行容错（watcher/入队补录）传 false */
  stopOnError?: boolean
  /** 单批上限，默认 200（J-13 短事务），硬封顶 200 */
  batchSize?: number
  /** 批间复检：返回 true 则丢弃剩余批次（取消信号） */
  isCancelled?: () => boolean
  /** 工作区代际读取：批间复检，与进入时不一致则丢弃剩余批次 */
  getWorkspaceGeneration?: () => number
  /** 单批落库持有写锁耗时回调（实测 p99/Max 采样点） */
  onBatchHoldMs?: (ms: number, batchSize: number) => void
}

/** J-13 落库结果（与输入等长，失败项 null） */
export interface UpsertPreparedFilesBatchResult {
  ids: (number | null)[]
  /** 每次 .immediate() 获取写锁等待耗时（ms） */
  writeLockWaitMs: number[]
  /** 本轮单事务最大持锁时长（ms） */
  maxTransactionHoldMs: number
  /** 因取消/工作区代际失效丢弃的条目数 */
  droppedCount: number
}

/** 模块级：按 workspaceId 的 FIFO 串行调度链（防幽灵行约束 1） */
const j13IngestChains = new Map<number, Promise<unknown>>()
/** 模块级：每路径单调序号（准备期间被覆盖的旧条目进入短事务前一律丢弃） */
const j13PathSequences = new Map<string, number>()
/** 模块级：工作区代际（删目录/工作区/unlink 时推进，批间复检） */
const j13WorkspaceGenerations = new Map<number, number>()

/**
 * 推进工作区代际（防幽灵行）：删除文件/目录/工作区或 reset 分析后必须调用，
 * 使准备期间产出但尚未落库的旧条目在批间复检时被丢弃，严禁复活已删除路径。
 */
export function bumpJ13WorkspaceGeneration(workspaceId: number): void {
  j13WorkspaceGenerations.set(workspaceId, (j13WorkspaceGenerations.get(workspaceId) ?? 0) + 1)
}

/** 读取工作区当前代际（供外部在 options.getWorkspaceGeneration 注入） */
export function getJ13WorkspaceGeneration(workspaceId: number): number {
  return j13WorkspaceGenerations.get(workspaceId) ?? 0
}

/** J-13 准备阶段产物（异步准备 → 同步短事务消费，携带路径序号防幽灵行） */
interface J13PreparedRow {
  index: number
  filePath: string
  fingerprint: string | null
  directoryId: number
  size: number
  mtimeMs: number
  mtimeIso: string
  birthtimeIso: string
  atimeIso: string
  isIgnored: number
  isAnalyzed: number
  sequence: number
}

/** J-13 单批硬上限（§5.1 第一段：每批 ≤200 行短事务；DB-01 常量唯一来源） */
const J13_MAX_BATCH_SIZE = DB_WRITE_CONCURRENCY_BOUNDARIES.mainBulkIngestBatchSize
/** 写锁瞬态竞争退避重试次数（§4.2：仅在事务外指数退避） */
const J13_MAX_RETRIES = 2

export async function addDirectory(
  host: DatabaseQueryProxyHost,
  dirPath: string,
  existingWorkspaceId?: number
): Promise<number> {
  const db = host.db!
  const exists = db
    .prepare('SELECT id, workspace_id FROM workspace_directories WHERE path = ?')
    .get(dirPath) as any
  if (exists) return exists.id

  let workspaceId = existingWorkspaceId
  if (!workspaceId) {
    const rootWorkspace = await host.findRootWorkspaceDirectory(dirPath)
    if (rootWorkspace && rootWorkspace.id) {
      workspaceId = rootWorkspace.id
    }
  }

  if (!workspaceId) {
    throw new Error(`目录不属于任何已注册工作空间: ${dirPath}`)
  }

  const now = new Date().toISOString()
  let canonicalDirPath = dirPath
  try {
    canonicalDirPath = await fs.promises.realpath(dirPath)
  } catch {
    // 虚拟测试路径或尚未落盘路径回退原路径
  }
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO workspace_directories (workspace_id, path, name, created_at, modified_at) VALUES (?, ?, ?, ?, ?)`
  )
  const result = stmt.run(
    workspaceId,
    canonicalDirPath,
    path.basename(canonicalDirPath) || canonicalDirPath,
    now,
    now
  )
  if (result.changes === 0) {
    const existingRow = db
      .prepare('SELECT id FROM workspace_directories WHERE path = ? COLLATE NOCASE')
      .get(canonicalDirPath) as { id: number } | undefined
    if (existingRow) return existingRow.id
  }
  return Number(result.lastInsertRowid)
}

/**
 * SC-2：目录增量扫描专用存量读取（零 LEFT JOIN files，直击 idx_wf_diff_cover 覆盖索引）。
 * 仅返回增量 diff 所需字段，根治「未分析文件 files.size 为 NULL → LEFT JOIN 后恒失配重扫」Bug。
 * file_size/mtime_ms 为切片A 预计算列，未分析文件（file_fingerprint IS NULL）亦有物理值可比对。
 */
export async function getWorkspaceFilesForDiffScan(
  host: DatabaseQueryProxyHost,
  wsId: number,
  dirId: number
) {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')
  return db
    .prepare(
      `
      SELECT id, path, name, file_fingerprint, file_size, mtime_ms, is_ignored, is_analyzed, status, modified_at
      FROM workspace_files
      WHERE workspace_id = ? AND directory_id = ? AND status = 1
    `
    )
    .all(wsId, dirId) as any[]
}

export async function getFilesByWorkspaceId(host: DatabaseQueryProxyHost, workspaceId: number) {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')
  return db
    .prepare(
      `
      SELECT wf.id, wf.path, wf.name, wf.is_analyzed, wf.status, wf.file_fingerprint, f.smart_name
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      WHERE wf.workspace_id = ?
    `
    )
    .all(workspaceId) as any[]
}

export async function addFileFromPath(
  host: DatabaseQueryProxyHost,
  filePath: string,
  _rootPath: string,
  existingWorkspaceId?: number,
  skipHash = false
): Promise<number | null> {
  try {
    const stats = await fs.promises.stat(filePath)
    if (!stats.isFile()) {
      return null
    }
  } catch (error) {
    return null
  }

  const db = host.db!
  const dirPath = path.dirname(filePath)
  const directoryId = await host.addDirectory(dirPath, existingWorkspaceId)

  let workspaceId = existingWorkspaceId
  if (!workspaceId) {
    const dirRecord = db
      .prepare('SELECT workspace_id FROM workspace_directories WHERE id = ?')
      .get(Number(directoryId)) as any
    workspaceId = dirRecord?.workspace_id
  }

  if (!workspaceId) {
    return null
  }

  let fileFingerprint: string | null = null
  const existing = db
    .prepare(
      `SELECT id, file_fingerprint, is_analyzed FROM workspace_files WHERE workspace_id = ? AND path = ?`
    )
    .get(workspaceId, filePath) as any

  if (skipHash) {
    fileFingerprint = existing?.file_fingerprint || null
  } else {
    fileFingerprint = await calculateFileFingerprint(filePath)
  }

  // SC-1：提前取物理 stats，供 workspace_files 维护 file_size/mtime_ms 预计算列（免 LEFT JOIN files）
  // 安全守卫：skipHash 且文件不存在时 stat 会抛错，回退 0 值（与 DDL DEFAULT 0 一致）
  let stats: fs.Stats | null = null
  try {
    stats = await fs.promises.stat(filePath)
  } catch {
    stats = null
  }
  const physicalSize = stats?.size ?? 0
  const physicalMtimeMs = Math.trunc(stats?.mtimeMs ?? Date.now())
  const physicalIsIgnored = shouldIgnoreFile(filePath, path.basename(filePath), loadIgnoreRules())
    ? 1
    : 0

  if (fileFingerprint && stats) {
    db.prepare(
      `INSERT OR IGNORE INTO files (file_fingerprint, smart_name, size, extension, file_group, created_at, modified_at, accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fileFingerprint,
      path.basename(filePath),
      stats.size,
      normalizeFileExtension(filePath),
      JSON.stringify({ mime_type: 'application/octet-stream' }),
      stats.birthtime.toISOString(),
      stats.mtime.toISOString(),
      stats.atime.toISOString()
    )
    db.prepare(`INSERT OR IGNORE INTO file_contents (file_fingerprint) VALUES (?)`).run(
      fileFingerprint
    )
  }

  db.prepare(
    `
      INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, created_at, modified_at, accessed_at, is_analyzed, file_size, mtime_ms, is_ignored)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, path) DO UPDATE SET
        file_fingerprint = excluded.file_fingerprint,
        modified_at = excluded.modified_at,
        file_size = excluded.file_size,
        mtime_ms = excluded.mtime_ms,
        is_ignored = excluded.is_ignored
    `
  ).run(
    fileFingerprint,
    workspaceId,
    directoryId,
    filePath,
    path.basename(filePath),
    new Date().toISOString(),
    new Date().toISOString(),
    new Date().toISOString(),
    existing?.is_analyzed || 0,
    physicalSize,
    physicalMtimeMs,
    physicalIsIgnored
  )

  const wf = db
    .prepare(`SELECT id FROM workspace_files WHERE workspace_id = ? AND path = ?`)
    .get(workspaceId, filePath) as any
  return wf?.id || null
}

export async function addFilesFromPathsBatch(
  host: DatabaseQueryProxyHost,
  fileInfos: { filePath: string; stats: fs.Stats }[],
  workspaceId: number,
  options?: { batchSize?: number }
): Promise<void> {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')
  if (fileInfos.length === 0) return

  const chunkSize = Math.min(
    J13_MAX_BATCH_SIZE,
    Math.max(
      1,
      typeof options?.batchSize === 'number' && Number.isFinite(options.batchSize)
        ? Math.trunc(options.batchSize)
        : J13_MAX_BATCH_SIZE
    )
  )
  const now = new Date().toISOString()

  const getExistingStmt = getCachedStatement<any>(
    db,
    `
      SELECT id, file_fingerprint, is_analyzed 
      FROM workspace_files 
      WHERE workspace_id = ? AND path = ?
    `
  )

  const insertDirectoryStmt = getCachedStatement<any>(
    db,
    `
      INSERT OR IGNORE INTO workspace_directories (workspace_id, path, name, created_at, modified_at)
      VALUES (?, ?, ?, ?, ?)
    `
  )

  const getDirectoryIdStmt = getCachedStatement<any>(
    db,
    `
      SELECT id FROM workspace_directories WHERE path = ?
    `
  )

  const insertFileStmt = getCachedStatement<any>(
    db,
    `
      INSERT OR IGNORE INTO files (file_fingerprint, smart_name, size, extension, file_group, created_at, modified_at, accessed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `
  )

  const insertFileContentStmt = getCachedStatement<any>(
    db,
    `
      INSERT OR IGNORE INTO file_contents (file_fingerprint)
      VALUES (?)
    `
  )

  const insertWorkspaceFileStmt = getCachedStatement<any>(
    db,
    `
      INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, created_at, modified_at, accessed_at, is_analyzed, file_size, mtime_ms, is_ignored)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, path) DO UPDATE SET
        file_fingerprint = excluded.file_fingerprint,
        modified_at = excluded.modified_at,
        file_size = excluded.file_size,
        mtime_ms = excluded.mtime_ms,
        is_ignored = excluded.is_ignored
    `
  )

  // SC-1：一次性预取排除规则，供批量入库计算 is_ignored 预计算列
  const activeIgnoreRules = loadIgnoreRules()

  // OBS-4 Phase 1：复用同文件 J-13 既有的分片短事务 + setImmediate 让出 + YIELD_FOR_UI 租约握手模式，
  // 防止大批量路径入库在单个长事务内独占主线程事件循环与 SQLite 写锁。
  const baseLeaseId = `main-ingest-paths:${workspaceId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`
  let lockAcquiredAt = 0
  let lockAcquired = false

  const runChunk = db.transaction((chunk: { filePath: string; stats: fs.Stats }[]) => {
    // better-sqlite3 的 .immediate() 在事务体首句执行前已获得写锁；
    // 此处打点与 executeJ13Batch 同口径分离采样写锁等待耗时，纳入写进程 p99 监控与熔断视野。
    lockAcquiredAt = performance.now()
    lockAcquired = true
    // 仅在单批同步短事务内缓存目录 ID，避免批间 setImmediate / YIELD_FOR_UI 让出窗口内目录被并发删建导致陈旧 dirId
    const dirIdCache = new Map<string, number>()
    for (const info of chunk) {
      const { filePath, stats } = info
      const dirPath = path.dirname(filePath)

      // 1. 确保目录存在并获取 directoryId
      let dirId = dirIdCache.get(dirPath)
      if (dirId === undefined) {
        const row = getDirectoryIdStmt.get(dirPath) as { id: number } | undefined
        if (row) {
          dirId = row.id
        } else {
          const res = insertDirectoryStmt.run(
            workspaceId,
            dirPath,
            path.basename(dirPath),
            now,
            now
          )
          dirId = Number(res.lastInsertRowid)
        }
        dirIdCache.set(dirPath, dirId)
      }

      // 2. 检查已有的工作区文件
      const existing = getExistingStmt.get(workspaceId, filePath) as
        | { file_fingerprint: string | null; is_analyzed: number }
        | undefined

      const fileFingerprint = existing?.file_fingerprint || null

      if (fileFingerprint) {
        insertFileStmt.run(
          fileFingerprint,
          path.basename(filePath),
          stats.size,
          normalizeFileExtension(filePath),
          JSON.stringify({ mime_type: 'application/octet-stream' }),
          stats.birthtime.toISOString(),
          stats.mtime.toISOString(),
          stats.atime.toISOString()
        )
        insertFileContentStmt.run(fileFingerprint)
      }

      insertWorkspaceFileStmt.run(
        fileFingerprint,
        workspaceId,
        dirId,
        filePath,
        path.basename(filePath),
        new Date().toISOString(),
        stats.mtime.toISOString(),
        new Date().toISOString(),
        existing?.is_analyzed || 0,
        stats?.size ?? 0,
        Math.trunc(stats?.mtimeMs ?? Date.now()),
        shouldIgnoreFile(filePath, path.basename(filePath), activeIgnoreRules) ? 1 : 0
      )
    }
  })

  for (let offset = 0; offset < fileInfos.length; offset += chunkSize) {
    // 批间让出事件循环，确保 UI 交互帧及时插入
    if (offset > 0) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const chunk = fileInfos.slice(offset, offset + chunkSize)
    // 每批派生独立 leaseId，防止前一批超时后的迟到 YIELD_ACK 误满足下一批的握手等待
    const chunkLeaseId = `${baseLeaseId}:c${offset}`
    // 每批动态获取当前活跃的写进程握手句柄，避免批间 setImmediate 让出期间写进程启停/换代导致陈旧引用
    const chunkHandshake = getWriterLeaseHandshake()
    const chunkNeedHandshake = chunkHandshake?.isWriterProcessActive() ?? false
    if (chunkNeedHandshake && chunkHandshake) {
      let acked = true
      try {
        acked = await chunkHandshake.sendYieldAndWaitAck(
          chunkLeaseId,
          DB_WRITE_CONCURRENCY_BOUNDARIES.yieldForUiTimeoutMs
        )
      } catch (error) {
        acked = false
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[addFilesFromPathsBatch] lease=${chunkLeaseId} YIELD_FOR_UI 握手异常，尽力而为继续:`,
          error
        )
      }
      if (!acked) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[addFilesFromPathsBatch] lease=${chunkLeaseId} 未收到 YIELD_ACK（尽力而为继续，写锁等待 p99 兜底）`
        )
      }
    }

    const waitStart = performance.now()
    lockAcquired = false
    lockAcquiredAt = waitStart
    try {
      runChunk.immediate(chunk)
    } finally {
      // 无论事务成功、块内抛错或等待写锁超时（SQLITE_BUSY），均在 finally 中隔离上报写锁等待耗时；
      // 遥测优先上报当前活跃握手句柄（防止 await 期间写进程换代丢样本），resumeLease 仍与 chunkHandshake 成对释放。
      const telemetryHandshake = getWriterLeaseHandshake() ?? chunkHandshake
      if (telemetryHandshake) {
        try {
          const lockWaitMs = Math.max(
            0,
            (lockAcquired ? lockAcquiredAt : performance.now()) - waitStart
          )
          telemetryHandshake.observeWriteLockWaitMs(lockWaitMs)
        } catch (error) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[addFilesFromPathsBatch] lease=${chunkLeaseId} 写锁等待耗时上报失败:`,
            error
          )
        }
      }
      if (chunkNeedHandshake && chunkHandshake) {
        try {
          chunkHandshake.resumeLease(chunkLeaseId)
        } catch (error) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[addFilesFromPathsBatch] lease=${chunkLeaseId} RESUME 失败:`,
            error
          )
        }
      }
    }
  }
  // [DB-15] watcher 初始扫描等大批量入库收尾后，空闲通道做一次 PASSIVE checkpoint
  host.scheduleIdleCheckpoint('addFilesFromPathsBatch')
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
export async function upsertPreparedFilesBatch(
  host: DatabaseQueryProxyHost,
  inputs: PreparedFileUpsertInput[],
  options: UpsertPreparedFilesBatchOptions
): Promise<UpsertPreparedFilesBatchResult> {
  const db = host.db
  if (!db) throw new Error('数据库未初始化')
  const { workspaceId } = options
  const stopOnError = options.stopOnError ?? true
  const batchSize = Math.min(
    J13_MAX_BATCH_SIZE,
    Math.max(1, options.batchSize ?? J13_MAX_BATCH_SIZE)
  )

  const result: UpsertPreparedFilesBatchResult = {
    ids: new Array(inputs.length).fill(null),
    writeLockWaitMs: [],
    maxTransactionHoldMs: 0,
    droppedCount: 0
  }
  if (inputs.length === 0) return result

  const entryGeneration =
    options.getWorkspaceGeneration?.() ?? getJ13WorkspaceGeneration(workspaceId)
  const handshake = getWriterLeaseHandshake()
  const needHandshake = handshake?.isWriterProcessActive() ?? false
  const leaseId = `main-ingest:${workspaceId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`

  // ---------- 阶段 1：异步准备（stat / 指纹 / 同路径去重），零 WAL 锁 ----------
  const latestByPath = new Map<string, number>()
  for (let i = 0; i < inputs.length; i++) {
    const key = `${workspaceId}\u0000${inputs[i].filePath}`
    latestByPath.set(key, i)
  }
  const prepared: J13PreparedRow[] = []
  const activeIgnoreRules = loadIgnoreRules()
  // J-08 固定 SQL 在准备阶段只解析一次；@pro 存根下等价于循环外 prepare，避免 500 次重复编译。
  const existingStmt = getCachedStatement<any>(
    db,
    `SELECT id, file_fingerprint, is_analyzed FROM workspace_files WHERE workspace_id = ? AND path = ?`
  )
  // 同目录批量入库时目录 ID 只需解析一次，避免每文件一次 SELECT/INSERT prepare。
  const directoryIdCache = new Map<string, number>()

  for (let i = 0; i < inputs.length; i++) {
    const key = `${workspaceId}\u0000${inputs[i].filePath}`
    if (latestByPath.get(key) !== i) {
      // 同路径准备去重：仅保留最新一项，旧项丢弃（防双算哈希 + 防覆盖）
      result.droppedCount++
      continue
    }
    const input = inputs[i]
    let stats: fs.Stats
    try {
      stats = await fs.promises.stat(input.filePath)
      if (!stats.isFile()) throw new Error('not a regular file')
    } catch (error) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[J-13] stat 失败，跳过 (${input.filePath}):`,
        error
      )
      result.droppedCount++
      continue
    }

    const dirPath = path.dirname(input.filePath)
    let directoryId = directoryIdCache.get(dirPath)
    if (directoryId === undefined) {
      try {
        directoryId = await host.addDirectory(dirPath, workspaceId)
        directoryIdCache.set(dirPath, directoryId)
      } catch (error) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[J-13] addDirectory 失败，跳过 (${input.filePath}):`,
          error
        )
        result.droppedCount++
        continue
      }
    }

    let fingerprint: string | null = input.fileFingerprint ?? null
    if (!input.skipHash && !fingerprint) {
      try {
        fingerprint = await calculateFileFingerprint(input.filePath)
      } catch (error) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[J-13] 指纹计算失败，按 null 落库 (${input.filePath}):`,
          error
        )
        fingerprint = null
      }
    }

    const existing = existingStmt.get(workspaceId, input.filePath) as
      | { id: number; file_fingerprint: string | null; is_analyzed: number }
      | undefined

    // skipHash：复用既有有效指纹，绝不传 null 抹掉
    if (input.skipHash) fingerprint = existing?.file_fingerprint ?? null

    const pathKey = `${workspaceId}\u0000${input.filePath}`
    const sequence = (j13PathSequences.get(pathKey) ?? 0) + 1
    j13PathSequences.set(pathKey, sequence)
    prepared.push({
      index: i,
      filePath: input.filePath,
      sequence,
      fingerprint,
      directoryId,
      size: stats.size,
      mtimeMs: Math.trunc(stats.mtimeMs),
      mtimeIso: stats.mtime.toISOString(),
      birthtimeIso: stats.birthtime.toISOString(),
      atimeIso: stats.atime.toISOString(),
      isIgnored: shouldIgnoreFile(input.filePath, path.basename(input.filePath), activeIgnoreRules)
        ? 1
        : 0,
      isAnalyzed: existing?.is_analyzed || 0
    })
  }

  // ---------- 阶段 2：按 workspaceId FIFO 串行落库 ----------
  const previous = j13IngestChains.get(workspaceId) ?? Promise.resolve()
  let releaseChain!: () => void
  const currentChain = new Promise<void>(resolve => {
    releaseChain = resolve
  })
  const chained = previous.then(() => currentChain)
  j13IngestChains.set(workspaceId, chained)

  try {
    await previous
    for (let offset = 0; offset < prepared.length; offset += batchSize) {
      // 批间让出事件循环 + 取消/代际复检（§4.2 约束 3）
      if (offset > 0) {
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      if (options.isCancelled?.()) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[J-13] workspace=${workspaceId} 收到取消信号，丢弃剩余 ${prepared.length - offset} 项`
        )
        result.droppedCount += prepared.length - offset
        break
      }
      if (
        (options.getWorkspaceGeneration?.() ?? getJ13WorkspaceGeneration(workspaceId)) !==
        entryGeneration
      ) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[J-13] workspace=${workspaceId} 代际变化，丢弃剩余 ${prepared.length - offset} 项（防幽灵行）`
        )
        result.droppedCount += prepared.length - offset
        break
      }

      const batch = prepared.slice(offset, offset + batchSize)
      let acked = true
      if (needHandshake && handshake) {
        try {
          acked = await handshake.sendYieldAndWaitAck(
            leaseId,
            DB_WRITE_CONCURRENCY_BOUNDARIES.yieldForUiTimeoutMs
          )
        } catch (error) {
          acked = false
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[J-13] lease=${leaseId} YIELD_FOR_UI 握手异常，尽力而为继续:`,
            error
          )
        }
        if (!acked) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[J-13] lease=${leaseId} 未收到 YIELD_ACK（尽力而为继续，写锁等待 p99 兜底）`
          )
        }
      }

      try {
        await executeJ13Batch(db, batch, workspaceId, result, stopOnError, options.onBatchHoldMs)
      } finally {
        if (needHandshake && handshake) {
          try {
            handshake.resumeLease(leaseId)
          } catch (error) {
            logger.warn(LogCategory.DATABASE_SERVICE, `[J-13] lease=${leaseId} RESUME 失败:`, error)
          }
        }
      }
    }
  } finally {
    releaseChain()
    if (j13IngestChains.get(workspaceId) === chained) j13IngestChains.delete(workspaceId)
  }

  // [DB-15] J-13 批量入库收尾后空闲 PASSIVE checkpoint（不阻塞后续分析写集）
  if (result.ids.some(id => id !== null)) host.scheduleIdleCheckpoint('upsertPreparedFilesBatch')
  return result
}

/**
 * J-13 单批同步短事务：事务首句存在性守卫 + 父表插入 + 幂等 UPSERT RETURNING id。
 * 瞬态锁竞争在事务外指数退避重试（最多 2 次），失败显式 logger.error 留痕。
 */
async function executeJ13Batch(
  db: Database.Database,
  batch: J13PreparedRow[],
  workspaceId: number,
  result: UpsertPreparedFilesBatchResult,
  stopOnError: boolean,
  onBatchHoldMs?: (ms: number, batchSize: number) => void
): Promise<void> {
  const now = new Date().toISOString()
  let activeBatch = batch
  let lastError: unknown

  for (let attempt = 0; attempt <= J13_MAX_RETRIES; attempt++) {
    // 防幽灵行约束 3：在获取 SQLite 写锁之前并发异步复检物理文件存在性，
    // 严禁在 BEGIN IMMEDIATE 事务持锁期内同步 fs.statSync 阻塞磁盘 I/O（既守住棘轮基线也保 <20ms 持锁上限）。
    const statChecks = await Promise.all(
      activeBatch.map(async row => {
        try {
          const physicalStat = await fs.promises.stat(row.filePath)
          return physicalStat.isFile()
        } catch {
          return false
        }
      })
    )
    const survivors: J13PreparedRow[] = []
    for (let i = 0; i < activeBatch.length; i++) {
      const row = activeBatch[i]
      if (statChecks[i]) {
        survivors.push(row)
      } else {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[J-13] 物理文件已在准备后消失，丢弃幽灵行 (${row.filePath})`
        )
        result.ids[row.index] = null
        result.droppedCount++
      }
    }
    activeBatch = survivors
    if (activeBatch.length === 0) return

    let transactionStarted = false
    const waitStart = performance.now()
    let lockAcquiredAt = waitStart
    try {
      const tx = db.transaction(() => {
        // better-sqlite3 的 .immediate() 在事务体首句执行前已获得写锁；
        // 此处打点即为「写锁获取完成」时刻，与事务体 SQL 执行时长分离采样。
        lockAcquiredAt = performance.now()
        // ---- 事务首句：workspace 存在性守卫（防批间删除造孤儿 / 23503） ----
        const ws = getCachedStatement<any>(
          db,
          `SELECT 1 FROM workspaces WHERE workspace_id = ?`
        ).get(workspaceId)
        if (!ws) throw new Error(`workspace=${workspaceId} 已在批间删除，丢弃整批`)

        const insertFileStmt = getCachedStatement<any>(
          db,
          `INSERT OR IGNORE INTO files (file_fingerprint, smart_name, size, extension, file_group, created_at, modified_at, accessed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        const insertContentStmt = getCachedStatement<any>(
          db,
          `INSERT OR IGNORE INTO file_contents (file_fingerprint) VALUES (?)`
        )
        const upsertStmt = getCachedStatement<any>(
          db,
          `INSERT INTO workspace_files
               (file_fingerprint, workspace_id, directory_id, path, name, created_at, modified_at, accessed_at,
                is_analyzed, file_size, mtime_ms, is_ignored)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(workspace_id, path) DO UPDATE SET
               file_fingerprint = COALESCE(excluded.file_fingerprint, workspace_files.file_fingerprint),
               modified_at = excluded.modified_at,
               file_size = excluded.file_size,
               mtime_ms = excluded.mtime_ms,
               is_ignored = excluded.is_ignored
             RETURNING id`
        )
        const dirGuardStmt = getCachedStatement<any>(
          db,
          `SELECT 1 FROM workspace_directories WHERE id = ? AND workspace_id = ?`
        )

        for (const row of activeBatch) {
          // 防幽灵行约束 1：每路径单调序号复检——准备期后同路径已被更新的旧条目一律跳过
          const pathKey = `${workspaceId}\u0000${row.filePath}`
          if (j13PathSequences.get(pathKey) !== row.sequence) {
            result.ids[row.index] = null
            result.droppedCount++
            continue
          }
          // 目录存在性守卫：父目录已在批间删除则整批中止（外键 CASCADE 防孤儿）
          const dir = dirGuardStmt.get(row.directoryId, workspaceId)
          if (!dir) throw new Error(`directory=${row.directoryId} 已在批间删除，丢弃整批`)

          // 父子写入顺序：workspace_directories → files → file_contents → workspace_files
          if (row.fingerprint) {
            insertFileStmt.run(
              row.fingerprint,
              path.basename(row.filePath),
              row.size,
              normalizeFileExtension(row.filePath),
              JSON.stringify({ mime_type: 'application/octet-stream' }),
              row.birthtimeIso,
              row.mtimeIso,
              row.atimeIso
            )
            insertContentStmt.run(row.fingerprint)
          }

          try {
            const upserted = upsertStmt.get(
              row.fingerprint,
              workspaceId,
              row.directoryId,
              row.filePath,
              path.basename(row.filePath),
              now,
              now,
              now,
              row.isAnalyzed,
              row.size,
              row.mtimeMs,
              row.isIgnored
            ) as { id: number } | undefined
            result.ids[row.index] = upserted?.id ?? null
          } catch (rowError) {
            // SQLite 默认语句约束失败为 ABORT：仅回滚本语句，不回滚外层事务；严禁 OR ROLLBACK
            logger.warn(
              LogCategory.DATABASE_SERVICE,
              `[J-13] 单行 UPSERT 失败 (${row.filePath}):`,
              rowError
            )
            result.ids[row.index] = null
            if (stopOnError) throw rowError
          }
        }
      })
      transactionStarted = true
      tx.immediate()
      const lockWait = lockAcquiredAt - waitStart
      result.writeLockWaitMs.push(lockWait)
      getWriterLeaseHandshake()?.observeWriteLockWaitMs(lockWait)
      const holdMs = performance.now() - lockAcquiredAt
      result.maxTransactionHoldMs = Math.max(result.maxTransactionHoldMs, holdMs)
      onBatchHoldMs?.(holdMs, batch.length)
      return
    } catch (error) {
      if (transactionStarted && db.inTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch (rbErr) {
          logger.warn(LogCategory.DATABASE_SERVICE, '[J-13] 批事务回滚失败:', rbErr)
        }
      }
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      const retryable = /BUSY|LOCKED/i.test(message)
      if (!retryable || attempt === J13_MAX_RETRIES) {
        // 回滚后恢复该批所有 id 为 null（此前提交批次保留，与原遇错即停语义一致）
        for (const row of batch) result.ids[row.index] = null
        logger.error(
          LogCategory.DATABASE_SERVICE,
          `[J-13] 批事务失败已回滚 (workspace=${workspaceId}, attempt=${attempt + 1}):`,
          error
        )
        if (stopOnError) throw error
        return
      }
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[J-13] 瞬态锁竞争，事务外退避重试 (${attempt + 1}/${J13_MAX_RETRIES}):`,
        message
      )
      await new Promise<void>(resolve => setTimeout(resolve, 5 * (attempt + 1)))
    } finally {
      // 防御：任何异常路径都不允许遗留打开的事务
      if (db.inTransaction && !transactionStarted) {
        try {
          db.exec('ROLLBACK')
        } catch (rbErr) {
          logger.warn(LogCategory.DATABASE_SERVICE, '[J-13] 兜底回滚失败:', rbErr)
        }
      }
    }
  }
  if (lastError) {
    for (const row of batch) result.ids[row.index] = null
    if (stopOnError) throw lastError
  }
}
