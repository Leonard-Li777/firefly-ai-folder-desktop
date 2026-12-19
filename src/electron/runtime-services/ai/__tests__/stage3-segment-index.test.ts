import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import {
  GENESIS_V1_SCHEMA,
  V4_WEMM_AV_ENHANCEMENT_DOWN_SQL,
  ensureWeMMAvSegmentSchema,
  runV4WemmAvEnhancementMigration
} from '../../database/database'
import {
  classifyStage3ColumnMatch,
  escapeSqlLikePattern,
  normalizeStage3SearchQuery,
  normalizeStage3Segments,
  pickMainContentDescriptionFromStage3,
  replaceStage3SegmentIndex
} from '../stage3-segment-index'

const EXPECTED_SEGMENT_OBJECTS = [
  'video_av_segment_index',
  'uq_video_av_seg_idx_key',
  'idx_video_av_seg_idx_fp',
  'video_av_segment_fts',
  'trg_video_av_seg_fts_ai',
  'trg_video_av_seg_fts_ad',
  'trg_video_av_seg_fts_au',
  'trg_files_delete_segments',
  'trg_video_av_enh_cleanup_segments_ad',
  'trg_video_av_enh_cleanup_segments_au'
] as const

function createV414BaselineDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL DEFAULT 1,
      file_fingerprint TEXT NOT NULL,
      file_name TEXT,
      description TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content TEXT,
      asr TEXT
    );
    CREATE VIRTUAL TABLE files_fts USING fts5(name, description, content, tags);
    CREATE VIRTUAL TABLE files_fts_trigram USING fts5(name, description, content, tags, tokenize='trigram');
    CREATE VIRTUAL TABLE files_fts_pinyin USING fts5(name_py, desc_py);
    CREATE TRIGGER trg_files_fts_delete AFTER DELETE ON files
    BEGIN
      DELETE FROM files_fts WHERE rowid = OLD.id;
      DELETE FROM files_fts_trigram WHERE rowid = OLD.id;
      DELETE FROM files_fts_pinyin WHERE rowid = OLD.id;
    END;
    PRAGMA user_version = 3;
  `)
  return db
}

function getMasterSqlMap(db: Database.Database, names: readonly string[]): Record<string, string> {
  const placeholders = names.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${placeholders})`)
    .all(...names) as Array<{ name: string; sql: string }>
  const out: Record<string, string> = {}
  for (const r of rows) {
    out[r.name] = (r.sql || '').replace(/\s+/g, ' ').trim()
  }
  return out
}

