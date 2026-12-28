import { describe, expect, it, vi } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import { deflateSync } from 'node:zlib'
import {
  CANONICAL_TEXT_NULL_HASH_SENTINEL,
  FileSemanticRepresentationService,
  parseFileGroupWithLabel
} from '../../filesystem/file-semantic-representation-service'
import {
  buildCanonicalFileCard,
  buildDecisionText,
  canAutoWritebackCanonicalText,
  computeTemporalClusterIds,
  DECISION_CARD_V10_MAX_TOKENS,
  DECISION_CARD_V15_MAX_TOKENS,
  estimateDecisionTextTokens
} from '../canonical-file-card'
import { compressText, CompressionFormat } from '../../../utils/text-compressor'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT,
      directory_id INTEGER,
      parent_archive TEXT,
      mtime_ms INTEGER,
      size INTEGER,
      file_fingerprint TEXT
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      extension TEXT,
      file_group TEXT,
      smart_name TEXT,
      description TEXT,
      created_at TEXT,
      file_size INTEGER,
      canonical_text TEXT,
      canonical_text_hash TEXT
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      tag_code TEXT,
      code_path TEXT,
      tag_group TEXT,
      confidence REAL
    );
    CREATE TABLE tag_paths (
      path_id INTEGER PRIMARY KEY,
      code_path TEXT
    );
    CREATE TABLE tags (
      tag_code TEXT PRIMARY KEY,
      name TEXT,
      name_zh TEXT,
      name_en TEXT
    );
    CREATE TABLE file_units (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      parent_unit_id TEXT
    );
    CREATE TABLE file_unit_relations (
      file_id INTEGER NOT NULL,
      unit_id INTEGER NOT NULL
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content BLOB,
      multimodal_content BLOB,
      ocr BLOB
    );
  `)
  return db
}

describe('T1: CanonicalFileCard & Two-Phase Loader', () => {
  it('解析 Magika JSON 双字段 (group + label) 且保持向后兼容', () => {
    expect(parseFileGroupWithLabel('{"group":"document","label":"pdf"}')).toEqual({
      fileGroup: 'document',
      magikaLabel: 'pdf'
    })
    expect(parseFileGroupWithLabel('image')).toEqual({ fileGroup: 'image' })
    expect(parseFileGroupWithLabel('{broken')).toEqual({})
  })

  it('阶段 1 轻量加载：NULL hash 哨兵阻断写回、保留 visual 标签排除 fact、严格校验 parent_unit_id 脏值与环路', () => {
    const db = createInMemoryDb()
    db.prepare(
      `INSERT INTO workspace_files (id, name, path, directory_id, mtime_ms, size, file_fingerprint)
       VALUES (1, 'Q3_Report.pdf', 'D:/Work/Finance/Q3_Report.pdf', 10, 1730000000000, 204800, 'fp-1'),
              (2, 'Shot.png', 'D:/Work/Finance/Shot.png', 10, 1730000120000, 51200, 'fp-2'),
              (3, 'BadUnit.txt', 'D:/Work/BadUnit.txt', 11, 1730009000000, 1024, 'fp-3')`
    ).run()

    db.prepare(
      `INSERT INTO files (file_fingerprint, extension, file_group, smart_name, description, canonical_text, canonical_text_hash)
       VALUES ('fp-1', 'pdf', '{"group":"document","label":"pdf"}', 'Q3 财务汇报', '季度损益表', 'Q3 财务汇报 正文前缀', NULL),
              ('fp-2', 'png', '{"group":"image","label":"png"}', NULL, NULL, 'UI 截图', 'sha256-valid'),
              ('fp-3', 'txt', 'text', NULL, NULL, NULL, '')`
    ).run()

    db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, tag_code, code_path, tag_group, confidence)
       VALUES ('fp-1', 't_fin', 'ROOT/t_fin', 'ai', 0.9),
              ('fp-1', 't_vis', 'ROOT/t_vis', 'visual', 0.8),
              ('fp-1', 't_fact', 'ROOT/t_fact', 'fact', 0.99),
              ('fp-1', 't_empty', 'ROOT/t_empty', '', 0.99)`
    ).run()

    // 100 -> 101 合法链；200 -> 201 -> 200 环路；300 -> 'abc' 脏值
    db.prepare(
      `INSERT INTO file_units (id, name, type, parent_unit_id)
       VALUES (101, '财报根项目', 'project', NULL),
              (100, 'Q3 财报包', 'collection', '101'),
              (200, '环路单元A', 'album', '201'),
              (201, '环路单元B', 'album', '200'),
              (300, '脏父ID单元', 'series', 'not-a-number')`
    ).run()

    db.prepare(
      `INSERT INTO file_unit_relations (file_id, unit_id) VALUES (1, 100), (2, 200), (3, 300)`
    ).run()

    const svc = new FileSemanticRepresentationService({
      db,
      configOrchestrator: { getInstance: () => ({ getValue: vi.fn(() => 'zh-CN') }) } as any
    })

    const phase1 = svc.batchLoadDecisionCardPhase1([1, 2, 3], 'zh-CN')
    expect(phase1.size).toBe(3)

    const rec1 = phase1.get(1)!
    expect(rec1.fileGroup).toBe('document')
    expect(rec1.magikaLabel).toBe('pdf')
    expect(rec1.canonicalTextHash).toBe(CANONICAL_TEXT_NULL_HASH_SENTINEL)
    expect(rec1.canonicalTextHashIsNull).toBe(true)
    expect(rec1.tagCodes).toContain('t_fin')
    expect(rec1.tagCodes).toContain('t_vis')
    expect(rec1.tagCodes).not.toContain('t_fact')
    expect(rec1.tagCodes).not.toContain('t_empty')
    expect(rec1.logicalUnit?.unitId).toBe(100)
    expect(rec1.logicalUnit?.parentUnitId).toBe(101)
    expect(rec1.logicalUnit?.ancestorUnitIds).toEqual([101])

    const rec2 = phase1.get(2)!
    expect(rec2.canonicalTextHash).toBe('sha256-valid')
    expect(rec2.canonicalTextHashIsNull).toBe(false)
    // 环路检测到 200->201->200 时安全熔断，不会死循环
    expect(rec2.logicalUnit?.unitId).toBe(200)
    expect(rec2.logicalUnit?.ancestorUnitIds).toEqual([201])

    const rec3 = phase1.get(3)!
    expect(rec3.canonicalTextHash).toBe(CANONICAL_TEXT_NULL_HASH_SENTINEL)
    expect(rec3.logicalUnit?.unitId).toBe(300)
    expect(rec3.logicalUnit?.parentUnitId).toBeUndefined()

    const clusters = computeTemporalClusterIds(phase1.values())
    expect(clusters.get(1)).toBeDefined()
    expect(clusters.get(1)).toBe(clusters.get(2))
    expect(clusters.get(3)).toBeUndefined()

    const card1 = buildCanonicalFileCard(rec1, {
      temporalClusterId: clusters.get(1),
      provenanceMeta: {
        downloadHost: 'github.com',
        docTitle: '2026 Q3 Financial Summary'
      }
    })
    expect(canAutoWritebackCanonicalText(card1)).toBe(false)
    const card2 = buildCanonicalFileCard(rec2)
    expect(canAutoWritebackCanonicalText(card2)).toBe(true)

    const v10 = buildDecisionText(card1, 'v1.0', 'zh')
    const v15 = buildDecisionText(card1, 'v1.5', 'zh')
    expect(estimateDecisionTextTokens(v10)).toBeLessThanOrEqual(DECISION_CARD_V10_MAX_TOKENS)
    expect(estimateDecisionTextTokens(v15)).toBeLessThanOrEqual(DECISION_CARD_V15_MAX_TOKENS)
    expect(v15).toContain('github.com')
    expect(v15).toContain('Q3 财务汇报')

    db.close()
  })

  it('阶段 2 灰区异步解压：正常文本成功解压，高压缩比 Zlib 炸弹安全熔断不 OOM', async () => {
    const db = createInMemoryDb()
    db.prepare(
      `INSERT INTO workspace_files (id, name, file_fingerprint)
       VALUES (10, 'normal.txt', 'fp-ok'), (11, 'bomb.txt', 'fp-bomb')`
    ).run()

    const normalBlob = compressText(
      '这是一份正常的合同正文摘要，用于阶段 2 灰区微批按需富化测试。'.repeat(4)
    )
    // 构造 2MB 全 'A' 压缩炸弹（压缩后仅 ~2KB，膨胀倍率 > 500x 且超 512KB 上限）
    const bombCompressed = deflateSync(Buffer.alloc(2 * 1024 * 1024, 'A'))
    const bombBlob = Buffer.concat([Buffer.from([CompressionFormat.ZLIB_DEFLATE]), bombCompressed])

    db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content) VALUES ('fp-ok', ?), ('fp-bomb', ?)`
    ).run(normalBlob, bombBlob)

    const svc = new FileSemanticRepresentationService({
      db,
      configOrchestrator: { getInstance: () => ({ getValue: vi.fn(() => 'zh-CN') }) } as any
    })

    const phase2 = await svc.batchLoadPhase2GrayZoneContents([10, 11])
    expect(phase2.get(10)?.contentSnippet).toContain('正常的合同正文摘要')
    expect(phase2.get(10)?.abortedReason).toBeUndefined()

    expect(phase2.get(11)?.contentSnippet).toBeUndefined()
    expect(phase2.get(11)?.abortedReason).toMatch(/output_limit_exceeded|ratio_limit_exceeded/)

    db.close()
  })
})
