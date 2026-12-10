import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  isValidControlledAliasTagCode,
  upsertFileTagPrivate,
  validateFileTagPrivateInput
} from '@firefly/shared'
import { GENESIS_V1_SCHEMA, seedTagAliasesSingleTable } from '../database'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

/**
 * Spec §3.1 A 完整 file_tags_private CHECK 围栏（用于 ASCII 等价性契约校验与单行隔离边界测试；
 * 正式 GENESIS_V1_SCHEMA 将在 Ticket 04 与 6 处写口收口同一原子提交激活）。
 */
const FULL_PRIVATE_FENCE_DDL = `
  CREATE TABLE file_tags_private_full_fence (
    code               TEXT PRIMARY KEY CHECK (
                         code = lower(code)
                         AND trim(code) = code
                         AND code NOT GLOB '* *'
                         AND code NOT GLOB '*.'
                         AND code NOT GLOB '*..*'
                         AND (code GLOB '_ext.*' OR code GLOB 'user.*' OR code GLOB 'custom.*')
                         AND code NOT GLOB 'omw.*'
                         AND code NOT GLOB 'hownet.*'
                         AND code NOT GLOB 'builtin.*'
                         AND code NOT GLOB 'dim.*'
                         AND code NOT GLOB '*[^ -~]*'
                         AND code != ''
                       ),
    name               TEXT NOT NULL CHECK (trim(name) != ''),
    origin_locale      TEXT NOT NULL DEFAULT 'und' CHECK (
                         origin_locale = 'und'
                         OR (
                           lower(origin_locale) != 'und'
                           AND lower(origin_locale) NOT GLOB 'und-*'
                           AND origin_locale NOT GLOB '[0-9]*'
                           AND length(origin_locale) BETWEEN 2 AND 16
                           AND origin_locale NOT GLOB '*[^A-Za-z0-9-]*'
                           AND origin_locale NOT GLOB '-*'
                           AND origin_locale NOT GLOB '*-'
                           AND origin_locale NOT GLOB '*--*'
                         )
                       ),
    source             TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('expanded', 'user'))
  );
`

