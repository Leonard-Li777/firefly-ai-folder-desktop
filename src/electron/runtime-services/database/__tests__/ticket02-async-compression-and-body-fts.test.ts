import Database from 'better-sqlite3'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    getLocale: () => 'zh-CN',
    on: () => {},
    once: () => {}
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private store = new Map<string, any>()
    get(key: string) {
      return this.store.get(key)
    }
    set(key: string, val: any) {
      this.store.set(key, val)
    }
    delete(key: string) {
      this.store.delete(key)
    }
    clear() {
      this.store.clear()
    }
  }
}))

import { FileDao, StaleWriteError } from '../dao/file-dao'
import { FtsProjectionService } from '../fts-projection'
import { compressJson, compressText, decompressText } from '../../../utils/text-compressor'
import {
  _resetDirtyExitSentinelForTesting,
  clearSessionSentinelsSync,
  getSessionSentinelPaths,
  hasPendingDirtyExitCheck,
  initSessionSentinelsOnStartup,
  removeCheckingSentinelSync,
  wasDirtyExitDetectedThisSession
} from '../dirty-exit-sentinel'
import {
  FTS_SYNC_MAX_SAMPLED_CHARS,
  flushFtsSync,
  flushFtsSyncAsync,
  getBodyFtsSidecarPath,
  getDeadLetterBodyFtsCount,
  getPendingBodyFtsSyncCount,
  hasPendingBodyFtsTruncation,
  isDeadLetterBodyFingerprint,
  queueBodyFtsSync,
  resetFtsSyncStateForTest,
  runBodyFtsReconcileNow,
  setFtsSyncTestHooks
} from '../../analysis-queue-service/fts-sync-hooks'
import {
  STALE_WRITE_MAX_RETRIES,
  handleStaleWriteError
} from '../../analysis-queue-service/file-processor/save-local-cache-result'
import { databaseService } from '../database-service'
import { logger } from '@firefly/shared'

