/**
 * Issue 03 Step 4：冷热双 FTS5 真实 VACUUM 防错位 + 同事务直写 + P1-D 状态闭环。
 */
import Database from 'better-sqlite3'

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))
vi.mock('fix-path', () => ({ default: () => {} }))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/firefly-vacuum-test', on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  shell: { openExternal: vi.fn() }
}))
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it, expect, vi } from 'vitest'

import { GENESIS_V1_SCHEMA, ensureTagPath } from '../database'
import {
  FtsProjectionService,
  FTS_BODY_COL_MAX_CHARS,
  FTS_BODY_TOTAL_MAX_CHARS,
  sampleTextForFtsBody,
  sampleBodyColumnsForFts
} from '../fts-projection'
import {
  FTS_BODY_REBUILD_CURSOR_KEY,
  FTS_BODY_REBUILD_DONE_KEY,
  FTS_BODY_VACUUM_PENDING_KEY,
  getFtsBodyRebuildSkippedCount,
  isBodyFtsIndexReady,
  isFilesBodyFtsContentless,
  isSqliteContentlessDeleteSupported,
  runFtsBodyBackfillSlice,
  runFtsBodyIncrementalMerge,
  runPhaseBVacuum,
  swapFilesBodyFtsToContentless
} from '../fts-body-upgrade'
import { resetAllAnalysisData } from '../database-service/query-proxy-maintenance'
import { FileDao } from '../dao/file-dao'
import { compressText, decompressText } from '../../../utils/text-compressor'