describe('Ticket 01: GENESIS_V1_SCHEMA 围栏与 upsertFileTagPrivate 唯一写入口', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createGenesisDb()
  })

  afterEach(() => {
    db.close()
  })

  describe('GENESIS_V1_SCHEMA 基础设施约束', () => {
    it('file_tags_private.origin_locale 接受合法 BCP 47/und，拒绝非法语种并具备 COLLATE NOCASE 索引', () => {
      const insert = db.prepare(
        `INSERT INTO file_tags_private (code, name, origin_locale) VALUES (?, ?, ?)`
      )

      // 合法语种（含 UN M.49 数字区号 es-419）
      expect(() => insert.run('_ext.ok.1', 'tag1', 'es-419')).not.toThrow()
      expect(() => insert.run('_ext.ok.2', 'tag2', 'zh-CN')).not.toThrow()
      expect(() => insert.run('_ext.ok.3', 'tag3', 'zh-Hans-CN')).not.toThrow()
      expect(() => insert.run('_ext.ok.4', 'tag4', 'und')).not.toThrow()

      // 非法语种
      const badLocales = [
        '',
        'UND',
        'Und',
        'und-CN',
        'UND-us',
        '123-45',
        'zh_CN',
        'a b',
        '-zh-CN',
        'zh-CN-',
        'zh--CN',
        'a'.repeat(17)
      ]
      for (const bad of badLocales) {
        expect(
          () => insert.run(`_ext.bad.${bad}`, 'x', bad),
          `应拒绝 ${JSON.stringify(bad)}`
        ).toThrow()
      }

      // 校验 idx_file_tags_private_name 使用 COLLATE NOCASE
      const idxRow = db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_file_tags_private_name'`
        )
        .get() as { sql?: string } | undefined
      expect(idxRow?.sql).toContain('COLLATE NOCASE')

      // Ticket 05：file_chunk_tags 已去物化 tag_name 列、改为 WITHOUT ROWID 并建 idx_file_chunk_tags_tag_code
      const fctCols = db.prepare('PRAGMA table_info(file_chunk_tags)').all() as Array<{
        name: string
      }>
      expect(fctCols.some(c => c.name === 'tag_name')).toBe(false)
      const fctTableSql = db
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'file_chunk_tags'`)
        .get() as { sql?: string } | undefined
      expect(fctTableSql?.sql).toContain('WITHOUT ROWID')
      const fctIdxRow = db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_file_chunk_tags_tag_code'`
        )
        .get() as { sql?: string } | undefined
      expect(fctIdxRow?.sql).toContain('file_chunk_tags(tag_code)')
    })

    it('file_chunk_tags 拒绝非法 chunk_index / tag_code / via_parent_code / confidence / source / 时间区间', () => {
      db.prepare(
        `INSERT INTO files (file_fingerprint, size, extension, file_group) VALUES ('fp_fct_chk', 100, '.mp4', 'video')`
      ).run()
      const insert = db.prepare(
        `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
         VALUES ('fp_fct_chk', ?, ?, ?, ?, ?, ?, ?)`
      )

      // 合法：含空 via_parent_code 与零长度单帧切片 start_sec = end_sec
      expect(() => insert.run(0, 'omw.02084071.n', '', 0.85, 'visual', 12.5, 12.5)).not.toThrow()
      // 合法：同码不同 via_parent_code 与不同 source 共存
      expect(() =>
        insert.run(0, 'omw.02084071.n', 'builtin.animal', 0.8, 'asr', 12.5, 15.0)
      ).not.toThrow()

      // 非法项均触发 CHECK
      expect(() => insert.run(-1, 'omw.02084071.n', '', 0.5, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'OMW.02084071.n', '', 0.5, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.a b', '', 0.5, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.中文', '', 0.5, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', 'Builtin.X', 0.5, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', 1.2, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', -0.1, 'visual', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', 0.5, 'VISUAL', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', 0.5, '', 0, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', 0.5, 'visual', -1, 1)).toThrow()
      expect(() => insert.run(1, 'omw.02084071.n', '', 0.5, 'visual', 5, 4)).toThrow()
    })

    it('tag_aliases 拒绝非法/退化/大写/空格/非 ASCII tag_code，但放行含空格的自然语言 lemma', () => {
      const insert = db.prepare(
        `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES (?, ?, ?, ?)`
      )

      // 合法受控码 + 含空格 lemma（lemma 仅约束 != ''）
      expect(() => insert.run('en-US', 'omw.06508816.n', 'machine learning', 1)).not.toThrow()
      expect(() => insert.run('en-US', 'hownet.000000043396.n', 'Book Author', 1)).not.toThrow()
      expect(() => insert.run('en-US', 'builtin.file_type', 'File Type', 1)).not.toThrow()

      // 空 lemma 拒绝
      expect(() => insert.run('en-US', 'omw.06508816.n', '', 0)).toThrow()

      // 非法 tag_code 全量拒绝
      const badCodes = [
        '',
        '_ext.topic.12345678',
        'user.custom',
        'custom.x',
        'dim.1',
        'omw.',
        'omw..n',
        'builtin.a.',
        'OMW.06508816.n',
        'omw.0650 8816.n',
        'omw.中文.n'
      ]
      for (const bad of badCodes) {
        expect(
          () => insert.run('en-US', bad, 'valid lemma', 0),
          `应拒绝 ${JSON.stringify(bad)}`
        ).toThrow()
      }
    })

    it('tag_paths 与 tag_path_ancestors 拒绝大写、空格、非 ASCII 与空串', () => {
      const insertPath = db.prepare(
        `INSERT INTO tag_paths (leaf_code, via_parent_code, code_path, depth) VALUES (?, ?, ?, ?)`
      )
      expect(() => insertPath.run('OMW.1.n', '', '/OMW.1.n', 1)).toThrow()
      expect(() => insertPath.run('omw.1 n', '', '/omw.1 n', 1)).toThrow()
      expect(() => insertPath.run('omw.中文', '', '/omw.中文', 1)).toThrow()
      expect(() => insertPath.run('', '', '/a', 1)).toThrow()

      const info = insertPath.run('omw.1.n', '', '/omw.1.n', 1)
      const pathId = Number(info.lastInsertRowid)
      const insertAnc = db.prepare(
        `INSERT INTO tag_path_ancestors (ancestor_code, path_id) VALUES (?, ?)`
      )
      expect(() => insertAnc.run('omw.1.n', pathId)).not.toThrow()
      expect(() => insertAnc.run('OMW.1.n', pathId)).toThrow()
      expect(() => insertAnc.run('omw.1 n', pathId)).toThrow()
      expect(() => insertAnc.run('omw.中文', pathId)).toThrow()
      expect(() => insertAnc.run('', pathId)).toThrow()
    })

    it('契约单测：visual-controlled-codes.json 全量受控码 100% 通过新 tag_aliases CHECK', () => {
      const jsonPath = path.resolve(
        __dirname,
        '../../../../../../../scripts/data/visual-controlled-codes.json'
      )
      const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
        total: number
        entries: Array<{ code: string; en?: string; zh?: string }>
      }
      expect(raw.entries.length).toBeGreaterThan(4000)

      const insert = db.prepare(
        `INSERT OR IGNORE INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES ('en-US', ?, ?, 1)`
      )
      const insertAll = db.transaction((entries: typeof raw.entries) => {
        for (const entry of entries) {
          expect(
            isValidControlledAliasTagCode(entry.code),
            `visual-controlled-codes 预检失败: ${entry.code}`
          ).toBe(true)
          insert.run(entry.code, entry.en || entry.zh || 'label')
        }
      })
      expect(() => insertAll(raw.entries)).not.toThrow()

      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = 'en-US'`)
        .get() as { cnt: number }
      expect(countRow.cnt).toBe(new Set(raw.entries.map(e => e.code)).size)
    })

    it('seedTagAliasesSingleTable 对异常脏码单行跳过不回滚整批', () => {
      const written = seedTagAliasesSingleTable(db, 'en-US', [
        { tagCode: 'omw.06508816.n', lemma: 'file', isCanonical: true },
        { tagCode: '_ext.dirty.12345678', lemma: 'dirty1', isCanonical: true },
        { tagCode: 'omw.', lemma: 'dirty2', isCanonical: true },
        { tagCode: 'omw..n', lemma: 'dirty3', isCanonical: true },
        { tagCode: 'OMW.06508816.n', lemma: 'dirty4', isCanonical: true },
        { tagCode: 'omw.0650 8816.n', lemma: 'dirty5', isCanonical: true },
        { tagCode: 'omw.中文.n', lemma: 'dirty6', isCanonical: true },
        { tagCode: 'builtin.photography', lemma: 'Photography', isCanonical: true }
      ])
      expect(written).toBe(2)

      const rows = db
        .prepare(`SELECT tag_code, lemma FROM tag_aliases WHERE locale = 'en-US' ORDER BY tag_code`)
        .all() as Array<{ tag_code: string; lemma: string }>
      expect(rows).toEqual([
        { tag_code: 'builtin.photography', lemma: 'Photography' },
        { tag_code: 'omw.06508816.n', lemma: 'file' }
      ])
    })
  })

  describe('upsertFileTagPrivate 唯一写入口', () => {
    it('脏行（非法前缀/全角空白/退化码）由 TS 预校验拦截跳过且不回滚外层事务', () => {
      const results = db.transaction(() => [
        upsertFileTagPrivate(db, {
          code: '_ext.valid.a1b2c3d4',
          name: '  有效标签  ',
          originLocale: 'zh-cn'
        }),
        upsertFileTagPrivate(db, {
          code: 'omw.06508816.n',
          name: '受控码越界',
          originLocale: 'zh-CN'
        }),
        upsertFileTagPrivate(db, {
          code: '_ext.emptyname.1',
          name: '\u3000',
          originLocale: 'zh-CN'
        }),
        upsertFileTagPrivate(db, {
          code: '_ext..bad',
          name: '退化点号',
          originLocale: 'zh-CN'
        }),
        upsertFileTagPrivate(db, {
          code: 'user.valid_tag',
          name: 'User Tag',
          originLocale: 'en-us'
        })
      ])()

      expect(results[0]).toEqual({ written: true })
      expect(results[1].written).toBe(false)
      expect(results[1].skippedReason).toBe('precheck:forbidden_prefix')
      expect(results[2].written).toBe(false)
      expect(results[2].skippedReason).toBe('precheck:empty_name')
      expect(results[3].written).toBe(false)
      expect(results[3].skippedReason).toBe('precheck:degenerate_dots')
      expect(results[4]).toEqual({ written: true })

      const rows = db
        .prepare(
          `SELECT code, name, origin_locale, sync_status FROM file_tags_private ORDER BY code`
        )
        .all() as Array<{ code: string; name: string; origin_locale: string; sync_status: number }>
      expect(rows).toEqual([
        { code: '_ext.valid.a1b2c3d4', name: '有效标签', origin_locale: 'zh-CN', sync_status: 0 },
        { code: 'user.valid_tag', name: 'User Tag', origin_locale: 'en-US', sync_status: 0 }
      ])
    })

    it('ASCII 样本集等价性：TS 预校验与 SQLite 完整 CHECK 拒绝集合 100% 一致；Unicode 空白由 TS 额外拦截', () => {
      db.exec(FULL_PRIVATE_FENCE_DDL)
      const insertFence = db.prepare(
        `INSERT INTO file_tags_private_full_fence (code, name, origin_locale, source) VALUES (?, ?, 'und', ?)`
      )

      const asciiSamples: Array<{
        id: string
        code: string
        name: string
        source?: 'expanded' | 'user'
      }> = [
        // 合法样本
        { id: 'ok-ext', code: '_ext.kyoto.a1b2c3d4', name: 'kyoto', source: 'expanded' },
        { id: 'ok-user', code: 'user.my-tag_1', name: 'My Tag', source: 'user' },
        { id: 'ok-custom', code: 'custom.alpha.beta', name: 'Alpha', source: 'user' },
        // ASCII 违例样本
        { id: 'bad-empty-code', code: '', name: 'x' },
        { id: 'bad-upper-code', code: '_ext.Kyoto.1', name: 'x' },
        { id: 'bad-upper-prefix', code: 'OMW.1.n', name: 'x' },
        { id: 'bad-space-mid', code: '_ext.a b', name: 'x' },
        { id: 'bad-space-lead', code: ' _ext.a', name: 'x' },
        { id: 'bad-space-trail', code: '_ext.a ', name: 'x' },
        { id: 'bad-trail-dot', code: '_ext.', name: 'x' },
        { id: 'bad-trail-dot-2', code: '_ext.foo.', name: 'x' },
        { id: 'bad-double-dot', code: '_ext..a', name: 'x' },
        { id: 'bad-omw', code: 'omw.123.n', name: 'x' },
        { id: 'bad-hownet', code: 'hownet.123.n', name: 'x' },
        { id: 'bad-builtin', code: 'builtin.foo', name: 'x' },
        { id: 'bad-dim', code: 'dim.1', name: 'x' },
        { id: 'bad-unknown-prefix', code: 'foo.bar', name: 'x' },
        { id: 'bad-ctrl-char', code: '_ext.a\x01b', name: 'x' },
        { id: 'bad-empty-name', code: '_ext.ok.n1', name: '' },
        { id: 'bad-spaces-name', code: '_ext.ok.n2', name: '   ' },
        { id: 'bad-source', code: '_ext.ok.s1', name: 'x', source: 'ai' as any }
      ]

      const tsRejected = new Set<string>()
      const sqlRejected = new Set<string>()

      for (const s of asciiSamples) {
        const tsRes = validateFileTagPrivateInput({
          code: s.code,
          name: s.name,
          source: s.source
        })
        if (!tsRes.ok) tsRejected.add(s.id)

        try {
          insertFence.run(s.code, s.name, s.source ?? 'user')
        } catch {
          sqlRejected.add(s.id)
        }
      }

      expect([...tsRejected].sort()).toEqual([...sqlRejected].sort())

      // Unicode/控制空白严格超集断言：'\u3000' / '\t' / '\n' 由 TS 预校验拦截
      for (const wsName of ['\u3000', '\t', '\n', ' \u3000\t\n ']) {
        const res = validateFileTagPrivateInput({ code: '_ext.ws.test', name: wsName })
        expect(res).toEqual({ ok: false, reason: 'empty_name' })
      }
      for (const wsCode of ['_ext.a\u3000b', '_ext.a\tb', '_ext.a\nb']) {
        const res = validateFileTagPrivateInput({ code: wsCode, name: 'ok' })
        expect(res).toEqual({ ok: false, reason: 'code_whitespace' })
      }
    })

    it('单行隔离边界：外层 100 行批次夹 1 行直触 SQLite CHECK，99 行落库、skipped=1(check_fallback) 且外层事务成功', () => {
      // 重建测试表附加一条仅供直触 SQLite CHECK 路径的约束，验证真实 better-sqlite3 SqliteError (code/errno)
      db.exec(`
        DROP TABLE file_tags_private;
        CREATE TABLE file_tags_private (
          code          TEXT PRIMARY KEY CHECK (code != '_ext.row.050'),
          name          TEXT NOT NULL,
          origin_locale TEXT NOT NULL DEFAULT 'und',
          parent_codes  TEXT NOT NULL DEFAULT '[]',
          source        TEXT NOT NULL DEFAULT 'user',
          file_groups   TEXT,
          context_hints TEXT,
          description   TEXT,
          sync_status   INTEGER NOT NULL DEFAULT 0,
          meta          TEXT NOT NULL DEFAULT '{}'
        );
      `)

      // 先直测确认 better-sqlite3 SqliteError 形态确实为 SQLITE_CONSTRAINT_CHECK（或 errno === 275）
      let observedErr: { code?: string; errno?: number } | undefined
      try {
        db.prepare(
          `INSERT INTO file_tags_private (code, name) VALUES ('_ext.row.050', 'boom')`
        ).run()
      } catch (err: any) {
        observedErr = { code: err?.code, errno: err?.errno }
      }
      expect(observedErr?.code).toBe('SQLITE_CONSTRAINT_CHECK')

      let written = 0
      let skipped = 0
      const skippedReasons: string[] = []

      db.transaction(() => {
        for (let i = 1; i <= 100; i++) {
          const code = `_ext.row.${String(i).padStart(3, '0')}`
          const res = upsertFileTagPrivate(db, {
            code,
            name: `Row ${i}`,
            originLocale: 'zh-CN'
          })
          if (res.written) {
            written++
          } else {
            skipped++
            if (res.skippedReason) skippedReasons.push(res.skippedReason)
          }
        }
      })()

      expect(written).toBe(99)
      expect(skipped).toBe(1)
      expect(skippedReasons).toEqual(['check_fallback'])

      const cnt = db.prepare(`SELECT COUNT(*) AS c FROM file_tags_private`).get() as { c: number }
      expect(cnt.c).toBe(99)
    })

    it('非 CHECK 错误（如 SQLITE_BUSY / ABORT 致命错误）必须原样上抛并回滚外层事务', () => {
      db.exec(`
        CREATE TRIGGER trg_fail_non_check
        BEFORE INSERT ON file_tags_private
        WHEN NEW.code = '_ext.boom.2'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_fatal_io_error');
        END;
      `)

      expect(() => {
        db.transaction(() => {
          upsertFileTagPrivate(db, { code: '_ext.ok.1', name: 'Row 1', originLocale: 'zh-CN' })
          upsertFileTagPrivate(db, { code: '_ext.boom.2', name: 'Row 2', originLocale: 'zh-CN' })
        })()
      }).toThrow(/simulated_fatal_io_error/)

      // 外层事务必须已整体回滚
      const cnt = db.prepare(`SELECT COUNT(*) AS c FROM file_tags_private`).get() as { c: number }
      expect(cnt.c).toBe(0)
    })

    it('origin_locale 单调升级与 initialSyncStatus(0/1) 语义，且 name/parent_codes/meta 永不覆写', () => {
      // 1) 云端下行 initialSyncStatus: 1 正确落盘 sync_status = 1
      expect(
        upsertFileTagPrivate(db, {
          code: '_ext.cloud.1',
          name: '2026京都行',
          originLocale: 'und',
          initialSyncStatus: 1,
          parentCodes: ['builtin.content_tags'],
          meta: { v: 1 }
        })
      ).toEqual({ written: true })

      let row = db
        .prepare(
          `SELECT name, origin_locale, parent_codes, sync_status, meta FROM file_tags_private WHERE code = '_ext.cloud.1'`
        )
        .get() as any
      expect(row).toEqual({
        name: '2026京都行',
        origin_locale: 'und',
        parent_codes: '["builtin.content_tags"]',
        sync_status: 1,
        meta: '{"v":1}'
      })

      // 2) 云端下行 'und' -> 'zh-CN' (initialSyncStatus: 1) 升级语种且保持 sync_status = 1 不覆盖、不改 name/parent_codes/meta
      expect(
        upsertFileTagPrivate(db, {
          code: '_ext.cloud.1',
          name: '企图覆写名',
          originLocale: 'zh-CN',
          initialSyncStatus: 1,
          parentCodes: ['builtin.other'],
          meta: { v: 999 }
        })
      ).toEqual({ written: true })

      row = db
        .prepare(
          `SELECT name, origin_locale, parent_codes, sync_status, meta FROM file_tags_private WHERE code = '_ext.cloud.1'`
        )
        .get() as any
      expect(row).toEqual({
        name: '2026京都行',
        origin_locale: 'zh-CN',
        parent_codes: '["builtin.content_tags"]',
        sync_status: 1,
        meta: '{"v":1}'
      })

      // 3) 具体语种冲突 'zh-CN' -> 'en-US' 保留本地 'zh-CN'
      expect(
        upsertFileTagPrivate(db, {
          code: '_ext.cloud.1',
          name: 'Kyoto 2026',
          originLocale: 'en-US',
          initialSyncStatus: 0
        })
      ).toEqual({ written: true })
      row = db
        .prepare(
          `SELECT name, origin_locale, sync_status FROM file_tags_private WHERE code = '_ext.cloud.1'`
        )
        .get() as any
      expect(row).toEqual({ name: '2026京都行', origin_locale: 'zh-CN', sync_status: 1 })

      // 4) 云端下行 'und' -> 'zh-CN' 遇到库内待上行 sync_status = 0 时，必须保持 sync_status = 0
      upsertFileTagPrivate(db, {
        code: '_ext.pending.0',
        name: '待上行标签',
        originLocale: 'und',
        initialSyncStatus: 0
      })
      upsertFileTagPrivate(db, {
        code: '_ext.pending.0',
        name: '新名字',
        originLocale: 'zh-CN',
        initialSyncStatus: 1
      })
      row = db
        .prepare(
          `SELECT name, origin_locale, sync_status FROM file_tags_private WHERE code = '_ext.pending.0'`
        )
        .get() as any
      expect(row).toEqual({ name: '待上行标签', origin_locale: 'zh-CN', sync_status: 0 })

      // 5) 本地写入 'und' -> 'zh-CN' (initialSyncStatus: 0) 升级时必须重置 sync_status = 0（即使原值为 2）
      upsertFileTagPrivate(db, {
        code: '_ext.local.upgrade',
        name: '本地升级标签',
        originLocale: 'und',
        initialSyncStatus: 1
      })
      db.prepare(
        `UPDATE file_tags_private SET sync_status = 2 WHERE code = '_ext.local.upgrade'`
      ).run()

      upsertFileTagPrivate(db, {
        code: '_ext.local.upgrade',
        name: '不该被覆写',
        originLocale: 'zh-CN',
        initialSyncStatus: 0
      })
      row = db
        .prepare(
          `SELECT name, origin_locale, sync_status FROM file_tags_private WHERE code = '_ext.local.upgrade'`
        )
        .get() as any
      expect(row).toEqual({ name: '本地升级标签', origin_locale: 'zh-CN', sync_status: 0 })
    })
  })
})
