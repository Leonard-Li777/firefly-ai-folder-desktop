import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { TagReconciliationArbiter } from '@firefly/core-engine'
import type { Stage3ControlledEgressResult } from '@firefly/core-engine/av-enhance/wemm-stage3-egress'
import { ensureWeMMAvSegmentSchema } from '../../database/database'
import { persistStage3ControlledEgress } from '../av-enhance-stage3-persistence'

function createDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL DEFAULT 1,
      file_fingerprint TEXT NOT NULL,
      language TEXT,
      description TEXT,
      pinyin_state INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content TEXT,
      asr TEXT
    );
  `)
  ensureWeMMAvSegmentSchema(db)
  return db
}

describe('persistStage3ControlledEgress (终裁 1A + 2B)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('2B 切断 files.description 写入、1A 保留 file_contents.asr，并同事务同步分段结构化索引与受控标签', () => {
    const db = createDb()
    db.prepare(
      `INSERT INTO files (workspace_id, file_fingerprint, language, description, pinyin_state) VALUES (1, ?, ?, ?, 1)`
    ).run('fp_vid_1', 'zh-CN', '')
    db.prepare(`INSERT INTO file_contents (file_fingerprint, content, asr) VALUES (?, ?, ?)`).run(
      'fp_vid_1',
      'orig-content',
      'Stage1 30秒原始语音'
    )
    db.prepare(
      `INSERT INTO video_av_enhancements (
         workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec,
         stage3_status, stage3_summary_json, updated_at
       ) VALUES ('1', 'fp_vid_1', 0, 120, 0, 120, 'done', ?, 1700000000)`
    ).run(
      JSON.stringify({
        segments: [
          { startSec: 0, endSec: 30, summary: '海边日落航拍画面', speechText: '欢迎来到海南三亚' },
          { startSec: 30, endSec: 65, summary: '沙滩篝火晚会', speechText: '夜幕降临大家唱歌' }
        ]
      })
    )

    const reconcileSpy = vi
      .spyOn(TagReconciliationArbiter, 'reconcileAndSaveNormalized')
      .mockReturnValue(undefined as any)
    const queueFts = vi.fn()

    const egress: Stage3ControlledEgressResult = {
      tags: [
        {
          kind: 'controlled',
          code: 'omw.00001740.n',
          confidence: 0.92,
          group: 'visual'
        } as any
      ],
      textSource: {
        combinedSummary: '海边日落航拍画面',
        combinedSpeechText: '欢迎来到海南三亚',
        bgmDescriptions: ['舒缓钢琴曲']
      },
      stats: {
        rawExtracted: 1,
        admittedCount: 1,
        controlledHits: 1,
        extCreated: 0,
        deferredOffline: 0,
        rejectedCount: 0
      }
    }

    const res = persistStage3ControlledEgress({
      db,
      workspaceId: '1',
      fileFingerprint: 'fp_vid_1',
      segIndex: 0,
      egress,
      queueFtsSyncFn: queueFts
    })

    expect(res).toEqual({
      tagsPersisted: 1,
      descriptionBackfilled: false,
      segmentsIndexed: 2,
      ftsQueued: true
    })
    expect(reconcileSpy).toHaveBeenCalledTimes(1)
    expect(queueFts).toHaveBeenCalledWith('fp_vid_1')

    // 2B: files.description 与 file_contents.content 零写入
    const fileRow = db
      .prepare('SELECT description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get('fp_vid_1') as { description: string; pinyin_state: number }
    expect(fileRow.description).toBe('')
    expect(fileRow.pinyin_state).toBe(0)

    // 1A: file_contents.asr 字节级不变
    const contentRow = db
      .prepare('SELECT content, asr FROM file_contents WHERE file_fingerprint = ?')
      .get('fp_vid_1') as { content: string; asr: string }
    expect(contentRow.content).toBe('orig-content')
    expect(contentRow.asr).toBe('Stage1 30秒原始语音')

    // 分段索引已写入并可被 FTS5 MATCH 命中
    const segRows = db
      .prepare(
        `SELECT seg_index, summary, speech_text FROM video_av_segment_index
         WHERE workspace_id = '1' AND file_fingerprint = 'fp_vid_1' ORDER BY seg_index ASC`
      )
      .all() as Array<{ seg_index: number; summary: string; speech_text: string }>
    expect(segRows).toHaveLength(2)
    expect(segRows[0].summary).toBe('海边日落航拍画面')
    expect(segRows[1].speech_text).toBe('夜幕降临大家唱歌')

    db.close()
  })

  it('无新标签且无分段时保持静默，不覆写用户描述且不触发 FTS', () => {
    const db = createDb()
    db.prepare(
      `INSERT INTO files (workspace_id, file_fingerprint, language, description, pinyin_state) VALUES (1, ?, ?, ?, 1)`
    ).run('fp_vid_2', 'zh-CN', '用户手写描述')

    const reconcileSpy = vi
      .spyOn(TagReconciliationArbiter, 'reconcileAndSaveNormalized')
      .mockReturnValue(undefined as any)
    const queueFts = vi.fn()

    const egress: Stage3ControlledEgressResult = {
      tags: [],
      textSource: {
        combinedSummary: '不应覆盖旧描述',
        combinedSpeechText: '',
        bgmDescriptions: []
      },
      stats: {
        rawExtracted: 0,
        admittedCount: 0,
        controlledHits: 0,
        extCreated: 0,
        deferredOffline: 0,
        rejectedCount: 0
      }
    }

    const res = persistStage3ControlledEgress({
      db,
      workspaceId: '1',
      fileFingerprint: 'fp_vid_2',
      segIndex: 0,
      egress,
      queueFtsSyncFn: queueFts
    })

    expect(res).toEqual({
      tagsPersisted: 0,
      descriptionBackfilled: false,
      segmentsIndexed: 0,
      ftsQueued: false
    })
    expect(reconcileSpy).not.toHaveBeenCalled()
    expect(queueFts).not.toHaveBeenCalled()

    const row = db
      .prepare('SELECT description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get('fp_vid_2') as { description: string; pinyin_state: number }
    expect(row.description).toBe('用户手写描述')
    expect(row.pinyin_state).toBe(1)

    db.close()
  })
})
