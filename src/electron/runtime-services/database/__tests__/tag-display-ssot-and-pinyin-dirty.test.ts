import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import { getCanonicalConceptName } from '@firefly/shared'
import { GENESIS_V1_SCHEMA, seedTagAliasesSingleTable } from '../database'
import { setDisplayLocaleReader } from '../database-service/display-locale-seam'
import {
  readablePrivateTagFallback,
  resolveTagDisplayNamesSSOT
} from '../database-service/tag-display-ssot'
import { databaseService } from '../database-service'
import { FileDaoSharedBase } from '../dao/file-dao/shared'
import { TagUnitDao } from '../dao/tag-unit-dao'
import { FtsProjectionService, markFilesPinyinDirtyForTagCodes } from '../fts-projection'
import { resolveControlledTagDisplayName } from '../../filesystem/directory-profile-aggregator'
import { FileSemanticRepresentationService } from '../../filesystem/file-semantic-representation-service'

class TestFileDao extends FileDaoSharedBase {
  public resolveForTest(code: string, ftName: string | null = null): string {
    return this.resolveDisplayName(code, ftName)
  }
}

describe('Ticket 02: resolveTagDisplayNamesSSOT 6 合 1 收口与拼音标脏基础', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(GENESIS_V1_SCHEMA)
    setDisplayLocaleReader(() => 'zh-CN')
  })

  afterEach(() => {
    setDisplayLocaleReader(null)
    db.close()
  })

  describe('1. 纯 Node 零 Electron 依赖静态门禁', () => {
    it('tag-display-ssot.ts 不得静态导入 electron / electron-conf / ConfigOrchestrator', () => {
      const ssotPath = path.resolve(__dirname, '../database-service/tag-display-ssot.ts')
      const source = fs.readFileSync(ssotPath, 'utf8')
      const codeWithoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(codeWithoutComments).not.toMatch(/from\s+['"]electron['"]/)
      expect(codeWithoutComments).not.toMatch(/from\s+['"]electron-conf['"]/)
      expect(codeWithoutComments).not.toMatch(/ConfigOrchestrator/)
      expect(codeWithoutComments).not.toMatch(/require\(\s*['"]electron/)
      expect(codeWithoutComments).not.toMatch(/readableCodeSegment/)
    })
  })

  describe('2. resolveTagDisplayNamesSSOT 边界、分片、排序首行锁定与私有兜底', () => {
    it('db === null / 空数组安全返回 {}，重复码自动去重，>500 码自动分片查询', () => {
      expect(resolveTagDisplayNamesSSOT(null, ['omw.00000001.n'], 'en-US')).toEqual({})
      expect(resolveTagDisplayNamesSSOT(db, [], 'en-US')).toEqual({})

      const insertAlias = db.prepare(
        `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, count) VALUES ('en-US', ?, ?, 1, 1)`
      )
      const insertPrivate = db.prepare(
        `INSERT INTO file_tags_private (code, name, origin_locale, source) VALUES (?, ?, 'zh-CN', 'expanded')`
      )
      const controlledCodes: string[] = []
      const privateCodes: string[] = []

      db.transaction(() => {
        for (let i = 1; i <= 620; i++) {
          const code = `omw.${String(i).padStart(8, '0')}.n`
          controlledCodes.push(code)
          insertAlias.run(code, `term_${i}`)
        }
        for (let i = 1; i <= 540; i++) {
          const code = `_ext.priv${i}.${String(i).padStart(8, '0')}`
          privateCodes.push(code)
          insertPrivate.run(code, `私有标签_${i}`)
        }
      })()

      // 注入重复码与空串
      const input = [...controlledCodes, controlledCodes[0], '', ...privateCodes, privateCodes[0]]
      const resolved = resolveTagDisplayNamesSSOT(db, input, 'en-US')
      expect(Object.keys(resolved).length).toBe(620 + 540)
      expect(resolved['omw.00000001.n']).toBe('term_1')
      expect(resolved['omw.00000620.n']).toBe('term_620')
      expect(resolved['_ext.priv1.00000001']).toBe('私有标签_1')
      expect(resolved['_ext.priv540.00000540']).toBe('私有标签_540')
    })

    it('同分决胜排序（is_canonical DESC, count DESC, length(lemma) ASC, lemma COLLATE NOCASE ASC）与首行锁定', () => {
      const insert = db.prepare(
        `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, count) VALUES ('en-US', ?, ?, ?, ?)`
      )
      // 场景 A：非规范同 count，短词优先，同长度按 COLLATE NOCASE 字典序
      insert.run('omw.10000001.n', 'Banana', 0, 5)
      insert.run('omw.10000001.n', 'cat', 0, 5)
      insert.run('omw.10000001.n', 'Car', 0, 5)
      insert.run('omw.10000001.n', 'apple', 0, 5)

      // 场景 B：is_canonical = 1 压倒更高 count
      insert.run('omw.10000002.n', 'popular_synonym', 0, 999)
      insert.run('omw.10000002.n', 'official_canonical_name', 1, 0)

      // 场景 C：zh-CN 下 tag_aliases 命中优先于 AOT 字典，未命中再兜底 AOT
      db.prepare(
        `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, count) VALUES ('zh-CN', 'builtin.document', '自定义文档规范名', 1, 10)`
      ).run()

      const enMap = resolveTagDisplayNamesSSOT(db, ['omw.10000001.n', 'omw.10000002.n'], 'en-US')
      expect(enMap['omw.10000001.n']).toBe('Car')
      expect(enMap['omw.10000002.n']).toBe('official_canonical_name')

      const zhMap = resolveTagDisplayNamesSSOT(
        db,
        ['builtin.document', 'builtin.content_tags'],
        'zh-CN'
      )
      expect(zhMap['builtin.document']).toBe('自定义文档规范名')
      expect(zhMap['builtin.content_tags']).toBe(getCanonicalConceptName('builtin.content_tags'))
    })

    it('readablePrivateTagFallback 孤儿私有词规则精准匹配且零哈希泄漏', () => {
      expect(readablePrivateTagFallback('_ext.fushi.9d969efc')).toBe('fushi')
      expect(readablePrivateTagFallback('_ext.deadbeef.12345678')).toBe('deadbeef')
      expect(readablePrivateTagFallback('_ext.kyoto.0123456789')).toBe('kyoto')
      expect(readablePrivateTagFallback('_ext.h_0123456789')).toBe('')
      expect(readablePrivateTagFallback('_ext.01234567')).toBe('')
      expect(readablePrivateTagFallback('_ext.0123456789')).toBe('')
      expect(readablePrivateTagFallback('_ext..12345678')).toBe('')
      expect(readablePrivateTagFallback('user.my_custom')).toBe('my_custom')
      expect(readablePrivateTagFallback('user.')).toBe('')
      expect(readablePrivateTagFallback('custom.a.b')).toBe('a.b')
      expect(readablePrivateTagFallback('custom.')).toBe('')
    })
  })

  describe('3. 全仓 6 处读侧入口跨语种一致性（en-US / zh-TW / zh-Hans-CN）', () => {
    it('en-US 与 zh-TW 下 6 入口 100% 一致：零简体 AOT 回退、零单字母词性尾段、零裸哈希', async () => {
      // 准备最小夹具数据：1 文件 + 多种受控/私有/孤儿标签
      db.exec(`
        INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'C:\\ws', 'ws');
        INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'C:\\ws\\sub', 'sub');
        INSERT INTO files (file_fingerprint, smart_name, extension, pinyin_state)
        VALUES ('fp_1', 'demo.jpg', '.jpg', 1);
        INSERT INTO workspace_files (id, file_fingerprint, workspace_id, directory_id, path, name, is_analyzed)
        VALUES (1, 'fp_1', 1, 1, 'C:\\ws\\sub\\demo.jpg', 'demo.jpg', 1);

        INSERT INTO file_tags_private (code, name, origin_locale, source)
        VALUES ('_ext.kyoto.12345678', '2026京都行', 'zh-CN', 'expanded');

        INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, count)
        VALUES
          ('en-US', 'omw.11111111.n', 'skateboard', 1, 5),
          ('zh-TW', 'omw.11111111.n', '滑板車', 1, 5);

        INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth)
        VALUES
          (1, 'omw.11111111.n', '', '/builtin.content_tags/omw.11111111.n', 2),
          (2, 'builtin.document', '', '/builtin.content_tags/builtin.document', 2),
          (3, 'omw.22222222.n', '', '/builtin.content_tags/omw.22222222.n', 2),
          (4, 'hownet.000000043396.n', '', '/builtin.content_tags/hownet.000000043396.n', 2),
          (5, 'builtin.h_01234567', '', '/builtin.content_tags/builtin.h_01234567', 2),
          (6, '_ext.kyoto.12345678', '', '/builtin.content_tags/_ext.kyoto.12345678', 2),
          (7, '_ext.deadbeef.12345678', '', '/builtin.content_tags/_ext.deadbeef.12345678', 2),
          (8, '_ext.h_0123456789', '', '/builtin.content_tags/_ext.h_0123456789', 2),
          (9, '_ext.12345678', '', '/builtin.content_tags/_ext.12345678', 2),
          (10, 'user.', '', '/builtin.content_tags/user.', 2);

        INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
        VALUES
          ('fp_1', 'omw.11111111.n', '', 1, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', 'builtin.document', '', 2, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', 'omw.22222222.n', '', 3, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', 'hownet.000000043396.n', '', 4, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', 'builtin.h_01234567', '', 5, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', '_ext.kyoto.12345678', '', 6, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', '_ext.deadbeef.12345678', '', 7, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', '_ext.h_0123456789', '', 8, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', '_ext.12345678', '', 9, 'ai', 0.9, 'ai', 1, 1),
          ('fp_1', 'user.', '', 10, 'ai', 0.9, 'ai', 1, 1);
      `)

      const testCodes = [
        'omw.11111111.n',
        'builtin.document',
        'omw.22222222.n',
        'hownet.000000043396.n',
        'builtin.h_01234567',
        '_ext.kyoto.12345678',
        '_ext.deadbeef.12345678',
        '_ext.h_0123456789',
        '_ext.12345678',
        'user.'
      ]

      for (const locale of ['en-US', 'zh-TW'] as const) {
        setDisplayLocaleReader(() => locale)
        const expected = resolveTagDisplayNamesSSOT(db, testCodes, locale)

        // 核心契约断言：非简体中文下，builtin.document 不得回退简体 AOT「文档」
        expect(expected['builtin.document']).toBe('document')
        expect(expected['omw.11111111.n']).toBe(locale === 'en-US' ? 'skateboard' : '滑板車')
        expect(expected['omw.22222222.n']).toBe('omw.22222222.n')
        expect(expected['hownet.000000043396.n']).toBe('hownet.000000043396.n')
        expect(expected['builtin.h_01234567']).toBe('builtin.h_01234567')
        expect(expected['_ext.kyoto.12345678']).toBe('2026京都行')
        expect(expected['_ext.deadbeef.12345678']).toBe('deadbeef')
        expect(expected['_ext.h_0123456789']).toBe('')
        expect(expected['_ext.12345678']).toBe('')
        expect(expected['user.']).toBe('')

        // 入口 1: query-proxy
        const qpMap = databaseService.resolveTagDisplayNames(testCodes, locale, db)
        expect(qpMap).toEqual(expected)

        // 入口 2: file-dao/shared
        const fileDao = new TestFileDao(db)
        for (const code of testCodes) {
          expect(fileDao.resolveForTest(code, null)).toBe(expected[code])
        }

        // 入口 3: fts-projection (单条 + 批量)
        const fts = new FtsProjectionService(db)
        const expectedTokens = testCodes
          .map(c => expected[c])
          .filter(Boolean)
          .sort()
        const singleTokens = fts.collectTagsText('fp_1').split(/\s+/).filter(Boolean).sort()
        expect(singleTokens).toEqual(expectedTokens)
        const batchMap = fts.collectTagsTextBatch(['fp_1'])
        const batchTokens = (batchMap?.get('fp_1') || '').split(/\s+/).filter(Boolean).sort()
        expect(batchTokens).toEqual(expectedTokens)

        // 入口 4: directory-profile-aggregator
        for (const code of testCodes) {
          expect(resolveControlledTagDisplayName(db, code, locale)).toBe(expected[code])
        }

        // 入口 5: tag-unit-dao
        const tagUnitDao = new TagUnitDao(db)
        const fileTags = (await tagUnitDao.getFileTagsByFileId('fp_1')) as Array<{
          code: string
          name: string
        }>
        const tagUnitMap = Object.fromEntries(fileTags.map(t => [t.code, t.name]))
        expect(tagUnitMap).toEqual(expected)

        // 入口 6: file-semantic-representation-service
        const semService = new FileSemanticRepresentationService({
          db,
          configOrchestrator: {
            getInstance: () => ({
              getValue: (key: string) => {
                if (key === 'DEFAULT_LANGUAGE') return locale
                if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
                return undefined
              }
            })
          } as any
        })
        const evidences = await semService.getSemanticEvidences([1], { requireVector: false })
        const keywords = evidences[0].keywords
        expect(keywords).toContain(locale === 'en-US' ? 'skateboard' : '滑板車')
        expect(keywords).toContain('2026京都行')
        expect(keywords).not.toContain('文档')
        expect(keywords).not.toContain('n')
        expect(keywords).not.toContain('h_0123456789')
        expect(keywords).not.toContain('12345678')
      }

      // zh-Hans-CN 归属简体中文，未命中 tag_aliases 时兜底简体 AOT
      const zhHansMap = resolveTagDisplayNamesSSOT(db, ['builtin.document'], 'zh-Hans-CN')
      expect(zhHansMap['builtin.document']).toBe(getCanonicalConceptName('builtin.document'))
    })
  })

  describe('4. markFilesPinyinDirtyForTagCodes 与 seedTagAliasesSingleTable 同事务拼音标脏', () => {
    it('markFilesPinyinDirtyForTagCodes 支持 >500 码分片并同时覆盖 file_tag_relations 与 file_chunk_tags', () => {
      db.exec(`
        INSERT INTO files (file_fingerprint, smart_name, extension, pinyin_state)
        VALUES
          ('fp_rel', 'a.jpg', '.jpg', 1),
          ('fp_chunk', 'b.mp4', '.mp4', 1),
          ('fp_untouched', 'c.txt', '.txt', 1);
        INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth)
        VALUES (1, 'omw.00000520.n', '', '/omw.00000520.n', 1);
        INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
        VALUES ('fp_rel', 'omw.00000520.n', '', 1, 'ai', 1.0, 'ai', 1, 1);
        INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, source, start_sec, end_sec)
        VALUES ('fp_chunk', 0, 'omw.00000530.n', 'visual', 0, 5);
      `)

      const codes = Array.from({ length: 550 }, (_, i) => `omw.${String(i + 1).padStart(8, '0')}.n`)
      const changed = markFilesPinyinDirtyForTagCodes(db, codes)
      expect(changed).toBe(2)

      const states = Object.fromEntries(
        (
          db.prepare(`SELECT file_fingerprint, pinyin_state FROM files`).all() as Array<{
            file_fingerprint: string
            pinyin_state: number
          }>
        ).map(r => [r.file_fingerprint, r.pinyin_state])
      )
      expect(states).toEqual({
        fp_rel: 0,
        fp_chunk: 0,
        fp_untouched: 1
      })
    })

    it('seedTagAliasesSingleTable：仅 zh-* 实际新增或 lemma/is_canonical 变更才同事务标脏，0 变更免标脏，非 zh-* 不标脏', () => {
      db.exec(`
        INSERT INTO files (file_fingerprint, smart_name, extension, pinyin_state)
        VALUES ('fp_1', 'a.jpg', '.jpg', 1), ('fp_other', 'b.jpg', '.jpg', 1);
        INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth)
        VALUES (1, 'omw.00000001.n', '', '/omw.00000001.n', 1);
        INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
        VALUES ('fp_1', 'omw.00000001.n', '', 1, 'ai', 1.0, 'ai', 1, 1);
      `)

      const getState = (fp: string) =>
        (
          db.prepare(`SELECT pinyin_state FROM files WHERE file_fingerprint = ?`).get(fp) as {
            pinyin_state: number
          }
        ).pinyin_state

      // 1) en-US 写入绝不触发中文拼音标脏
      seedTagAliasesSingleTable(db, 'en-US', [
        { tagCode: 'omw.00000001.n', lemma: 'mountain', isCanonical: true }
      ])
      expect(getState('fp_1')).toBe(1)

      // 2) zh-CN 首次新增 → 同事务标脏关联文件，不波及无关文件
      seedTagAliasesSingleTable(db, 'zh-CN', [
        { tagCode: 'omw.00000001.n', lemma: '山峰', isCanonical: true, count: 1 }
      ])
      expect(getState('fp_1')).toBe(0)
      expect(getState('fp_other')).toBe(1)

      // 3) 恢复 pinyin_state = 1 后重播相同 semantic.pack 行（即使 count 变化）→ 0 译名变更，绝不标脏
      db.prepare(`UPDATE files SET pinyin_state = 1 WHERE file_fingerprint = 'fp_1'`).run()
      seedTagAliasesSingleTable(db, 'zh-CN', [
        { tagCode: 'omw.00000001.n', lemma: '山峰', isCanonical: true, count: 99 }
      ])
      expect(getState('fp_1')).toBe(1)

      // 4) 同义词切换规范名（is_canonical 变更）→ 再次触发标脏
      seedTagAliasesSingleTable(db, 'zh-CN', [
        { tagCode: 'omw.00000001.n', lemma: '高山', isCanonical: true, count: 1 }
      ])
      expect(getState('fp_1')).toBe(0)
    })

    it('seedTagAliasesSingleTable：变更码 > 5,000 时走单条全表 UPDATE files SET pinyin_state = 0 WHERE pinyin_state != 0', () => {
      db.exec(`
        INSERT INTO files (file_fingerprint, smart_name, extension, pinyin_state)
        VALUES ('fp_unlinked', 'unlinked.jpg', '.jpg', 1), ('fp_already_zero', 'zero.jpg', '.jpg', 0);
      `)

      const rows = Array.from({ length: 5_005 }, (_, i) => ({
        tagCode: `omw.${String(i + 1).padStart(8, '0')}.n`,
        lemma: `词条${i + 1}`,
        isCanonical: true
      }))

      const written = seedTagAliasesSingleTable(db, 'zh-CN', rows)
      expect(written).toBe(5_005)

      // 即便 fp_unlinked 未关联任何标签，超过 5,000 阈值仍走全表 WHERE pinyin_state != 0 置 0
      const state = (
        db
          .prepare(`SELECT pinyin_state FROM files WHERE file_fingerprint = 'fp_unlinked'`)
          .get() as {
          pinyin_state: number
        }
      ).pinyin_state
      expect(state).toBe(0)
    })
  })
})
