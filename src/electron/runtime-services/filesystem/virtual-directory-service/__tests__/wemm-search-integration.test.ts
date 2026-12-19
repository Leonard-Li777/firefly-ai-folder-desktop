import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(() => undefined)
    })
  }
}))

import { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import { buildWeMMVectorKey } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import { setRegisteredAvEnhanceRuntime } from '../../../ai/av-enhance-runtime-registry'
import { omniClient } from '../../../../services/omni-client'
import {
  hasWorkspaceWeMMV5Vectors,
  mergeWeMMDualRouteIntoVecRankMap,
  tryAugmentVecRankMapWithWeMMRoute5,
  type VecRankEntry
} from '../wemm-search-integration'
import { readStage3SummaryForFile } from '../HybridSearchArbiter'

function createWeMMTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE entitlement_snapshot (
      account_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL DEFAULT 'free',
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE workspace_av_control (
      workspace_id TEXT PRIMARY KEY,
      user_paused INTEGER NOT NULL DEFAULT 0,
      vram_degraded_tier TEXT NOT NULL DEFAULT 'none',
      version INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE video_av_enhancements (
      workspace_id TEXT NOT NULL,
      file_fingerprint TEXT NOT NULL,
      seg_index INTEGER NOT NULL DEFAULT 0,
      video_duration_sec REAL NOT NULL,
      start_sec REAL NOT NULL DEFAULT 0,
      end_sec REAL NOT NULL,
      has_audio_stream INTEGER NOT NULL DEFAULT 1,
      has_effective_audio INTEGER NOT NULL DEFAULT 1,
      stage2_status TEXT NOT NULL DEFAULT 'pending',
      stage2_committed_chunk_count INTEGER NOT NULL DEFAULT 0,
      stage2_chunk_count INTEGER NOT NULL DEFAULT 0,
      stage2_model_ver TEXT NOT NULL DEFAULT '',
      stage2_retry_count INTEGER NOT NULL DEFAULT 0,
      stage2_error_code TEXT NOT NULL DEFAULT 'none',
      stage3_status TEXT NOT NULL DEFAULT 'pending',
      stage3_summary_schema_ver INTEGER NOT NULL DEFAULT 1,
      stage3_summary_json TEXT,
      stage3_model_ver TEXT NOT NULL DEFAULT '',
      stage3_retry_count INTEGER NOT NULL DEFAULT 0,
      stage3_error_code TEXT NOT NULL DEFAULT 'none',
      priority_boost INTEGER NOT NULL DEFAULT 0,
      active_job_id TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (workspace_id, file_fingerprint, seg_index)
    );
  `)
  return db
}

describe('wemm-search-integration & readStage3SummaryForFile', () => {
  beforeEach(() => {
    setRegisteredAvEnhanceRuntime(null)
    vi.restoreAllMocks()
  })

  afterEach(() => {
    setRegisteredAvEnhanceRuntime(null)
  })

  it('hasWorkspaceWeMMV5Vectors 正确区分无向量与已提交 v5 向量工作区', () => {
    const db = createWeMMTestDb()
    expect(hasWorkspaceWeMMV5Vectors(db, '10')).toBe(false)

    db.prepare(
      `INSERT INTO video_av_enhancements
       (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, stage2_committed_chunk_count)
       VALUES ('10', 'fp_a', 0, 120, 0, 120, 6)`
    ).run()
    expect(hasWorkspaceWeMMV5Vectors(db, '10')).toBe(true)
    expect(hasWorkspaceWeMMV5Vectors(db, '11')).toBe(false)
    db.close()
  })

  it('mergeWeMMDualRouteIntoVecRankMap 合并双路重排与 20s 时间锚点，保留并去重切片', () => {
    const vecRankMap = new Map<string, VecRankEntry>([
      [
        'fp_r4',
        {
          rank: 1,
          score: 0.61,
          matchedChunk: { chunkIndex: 0, startSec: 10, endSec: 18, similarity: 0.61 },
          matchedChunks: [{ chunkIndex: 0, startSec: 10, endSec: 18, similarity: 0.61 }]
        }
      ]
    ])

    mergeWeMMDualRouteIntoVecRankMap(vecRankMap, [
      {
        workspaceId: '10',
        fileFingerprint: 'fp_r5_only',
        rrfScore: 0.032,
        route5Rank: 1,
        topAnchors: [{ chunkIdx: 2, startSec: 0, anchorSec: 40, score: 0.89 }]
      },
      {
        workspaceId: '10',
        fileFingerprint: 'fp_r4',
        rrfScore: 0.031,
        route4Rank: 1,
        route5Rank: 2,
        topAnchors: [{ chunkIdx: 3, startSec: 0, anchorSec: 60, score: 0.82 }]
      }
    ])

    expect(Array.from(vecRankMap.keys())).toEqual(['fp_r5_only', 'fp_r4'])
    const r5Only = vecRankMap.get('fp_r5_only')!
    expect(r5Only.rank).toBe(1)
    expect(r5Only.matchedChunk).toEqual({
      chunkIndex: 2,
      startSec: 40,
      endSec: 60,
      similarity: 0.89,
      source: 'wemm_av'
    })

    const r4Merged = vecRankMap.get('fp_r4')!
    expect(r4Merged.rank).toBe(2)
    expect(r4Merged.matchedChunks?.map(c => c.startSec)).toEqual([10, 60])
    expect(r4Merged.matchedChunk?.startSec).toBe(60)
  })

  it('tryAugmentVecRankMapWithWeMMRoute5 经过目录作用域过滤并把 Route 5 锚点写回 vecRankMap', async () => {
    const db = createWeMMTestDb()
    db.prepare(
      `INSERT INTO video_av_enhancements
       (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, stage2_committed_chunk_count)
       VALUES ('10', 'fp_in_scope', 0, 120, 0, 120, 6),
              ('10', 'fp_out_scope', 0, 120, 0, 120, 6)`
    ).run()

    const dao = new VideoAvEnhancementDao(db)
    const embedQueryText = vi.fn().mockResolvedValue({ embedding: [0.1, 0.2, 0.3] })
    const searchVectorsSpy = vi.spyOn(omniClient, 'searchVectors').mockResolvedValue({
      matches: [
        {
          fileFingerprint: buildWeMMVectorKey({
            fileFingerprint: 'fp_in_scope',
            workspaceId: '10',
            segIndex: 0,
            modelVer: 'v1',
            chunkIdx: 1
          }),
          score: 0.91
        },
        {
          fileFingerprint: buildWeMMVectorKey({
            fileFingerprint: 'fp_out_scope',
            workspaceId: '10',
            segIndex: 0,
            modelVer: 'v1',
            chunkIdx: 2
          }),
          score: 0.95
        }
      ]
    } as any)

    setRegisteredAvEnhanceRuntime({
      db,
      dao,
      isWaveActive: () => false,
      embedQueryText,
      isWeMMWarmResident: () => true
    })

    const vecRankMap = new Map<string, VecRankEntry>()
    const searchWeMMDualRoute = vi.fn(async ({ provider }) => {
      const r5 = await provider.searchRoute5Vectors('海边钢琴', 40)
      return {
        active_routes: [4, 5] as Array<4 | 5>,
        degraded_single_route: false,
        hits: r5.map((c: any, idx: number) => ({
          workspaceId: '10',
          fileFingerprint: c.fileFingerprint,
          rrfScore: 0.03 - idx * 0.001,
          route5Rank: idx + 1,
          topAnchors: [
            {
              chunkIdx: c.chunkIdx ?? 0,
              startSec: 0,
              anchorSec: (c.chunkIdx ?? 0) * 20,
              score: c.score
            }
          ]
        }))
      }
    })

    await tryAugmentVecRankMapWithWeMMRoute5({
      db,
      workspaceId: 10,
      keyword: '海边钢琴',
      poolSize: 20,
      thresholds: { omniVectorPushdown: 0.3 } as any,
      vectorResult: [],
      vecRankMap,
      whereClauses: ['wf.path LIKE ?'],
      queryParams: ['F:\\lilun\\Videos\\%'],
      filterMembersFromBase: fps => new Set(fps.filter(fp => fp === 'fp_in_scope')),
      searchWeMMDualRoute
    })

    expect(embedQueryText).toHaveBeenCalledWith({ text: '海边钢琴', workspaceId: '10' })
    expect(searchVectorsSpy).toHaveBeenCalledWith([0.1, 0.2, 0.3], 40, {
      encoderFilter: [5],
      threshold: 0.3,
      workspaceId: 10
    })
    expect(vecRankMap.has('fp_in_scope')).toBe(true)
    expect(vecRankMap.has('fp_out_scope')).toBe(false)
    expect(vecRankMap.get('fp_in_scope')?.matchedChunk?.startSec).toBe(20)
    db.close()
  })

  it('readStage3SummaryForFile 按账号权益实时门控返回摘要（Free 截断超限分段，Pro 全量返回）', () => {
    const db = createWeMMTestDb()
    db.prepare(
      `INSERT INTO entitlement_snapshot (account_id, tier, revision) VALUES ('acc_free', 'free', 1)`
    ).run()
    db.prepare(
      `INSERT INTO entitlement_snapshot (account_id, tier, revision) VALUES ('acc_pro', 'pro', 1)`
    ).run()

    const summary = {
      schemaVer: 1,
      hasEffectiveAudio: true,
      segments: [
        { startSec: 0, endSec: 200, summary: '前段画面', speechText: '前段台词' },
        { startSec: 320, endSec: 500, summary: '后段画面', speechText: '后段台词' }
      ]
    }
    db.prepare(
      `INSERT INTO video_av_enhancements
       (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, stage3_status, stage3_summary_json)
       VALUES ('10', 'fp_s3', 0, 600, 0, 600, 'done', ?)`
    ).run(JSON.stringify(summary))

    const freeDao = new VideoAvEnhancementDao(db, { resolveBoundAccountId: () => 'acc_free' })
    const proDao = new VideoAvEnhancementDao(db, { resolveBoundAccountId: () => 'acc_pro' })

    const freeRes = readStage3SummaryForFile(db, '10', 'fp_s3', freeDao)
    // Spec v1.7.2: 读路径零权益门控，已入库 Stage 3 摘要全量返回
    expect(freeRes?.segments).toHaveLength(2)
    expect(freeRes?.segments[0].summary).toBe('前段画面')

    const proRes = readStage3SummaryForFile(db, '10', 'fp_s3', proDao)
    expect(proRes?.segments).toHaveLength(2)
    db.close()
  })

  it('搜索优先抢占 Stage 2（热复用 Route 5），而 Stage 3 不切换并返回 wave_active + waveWorkspaceId', async () => {
    const db = createWeMMTestDb()
    const dao = new VideoAvEnhancementDao(db)
    db.prepare(
      `INSERT INTO video_av_enhancements
       (workspace_id, file_fingerprint, seg_index, video_duration_sec, start_sec, end_sec, stage2_status, stage2_committed_chunk_count)
       VALUES ('10', 'fp_stage2_hit', 0, 120, 0, 120, 'done', 3)`
    ).run()

    const { HybridSearchArbiter } = await import('../HybridSearchArbiter')
    const arbiter = new HybridSearchArbiter(db)

    // 1. Stage 2 运行中：调用 preemptStage2ForSearch 并成功召回 Route 5（零降级）
    const embedQueryText = vi.fn().mockResolvedValue({ embedding: [0.2, 0.4, 0.6] })
    const preemptStage2ForSearch = vi.fn(async <T>(fn: () => Promise<T>) => ({
      preempted: true,
      result: await fn()
    }))
    vi.spyOn(omniClient, 'searchVectors').mockResolvedValue({
      matches: [
        {
          fileFingerprint: buildWeMMVectorKey({
            fileFingerprint: 'fp_stage2_hit',
            workspaceId: '10',
            segIndex: 0,
            modelVer: 'v1',
            chunkIdx: 1
          }),
          score: 0.91
        }
      ]
    } as any)

    setRegisteredAvEnhanceRuntime({
      db,
      dao,
      isWaveActive: () => true,
      getActiveWaveStage: () => 'stage2',
      getActiveWaveWorkspaceId: () => '10',
      preemptStage2ForSearch,
      isWeMMWarmResident: () => false,
      embedQueryText
    })

    const vecRankMapS2 = new Map<string, VecRankEntry>()
    const statusS2 = await tryAugmentVecRankMapWithWeMMRoute5({
      db,
      workspaceId: 10,
      keyword: '吉他独奏',
      poolSize: 10,
      thresholds: { omniVectorPushdown: 0.3 } as any,
      vectorResult: [],
      vecRankMap: vecRankMapS2,
      whereClauses: [],
      queryParams: [],
      filterMembersFromBase: fps => new Set(fps),
      searchWeMMDualRoute: req => arbiter.searchWeMMDualRoute(req)
    })

    expect(preemptStage2ForSearch).toHaveBeenCalledTimes(1)
    expect(embedQueryText).toHaveBeenCalledTimes(1)
    expect(statusS2?.activeRoutes).toEqual([4, 5])
    expect(statusS2?.degradationReason).toBeUndefined()
    expect(vecRankMapS2.has('fp_stage2_hit')).toBe(true)

    // 2. Stage 3 运行中：不抢占、不调用 embedQueryText，0ms 返回 wave_active + waveWorkspaceId 供通栏跳转
    embedQueryText.mockClear()
    preemptStage2ForSearch.mockClear()
    setRegisteredAvEnhanceRuntime({
      db,
      dao,
      isWaveActive: () => true,
      getActiveWaveStage: () => 'stage3',
      getActiveWaveWorkspaceId: () => '10',
      preemptStage2ForSearch,
      isWeMMWarmResident: () => true,
      embedQueryText
    })

    const vecRankMapS3 = new Map<string, VecRankEntry>()
    const statusS3 = await tryAugmentVecRankMapWithWeMMRoute5({
      db,
      workspaceId: 10,
      keyword: '吉他独奏',
      poolSize: 10,
      thresholds: { omniVectorPushdown: 0.3 } as any,
      vectorResult: [],
      vecRankMap: vecRankMapS3,
      whereClauses: [],
      queryParams: [],
      filterMembersFromBase: fps => new Set(fps),
      searchWeMMDualRoute: req => arbiter.searchWeMMDualRoute(req)
    })

    expect(preemptStage2ForSearch).not.toHaveBeenCalled()
    expect(embedQueryText).not.toHaveBeenCalled()
    expect(statusS3).toEqual({
      activeRoutes: [4],
      degradationReason: 'wave_active',
      waveWorkspaceId: 10
    })
    db.close()
  })
})
