import * as fs from 'node:fs'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'
import type { AppRegion, PeerDataStatus } from '../../main/worktree-env'

export const ERR_DB_PROBE_FAILED = 'ERR_DB_PROBE_FAILED'
export const ERR_DATABASE_NOT_READY = 'ERR_DATABASE_NOT_READY'
export const GENESIS_COMPLETE_KEY = 'genesis_complete'

/**
 * 数据库尚未就绪（例如 LANGUAGE_CONFIRMED 或 REGION_CONFIRMED 尚未达成）时由 ensureInitialized() 抛出的强类型错误。
 */
export class DatabaseNotReadyError extends Error {
  public readonly code = ERR_DATABASE_NOT_READY

  constructor(message = '数据库尚未就绪：语言或区域尚未确认') {
    super(message)
    this.name = 'DatabaseNotReadyError'
  }
}

export function createDbProbeFailedError(detail?: string): Error & { code: string } {
  const err = new Error(
    detail
      ? `${ERR_DB_PROBE_FAILED}: ${detail}`
      : `${ERR_DB_PROBE_FAILED}: 只读探测本地主库失败（BUSY/IOERR/CANTOPEN 重试耗尽）`
  ) as Error & { code: string }
  err.code = ERR_DB_PROBE_FAILED
  return err
}

export type DbProbeOutcome = 'complete' | 'missing_file' | 'incomplete' | 'corrupt' | 'probe_failed'

export interface ReadOnlySqliteLike {
  prepare(sql: string): { get(...params: any[]): any }
  pragma(sql: string, options?: { simple?: boolean }): any
  close(): void
}

export interface RegionDbProbeDeps {
  openReadOnly?: (dbPath: string) => ReadOnlySqliteLike
  lstatSync?: (p: string) => fs.Stats
  renameSync?: (src: string, dst: string) => void
  sleep?: (ms: number) => Promise<void>
  maxRetries?: number
  retryDelayMs?: number
  now?: () => number
}

function isTransientSqliteError(err: any): boolean {
  const code = String(err?.code || '').toUpperCase()
  const msg = String(err?.message || '').toUpperCase()
  return (
    code.includes('SQLITE_BUSY') ||
    code.includes('SQLITE_LOCKED') ||
    code.includes('SQLITE_IOERR') ||
    code.includes('SQLITE_CANTOPEN') ||
    msg.includes('SQLITE_BUSY') ||
    msg.includes('DATABASE IS LOCKED') ||
    msg.includes('SQLITE_IOERR') ||
    msg.includes('SQLITE_CANTOPEN') ||
    msg.includes('UNABLE TO OPEN DATABASE FILE')
  )
}

function isCorruptSqliteError(err: any): boolean {
  const code = String(err?.code || '').toUpperCase()
  const msg = String(err?.message || '').toUpperCase()
  return (
    code.includes('SQLITE_CORRUPT') ||
    code.includes('SQLITE_NOTADB') ||
    msg.includes('SQLITE_CORRUPT') ||
    msg.includes('SQLITE_NOTADB') ||
    msg.includes('FILE IS NOT A DATABASE') ||
    msg.includes('DATABASE DISK IMAGE IS MALFORMED')
  )
}

function isNonSymlinkRegularFile(p: string, lstatFn: (p: string) => fs.Stats): fs.Stats | null {
  try {
    const st = lstatFn(p)
    if (st.isSymbolicLink() || !st.isFile()) {
      return null
    }
    return st
  } catch {
    return null
  }
}

/**
 * 经 SQLite 只读连接校验本地主库的 `genesis_complete` 元数据标记与按需完整性检查（Spec §2.3）：
 * - 遇 SQLITE_BUSY / IOERR / CANTOPEN 走短退避重试，仍失败返 `'probe_failed'`（禁止隔离或重建）；
 * - 仅在检测到 `-wal` 非空、脏退出标记或抛 SQLITE_CORRUPT/NOTADB 时跑 `PRAGMA quick_check`；
 * - 仅在只读连接成功、查询成功且确认缺失 `genesis_complete` 时返 `'incomplete'`。
 */
