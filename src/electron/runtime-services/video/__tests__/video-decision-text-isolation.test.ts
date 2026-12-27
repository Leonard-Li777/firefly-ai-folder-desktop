import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => 'zh-CN'
    })
  }
}))

import {
  VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET,
  VIDEO_DECISION_TEXT_SOURCE,
  coalesceTagIntervalsBySource
} from '../video-chunk-tag-coalescing'
import {
  loadStage3TextSegments,
  tagVideoTextSegmentsWithDecision
} from '../video-decision-text-tagger'
import { FileVideoMixin } from '../../database/dao/file-dao/file-video'
import { queryVideoChunkTagCandidates } from '../../filesystem/virtual-directory-service/hybrid-candidates-lexical'
import type { DecisionRuntimePort } from '../../ai/decision-runtime-port'

function createVideoTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER DEFAULT 1,
      path TEXT,
      name TEXT,
      file_fingerprint TEXT,
      is_deleted INTEGER DEFAULT 0
    );
    CREATE TABLE file_video_chunks (
      file_fingerprint TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      rep_pts_sec REAL,
      meta TEXT,
      PRIMARY KEY (file_fingerprint, chunk_index)
    );
    CREATE TABLE file_chunk_tags (
      file_fingerprint TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      tag_code TEXT NOT NULL,
      via_parent_code TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'visual',
      start_sec REAL NOT NULL DEFAULT 0,
      end_sec REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (file_fingerprint, chunk_index, tag_code, via_parent_code, source)
    );
    CREATE TABLE video_av_segment_index (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      file_fingerprint TEXT NOT NULL,
      seg_index INTEGER NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      summary TEXT,
      speech_text TEXT
    );
    CREATE TABLE tag_aliases (
      locale TEXT NOT NULL,
      tag_code TEXT NOT NULL,
      lemma TEXT NOT NULL,
      is_canonical INTEGER DEFAULT 0
    );
    CREATE TABLE file_tags_private (
      code TEXT NOT NULL,
      name TEXT NOT NULL
    );
  `)
  return db
}

class TestFileVideoDao extends (FileVideoMixin as new (db: Database.Database) => any) {
  constructor(db: Database.Database) {
    super(db)
    ;(this as any).db = db
  }
}

describe('video decision_text isolation and coalescing', () => {
  it('coalesceTagIntervalsBySource preserves visual and decision_text separately for identical tagCode', () => {
    const groups = coalesceTagIntervalsBySource([
      {
        chunkIndex: 0,
        startSec: 0,
        endSec: 5,
        tagCode: 'meeting',
        source: 'visual',
        confidence: 0.8
      },
      {
        chunkIndex: VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + 0,
        startSec: 0,
        endSec: 20,
        tagCode: 'meeting',
        source: VIDEO_DECISION_TEXT_SOURCE,
        confidence: 0.9
      }
    ])

    expect(groups).toHaveLength(2)
    expect(groups.map(g => `${g.tagCode}:${g.source}`).sort()).toEqual([
      'meeting:decision_text',
      'meeting:visual'
    ])
  })

  it('deleteChunkTagsInRange deletes ONLY source=visual (both DELETE branches) with 0% loss of decision_text', () => {
    const db = createVideoTestDb()
    const dao = new TestFileVideoDao(db)
    const fp = 'vid_1'

    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, ?, ?, '', ?, ?, ?, ?)`
    ).run(fp, 0, 'cat', 0.9, 'visual', 0, 10)
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, ?, ?, '', ?, ?, ?, ?)`
    ).run(fp, 1, 'dog', 0.85, 'visual', 10, 20)
    // Same chunk_index AND same time range [0, 20), but source = 'decision_text'
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, ?, ?, '', ?, ?, ?, ?)`
    ).run(fp, 0, 'speech_topic', 0.88, VIDEO_DECISION_TEXT_SOURCE, 5, 15)
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, ?, ?, '', ?, ?, ?, ?)`
    ).run(
      fp,
      VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + 0,
      'budget',
      0.91,
      VIDEO_DECISION_TEXT_SOURCE,
      0,
      20
    )

    // Invoke private deleteChunkTagsInRange covering chunk 0 and time range [0, 20)
    ;(dao as any).deleteChunkTagsInRange(fp, 0, 20, [0])

    const remaining = db
      .prepare(
        `SELECT source, chunk_index, tag_code FROM file_chunk_tags WHERE file_fingerprint = ?`
      )
      .all(fp) as Array<{ source: string; chunk_index: number; tag_code: string }>

    expect(remaining.filter(r => r.source === 'visual')).toHaveLength(0)
    expect(remaining.filter(r => r.source === VIDEO_DECISION_TEXT_SOURCE)).toHaveLength(2)
    db.close()
  })

  it('deleteVideoChunks supports scope=visual (preserves decision_text) vs default all (full clear)', () => {
    const db = createVideoTestDb()
    const dao = new TestFileVideoDao(db)
    const fp = 'vid_2'

    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta)
       VALUES (?, 0, 0, 10, 5, '{}')`
    ).run(fp)
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, 0, 'visual_tag', '', 0.9, 'visual', 0, 10)`
    ).run(fp)
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, ?, 'text_tag', '', 0.9, 'decision_text', 0, 20)`
    ).run(fp, VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET)

    dao.deleteVisualVideoChunks(fp)
    const afterVisualDelete = db
      .prepare(`SELECT source, tag_code FROM file_chunk_tags WHERE file_fingerprint = ?`)
      .all(fp) as Array<{ source: string; tag_code: string }>
    expect(afterVisualDelete).toEqual([{ source: 'decision_text', tag_code: 'text_tag' }])

    dao.deleteVideoChunks(fp)
    const afterFullDelete = db
      .prepare(`SELECT source, tag_code FROM file_chunk_tags WHERE file_fingerprint = ?`)
      .all(fp)
    expect(afterFullDelete).toHaveLength(0)
    db.close()
  })

  it('LEFT JOIN isolates visual chunks for both file-video.ts and hybrid-candidates-lexical.ts', () => {
    const db = createVideoTestDb()
    const dao = new TestFileVideoDao(db)
    const fp = 'vid_3'

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint) VALUES (1, '/v.mp4', 'v.mp4', ?)`
    ).run(fp)
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta)
       VALUES (?, 0, 0, 10, 8, '{"natural_break_before":1}')`
    ).run(fp)
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, 0, 'budget', '', 0.8, 'visual', 0, 10)`
    ).run(fp)
    // Same chunk_index = 0 with source = 'decision_text' must NOT join visual chunk meta / rep_pts_sec
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, 0, 'budget', '', 0.85, 'decision_text', 12, 30)`
    ).run(fp)
    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES ('zh-CN', 'budget', '预算', 1)`
    ).run()

    const tags = dao.getVideoChunkTags(fp)
    const visualTag = tags.find((t: any) => t.source === 'visual')
    const decisionTag = tags.find((t: any) => t.source === 'decision_text')
    expect(visualTag.naturalBreakBefore).toBe(true)
    expect(decisionTag.naturalBreakBefore).toBe(false)

    const hits = queryVideoChunkTagCandidates(db, '预算', ['wf.is_deleted = 0'], [], 10)
    const fileHit = hits.get(fp)
    expect(fileHit).toBeDefined()
    // Both visual:0 and decision_text:0 must be preserved (no cross-source overwrite)
    expect(fileHit!.matchedChunks).toHaveLength(2)
    const decisionChunk = fileHit!.matchedChunks.find(c => c.startSec === 12)
    expect(decisionChunk).toBeDefined()
    // decision_text must fall back to matched.start_sec (12), NOT visual rep_pts_sec (8)
    expect(decisionChunk!.repPtsSec).toBe(12)
    db.close()
  })

  it('tags Stage 3 video_av_segment_index without touching visual tags, falls back to ASR, and uses 1_000_000 + seg_index', async () => {
    const db = createVideoTestDb()
    const fp = 'vid_4'

    // Existing visual tag that MUST NOT be sent to DecisionRuntimePort or overwritten
    db.prepare(
      `INSERT INTO file_chunk_tags (file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec)
       VALUES (?, 0, 'visual_only_dog', '', 0.95, 'visual', 0, 5)`
    ).run(fp)

    const batchEvaluate = vi.fn<DecisionRuntimePort['batchEvaluate']>(
      async (_state, questions) => ({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: Object.fromEntries(
          questions.map(q => [
            q.id,
            {
              questionId: q.id,
              type: 'noul' as const,
              noulProbability: 0.88,
              probabilities: { true: 0.88, false: 0.12 },
              confidence: 0.88,
              route: 'auto' as const
            }
          ])
        )
      })
    )

    // 1. No Stage 3 -> ASR fallback
    expect(loadStage3TextSegments(db, fp)).toHaveLength(0)
    const asrRes = await tagVideoTextSegmentsWithDecision({
      db,
      fileFingerprint: fp,
      port: { batchEvaluate },
      candidateTags: [{ tagCode: 'meeting', description: 'meeting discussion' }],
      fallbackAsrSegments: [
        { segIndex: 2, startSec: 40, endSec: 60, speechText: 'Let us start the meeting' }
      ]
    })
    expect(asrRes.segmentSource).toBe('asr_fallback')
    expect(asrRes.rows[0].chunkIndex).toBe(VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + 2)
    expect(JSON.stringify(batchEvaluate.mock.calls)).not.toContain('visual_only_dog')

    // 2. Stage 3 ready -> idempotently replaces decision_text while keeping visual
    db.prepare(
      `INSERT INTO video_av_segment_index (workspace_id, file_fingerprint, seg_index, start_sec, end_sec, summary, speech_text)
       VALUES ('1', ?, 0, 0, 20, 'Q4 budget planning', 'Reviewing Q4 budget')`
    ).run(fp)
    const s3Res = await tagVideoTextSegmentsWithDecision({
      db,
      fileFingerprint: fp,
      workspaceId: '1',
      port: { batchEvaluate },
      candidateTags: [{ tagCode: 'finance', description: 'budget and finance' }]
    })
    expect(s3Res.segmentSource).toBe('stage3_index')

    const rows = db
      .prepare(
        `SELECT source, chunk_index, tag_code FROM file_chunk_tags WHERE file_fingerprint = ? ORDER BY source, chunk_index`
      )
      .all(fp) as Array<{ source: string; chunk_index: number; tag_code: string }>
    expect(rows).toEqual([
      {
        source: VIDEO_DECISION_TEXT_SOURCE,
        chunk_index: VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + 0,
        tag_code: 'finance'
      },
      { source: 'visual', chunk_index: 0, tag_code: 'visual_only_dog' }
    ])
    db.close()
  })
})