function createMinimalTicket02Db(dbPath: string): Database.Database {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE system_config (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT UNIQUE NOT NULL,
      smart_name TEXT,
      raw_smart_name TEXT,
      smart_name_source TEXT,
      smart_name_template_source TEXT,
      size INTEGER DEFAULT 0,
      extension TEXT,
      file_group TEXT,
      author TEXT,
      language TEXT,
      description TEXT,
      thumbnail_path TEXT,
      analysis_stage INTEGER DEFAULT 0,
      is_hit INTEGER DEFAULT 0,
      last_hit_at TEXT,
      sync_status INTEGER DEFAULT 0,
      pinyin_state INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      modified_at TEXT DEFAULT CURRENT_TIMESTAMP,
      accessed_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content BLOB,
      multimodal_content BLOB,
      ocr BLOB,
      lrc BLOB,
      asr BLOB,
      exif BLOB,
      analysis_stats TEXT,
      quality_score REAL,
      quality_confidence REAL,
      quality_criteria TEXT,
      quality_reasoning TEXT,
      grouping_reason TEXT,
      grouping_confidence REAL,
      meta TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      directory_id INTEGER DEFAULT 1,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      thumbnail_path TEXT,
      is_analyzed INTEGER DEFAULT 0,
      last_analyzed_at TEXT,
      analysis_status TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      modified_at TEXT DEFAULT CURRENT_TIMESTAMP,
      accessed_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(workspace_id, path)
    );
    CREATE VIRTUAL TABLE files_meta_fts USING fts5(
      file_fingerprint UNINDEXED,
      name,
      smart_name,
      description,
      author,
      tokenize='unicode61'
    );
    CREATE VIRTUAL TABLE files_body_fts USING fts5(
      file_fingerprint UNINDEXED,
      content,
      multimodal_content,
      ocr,
      lrc,
      asr,
      content='',
      contentless_delete=1,
      tokenize='unicode61'
    );
    CREATE VIRTUAL TABLE files_pinyin_fts USING fts5(
      file_fingerprint UNINDEXED,
      name_py,
      smart_name_py,
      description_py,
      tags_py,
      src_hash UNINDEXED,
      tokenize='unicode61'
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      tag_code TEXT NOT NULL
    );
  `)
  return db
}

function seedFile(
  db: Database.Database,
  opts: {
    workspaceId?: number
    fingerprint: string
    path: string
    name: string
    content?: string | Buffer | null
    exif?: Record<string, any> | null
    lastAnalyzedAt?: string | null
  }
): { fileId: number; pathId: number } {
  const wsId = opts.workspaceId ?? 1
  const contentVal = Buffer.isBuffer(opts.content)
    ? opts.content
    : typeof opts.content === 'string'
      ? compressText(opts.content)
      : null
  const exifVal = opts.exif ? compressJson(opts.exif) : null

  const fileRes = db
    .prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension)
       VALUES (?, ?, 1024, '.txt')`
    )
    .run(opts.fingerprint, opts.name)
  if (contentVal !== null || exifVal !== null) {
    db.prepare(
      `INSERT OR REPLACE INTO file_contents (file_fingerprint, content, exif)
       VALUES (?, ?, ?)`
    ).run(opts.fingerprint, contentVal, exifVal)
  }
  const wfRes = db
    .prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, path, name, is_analyzed, last_analyzed_at)
       VALUES (?, ?, ?, ?, 0, ?)`
    )
    .run(wsId, opts.fingerprint, opts.path, opts.name, opts.lastAnalyzedAt ?? null)

  return {
    fileId: Number(fileRes.lastInsertRowid),
    pathId: Number(wfRes.lastInsertRowid)
  }
}

/**
 * 将真实的内存/临时 SQLite 连接挂载到 databaseService 单例（并在 afterEach 还原），
 * 使 fts-sync-hooks.ts 与 query-proxy.ts 走真实 SQLite 路径而非 mock。
 */
function mountDbOnService(db: Database.Database, dbPath: string) {
  const svc = databaseService as any
  const orig = {
    _db: svc._db,
    dbPath: svc.dbPath,
    dbEpoch: svc.dbEpoch,
    isQuarantined: svc.isQuarantined,
    fileDao: svc.fileDao,
    bodyFtsDirtyHook: svc.bodyFtsDirtyHook,
    beforeCloseHook: svc.beforeCloseHook
  }

  svc._db = db
  svc.dbPath = dbPath
  svc.dbEpoch = (svc.dbEpoch ?? 0) + 1
  svc.isQuarantined = false
  svc.fileDao = new FileDao(db, {
    getDbEpoch: () => svc.dbEpoch,
    getBodyFtsDirtyHook: () => svc.bodyFtsDirtyHook
  })

  return () => {
    svc._db = orig._db
    svc.dbPath = orig.dbPath
    svc.dbEpoch = orig.dbEpoch
    svc.isQuarantined = orig.isQuarantined
    svc.fileDao = orig.fileDao
    svc.bodyFtsDirtyHook = orig.bodyFtsDirtyHook
    svc.beforeCloseHook = orig.beforeCloseHook
  }
}

describe('Ticket 02: 两段式 updateFileAnalysisResult + 双代际冷正文 FTS + 消费侧契约', () => {
  let tmpDir: string
  let dbPath: string
  let db: Database.Database
  let restoreService: (() => void) | null = null

  beforeEach(() => {
    resetFtsSyncStateForTest()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ticket02-'))
    dbPath = path.join(tmpDir, 'test-main.db')
    db = createMinimalTicket02Db(dbPath)
    restoreService = mountDbOnService(db, dbPath)
  })

  afterEach(() => {
    setFtsSyncTestHooks(null)
    resetFtsSyncStateForTest()
    restoreService?.()
    restoreService = null
    try {
      if (db.open) db.close()
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    vi.restoreAllMocks()
  })

  it('AC1: 同 pathId 并发写入串行化保留双方 EXIF 合并，且异常后正确释放尾节点锁', async () => {
    const { pathId } = seedFile(db, {
      fingerprint: 'fp_ac1',
      path: '/ws/a.txt',
      name: 'a.txt',
      exif: { existing: 'keep' }
    })

    const dirtyCalls: Array<{ fp: string; epoch: number }> = []
    const dao = new FileDao(db, {
      getDbEpoch: () => 1,
      getBodyFtsDirtyHook: () => (fp, epoch) => dirtyCalls.push({ fp, epoch })
    })

    const [r1, r2] = await Promise.all([
      dao.updateFileAnalysisResult(String(pathId), {
        contentHash: 'fp_ac1',
        metadata: { camera: 'Leica' },
        content: '第一段并发长正文内容'.repeat(20)
      }),
      dao.updateFileAnalysisResult(String(pathId), {
        contentHash: 'fp_ac1',
        metadata: { lens: '50mm' },
        description: '更新描述'
      })
    ])
    expect(r1).toBeUndefined()
    expect(r2).toBeUndefined()

    const row = db
      .prepare(
        `SELECT fc.exif, f.description
         FROM files f LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
         WHERE f.file_fingerprint = ?`
      )
      .get('fp_ac1') as { exif: Buffer; description: string }
    const mergedExif = JSON.parse(decompressText(row.exif)!)
    expect(mergedExif.existing).toBe('keep')
    expect(mergedExif.camera).toBe('Leica')
    expect(mergedExif.lens).toBe('50mm')
    expect(row.description).toBe('更新描述')
    // 只有含 5 个正文字段之一的写入才触发 onBodyFtsDirty（第二次仅改 metadata/description 不触发）
    expect(dirtyCalls).toEqual([{ fp: 'fp_ac1', epoch: 1 }])

    // 注入一次异常，确认 finally 释放尾节点后同 pathId 后续写入不被卡死
    let failOnce = true
    dao.setTestHooks({
      beforeTx: () => {
        if (failOnce) {
          failOnce = false
          throw new Error('injected transient error')
        }
      }
    })
    await expect(
      dao.updateFileAnalysisResult(String(pathId), {
        contentHash: 'fp_ac1',
        description: 'should fail'
      })
    ).rejects.toThrow('injected transient error')

    dao.setTestHooks(null)
    await dao.updateFileAnalysisResult(String(pathId), {
      contentHash: 'fp_ac1',
      description: 'recovered after reject'
    })
    const afterRow = db
      .prepare('SELECT description FROM files WHERE file_fingerprint = ?')
      .get('fp_ac1') as { description: string }
    expect(afterRow.description).toBe('recovered after reject')
  })

  it('AC2: 行删正常返回不复活、EXIF CAS 冲突重试复用正文、3次耗尽/指纹漂移/关库抛 StaleWriteError、smartName 事务内去重', async () => {
    let currentEpoch = 10
    const dao = new FileDao(db, {
      getDbEpoch: () => currentEpoch,
      getBodyFtsDirtyHook: () => () => {}
    })

    // 2.1 外部 EXIF 并发修改触发 1 次 CAS 重试后成功，且保留本次正文
    const { pathId: pCas } = seedFile(db, {
      fingerprint: 'fp_cas_ok',
      path: '/ws/cas.txt',
      name: 'cas.txt',
      exif: { v: 1 }
    })
    let injectedOnce = false
    dao.setTestHooks({
      beforeTx: ({ attempt }) => {
        if (attempt === 0 && !injectedOnce) {
          injectedOnce = true
          db.prepare('UPDATE file_contents SET exif = ? WHERE file_fingerprint = ?').run(
            compressJson({ v: 2, external: true }),
            'fp_cas_ok'
          )
        }
      }
    })
    await dao.updateFileAnalysisResult(String(pCas), {
      contentHash: 'fp_cas_ok',
      metadata: { mine: 'yes' },
      content: '重试后应完整落盘的正文内容'.repeat(15)
    })
    const casRow = db
      .prepare('SELECT exif, content FROM file_contents WHERE file_fingerprint = ?')
      .get('fp_cas_ok') as { exif: Buffer; content: Buffer }
    expect(JSON.parse(decompressText(casRow.exif)!)).toMatchObject({
      v: 2,
      external: true,
      mine: 'yes'
    })
    expect(decompressText(casRow.content)).toContain('重试后应完整落盘的正文内容')

    // 2.2 连续 3 次 EXIF 冲突 → StaleWriteError('cas_exhausted')
    dao.setTestHooks({
      beforeTx: ({ attempt }) => {
        db.prepare('UPDATE file_contents SET exif = ? WHERE file_fingerprint = ?').run(
          compressJson({ v: 100 + attempt }),
          'fp_cas_ok'
        )
      }
    })
    await expect(
      dao.updateFileAnalysisResult(String(pCas), {
        contentHash: 'fp_cas_ok',
        metadata: { conflict: true }
      })
    ).rejects.toMatchObject({
      name: 'StaleWriteError',
      reason: 'cas_exhausted'
    })

    // 2.3 行在事务前被删除 → 正常返回，不复活
    const { pathId: pDel } = seedFile(db, {
      fingerprint: 'fp_del',
      path: '/ws/del.txt',
      name: 'del.txt'
    })
    dao.setTestHooks({
      beforeTx: () => {
        db.prepare('DELETE FROM workspace_files WHERE id = ?').run(pDel)
        db.prepare('DELETE FROM files WHERE file_fingerprint = ?').run('fp_del')
      }
    })
    await expect(
      dao.updateFileAnalysisResult(String(pDel), {
        contentHash: 'fp_del',
        description: 'should not resurrect'
      })
    ).resolves.toBeUndefined()
    expect(
      db.prepare('SELECT 1 FROM files WHERE file_fingerprint = ?').get('fp_del')
    ).toBeUndefined()

    // 2.4 指纹漂移 → StaleWriteError('fingerprint_drifted')
    const { pathId: pDrift } = seedFile(db, {
      fingerprint: 'fp_old',
      path: '/ws/drift.txt',
      name: 'drift.txt'
    })
    dao.setTestHooks({
      beforeTx: () => {
        db.prepare('UPDATE workspace_files SET file_fingerprint = ? WHERE id = ?').run(
          'fp_new',
          pDrift
        )
      }
    })
    await expect(
      dao.updateFileAnalysisResult(String(pDrift), {
        contentHash: 'fp_old',
        description: 'drifted'
      })
    ).rejects.toMatchObject({
      name: 'StaleWriteError',
      reason: 'fingerprint_drifted'
    })

    // 2.5 连接代际变更（关库/重连） → StaleWriteError('db_closed')
    const { pathId: pClosed } = seedFile(db, {
      fingerprint: 'fp_closed',
      path: '/ws/closed.txt',
      name: 'closed.txt'
    })
    dao.setTestHooks({
      beforeTx: () => {
        currentEpoch += 1
      }
    })
    await expect(
      dao.updateFileAnalysisResult(String(pClosed), {
        contentHash: 'fp_closed',
        description: 'closed'
      })
    ).rejects.toMatchObject({
      name: 'StaleWriteError',
      reason: 'db_closed'
    })

    // 2.6 同工作区两文件并发写相同 smartName → 事务内 resolveUniqueSmartName 去重
    dao.setTestHooks(null)
    const { pathId: pN1 } = seedFile(db, {
      workspaceId: 7,
      fingerprint: 'fp_name_1',
      path: '/ws7/1.txt',
      name: '1.txt'
    })
    const { pathId: pN2 } = seedFile(db, {
      workspaceId: 7,
      fingerprint: 'fp_name_2',
      path: '/ws7/2.txt',
      name: '2.txt'
    })
    await Promise.all([
      dao.updateFileAnalysisResult(String(pN1), {
        contentHash: 'fp_name_1',
        smartName: '季度报告.pdf'
      }),
      dao.updateFileAnalysisResult(String(pN2), {
        contentHash: 'fp_name_2',
        smartName: '季度报告.pdf'
      })
    ])
    const names = (
      db
        .prepare(
          `SELECT smart_name FROM files WHERE file_fingerprint IN ('fp_name_1', 'fp_name_2') ORDER BY smart_name`
        )
        .all() as Array<{ smart_name: string }>
    ).map(r => r.smart_name)
    expect(new Set(names).size).toBe(2)
    expect(names).toContain('季度报告.pdf')
  })

  it('AC3: 悬挂解压期间同步 flushFtsSync() 合并 pending ∪ inFlight 落盘 v2，陈旧异步 v1 被双代际丢弃', async () => {
    const { fileId: raceFileId } = seedFile(db, {
      fingerprint: 'fp_race',
      path: '/ws/race.txt',
      name: 'race.txt',
      content: 'alpha_v1_unique_token '.repeat(20)
    })

    let releaseAfterDecode!: () => void
    const pausedInDecode = new Promise<void>(resolve => {
      setFtsSyncTestHooks({
        afterDecode: async () => {
          resolve()
          await new Promise<void>(r => {
            releaseAfterDecode = r
          })
        }
      })
    })

    queueBodyFtsSync('fp_race', databaseService.getDbEpoch())
    const asyncFlush = flushFtsSyncAsync()
    await pausedInDecode

    // 异步正在悬挂解压 v1 时，主表更新为 v2 并再次入队（永不对 inFlight 去重）
    db.prepare('UPDATE file_contents SET content = ? WHERE file_fingerprint = ?').run(
      compressText('beta_v2_unique_token '.repeat(20)),
      'fp_race'
    )
    queueBodyFtsSync('fp_race', databaseService.getDbEpoch())
    expect(getPendingBodyFtsSyncCount()).toBe(1)

    // 同步排空（模拟关库/切区）：ftsFlushEpoch++ 并合并 pending ∪ inFlight，同步写入 v2
    const syncRes = flushFtsSync({ reason: 'close' })
    expect(syncRes.truncated).toBe(false)

    // 放行悬挂的异步 v1：写前复检 ftsFlushEpoch 失配，直接丢弃，绝不覆盖 v2
    releaseAfterDecode()
    await asyncFlush

    const hitV2 = db
      .prepare(`SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH 'beta_v2_unique_token'`)
      .all() as Array<{ rowid: number }>
    const hitV1 = db
      .prepare(
        `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH 'alpha_v1_unique_token'`
      )
      .all() as Array<{ rowid: number }>
    expect(hitV2.map(r => r.rowid)).toEqual([raceFileId])
    expect(hitV1).toHaveLength(0)
  })

  it('AC4: quarantine 进出绝不自增 dbEpoch，隔离期间回插 pending 并在解除后恢复落盘', async () => {
    const { fileId: quarFileId } = seedFile(db, {
      fingerprint: 'fp_quar',
      path: '/ws/quar.txt',
      name: 'quar.txt',
      content: 'quarantine_recovery_keyword '.repeat(15)
    })

    const epochBefore = databaseService.getDbEpoch()
    ;(databaseService as any).isQuarantined = true
    expect(databaseService.getDbEpoch()).toBe(epochBefore)

    queueBodyFtsSync('fp_quar', epochBefore)
    await flushFtsSyncAsync()
    // 隔离态未丢弃，留在 pending
    expect(getPendingBodyFtsSyncCount()).toBe(1)

    // 解除 quarantine（dbEpoch 仍保持不变）
    ;(databaseService as any).isQuarantined = false
    expect(databaseService.getDbEpoch()).toBe(epochBefore)

    await flushFtsSyncAsync()
    expect(getPendingBodyFtsSyncCount()).toBe(0)
    const rows = db
      .prepare(
        `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH 'quarantine_recovery_keyword'`
      )
      .all() as Array<{ rowid: number }>
    expect(rows.map(r => r.rowid)).toEqual([quarFileId])
  })

  it('AC5: 坏 BLOB 入死信隔离不阻塞好行、再入队清死信可恢复，且 >128K 采样字符自动切分短事务', async () => {
    seedFile(db, {
      fingerprint: 'fp_bad',
      path: '/ws/bad.txt',
      name: 'bad.txt',
      content: Buffer.from([0x01, 0xff, 0x00, 0xaa, 0xbb, 0xcc])
    })
    seedFile(db, {
      fingerprint: 'fp_good',
      path: '/ws/good.txt',
      name: 'good.txt',
      content: 'healthy_row_token '.repeat(20)
    })

    const epoch = databaseService.getDbEpoch()
    queueBodyFtsSync('fp_bad', epoch)
    queueBodyFtsSync('fp_good', epoch)
    await flushFtsSyncAsync()

    expect(isDeadLetterBodyFingerprint('fp_bad')).toBe(true)
    expect(getDeadLetterBodyFtsCount()).toBe(1)
    expect(getPendingBodyFtsSyncCount()).toBe(0)
    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'healthy_row_token'`
        )
        .all()
    ).toHaveLength(1)

    // 修复坏行并重新入队 → 入口清死信 → 下次 flush 成功索引
    db.prepare('UPDATE file_contents SET content = ? WHERE file_fingerprint = ?').run(
      compressText('repaired_bad_row_token '.repeat(20)),
      'fp_bad'
    )
    queueBodyFtsSync('fp_bad', epoch)
    expect(isDeadLetterBodyFingerprint('fp_bad')).toBe(false)
    await flushFtsSyncAsync()
    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'repaired_bad_row_token'`
        )
        .all()
    ).toHaveLength(1)

    // 3 篇各 60K 采样字符（合计 ~180K > 128K）→ 必须切分为 >= 2 次短事务且每批 <= 128K
    const writtenSlices: number[] = []
    setFtsSyncTestHooks({
      onBatchWritten: ({ totalSampledChars }) => {
        writtenSlices.push(totalSampledChars)
      }
    })
    for (let i = 1; i <= 3; i++) {
      const fp = `fp_big_${i}`
      seedFile(db, {
        fingerprint: fp,
        path: `/ws/big_${i}.txt`,
        name: `big_${i}.txt`,
        content: `bigtoken${i} `.repeat(6000) // ~60K chars
      })
      queueBodyFtsSync(fp, epoch)
    }
    await flushFtsSyncAsync()
    expect(writtenSlices.length).toBeGreaterThanOrEqual(2)
    for (const chars of writtenSlices) {
      expect(chars).toBeLessThanOrEqual(FTS_SYNC_MAX_SAMPLED_CHARS)
    }
  })

  it('AC6: 同步排空截断原子写侧车 + 保留 .session.alive.checking + 损坏 JSON 降级轨道 B 增量对账', async () => {
    const epoch = databaseService.getDbEpoch()
    seedFile(db, {
      fingerprint: 'fp_trunc_1',
      path: '/ws/t1.txt',
      name: 't1.txt',
      content: 'trunc_token_one '.repeat(20),
      lastAnalyzedAt: new Date().toISOString()
    })
    seedFile(db, {
      fingerprint: 'fp_trunc_2',
      path: '/ws/t2.txt',
      name: 't2.txt',
      content: 'trunc_token_two '.repeat(20),
      lastAnalyzedAt: new Date().toISOString()
    })

    queueBodyFtsSync('fp_trunc_1', epoch)
    queueBodyFtsSync('fp_trunc_2', epoch)

    // budgetMs=0 强制截断
    const res = flushFtsSync({ budgetMs: 0, reason: 'close' })
    expect(res.truncated).toBe(true)
    expect(res.remainingCount).toBe(2)
    expect(hasPendingBodyFtsTruncation()).toBe(true)

    const sidecarPath = getBodyFtsSidecarPath(dbPath)
    expect(fs.existsSync(sidecarPath)).toBe(true)
    const sidecarJson = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    expect(sidecarJson.fingerprints).toEqual(expect.arrayContaining(['fp_trunc_1', 'fp_trunc_2']))
    // 确认无残留 .tmp 临时文件
    const dirEntries = fs.readdirSync(tmpDir)
    expect(dirEntries.some(f => f.includes('.fts-pending.json.tmp'))).toBe(false)

    // 截断时 clearSessionSentinelsSync 删 .session.alive 但保留 .session.alive.checking
    const userDataDir = path.join(tmpDir, 'userData')
    initSessionSentinelsOnStartup(userDataDir, { singleInstanceLockHeld: true, forceReinit: true })
    clearSessionSentinelsSync(userDataDir, {
      singleInstanceLockHeld: true,
      preserveCheckingSentinel: hasPendingBodyFtsTruncation()
    })
    const { alivePath, checkingPath } = getSessionSentinelPaths(userDataDir)
    expect(fs.existsSync(alivePath)).toBe(false)
    expect(fs.existsSync(checkingPath)).toBe(true)

    // 故意破坏侧车 JSON，验证 runBodyFtsReconcileNow 静默丢弃并降级轨道 B 找回缺失行
    fs.writeFileSync(sidecarPath, '{corrupt json!!!', 'utf8')
    // 先把一个已有行写入 FTS 且时间早于 lastCleanFlushAt，确认轨道 B 只查增量/缺失行
    const oldTime = '2020-01-01T00:00:00.000Z'
    const { fileId: oldFileId } = seedFile(db, {
      fingerprint: 'fp_already_indexed',
      path: '/ws/old.txt',
      name: 'old.txt',
      content: 'old_indexed_token '.repeat(20),
      lastAnalyzedAt: oldTime
    })
    new FtsProjectionService(db).syncBodyFts(oldFileId, {
      fileFingerprint: 'fp_already_indexed',
      content: 'old_indexed_token'
    })
    databaseService.recordBodyFtsCleanFlushAt('2026-01-01T00:00:00.000Z')

    const reconcileRes = await runBodyFtsReconcileNow()
    expect(reconcileRes.trackACount).toBe(0)
    expect(reconcileRes.trackBCount).toBeGreaterThanOrEqual(2)
    expect(fs.existsSync(sidecarPath)).toBe(false)

    await flushFtsSyncAsync()
    const recovered1 = db
      .prepare(
        `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'trunc_token_one'`
      )
      .all()
    const recovered2 = db
      .prepare(
        `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'trunc_token_two'`
      )
      .all()
    expect(recovered1).toHaveLength(1)
    expect(recovered2).toHaveLength(1)
  })

  it('AC7: StaleWriteError 消费侧 3 种 reason 流转（db_closed 静默中止；drifted/cas_exhausted 归还队列并受重试上限约束）', () => {
    const errorLogSpy = vi.spyOn(logger, 'error')
    const statusCalls: Array<{ id: string; status: string; progress: number }> = []
    const onStatus = (id: string, status: 'pending' | 'failed', progress: number) => {
      statusCalls.push({ id, status, progress })
    }

    // 1. db_closed → 抛 AbortError，不打 error 日志，不标记 failed
    let caughtDbClosed: any
    try {
      handleStaleWriteError(
        new StaleWriteError('db_closed', 'closed'),
        { id: 'item-1', name: 'a.txt' },
        onStatus
      )
    } catch (e) {
      caughtDbClosed = e
    }
    expect(caughtDbClosed?.name).toBe('AbortError')
    expect(caughtDbClosed?.staleWriteResolution?.action).toBe('aborted_db_closed')
    expect(errorLogSpy).not.toHaveBeenCalled()
    expect(statusCalls).toHaveLength(0)

    // 2. fingerprint_drifted / cas_exhausted 在重试上限内 → 归还 pending(0) + AbortError
    let retryCounter = 0
    vi.spyOn(databaseService as any, 'incrementQueueRetryCount').mockImplementation(() => {
      retryCounter += 1
      return retryCounter
    })

    for (let i = 1; i <= STALE_WRITE_MAX_RETRIES; i++) {
      const reason = i % 2 === 1 ? 'fingerprint_drifted' : 'cas_exhausted'
      let caught: any
      try {
        handleStaleWriteError(
          new StaleWriteError(reason, `stale ${i}`),
          { id: 'item-2', name: 'b.txt' },
          onStatus
        )
      } catch (e) {
        caught = e
      }
      expect(caught?.name).toBe('AbortError')
      expect(caught?.staleWriteResolution?.action).toBe('requeued')
      expect(caught?.staleWriteResolution?.retryCount).toBe(i)
    }
    expect(statusCalls.filter(c => c.status === 'pending' && c.progress === 0)).toHaveLength(
      STALE_WRITE_MAX_RETRIES
    )
    expect(errorLogSpy).not.toHaveBeenCalled()

    // 3. 超过重试上限 → 标记 failed 并抛出原始 StaleWriteError
    let caughtExhausted: any
    try {
      handleStaleWriteError(
        new StaleWriteError('cas_exhausted', 'exceeded'),
        { id: 'item-2', name: 'b.txt' },
        onStatus
      )
    } catch (e) {
      caughtExhausted = e
    }
    expect(caughtExhausted).toBeInstanceOf(StaleWriteError)
    expect(caughtExhausted?.staleWriteResolution?.action).toBe('retry_exhausted')
    expect(statusCalls[statusCalls.length - 1]).toMatchObject({ id: 'item-2', status: 'failed' })
  })

  it('AC8: 退出双阶段 checkpoint 截断后再触发空队列 close，不覆写 hasPendingBodyFtsTruncation 哨兵保留标记', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-t2-ac8-'))
    const dbPath = path.join(tmpDir, 'quit-trunc.sqlite')
    try {
      vi.spyOn(databaseService as any, 'getDbPath').mockReturnValue(dbPath)
      vi.spyOn(databaseService as any, 'getDbEpoch').mockReturnValue(1)
      vi.spyOn(databaseService as any, 'syncBodyFtsSyncByFingerprints').mockImplementation(
        (fps: string[], budgetMs: number) => ({
          processed: budgetMs > 0 ? fps : [],
          remaining: budgetMs <= 0 ? [...fps] : [],
          failed: []
        })
      )

      queueBodyFtsSync('fp_quit_trunc_1', 1)

      // 1. checkpointBeforeClose 阶段触发首次 flushFtsSync，因 0ms 预算发生截断
      const first = flushFtsSync({ reason: 'checkpoint', budgetMs: 0 })
      expect(first.truncated).toBe(true)
      expect(first.remainingCount).toBe(1)
      expect(hasPendingBodyFtsTruncation()).toBe(true)

      // 2. databaseService.close 阶段紧接着触发第二次空队列 flushFtsSync，必须保留截断标记
      const second = flushFtsSync({ reason: 'close' })
      expect(second.truncated).toBe(true)
      expect(second.remainingCount).toBe(0)
      expect(hasPendingBodyFtsTruncation()).toBe(true)

      // 侧车文件仍完整存在
      expect(fs.existsSync(`${dbPath}.fts-pending.json`)).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('P0-1: 非空二次 flushFtsSync 排空内存快照时严禁删除既有侧车或清除 lastTruncationPending', () => {
    const epoch = databaseService.getDbEpoch()
    seedFile(db, {
      fingerprint: 'fp_p01_first',
      path: '/ws/p01-1.txt',
      name: 'p01-1.txt',
      content: 'p01_first_token '.repeat(20)
    })
    seedFile(db, {
      fingerprint: 'fp_p01_second',
      path: '/ws/p01-2.txt',
      name: 'p01-2.txt',
      content: 'p01_second_token '.repeat(20)
    })
    const baselineTs = '2026-01-01T00:00:00.000Z'
    databaseService.recordBodyFtsCleanFlushAt(baselineTs)

    // 1. 首次 flush 0ms 截断，写盘侧车
    queueBodyFtsSync('fp_p01_first', epoch)
    const first = flushFtsSync({ reason: 'checkpoint', budgetMs: 0 })
    expect(first.truncated).toBe(true)
    expect(hasPendingBodyFtsTruncation()).toBe(true)
    const sidecarPath = getBodyFtsSidecarPath(dbPath)
    expect(fs.existsSync(sidecarPath)).toBe(true)

    // 2. 期间新入队一条并在第二次 flush 充足预算排空，不得删除既有侧车、不得清零截断标记、不得推进 cleanFlushAt
    queueBodyFtsSync('fp_p01_second', epoch)
    const second = flushFtsSync({ reason: 'close', budgetMs: 1_500 })
    expect(second.truncated).toBe(true)
    expect(second.remainingCount).toBe(0)
    expect(hasPendingBodyFtsTruncation()).toBe(true)
    expect(fs.existsSync(sidecarPath)).toBe(true)
    const parsedSidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    expect(parsedSidecar.fingerprints).toContain('fp_p01_first')
    expect(databaseService.getBodyFtsLastCleanFlushAt()).toBe(baselineTs)
  })

  it('P1-1: queueBodyFtsSync 忽略陈旧或与当前连接不匹配的 dbEpoch，不误清现役待刷队列', () => {
    const currentEpoch = databaseService.getDbEpoch()
    queueBodyFtsSync('fp_p11_active', currentEpoch)
    expect(getPendingBodyFtsSyncCount()).toBe(1)

    // 旧代际回调晚到：必须静默忽略且保留现役队列
    queueBodyFtsSync('fp_p11_stale_old', currentEpoch - 1)
    expect(getPendingBodyFtsSyncCount()).toBe(1)

    // 与 databaseService.getDbEpoch() 不一致的未来代际：同样忽略
    queueBodyFtsSync('fp_p11_mismatch', currentEpoch + 1)
    expect(getPendingBodyFtsSyncCount()).toBe(1)
  })

  it('P1-3: runBodyFtsReconcileNow 仅在回灌且 flushFtsSyncAsync 在同代际干净完成后删除侧车', async () => {
    seedFile(db, {
      fingerprint: 'fp_p13_recover',
      path: '/ws/p13.txt',
      name: 'p13.txt',
      content: 'p13_reconcile_unique_token '.repeat(20)
    })
    const sidecarPath = getBodyFtsSidecarPath(dbPath)
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({ version: 1, fingerprints: ['fp_p13_recover'] }),
      'utf8'
    )

    // 1. 隔离态下对账：flush 被 quarantine 中止，侧车必须保留不得提前删除
    ;(databaseService as any).isQuarantined = true
    const quarantinedRes = await runBodyFtsReconcileNow()
    expect(quarantinedRes.trackACount).toBe(1)
    expect(fs.existsSync(sidecarPath)).toBe(true)

    // 2. 解除隔离后重新对账：flush 在同 dbEpoch 干净完成，侧车删除且 FTS 可命中
    ;(databaseService as any).isQuarantined = false
    const recoveredRes = await runBodyFtsReconcileNow()
    expect(recoveredRes.trackACount).toBe(1)
    expect(fs.existsSync(sidecarPath)).toBe(false)
    expect(hasPendingBodyFtsTruncation()).toBe(false)

    const hits = db
      .prepare(
        `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'p13_reconcile_unique_token'`
      )
      .all()
    expect(hits).toHaveLength(1)
  })

  it('P1-5: resetFileAnalysis 与 resetWorkspaceDirectoryAnalysis 事务内同步清理 files_body_fts', async () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_directories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT UNIQUE NOT NULL,
        is_analyzed INTEGER DEFAULT 0,
        context_analysis TEXT,
        last_analyzed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS analysis_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER,
        item_type TEXT
      );
      CREATE TABLE IF NOT EXISTS file_video_segments (
        file_fingerprint TEXT
      );
      CREATE TABLE IF NOT EXISTS file_video_chunks (
        file_fingerprint TEXT,
        chunk_index INTEGER
      );
    `)
    for (const ddl of [
      `ALTER TABLE workspace_files ADD COLUMN analysis_error TEXT`,
      `ALTER TABLE files ADD COLUMN canonical_vector_state TEXT`,
      `ALTER TABLE files ADD COLUMN canonical_text TEXT`,
      `ALTER TABLE files ADD COLUMN canonical_text_hash TEXT`
    ]) {
      try {
        db.exec(ddl)
      } catch {
        // ignore if already present
      }
    }

    const dirRes = db
      .prepare(`INSERT INTO workspace_directories (path, is_analyzed) VALUES (?, 1)`)
      .run('/ws/p15_dir')
    const dirId = Number(dirRes.lastInsertRowid)

    const f1 = seedFile(db, {
      fingerprint: 'fp_p15_single',
      path: '/ws/p15_dir/single.txt',
      name: 'single.txt',
      content: 'p15_single_body_token '.repeat(20)
    })
    db.prepare(`UPDATE workspace_files SET directory_id = ? WHERE id = ?`).run(dirId, f1.pathId)

    const f2 = seedFile(db, {
      fingerprint: 'fp_p15_dirfile',
      path: '/ws/p15_dir/dirfile.txt',
      name: 'dirfile.txt',
      content: 'p15_dir_body_token '.repeat(20)
    })
    db.prepare(`UPDATE workspace_files SET directory_id = ? WHERE id = ?`).run(dirId, f2.pathId)

    const proj = new FtsProjectionService(db)
    proj.syncBodyFts(f1.fileId, {
      fileFingerprint: 'fp_p15_single',
      content: 'p15_single_body_token'
    })
    proj.syncBodyFts(f2.fileId, {
      fileFingerprint: 'fp_p15_dirfile',
      content: 'p15_dir_body_token'
    })

    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'p15_single_body_token'`
        )
        .all()
    ).toHaveLength(1)
    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'p15_dir_body_token'`
        )
        .all()
    ).toHaveLength(1)

    // 1. 单文件重置清理 files_body_fts
    await (databaseService as any).fileDao.resetFileAnalysis('/ws/p15_dir/single.txt')
    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'p15_single_body_token'`
        )
        .all()
    ).toHaveLength(0)

    // 2. 目录重置清理 files_body_fts
    await databaseService.resetWorkspaceDirectoryAnalysis('/ws/p15_dir')
    expect(
      db
        .prepare(
          `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'p15_dir_body_token'`
        )
        .all()
    ).toHaveLength(0)
  })

  it('R2-P1-1: 15s 异步体检清掉 .checking 后，会话锁存 wasDirtyExitDetectedThisSession 仍保证轨道 B 执行', async () => {
    _resetDirtyExitSentinelForTesting()
    try {
      const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-r2p11-'))
      try {
        const { alivePath } = getSessionSentinelPaths(sentinelDir)
        fs.writeFileSync(alivePath, JSON.stringify({ pid: 99999 }), 'utf8')
        const startup = initSessionSentinelsOnStartup(sentinelDir, {
          singleInstanceLockHeld: true,
          forceReinit: true
        })
        expect(startup.dirtyExitDetected).toBe(true)
        expect(hasPendingDirtyExitCheck()).toBe(true)
        expect(wasDirtyExitDetectedThisSession()).toBe(true)

        // 模拟 15s quick-check 先于 runBodyFtsReconcileNow 完成并清掉 .checking
        removeCheckingSentinelSync(sentinelDir)
        expect(hasPendingDirtyExitCheck()).toBe(false)
        expect(wasDirtyExitDetectedThisSession()).toBe(true)

        // 写入已有 cleanFlush 水位且无侧车，验证轨道 B 依然触发并修复缺失正文 FTS
        const fp = 'fp_r2_p1_1_track_b'
        seedFile(db, {
          fingerprint: fp,
          path: '/ws/r2p11.txt',
          name: 'r2p11.txt',
          content: 'r2p11_dirty_exit_track_b_token'
        })
        databaseService.recordBodyFtsCleanFlushAt(new Date(Date.now() + 60_000).toISOString())

        const res = await runBodyFtsReconcileNow()
        expect(res.trackBCount).toBeGreaterThanOrEqual(1)

        await flushFtsSyncAsync()
        const hits = db
          .prepare(
            `SELECT file_fingerprint FROM files_body_fts WHERE files_body_fts MATCH 'r2p11_dirty_exit_track_b_token'`
          )
          .all()
        expect(hits).toHaveLength(1)
      } finally {
        fs.rmSync(sentinelDir, { recursive: true, force: true })
      }
    } finally {
      _resetDirtyExitSentinelForTesting()
    }
  })

  it('R2-P1-2: runBodyFtsReconcileNow 期间发生并发同步排空截断时，绝不误删新侧车或清除截断标记', async () => {
    const dbPath = databaseService.getDbPath()!
    const sidecarPath = getBodyFtsSidecarPath(dbPath)
    const fpOld = 'fp_r2_p1_2_old'
    const fpNew = 'fp_r2_p1_2_new'
    seedFile(db, {
      fingerprint: fpOld,
      path: '/ws/r2p12_old.txt',
      name: 'r2p12_old.txt',
      content: 'r2p12_old_body_token'
    })
    seedFile(db, {
      fingerprint: fpNew,
      path: '/ws/r2p12_new.txt',
      name: 'r2p12_new.txt',
      content: 'r2p12_new_body_token'
    })

    // 预置旧侧车
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), fingerprints: [fpOld] }),
      'utf8'
    )

    let injected = false
    setFtsSyncTestHooks({
      afterDecode: () => {
        if (injected) return
        injected = true
        // 在 runBodyFtsReconcileNow await flushFtsSyncAsync() 期间并发触发同步排空截断
        queueBodyFtsSync(fpNew, databaseService.getDbEpoch())
        flushFtsSync({ reason: 'checkpoint', budgetMs: 0 })
      }
    })

    await runBodyFtsReconcileNow()

    // 并发截断产生的新侧车与 lastTruncationPending 必须保持完好
    expect(hasPendingBodyFtsTruncation()).toBe(true)
    expect(fs.existsSync(sidecarPath)).toBe(true)
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
    expect(parsed.fingerprints).toContain(fpNew)
  })
})