export async function probeDatabaseGenesisReadOnly(
  dbPath: string,
  options?: { dirtyExit?: boolean; deps?: RegionDbProbeDeps }
): Promise<DbProbeOutcome> {
  const deps = options?.deps ?? {}
  const lstatFn = deps.lstatSync ?? fs.lstatSync
  const openReadOnly =
    deps.openReadOnly ??
    ((p: string) => new Database(p, { readonly: true, fileMustExist: true }) as ReadOnlySqliteLike)
  const sleep = deps.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)))
  const maxRetries = deps.maxRetries ?? 5
  const baseDelayMs = deps.retryDelayMs ?? 30

  const dbStat = isNonSymlinkRegularFile(dbPath, lstatFn)
  if (!dbStat) {
    return 'missing_file'
  }
  if (dbStat.size === 0) {
    return 'incomplete'
  }

  const walStat = isNonSymlinkRegularFile(`${dbPath}-wal`, lstatFn)
  const needsQuickCheck = Boolean(options?.dirtyExit) || Boolean(walStat && walStat.size > 0)

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let conn: ReadOnlySqliteLike | null = null
    try {
      conn = openReadOnly(dbPath)
      if (needsQuickCheck) {
        const checkResult = conn.pragma('quick_check', { simple: true })
        if (String(checkResult || '').toLowerCase() !== 'ok') {
          return 'corrupt'
        }
      }

      const tableExists = conn
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'system_config'")
        .get()
      if (!tableExists) {
        return 'incomplete'
      }

      const row = conn
        .prepare('SELECT value FROM system_config WHERE key = ? LIMIT 1')
        .get(GENESIS_COMPLETE_KEY) as { value?: string } | undefined
      if (row && String(row.value) === '1') {
        return 'complete'
      }
      return 'incomplete'
    } catch (err: any) {
      if (isCorruptSqliteError(err)) {
        return 'corrupt'
      }
      if (isTransientSqliteError(err)) {
        if (attempt < maxRetries) {
          await sleep(baseDelayMs * attempt)
          continue
        }
        logger.warn(
          LogCategory.DATABASE,
          `[RegionDbProbe] 只读探库遭遇瞬态锁/IO异常且重试耗尽 (${dbPath}): ${err?.message || err}`
        )
        return 'probe_failed'
      }
      logger.warn(
        LogCategory.DATABASE,
        `[RegionDbProbe] 只读探库出现非预期异常 (${dbPath}): ${err?.message || err}`
      )
      return 'probe_failed'
    } finally {
      if (conn) {
        try {
          conn.close()
        } catch {}
      }
    }
  }

  return 'probe_failed'
}

/**
 * 同批次隔离 `.db`、`.-wal`、`-shm` 三件套为 `*.<kind>-<timestamp>`（Spec §2.3）。
 */
export function quarantineDatabaseFiles(
  dbPath: string,
  kind: 'incomplete' | 'corrupt',
  deps?: RegionDbProbeDeps
): string[] {
  const lstatFn = deps?.lstatSync ?? fs.lstatSync
  const renameFn = deps?.renameSync ?? fs.renameSync
  const ts = (deps?.now ?? Date.now)()
  const moved: string[] = []

  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${dbPath}${suffix}`
    if (!isNonSymlinkRegularFile(src, lstatFn)) continue
    const dst = `${src}.${kind}-${ts}`
    renameFn(src, dst)
    moved.push(dst)
  }

  return moved
}

export interface PrepareRegionDbResult {
  action: 'reuse' | 'create' | 'quarantined_incomplete' | 'quarantined_corrupt'
  quarantinedFiles: string[]
}

/**
 * 在正式以读写方式打开区域主库前执行只读探库与按需隔离（Spec §2.3）。
 * 若只读探库耗尽重试仍失败，显式抛 ERR_DB_PROBE_FAILED 且不做任何隔离或建库操作。
 */
export async function prepareRegionDatabaseBeforeOpen(
  dbPath: string,
  options?: { dirtyExit?: boolean; deps?: RegionDbProbeDeps }
): Promise<PrepareRegionDbResult> {
  const outcome = await probeDatabaseGenesisReadOnly(dbPath, options)
  if (outcome === 'missing_file') {
    return { action: 'create', quarantinedFiles: [] }
  }
  if (outcome === 'complete') {
    return { action: 'reuse', quarantinedFiles: [] }
  }
  if (outcome === 'probe_failed') {
    throw createDbProbeFailedError(`无法可靠读取主库状态: ${dbPath}`)
  }
  const kind = outcome === 'corrupt' ? 'corrupt' : 'incomplete'
  const quarantinedFiles = quarantineDatabaseFiles(dbPath, kind, options?.deps)
  logger.warn(
    LogCategory.DATABASE,
    `[RegionDbProbe] 检测到主库处于 ${kind} 状态，已同批次隔离 ${quarantinedFiles.length} 个文件并准备重建`,
    { dbPath, quarantinedFiles }
  )
  return {
    action: kind === 'corrupt' ? 'quarantined_corrupt' : 'quarantined_incomplete',
    quarantinedFiles
  }
}

/**
 * 异步三态检测对侧区域主库数据存在性（Spec §2.3）：
 * - 使用 fs.lstatSync 排除符号链接；
 * - 经 SQLite 只读连接查 `genesis_complete` 标记；
 * - 遇 SQLITE_BUSY / IOERR / CANTOPEN 重试耗尽返回 `'unknown'`（绝不误报 `'absent'`）。
 */
export async function checkPeerRegionDataPresenceAsync(
  currentRegion: AppRegion,
  userDataDir: string,
  deps?: RegionDbProbeDeps
): Promise<{ peerRegion: AppRegion; status: PeerDataStatus }> {
  const peerRegion: AppRegion = currentRegion === 'cn' ? 'intl' : 'cn'
  if (!userDataDir) {
    return { peerRegion, status: 'unknown' }
  }
  const peerDbPath = path.join(userDataDir, `firefly-ai-folder_v4_${peerRegion}.db`)
  const outcome = await probeDatabaseGenesisReadOnly(peerDbPath, { deps })
  if (outcome === 'complete') {
    return { peerRegion, status: 'present' }
  }
  if (outcome === 'probe_failed') {
    return { peerRegion, status: 'unknown' }
  }
  return { peerRegion, status: 'absent' }
}