describe('Ticket 01: V4 单源分段 FTS Schema 与 Stage 3 1A+2B 闭环', () => {
  it('v4.1.4 基线库执行 V4 升级 2 次幂等 + DOWN 回滚不破坏既有 trg_files_fts_delete', () => {
    const db = createV414BaselineDb()

    // 重复执行 2 次幂等
    runV4WemmAvEnhancementMigration(db)
    runV4WemmAvEnhancementMigration(db)

    const upgradedMap = getMasterSqlMap(db, EXPECTED_SEGMENT_OBJECTS)
    for (const name of EXPECTED_SEGMENT_OBJECTS) {
      expect(upgradedMap[name], `missing ${name}`).toBeTruthy()
    }

    // 与 GENESIS_V1_SCHEMA 全新装库 sqlite_master.sql 一致
    const freshDb = new Database(':memory:')
    freshDb.exec(GENESIS_V1_SCHEMA)
    const freshMap = getMasterSqlMap(freshDb, EXPECTED_SEGMENT_OBJECTS)
    expect(upgradedMap).toEqual(freshMap)
    freshDb.close()

    // 回滚 DOWN_SQL
    db.exec(V4_WEMM_AV_ENHANCEMENT_DOWN_SQL)
    const afterDown = getMasterSqlMap(db, EXPECTED_SEGMENT_OBJECTS)
    expect(Object.keys(afterDown)).toHaveLength(0)

    // 原 trg_files_fts_delete 完好无损，删除 files 不报错且清理旧三张 FTS
    db.prepare(
      `INSERT INTO files (id, workspace_id, file_fingerprint, file_name) VALUES (1, 1, 'fp1', 'demo.mp4')`
    ).run()
    db.prepare(`INSERT INTO files_fts (rowid, name) VALUES (1, 'demo.mp4')`).run()
    db.prepare(`INSERT INTO files_fts_trigram (rowid, name) VALUES (1, 'demo.mp4')`).run()
    db.prepare(`INSERT INTO files_fts_pinyin (rowid, name_py) VALUES (1, 'demo')`).run()

    expect(() => db.prepare(`DELETE FROM files WHERE id = 1`).run()).not.toThrow()
    expect((db.prepare(`SELECT COUNT(*) AS c FROM files_fts`).get() as { c: number }).c).toBe(0)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM files_fts_trigram`).get() as { c: number }).c
    ).toBe(0)
    expect(
      (db.prepare(`SELECT COUNT(*) AS c FROM files_fts_pinyin`).get() as { c: number }).c
    ).toBe(0)

    db.close()
  })

  it('早期开发库（user_version >= 4 但缺分段表）经 ensureWeMMAvSegmentSchema 自动补齐且幂等', () => {
    const db = createV414BaselineDb()
    db.pragma('user_version = 4')
    expect(Object.keys(getMasterSqlMap(db, EXPECTED_SEGMENT_OBJECTS))).toHaveLength(0)

    ensureWeMMAvSegmentSchema(db)
    ensureWeMMAvSegmentSchema(db)

    const map = getMasterSqlMap(db, EXPECTED_SEGMENT_OBJECTS)
    for (const name of EXPECTED_SEGMENT_OBJECTS) {
      expect(map[name]).toBeTruthy()
    }
    db.close()
  })

  it('FTS5 触发器一致性：replaceStage3SegmentIndex / DELETE files / enhancements 删除与重置均保持 integrity-check 与 docsize=0', () => {
    const db = createV414BaselineDb()
    ensureWeMMAvSegmentSchema(db)

    const seed = () => {
      db.prepare(
        `INSERT OR REPLACE INTO files (id, workspace_id, file_fingerprint, file_name, description)
         VALUES (10, 1, 'fp_a', 'concert.mp4', '原始描述')`
      ).run()
      db.prepare(
        `INSERT OR REPLACE INTO file_contents (file_fingerprint, content, asr)
         VALUES ('fp_a', 'raw-content', 'Stage1 全局30秒语音')`
      ).run()
      db.prepare(
        `INSERT OR REPLACE INTO video_av_enhancements (
           workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec,
           stage3_status, stage3_summary_json, updated_at
         ) VALUES ('1', 'fp_a', 0, 180, 0, 180, 'done', '{"segments":[]}', 1700000000)`
      ).run()
      replaceStage3SegmentIndex(db, '1', 'fp_a', [
        {
          segIndex: 0,
          startSec: 0,
          endSec: 30,
          summary: '舞台灯光与钢琴独奏',
          speechText: '大家好欢迎来到音乐会'
        },
        {
          segIndex: 1,
          startSec: 30,
          endSec: 60,
          summary: '大提琴合奏特写',
          speechText: '下一首是月光奏鸣曲'
        }
      ])
    }

    const assertZeroClean = () => {
      expect(() =>
        db.exec(`INSERT INTO video_av_segment_fts(video_av_segment_fts) VALUES('integrity-check')`)
      ).not.toThrow()
      const docsize = db
        .prepare(`SELECT COUNT(*) AS c FROM video_av_segment_fts_docsize`)
        .get() as { c: number }
      expect(docsize.c).toBe(0)
      const hit = db
        .prepare(
          `SELECT COUNT(*) AS c FROM video_av_segment_fts WHERE video_av_segment_fts MATCH '"钢琴独奏"'`
        )
        .get() as { c: number }
      expect(hit.c).toBe(0)
    }

    // 1. 写入并替换
    seed()
    expect(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM video_av_segment_fts WHERE video_av_segment_fts MATCH '"钢琴独奏"'`
          )
          .get() as { c: number }
      ).c
    ).toBe(1)

    replaceStage3SegmentIndex(db, '1', 'fp_a', [
      {
        segIndex: 0,
        startSec: 0,
        endSec: 25,
        summary: '小提琴独奏现场',
        speechText: '欢迎欣赏巴赫'
      }
    ])
    expect(() =>
      db.exec(`INSERT INTO video_av_segment_fts(video_av_segment_fts) VALUES('integrity-check')`)
    ).not.toThrow()
    expect(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM video_av_segment_fts WHERE video_av_segment_fts MATCH '"钢琴独奏"'`
          )
          .get() as { c: number }
      ).c
    ).toBe(0)
    expect(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM video_av_segment_fts WHERE video_av_segment_fts MATCH '"小提琴"'`
          )
          .get() as { c: number }
      ).c
    ).toBe(1)

    // 2. DELETE FROM files -> trg_files_delete_segments
    db.prepare(`DELETE FROM files WHERE id = 10`).run()
    assertZeroClean()

    // 3. DELETE FROM video_av_enhancements -> trg_video_av_enh_cleanup_segments_ad
    seed()
    db.prepare(
      `DELETE FROM video_av_enhancements WHERE workspace_id = '1' AND file_fingerprint = 'fp_a'`
    ).run()
    assertZeroClean()

    // 4. UPDATE stage3_status -> 'failed' -> trg_video_av_enh_cleanup_segments_au
    seed()
    db.prepare(
      `UPDATE video_av_enhancements SET stage3_status = 'failed' WHERE workspace_id = '1' AND file_fingerprint = 'fp_a'`
    ).run()
    assertZeroClean()

    // 5. UPDATE stage3_summary_json = NULL -> trg_video_av_enh_cleanup_segments_au
    seed()
    db.prepare(
      `UPDATE video_av_enhancements SET stage3_summary_json = NULL WHERE workspace_id = '1' AND file_fingerprint = 'fp_a'`
    ).run()
    assertZeroClean()

    // 1A + 2B 验证：file_contents.asr 与 files.description 全程不受影响
    const fc = db
      .prepare(`SELECT content, asr FROM file_contents WHERE file_fingerprint = 'fp_a'`)
      .get() as { content: string; asr: string }
    expect(fc.asr).toBe('Stage1 全局30秒语音')
    expect(fc.content).toBe('raw-content')

    db.close()
  })

  it('纯函数：normalizeStage3Segments / pickMainContentDescriptionFromStage3 / normalizeStage3SearchQuery / classifyStage3ColumnMatch', () => {
    const normalized = normalizeStage3Segments([
      { startSec: 0, endSec: 12.345, summary: '  开场片头  ', speechText: '' },
      { startSec: -1, endSec: 5, summary: '非法负起点', speechText: '' },
      { startSec: 20, endSec: 20, summary: '零时长非法', speechText: '' },
      { startSec: 12.345, endSec: 45.678, summary: '', speechText: '' },
      { startSec: 45.678, endSec: 90.123, summary: '核心讲解段', speechText: '今天讲解 AI 搜索' },
      { startSec: 90.123, endSec: 130, summary: '结尾总结', speechText: '感谢观看' }
    ])
    // 保留原始数组下标 0, 4, 5
    expect(normalized.map(s => s.segIndex)).toEqual([0, 4, 5])
    expect(normalized[0].endSec).toBe(12.35)
    expect(normalized[1].startSec).toBe(45.68)

    // 主体摘要：>=3 段且 >=60s 跳过片头取第 2 段
    expect(pickMainContentDescriptionFromStage3(normalized, 130)).toBe('核心讲解段')
    // 短视频 <60s 取第 1 段
    expect(pickMainContentDescriptionFromStage3(normalized, 45)).toBe('开场片头')

    // 检索词归一与分档
    const q = normalizeStage3SearchQuery('  钢琴　演奏 AI %_  ')
    expect(q.rawTokens).toEqual(['钢琴', '演奏', 'AI', '%_'])
    expect(q.longTokens).toEqual([])
    expect(q.shortTokens).toEqual(['钢琴', '演奏', 'AI', '%_'])
    expect(q.ftsMatchExpr).toBeNull()

    const qMixed = normalizeStage3SearchQuery('钢琴演奏 AI')
    expect(qMixed.longTokens).toEqual(['钢琴演奏'])
    expect(qMixed.shortTokens).toEqual(['AI'])
    expect(qMixed.ftsMatchExpr).toBe('"钢琴演奏"')
    expect(qMixed.shortLikePatterns).toEqual(['%AI%'])

    expect(escapeSqlLikePattern('100%_test\\x')).toBe('100\\%\\_test\\\\x')

    // 列归属分类
    expect(classifyStage3ColumnMatch('钢琴独奏', '今天聊 AI', ['钢琴', 'AI'])).toBe('both')
    expect(classifyStage3ColumnMatch('钢琴独奏', '背景无语音', ['钢琴'])).toBe('summary')
    expect(classifyStage3ColumnMatch('空镜头', '今天聊 AI', ['AI'])).toBe('speech')
    expect(classifyStage3ColumnMatch('空镜头', '无关内容', ['钢琴'])).toBeNull()
  })

  it('容错修复被 max_new_tokens 截断的原始 JSON 摘要与对白字段', () => {
    const truncated =
      '{"summary":"视频画面展示了一位女性演奏小提琴的特写，随后切换至乐队演奏场景。", "camera_movement": ["特写", "切换"], "mood_tags": ["轻松"], "bgm_description": "管弦乐", "speech_text": "潜规则解读，几番的操作蚂蚁'
    const normalized = normalizeStage3Segments([
      { startSec: 0, endSec: 413, summary: truncated, speechText: '' }
    ])
    expect(normalized).toHaveLength(1)
    expect(normalized[0].summary).toBe(
      '视频画面展示了一位女性演奏小提琴的特写，随后切换至乐队演奏场景。'
    )
    expect(normalized[0].speechText).toBe('潜规则解读，几番的操作蚂蚁')
  })
})
