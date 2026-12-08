import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DIMENSION_CODES, concept } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../../database/database'

vi.mock('@firefly/core-engine', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/core-engine')>()
  return {
    ...actual,
    preResolveControlledCandidates: vi.fn().mockResolvedValue(0)
  }
})

import { aggregateVideoSegmentEnrichmentAfterCompletion } from '../file-processor/video-segment-enrichment-aggregator'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function seedVideo(
  db: Database.Database,
  opts: {
    fileFingerprint: string
    smartName?: string
    description?: string | null
    segments: Array<{
      segmentIndex: number
      status: string
      startPtsSec: number
      endPtsSec: number
    }>
  }
) {
  db.prepare(
    `INSERT INTO files (file_fingerprint, smart_name, description, size, extension, file_group, pinyin_state)
     VALUES (?, ?, ?, 204800, '.mp4', 'video', 1)`
  ).run(opts.fileFingerprint, opts.smartName ?? '海边日落旅行.mp4', opts.description ?? null)

  db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
    opts.fileFingerprint,
    JSON.stringify({ perception: {} })
  )

  const insertSeg = db.prepare(
    `INSERT INTO file_video_segments (
       id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'test_hash', 1000, 1000)`
  )
  for (const s of opts.segments) {
    insertSeg.run(
      `${opts.fileFingerprint}:${s.segmentIndex}`,
      opts.fileFingerprint,
      s.segmentIndex,
      s.startPtsSec,
      s.endPtsSec,
      s.status
    )
  }
}

function readTagCodes(db: Database.Database, fp: string): string[] {
  const rows = db
    .prepare('SELECT tag_code FROM file_tag_relations WHERE file_fingerprint = ?')
    .all(fp) as Array<{ tag_code: string }>
  return rows.map(r => r.tag_code)
}

function readPerception(db: Database.Database, fp: string): Record<string, any> {
  const row = db.prepare('SELECT meta FROM file_contents WHERE file_fingerprint = ?').get(fp) as
    | { meta?: string }
    | undefined
  if (!row?.meta) return {}
  return JSON.parse(row.meta).perception || {}
}

