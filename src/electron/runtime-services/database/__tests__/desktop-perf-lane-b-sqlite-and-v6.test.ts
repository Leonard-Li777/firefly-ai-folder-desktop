import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('../../analysis-queue-service', () => ({
  analysisQueueService: {
    getQueueStatus: vi.fn(),
    getProgress: vi.fn()
  }
}))

vi.mock('../../../main/state', () => ({
  organizeRealDirectoryService: {},
  virtualDirectoryService: {}
}))

import Database from 'better-sqlite3'
import { logger, ensureTagPath } from '@firefly/shared'
import {
  GENESIS_V1_SCHEMA,
  migrations,
  V6_WORKSPACE_FILES_REDUNDANT_INDEX_CLEANUP_VERSION
} from '../database'
import { FileDao } from '../dao'
import { FtsProjectionService } from '../fts-projection'
import { escapeLikePattern, SQLITE_IN_CHUNK_SIZE } from '../dao/file-dao/shared'
import { DatabaseService } from '../database-service'
import { deleteTagGlobally } from '../database-service/query-proxy-tag-batch'
import { compressText } from '../../../utils/text-compressor'
import {
  getTargetFilesFromDb,
  loadDuplicateContentsBatch,
  loadDuplicateExifMetadataBatch
} from '../../filesystem/duplicate-detection/duplicate-db-repository'
import { handleFileAndOrganizeRoute } from '../../ai-skill-api-file-routes'

function createFreshGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:/ws', 'ws')`).run()
  db.prepare(
    `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:/ws', 'ws')`
  ).run()
  return db
}

function seedFile(
  db: Database.Database,
  opts: {
    fp: string
    path: string
    name: string
    size?: number
    description?: string
    content?: string
    exif?: Record<string, any>
    thumbnailPath?: string | null
    isAnalyzed?: number
    pinyinState?: number
    analysisStats?: string | null
  }
): number {
  const now = Date.now()
  db.prepare(
    `INSERT INTO files (
      file_fingerprint, size, extension, file_group, description,
      smart_name, pinyin_state, created_at, modified_at
    ) VALUES (?, ?, '.txt', 'document', ?, ?, ?, ?, ?)`
  ).run(
    opts.fp,
    opts.size ?? 1024,
    opts.description ?? `desc-${opts.name}`,
    opts.name,
    opts.pinyinState ?? 1,
    now,
    now
  )

  const compressedContent = opts.content !== undefined ? compressText(opts.content) : null
  const compressedExif = opts.exif !== undefined ? compressText(JSON.stringify(opts.exif)) : null
  db.prepare(
    `INSERT INTO file_contents (file_fingerprint, content, exif, analysis_stats, meta)
     VALUES (?, ?, ?, ?, '{}')`
  ).run(opts.fp, compressedContent, compressedExif, opts.analysisStats ?? null)

  const info = db
    .prepare(
      `INSERT INTO workspace_files (
        file_fingerprint, workspace_id, directory_id, path, name,
        is_analyzed, thumbnail_path, mtime_ms, is_ignored, status
      ) VALUES (?, 1, 1, ?, ?, ?, ?, ?, 0, 'normal')`
    )
    .run(opts.fp, opts.path, opts.name, opts.isAnalyzed ?? 1, opts.thumbnailPath ?? null, now)
  return Number(info.lastInsertRowid)
}

