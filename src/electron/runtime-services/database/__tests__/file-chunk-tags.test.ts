import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import { concept } from '@firefly/shared'
import {
  configureControlledPreResolver,
  getActiveControlledPreResolveHooks
} from '@firefly/core-engine'
import { GENESIS_V1_SCHEMA } from '../database'
import { FileDao } from '../dao/file-dao'
import { DatabaseService, databaseService } from '../database-service'
import { ensureActiveControlledCodesHydrated } from '../../config/config-db-taxonomy-seeder'
import type { ConfigDbTaxonomyHost } from '../../config/config-db-host'
import { omniClient, type OmniTagAliasRow } from '../../../services/omni-client'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('file_chunk_tags 时间轴切片标签存储与频次阈值聚合 (#93)', () => {
  let db: Database.Database
  let fileDao: FileDao

  beforeEach(() => {
    db = createInMemoryDb()
    fileDao = new FileDao(db)
    db.prepare(
      `INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:\\videos', 'videos')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:\\videos', 'videos')`
    ).run()
    db.prepare(
      `INSERT INTO files (file_fingerprint, size, extension, file_group) VALUES ('fp_vid_chunk_1', 102400, '.mp4', 'video')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, directory_id, file_fingerprint, path, name, is_analyzed)
       VALUES (1, 1, 'fp_vid_chunk_1', 'D:\\videos\\trip.mp4', 'trip.mp4', 1)`
    ).run()
  })

  afterEach(() => {
    db.close()
  })

  it('replaceVideoChunksInRange 同事务落库 file_chunk_tags 且按区间幂等替换不误伤其他段', () => {
    const foodCode = concept('美食')
    const travelCode = concept('旅行')
    const screenshotCode = concept('截图')

    // seg_0 [0, 300)
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 0,
          startSec: 0,
          endSec: 4,
          repPtsSec: 2,
          meta: {
            visual_tags: [
              { code: foodCode, name: '美食', confidence: 0.68, source: 'visual' },
              { code: screenshotCode, name: '截图', confidence: 0.55, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 2.0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 1,
          startSec: 4,
          endSec: 8,
          repPtsSec: 6,
          meta: {
            visual_tags: [
              { code: foodCode, name: '美食', confidence: 0.71, source: 'visual' },
              { code: travelCode, name: '旅行', confidence: 0.86, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 2.0
        }
      ],
      0,
      300
    )

    // seg_1 [300, 600)
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 3000,
          startSec: 300,
          endSec: 304,
          repPtsSec: 302,
          meta: {
            visual_tags: [{ code: foodCode, name: '美食', confidence: 0.74, source: 'visual' }]
          },
          samplingIntervalSeconds: 2.0
        }
      ],
      300,
      600
    )

    const rawTags = fileDao.getVideoChunkTags('fp_vid_chunk_1')
    expect(rawTags).toHaveLength(5)
    // 严格按时间升序
    expect(rawTags[0].startSec).toBe(0)
    expect(rawTags[rawTags.length - 1].startSec).toBe(300)

    // 区间合并聚合：美食 [0,4] 与 [4,8] 无黑场边界自动合并为 [0,8]，加上 [300,304] 共 2 个连续 episode（满足 minFrequency=2）；
    // 旅行出现 1 次但置信度 0.86（满足高显著直通 >=0.78）；截图仅出现 1 次且置信度 0.55，被门限拦截防止标签爆炸
    const aggregated = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1')
    const codes = aggregated.map(a => a.tagCode)
    expect(codes).toContain(foodCode)
    expect(codes).toContain(travelCode)
    expect(codes).not.toContain(screenshotCode)

    const foodAgg = aggregated.find(a => a.tagCode === foodCode)!
    expect(foodAgg.frequency).toBe(2)
    expect(foodAgg.episodeCount).toBe(2)
    expect(foodAgg.firstStartSec).toBe(0)
    expect(foodAgg.timestamps.map(t => [t.startSec, t.endSec])).toEqual([
      [0, 8],
      [300, 304]
    ])
    expect(foodAgg.rawUnionDurationSec).toBe(12)

    // 通过路径大小写不敏感反查（供播放器跳轴定位）
    const byPath = fileDao.getVideoChunkTagsByFilePath('d:\\videos\\TRIP.MP4')
    expect(byPath.map(a => a.tagCode)).toEqual(codes)

    // 重跑 seg_0 [0, 300) 不影响 seg_1 [300, 600)
    fileDao.replaceVideoChunksInRange('fp_vid_chunk_1', [], 0, 300)
    const remaining = fileDao.getVideoChunkTags('fp_vid_chunk_1')
    expect(remaining).toHaveLength(1)
    expect(remaining[0].chunkIndex).toBe(3000)

    // deleteVideoChunks 级联清理 file_chunk_tags
    fileDao.deleteVideoChunks('fp_vid_chunk_1')
    expect(fileDao.getVideoChunkTags('fp_vid_chunk_1')).toEqual([])
  })

  it('DatabaseService.getVideoChunkTagsByFilePath 按目标 locale 经 tag_aliases 本地化展示名，未命中时不暴露词性尾段或哈希串', () => {
    const yakCode = 'omw.02405593.n'
    const offlineCode = 'omw.99887766.n'
    const hashBuiltinCode = 'builtin.h_9d969efc'

    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 0,
          startSec: 20,
          endSec: 24,
          repPtsSec: 22,
          meta: {
            visual_tags: [
              { code: yakCode, name: '旄牛', confidence: 0.88, source: 'visual' },
              { code: offlineCode, name: '山路', confidence: 0.85, source: 'visual' },
              { code: hashBuiltinCode, name: '自定义概念', confidence: 0.84, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 2.0
        }
      ],
      0,
      300
    )

    // 写入 en-US 规范名（仅 yakCode 有英文别名，offlineCode 与 hashBuiltinCode 模拟离线未命中）
    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, count)
       VALUES ('en-US', ?, 'yak', 1, 1)`
    ).run(yakCode)

    // 单测隔离注入内存 DB 与 FileDao，避免触碰全局 DatabaseService 单例
    const svc = Object.create(DatabaseService.prototype) as DatabaseService & {
      _db: Database.Database
      fileDao: FileDao
      currentLanguage: string
      ensureInitialized: () => void
    }
    svc._db = db
    svc.fileDao = fileDao
    svc.currentLanguage = 'en-US'
    svc.ensureInitialized = () => {}

    // 源头 resolveTagDisplayNames 校验：未命中的 omw.* 与 builtin.h_* 保留原 code，绝不截出 'n' 或 'h_9d969efc'
    const rawResolved = svc.resolveTagDisplayNames([yakCode, offlineCode, hashBuiltinCode], 'en-US')
    expect(rawResolved[yakCode]).toBe('yak')
    expect(rawResolved[offlineCode]).toBe(offlineCode)
    expect(rawResolved[hashBuiltinCode]).toBe(hashBuiltinCode)

    const enTags = svc.getVideoChunkTagsByFilePath('D:\\videos\\trip.mp4', { locale: 'en-US' })
    const yakTag = enTags.find(t => t.tagCode === yakCode)
    const offlineTag = enTags.find(t => t.tagCode === offlineCode)
    const hashTag = enTags.find(t => t.tagCode === hashBuiltinCode)

    // Code-First v1.8.2：file_chunk_tags 已去 tag_name，Egress 仅走 resolveTagDisplayNamesSSOT，
    // en-US 未命中的受控码必须保留原 code（永不回退中文，以便触发 50ms 读修复微批）
    expect(yakTag?.tagName).toBe('yak')
    expect(offlineTag?.tagName).toBe(offlineCode)
    expect(hashTag?.tagName).toBe(hashBuiltinCode)
  })

  it('ensureActiveControlledCodesHydrated 将 file_chunk_tags 中的受控码纳入切语言差集补译', async () => {
    const yakCode = 'omw.02405593.n'
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 0,
          startSec: 20,
          endSec: 24,
          repPtsSec: 22,
          meta: {
            visual_tags: [{ code: yakCode, name: '旄牛', confidence: 0.88, source: 'visual' }]
          },
          samplingIntervalSeconds: 2.0
        }
      ],
      0,
      300
    )

    const mockAliasRows: OmniTagAliasRow[] = [
      {
        tag_code: yakCode,
        lemma: 'yak',
        is_canonical: true,
        n: 1,
        count: 1
      }
    ]
    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValue(mockAliasRows)

    const host = {
      getTaxonomySeedEpoch: () => 1,
      getUnresolvableCodeCache: () => new Map<string, Set<string>>()
    } as Pick<
      ConfigDbTaxonomyHost,
      'getTaxonomySeedEpoch' | 'getUnresolvableCodeCache'
    > as ConfigDbTaxonomyHost

    const rebuildSpy = vi
      .spyOn(databaseService, 'rebuildDebugTagViewsForLanguage')
      .mockImplementation(() => {})

    try {
      const ok = await ensureActiveControlledCodesHydrated(host, db, 'en-US')
      expect(ok).toBe(true)
      expect(getSpy).toHaveBeenCalledWith('en-US', expect.objectContaining({ codes: [yakCode] }))
      const row = db
        .prepare(
          `SELECT lemma FROM tag_aliases WHERE locale = 'en-US' AND tag_code = ? AND is_canonical = 1`
        )
        .get(yakCode) as { lemma?: string } | undefined
      expect(row?.lemma).toBe('yak')
    } finally {
      getSpy.mockRestore()
      rebuildSpy.mockRestore()
    }
  })

  it('画面时间轴全量模式（minFrequency=1, minConfidence=0, limit=0, sortBy=time）返回全部切片标签并严格按时间升序排列', () => {
    const chunks = Array.from({ length: 18 }, (_, i) => ({
      fileFingerprint: 'fp_vid_chunk_1',
      chunkIndex: i,
      startSec: i * 10,
      endSec: i * 10 + 10,
      repPtsSec: i * 10 + 5,
      meta: {
        visual_tags: [
          {
            code: `omw.900000${String(i).padStart(2, '0')}.n`,
            name: `场景${i}`,
            // 故意让后出现的切片置信度更高，验证仍按 firstStartSec 升序而非分数降序，且保留 <0.5 的低置信度单次标签
            confidence: Number((0.35 + i * 0.03).toFixed(2)),
            source: 'visual'
          }
        ]
      },
      samplingIntervalSeconds: 2.0
    }))

    fileDao.replaceVideoChunksInRange('fp_vid_chunk_1', chunks, 0, 300)

    const timeline = fileDao.getVideoChunkTagsByFilePath('D:\\videos\\trip.mp4', {
      minFrequency: 1,
      minConfidence: 0,
      limit: 0,
      sortBy: 'time'
    })

    expect(timeline).toHaveLength(18)
    expect(timeline.map(t => t.firstStartSec)).toEqual(chunks.map(c => c.startSec))
  })

  it('Ticket 04: 跨 300s 分段合并、黑场 natural_break_before 阻断、真实并集时长与精选准入门限', () => {
    const crossSegCode = 'omw.70000001.n'
    const blackSplitCode = 'omw.70000002.n'
    const gapBridgeCode = 'omw.70000003.n'
    const overlapCode = 'omw.70000004.n'
    const longShotCode = 'omw.70000005.n'
    const shortNoiseCode = 'omw.70000006.n'
    const lowConfLongCode = 'omw.70000007.n'

    // 1. 跨 300s 分段 (chunkIndex 39 -> 3000) 时间连续自动合并，且 viaParentCode 取最高置信度片的值
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 39,
          startSec: 295,
          endSec: 300,
          repPtsSec: 297.5,
          meta: {
            visual_tags: [
              {
                code: crossSegCode,
                name: '海浪',
                via_parent_code: 'builtin.nature_low',
                confidence: 0.65,
                source: 'visual'
              }
            ]
          },
          samplingIntervalSeconds: 0
        }
      ],
      0,
      300
    )
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 3000,
          startSec: 300,
          endSec: 305,
          repPtsSec: 302.5,
          meta: {
            visual_tags: [
              {
                code: crossSegCode,
                name: '海浪',
                via_parent_code: 'builtin.nature_high',
                confidence: 0.82,
                source: 'visual'
              }
            ]
          },
          samplingIntervalSeconds: 0
        }
      ],
      300,
      600
    )

    const crossAgg = fileDao
      .getAggregatedVideoChunkTags('fp_vid_chunk_1', { minFrequency: 1, minConfidence: 0 })
      .find(t => t.tagCode === crossSegCode)!
    expect(crossAgg.episodeCount).toBe(1)
    expect(crossAgg.timestamps).toEqual([
      { chunkIndex: 39, bestChunkIndex: 3000, startSec: 295, endSec: 305, confidence: 0.82 }
    ])
    expect(crossAgg.viaParentCode).toBe('builtin.nature_high')

    // 2. 遇 natural_break_before: true 严禁跨黑场合并；间隔 6s 的 [0,4] 与 [10,14] 展示合并为 [0,14] 但 rawUnionDurationSec === 8.0；
    //    重叠区间 [0,10] 与 [5,15] 并集时长 === 15.0；长镜头连续段进精选，短噪点与低置信长段被过滤
    fileDao.deleteVideoChunks('fp_vid_chunk_1')
    fileDao.replaceVideoChunksInRange(
      'fp_vid_chunk_1',
      [
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 0,
          startSec: 0,
          endSec: 4,
          repPtsSec: 2,
          meta: {
            visual_tags: [
              { code: gapBridgeCode, name: '咖啡馆', confidence: 0.8, source: 'visual' },
              { code: blackSplitCode, name: '黑场前', confidence: 0.81, source: 'visual' },
              { code: shortNoiseCode, name: '短噪点', confidence: 0.62, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 1,
          startSec: 6,
          endSec: 10,
          repPtsSec: 8,
          meta: {
            natural_break_before: true,
            visual_tags: [
              { code: blackSplitCode, name: '黑场前', confidence: 0.83, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 2,
          startSec: 10,
          endSec: 14,
          repPtsSec: 12,
          meta: {
            visual_tags: [
              { code: gapBridgeCode, name: '咖啡馆', confidence: 0.85, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 3,
          startSec: 0,
          endSec: 10,
          repPtsSec: 5,
          meta: {
            visual_tags: [
              { code: overlapCode, name: '重叠测试', confidence: 0.8, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 4,
          startSec: 5,
          endSec: 15,
          repPtsSec: 10,
          meta: {
            visual_tags: [
              { code: overlapCode, name: '重叠测试', confidence: 0.84, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        },
        {
          fileFingerprint: 'fp_vid_chunk_1',
          chunkIndex: 5,
          startSec: 40,
          endSec: 56,
          repPtsSec: 48,
          meta: {
            visual_tags: [
              { code: longShotCode, name: '长镜头海景', confidence: 0.6, source: 'visual' },
              { code: lowConfLongCode, name: '低置信长段', confidence: 0.4, source: 'visual' }
            ]
          },
          samplingIntervalSeconds: 0
        }
      ],
      0,
      300
    )

    // medianSpanSec of [4, 4, 4, 10, 10, 16] = (4 + 10) / 2 = 7.0 -> gapToleranceSec = min(10, 10.5) = 10.0;
    // curated duration threshold = max(12, min(20, 14)) = 14.0 -> longShotCode (16s, conf=0.60) 达标进精选！
    const allCoalesced = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1', {
      minFrequency: 1,
      minConfidence: 0
    })
    const blackTag = allCoalesced.find(t => t.tagCode === blackSplitCode)!
    expect(blackTag.episodeCount).toBe(2)
    expect(blackTag.timestamps.map(t => [t.startSec, t.endSec])).toEqual([
      [0, 4],
      [6, 10]
    ])

    const gapTag = allCoalesced.find(t => t.tagCode === gapBridgeCode)!
    expect(gapTag.episodeCount).toBe(1)
    expect(gapTag.timestamps).toEqual([
      { chunkIndex: 0, bestChunkIndex: 2, startSec: 0, endSec: 14, confidence: 0.85 }
    ])
    expect(gapTag.rawUnionDurationSec).toBe(8)

    const overlapTag = allCoalesced.find(t => t.tagCode === overlapCode)!
    expect(overlapTag.rawUnionDurationSec).toBe(15)

    // 精选过滤（默认 minFrequency=2, minConfidence=0.50, highConfidenceBypass=0.78）
    const curated = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1')
    const curatedCodes = curated.map(t => t.tagCode)
    expect(curatedCodes).toContain(longShotCode)
    expect(curatedCodes).not.toContain(shortNoiseCode)
    expect(curatedCodes).not.toContain(lowConfLongCode)

    // 3. 畸形 JSON 容错：单行损坏 meta 不得导致 json_extract 抛错令整条视频标签返空
    db.prepare(
      `UPDATE file_video_chunks SET meta = '{broken_json' WHERE file_fingerprint = 'fp_vid_chunk_1' AND chunk_index = 0`
    ).run()
    const afterCorruptMeta = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1')
    expect(afterCorruptMeta.length).toBeGreaterThan(0)
  })

  it('Ticket 05: 同码多父级/多 source 共存、零长度单帧按 [startSec, endSec) 原子替换不误删右端点、私有词与孤儿解析及提交后 hook 上报', () => {
    const persistedBatches: string[][] = []
    const prevHooks = getActiveControlledPreResolveHooks()
    configureControlledPreResolver({
      ...(prevHooks ?? {
        isReady: () => false,
        inspectTags: async () => []
      }),
      onControlledCodesPersisted: codes => persistedBatches.push(codes)
    })

    try {
      // 准备私有词表：正常 _ext 与孤儿 _ext.h_*
      db.prepare(
        `INSERT INTO file_tags_private (code, name, origin_locale)
         VALUES ('_ext.brand.12345678', '萤火品牌', 'zh-CN')`
      ).run()

      // 1. 同 (chunk_index, tag_code) 多 via_parent_code（含 ''）与多 source 共存 + 零长度单帧切片 (10,10) + 右端点邻接切片 (300,304)
      fileDao.replaceVideoChunksInRange(
        'fp_vid_chunk_1',
        [
          {
            fileFingerprint: 'fp_vid_chunk_1',
            chunkIndex: 0,
            startSec: 10,
            endSec: 10, // 零长度单帧切片
            repPtsSec: 10,
            meta: {
              visual_tags: [
                {
                  code: 'omw.02084071.n',
                  via_parent_code: null,
                  confidence: 0.85,
                  source: 'asr'
                },
                {
                  code: 'omw.02084071.n',
                  via_parent_code: 'builtin.animal',
                  confidence: 0.85,
                  source: 'visual'
                },
                {
                  code: '_ext.brand.12345678',
                  confidence: 0.9,
                  source: 'text'
                },
                {
                  code: '_ext.h_deadbeef',
                  confidence: 0.9,
                  source: 'text'
                }
              ]
            },
            samplingIntervalSeconds: 2.0
          },
          {
            fileFingerprint: 'fp_vid_chunk_1',
            chunkIndex: 3000,
            startSec: 300, // 右端点 start_sec === endSec
            endSec: 304,
            repPtsSec: 302,
            meta: {
              visual_tags: [
                {
                  code: 'omw.02084071.n',
                  via_parent_code: '',
                  confidence: 0.92,
                  source: 'visual'
                }
              ]
            },
            samplingIntervalSeconds: 2.0
          }
        ],
        0,
        600
      )

      // 事务提交后仅上报受控码，不包含 _ext.*
      expect(persistedBatches).toHaveLength(1)
      expect(persistedBatches[0]).toEqual(['omw.02084071.n'])

      // 同码多 (via_parent_code, source) 独立行均成功共存（chunk 0 有 4 行 + chunk 3000 有 1 行 = 5 行）
      const rawBefore = fileDao.getVideoChunkTags('fp_vid_chunk_1')
      expect(rawBefore).toHaveLength(5)
      expect(rawBefore.every(r => !('tagName' in r))).toBe(true)

      // 聚合层同片决胜：chunk 0 中 visual (0.85, builtin.animal) 胜过 asr (0.85, '')；跨片 chunk 3000 (0.92, '') 胜出
      const agg = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1', {
        minFrequency: 1,
        minConfidence: 0
      })
      const dogAgg = agg.find(a => a.tagCode === 'omw.02084071.n')!
      expect(dogAgg.viaParentCode).toBe('')
      expect('tagName' in dogAgg).toBe(false)

      // Egress 出口：私有词返回 file_tags_private.name，孤儿 _ext.h_* 保留 ''（不回退原码）
      const svc = Object.create(DatabaseService.prototype) as DatabaseService & {
        _db: Database.Database
        fileDao: FileDao
        currentLanguage: string
        ensureInitialized: () => void
      }
      svc._db = db
      svc.fileDao = fileDao
      svc.currentLanguage = 'en-US'
      svc.ensureInitialized = () => {}

      const egress = svc.getVideoChunkTagsByFilePath('D:\\videos\\trip.mp4', {
        minFrequency: 1,
        minConfidence: 0,
        locale: 'en-US'
      })
      expect(egress.find(e => e.tagCode === '_ext.brand.12345678')?.tagName).toBe('萤火品牌')
      expect(egress.find(e => e.tagCode === '_ext.h_deadbeef')?.tagName).toBe('')

      // 2. replaceVideoChunksInRange([0, 300)) 必须清除零长度单帧 chunk 0 (10,10)，但严禁误删右端点 chunk 3000 (300,304)
      fileDao.replaceVideoChunksInRange('fp_vid_chunk_1', [], 0, 300)
      const rawAfter = fileDao.getVideoChunkTags('fp_vid_chunk_1')
      expect(rawAfter).toHaveLength(1)
      expect(rawAfter[0].chunkIndex).toBe(3000)
      expect(rawAfter[0].startSec).toBe(300)
    } finally {
      configureControlledPreResolver(prevHooks)
    }
  })
})
