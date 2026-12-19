import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(() => undefined)
    })
  }
}))

import { ensureWeMMAvSegmentSchema } from '../../../database/database'
import { replaceStage3SegmentIndex } from '../../../ai/stage3-segment-index'
import {
  mergeWeMMDualRouteIntoVecRankMap,
  tryAugmentVecRankMapWithWeMMRoute5,
  type VecRankEntry
} from '../wemm-search-integration'
import { queryStage3SegmentCandidates } from '../hybrid-candidates-lexical'
import { buildRankedCandidates } from '../hybrid-ranking-and-assembly'
import {
  resolveMatchTypeForCandidate,
  resolveSimilarityForCandidate
} from '../hybrid-search-session'
import { setRegisteredAvEnhanceRuntime } from '../../../ai/av-enhance-runtime-registry'

function createSegmentTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL DEFAULT 1,
      file_fingerprint TEXT NOT NULL,
      file_name TEXT,
      smart_name TEXT,
      description TEXT
    );
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL
    );
  `)
  ensureWeMMAvSegmentSchema(db)
  return db
}

describe('Ticket 02: 检索来源全量透传、按 Token 分级分段 FTS 召回与双来源去重', () => {
  beforeEach(() => {
    setRegisteredAvEnhanceRuntime(null)
    vi.restoreAllMocks()
  })

  it('AC-1: Gemma(0.62) + WeMM(0.79) 双路命中精确拆离 rrfScore，纯 Stage 3 词法命中不标 semantic 且无 similarity', () => {
    const vecRankMap = new Map<string, VecRankEntry>([
      [
        'fp_dual',
        {
          rank: 1,
          score: 0.62,
          matchedChunk: { chunkIndex: 0, startSec: 10, endSec: 20, similarity: 0.62 }
        }
      ]
    ])

    mergeWeMMDualRouteIntoVecRankMap(
      vecRankMap,
      [
        {
          workspaceId: '1',
          fileFingerprint: 'fp_dual',
          rrfScore: 0.99, // 故意给高位 rrfScore 验证严禁污染余弦相似度
          route4Rank: 1,
          route4Score: 0.62,
          route5Rank: 1,
          route5Score: 0.79,
          topAnchors: [{ chunkIdx: 2, startSec: 0, anchorSec: 40, score: 0.79 }]
        }
      ],
      { activeRoutes: [4, 5] }
    )

    const merged = vecRankMap.get('fp_dual')!
    expect(merged.score).toBe(0.79)
    expect(merged.score).not.toBe(0.99)
    expect(merged.searchProvenance).toEqual({
      gemmaScore: 0.62,
      gemmaRank: 1,
      wemmAvScore: 0.79,
      wemmAvRank: 1,
      wemmActiveRoutes: [4, 5]
    })
    expect(merged.matchedChunk?.source).toBe('wemm_av')

    // 纯 Stage 3 词法命中防误标
    const stage3OnlyCand = {
      fileFingerprint: 'fp_s3',
      ftsRank: 1,
      nameBoost: 0,
      score: 0.036,
      hasLiteral: true,
      matchedChunk: {
        chunkIndex: 1,
        startSec: 30,
        endSec: 60,
        source: 'stage3_speech' as const,
        stage3Kind: 'speech' as const,
        snippet: '欢迎来到海南'
      }
    }
    expect(resolveMatchTypeForCandidate(stage3OnlyCand, 'fuzzy')).toBe('fuzzy')
    expect(resolveSimilarityForCandidate(stage3OnlyCand, undefined)).toBeUndefined()
    // 即使携带 vecScore，Stage 3 词法切片也不回落伪造百分比
    expect(
      resolveSimilarityForCandidate({ ...stage3OnlyCand, vecScore: 0.55 }, 0.55)
    ).toBeUndefined()
  })

  it('AC-2: Wave 活跃 0ms 回退 [4]，既有候选回填降级来源且 0 命中仍返回会话级 wemmSearchStatus', async () => {
    const db = createSegmentTestDb()
    setRegisteredAvEnhanceRuntime({
      db,
      dao: {} as any,
      isWaveActive: () => true,
      isWeMMWarmResident: () => true,
      embedQueryText: async () => ({ embedding: [0.1, 0.2] })
    })

    const vecRankMap = new Map<string, VecRankEntry>([['fp_r4', { rank: 1, score: 0.68 }]])

    const status = await tryAugmentVecRankMapWithWeMMRoute5({
      db,
      workspaceId: 1,
      keyword: '海边日落',
      poolSize: 20,
      thresholds: { genericVector: 0.35, clipVector: 0.25, omniVectorPushdown: 0.2 } as any,
      vectorResult: [{ fileFingerprint: 'fp_r4', rank: 1, score: 0.68 }],
      vecRankMap,
      whereClauses: [],
      queryParams: [],
      filterMembersFromBase: fps => new Set(fps),
      searchWeMMDualRoute: async () => ({
        hits: [],
        active_routes: [4],
        degraded_single_route: true,
        degradationReason: 'wave_active'
      })
    })

    expect(status).toEqual({
      activeRoutes: [4],
      degradationReason: 'wave_active'
    })
    expect(vecRankMap.get('fp_r4')?.searchProvenance).toEqual({
      gemmaScore: 0.68,
      gemmaRank: 1,
      wemmActiveRoutes: [4],
      wemmDegradationReason: 'wave_active'
    })

    // 0 命中时同样返回会话级状态
    const emptyMap = new Map<string, VecRankEntry>()
    const emptyStatus = await tryAugmentVecRankMapWithWeMMRoute5({
      db,
      workspaceId: 1,
      keyword: '无命中查询',
      poolSize: 20,
      thresholds: { genericVector: 0.35, clipVector: 0.25, omniVectorPushdown: 0.2 } as any,
      vectorResult: [],
      vecRankMap: emptyMap,
      whereClauses: [],
      queryParams: [],
      filterMembersFromBase: () => new Set(),
      searchWeMMDualRoute: async () => ({
        hits: [],
        active_routes: [4],
        degraded_single_route: true,
        degradationReason: 'wave_active'
      })
    })
    expect(emptyStatus).toEqual({
      activeRoutes: [4],
      degradationReason: 'wave_active'
    })

    db.close()
  })

  it('AC-3: 同文件同时命中 Stage 1 ASR 与 Stage 3 分段时按文件去重，保留 Stage 3 精确时间锚点与来源', () => {
    const host = {
      queryNameMap: () => new Map([['fp_both', { name: 'demo.mp4', path: '/ws/demo.mp4' }]])
    } as any

    const { candidates } = buildRankedCandidates(host, {
      keyword: '钢琴',
      ftsRankMap: new Map([['fp_both', 3]]),
      exactRankMap: new Map(),
      vecRankMap: new Map(),
      stage3SegmentMap: new Map([
        [
          'fp_both',
          {
            rank: 1,
            matchedChunk: {
              chunkIndex: 2,
              startSec: 45,
              endSec: 75,
              seekSec: 45,
              source: 'stage3_speech',
              stage3Kind: 'both',
              snippet: '这是一段钢琴演奏讲解'
            },
            matchedChunks: [
              {
                chunkIndex: 2,
                startSec: 45,
                endSec: 75,
                seekSec: 45,
                source: 'stage3_speech',
                stage3Kind: 'both',
                snippet: '这是一段钢琴演奏讲解'
              }
            ],
            stage3TextMatch: {
              kind: 'both',
              startSec: 45,
              endSec: 75,
              snippet: '这是一段钢琴演奏讲解'
            }
          }
        ]
      ])
    })

    expect(candidates).toHaveLength(1)
    expect(candidates[0].ftsRank).toBe(1)
    expect(candidates[0].matchedChunk).toMatchObject({
      startSec: 45,
      endSec: 75,
      source: 'stage3_speech',
      stage3Kind: 'both',
      snippet: '这是一段钢琴演奏讲解'
    })
    expect(candidates[0].searchProvenance?.stage3TextMatch).toEqual({
      kind: 'both',
      startSec: 45,
      endSec: 75,
      snippet: '这是一段钢琴演奏讲解'
    })
  })

  it('AC-4: 长词 / 单短词 / 双短词 / 长短混合(>100 干扰段下推) 与目录过滤前置均精确命中', () => {
    const db = createSegmentTestDb()

    // 插入 120 个仅含长词「视频教程」的干扰文件，验证短词「AI」在 SQL 层下推于 LIMIT 100 之前
    for (let i = 0; i < 120; i++) {
      const fp = `fp_noise_${i}`
      db.prepare(
        `INSERT INTO files (workspace_id, file_fingerprint, file_name) VALUES (1, ?, ?)`
      ).run(fp, `noise_${i}.mp4`)
      db.prepare(
        `INSERT INTO workspace_files (workspace_id, file_fingerprint, path, name) VALUES (1, ?, ?, ?)`
      ).run(fp, `/ws/dir_a/noise_${i}.mp4`, `noise_${i}.mp4`)
      replaceStage3SegmentIndex(db, '1', fp, [
        {
          segIndex: 0,
          startSec: 0,
          endSec: 20,
          summary: '剪辑视频教程演示',
          speechText: '基础入门操作'
        }
      ])
    }

    // 目标文件 1：在 /ws/dir_a 下，命中「AI 视频教程」以及「钢琴 日落」
    db.prepare(
      `INSERT INTO files (workspace_id, file_fingerprint, file_name) VALUES (1, 'fp_target', 'target.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, path, name) VALUES (1, 'fp_target', '/ws/dir_a/target.mp4', 'target.mp4')`
    ).run()
    replaceStage3SegmentIndex(db, '1', 'fp_target', [
      {
        segIndex: 0,
        startSec: 0,
        endSec: 30,
        summary: '海边钢琴与日落',
        speechText: '伴奏缓缓响起'
      },
      {
        segIndex: 1,
        startSec: 30,
        endSec: 65,
        summary: '系统视频教程实操',
        speechText: '如何用 AI 加速工作流'
      }
    ])

    // 目录外干扰文件：在 /ws/dir_b 下
    db.prepare(
      `INSERT INTO files (workspace_id, file_fingerprint, file_name) VALUES (1, 'fp_other_dir', 'other.mp4')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, file_fingerprint, path, name) VALUES (1, 'fp_other_dir', '/ws/dir_b/other.mp4', 'other.mp4')`
    ).run()
    replaceStage3SegmentIndex(db, '1', 'fp_other_dir', [
      { segIndex: 0, startSec: 10, endSec: 40, summary: '钢琴独奏音乐会', speechText: '日落时分' }
    ])

    const dirAClause = ["wf.path LIKE ? ESCAPE '\\'"]
    const dirAParams = ['/ws/dir_a/%']

    // 1. 长短混合词（>100 干扰段）
    const mixedHits = queryStage3SegmentCandidates(db, 1, 'AI 视频教程', dirAClause, dirAParams)
    expect(mixedHits.has('fp_target')).toBe(true)
    expect(mixedHits.get('fp_target')?.matchedChunk).toMatchObject({
      startSec: 30,
      endSec: 65,
      stage3Kind: 'both',
      source: 'stage3_speech'
    })

    // 2. 单短词「钢琴」+ 目录过滤前置（排除 dir_b）
    const shortHit = queryStage3SegmentCandidates(db, 1, '钢琴', dirAClause, dirAParams)
    expect(Array.from(shortHit.keys())).toEqual(['fp_target'])
    expect(shortHit.get('fp_target')?.matchedChunk).toMatchObject({
      startSec: 0,
      endSec: 30,
      stage3Kind: 'summary',
      source: 'stage3_summary'
    })

    // 3. 双短词「钢琴 日落」
    const dualShort = queryStage3SegmentCandidates(db, 1, '钢琴 日落', dirAClause, dirAParams)
    expect(Array.from(dualShort.keys())).toEqual(['fp_target'])

    // 4. 长词「钢琴独奏」不带目录过滤命中 dir_b
    const longHit = queryStage3SegmentCandidates(db, 1, '钢琴独奏', [], [])
    expect(Array.from(longHit.keys())).toEqual(['fp_other_dir'])

    db.close()
  })
})
