import '@test/mocks/electron-mock'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  BoundedLruCache,
  OrganizeVectorMatchOrchestrator
} from '../organize-vector-match-orchestrator'
import { FileSemanticRepresentationService } from '../file-semantic-representation-service'
import { SENTINEL_NAMES, logger } from '@firefly/shared'
import { PathCosineService } from '@firefly/core-engine'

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
          file_fingerprint TEXT,
          meta TEXT NOT NULL DEFAULT '{}'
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

      // 历史目录 项目A 中已有 2 个 user_* 真值文件 + 1 个 legacy_unknown('{}') + 1 个 decision_auto + 1 个 .keep + 1 个未归类哨兵
      const insVdf = db.prepare(
        'INSERT INTO virtual_directory_files (virtual_directory_id, relative_path, file_fingerprint, meta) VALUES (?, ?, ?, ?)'
      )
      insVdf.run(99, '项目A/历史1.pdf', 'fp_old_1', JSON.stringify({ assignedBy: 'user_drag' }))
      insVdf.run(99, '项目A/历史2.pdf', 'fp_old_2', JSON.stringify({ assignedBy: 'user_confirm' }))
      insVdf.run(99, '项目A/存量未知.pdf', 'fp_legacy_unknown', '{}')
      insVdf.run(
        99,
        '项目A/自动预测.pdf',
        'fp_auto_pred',
        JSON.stringify({ assignedBy: 'decision_auto' })
      )
      insVdf.run(99, '项目A/.keep', 'fp_keep', '{}')
      insVdf.run(99, `${SENTINEL_NAMES.UNCLASSIFIED}/孤立.pdf`, 'fp_unclassified', '{}')

      const vExcluded = new Array(dim).fill(0)
      vExcluded[2] = 1 // 与 vNewFile 正交，确保非 user_* 样本若误入也会破坏质心

      const getVectors = vi.fn(async (fps: string[]) => ({
        vectors: fps.map(fp => ({
          fileFingerprint: fp,
          encoderId: 1,
          vector:
            fp === 'fp_new'
              ? vNewFile
              : fp === 'fp_old_1' || fp === 'fp_old_2'
                ? vExisting
                : vExcluded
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
      // 严证 getVectors 仅拉取 user_* 真值样本（fp_old_1/fp_old_2），严禁拉取 legacy_unknown/decision_auto
      const allRequestedFps = getVectors.mock.calls.flatMap(call => call[0] as string[])
      expect(allRequestedFps).toContain('fp_old_1')
      expect(allRequestedFps).toContain('fp_old_2')
      expect(allRequestedFps).not.toContain('fp_legacy_unknown')
      expect(allRequestedFps).not.toContain('fp_auto_pred')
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

      const cosineSpy = vi.spyOn(PathCosineService.getInstance(), 'calculateFilePathsCosine')

      // 首次 classic_light (384d)
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(1)

      // 同档位再次调用：命中文件 LRU，不再调 getVectors，且仍完整携带 FileMetaItem (AC-8)
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(1)
      const secondCallReq = cosineSpy.mock.calls[1]?.[0]
      expect(secondCallReq?.injectedFileMeta?.[1]).toMatchObject({
        rawName: 'a.pdf',
        smartName: '测试报告',
        fileGroup: 'document',
        extension: '.pdf'
      })

      // 切换 gemma_unified (512d)：必须重新拉取 512d 向量，绝不命中 384d 旧缓存
      currentProfile = 'gemma_unified'
      await orchestrator.execute({ fileIds: [1], paths: ['文档'] })
      expect(getVectors).toHaveBeenCalledTimes(2)
      cosineSpy.mockRestore()
    })

    it('Ticket 05: 目录嵌入超过 64 条按 64 分批并应用动态超时，失败批次显式 logger.warn 上报', async () => {
      db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name) VALUES (1, ?, 1, ?, ?)'
      ).run('fp_batch', '/ws/a.pdf', 'a.pdf')
      db.prepare(
        'INSERT INTO files (file_fingerprint, extension, file_group, smart_name) VALUES (?, ?, ?, ?)'
      ).run('fp_batch', '.pdf', 'document', '批量测试文档')

      const warnSpy = vi.spyOn(logger, 'warn')
      const batchCalls: Array<{ count: number; timeoutMs: number }> = []
      const batchEmbedText = vi.fn(async (texts: string[], opts: any) => {
        batchCalls.push({ count: texts.length, timeoutMs: opts.timeoutMs })
        if (batchCalls.length === 2) {
          throw new Error('simulated timeout on second batch')
        }
        return {
          vectors: texts.map(() => new Array(384).fill(1 / Math.sqrt(384))),
          count: texts.length,
          dim: 384,
          profile: 'classic_light',
          durationMs: 1
        }
      })
      const getVectors = vi.fn(async () => ({
        vectors: [
          {
            fileFingerprint: 'fp_batch',
            encoderId: 1,
            vector: new Array(384).fill(1 / Math.sqrt(384))
          }
        ]
      }))

      const orchestrator = new OrganizeVectorMatchOrchestrator({
        getDb: () => db,
        getConfig: () =>
          ({
            getValue: (k: string) => (k === 'AI_EMBEDDING_PROFILE' ? 'classic_light' : 'zh-CN')
          }) as any,
        getOmniService: () => ({ batchEmbedText }) as any,
        getOmniClient: () => ({ getVectors }) as any
      })

      const paths = Array.from({ length: 70 }, (_, i) => `分类目录/子目录_${i + 1}`)
      const res = await orchestrator.execute({ fileIds: [1], paths })

      // 70 条目录按 64 + 6 分两批，动态超时分别为 max(8000, 64*300)=19200 与 max(8000, 6*300)=8000
      expect(batchCalls).toEqual([
        { count: 64, timeoutMs: 19200 },
        { count: 6, timeoutMs: 8000 }
      ])
      expect(res.diagnostics?.vectorHitPaths).toBe(64)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('目录路径批量嵌入失败')
      )
      warnSpy.mockRestore()
    })

    it('Ticket 05: 文件侧批量 JIT 超过 64 条按 64 分批并应用动态超时，失败批次显式 logger.warn 上报', async () => {
      const insWf = db.prepare(
        'INSERT INTO workspace_files (id, file_fingerprint, workspace_id, path, name) VALUES (?, ?, 1, ?, ?)'
      )
      const insF = db.prepare(
        'INSERT INTO files (file_fingerprint, extension, file_group, smart_name, canonical_text) VALUES (?, ?, ?, ?, ?)'
      )
      const fileIds: number[] = []
      for (let i = 1; i <= 70; i++) {
        fileIds.push(i)
        insWf.run(i, `fp_jit_${i}`, `/ws/doc_${i}.pdf`, `doc_${i}.pdf`)
        insF.run(`fp_jit_${i}`, '.pdf', 'document', `文档_${i}`, `语义文本_${i}`)
      }

      const warnSpy = vi.spyOn(logger, 'warn')
      const batchCalls: Array<{ count: number; timeoutMs: number }> = []
      const batchEmbedText = vi.fn(async (texts: string[], opts: any) => {
        batchCalls.push({ count: texts.length, timeoutMs: opts.timeoutMs })
        if (batchCalls.length === 2) {
          throw new Error('simulated jit timeout')
        }
        return {
          vectors: texts.map(() => new Array(384).fill(1 / Math.sqrt(384))),
          count: texts.length,
          dim: 384,
          profile: 'classic_light',
          durationMs: 1
        }
      })

      const service = new FileSemanticRepresentationService({
        db,
        omniClient: { getVectors: vi.fn(async () => ({ vectors: [] })) } as any,
        omniService: { batchEmbedText } as any,
        configOrchestrator: {
          getInstance: () => ({
            getValue: (k: string) => (k === 'AI_EMBEDDING_PROFILE' ? 'classic_light' : 'zh-CN')
          })
        } as any
      })

      const evidences = await service.getSemanticEvidences(fileIds, {
        requireVector: true,
        readOnly: true
      })

      expect(batchCalls).toEqual([
        { count: 64, timeoutMs: 19200 },
        { count: 6, timeoutMs: 8000 }
      ])
      const withVecCount = evidences.filter(
        e => Array.isArray(e.vector) && e.vector.length === 384
      ).length
      expect(withVecCount).toBe(64)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('批量内存 JIT 编码失败')
      )
      warnSpy.mockRestore()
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

    it('#162 Pivot-Option A: 预置模板目录受控概念码经 tag_aliases 按当前语言物化并注入目录 Prompt', async () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tag_aliases (
          tag_code TEXT NOT NULL,
          locale TEXT NOT NULL,
          lemma TEXT NOT NULL
        );
      `)
      // 模拟 en-US 与 zh-CN 下的受控词形（以「系统小工具」挂载的系统维护/数据加解密与安全运算为例）
      const { concept } = await import('@firefly/shared')
      db.prepare('INSERT INTO tag_aliases (tag_code, locale, lemma) VALUES (?, ?, ?)').run(
        concept('系统维护'),
        'zh-CN',
        '系统维护与清理'
      )
      db.prepare('INSERT INTO tag_aliases (tag_code, locale, lemma) VALUES (?, ?, ?)').run(
        concept('数据加解密与安全运算'),
        'zh-CN',
        '安全防护工具'
      )
      db.prepare('INSERT INTO tag_aliases (tag_code, locale, lemma) VALUES (?, ?, ?)').run(
        concept('系统维护'),
        'en-US',
        'System Maintenance'
      )

      const capturedPrompts: string[] = []
      const orchestrator = new OrganizeVectorMatchOrchestrator({
        getDb: () => db,
        getConfig: () =>
          ({
            getValue: (k: string) =>
              k === 'AI_EMBEDDING_PROFILE'
                ? 'classic_light'
                : k === 'APP_LANGUAGE'
                  ? 'zh-CN'
                  : undefined
          }) as any,
        getOmniService: () =>
          ({
            batchEmbedText: vi.fn(async (texts: string[], opts: any) => {
              capturedPrompts.push(...texts)
              return {
                vectors: texts.map(() => new Array(opts.dim).fill(1 / Math.sqrt(opts.dim))),
                count: texts.length,
                dim: opts.dim,
                profile: opts.profile,
                durationMs: 1
              }
            })
          }) as any,
        getOmniClient: () => ({ getVectors: vi.fn(async () => ({ vectors: [] })) }) as any
      })

      // 1. 验证 materializePresetTemplateKeywords 在 zh-CN 与 en-US 均生效且保留调用方关键词
      const zhMap = orchestrator.materializePresetTemplateKeywords(
        db,
        'zh-CN',
        ['01-常用软件快捷方式/系统小工具'],
        { '01-常用软件快捷方式/系统小工具': ['火绒安全'] }
      )
      expect(zhMap['01-常用软件快捷方式/系统小工具']).toContain('火绒安全')
      expect(zhMap['01-常用软件快捷方式/系统小工具']).toContain('系统维护与清理')
      expect(zhMap['01-常用软件快捷方式/系统小工具']).toContain('安全防护工具')

      const enMap = orchestrator.materializePresetTemplateKeywords(db, 'en-US', [
        '01-常用软件快捷方式/系统小工具'
      ])
      expect(enMap['01-常用软件快捷方式/系统小工具']).toContain('System Maintenance')

      // 2. 验证 execute() 中 buildDirectoryPrompt 与 Stage 4 calculateFilePathsCosine 均接收到物化后的关键词
      const cosineSpy = vi.spyOn(PathCosineService.getInstance(), 'calculateFilePathsCosine')
      await orchestrator.execute({
        fileIds: [],
        paths: ['01-常用软件快捷方式/系统小工具']
      })
      expect(capturedPrompts.length).toBe(1)
      expect(capturedPrompts[0]).toContain('系统小工具')
      expect(capturedPrompts[0]).toContain('系统维护与清理')
      expect(capturedPrompts[0]).toContain('安全防护工具')

      expect(cosineSpy).toHaveBeenCalledTimes(1)
      const cosineArg = cosineSpy.mock.calls[0]?.[0]
      expect(cosineArg?.templateKeywordsMap?.['01-常用软件快捷方式/系统小工具']).toContain(
        '系统维护与清理'
      )
      expect(cosineArg?.templateKeywordsMap?.['01-常用软件快捷方式/系统小工具']).toContain(
        '安全防护工具'
      )
      cosineSpy.mockRestore()
    })
  })
})
