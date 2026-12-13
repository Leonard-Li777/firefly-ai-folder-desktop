// @vitest-environment node

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

import {
  ERR_DB_PROBE_FAILED,
  GENESIS_COMPLETE_KEY,
  probeDatabaseGenesisReadOnly,
  quarantineDatabaseFiles,
  prepareRegionDatabaseBeforeOpen,
  checkPeerRegionDataPresenceAsync
} from '../region-db-probe'
import { resolveAndMigrateDatabasePath } from '../database'
import {
  _resetCachedInfoForTesting,
  applyConfirmedRegionState,
  type AppRegion
} from '../../../main/worktree-env'

function confirmRegion(region: AppRegion): void {
  applyConfirmedRegionState({
    version: 1,
    region,
    confirmedBy: 'login',
    confirmedAt: new Date().toISOString(),
    accountLinked: false
  })
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createRealSqliteDb(dbPath: string, withGenesisComplete: boolean): void {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
  if (withGenesisComplete) {
    db.prepare('INSERT OR REPLACE INTO system_config (key, value) VALUES (?, ?)').run(
      GENESIS_COMPLETE_KEY,
      '1'
    )
  }
  db.close()
}

describe('Ticket 02 · 分区数据库路径与只读探库/隔离/对侧三态检查', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    _resetCachedInfoForTesting()
    tmpDir = createTempDir('firefly-region-db-probe-')
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  describe('resolveAndMigrateDatabasePath', () => {
    it('按显式 region 返回 firefly-ai-folder_v4_{cn|intl}.db，无旧库静默接管', () => {
      expect(resolveAndMigrateDatabasePath(tmpDir, 'cn')).toBe(
        path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      )
      expect(resolveAndMigrateDatabasePath(tmpDir, 'intl')).toBe(
        path.join(tmpDir, 'firefly-ai-folder_v4_intl.db')
      )
    })

    it('未传 region 且区域未确认时强抛 ERR_REGION_UNRESOLVED', () => {
      expect(() => resolveAndMigrateDatabasePath(tmpDir)).toThrow(/ERR_REGION_UNRESOLVED/)
    })

    it('未传 region 但已确认区域时返回对应区域主库路径', () => {
      confirmRegion('intl')
      expect(resolveAndMigrateDatabasePath(tmpDir)).toBe(
        path.join(tmpDir, 'firefly-ai-folder_v4_intl.db')
      )
    })
  })

  describe('probeDatabaseGenesisReadOnly & prepareRegionDatabaseBeforeOpen', () => {
    it('文件不存在返回 missing_file，prepareRegionDatabaseBeforeOpen 返回 create', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      expect(await probeDatabaseGenesisReadOnly(dbPath)).toBe('missing_file')
      const res = await prepareRegionDatabaseBeforeOpen(dbPath)
      expect(res).toEqual({ action: 'create', quarantinedFiles: [] })
    })

    it('含 genesis_complete=1 的正常主库返回 complete 并复用', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(dbPath, true)

      expect(await probeDatabaseGenesisReadOnly(dbPath)).toBe('complete')
      const res = await prepareRegionDatabaseBeforeOpen(dbPath)
      expect(res).toEqual({ action: 'reuse', quarantinedFiles: [] })
    })

    it('只读探库遇 SQLITE_BUSY / SQLITE_IOERR 重试耗尽返回 ERR_DB_PROBE_FAILED 且绝不隔离', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(dbPath, true)
      fs.writeFileSync(`${dbPath}-wal`, 'wal-content')
      fs.writeFileSync(`${dbPath}-shm`, 'shm-content')

      const busyErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), {
        code: 'SQLITE_BUSY'
      })
      const openReadOnly = vi.fn(() => {
        throw busyErr
      })
      const sleep = vi.fn().mockResolvedValue(undefined)

      const outcome = await probeDatabaseGenesisReadOnly(dbPath, {
        deps: { openReadOnly, sleep, maxRetries: 3, retryDelayMs: 1 }
      })
      expect(outcome).toBe('probe_failed')
      expect(openReadOnly).toHaveBeenCalledTimes(3)
      expect(sleep).toHaveBeenCalledTimes(2)

      await expect(
        prepareRegionDatabaseBeforeOpen(dbPath, {
          deps: { openReadOnly, sleep, maxRetries: 2, retryDelayMs: 1 }
        })
      ).rejects.toMatchObject({ code: ERR_DB_PROBE_FAILED })

      // 绝不能隔离任何文件
      expect(fs.existsSync(dbPath)).toBe(true)
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true)
      expect(fs.existsSync(`${dbPath}-shm`)).toBe(true)
      expect(
        fs.readdirSync(tmpDir).filter(f => f.includes('.incomplete-') || f.includes('.corrupt-'))
      ).toEqual([])
    })

    it('缺 genesis_complete 标记时返回 incomplete 并隔离为 *.incomplete-<ts>', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(dbPath, false)

      expect(await probeDatabaseGenesisReadOnly(dbPath)).toBe('incomplete')

      const res = await prepareRegionDatabaseBeforeOpen(dbPath, {
        deps: { now: () => 1700000001234 }
      })
      expect(res.action).toBe('quarantined_incomplete')
      expect(res.quarantinedFiles).toEqual([`${dbPath}.incomplete-1700000001234`])
      expect(fs.existsSync(dbPath)).toBe(false)
      expect(fs.existsSync(`${dbPath}.incomplete-1700000001234`)).toBe(true)
    })

    it('SQLITE_CORRUPT / 非数据库文件同批次隔离 .db / -wal / -shm 三件套为 *.corrupt-<ts>', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_intl.db')
      fs.writeFileSync(dbPath, 'not-a-valid-sqlite-database-header-corrupted-bytes')
      fs.writeFileSync(`${dbPath}-wal`, 'corrupt-wal-bytes')
      fs.writeFileSync(`${dbPath}-shm`, 'corrupt-shm-bytes')

      expect(await probeDatabaseGenesisReadOnly(dbPath)).toBe('corrupt')

      const res = await prepareRegionDatabaseBeforeOpen(dbPath, {
        deps: { now: () => 1700000005678 }
      })
      expect(res.action).toBe('quarantined_corrupt')
      expect(res.quarantinedFiles).toEqual([
        `${dbPath}.corrupt-1700000005678`,
        `${dbPath}-wal.corrupt-1700000005678`,
        `${dbPath}-shm.corrupt-1700000005678`
      ])
      expect(fs.existsSync(dbPath)).toBe(false)
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(false)
      expect(fs.existsSync(`${dbPath}-shm`)).toBe(false)
      for (const q of res.quarantinedFiles) {
        expect(fs.existsSync(q)).toBe(true)
      }
    })

    it('quarantineDatabaseFiles 仅隔离普通文件，跳过符号链接', () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      fs.writeFileSync(dbPath, 'dummy')
      const fakeLstat = vi.fn((p: string) => {
        if (p === dbPath) {
          return { isSymbolicLink: () => true, isFile: () => false } as fs.Stats
        }
        throw new Error('ENOENT')
      })
      const renameSpy = vi.fn()
      const moved = quarantineDatabaseFiles(dbPath, 'corrupt', {
        lstatSync: fakeLstat,
        renameSync: renameSpy,
        now: () => 123
      })
      expect(moved).toEqual([])
      expect(renameSpy).not.toHaveBeenCalled()
    })

    it('Ticket 03: 非空 -wal 且 dirtyExit=true 均严禁调用 pragma(quick_check)，保持 O(1) 只读探库', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(dbPath, true)
      fs.writeFileSync(`${dbPath}-wal`, 'non-empty-wal-bytes')

      const pragmaSpy = vi.fn(() => 'ok')
      const openReadOnly = vi.fn(() => ({
        pragma: pragmaSpy,
        prepare: (sql: string) => ({
          get: () => {
            if (sql.includes('sqlite_master')) return { ok: 1 }
            return { value: '1' }
          }
        }),
        close: vi.fn()
      }))

      const outcome1 = await probeDatabaseGenesisReadOnly(dbPath, {
        deps: { openReadOnly }
      })
      const outcome2 = await probeDatabaseGenesisReadOnly(dbPath, {
        dirtyExit: true,
        deps: { openReadOnly }
      })

      expect(outcome1).toBe('complete')
      expect(outcome2).toBe('complete')
      expect(pragmaSpy).not.toHaveBeenCalled()
    })

    it('Ticket 03: SQLITE_READONLY_RECOVERY / SQLITE_IOERR 绝不误判为 corrupt', async () => {
      const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(dbPath, true)

      const recoveryErr = Object.assign(
        new Error('SQLITE_READONLY_RECOVERY: wal recovery needed'),
        {
          code: 'SQLITE_READONLY_RECOVERY'
        }
      )
      const openReadOnly = vi.fn(() => {
        throw recoveryErr
      })

      const outcome = await probeDatabaseGenesisReadOnly(dbPath, {
        deps: { openReadOnly, maxRetries: 2, retryDelayMs: 1 }
      })
      expect(outcome).toBe('probe_failed')
    })
  })

  describe('checkPeerRegionDataPresenceAsync', () => {
    it('对侧主库含 genesis_complete=1 返回 present', async () => {
      const peerPath = path.join(tmpDir, 'firefly-ai-folder_v4_intl.db')
      createRealSqliteDb(peerPath, true)

      const res = await checkPeerRegionDataPresenceAsync('cn', tmpDir)
      expect(res).toEqual({ peerRegion: 'intl', status: 'present' })
    })

    it('对侧主库缺失或未完成创世返回 absent', async () => {
      const res1 = await checkPeerRegionDataPresenceAsync('cn', tmpDir)
      expect(res1).toEqual({ peerRegion: 'intl', status: 'absent' })

      const peerPath = path.join(tmpDir, 'firefly-ai-folder_v4_intl.db')
      createRealSqliteDb(peerPath, false)
      const res2 = await checkPeerRegionDataPresenceAsync('cn', tmpDir)
      expect(res2).toEqual({ peerRegion: 'intl', status: 'absent' })
    })

    it('对侧探库遇 SQLITE_IOERR 重试耗尽返回 unknown（绝不误报 absent）', async () => {
      const peerPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
      createRealSqliteDb(peerPath, true)

      const ioErr = Object.assign(new Error('SQLITE_IOERR: disk I/O error'), {
        code: 'SQLITE_IOERR'
      })
      const res = await checkPeerRegionDataPresenceAsync('intl', tmpDir, {
        openReadOnly: () => {
          throw ioErr
        },
        sleep: vi.fn().mockResolvedValue(undefined),
        maxRetries: 2,
        retryDelayMs: 1
      })
      expect(res).toEqual({ peerRegion: 'cn', status: 'unknown' })
    })
  })
})