describe('Lane-B: Ticket 03 & Ticket 04 综合门禁测试', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createFreshGenesisDb()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    db.close()
  })

  describe('Ticket 03: IN 分片、三字符 ESCAPE 与按需 BLOB 加载', () => {
    it('escapeLikePattern 正确转义 |、%、_ 且 getTargetFilesFromDb 支持 1500 个 ID 零报错与混合特殊字符目录', async () => {
      expect(escapeLikePattern('a|b%c_d')).toBe('a||b|%c|_d')

      const { databaseService } = await import('../database-service')
      vi.spyOn(databaseService, 'ensureInitialized').mockResolvedValue(undefined)
      const prevDb = (databaseService as any)._db
      ;(databaseService as any)._db = db

      try {
        const specialDir = 'D:/ws/100%_a|b_dir'
        const otherDir = 'D:/ws/100X_a|b_dir'
        const idSpecial = seedFile(db, {
          fp: 'fp-special',
          path: `${specialDir}/hit.txt`,
          name: 'hit.txt',
          content: 'HUGE_BODY_SHOULD_NOT_BE_READ'
        })
        seedFile(db, {
          fp: 'fp-other',
          path: `${otherDir}/miss.txt`,
          name: 'miss.txt',
          content: 'OTHER_BODY'
        })

        // 精确匹配含 | % _ 的目录前缀（不会误匹配 100X_a|b_dir）
        const dirRows = await getTargetFilesFromDb({ workspaceDirectoryPath: specialDir })
        expect(dirRows).toHaveLength(1)
        expect(dirRows[0].id).toBe(idSpecial)
        expect(dirRows[0].contentText).toBeUndefined()

        // 1,500 个 ID 超过 SQLite 999 参数上限，经 450 分片零报错
        const ids: number[] = []
        for (let i = 0; i < 1500; i++) {
          ids.push(
            seedFile(db, {
              fp: `fp-bulk-${i}`,
              path: `D:/ws/bulk_${i}.txt`,
              name: `bulk_${i}.txt`,
              content: i === 0 ? 'FIRST_BODY' : undefined
            })
          )
        }
        expect(ids.length).toBe(1500)
        expect(SQLITE_IN_CHUNK_SIZE).toBe(450)

        const bulkRows = await getTargetFilesFromDb({ fileIds: ids })
        expect(bulkRows).toHaveLength(1500)
        expect(bulkRows.every(r => r.contentText === undefined)).toBe(true)
      } finally {
        ;(databaseService as any)._db = prevDb
      }
    })

    it('loadDuplicateContentsBatch 30 条微批按需解压 content，loadDuplicateExifMetadataBatch 按需补齐 resolution', async () => {
      const { databaseService } = await import('../database-service')
      vi.spyOn(databaseService, 'ensureInitialized').mockResolvedValue(undefined)
      const prevDb = (databaseService as any)._db
      ;(databaseService as any)._db = db

      try {
        const fps: string[] = []
        for (let i = 0; i < 65; i++) {
          const fp = `fp-dup-${i}`
          fps.push(fp)
          seedFile(db, {
            fp,
            path: `D:/ws/dup_${i}.jpg`,
            name: `dup_${i}.jpg`,
            content: `body-text-${i}`,
            exif: { resolution: { width: 1920 + i, height: 1080 }, duration: 10 + i }
          })
        }

        const contentMap = await loadDuplicateContentsBatch(fps)
        expect(contentMap.size).toBe(65)
        expect(contentMap.get('fp-dup-0')).toBe('body-text-0')
        expect(contentMap.get('fp-dup-64')).toBe('body-text-64')

        const exifMap = await loadDuplicateExifMetadataBatch(fps)
        expect(exifMap.size).toBe(65)
        expect(exifMap.get('fp-dup-0')).toEqual({
          resolution: { width: 1920, height: 1080 },
          duration: 10
        })
        expect(exifMap.get('fp-dup-64')).toEqual({
          resolution: { width: 1984, height: 1080 },
          duration: 74
        })
      } finally {
        ;(databaseService as any)._db = prevDb
      }
    })
  })

  describe('Ticket 03: FILE_HOT_COLUMNS、FTS 外置 JOIN、无静默截断与 400 门禁', () => {
    it('getAllFiles 默认 0 BLOB 读取且无静默截断，includeContent:true 按需解压正文', async () => {
      const dao = new FileDao(db)
      for (let i = 0; i < 5; i++) {
        seedFile(db, {
          fp: `fp-all-${i}`,
          path: `D:/ws/all_${i}.txt`,
          name: `all_${i}.txt`,
          content: `secret-content-${i}`,
          thumbnailPath: `D:/thumb/${i}.webp`
        })
      }

      const prepareSpy = vi.spyOn(db, 'prepare')
      const lightRows = await dao.getAllFiles()
      expect(lightRows).toHaveLength(5)
      expect(lightRows.every(r => r.content === undefined)).toBe(true)
      expect(lightRows[0].thumbnailPath).toBe('D:/thumb/0.webp')
      const defaultSqls = prepareSpy.mock.calls.map(c => String(c[0]))
      expect(defaultSqls.some(sql => /\bfc\.content\b/i.test(sql))).toBe(false)

      const fullRows = await dao.getAllFiles(undefined, undefined, { includeContent: true })
      expect(fullRows).toHaveLength(5)
      expect(fullRows.find(r => r.name === 'all_0.txt')?.content).toBe('secret-content-0')
    })

    it('searchFilesFTS 短词 (<3 字符) 前缀优先 + 包含兜底去重，且返回完整热字段', async () => {
      const dao = new FileDao(db)
      seedFile(db, {
        fp: 'fp-fts-1',
        path: 'D:/ws/ab_prefix.txt',
        name: 'ab_prefix.txt',
        thumbnailPath: 'D:/thumb/ab.webp'
      })
      seedFile(db, {
        fp: 'fp-fts-2',
        path: 'D:/ws/zz_ab_mid.txt',
        name: 'zz_ab_mid.txt',
        thumbnailPath: 'D:/thumb/mid.webp'
      })

      const hits = await dao.searchFilesFTS('ab', 1)
      expect(hits).toHaveLength(2)
      // 前缀命中排在包含命中之前
      expect(hits[0].name).toBe('ab_prefix.txt')
      expect(hits[0].thumbnail_path).toBe('D:/thumb/ab.webp')
      expect(hits[0].file_fingerprint).toBe('fp-fts-1')
      expect(hits[1].name).toBe('zz_ab_mid.txt')
    })

    it('getAnalyzedFilesByWorkspace 在 50 文件 × 5 标签下为 O(1) 查询次数（消除 N+1）', async () => {
      const dao = new FileDao(db)
      const now = Date.now()
      for (let t = 0; t < 5; t++) {
        const code = `custom.tag_${t}`
        db.prepare(
          `INSERT OR IGNORE INTO file_tags_private (code, name, parent_codes, source) VALUES (?, ?, '["builtin.content_tags"]', 'ai')`
        ).run(code, `标签${t}`)
      }
      for (let i = 0; i < 50; i++) {
        const fp = `fp-an-${i}`
        seedFile(db, {
          fp,
          path: `D:/ws/an_${i}.txt`,
          name: `an_${i}.txt`,
          isAnalyzed: 1
        })
        for (let t = 0; t < 5; t++) {
          const code = `custom.tag_${t}`
          const pathId = ensureTagPath(db, `/builtin.content_tags/${code}`, code)
          db.prepare(
            `INSERT INTO file_tag_relations
              (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at)
             VALUES (?, ?, 'builtin.content_tags', ?, 'ai', 0.9, 'ai', 0, ?, ?)`
          ).run(fp, code, pathId, now, now)
        }
      }

      const prepareSpy = vi.spyOn(db, 'prepare')
      const rows = await dao.getAnalyzedFilesByWorkspace(1)
      expect(rows).toHaveLength(50)
      expect(rows[0].tags.length).toBeGreaterThanOrEqual(5)
      // 消除 N+1 后 50 文件只需极少量固定查询（绝非 50+ 次）
      expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(12)
    })

    it('getCompressedBodySizes 与 readCompressedBodyRows 支持 1500 个指纹分片零报错，getPagedFileAnalysisData 默认 limit=20 且按 fields 跳过 content', async () => {
      const service = Object.create(DatabaseService.prototype) as any
      service._db = db
      service.fileDao = new FileDao(db)
      service.isInitialized = true

      const fps: string[] = []
      for (let i = 0; i < 1500; i++) {
        const fp = `fp-cbody-${i}`
        fps.push(fp)
        seedFile(db, {
          fp,
          path: `D:/ws/cb_${i}.txt`,
          name: `cb_${i}.txt`,
          content: i < 25 || i >= 1490 ? `content-${i}` : undefined
        })
      }

      const sizes = service.getCompressedBodySizes(fps)
      expect(sizes.length).toBe(1500)
      const bodyRows = service.readCompressedBodyRows(fps)
      expect(bodyRows.length).toBe(1500)

      const defaultPage = await service.getPagedFileAnalysisData()
      expect(defaultPage.length).toBe(20)

      const lightPage = await service.getPagedFileAnalysisData(5, 0, ['name', 'description'])
      expect(lightPage.length).toBe(5)
      expect(lightPage.every((r: any) => r.content === undefined)).toBe(true)

      const contentPage = await service.getPagedFileAnalysisData(5, 0, ['name', 'content'])
      expect(contentPage.length).toBe(5)
      expect(
        contentPage.some((r: any) => typeof r.content === 'string' && r.content.length > 0)
      ).toBe(true)
    })

    it('ai-skill-api GET /api/files/analysis-data 请求 content 且 limit > 50 时返回 400 INVALID_ARGUMENT，不请求 content 时放行', async () => {
      const sendStructuredError = vi.fn()
      const sendSuccess = vi.fn()
      const fakeHost: any = {
        sendStructuredError,
        sendSuccess,
        readBody: vi.fn()
      }
      const fakeReq: any = {}
      const fakeRes: any = {}

      const handled400 = await handleFileAndOrganizeRoute(
        fakeHost,
        'GET',
        '/api/files/analysis-data',
        { limit: '51', fields: 'name,content' },
        fakeReq,
        fakeRes,
        () => {}
      )
      expect(handled400).toBe(true)
      expect(sendStructuredError).toHaveBeenCalledWith(
        fakeRes,
        400,
        expect.objectContaining({ error: 'INVALID_ARGUMENT' })
      )

      // 负值 limit=-1 亦拦截返回 400（防透传 SQLite LIMIT -1 变成全表扫描）
      sendStructuredError.mockClear()
      const handledNeg = await handleFileAndOrganizeRoute(
        fakeHost,
        'GET',
        '/api/files/analysis-data',
        { limit: '-1', fields: 'name,description' },
        fakeReq,
        fakeRes,
        () => {}
      )
      expect(handledNeg).toBe(true)
      expect(sendStructuredError).toHaveBeenCalledWith(
        fakeRes,
        400,
        expect.objectContaining({ error: 'INVALID_ARGUMENT' })
      )

      // 显式排除 content 时 limit=51 放行（mock databaseService 返回空数组）
      const { databaseService } = await import('../database-service')
      const pagedSpy = vi.spyOn(databaseService, 'getPagedFileAnalysisData').mockResolvedValue([])
      const handled200 = await handleFileAndOrganizeRoute(
        fakeHost,
        'GET',
        '/api/files/analysis-data',
        { limit: '51', fields: 'name,description' },
        fakeReq,
        fakeRes,
        () => {}
      )
      expect(handled200).toBe(true)
      expect(pagedSpy).toHaveBeenCalledWith(51, 0, ['name', 'description'])
      expect(sendSuccess).toHaveBeenCalledWith(fakeRes, [])
    })
  })

  describe('Ticket 03: deleteTagGlobally UNION 走主键索引 & updateAnalysisStage JSON UPSERT', () => {
    it('deleteTagGlobally UNION 左分支走 file_tags_private 主键范围扫描并正确删除两类私有标签', async () => {
      db.prepare(
        `INSERT INTO file_tags_private (code, name, parent_codes, source) VALUES
          ('user.alpha', 'AlphaTag', '[]', 'user'),
          ('custom.beta', 'AlphaTag', '["user"]', 'user')`
      ).run()

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT code FROM file_tags_private
           WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND code >= ? AND code < ?
           UNION
           SELECT code FROM file_tags_private
           WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))
             AND EXISTS (SELECT 1 FROM json_each(parent_codes) WHERE value = ?)`
        )
        .all('AlphaTag', 'user.', 'user/', 'AlphaTag', 'user') as Array<{ detail: string }>

      const details = plan.map(p => p.detail)
      expect(
        details.some(d =>
          /SEARCH file_tags_private USING.*(PRIMARY KEY|sqlite_autoindex_file_tags_private_1)/i.test(
            d
          )
        )
      ).toBe(true)

      const fakeHost: any = {
        db,
        clearDimensionsCache: vi.fn(),
        resolveDimensionCode: (id: number | string) => String(id)
      }
      const deleted = await deleteTagGlobally(fakeHost, 'user', 'AlphaTag')
      expect(deleted).toBe(true)

      const remaining = db
        .prepare(`SELECT code FROM file_tags_private WHERE LOWER(TRIM(name)) = 'alphatag'`)
        .all()
      expect(remaining).toHaveLength(0)
    })

    it('updateAnalysisStage & updateAnalysisStageAndQuality 在 SQLite >= 3.43 下覆盖 NULL、合法 JSON 与损坏 JSON 兜底', async () => {
      const versionRow = db.prepare(`SELECT sqlite_version() AS v`).get() as { v: string }
      const [major, minor] = versionRow.v.split('.').map(Number)
      expect(major > 3 || (major === 3 && minor >= 43)).toBe(true)

      const dao = new FileDao(db)
      seedFile(db, {
        fp: 'fp-json-null',
        path: 'D:/ws/jn.txt',
        name: 'jn.txt',
        analysisStats: null
      })
      seedFile(db, {
        fp: 'fp-json-valid',
        path: 'D:/ws/jv.txt',
        name: 'jv.txt',
        analysisStats: JSON.stringify({ keepMe: 42 })
      })
      seedFile(db, {
        fp: 'fp-json-corrupt',
        path: 'D:/ws/jc.txt',
        name: 'jc.txt',
        analysisStats: 'not-valid-json'
      })
      seedFile(db, {
        fp: 'fp-json-array',
        path: 'D:/ws/ja.txt',
        name: 'ja.txt',
        analysisStats: '[1,2,3]'
      })

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      await dao.updateAnalysisStage('fp-json-null', 2)
      const rNull = db
        .prepare(`SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?`)
        .get('fp-json-null') as { analysis_stats: string }
      expect(JSON.parse(rNull.analysis_stats).analysis_stage).toBe(2)

      await dao.updateAnalysisStageAndQuality('fp-json-valid', 3, {
        qualityScore: 88,
        qualityConfidence: 0.92
      })
      const rValid = db
        .prepare(
          `SELECT analysis_stats, quality_score FROM file_contents WHERE file_fingerprint = ?`
        )
        .get('fp-json-valid') as { analysis_stats: string; quality_score: number }
      const parsedValid = JSON.parse(rValid.analysis_stats)
      expect(parsedValid.keepMe).toBe(42)
      expect(parsedValid.analysis_stage).toBe(3)
      expect(rValid.quality_score).toBe(88)

      await dao.updateAnalysisStage('fp-json-corrupt', 2)
      const rCorrupt = db
        .prepare(`SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?`)
        .get('fp-json-corrupt') as { analysis_stats: string }
      expect(JSON.parse(rCorrupt.analysis_stats).analysis_stage).toBe(2)

      await dao.updateAnalysisStageAndQuality('fp-json-array', 3, {
        qualityScore: 70,
        qualityConfidence: 0.8
      })
      const rArray = db
        .prepare(
          `SELECT analysis_stats, quality_score FROM file_contents WHERE file_fingerprint = ?`
        )
        .get('fp-json-array') as { analysis_stats: string; quality_score: number }
      expect(JSON.parse(rArray.analysis_stats).analysis_stage).toBe(3)
      expect(rArray.quality_score).toBe(70)

      expect(warnSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe('Ticket 04: FTS 语句缓存、单层事务批量投影、O(1) 积压探测与增量 merge', () => {
    it('syncFTSTagsBatch 复用 PreparedStatement 且仅外层单事务（0 嵌套 SAVEPOINT）', () => {
      const dao = new FileDao(db)
      const fps: string[] = []
      for (let i = 0; i < 20; i++) {
        const fp = `fp-fts-batch-${i}`
        fps.push(fp)
        seedFile(db, {
          fp,
          path: `D:/ws/batch_${i}.txt`,
          name: `测试文档_${i}.txt`,
          pinyinState: 0
        })
      }

      // 首次预热一次以排除冷启动初次 prepare，再测第二轮 20 条应 100% 命中缓存
      dao.syncFTSTagsBatch([fps[0]])

      const prepareSpy = vi.spyOn(db, 'prepare')
      const execSpy = vi.spyOn(db, 'exec')

      dao.syncFTSTagsBatch(fps)

      // 0 嵌套 SAVEPOINT（无内层 transaction）
      const savepointCalls = execSpy.mock.calls.filter(c => /SAVEPOINT/i.test(String(c[0])))
      expect(savepointCalls).toHaveLength(0)

      // fts-projection 内部语句全部命中 WeakMap 缓存，prepare 次数远小于 20
      const ftsPrepares = prepareSpy.mock.calls.filter(c =>
        /files_meta_fts|files_pinyin_fts|UPDATE files SET pinyin_state/i.test(String(c[0]))
      )
      expect(ftsPrepares.length).toBe(0)

      // 验证 files_pinyin_fts 已写入 20 条
      const pyCount = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM files_pinyin_fts`).get() as { cnt: number }
      ).cnt
      expect(pyCount).toBe(20)
    })

    it('hasPinyinBacklog O(1) 双探针与 optimizePinyinIndex 增量 merge(64)', () => {
      const dao = new FileDao(db)

      // 空表无积压
      expect(dao.hasPinyinBacklog()).toBe(false)

      // 插入 pinyin_state = 0 -> 探针 1 命中返回 true
      seedFile(db, {
        fp: 'fp-py-1',
        path: 'D:/ws/py1.txt',
        name: '拼音测试.txt',
        pinyinState: 0
      })
      expect(dao.hasPinyinBacklog()).toBe(true)

      // 投影完成后 -> 无积压返回 false
      dao.syncPinyinPendingBatch(10)
      expect(dao.hasPinyinBacklog()).toBe(false)

      // 模拟 files_pinyin_fts 被清空但 files.pinyin_state = 1 -> 探针 2 自愈返回 true
      db.exec(`DELETE FROM files_pinyin_fts`)
      expect(dao.hasPinyinBacklog()).toBe(true)

      // optimizePinyinIndex 必须走增量 merge(64) 而非阻塞性 optimize
      const prepareSpy = vi.spyOn(db, 'prepare')
      dao.optimizePinyinIndex()
      const calledSqls = prepareSpy.mock.calls.map(c => String(c[0]))
      expect(
        calledSqls.some(sql =>
          sql.includes(`INSERT INTO files_pinyin_fts(files_pinyin_fts, rank) VALUES('merge', 64)`)
        )
      ).toBe(true)
    })
  })

  describe('Ticket 04: v5 -> v6 幂等迁移与 8 条真实生产查询 EXPLAIN QUERY PLAN 门禁', () => {
    it('v5 -> v6 幂等迁移后 sqlite_master 索引集合与全新 GENESIS_V1_SCHEMA 100% 一致且保留 idx_workspace_files_workspace_id', () => {
      const v5Db = new Database(':memory:')
      v5Db.pragma('foreign_keys = ON')
      v5Db.exec(GENESIS_V1_SCHEMA)
      // 模拟存量 v5 库：补回 3 条将被 v6 清理的冗余索引
      v5Db.exec(`
        CREATE INDEX IF NOT EXISTS idx_workspace_files_dir_id ON workspace_files(directory_id);
        CREATE INDEX IF NOT EXISTS idx_workspace_files_fingerprint ON workspace_files(file_fingerprint);
        CREATE INDEX IF NOT EXISTS idx_wf_fp ON workspace_files(file_fingerprint) WHERE file_fingerprint IS NOT NULL;
      `)
      v5Db.pragma('user_version = 5')

      const v6Migration = migrations.find(
        m => m.version === V6_WORKSPACE_FILES_REDUNDANT_INDEX_CLEANUP_VERSION
      )
      expect(v6Migration).toBeDefined()

      // 执行两次验证幂等性
      v5Db.exec(v6Migration!.up)
      v5Db.exec(v6Migration!.up)

      const getWfIndexes = (targetDb: Database.Database) =>
        (
          targetDb
            .prepare(
              `SELECT name FROM sqlite_master
               WHERE type = 'index' AND tbl_name = 'workspace_files' AND sql IS NOT NULL
               ORDER BY name ASC`
            )
            .all() as Array<{ name: string }>
        ).map(r => r.name)

      const migratedIndexes = getWfIndexes(v5Db)
      const freshIndexes = getWfIndexes(db)

      expect(migratedIndexes).toEqual(freshIndexes)
      expect(migratedIndexes).toContain('idx_workspace_files_workspace_id')
      expect(migratedIndexes).not.toContain('idx_workspace_files_dir_id')
      expect(migratedIndexes).not.toContain('idx_workspace_files_fingerprint')
      expect(migratedIndexes).not.toContain('idx_wf_fp')

      v5Db.close()
    })

    it('真实夹具 EXPLAIN QUERY PLAN 门禁：8 条核心生产查询全部命中索引且 0 SCAN workspace_files', () => {
      // 插入多工作区 + 多目录真实分布夹具行并运行 ANALYZE，使查询规划器具备真实选择性统计
      db.prepare(
        `INSERT INTO workspaces (workspace_id, path, name) VALUES (2, 'D:/ws2', 'ws2')`
      ).run()
      for (let d = 2; d <= 10; d++) {
        db.prepare(
          `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (?, ?, ?, ?)`
        ).run(d, d <= 5 ? 1 : 2, `D:/ws/dir_${d}`, `dir_${d}`)
      }
      const now = Date.now()
      for (let i = 0; i < 200; i++) {
        const dirId = (i % 10) + 1
        const wsId = dirId <= 5 ? 1 : 2
        const fp = `fp-eqp-${i}`
        db.prepare(
          `INSERT INTO files (file_fingerprint, size, extension, file_group, description, smart_name, pinyin_state, created_at, modified_at)
           VALUES (?, 1024, '.mp4', 'video', 'desc', 'name', 1, ?, ?)`
        ).run(fp, now, now)
        db.prepare(`INSERT INTO file_contents (file_fingerprint, meta) VALUES (?, '{}')`).run(fp)
        db.prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, mtime_ms, is_ignored, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'normal')`
        ).run(fp, wsId, dirId, `D:/ws/dir_${dirId}/eqp_${i}.mp4`, `eqp_${i}.mp4`, i % 2, now - i)
      }
      db.exec('ANALYZE')

      const queries: Array<{ label: string; sql: string; params: any[] }> = [
        {
          label: 'file-crud.ts:436 directory_id COUNT',
          sql: 'SELECT COUNT(*) as count FROM workspace_files WHERE directory_id = ?',
          params: [1]
        },
        {
          label: 'file-crud.ts:440 directory_id + is_analyzed COUNT',
          sql: 'SELECT COUNT(*) as count FROM workspace_files WHERE directory_id = ? AND is_analyzed = 1',
          params: [1]
        },
        {
          label: 'workspace-dao.ts:280 directory_id SUM(is_analyzed)',
          sql: 'SELECT COUNT(*) as total, SUM(is_analyzed) as analyzed FROM workspace_files WHERE directory_id = ?',
          params: [1]
        },
        {
          label: 'file-query.ts:869 getFilesByParentPath',
          sql: `SELECT wf.id, wf.path, wf.name FROM workspace_files wf
                LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
                LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
                WHERE wf.directory_id = ? AND wf.workspace_id = ?
                ORDER BY wf.name ASC`,
          params: [1, 1]
        },
        {
          label: 'directory-context-anchor-service.ts:539 cold-start hints',
          sql: `SELECT wf.name
                FROM workspace_files wf
                JOIN workspace_directories wd ON wf.directory_id = wd.id
                WHERE wd.path = ? COLLATE NOCASE AND wf.is_ignored = 0
                ORDER BY wf.mtime_ms DESC, wf.id ASC
                LIMIT 12`,
          params: ['D:/ws']
        },
        {
          label: 'av-enhance-backfill.ts:238 workspace_id + id cursor',
          sql: `SELECT wf.id AS wf_id, wf.file_fingerprint AS file_fingerprint, fc.exif AS exif, fc.meta AS meta
                FROM workspace_files wf
                JOIN files f ON f.file_fingerprint = wf.file_fingerprint
                LEFT JOIN file_contents fc ON fc.file_fingerprint = f.file_fingerprint
                WHERE wf.workspace_id = ? AND wf.id > ? AND wf.file_fingerprint IS NOT NULL
                ORDER BY wf.id ASC LIMIT 200`,
          params: [1, 0]
        },
        {
          label: 'trg_wf_enqueue_orphan_gc NOT EXISTS probe',
          sql: 'SELECT 1 FROM workspace_files WHERE file_fingerprint = ? LIMIT 1',
          params: ['fp-eqp-0']
        },
        {
          label: 'file_fingerprint + is_analyzed lookup',
          sql: 'SELECT id FROM workspace_files WHERE file_fingerprint = ? AND is_analyzed = ?',
          params: ['fp-eqp-0', 1]
        }
      ]

      for (const q of queries) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as Array<{
          detail: string
        }>
        const joined = plan.map(p => p.detail).join(' | ')
        expect(joined, `${q.label} 出现全表扫描: ${joined}`).not.toMatch(
          /\bSCAN\s+(workspace_files|wf)\b/i
        )
        expect(joined, `${q.label} 未命中 workspace_files 索引: ${joined}`).toMatch(
          /SEARCH\s+(workspace_files|wf)\b.*USING\s+(COVERING\s+)?INDEX/i
        )
      }
    })
  })
})
