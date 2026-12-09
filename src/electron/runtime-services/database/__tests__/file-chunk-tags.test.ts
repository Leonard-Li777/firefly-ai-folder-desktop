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

    // 频次阈值聚合：美食出现 3 次（满足 minFrequency=2）；旅行出现 1 次但置信度 0.86（满足高显著直通 >=0.78）；
    // 截图仅出现 1 次且置信度 0.55，被频次阈值拦截防止标签爆炸
    const aggregated = fileDao.getAggregatedVideoChunkTags('fp_vid_chunk_1')
    const codes = aggregated.map(a => a.tagCode)
    expect(codes).toContain(foodCode)
    expect(codes).toContain(travelCode)
    expect(codes).not.toContain(screenshotCode)

    const foodAgg = aggregated.find(a => a.tagCode === foodCode)!
    expect(foodAgg.frequency).toBe(3)
    expect(foodAgg.firstStartSec).toBe(0)
    expect(foodAgg.timestamps.map(t => t.startSec)).toEqual([0, 4, 300])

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

    expect(yakTag?.tagName).toBe('yak')
    expect(offlineTag?.tagName).toBe('山路')
    expect(hashTag?.tagName).toBe('自定义概念')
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
})