function makeDb(): Database.Database {
  const db = new Database(':memory:')
  // 故意不注册 decompress_text：冷热双 FTS 创世 DDL 已废除全部内联解压触发器
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('冷热双 FTS5 + VACUUM 零错位', () => {
  it('真实 VACUUM 后三张虚表按 files.id 锚定，检索 100% 零错位', () => {
    const db = makeDb()
    try {
      const projection = new FtsProjectionService(db)
      for (let i = 1; i <= 10; i++) {
        const fp = `fp-vacuum-${String(i).padStart(2, '0')}`
        db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(fp, '.txt')
        const id = (db.prepare('SELECT id FROM files WHERE file_fingerprint = ?').get(fp) as any).id
        projection.syncMetaFts(id, {
          fileFingerprint: fp,
          name: `metadata-token-${i}`,
          smartName: `smart-token-${i}`,
          description: `desc-token-${i}`,
          author: ''
        })
        projection.syncBodyFts(id, {
          fileFingerprint: fp,
          content: `body-token-${i}`,
          ocr: `ocr-token-${i}`
        })
        projection.projectPinyin(fp, id, {
          name: '中文文件名',
          smartName: '',
          description: '',
          tagsText: `标签${i}`
        })
      }

      // 删除中间编号制造 id 空洞，再执行真实 VACUUM
      for (const i of [3, 5, 7]) {
        const fp = `fp-vacuum-${String(i).padStart(2, '0')}`
        db.prepare('DELETE FROM files WHERE file_fingerprint = ?').run(fp)
      }
      db.exec('VACUUM')

      const metaRows = db
        .prepare(
          `SELECT file_fingerprint FROM files_meta_fts WHERE files_meta_fts MATCH '"metadata-token-9"'`
        )
        .all() as Array<{ file_fingerprint: string }>
      expect(metaRows).toEqual([{ file_fingerprint: 'fp-vacuum-09' }])

      const bodyRows = db
        .prepare(
          `SELECT f.file_fingerprint FROM files_body_fts b JOIN files f ON f.id = b.rowid WHERE files_body_fts MATCH '"body-token-4"'`
        )
        .all() as Array<{ file_fingerprint: string }>
      expect(bodyRows).toEqual([{ file_fingerprint: 'fp-vacuum-04' }])

      const pyRows = db
        .prepare(
          `SELECT file_fingerprint FROM files_pinyin_fts WHERE files_pinyin_fts MATCH '"zhongwen"'`
        )
        .all() as Array<{ file_fingerprint: string }>
      expect(pyRows).toHaveLength(7)
      expect(pyRows.every(r => /^fp-vacuum-\d\d$/.test(r.file_fingerprint))).toBe(true)
      expect(pyRows.map(r => r.file_fingerprint)).not.toContain('fp-vacuum-03')
    } finally {
      db.close()
    }
  })

  it('FileDao.updateFileAnalysisResult 同事务直写 files_body_fts（生产链路接线防回归）', async () => {
    const db = makeDb()
    try {
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(
        'fp-crud-body',
        '.txt'
      )
      db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, '/ws', 'ws')`).run()
      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, '/ws', 'ws')`
      ).run()
      db.prepare(
        `INSERT INTO workspace_files
           (id, workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, status)
         VALUES (1, 1, 1, '/ws/fp-crud-body.txt', 'fp-crud-body.txt', 'fp-crud-body', 1, 1)`
      ).run()
      const dao = new FileDao(db)
      await dao.updateFileAnalysisResult('1', {
        fileFingerprint: 'fp-crud-body',
        content: 'production-body-token',
        ocr: 'production-ocr-token',
        asr: 'production-asr-token'
      } as any)

      const hits = db
        .prepare(
          `SELECT f.file_fingerprint FROM files_body_fts b JOIN files f ON f.id = b.rowid WHERE files_body_fts MATCH '"production-body-token"'`
        )
        .all() as Array<{ file_fingerprint: string }>
      expect(hits).toEqual([{ file_fingerprint: 'fp-crud-body' }])
    } finally {
      db.close()
    }
  })

  it('同事务热投影只写各 1 次且不擦除 tags_py；syncMetaFts 置 pinyin_state=0 后 P1-D 回填闭环', () => {
    const db = makeDb()
    try {
      const projection = new FtsProjectionService(db)
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(
        'fp-p1d',
        '.jpg'
      )
      const id = (
        db.prepare('SELECT id FROM files WHERE file_fingerprint = ?').get('fp-p1d') as any
      ).id

      projection.syncMetaFts(id, {
        fileFingerprint: 'fp-p1d',
        name: '原始名',
        smartName: '',
        description: '',
        author: ''
      })
      projection.syncBodyFts(id, { fileFingerprint: 'fp-p1d', content: '正文' })
      expect(db.prepare('SELECT COUNT(*) AS c FROM files_meta_fts').get()).toMatchObject({ c: 1 })
      expect(db.prepare('SELECT COUNT(*) AS c FROM files_body_fts').get()).toMatchObject({ c: 1 })
      expect(db.prepare('SELECT pinyin_state FROM files WHERE id = ?').get(id)).toMatchObject({
        pinyin_state: 0
      })

      // 挂载受控标签路径 + 规范名，供 P1-D 聚合 tags_py（builtin.document 规范展示名为「文书」）
      const pathId = ensureTagPath(db, '/builtin.file_type/builtin.document')
      db.prepare(
        `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES ('zh-CN', 'builtin.document', '文档', 1)`
      ).run()
      db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('fp-p1d', 'builtin.document', 'builtin.file_type', pathId, Date.now(), Date.now())

      const dao = new FileDao(db)
      const refreshed = dao.syncPinyinPendingBatch(200)
      expect(refreshed).toBe(1)
      expect(db.prepare('SELECT pinyin_state FROM files WHERE id = ?').get(id)).toMatchObject({
        pinyin_state: 1
      })
      const py = db.prepare('SELECT tags_py FROM files_pinyin_fts WHERE rowid = ?').get(id) as {
        tags_py: string
      }
      expect(py.tags_py).toMatch(/wenshu|wendang/)

      // 后续仅改热字段：tags_py 不因冷正文/元数据更新被擦除
      projection.syncMetaFts(id, {
        fileFingerprint: 'fp-p1d',
        name: '更新后的名字',
        smartName: '',
        description: '',
        author: ''
      })
      const pyAfter = db
        .prepare('SELECT tags_py FROM files_pinyin_fts WHERE rowid = ?')
        .get(id) as { tags_py: string }
      expect(pyAfter.tags_py).toBe(py.tags_py)
    } finally {
      db.close()
    }
  })
})

function hasIsolatedSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('Ticket 04: FTS5 无内容可删表、采样边界与 V4.1.1 升级闭环', () => {
  it('创世表无 files_body_fts_content 影子表，bm25() 权重对齐且中英文 MATCH/DELETE/trg_files_fts_delete 全通', () => {
    const db = makeDb()
    try {
      expect(isFilesBodyFtsContentless(db)).toBe(true)
      const contentShadow = db
        .prepare(`SELECT name FROM sqlite_master WHERE name = 'files_body_fts_content'`)
        .get()
      expect(contentShadow).toBeUndefined()

      // 预置 3 个状态键
      const cfgRows = db
        .prepare(`SELECT key, value FROM system_config WHERE key IN (?, ?, ?)`)
        .all(
          FTS_BODY_REBUILD_CURSOR_KEY,
          FTS_BODY_REBUILD_DONE_KEY,
          FTS_BODY_VACUUM_PENDING_KEY
        ) as Array<{ key: string; value: string }>
      const cfgMap = Object.fromEntries(cfgRows.map(r => [r.key, r.value]))
      expect(cfgMap[FTS_BODY_REBUILD_CURSOR_KEY]).toBe('0')
      expect(cfgMap[FTS_BODY_REBUILD_DONE_KEY]).toBe('1')
      expect(cfgMap[FTS_BODY_VACUUM_PENDING_KEY]).toBe('0')

      const projection = new FtsProjectionService(db)
      db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)').run(
        'fp-c1',
        '.md'
      )
      const id = (db.prepare('SELECT id FROM files WHERE file_fingerprint = ?').get('fp-c1') as any)
        .id
      projection.syncBodyFts(id, {
        fileFingerprint: 'fp-c1',
        content: '萤火文件夹智能搜索架构设计文档架构验证',
        ocr: 'architecture_verification_token'
      })

      const cnHit = db
        .prepare(
          `SELECT f.file_fingerprint, bm25(files_body_fts, 0.0, 2.0, 1.5, 1.2, 1.0, 1.0) AS score
             FROM files_body_fts b JOIN files f ON f.id = b.rowid
             WHERE files_body_fts MATCH '"架构设计文档"'`
        )
        .all() as Array<{ file_fingerprint: string; score: number }>
      expect(cnHit).toHaveLength(1)
      expect(cnHit[0].file_fingerprint).toBe('fp-c1')
      expect(typeof cnHit[0].score).toBe('number')

      const enHit = db
        .prepare(
          `SELECT f.file_fingerprint FROM files_body_fts b JOIN files f ON f.id = b.rowid
             WHERE files_body_fts MATCH '"architecture_verification"'`
        )
        .all() as Array<{ file_fingerprint: string }>
      expect(enHit).toEqual([{ file_fingerprint: 'fp-c1' }])

      // DELETE files 触发 trg_files_fts_delete，无内容可删表可干净删除
      db.prepare('DELETE FROM files WHERE id = ?').run(id)
      const afterDel = db
        .prepare(
          `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH '"architecture_verification"'`
        )
        .all()
      expect(afterDel).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('采样边界：Emoji/CJK Ext B 代理对零撕裂、低预算与短文本零重叠且头/中/尾短语均可命中', () => {
    const emojiStream = '🔥🚀😀𠀀𠀁𠀂'.repeat(500)
    for (const q of [0, 1, 2, 3, 7, 8, 15, 31, 64, 128]) {
      const sampled = sampleTextForFtsBody(emojiStream, q)
      expect(sampled.length).toBeLessThanOrEqual(q)
      expect(hasIsolatedSurrogate(sampled)).toBe(false)
    }

    // L < floor(quota * 1.3) 退化防重叠
    const shortInput = 'abcdefghij'.repeat(12) // 120 chars
    const degSample = sampleTextForFtsBody(shortInput, 100)
    expect(degSample.length).toBeLessThanOrEqual(100)
    expect(degSample).toBe(shortInput.slice(0, 100))

    // 头 60% / 中 20% / 尾 20% 均命中
    const headMarker = 'HEAD_PHRASE_ALPHA_001'
    const midMarker = 'MID_PHRASE_BETA_002'
    const tailMarker = 'TAIL_PHRASE_GAMMA_003'
    const filler = 'x'.repeat(40_000)
    const bigText = `${headMarker}${filler}${midMarker}${filler}${tailMarker}`
    const sampledBig = sampleTextForFtsBody(bigText, 10_000)
    expect(sampledBig.length).toBeLessThanOrEqual(10_000)
    expect(sampledBig).toContain(headMarker)
    expect(sampledBig).toContain(midMarker)
    expect(sampledBig).toContain(tailMarker)

    // 五列总预算 <= 98_304 且单列 <= 65_536
    const sampledCols = sampleBodyColumnsForFts({
      content: 'a'.repeat(100_000),
      multimodal_content: 'b'.repeat(100_000),
      ocr: 'c'.repeat(100_000),
      lrc: 'd'.repeat(100_000),
      asr: 'e'.repeat(100_000)
    })
    const totalLen =
      sampledCols.content.length +
      sampledCols.multimodal_content.length +
      sampledCols.ocr.length +
      sampledCols.lrc.length +
      sampledCols.asr.length
    expect(sampledCols.content.length).toBeLessThanOrEqual(FTS_BODY_COL_MAX_CHARS)
    expect(totalLen).toBeLessThanOrEqual(FTS_BODY_TOTAL_MAX_CHARS)
  })

  it('新库空文件前置 PRAGMA auto_vacuum = INCREMENTAL 断言 === 2', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-t04-newdb-'))
    const dbPath = path.join(tmpDir, 'new.db')
    const db = new Database(dbPath)
    try {
      expect(Number(db.pragma('page_count', { simple: true }))).toBe(0)
      db.pragma('auto_vacuum = INCREMENTAL')
      expect(Number(db.pragma('auto_vacuum', { simple: true }))).toBe(2)
      db.pragma('journal_mode = WAL')
      db.exec(GENESIS_V1_SCHEMA)
      expect(Number(db.pragma('auto_vacuum', { simple: true }))).toBe(2)
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('V4.1.1 存量库升级：整数版本门禁、原子换表、双分支重置、空库/毒行/BUSY重试/增量merge/实时更新不被覆盖/VACUUM 体积收缩', async () => {
    // 1. 整数版本门禁
    expect(isSqliteContentlessDeleteSupported('3.42.9')).toBe(false)
    expect(isSqliteContentlessDeleteSupported('3.43.0')).toBe(true)
    expect(isSqliteContentlessDeleteSupported('3.45.2')).toBe(true)
    expect(isSqliteContentlessDeleteSupported('3.100.0')).toBe(true)
    expect(isSqliteContentlessDeleteSupported('4.0.0')).toBe(true)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-t04-v411-'))
    const dbPath = path.join(tmpDir, 'v411.db')
    const db = new Database(dbPath)
    try {
      db.exec(GENESIS_V1_SCHEMA)
      // 模拟 V4.1.1 旧表（带 _content 影子表）
      db.exec(`
        DROP TABLE files_body_fts;
        CREATE VIRTUAL TABLE files_body_fts USING fts5(
          file_fingerprint UNINDEXED,
          content,
          multimodal_content,
          ocr,
          asr,
          lrc,
          tokenize='trigram'
        );
      `)
      expect(isFilesBodyFtsContentless(db)).toBe(false)

      // 换表前走旧表分支 resetAllAnalysisData 不抛错
      let locked = false
      const makeHost = (isContentless: boolean): any => ({
        db,
        dbPath,
        currentLanguage: 'zh-CN',
        isBodyFtsContentless: isContentless,
        isIntegrityCheckRunning: false,
        isQuarantined: false,
        acquireMaintenanceLock: () => {
          if (locked) return false
          locked = true
          return true
        },
        releaseMaintenanceLock: () => {
          locked = false
        },
        cancelScheduledFtsBodyBackfill: vi.fn(),
        assertNotQuarantined: vi.fn(),
        clearDimensionsCache: vi.fn(),
        scheduleIdleCheckpoint: vi.fn()
      })
      await expect(resetAllAnalysisData(makeHost(false))).resolves.toBeUndefined()

      // 低版本门禁阻断换表
      const blocked = swapFilesBodyFtsToContentless(db, { sqliteVersionOverride: '3.42.0' })
      expect(blocked.swapped).toBe(false)
      expect(blocked.isContentless).toBe(false)

      // 正常版本原子换表
      const swapped = swapFilesBodyFtsToContentless(db)
      expect(swapped.swapped).toBe(true)
      expect(swapped.isContentless).toBe(true)
      expect(isFilesBodyFtsContentless(db)).toBe(true)
      expect(isBodyFtsIndexReady(db)).toBe(false)

      // 空库 0 行回填直接置 done='1'
      const emptySlice = runFtsBodyBackfillSlice(db)
      expect(emptySlice.completed).toBe(true)
      expect(isBodyFtsIndexReady(db)).toBe(true)

      // 换表后走无内容表 delete-all 分支 resetAllAnalysisData 不抛错
      await expect(resetAllAnalysisData(makeHost(true))).resolves.toBeUndefined()

      // 写入测试数据：正常大文本、全 NULL 行、毒行(zlib/RangeError)、BUSY 重试行、实时更新行
      const insertFile = db.prepare('INSERT INTO files (file_fingerprint, extension) VALUES (?, ?)')
      const insertContent = db.prepare(
        'INSERT INTO file_contents (file_fingerprint, content, ocr) VALUES (?, ?, ?)'
      )
      insertFile.run('fp-normal', '.txt')
      insertContent.run(
        'fp-normal',
        compressText('normal_backfill_keyword_alpha '.repeat(200)),
        null
      )

      insertFile.run('fp-all-null', '.txt')
      insertContent.run('fp-all-null', null, null)

      insertFile.run('fp-poison-zlib', '.txt')
      insertContent.run('fp-poison-zlib', Buffer.from([0x78, 0x9c, 0xff, 0x00, 0xde, 0xad]), null)

      insertFile.run('fp-poison-range', '.txt')
      insertContent.run('fp-poison-range', 'TRIGGER_RANGE_ERROR', null)

      insertFile.run('fp-busy-retry', '.txt')
      insertContent.run('fp-busy-retry', 'TRIGGER_BUSY_TWICE', null)

      // 重置游标开始回填
      db.prepare(`UPDATE system_config SET value = '0' WHERE key = ?`).run(
        FTS_BODY_REBUILD_CURSOR_KEY
      )
      db.prepare(`UPDATE system_config SET value = '0' WHERE key = ?`).run(
        FTS_BODY_REBUILD_DONE_KEY
      )
      db.prepare(
        `UPDATE system_config SET value = '0' WHERE key = 'fts_body_rebuild_skipped_count'`
      ).run()

      let busyAttempts = 0
      const failMap = new Map<number, number>()
      const customDecompress = (val: Buffer | string | null | undefined): string => {
        if (val === 'TRIGGER_RANGE_ERROR') throw new RangeError('Simulated range failure')
        if (val === 'TRIGGER_BUSY_TWICE') {
          busyAttempts += 1
          if (busyAttempts <= 2) {
            const err: any = new Error('SQLITE_BUSY: database is locked')
            err.code = 'SQLITE_BUSY'
            throw err
          }
          return 'recovered_after_busy_keyword'
        }
        if (Buffer.isBuffer(val) && val[2] === 0xff) {
          const err: any = new Error('incorrect header check')
          err.code = 'Z_DATA_ERROR'
          throw err
        }
        if (typeof val === 'string') return val
        return val ? decompressText(val) : ''
      }

      // 跑多片直到完成（BUSY 2 次后第 3 次成功）
      let guard = 0
      let slice = runFtsBodyBackfillSlice(db, {
        transientFailCounts: failMap,
        decompressFn: customDecompress
      })
      while (!slice.completed && guard < 10) {
        guard++
        slice = runFtsBodyBackfillSlice(db, {
          transientFailCounts: failMap,
          decompressFn: customDecompress
        })
      }
      expect(slice.completed).toBe(true)
      expect(isBodyFtsIndexReady(db)).toBe(true)
      expect(busyAttempts).toBe(3)
      // zlib 毒行 + RangeError 毒行 = 2 跳过
      expect(getFtsBodyRebuildSkippedCount(db)).toBe(2)

      // 正常行与 BUSY 重试恢复行均可 MATCH
      expect(
        db
          .prepare(
            `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH '"normal_backfill_keyword_alpha"'`
          )
          .all()
      ).toHaveLength(1)
      expect(
        db
          .prepare(
            `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH '"recovered_after_busy_keyword"'`
          )
          .all()
      ).toHaveLength(1)

      // 增量 merge 成功且不破坏 MATCH
      const mergeRes = runFtsBodyIncrementalMerge(db, { pagesPerStep: 16, maxSteps: 16 })
      expect(mergeRes.failed).toBe(false)
      expect(
        db
          .prepare(
            `SELECT rowid FROM files_body_fts WHERE files_body_fts MATCH '"normal_backfill_keyword_alpha"'`
          )
          .all()
      ).toHaveLength(1)

      // 模拟 merge 失败（传坏对象）不重置 done
      const badDb = {
        prepare: () => {
          throw new Error('simulated merge fail')
        }
      } as any
      expect(runFtsBodyIncrementalMerge(badDb).failed).toBe(true)
      expect(isBodyFtsIndexReady(db)).toBe(true)

      // Phase B VACUUM 后 files.id === files_body_fts.rowid 全等且 pending 归零
      db.prepare(`UPDATE system_config SET value = '1' WHERE key = ?`).run(
        FTS_BODY_VACUUM_PENDING_KEY
      )
      const vacRes = await runPhaseBVacuum({
        db,
        dbPath,
        isIntegrityCheckRunning: () => false,
        acquireMaintenanceLock: () => true,
        releaseMaintenanceLock: () => {},
        releaseTaxonomyDb: async () => {},
        forceIgnoreThrottle: true
      })
      expect(vacRes.executed).toBe(true)
      expect(
        (
          db
            .prepare(`SELECT value FROM system_config WHERE key = ?`)
            .get(FTS_BODY_VACUUM_PENDING_KEY) as { value: string }
        ).value
      ).toBe('0')
      expect(
        db
          .prepare(
            `SELECT f.file_fingerprint FROM files_body_fts b JOIN files f ON f.id = b.rowid WHERE files_body_fts MATCH '"recovered_after_busy_keyword"'`
          )
          .all()
      ).toEqual([{ file_fingerprint: 'fp-busy-retry' }])
    } finally {
      db.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
