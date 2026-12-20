import { describe, it, expect, vi, afterEach } from 'vitest'
import Database from 'better-sqlite3'

const omniMocks = vi.hoisted(() => ({
  batchEmbedText: vi.fn(async () => [[0.1, 0.2, 0.3]]),
  getEmbeddingProfile: vi.fn(async () => 'classic_light'),
  searchVectors: vi.fn(async () => ({ matches: [], durationUs: 0, count: 0 })),
  matchPassages: vi.fn(async () => ({ matches: [], durationMs: 0 })),
  searchFastFs: vi.fn(async () => ({ items: [], count: 0, durationMs: 0 })),
  tokenizeText: vi.fn(async () => []),
  getClipTextHealth: vi.fn(async () => null),
  embedClipText: vi.fn()
}))

vi.mock('@/electron/runtime-services/system/omni-service', () => ({
  omniService: {
    batchEmbedText: omniMocks.batchEmbedText,
    getEmbeddingProfile: omniMocks.getEmbeddingProfile,
    isReady: () => true
  }
}))

vi.mock('@/electron/services/omni-client', async () => {
  const actual = await vi.importActual<typeof import('@/electron/services/omni-client')>(
    '@/electron/services/omni-client'
  )
  return {
    ...actual,
    omniClient: {
      searchVectors: omniMocks.searchVectors,
      matchPassages: omniMocks.matchPassages,
      searchFastFs: omniMocks.searchFastFs,
      tokenizeText: omniMocks.tokenizeText,
      getClipTextHealth: omniMocks.getClipTextHealth,
      embedClipText: omniMocks.embedClipText
    }
  }
})

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import {
  computeRealFilenameMatchScore,
  HYBRID_SEARCH_WEIGHTS_WITH_PINYIN,
  HybridSearchArbiter,
  weightedRrfScore
} from '../HybridSearchArbiter'
import { HybridSearchSession } from '../hybrid-search-session'

function createSearchDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT UNIQUE NOT NULL,
      smart_name TEXT,
      description TEXT,
      author TEXT,
      pinyin_state INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_fingerprint TEXT,
      workspace_id INTEGER DEFAULT 1,
      name TEXT,
      path TEXT,
      is_analyzed INTEGER DEFAULT 1,
      status INTEGER DEFAULT 1
    );

    CREATE TABLE tag_aliases (
      locale TEXT,
      tag_code TEXT,
      lemma TEXT
    );

    CREATE TABLE file_tags_private (
      code TEXT,
      name TEXT
    );

    CREATE TABLE file_tag_relations (
      file_fingerprint TEXT,
      tag_code TEXT,
      path_id INTEGER
    );

    CREATE TABLE tag_path_ancestors (
      path_id INTEGER,
      ancestor_code TEXT
    );

    CREATE VIRTUAL TABLE files_meta_fts USING fts5(
      file_fingerprint UNINDEXED,
      name,
      smart_name,
      description,
      author,
      tokenize='trigram'
    );

    CREATE VIRTUAL TABLE files_body_fts USING fts5(
      file_fingerprint UNINDEXED,
      content,
      multimodal_content,
      ocr,
      lrc,
      asr,
      tokenize='trigram'
    );

    CREATE VIRTUAL TABLE files_pinyin_fts USING fts5(
      file_fingerprint UNINDEXED,
      name_py,
      smart_name_py,
      description_py,
      tags_py,
      tokenize='trigram'
    );
  `)
  return db
}

describe('真实文件名高权重检索排序', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('computeRealFilenameMatchScore 按 全等 > 去扩展名主干 > 前缀 > 子串 分层打分', () => {
    expect(computeRealFilenameMatchScore('(8).mp4', '(8).mp4')).toBe(1.0)
    expect(computeRealFilenameMatchScore('(8).MP4', '(8).mp4')).toBe(1.0)
    expect(computeRealFilenameMatchScore('(8).mp4', '(8)')).toBe(0.85)
    expect(computeRealFilenameMatchScore('(8).mp4', '(8).')).toBe(0.6)
    expect(computeRealFilenameMatchScore('clip_(8).mp4', '(8).mp4')).toBe(0.45)
    // 单字符查询仅匹配全等或主干全等，避免泛匹配污染
    expect(computeRealFilenameMatchScore('8.mp4', '8')).toBe(0.85)
    expect(computeRealFilenameMatchScore('video_8.mp4', '8')).toBe(0)
    expect(computeRealFilenameMatchScore('other.mp4', '(8).mp4')).toBe(0)
    expect(computeRealFilenameMatchScore(undefined, '(8).mp4')).toBe(0)
  })

  it('weightedRrfScore：真实文件名精确命中稳超 FTS+向量+CLIP+智能名 四路叠加 Top-1', () => {
    const exactRealNameOnly = weightedRrfScore(
      { nameBoost: 1.0, realNameBoost: 1.0 },
      HYBRID_SEARCH_WEIGHTS_WITH_PINYIN
    )
    const competingMultiChannelTop1 = weightedRrfScore(
      { ftsRank: 1, vecRank: 1, vecScore: 1.0, clipRank: 1, nameBoost: 1.0 },
      HYBRID_SEARCH_WEIGHTS_WITH_PINYIN
    )
    expect(exactRealNameOnly).toBeGreaterThan(competingMultiChannelTop1)
  })

  it('全局搜索 "(8).mp4" 时：含括号标点不丢 FTS 命中，且真实文件名文件稳居第 1 位', async () => {
    const db = createSearchDb()
    try {
      // 文件 1：其他视频，智能名含 mp4 且向量分极高（0.95）
      db.prepare(
        `INSERT INTO files (id, file_fingerprint, smart_name, description) VALUES (?, ?, ?, ?)`
      ).run(1, 'fp_other_high_vec', '热门航拍素材_mp4高清版', '一段高清 mp4 航拍素材')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, name, path, is_analyzed) VALUES (?, 1, ?, ?, 1)`
      ).run('fp_other_high_vec', 'drone_4k.mp4', 'D:\\videos\\drone_4k.mp4')
      db.prepare(
        `INSERT INTO files_meta_fts (rowid, file_fingerprint, name, smart_name, description, author) VALUES (1, ?, ?, ?, ?, '')`
      ).run('fp_other_high_vec', 'drone_4k.mp4', '热门航拍素材_mp4高清版', '一段高清 mp4 航拍素材')

      // 文件 2：目标真实文件名 "(8).mp4"，智能名已被 AI 重命名为语义描述（不含 "(8).mp4"）
      db.prepare(
        `INSERT INTO files (id, file_fingerprint, smart_name, description) VALUES (?, ?, ?, ?)`
      ).run(2, 'fp_target_8', '海边日落慢动作片段', '海浪与晚霞')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, name, path, is_analyzed) VALUES (?, 1, ?, ?, 1)`
      ).run('fp_target_8', '(8).mp4', 'D:\\videos\\(8).mp4')
      db.prepare(
        `INSERT INTO files_meta_fts (rowid, file_fingerprint, name, smart_name, description, author) VALUES (2, ?, ?, ?, ?, '')`
      ).run('fp_target_8', '(8).mp4', '海边日落慢动作片段', '海浪与晚霞')

      // 文件 3：子串包含 "(8).mp4" 的更长文件名
      db.prepare(
        `INSERT INTO files (id, file_fingerprint, smart_name, description) VALUES (?, ?, ?, ?)`
      ).run(3, 'fp_sub_8', '剪辑导出备份', '导出文件')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, name, path, is_analyzed) VALUES (?, 1, ?, ?, 1)`
      ).run('fp_sub_8', 'final_cut_(8).mp4', 'D:\\videos\\final_cut_(8).mp4')
      db.prepare(
        `INSERT INTO files_meta_fts (rowid, file_fingerprint, name, smart_name, description, author) VALUES (3, ?, ?, ?, ?, '')`
      ).run('fp_sub_8', 'final_cut_(8).mp4', '剪辑导出备份', '导出文件')

      // 模拟 Omni 向量路把高分给 fp_other_high_vec，完全没召回 fp_target_8
      omniMocks.searchVectors.mockResolvedValue({
        matches: [{ id: 'fp_other_high_vec', score: 0.95 }],
        durationUs: 100,
        count: 1
      })

      const arbiter = new HybridSearchArbiter(db, { networkSignals: true })
      const pool = await arbiter.searchHybrid({
        keyword: '(8).mp4',
        whereClauses: ['wf.status = 1'],
        queryParams: []
      })

      expect(pool.candidates.length).toBeGreaterThanOrEqual(2)
      expect(pool.candidates[0].fileFingerprint).toBe('fp_target_8')
      expect(pool.candidates[0].realNameBoost).toBe(1.0)
      // 完整子串命中应高于仅靠向量命中的无关文件
      const subIdx = pool.candidates.findIndex(c => c.fileFingerprint === 'fp_sub_8')
      const otherIdx = pool.candidates.findIndex(c => c.fileFingerprint === 'fp_other_high_vec')
      expect(subIdx).toBeGreaterThan(0)
      if (otherIdx !== -1) {
        expect(subIdx).toBeLessThan(otherIdx)
      }
    } finally {
      db.close()
    }
  })

  it('同指纹多路径副本（backup.mp4 + (8).mp4）不因后行覆盖丢失真实文件名高权重', async () => {
    const db = createSearchDb()
    try {
      db.prepare(
        `INSERT INTO files (id, file_fingerprint, smart_name, description) VALUES (?, ?, ?, ?)`
      ).run(1, 'fp_dup', '家庭聚会视频', '周末聚餐')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, name, path, is_analyzed) VALUES (?, 1, ?, ?, 1)`
      ).run('fp_dup', '(8).mp4', 'D:\\videos\\(8).mp4')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, name, path, is_analyzed) VALUES (?, 1, ?, ?, 1)`
      ).run('fp_dup', 'backup_copy.mp4', 'D:\\backup\\backup_copy.mp4')

      const arbiter = new HybridSearchArbiter(db, { networkSignals: false })
      const pool = await arbiter.searchHybrid({
        keyword: '(8).mp4',
        whereClauses: ['wf.status = 1'],
        queryParams: []
      })

      expect(pool.candidates).toHaveLength(1)
      expect(pool.candidates[0].fileFingerprint).toBe('fp_dup')
      expect(pool.candidates[0].realNameBoost).toBe(1.0)
    } finally {
      db.close()
    }
  })

  it('未分析文件精确命中真实文件名 "(8).mp4" 时前置到非精确已分析候选之前', async () => {
    const session = new HybridSearchSession({
      searchHybrid: vi.fn().mockResolvedValue({
        candidates: [
          {
            fileFingerprint: 'fp_semantic_only',
            vecRank: 1,
            vecScore: 0.88,
            nameBoost: 0,
            realNameBoost: 0,
            score: 0.06,
            hasLiteral: false
          }
        ],
        unanalyzedHits: [],
        failures: { fts: false, vector: false, fs: false },
        total: 1
      }),
      fetchFieldCoverageRefs: () => ({
        analyzed: [],
        unanalyzed: [
          {
            kind: 'unanalyzed',
            path: 'D:\\videos\\(8).mp4.bak',
            name: '(8).mp4.bak'
          },
          {
            kind: 'unanalyzed',
            path: 'D:\\videos\\(8).mp4',
            name: '(8).mp4'
          }
        ]
      }),
      fetchRowsByFingerprints: fps =>
        fps.map(fp => ({
          file_fingerprint: fp,
          name: 'other.mp4',
          path: 'D:\\videos\\other.mp4'
        })),
      mapFilesToItems: rows =>
        rows.map(r => ({
          id: r.file_fingerprint,
          fileFingerprint: r.file_fingerprint,
          name: r.name,
          path: r.path,
          isAnalyzed: true
        })) as any,
      fetchContentsForSearch: () => new Map(),
      enrichSearchPage: async () => new Map(),
      synthesizeUnanalyzedItem: ref =>
        ({
          id: ref.path,
          name: ref.name,
          path: ref.path,
          isAnalyzed: false
        }) as any,
      fallbackPaged: vi.fn() as any
    })

    const res = await session.runPaged(
      { searchKeyword: '(8).mp4', page: 1, pageSize: 20 },
      '(8).mp4',
      { whereClauses: [], queryParams: [] }
    )
    expect(res.items.map(i => i.name)).toEqual(['(8).mp4', '(8).mp4.bak', 'other.mp4'])
  })
})
