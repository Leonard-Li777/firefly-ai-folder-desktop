import '@test/mocks/electron-mock'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  BoundedLruCache,
  OrganizeVectorMatchOrchestrator
} from '../organize-vector-match-orchestrator'
import { SENTINEL_NAMES } from '@firefly/shared'

describe('OrganizeVectorMatchOrchestrator (AC-3 / AC-7 / AC-8)', () => {
  describe('BoundedLruCache', () => {
    it('AC-8: 超出容量上限时淘汰最久未使用条目，缓存大小严格 <= maxSize', () => {
      const cache = new BoundedLruCache<string, number[]>(3)
      cache.set('k1', [1])
      cache.set('k2', [2])
      cache.set('k3', [3])
      // 刷新 k1 为最近使用
      expect(cache.get('k1')).toEqual([1])
      // 写入 k4 应淘汰 k2
      cache.set('k4', [4])
      expect(cache.size).toBe(3)
      expect(cache.get('k2')).toBeUndefined()
      expect(cache.get('k1')).toEqual([1])
      expect(cache.get('k4')).toEqual([4])
    })
  })

  describe('双 LRU 隔离与增量质心融合', () => {
    let db: Database.Database

    beforeEach(() => {
      db = new Database(':memory:')
      db.exec(`
        CREATE TABLE workspace_files (
          id INTEGER PRIMARY KEY,
          file_fingerprint TEXT,
          workspace_id INTEGER,
          path TEXT NOT NULL,
          name TEXT NOT NULL,
          is_analyzed BOOLEAN DEFAULT 1
        );
        CREATE TABLE files (
          file_fingerprint TEXT PRIMARY KEY,
          extension TEXT,
          file_group TEXT,
          smart_name TEXT,
          description TEXT,
          canonical_text TEXT
        );
        CREATE TABLE file_tag_relations (
          file_fingerprint TEXT NOT NULL,
          tag_code TEXT NOT NULL,
          code_path TEXT DEFAULT '',
          tag_group TEXT DEFAULT 'ai',
          confidence REAL DEFAULT 1.0
        );
        CREATE TABLE virtual_directory_files (
          virtual_directory_id INTEGER NOT NULL,
          relative_path TEXT NOT NULL,
          file_fingerprint TEXT
        );
      `)
    })

    it('AC-7: 增量整理直查 virtual_directory_files 排除 .keep 与未归类哨兵并融合目录质心', async () => {
      const dim = 384
      const vText = new Array(dim).fill(0)
      vText[0] = 1 // 纯文本目录指向轴 0
      const vExisting = new Array(dim).fill(0)
      vExisting[1] = 1 // 已有文件指向轴 1
      const vNewFile = new Array(dim).fill(0)
      vNewFile[1] = 1 // 新文件与已有文件同向（轴 1）

      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name) VALUES (1, ?, 1, ?, ?)'
      ).run('fp_new', '/ws/new.pdf', 'new.pdf')
      db.prepare(
        'INSERT INTO files (file_fingerprint, extension, file_group, smart_name) VALUES (?, ?, ?, ?)'
      ).run('fp_new', '.pdf', 'document', '新项目文档')

      // 历史目录 项目A 中已有 2 个文件 + 1 个 .keep + 1 个未归类哨兵
      const insVdf = db.prepare(
        'INSERT INTO virtual_directory_files (virtual_directory_id, relative_path, file_fingerprint) VALUES (?, ?, ?)'
      )
      insVdf.run(99, '项目A/历史1.pdf', 'fp_old_1')
      insVdf.run(99, '项目A/历史2.pdf', 'fp_old_2')
      insVdf.run(99, '项目A/.keep', 'fp_keep')
      insVdf.run(99, `${SENTINEL_NAMES.UNCLASSIFIED}/孤立.pdf`, 'fp_unclassified')

      const getVectors = vi.fn(async (fps: string[]) => ({
        vectors: fps.map(fp => ({
          fileFingerprint: fp,
          encoderId: 1,
          vector: fp === 'fp_new' ? vNewFile : vExisting
        }))
      }))
      const batchEmbedText = vi.fn(async (texts: string[]) => ({
        vectors: texts.map(() => [...vText]),
        count: texts.length,
        dim,
        profile: 'classic_light',
        durationMs: 1
      }))

      const orchestrator = new OrganizeVectorMatchOrchestrator({
        getDb: () => db,
        getConfig: () =>
          ({
            getValue: (k: string) =>
              k === 'AI_EMBEDDING_PROFILE'
                ? 'classic_light'
                : k === 'DEFAULT_LANGUAGE'
                  ? 'zh-CN'
                  : undefined
          }) as any,
        getOmniService: () => ({ batchEmbedText }) as any,
        getOmniClient: () => ({ getVectors }) as any
      })

      const res = await orchestrator.execute({
        vdirId: 99,
        fileIds: [1],
        paths: ['项目A'],
        floorThreshold: 0.05,
        toleranceDelta: 1.0
      })

      expect(res.diagnostics?.centroidFusedPaths).toBe(1)
      // 纯文本 vText 与 vNewFile 点积为 0；融合质心后点积应显著 > 0
      expect(res.results[1].topScore).toBeGreaterThan(0.35)
    })

    it('AC-8: 切换 classic_light <-> gemma_unified 不命中旧档位缓存且仍完整携带 FileMetaItem', async () => {
      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name) VALUES (1, ?, 1, ?, ?)'
      ).run('fp_1', '/ws/a.pdf', 'a.pdf')
      db.prepare(
        'INSERT INTO files (file_fingerprint, extension, file_group, smart_name) VALUES (?, ?, ?, ?)'
      ).run('fp_1', '.pdf', 'document', '测试报告')

      const getVectors = vi.fn(async (_fps: string[], dim: number) => ({
        vectors: [
          {
            fileFingerprint: 'fp_1',
            encoderId: dim === 384 ? 1 : 4,
            vector: new Array(dim).fill(1 / Math.sqrt(dim))
          }
        ]
      }))
      const batchEmbedText = vi.fn(async (texts: string[], opts: any) => {
        const d = opts?.dim || 384
        return {
          vectors: texts.map(() => new Array(d).fill(1 / Math.sqrt(d))),
          count: texts.length,
          dim: d,
          profile: opts?.profile || 'classic_light',
          durationMs: 1
        }
      })

      let currentProfile = 'classic_light'
      const orchestrator = new OrganizeVectorMatchOrchestrator({
        getDb: () => db,
        getConfig: () =>
          ({
            getValue: (k: string) =>
              k === 'AI_EMBEDDING_PROFILE'
                ? currentProfile
                : k === 'EMBEDDING_MRL_DIMENSION'
                  ? 512
                  : 'zh-CN'
          }) as any,
        getOmniService: () => ({ batchEmbedText }) as any,
        getOmniClient: () => ({ getVectors }) as any
      })

      // 首次 classic_light (384d)
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(1)

      // 同档位再次调用：命中文件 LRU，不再调 getVectors
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(1)

      // 切换 gemma_unified (512d)：必须重新拉取 512d 向量，绝不命中 384d 旧缓存
      currentProfile = 'gemma_unified'
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(2)
    })

    it('P0/P1 回归: buildBilingualMediaDomainKeywords 通过 parentName 收集 6 大介质细分受控概念，且 gemma 256/768 维度不失真', async () => {
      const orchestrator = new OrganizeVectorMatchOrchestrator({
        getDb: () => db,
        getConfig: () =>
          ({
            getValue: (k: string) =>
              k === 'AI_EMBEDDING_PROFILE'
                ? 'gemma_unified'
                : k === 'EMBEDDING_MRL_DIMENSION'
                  ? 768
                  : 'zh-CN'
          }) as any,
        getOmniService: () =>
          ({
            batchEmbedText: vi.fn(async (texts: string[], opts: any) => ({
              vectors: texts.map(() => new Array(opts.dim).fill(1 / Math.sqrt(opts.dim))),
              count: texts.length,
              dim: opts.dim,
              profile: opts.profile,
              durationMs: 1
            }))
          }) as any,
        getOmniClient: () =>
          ({
            getVectors: vi.fn(async (_fps: string[], dim: number) => ({
              vectors: [
                {
                  fileFingerprint: 'fp_768',
                  encoderId: 4,
                  vector: new Array(dim).fill(1 / Math.sqrt(dim))
                }
              ]
            }))
          }) as any
      })

      // 验证通过 parentName 成功收集到 6 大介质细分维度下的子概念（每域远超 2 个根概念）
      const keywords = orchestrator.buildBilingualMediaDomainKeywords(db, 'zh-CN')
      expect((keywords.image || []).length).toBeGreaterThan(5)
      expect((keywords.video || []).length).toBeGreaterThan(3)
      expect((keywords.audio || []).length).toBeGreaterThan(3)
      expect((keywords.document || []).length).toBeGreaterThan(5)
      expect((keywords.code || []).length).toBeGreaterThan(3)
      expect((keywords.archive || []).length).toBeGreaterThan(2)

      // 验证 gemma_unified + EMBEDDING_MRL_DIMENSION=768 时 response.activeDim 保持 768 而非误报 512
      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name) VALUES (7, ?, 1, ?, ?)'
      ).run('fp_768', '/ws/demo.pdf', 'demo.pdf')
      db.prepare(
        'INSERT INTO files (file_fingerprint, extension, file_group, smart_name) VALUES (?, ?, ?, ?)'
      ).run('fp_768', '.pdf', 'document', '技术规格')

      const res = await orchestrator.execute({ fileIds: [7], paths: ['文档'] })
      expect(res.activeProfile).toBe('gemma_unified')
      expect(res.activeDim).toBe(768)
    })
  })
})