describe('aggregateVideoSegmentEnrichmentAfterCompletion (#44)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createInMemoryDb()
  })

  afterEach(() => {
    db.close()
  })

  it('未完成全部目标切片时仅暂存切片视觉信号，不提前触发聚合与摘要改写', async () => {
    const fp = 'fp_video_enrich_partial'
    seedVideo(db, {
      fileFingerprint: fp,
      description: '开场记录海边漫步片段',
      segments: [
        { segmentIndex: 0, status: 'completed', startPtsSec: 0, endPtsSec: 300 },
        { segmentIndex: 1, status: 'completed', startPtsSec: 300, endPtsSec: 600 },
        { segmentIndex: 2, status: 'pending', startPtsSec: 600, endPtsSec: 900 }
      ]
    })

    const queueFtsSync = vi.fn()
    const res = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fp,
      segmentIndex: 1,
      effectiveLimitSec: 900,
      perception: {
        file_path: 'D:\\demo.mp4',
        mime_type: 'video/mp4',
        file_size: 204800,
        markdown_content: '',
        metadata: {},
        is_corrupted: false,
        audio_events: [],
        visual_tags: [
          { code: concept('风景'), name: '风景', confidence: 0.85 },
          { code: concept('美食'), name: '美食', confidence: 0.62 }
        ],
        keywords: ['夜市', '篝火']
      },
      queueFtsSync
    })

    expect(res.signalsRecorded).toBe(true)
    expect(res.allTargetSegmentsCompleted).toBe(false)
    expect(res.tagsAdded).toEqual([])
    expect(res.descriptionEnriched).toBe(false)
    expect(res.stage34Triggered).toBe(false)
    expect(queueFtsSync).not.toHaveBeenCalled()

    const perception = readPerception(db, fp)
    expect(perception.backfill_segment_signals['1'].tags).toHaveLength(2)
  })

  it('全目标切片补齐后聚合高置信/跨片复现视觉标签并无损丰富摘要，严格不覆盖 smart_name 且零 Stage 3/4', async () => {
    const fp = 'fp_video_enrich_complete'
    seedVideo(db, {
      fileFingerprint: fp,
      smartName: '海边日落旅行.mp4',
      description: '开场记录海边日落与沙滩散步',
      segments: [
        { segmentIndex: 0, status: 'completed', startPtsSec: 0, endPtsSec: 300 },
        { segmentIndex: 1, status: 'completed', startPtsSec: 300, endPtsSec: 600 },
        { segmentIndex: 2, status: 'completed', startPtsSec: 600, endPtsSec: 900 },
        // 超出有效上限 900s 的尾部 pending 切片不应阻塞 900s 上限内的聚合收口
        { segmentIndex: 3, status: 'pending', startPtsSec: 900, endPtsSec: 1200 }
      ]
    })

    const queueFtsSync = vi.fn()

    // 先完成 seg_1（携带跨片复现中置信词「美食」与单片噪声词「宠物」）
    db.prepare(
      `UPDATE file_video_segments SET status = 'pending' WHERE file_fingerprint = ? AND segment_index = 2`
    ).run(fp)

    await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fp,
      segmentIndex: 1,
      effectiveLimitSec: 900,
      perception: {
        file_path: 'D:\\demo.mp4',
        mime_type: 'video/mp4',
        file_size: 204800,
        markdown_content: '',
        metadata: {},
        is_corrupted: false,
        audio_events: [],
        visual_tags: [
          { code: concept('美食'), name: '美食', confidence: 0.62 },
          { code: concept('宠物'), name: '宠物', confidence: 0.6 },
          // 安全维度标签必须由 safety-aggregator 独占，这里应自动过滤
          {
            code: concept('R-18'),
            name: 'R-18',
            confidence: 0.99,
            via_parent_code: DIMENSION_CODES.CONTENT_RATING,
            engine: 'nsfw'
          }
        ],
        keywords: ['海鲜烧烤']
      },
      queueFtsSync
    })

    // 再完成 seg_2（携带高置信词「风景」+ 跨片复现词「美食」）
    db.prepare(
      `UPDATE file_video_segments SET status = 'completed' WHERE file_fingerprint = ? AND segment_index = 2`
    ).run(fp)

    const res = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fp,
      segmentIndex: 2,
      effectiveLimitSec: 900,
      perception: {
        file_path: 'D:\\demo.mp4',
        mime_type: 'video/mp4',
        file_size: 204800,
        markdown_content: '',
        metadata: {},
        is_corrupted: false,
        audio_events: [],
        visual_tags: [
          { code: concept('风景'), name: '风景', confidence: 0.88 },
          { code: concept('美食'), name: '美食', confidence: 0.64 }
        ],
        keywords: ['星空露营']
      },
      queueFtsSync
    })

    expect(res.allTargetSegmentsCompleted).toBe(true)
    expect(res.stage34Triggered).toBe(false)
    expect(res.descriptionEnriched).toBe(true)
    expect(queueFtsSync).toHaveBeenCalledWith(fp)

    const codes = readTagCodes(db, fp)
    expect(codes).toContain(concept('风景'))
    expect(codes).toContain(concept('美食'))
    // 单片低置信噪声词与安全维度词均不应被写入
    expect(codes).not.toContain(concept('宠物'))
    expect(codes).not.toContain(concept('R-18'))

    const fileRow = db
      .prepare('SELECT smart_name, description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get(fp) as { smart_name: string; description: string; pinyin_state: number }
    expect(fileRow.smart_name).toBe('海边日落旅行.mp4')
    expect(fileRow.description).toContain('开场记录海边日落与沙滩散步')
    expect(fileRow.description).toContain('后续片段补充画面')
    expect(fileRow.pinyin_state).toBe(0)

    const perception = readPerception(db, fp)
    expect(perception.backfill_enrichment.stage34Triggered).toBe(false)
    expect(perception.backfill_enrichment.stage34DecisionReason).toBe('zero_llm_waste_policy')

    // 幂等性校验：再次触发不会重复追加摘要或重复落标
    const res2 = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fp,
      segmentIndex: 2,
      effectiveLimitSec: 900,
      perception: {
        file_path: 'D:\\demo.mp4',
        mime_type: 'video/mp4',
        file_size: 204800,
        markdown_content: '',
        metadata: {},
        is_corrupted: false,
        audio_events: [],
        visual_tags: [{ code: concept('风景'), name: '风景', confidence: 0.88 }]
      },
      queueFtsSync
    })
    expect(res2.tagsAdded).toEqual([])
    expect(res2.descriptionEnriched).toBe(false)
    const fileRow2 = db
      .prepare('SELECT description FROM files WHERE file_fingerprint = ?')
      .get(fp) as { description: string }
    expect(fileRow2.description).toBe(fileRow.description)
  })
})
