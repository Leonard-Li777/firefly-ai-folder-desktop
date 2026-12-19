import os from 'node:os'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTROLLED_CONCEPTS,
  CONTROLLED_CONCEPT_DETAILS,
  DIMENSION_CODES,
  concept
} from '@firefly/shared'

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    getLocale: () => 'zh-CN'
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('@app/languages', () => ({
  t: (text: string, vars?: Record<string, any>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : text
}))

vi.mock('@firefly/core-engine', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/core-engine')>()
  return {
    ...actual,
    preResolveControlledCandidates: vi.fn().mockResolvedValue(0)
  }
})

import { GENESIS_V1_SCHEMA } from '../../database/database'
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
          { code: concept('旅行'), name: '旅行', confidence: 0.85 },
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
          { code: concept('截图'), name: '截图', confidence: 0.6 },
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
          { code: concept('旅行'), name: '旅行', confidence: 0.88 },
          { code: concept('美食'), name: '美食', confidence: 0.64 }
        ],
        keywords: ['星空露营'],
        one_sentence_desc: '夜幕降临后围坐海边篝火品尝烧烤并仰望星空'
      },
      queueFtsSync
    })

    expect(res.allTargetSegmentsCompleted).toBe(true)
    expect(res.stage34Triggered).toBe(false)
    expect(res.descriptionEnriched).toBe(true)
    expect(queueFtsSync).toHaveBeenCalledWith(fp)

    const codes = readTagCodes(db, fp)
    expect(codes).toContain(concept('旅行'))
    expect(codes).toContain(concept('美食'))
    // 单片低置信噪声词与安全维度词均不应被写入
    expect(codes).not.toContain(concept('截图'))
    expect(codes).not.toContain(concept('R-18'))

    const fileRow = db
      .prepare('SELECT smart_name, description, pinyin_state FROM files WHERE file_fingerprint = ?')
      .get(fp) as { smart_name: string; description: string; pinyin_state: number }
    expect(fileRow.smart_name).toBe('海边日落旅行.mp4')
    expect(fileRow.description).toContain('开场记录海边日落与沙滩散步')
    expect(fileRow.description).toContain('夜幕降临后围坐海边篝火品尝烧烤并仰望星空')
    expect(fileRow.description).not.toContain('后续片段补充画面')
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
        visual_tags: [{ code: concept('旅行'), name: '旅行', confidence: 0.88 }]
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

  it('AC-8: user / ai / 有意义 machine / template_source=user / 并发修改 raw_smart_name 均严格保护，更新 0 行且不触发 queueFtsSync', async () => {
    const cases: Array<{
      fp: string
      smartName: string
      rawSmartName: string | null
      source: string | null
      templateSource: string | null
    }> = [
      {
        fp: 'fp_guard_user',
        smartName: 'a1b2c3d4e5f67890.mp4',
        rawSmartName: 'a1b2c3d4e5f67890',
        source: 'user',
        templateSource: null
      },
      {
        fp: 'fp_guard_ai',
        smartName: 'a1b2c3d4e5f67890.mp4',
        rawSmartName: 'a1b2c3d4e5f67890',
        source: 'ai',
        templateSource: null
      },
      {
        fp: 'fp_guard_meaningful_machine',
        smartName: '海边日落旅行.mp4',
        rawSmartName: '海边日落旅行',
        source: 'machine',
        templateSource: null
      },
      {
        fp: 'fp_guard_machine_null_raw_meaningful_smart',
        smartName: '海边日落旅行.mp4',
        rawSmartName: null,
        source: 'machine',
        templateSource: null
      },
      {
        fp: 'fp_guard_user_template',
        smartName: 'IMG_20250101_123456.mp4',
        rawSmartName: 'IMG_20250101_123456',
        source: 'machine',
        templateSource: 'user'
      }
    ]

    for (const c of cases) {
      db.prepare(
        `INSERT INTO files (
           file_fingerprint, smart_name, raw_smart_name, smart_name_source, smart_name_template_source,
           description, size, extension, file_group, pinyin_state
         ) VALUES (?, ?, ?, ?, ?, '已有描述', 204800, '.mp4', 'video', 1)`
      ).run(c.fp, c.smartName, c.rawSmartName, c.source, c.templateSource)

      db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
        c.fp,
        JSON.stringify({ perception: { backfill_enrichment: { descriptionEnriched: true } } })
      )
      db.prepare(
        `INSERT INTO file_video_segments (
           id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
         ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000)`
      ).run(`${c.fp}:0`, c.fp)
      db.prepare(
        `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
         VALUES (?, 0, 0, 10, ?)`
      ).run(
        c.fp,
        JSON.stringify({
          degenerate_blank: false,
          visual_tags: [
            { code: concept('旅行'), confidence: 0.9 },
            { code: concept('美食'), confidence: 0.85 }
          ]
        })
      )

      const queueFtsSync = vi.fn()
      const res = await aggregateVideoSegmentEnrichmentAfterCompletion({
        db,
        fileFingerprint: c.fp,
        segmentIndex: 0,
        effectiveLimitSec: 300,
        perception: undefined,
        queueFtsSync
      })

      expect(res.smartNameBackfilled).toBe(false)
      expect(res.stage34Triggered).toBe(false)
      expect(queueFtsSync).not.toHaveBeenCalled()

      const after = db
        .prepare(
          'SELECT smart_name, raw_smart_name, pinyin_state FROM files WHERE file_fingerprint = ?'
        )
        .get(c.fp) as { smart_name: string; raw_smart_name: string | null; pinyin_state: number }
      expect(after.smart_name).toBe(c.smartName)
      expect(after.raw_smart_name).toBe(c.rawSmartName)
      expect(after.pinyin_state).toBe(1)
    }

    // 并发修改 raw_smart_name 乐观锁冲突验证：SELECT 与 UPDATE 之间 raw_smart_name 被外部并发改写
    const fpRace = 'fp_guard_optimistic_race'
    db.prepare(
      `INSERT INTO files (
         file_fingerprint, smart_name, raw_smart_name, smart_name_source,
         description, size, extension, file_group, pinyin_state
       ) VALUES (?, 'a1b2c3d4e5f67890.mp4', 'a1b2c3d4e5f67890', NULL, '', 204800, '.mp4', 'video', 1)`
    ).run(fpRace)
    db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
      fpRace,
      JSON.stringify({ perception: {} })
    )
    db.prepare(
      `INSERT INTO file_video_segments (
         id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
       ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000)`
    ).run(`${fpRace}:0`, fpRace)
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
       VALUES (?, 0, 0, 10, ?)`
    ).run(
      fpRace,
      JSON.stringify({
        degenerate_blank: false,
        visual_tags: [
          { code: concept('旅行'), confidence: 0.9 },
          { code: concept('美食'), confidence: 0.85 }
        ]
      })
    )

    let simulatedConcurrentWrite = false
    const raceDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (!simulatedConcurrentWrite && sql.includes('SET raw_smart_name = ?')) {
              simulatedConcurrentWrite = true
              target
                .prepare(
                  `UPDATE files SET raw_smart_name = '用户并发改名', smart_name = '用户并发改名.mp4', smart_name_source = 'user' WHERE file_fingerprint = ?`
                )
                .run(fpRace)
            }
            return target.prepare(sql)
          }
        }
        const val = (target as any)[prop]
        return typeof val === 'function' ? val.bind(target) : val
      }
    })

    const raceFts = vi.fn()
    const raceRes = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db: raceDb,
      fileFingerprint: fpRace,
      segmentIndex: 0,
      effectiveLimitSec: 300,
      perception: undefined,
      queueFtsSync: raceFts
    })

    expect(simulatedConcurrentWrite).toBe(true)
    expect(raceRes.smartNameBackfilled).toBe(false)
    expect(raceFts).not.toHaveBeenCalled()
    const raceRow = db
      .prepare('SELECT smart_name, smart_name_source FROM files WHERE file_fingerprint = ?')
      .get(fpRace) as { smart_name: string; smart_name_source: string }
    expect(raceRow.smart_name).toBe('用户并发改名.mp4')
    expect(raceRow.smart_name_source).toBe('user')
  })

  it('AC-8 & AC-12: 哈希/相机流水号占位名 + 终态达标累计标签单语句原子补位纯净核心名并条件补写空描述（非空描述保留）', async () => {
    // 场景 1: 空描述 + 相机流水号占位名 + seg_0 completed / seg_1 failed（无 pending/processing 终态）
    const fpEmptyDesc = 'fp_backfill_empty_desc'
    db.prepare(
      `INSERT INTO files (
         file_fingerprint, smart_name, raw_smart_name, smart_name_source,
         description, size, extension, file_group, pinyin_state
       ) VALUES (?, 'IMG_20250101_123456.mp4', 'IMG_20250101_123456', 'machine', '', 204800, '.mp4', 'video', 1)`
    ).run(fpEmptyDesc)
    db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
      fpEmptyDesc,
      JSON.stringify({ perception: {} })
    )
    db.prepare(
      `INSERT INTO file_video_segments (
         id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
       ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000), (?, ?, 1, 300, 600, 'failed', 'h', 1000, 1000)`
    ).run(`${fpEmptyDesc}:0`, fpEmptyDesc, `${fpEmptyDesc}:1`, fpEmptyDesc)
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
       VALUES (?, 0, 0, 10, ?)`
    ).run(
      fpEmptyDesc,
      JSON.stringify({
        degenerate_blank: false,
        visual_tags: [
          { code: concept('旅行'), confidence: 0.9 },
          { code: concept('美食'), confidence: 0.85 }
        ]
      })
    )

    const fts1 = vi.fn()
    const res1 = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fpEmptyDesc,
      segmentIndex: 0,
      effectiveLimitSec: 600,
      perception: undefined,
      queueFtsSync: fts1
    })

    expect(res1.smartNameBackfilled).toBe(true)
    expect(res1.descriptionEnriched).toBe(true)
    expect(res1.stage34Triggered).toBe(false)
    expect(fts1).toHaveBeenCalledTimes(1)
    expect(fts1).toHaveBeenCalledWith(fpEmptyDesc)

    const row1 = db
      .prepare(
        'SELECT smart_name, raw_smart_name, smart_name_source, description, pinyin_state FROM files WHERE file_fingerprint = ?'
      )
      .get(fpEmptyDesc) as {
      smart_name: string
      raw_smart_name: string
      smart_name_source: string
      description: string
      pinyin_state: number
    }
    expect(row1.smart_name.endsWith('.mp4')).toBe(true)
    expect(row1.smart_name).toBe(`${row1.raw_smart_name}.mp4`)
    expect(row1.raw_smart_name).not.toMatch(/^\[|^【/)
    expect(row1.smart_name_source).toBe('machine')
    expect(row1.description.trim().length).toBeGreaterThan(0)
    expect(row1.pinyin_state).toBe(0)

    // 场景 2: 哈希占位名 + 原有非空描述 -> 仅补位核心名，原描述原样保留
    const fpKeepDesc = 'fp_backfill_keep_desc'
    db.prepare(
      `INSERT INTO files (
         file_fingerprint, smart_name, raw_smart_name, smart_name_source,
         description, size, extension, file_group, pinyin_state
       ) VALUES (?, 'a1b2c3d4e5f67890.mp4', NULL, NULL, '首段已有完整视觉描述', 204800, '.mp4', 'video', 1)`
    ).run(fpKeepDesc)
    db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
      fpKeepDesc,
      JSON.stringify({ perception: {} })
    )
    db.prepare(
      `INSERT INTO file_video_segments (
         id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
       ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000)`
    ).run(`${fpKeepDesc}:0`, fpKeepDesc)
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
       VALUES (?, 0, 0, 10, ?)`
    ).run(
      fpKeepDesc,
      JSON.stringify({
        degenerate_blank: false,
        visual_tags: [
          { code: concept('旅行'), confidence: 0.9 },
          { code: concept('美食'), confidence: 0.85 }
        ]
      })
    )

    const fts2 = vi.fn()
    const res2 = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fpKeepDesc,
      segmentIndex: 0,
      effectiveLimitSec: 300,
      perception: undefined,
      queueFtsSync: fts2
    })

    expect(res2.smartNameBackfilled).toBe(true)
    expect(res2.descriptionEnriched).toBe(false)
    expect(fts2).toHaveBeenCalledTimes(1)

    const row2 = db
      .prepare(
        'SELECT smart_name, description, smart_name_source FROM files WHERE file_fingerprint = ?'
      )
      .get(fpKeepDesc) as { smart_name: string; description: string; smart_name_source: string }
    expect(row2.smart_name.endsWith('.mp4')).toBe(true)
    expect(row2.smart_name).not.toBe('a1b2c3d4e5f67890.mp4')
    expect(row2.smart_name_source).toBe('machine')
    expect(row2.description).toBe('首段已有完整视觉描述')
  })

  it('P2-5 & P2-6: 跨源合并（timelineEvidence + stagedSignals）在 3 层继承中间节点缺席时完成父子剪枝，且 backfillDescription 遵循 input.language', async () => {
    const parentByCode = new Map<string, string>()
    const nameByCode = new Map<string, string>()
    for (const [name, detail] of Object.entries(CONTROLLED_CONCEPT_DETAILS)) {
      if (!detail?.code) continue
      const lower = detail.code.toLowerCase()
      nameByCode.set(lower, name)
      if (!detail.parentName) continue
      const parentCode = (CONTROLLED_CONCEPTS as Record<string, string>)[detail.parentName]
      if (parentCode && parentCode !== detail.code) {
        parentByCode.set(lower, parentCode.toLowerCase())
      }
    }

    // 真实受控本体中找一对非排除的 (rootA <- midB)，叠加 stagedSignals 中的具体孙子叶 leafC (via_parent_code = midB，中间节点 midB 缺席)
    const leafC = concept('旅行')
    const helperTag = concept('美食')
    expect(leafC).toBeDefined()
    expect(helperTag).toBeDefined()
    let midB: string | undefined
    let rootA: string | undefined
    for (const [child, parent] of parentByCode.entries()) {
      if (child === leafC || parent === leafC || child === helperTag || parent === helperTag) {
        continue
      }
      const rName = nameByCode.get(parent) || ''
      const cName = nameByCode.get(child) || ''
      if (!rName || !cName) continue
      if (/色情|血腥|涉政|违规|R-18|情色|分级|打码|敏感|画幅|水印|清晰度/.test(rName + cName)) {
        continue
      }
      midB = child
      rootA = parent
      break
    }
    expect(midB).toBeDefined()
    expect(rootA).toBeDefined()
    const rootName = nameByCode.get(rootA!) || ''
    const leafName = nameByCode.get(leafC) || '旅行'

    const rootEnName = 'RootCategory'
    const leafEnName = 'Travel'
    const helperEnName = 'Food'
    const insertAlias = db.prepare(
      `INSERT OR IGNORE INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES (?, ?, ?, 1)`
    )
    for (const loc of ['en', 'en-US']) {
      insertAlias.run(loc, rootA!, rootEnName)
      insertAlias.run(loc, leafC, leafEnName)
      insertAlias.run(loc, helperTag, helperEnName)
    }

    const fpCross = 'fp_backfill_cross_source_prune'
    db.prepare(
      `INSERT INTO files (
         file_fingerprint, smart_name, raw_smart_name, smart_name_source,
         description, size, extension, file_group, pinyin_state
       ) VALUES (?, 'a1b2c3d4e5f67890.mp4', NULL, NULL, '', 204800, '.mp4', 'video', 1)`
    ).run(fpCross)
    db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
      fpCross,
      JSON.stringify({ perception: {} })
    )
    db.prepare(
      `INSERT INTO file_video_segments (
         id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
       ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000), (?, ?, 1, 300, 600, 'completed', 'h', 1000, 1000)`
    ).run(`${fpCross}:0`, fpCross, `${fpCross}:1`, fpCross)

    // timelineEvidence (file_video_chunks) 仅含祖父节点 A + 辅助标签「美食」
    db.prepare(
      `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
       VALUES (?, 0, 0, 10, ?)`
    ).run(
      fpCross,
      JSON.stringify({
        degenerate_blank: false,
        visual_tags: [
          { code: rootA!, confidence: 0.95 },
          { code: helperTag, confidence: 0.72 }
        ]
      })
    )

    // stagedSignals（segment 1）携带孙子叶 C（仅带直接父码 via_parent_code=midB，中间节点 midB 缺席）
    const res = await aggregateVideoSegmentEnrichmentAfterCompletion({
      db,
      fileFingerprint: fpCross,
      segmentIndex: 1,
      effectiveLimitSec: 600,
      language: 'en-US',
      perception: {
        visual_tags: [{ tag: leafName, code: leafC, confidence: 0.88, via_parent_code: midB }]
      } as any
    })

    expect(res.smartNameBackfilled).toBe(true)
    expect(res.descriptionEnriched).toBe(true)
    const row = db
      .prepare('SELECT raw_smart_name, description FROM files WHERE file_fingerprint = ?')
      .get(fpCross) as { raw_smart_name: string; description: string }

    // 英文 input.language 下 backfillDescription 必须输出英文口径而非中文硬编码
    expect(row.description).toMatch(/^Video visuals include: /)
    expect(row.description).not.toContain('视频画面包含')
    // 跨源合并后经多跳父链补全，祖父 A 已被孙子叶 C 剪除（即使 A 的置信度 0.95 高于 C 的 0.88 且 B 缺席）
    expect(row.description).not.toContain(rootEnName)
    expect(row.description).not.toContain(rootName)
    expect(row.raw_smart_name).toContain(leafEnName)
    expect(row.raw_smart_name).not.toContain(rootEnName)
  })

  it.each([
    {
      language: 'ja-JP',
      tag1: '旅行',
      tag2: 'グルメ',
      baseDesc: '冒頭は海辺の散歩シーン',
      backfillPrefix: '動画の映像内容：',
      incrementalPrefix: '後続シーンの補足映像：',
      expectCjkSep: true,
      forbidHanzi: false
    },
    {
      language: 'ko-KR',
      tag1: '여행',
      tag2: '음식',
      baseDesc: '오프닝은 해변 산책 장면입니다',
      backfillPrefix: '동영상 화면 포함 내용: ',
      incrementalPrefix: '후속 구간 추가 장면: ',
      expectCjkSep: false,
      forbidHanzi: true
    },
    {
      language: 'fr-FR',
      tag1: 'Voyage',
      tag2: 'Cuisine',
      baseDesc: 'Ouverture sur une promenade au bord de mer',
      backfillPrefix: 'Les images de la vidéo incluent : ',
      incrementalPrefix: 'Scènes vidéo supplémentaires : ',
      expectCjkSep: false,
      forbidHanzi: true
    },
    {
      language: 'it-IT',
      tag1: 'Travel',
      tag2: 'Food',
      baseDesc: 'Opening scene on the beach',
      backfillPrefix: 'Video visuals include: ',
      incrementalPrefix: 'Additional video scenes: ',
      expectCjkSep: false,
      forbidHanzi: true
    }
  ])(
    'P1-1: 10 语静态词典分发 ($language) — Backfill 与增量摘要无汉字/中文顿号泄漏',
    async ({
      language,
      tag1,
      tag2,
      baseDesc,
      backfillPrefix,
      incrementalPrefix,
      expectCjkSep,
      forbidHanzi
    }) => {
      const travelCode = concept('旅行')
      const foodCode = concept('美食')
      const insertAlias = db.prepare(
        `INSERT OR IGNORE INTO tag_aliases (locale, tag_code, lemma, is_canonical) VALUES (?, ?, ?, 1)`
      )
      const aliasLocales =
        language === 'it-IT' ? ['it-IT', 'it', 'en-US', 'en'] : [language, language.split('-')[0]]
      for (const loc of aliasLocales) {
        insertAlias.run(loc, travelCode, tag1)
        insertAlias.run(loc, foodCode, tag2)
      }

      // 1) Backfill 摘要场景（空描述 + 哈希占位名）
      const fpBackfill = `fp_i18n_backfill_${language}`
      db.prepare(
        `INSERT INTO files (
           file_fingerprint, smart_name, raw_smart_name, smart_name_source,
           description, size, extension, file_group, pinyin_state
         ) VALUES (?, 'a1b2c3d4e5f67890.mp4', NULL, NULL, '', 204800, '.mp4', 'video', 1)`
      ).run(fpBackfill)
      db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, ?)`).run(
        fpBackfill,
        JSON.stringify({ perception: {} })
      )
      db.prepare(
        `INSERT INTO file_video_segments (
           id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec, status, params_hash, created_at, updated_at
         ) VALUES (?, ?, 0, 0, 300, 'completed', 'h', 1000, 1000)`
      ).run(`${fpBackfill}:0`, fpBackfill)
      db.prepare(
        `INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, meta)
         VALUES (?, 0, 0, 10, ?)`
      ).run(
        fpBackfill,
        JSON.stringify({
          degenerate_blank: false,
          visual_tags: [
            { code: travelCode, confidence: 0.92 },
            { code: foodCode, confidence: 0.85 }
          ]
        })
      )

      const backfillRes = await aggregateVideoSegmentEnrichmentAfterCompletion({
        db,
        fileFingerprint: fpBackfill,
        segmentIndex: 0,
        effectiveLimitSec: 300,
        language,
        perception: undefined
      })
      expect(backfillRes.smartNameBackfilled).toBe(true)
      expect(backfillRes.descriptionEnriched).toBe(true)

      const backfillRow = db
        .prepare('SELECT description FROM files WHERE file_fingerprint = ?')
        .get(fpBackfill) as { description: string }
      const expectedTagSep = expectCjkSep ? '、' : ', '
      expect(backfillRow.description).toBe(`${backfillPrefix}${tag1}${expectedTagSep}${tag2}`)
      expect(backfillRow.description).not.toContain('视频画面包含')
      if (!expectCjkSep) {
        expect(backfillRow.description).not.toContain('、')
      }
      if (forbidHanzi) {
        expect(backfillRow.description).not.toMatch(/[\u4e00-\u9fff]/)
      }

      // 2) 增量摘要场景（已有描述 + 多切片收口）
      const fpInc = `fp_i18n_inc_${language}`
      seedVideo(db, {
        fileFingerprint: fpInc,
        smartName: 'ExistingTitle.mp4',
        description: baseDesc,
        segments: [
          { segmentIndex: 0, status: 'completed', startPtsSec: 0, endPtsSec: 300 },
          { segmentIndex: 1, status: 'completed', startPtsSec: 300, endPtsSec: 600 }
        ]
      })

      const incRes = await aggregateVideoSegmentEnrichmentAfterCompletion({
        db,
        fileFingerprint: fpInc,
        segmentIndex: 1,
        effectiveLimitSec: 600,
        language,
        perception: {
          file_path: 'D:\\demo.mp4',
          mime_type: 'video/mp4',
          file_size: 204800,
          markdown_content: '',
          metadata: {},
          is_corrupted: false,
          audio_events: [],
          visual_tags: [
            { code: travelCode, name: tag1, confidence: 0.91 },
            { code: foodCode, name: tag2, confidence: 0.84 }
          ],
          keywords: []
        }
      })
      expect(incRes.allTargetSegmentsCompleted).toBe(true)
      // 仅含视觉标签且无自然语言描述时，不再把受控标签拼入 description
      expect(incRes.descriptionEnriched).toBe(false)

      const incRow = db
        .prepare('SELECT description FROM files WHERE file_fingerprint = ?')
        .get(fpInc) as { description: string }
      expect(incRow.description).toBe(baseDesc)
      expect(incRow.description).not.toContain('后续片段补充画面')
      if (!expectCjkSep) {
        expect(incRow.description).not.toContain('、')
        expect(incRow.description).not.toContain('；')
      }
      if (forbidHanzi) {
        expect(incRow.description).not.toMatch(/[\u4e00-\u9fff]/)
      }
    }
  )
})
