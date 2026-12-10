import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => 'zh-CN'
    })
  }
}))

import { queryVideoChunkTagCandidates } from '../hybrid-candidates-lexical'
import { buildRankedCandidates } from '../hybrid-ranking-and-assembly'
import type { HybridSearchHost, NameMapEntry } from '../hybrid-search-host'

function createTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER DEFAULT 1,
      is_ignored INTEGER DEFAULT 0
    );
    CREATE TABLE file_video_chunks (
      file_fingerprint TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      rep_pts_sec REAL,
      PRIMARY KEY (file_fingerprint, chunk_index)
    );
    CREATE TABLE file_chunk_tags (
      file_fingerprint TEXT NOT NULL,
      chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
      tag_code TEXT NOT NULL,
      via_parent_code TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'visual',
      start_sec REAL NOT NULL DEFAULT 0,
      end_sec REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (file_fingerprint, chunk_index, tag_code, via_parent_code, source)
    ) WITHOUT ROWID;
    CREATE TABLE tag_aliases (
      locale TEXT NOT NULL,
      tag_code TEXT NOT NULL,
      lemma TEXT NOT NULL,
      is_canonical INTEGER DEFAULT 1
    );
    CREATE TABLE file_tags_private (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      origin_locale TEXT NOT NULL DEFAULT 'und'
    );
  `)
  return db
}

describe('Phase 1 纯本地 SQLite 视频切片标签搜索（file_chunk_tags）', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createTestDb()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, name, path)
       VALUES (1, 'fp_vid_1', 'vlog_001.mp4', 'D:\\ws1\\vlog_001.mp4'),
              (2, 'fp_vid_other_ws', 'vlog_002.mp4', 'D:\\ws2\\vlog_002.mp4')`
    ).run()

    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec)
       VALUES ('fp_vid_1', 2, 20, 28, 25),
              ('fp_vid_1', 5, 50, 58, 55),
              ('fp_vid_other_ws', 0, 0, 8, 4)`
    ).run()

    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES ('fp_vid_1', 2, 'omw.sunset.n', '', 0.72, 'visual', 20, 28),
              ('fp_vid_1', 5, 'omw.sunset.n', '', 0.91, 'visual', 50, 58),
              ('fp_vid_other_ws', 0, 'omw.sunset.n', '', 0.95, 'visual', 0, 8)`
    ).run()

    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical)
       VALUES ('zh-CN', 'omw.sunset.n', '日落', 1),
              ('en-US', 'omw.sunset.n', 'sunset', 1)`
    ).run()
  })

  afterEach(() => {
    db.close()
  })

  it('仅存于 file_chunk_tags 的画面标签在 Phase 1 命中视频、严格隔离工作区并携带命中切片列表', () => {
    const hits = queryVideoChunkTagCandidates(
      db,
      '日落',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'zh-CN'
    )

    expect(hits.size).toBe(1)
    expect(hits.has('fp_vid_other_ws')).toBe(false)

    const hit = hits.get('fp_vid_1')!
    expect(hit.rank).toBe(1)
    // matchedChunk 取最高置信度切片（chunk 5，confidence 0.91）
    expect(hit.matchedChunk.chunkIndex).toBe(5)
    expect(hit.matchedChunk.startSec).toBe(50)
    expect(hit.matchedChunk.endSec).toBe(58)
    expect(hit.matchedChunk.repPtsSec).toBe(55)
    // matchedChunks 按时间升序展示（20s -> 50s）
    expect(hit.matchedChunks.map(c => c.chunkIndex)).toEqual([2, 5])
    expect(hit.matchedChunks.map(c => c.startSec)).toEqual([20, 50])
  })

  it('支持通过当前语言 tag_aliases 英文别名反查命中切片', () => {
    const hits = queryVideoChunkTagCandidates(
      db,
      'sunset',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'en-US'
    )
    expect(hits.has('fp_vid_1')).toBe(true)
    expect(hits.get('fp_vid_1')!.matchedChunks.map(c => c.chunkIndex)).toEqual([2, 5])
  })

  it('buildRankedCandidates 在 Phase 1 直接透传切片标签命中，并在 Phase 2 与向量切片去重合并', () => {
    const chunkTagMap = queryVideoChunkTagCandidates(
      db,
      '日落',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'zh-CN'
    )

    const mockHost = {
      queryNameMap: () =>
        new Map<string, NameMapEntry>([
          [
            'fp_vid_1',
            { name: 'vlog_001.mp4', smartName: '旅行记录', path: 'D:\\ws1\\vlog_001.mp4' }
          ]
        ])
    } as unknown as HybridSearchHost

    // Phase 1：vecRankMap 为空，但候选已进入结果池且带 matchedChunks
    const p1 = buildRankedCandidates(mockHost, {
      keyword: '日落',
      ftsRankMap: new Map(),
      exactRankMap: new Map(),
      vecRankMap: new Map(),
      chunkTagMap
    })
    expect(p1.candidates).toHaveLength(1)
    expect(p1.candidates[0].hasLiteral).toBe(true)
    expect(p1.candidates[0].matchedChunk?.chunkIndex).toBe(5)
    expect(p1.candidates[0].matchedChunks?.map(c => c.chunkIndex)).toEqual([2, 5])

    // Phase 2：向量路补充命中 chunk 8，去重保留 chunk 2/5 并按时间升序合并
    const p2 = buildRankedCandidates(mockHost, {
      keyword: '日落',
      ftsRankMap: new Map(),
      exactRankMap: new Map(),
      vecRankMap: new Map([
        [
          'fp_vid_1',
          {
            rank: 1,
            score: 0.68,
            matchedChunk: { chunkIndex: 8, startSec: 80, endSec: 88, similarity: 0.68 },
            matchedChunks: [
              { chunkIndex: 5, startSec: 50, endSec: 58, similarity: 0.62 },
              { chunkIndex: 8, startSec: 80, endSec: 88, similarity: 0.68 }
            ]
          }
        ]
      ]),
      chunkTagMap
    })
    expect(p2.candidates).toHaveLength(1)
    expect(p2.candidates[0].matchedChunks?.map(c => c.chunkIndex)).toEqual([2, 5, 8])
  })

  it('UNION ALL + WHERE EXISTS 去重：tag_aliases 多别名同命中不重复行、私有标签命中且转义 %/_ 通配符', () => {
    // 1. 同 tag_code 多个别名同时匹配 '日落'，WHERE EXISTS 防止 JOIN 笛卡尔膨胀
    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical)
       VALUES ('zh-CN', 'omw.sunset.n', '海边日落', 0),
              ('zh-CN', 'omw.sunset.n', '日落黄昏', 0)`
    ).run()
    const dedupHits = queryVideoChunkTagCandidates(
      db,
      '日落',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'zh-CN'
    )
    expect(dedupHits.size).toBe(1)
    expect(dedupHits.get('fp_vid_1')!.matchedChunks.map(c => c.chunkIndex)).toEqual([2, 5])

    // 2. 私有标签经 file_tags_private 命中，且包含 % / _ 字面量时不会误匹配通配符干扰项
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec)
       VALUES ('fp_vid_1', 9, 90, 96, 93),
              ('fp_vid_1', 10, 100, 106, 103)`
    ).run()
    db.prepare(
      `INSERT INTO file_tags_private (code, name, origin_locale)
       VALUES ('_ext.discount.12345678', '100%纯棉', 'zh-CN'),
              ('_ext.noise.87654321', '1000纯棉', 'zh-CN'),
              ('_ext.proj.abcdef12', 'proj_alpha', 'en-US'),
              ('_ext.projnoise.fedcba21', 'projXalpha', 'en-US')`
    ).run()
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES ('fp_vid_1', 9, '_ext.discount.12345678', '', 0.88, 'text', 90, 96),
              ('fp_vid_1', 10, '_ext.noise.87654321', '', 0.99, 'text', 100, 106),
              ('fp_vid_1', 9, '_ext.proj.abcdef12', '', 0.86, 'asr', 90, 96),
              ('fp_vid_1', 10, '_ext.projnoise.fedcba21', '', 0.99, 'asr', 100, 106)`
    ).run()

    const pctHits = queryVideoChunkTagCandidates(
      db,
      '100%',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'zh-CN'
    )
    expect(pctHits.has('fp_vid_1')).toBe(true)
    expect(pctHits.get('fp_vid_1')!.matchedChunks.map(c => c.chunkIndex)).toEqual([9])

    const underscoreHits = queryVideoChunkTagCandidates(
      db,
      'proj_alpha',
      ['wf.workspace_id = ?'],
      [1],
      100,
      'en-US'
    )
    expect(underscoreHits.has('fp_vid_1')).toBe(true)
    expect(underscoreHits.get('fp_vid_1')!.matchedChunks.map(c => c.chunkIndex)).toEqual([9])
  })
})
