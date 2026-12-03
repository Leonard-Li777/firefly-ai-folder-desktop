import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'
import { DIMENSION_CODES } from '@firefly/shared'
import { FileSemanticRepresentationService } from '../../file-semantic-representation-service'
import {
  SmartClusteringOrchestrator,
  detectIncludeAttributeKeywords,
  resolveFallbackCategoryLabel
} from '@pro/smart-clustering/smart-clustering-orchestrator'
import { omniService } from '../../../system/omni-service'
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
})
