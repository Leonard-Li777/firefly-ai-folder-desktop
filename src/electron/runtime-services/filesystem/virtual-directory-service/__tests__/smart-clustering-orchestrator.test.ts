import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import { DIMENSION_CODES } from '@firefly/shared'
import { FileSemanticRepresentationService } from '../../file-semantic-representation-service'
import {
  SmartClusteringOrchestrator,
  computeClusterTimeouts,
  detectIncludeAttributeKeywords,
  resolveFallbackCategoryLabel
} from '@pro/smart-clustering/smart-clustering-orchestrator'
import { omniService } from '../../../system/omni-service'
import { omniAiClusterDocuments } from '../../../system/omni-service/omni-service-ai-client'
import { omniClient } from '../../../../services/omni-client'
import { logger } from '@firefly/shared'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'

function createTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY,
      workspace_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      is_analyzed INTEGER DEFAULT 1,
      modified_at TEXT
    );
    CREATE TABLE files (
      file_fingerprint TEXT PRIMARY KEY,
      smart_name TEXT,
      description TEXT,
      file_group TEXT,
      author TEXT,
      created_at TEXT,
      canonical_text TEXT,
      canonical_vector_state TEXT
    );
    CREATE TABLE file_contents (
      file_fingerprint TEXT PRIMARY KEY,
      content TEXT,
      ocr TEXT,
      asr TEXT,
      lrc TEXT,
      exif TEXT
    );
    CREATE TABLE tag_paths (
      path_id INTEGER PRIMARY KEY,
      code_path TEXT NOT NULL
    );
    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT NOT NULL,
      path_id INTEGER NOT NULL,
      tag_code TEXT NOT NULL,
      tag_group TEXT NOT NULL,
      confidence REAL DEFAULT 1.0
    );
    CREATE TABLE file_tags_private (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
  `)
  return db
}

describe('SmartClusteringOrchestrator V3 P0 (T0-T3)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createTestDb()
    vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: (key: string) => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
        if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
        return undefined
      }
    } as any)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    db.close()
  })

  it('T2: FileSemanticRepresentationService separates visual attribute tags from topic keywords', async () => {
    db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
       VALUES (1, 10, 'fp-img-1', '/a/1.jpg', 'dress.jpg', 1)`
    ).run()
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name) VALUES ('fp-img-1', '连衣裙展示图')`
    ).run()
    db.prepare(`INSERT INTO tag_paths (path_id, code_path) VALUES (1, ?), (2, ?)`).run(
      `${DIMENSION_CODES.CONTENT_TAGS}/custom.dress`,
      `${DIMENSION_CODES.MAIN_COLOR}/custom.white`
    )
    db.prepare(
      `INSERT INTO file_tags_private (code, name) VALUES ('custom.dress', '服饰'), ('custom.white', '白色')`
    ).run()
    db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, path_id, tag_code, tag_group)
       VALUES ('fp-img-1', 1, 'custom.dress', 'fused'), ('fp-img-1', 2, 'custom.white', 'fused')`
    ).run()

    const svc = new FileSemanticRepresentationService({ db })
    const evidences = await svc.getSemanticEvidences([1], { requireVector: false })
    expect(evidences).toHaveLength(1)
    expect(evidences[0].keywords).toContain('服饰')
    expect(evidences[0].keywords).not.toContain('白色')
    expect(evidences[0].attributeKeywords).toContain('白色')
  })

  it('T2: detectIncludeAttributeKeywords only enables attribute keywords on visual/physical prompts', () => {
    expect(detectIncludeAttributeKeywords(undefined)).toBe(false)
    expect(detectIncludeAttributeKeywords('按项目与文件类型归档')).toBe(false)
    expect(detectIncludeAttributeKeywords('按颜色和画质整理图片')).toBe(true)
    expect(detectIncludeAttributeKeywords('Group photos by color tone and resolution')).toBe(true)
  })

  it('T1 & T3: reuses session cacheKey on slider change, transparently recovers on cacheMiss, and localizes fallbackCategory without jargon', async () => {
    for (let i = 1; i <= 3; i++) {
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
         VALUES (?, 10, ?, ?, ?, 1)`
      ).run(i, `fp-${i}`, `/p/${i}.jpg`, `IMG_00${i}.jpg`)
      db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`).run(
        `fp-${i}`,
        `IMG_00${i}.jpg`
      )
      db.prepare(`INSERT INTO file_contents (file_fingerprint) VALUES (?)`).run(`fp-${i}`)
    }

    const clusterMock = vi
      .spyOn(omniService, 'clusterDocuments')
      // Call 1: full request -> returns cacheKey + fallback token
      .mockResolvedValueOnce({
        success: true,
        cacheKey: 'dendro_test_key_1',
        cacheHit: false,
        result: {
          clusters: [
            {
              fingerprints: ['fp-1', 'fp-2', 'fp-3'],
              folderName: '__fallback_image__',
              path: ['__fallback_image__'],
              fallbackCategory: 'image'
            }
          ],
          unclassifiedFiles: [],
          durationMs: 12
        }
      })
      // Call 2: fast-path cache hit -> omits documents
      .mockResolvedValueOnce({
        success: true,
        cacheKey: 'dendro_test_key_1',
        cacheHit: true,
        result: {
          clusters: [
            {
              fingerprints: ['fp-1', 'fp-2', 'fp-3'],
              folderName: '__fallback_image__',
              path: ['__fallback_image__'],
              fallbackCategory: 'image'
            }
          ],
          unclassifiedFiles: [],
          durationMs: 2
        }
      })
      // Call 3: fast-path returns cacheMiss -> orchestrator retries with full documents
      .mockResolvedValueOnce({
        success: false,
        cacheHit: false,
        cacheMiss: true,
        error: 'CLUSTER_CACHE_MISS'
      })
      // Call 4: transparent full fallback succeeds
      .mockResolvedValueOnce({
        success: true,
        cacheKey: 'dendro_test_key_2',
        cacheHit: false,
        result: {
          clusters: [
            {
              fingerprints: ['fp-1', 'fp-2', 'fp-3'],
              folderName: '__fallback_image__',
              path: ['__fallback_image__'],
              fallbackCategory: 'image'
            }
          ],
          unclassifiedFiles: [],
          durationMs: 10
        }
      })

    const orchestrator = new SmartClusteringOrchestrator({ db })

    const res1 = await orchestrator.generateScheme(10, undefined, undefined, {
      similarityThreshold: 60
    })
    expect(res1).not.toBeNull()
    expect(res1!.directories[0].name).toBe(resolveFallbackCategoryLabel('image'))
    expect(res1!.summary).not.toContain('HAC')
    expect(clusterMock.mock.calls[0][0].documents).toHaveLength(3)

    // Second call with different slider threshold -> must hit fast-path (no documents!)
    const res2 = await orchestrator.generateScheme(10, undefined, undefined, {
      similarityThreshold: 75
    })
    expect(res2).not.toBeNull()
    expect(clusterMock.mock.calls[1][0].cacheKey).toBe('dendro_test_key_1')
    expect(clusterMock.mock.calls[1][0].documents).toBeUndefined()

    // Third call -> fast-path cacheMiss -> transparent retry with full documents
    const res3 = await orchestrator.generateScheme(10, undefined, undefined, {
      similarityThreshold: 80
    })
    expect(res3).not.toBeNull()
    expect(clusterMock).toHaveBeenCalledTimes(4)
    expect(clusterMock.mock.calls[2][0].cacheKey).toBe('dendro_test_key_1')
    expect(clusterMock.mock.calls[3][0].documents).toHaveLength(3)
  })

  it('sanitizes empty, whitespace, zero-width, and slash-containing L2 cluster path segments without producing blank folder names', async () => {
    for (let i = 1; i <= 3; i++) {
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
         VALUES (?, 10, ?, ?, ?, 1)`
      ).run(i, `fp-${i}`, `/p/${i}.jpg`, `IMG_00${i}.jpg`)
      db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`).run(
        `fp-${i}`,
        `IMG_00${i}.jpg`
      )
      db.prepare(`INSERT INTO file_contents (file_fingerprint) VALUES (?)`).run(`fp-${i}`)
    }

    vi.spyOn(omniService, 'clusterDocuments').mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            fingerprints: ['fp-1'],
            folderName: '   ',
            path: ['摄影', '   ']
          },
          {
            fingerprints: ['fp-2'],
            folderName: '\u200B',
            path: ['摄影', '\u200B']
          },
          {
            fingerprints: ['fp-3'],
            folderName: 'UI/UX',
            path: ['设计', 'UI/UX']
          }
        ],
        unclassifiedFiles: [],
        durationMs: 6
      }
    })

    const orchestrator = new SmartClusteringOrchestrator({ db })
    const res = await orchestrator.generateScheme(10)
    expect(res).not.toBeNull()

    const allNames: string[] = []
    let totalFiles = 0
    const walk = (nodes: any[]) => {
      for (const n of nodes) {
        allNames.push(n.name)
        expect(typeof n.name).toBe('string')
        expect(n.name.trim().length).toBeGreaterThan(0)
        expect(n.name).not.toContain('/')
        totalFiles += (n.files || []).length
        if (n.subdirectories?.length) walk(n.subdirectories)
      }
    }
    walk(res!.directories)

    expect(totalFiles).toBe(3)
    expect(allNames).toContain('摄影')
    expect(allNames).toContain('UI UX')
  })

  it('Ticket 03: computeClusterTimeouts scales clientTimeoutMs and keeps jitBudgetMs <= clientTimeoutMs - 15s (618 docs -> 95s / 80s)', () => {
    expect(computeClusterTimeouts(10)).toEqual({
      clientTimeoutMs: 45_000,
      jitBudgetMs: 30_000
    })
    expect(computeClusterTimeouts(618)).toEqual({
      clientTimeoutMs: 95_000,
      jitBudgetMs: 80_000
    })
    expect(computeClusterTimeouts(2000)).toEqual({
      clientTimeoutMs: 120_000,
      jitBudgetMs: 105_000
    })
    for (const count of [0, 2, 50, 300, 618, 1200]) {
      const { clientTimeoutMs, jitBudgetMs } = computeClusterTimeouts(count)
      expect(jitBudgetMs).toBeLessThanOrEqual(clientTimeoutMs - 15_000)
    }
  })

  it('Ticket 03: inlineCanonicalVectorsForMismatchedSlots passes { includeVectors: false } to omniClient.getVectors', async () => {
    for (let i = 1; i <= 3; i++) {
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
         VALUES (?, 10, ?, ?, ?, 1)`
      ).run(i, `fp-g-${i}`, `/p/g-${i}.jpg`, `G_${i}.jpg`)
      db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`).run(
        `fp-g-${i}`,
        `G_${i}.jpg`
      )
      db.prepare(`INSERT INTO file_contents (file_fingerprint) VALUES (?)`).run(`fp-g-${i}`)
    }

    const getVectorsSpy = vi
      .spyOn(omniClient, 'getVectors')
      .mockResolvedValueOnce({ vectors: [] } as any)
    const clusterSpy = vi.spyOn(omniService, 'clusterDocuments').mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            fingerprints: ['fp-g-1', 'fp-g-2', 'fp-g-3'],
            folderName: '测试目录',
            path: ['测试目录']
          }
        ],
        unclassifiedFiles: [],
        durationMs: 15
      }
    })

    const orchestrator = new SmartClusteringOrchestrator({ db })
    const outcome = await orchestrator.generateSchemeWithMeta(10, undefined, undefined, {
      embeddingProfile: 'gemma_unified',
      embeddingDim: 512
    })

    expect(outcome.ok).toBe(true)
    expect(getVectorsSpy).toHaveBeenCalledWith(['fp-g-1', 'fp-g-2', 'fp-g-3'], 512, 5000, {
      includeVectors: false
    })
    expect(clusterSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        jitBudgetMs: 30_000
      }),
      45_000
    )
  })

  it('Ticket 03: generateSchemeWithMeta propagates jit_partial_timeout / client_timeout while generateScheme stays null-compatible', async () => {
    for (let i = 1; i <= 3; i++) {
      db.prepare(
        `INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name, is_analyzed)
         VALUES (?, 10, ?, ?, ?, 1)`
      ).run(i, `fp-p-${i}`, `/p/p-${i}.txt`, `P_${i}.txt`)
      db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`).run(
        `fp-p-${i}`,
        `P_${i}.txt`
      )
      db.prepare(`INSERT INTO file_contents (file_fingerprint) VALUES (?)`).run(`fp-p-${i}`)
    }

    const clusterSpy = vi
      .spyOn(omniService, 'clusterDocuments')
      .mockResolvedValueOnce({
        success: false,
        reason: 'jit_partial_timeout',
        partialTimeout: true,
        jitProgress: { completed: 412, total: 618, remaining: 206 },
        error: 'JIT_PARTIAL_TIMEOUT'
      })
      .mockResolvedValueOnce({
        success: false,
        reason: 'client_timeout',
        error: 'CLUSTER_CLIENT_TIMEOUT'
      })
      .mockResolvedValueOnce({
        success: false,
        reason: 'jit_partial_timeout',
        partialTimeout: true,
        jitProgress: { completed: 412, total: 618, remaining: 206 },
        error: 'JIT_PARTIAL_TIMEOUT'
      })

    const orchestrator = new SmartClusteringOrchestrator({ db })

    const partialOutcome = await orchestrator.generateSchemeWithMeta(10)
    expect(partialOutcome).toEqual({
      ok: false,
      failureReason: 'jit_partial_timeout',
      resumable: true,
      jitProgress: { completed: 412, total: 618, remaining: 206 }
    })

    const timeoutOutcome = await orchestrator.generateSchemeWithMeta(10)
    expect(timeoutOutcome).toEqual({
      ok: false,
      failureReason: 'client_timeout',
      resumable: true
    })

    const legacyNull = await orchestrator.generateScheme(10)
    expect(legacyNull).toBeNull()
    expect(clusterSpy).toHaveBeenCalledTimes(3)
  })

  it('Ticket 03: omniAiClusterDocuments logs logger.warn and returns client_timeout on TimeoutError', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const timeoutErr = new Error('The operation was aborted due to timeout')
    timeoutErr.name = 'TimeoutError'

    const fakeHost = {
      baseUrl: 'http://127.0.0.1:38201',
      isReady: () => true,
      ensureRunning: vi.fn().mockResolvedValue(undefined),
      omniFetch: vi.fn().mockRejectedValue(timeoutErr)
    }

    const res = await omniAiClusterDocuments(
      fakeHost,
      {
        documents: [{ fingerprint: 'fp-1', embedding: [], keywords: [] }],
        jitBudgetMs: 80_000
      },
      95_000
    )

    expect(res).toEqual({
      success: false,
      reason: 'client_timeout',
      error: 'CLUSTER_CLIENT_TIMEOUT'
    })
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('timeoutMs=95000'),
      expect.anything()
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('docCount=1'),
      expect.anything()
    )

    // 确认 jitBudgetMs 已写入请求体
    const fetchInit = fakeHost.omniFetch.mock.calls[0][1]
    expect(JSON.parse(fetchInit.body)).toMatchObject({ jitBudgetMs: 80_000 })
  })

  it('Ticket 03 (Slice 3): >300 文件自动切入四段式预热会话（500/批）并推送结构化 phase/completed/total 进度', async () => {
    const count = 620
    const insertFile = db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, path, name, file_fingerprint, is_analyzed) VALUES (?, 10, ?, ?, ?, 1)`
    )
    const insertMeta = db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`)
    const insertContent = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)`
    )
    for (let i = 1; i <= count; i++) {
      const fp = `fp-prewarm-${i}`
      insertFile.run(i, `/ws/f${i}.txt`, `f${i}.txt`, fp)
      insertMeta.run(fp, `文件_${i}`)
      insertContent.run(fp, `内容 ${i}`)
    }

    const createSpy = vi.spyOn(omniService, 'createClusterSession').mockResolvedValue({
      success: true,
      sessionId: 'sess-001',
      epoch: 1,
      embeddingProfile: 'classic_light',
      embeddingDim: 384
    })
    const appendSpy = vi
      .spyOn(omniService, 'appendClusterSession')
      .mockImplementation(async req => ({
        success: true,
        sessionId: req.sessionId,
        epoch: req.epoch,
        appendedCount: req.items.length,
        totalCount: req.items.length,
        approxBytes: req.items.length * 512,
        unprocessedFileIds: []
      }))
    const runSpy = vi.spyOn(omniService, 'runClusterSession').mockResolvedValue({
      success: true,
      result: {
        clusters: [
          {
            id: 'c1',
            folderName: '批处理归档',
            fingerprints: Array.from({ length: count }, (_, idx) => `fp-prewarm-${idx + 1}`),
            subClusters: []
          }
        ],
        unclassifiedFiles: [],
        totalFiles: count,
        clusterCount: 1,
        durationMs: 12
      }
    })
    const clusterSpy = vi.spyOn(omniService, 'clusterDocuments')

    const progressEvents: Array<{ phase: string; completed: number; total: number }> = []
    let createdSid = ''
    const orchestrator = new SmartClusteringOrchestrator({ db })
    const outcome = await orchestrator.generateSchemeWithMeta(10, undefined, undefined, {
      onSessionCreated: sid => {
        createdSid = sid
      },
      onProgress: ev => {
        progressEvents.push(ev)
      }
    })

    expect(outcome.ok).toBe(true)
    expect(createdSid).toBe('sess-001')
    expect(createSpy).toHaveBeenCalledTimes(1)
    // 620 / 500 = 2 批（500 + 120）
    expect(appendSpy).toHaveBeenCalledTimes(2)
    expect(appendSpy.mock.calls[0][0].items).toHaveLength(500)
    expect(appendSpy.mock.calls[1][0].items).toHaveLength(120)
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(runSpy.mock.calls[0][0].expectedCount).toBe(count)
    expect(clusterSpy).not.toHaveBeenCalled()
    expect(progressEvents.filter(e => e.phase === 'prewarm')).toEqual([
      { phase: 'prewarm', completed: 500, total: 620 },
      { phase: 'prewarm', completed: 620, total: 620 }
    ])
    expect(progressEvents).toContainEqual({ phase: 'clustering', completed: 620, total: 620 })
  })

  it('Ticket 03 (Slice 3): SESSION_CAPACITY_EXCEEDED 返回 session_capacity_exceeded 并清理会话', async () => {
    const count = 350
    const insertFile = db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, path, name, file_fingerprint, is_analyzed) VALUES (?, 10, ?, ?, ?, 1)`
    )
    const insertMeta = db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`)
    const insertContent = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)`
    )
    for (let i = 1; i <= count; i++) {
      const fp = `fp-cap-${i}`
      insertFile.run(i, `/ws/c${i}.txt`, `c${i}.txt`, fp)
      insertMeta.run(fp, `文档_${i}`)
      insertContent.run(fp, `内容 ${i}`)
    }

    vi.spyOn(omniService, 'createClusterSession').mockResolvedValue({
      success: true,
      sessionId: 'sess-cap',
      epoch: 2,
      embeddingProfile: 'classic_light',
      embeddingDim: 384
    })
    vi.spyOn(omniService, 'appendClusterSession').mockResolvedValue({
      success: false,
      sessionId: 'sess-cap',
      appendedCount: 0,
      totalCount: 100000,
      approxBytes: 85 * 1024 * 1024,
      unprocessedFileIds: [1],
      errorCode: 'SESSION_CAPACITY_EXCEEDED',
      error: 'capacity exceeded'
    })
    const deleteSpy = vi.spyOn(omniService, 'deleteClusterSession').mockResolvedValue(true)

    const orchestrator = new SmartClusteringOrchestrator({ db })
    const outcome = await orchestrator.generateSchemeWithMeta(10)

    expect(outcome).toEqual({
      ok: false,
      failureReason: 'session_capacity_exceeded',
      resumable: false
    })
    expect(deleteSpy).toHaveBeenCalledWith('sess-cap')
  })

  it('交互式低阈值自适应分批预热：152 份文件按 prewarmTriggerThreshold=24, prewarmBatchSize=0 拆分为 7 批真实 append 并递增上报 prewarm 进度', async () => {
    const count = 152
    const insertFile = db.prepare(
      `INSERT INTO workspace_files (id, workspace_id, path, name, file_fingerprint, is_analyzed) VALUES (?, 10, ?, ?, ?, 1)`
    )
    const insertMeta = db.prepare(`INSERT INTO files (file_fingerprint, smart_name) VALUES (?, ?)`)
    const insertContent = db.prepare(
      `INSERT INTO file_contents (file_fingerprint, content) VALUES (?, ?)`
    )
    for (let i = 1; i <= count; i++) {
      const fp = `fp-adaptive-${i}`
      insertFile.run(i, `/ws/a${i}.txt`, `a${i}.txt`, fp)
      insertMeta.run(fp, `档案_${i}`)
      insertContent.run(fp, `内容 ${i}`)
    }

    const createSpy = vi.spyOn(omniService, 'createClusterSession').mockResolvedValue({
      success: true,
      sessionId: 'sess-adaptive',
      epoch: 1,
      embeddingProfile: 'classic_light',
      embeddingDim: 384
    })
    const appendSpy = vi
      .spyOn(omniService, 'appendClusterSession')
      .mockImplementation(async req => ({
        success: true,
        sessionId: req.sessionId,
        epoch: req.epoch,
        appendedCount: req.items.length,
        totalCount: req.items.length,
        approxBytes: req.items.length * 512,
        unprocessedFileIds: []
      }))
    const runSpy = vi.spyOn(omniService, 'runClusterSession').mockResolvedValue({
      success: true,
      result: {
        clusters: [
          {
            id: 'c1',
            folderName: '档案分类',
            fingerprints: Array.from({ length: count }, (_, idx) => `fp-adaptive-${idx + 1}`),
            subClusters: []
          }
        ],
        unclassifiedFiles: [],
        totalFiles: count,
        clusterCount: 1,
        durationMs: 18
      }
    })
    const clusterSpy = vi.spyOn(omniService, 'clusterDocuments')

    const progressEvents: Array<{ phase: string; completed: number; total: number }> = []
    const orchestrator = new SmartClusteringOrchestrator({ db })
    const outcome = await orchestrator.generateSchemeWithMeta(10, undefined, undefined, {
      prewarmTriggerThreshold: 24,
      prewarmBatchSize: 0,
      onProgress: ev => {
        progressEvents.push(ev)
      }
    })

    expect(outcome.ok).toBe(true)
    expect(createSpy).toHaveBeenCalledTimes(1)
    // 152 / 24 = 6 批 24 + 1 批 8 = 7 批
    expect(appendSpy).toHaveBeenCalledTimes(7)
    expect(appendSpy.mock.calls.map(c => c[0].items.length)).toEqual([24, 24, 24, 24, 24, 24, 8])
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(clusterSpy).not.toHaveBeenCalled()
    expect(progressEvents.filter(e => e.phase === 'prewarm').map(e => e.completed)).toEqual([
      0, 24, 48, 72, 96, 120, 144, 152
    ])
  })
})
