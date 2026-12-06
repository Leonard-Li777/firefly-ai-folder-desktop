import '../../../../../../pro/tests/mocks/electron-mock'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { DIMENSION_CODES, SENTINEL_NAMES } from '@firefly/shared'
import { AISchemeGenerator } from '../AISchemeGenerator'
import { omniClient } from '../../../../services/omni-client'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'
import {
  saveCentroidsForVirtualDirectory,
  routeFileToAutoVirtualDirectories,
  cascadeRenameCentroidPath,
  cascadeDeleteCentroidPath
} from '@pro/smart-clustering/virtual-directory-centroid-service'
import {
  detectIncludeAttributeKeywords,
  getSmartClusterWorkspaceMutationEpoch,
  notifySmartClusterWorkspaceMutated
} from '@pro/smart-clustering/smart-clustering-orchestrator'

function createCentroidTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE virtual_directories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE virtual_directory_files (
      virtual_directory_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      file_fingerprint TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (virtual_directory_id, file_id, relative_path)
    ) WITHOUT ROWID;
    CREATE TABLE virtual_directory_centroids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      virtual_directory_id INTEGER NOT NULL,
      relative_path TEXT NOT NULL,
      embedding_profile TEXT NOT NULL,
      embedding_dim INTEGER NOT NULL,
      centroid_blob BLOB NOT NULL,
      intent_config_json TEXT,
      similarity_threshold REAL NOT NULL DEFAULT 0.68,
      auto_route_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(virtual_directory_id, relative_path),
      FOREIGN KEY (virtual_directory_id) REFERENCES virtual_directories(id) ON DELETE CASCADE
    );
  `)
  db.prepare('INSERT INTO virtual_directories (id, workspace_id, name) VALUES (10, 1, ?)').run(
    '智能聚类方案'
  )
  return db
}

function unitVec(axis: number, dim = 4): number[] {
  const v = new Array(dim).fill(0)
  v[axis % dim] = 1
  return v
}

describe('Smart Clustering V3 P2 (T9 / AC-9 质心固化与增量自动归档闭环)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createCentroidTestDb()
  })

  afterEach(() => {
    db.close()
  })

  it('AC-9: ready 与 visual_only 终态均触发路由（cos ≥ 0.68 入匹配目录，否则入未归类）', () => {
    const saved = saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 10,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      autoRouteEnabled: true,
      leafClusters: [
        { relativePath: '财务/发票', embeddings: [unitVec(0, 4)] },
        { relativePath: '旅行/风景', embeddings: [unitVec(1, 4)] },
        { relativePath: SENTINEL_NAMES.UNCLASSIFIED, embeddings: [unitVec(2, 4)] }
      ]
    })
    expect(saved).toBe(2)

    // 1. ready 终态命中「财务/发票」
    const readyRes = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 101,
      fileFingerprint: 'fp_101',
      canonicalVectorState: 'ready',
      fileEmbedding: [0.95, 0.1, 0, 0],
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    expect(readyRes).toHaveLength(1)
    expect(readyRes[0].routedPath).toBe('财务/发票')
    expect(readyRes[0].matchedBy).toBe('centroid')

    // 2. visual_only 终态（无字图片）同样触发并命中「旅行/风景」
    const visualRes = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 102,
      fileFingerprint: 'fp_102',
      canonicalVectorState: 'visual_only',
      fileEmbedding: [0.05, 0.98, 0, 0],
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    expect(visualRes).toHaveLength(1)
    expect(visualRes[0].routedPath).toBe('旅行/风景')

    // 3. 相似度 < 0.68 时落入 SENTINEL_NAMES.UNCLASSIFIED
    const lowRes = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 103,
      fileFingerprint: 'fp_103',
      canonicalVectorState: 'ready',
      fileEmbedding: [0, 0, 1, 0],
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    expect(lowRes).toHaveLength(1)
    expect(lowRes[0].routedPath).toBe(SENTINEL_NAMES.UNCLASSIFIED)
    expect(lowRes[0].matchedBy).toBe('unclassified')
  })

  it('AC-9: 文件重分析后同事务先删后写，virtual_directory_files 绝无双写', () => {
    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 10,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      autoRouteEnabled: true,
      leafClusters: [
        { relativePath: '财务', embeddings: [unitVec(0, 4)] },
        { relativePath: '设计', embeddings: [unitVec(1, 4)] }
      ]
    })

    routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 201,
      fileFingerprint: 'fp_201',
      canonicalVectorState: 'ready',
      fileEmbedding: unitVec(0, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    // 文件重分析后向量变化，再次路由至「设计」
    routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 201,
      fileFingerprint: 'fp_201',
      canonicalVectorState: 'ready',
      fileEmbedding: unitVec(1, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })

    const rows = db
      .prepare(
        'SELECT relative_path FROM virtual_directory_files WHERE virtual_directory_id = 10 AND file_id = 201'
      )
      .all() as Array<{ relative_path: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0].relative_path).toBe('设计/file_201')
  })

  it('AC-9: 子节点重命名与删除级联更新/清理质心，不再路由至幽灵路径；维度不匹配安全跳过零崩溃', () => {
    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 10,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      autoRouteEnabled: true,
      leafClusters: [
        { relativePath: '财务/发票', embeddings: [unitVec(0, 4)] },
        { relativePath: '旅行/风景', embeddings: [unitVec(1, 4)] }
      ]
    })

    // 1. 级联重命名「财务」->「账务」
    const renamed = cascadeRenameCentroidPath(db, 10, '财务', '账务')
    expect(renamed).toBe(1)

    const afterRename = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 301,
      fileFingerprint: 'fp_301',
      canonicalVectorState: 'ready',
      fileEmbedding: unitVec(0, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    expect(afterRename[0].routedPath).toBe('账务/发票')

    // 2. 级联删除「旅行」后，新文件不再路由到已删除幽灵路径
    const deleted = cascadeDeleteCentroidPath(db, 10, '旅行')
    expect(deleted).toBe(1)

    const afterDelete = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 302,
      fileFingerprint: 'fp_302',
      canonicalVectorState: 'visual_only',
      fileEmbedding: unitVec(1, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })
    expect(afterDelete[0].routedPath).toBe(SENTINEL_NAMES.UNCLASSIFIED)

    // 3. 切换嵌入档位/维度不匹配时安全跳过，零崩溃且不写入错误映射
    const mismatchRes = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 303,
      fileFingerprint: 'fp_303',
      canonicalVectorState: 'ready',
      fileEmbedding: unitVec(0, 8),
      embeddingProfile: 'classic_light',
      embeddingDim: 8
    })
    expect(mismatchRes).toEqual([])
  })

  it('V3 §5.3 + SQL LIKE 转义：显式轴优先路由与含 _/% 目录名级联隔离', () => {
    db.exec(`
      INSERT INTO virtual_directories (id, workspace_id, name) VALUES (20, 1, '轴测试'), (21, 1, '转义测试');
    `)
    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 20,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      intentConfig: { axes: ['year'] },
      autoRouteEnabled: true,
      leafClusters: [
        { relativePath: '2025年', embeddings: [unitVec(0, 4)] },
        { relativePath: '2024年', embeddings: [unitVec(1, 4)] }
      ]
    })

    // 即使向量更接近 2024年，显式轴仍优先按文件年份 2025年 路由
    const axisRes = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 401,
      fileFingerprint: 'fp_401',
      canonicalVectorState: 'ready',
      fileEmbedding: unitVec(1, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      fileRecord: {
        id: 401,
        fileFingerprint: 'fp_401',
        name: '预算.xlsx',
        rawName: '预算.xlsx',
        path: '/docs/预算.xlsx',
        createdAt: '2025-06-15T10:00:00Z'
      }
    })
    expect(axisRes).toHaveLength(1)
    expect(axisRes[0].routedPath).toBe('2025年')
    expect(axisRes[0].matchedBy).toBe('explicit_axis')

    // 目录名含通配符 _ / % 时，级联重命名/删除不得误伤兄弟目录
    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 21,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      autoRouteEnabled: true,
      leafClusters: [
        { relativePath: 'proj_1/a', embeddings: [unitVec(0, 4)] },
        { relativePath: 'projX1/a', embeddings: [unitVec(1, 4)] }
      ]
    })
    const renamed = cascadeRenameCentroidPath(db, 21, 'proj_1', 'proj_new')
    expect(renamed).toBe(1)
    const remaining = db
      .prepare('SELECT relative_path FROM virtual_directory_centroids WHERE virtual_directory_id = 21 ORDER BY relative_path')
      .all() as Array<{ relative_path: string }>
    expect(remaining.map(r => r.relative_path)).toEqual(['projX1/a', 'proj_new/a'])
  })

  it('V3 §3.1 + §3.2：detectIncludeAttributeKeywords 防误触门禁与全局变更版本号递增', () => {
    expect(detectIncludeAttributeKeywords('黑白照片')).toBe(false)
    expect(detectIncludeAttributeKeywords('高清风景壁纸')).toBe(false)
    expect(detectIncludeAttributeKeywords('按颜色整理照片')).toBe(true)
    expect(detectIncludeAttributeKeywords('按画质分类')).toBe(true)

    const before = getSmartClusterWorkspaceMutationEpoch()
    notifySmartClusterWorkspaceMutated()
    expect(getSmartClusterWorkspaceMutationEpoch()).toBe(before + 1)
  })

  it('V3 §5.3 / T9：saveFromPlan 透传 intentConfig 落盘 intent_config_json 且 UI→IPC 链路不断链', async () => {
    db.exec(`
      INSERT INTO virtual_directories (id, workspace_id, name) VALUES (30, 1, '按年份自动归档');
    `)
    const spyVec = vi.spyOn(omniClient, 'getVectors').mockResolvedValue({
      vectors: [
        {
          fileFingerprint: 'fp_save_1',
          encoderId: 1,
          vector: new Array(384).fill(0).map((_, idx) => (idx === 0 ? 1 : 0))
        }
      ]
    } as any)

    try {
      const generator = new AISchemeGenerator({
        db,
        createFromStrategy: async () => ({ id: 30, workspaceId: 1, name: '按年份自动归档' } as any),
        replaceFiles: async () => undefined
      } as any)

      await generator.saveFromPlan(1, '按年份自动归档', {
        summary: '智能聚类生成',
        autoRouteEnabled: true,
        intentConfig: { axes: ['year'] },
        directories: [
          {
            name: '2025年',
            files: [{ id: 501, fileId: 501, fileFingerprint: 'fp_save_1', name: '年报.pdf' }],
            subdirectories: []
          }
        ]
      } as any)

      const row = db
        .prepare(
          'SELECT relative_path, intent_config_json, auto_route_enabled FROM virtual_directory_centroids WHERE virtual_directory_id = 30'
        )
        .get() as { relative_path: string; intent_config_json: string | null; auto_route_enabled: number } | undefined

      expect(row).toBeDefined()
      expect(row?.relative_path).toBe('2025年')
      expect(row?.auto_route_enabled).toBe(1)
      expect(row?.intent_config_json).toBe(JSON.stringify({ axes: ['year'] }))

      // 校验 Renderer → IPC 透传锚点存在，杜绝 UI 保存链路丢失 intentConfig
      const desktopSrc = path.resolve(__dirname, '../../../../..')
      const ipcSrc =
        fs.readFileSync(path.join(desktopSrc, 'electron/main/ipc-handlers/virtual-directory.ts'), 'utf8') +
        '\n' +
        fs.readFileSync(path.join(desktopSrc, 'electron/main/ipc-handlers/virtual-directory-organize-ipc.ts'), 'utf8')
      const organizeSrc = fs.readFileSync(path.join(desktopSrc, 'renderer/components/file-explorer/Organize/index.tsx'), 'utf8')
      const viewSrc = fs.readFileSync(
        path.join(desktopSrc, 'renderer/components/file-explorer/Organize/components/SmartClusteringView.tsx'),
        'utf8'
      )
      expect(ipcSrc).toContain('intentConfig: structure.intentConfig ?? null')
      expect(ipcSrc).toContain('intentConfig: (scheme as any).intentConfig ?? null')
      expect(organizeSrc).toContain('intentConfig: options?.intentConfig ?? null')
      expect(viewSrc).toContain('setIntentConfig(((res as any).intentConfig')
    } finally {
      spyVec.mockRestore()
    }
  })

  it('V3 §5.3 + §4.3：后台无 fileRecord 时自动回查 color/location 维度标签，且 virtual_directory_files.relative_path 补拼文件名', () => {
    db.exec(`
      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL,
        file_fingerprint TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        modified_at TEXT
      );
      CREATE TABLE files (
        file_fingerprint TEXT PRIMARY KEY,
        smart_name TEXT,
        author TEXT,
        file_group TEXT,
        created_at TEXT,
        language TEXT
      );
      CREATE TABLE tag_paths (
        path_id INTEGER PRIMARY KEY,
        code_path TEXT NOT NULL
      );
      CREATE TABLE file_tag_relations (
        file_fingerprint TEXT NOT NULL,
        path_id INTEGER NOT NULL,
        tag_code TEXT NOT NULL,
        confidence REAL DEFAULT 1.0
      );
      CREATE TABLE file_tags_private (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL
      );

      INSERT INTO virtual_directories (id, workspace_id, name) VALUES (40, 1, '按地点与色调自动归档');
      INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name)
        VALUES (601, 1, 'fp_601', '/photos/IMG_001.jpg', 'IMG_001.jpg');
      INSERT INTO files (file_fingerprint, smart_name)
        VALUES ('fp_601', '红叶街景.jpg');
      INSERT INTO tag_paths (path_id, code_path) VALUES
        (1, '${DIMENSION_CODES.GEOGRAPHICAL_LOCATION}/kyoto'),
        (2, '${DIMENSION_CODES.MAIN_COLOR}/warm_tone');
      INSERT INTO file_tags_private (code, name) VALUES
        ('kyoto', '京都'),
        ('warm_tone', '暖色调');
      INSERT INTO file_tag_relations (file_fingerprint, path_id, tag_code, confidence) VALUES
        ('fp_601', 1, 'kyoto', 0.95),
        ('fp_601', 2, 'warm_tone', 0.92);
    `)

    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 40,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      intentConfig: { axes: ['location', 'color'] },
      autoRouteEnabled: true,
      leafClusters: [{ relativePath: '京都/暖色调', embeddings: [unitVec(0, 4)] }]
    })

    // 后台调用不传 fileRecord，自动从 DB 回查 smart_name + location + color 标签
    const res = routeFileToAutoVirtualDirectories(db, {
      workspaceId: 1,
      fileId: 601,
      fileFingerprint: 'fp_601',
      canonicalVectorState: 'visual_only',
      fileEmbedding: unitVec(1, 4),
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4
    })

    expect(res).toHaveLength(1)
    expect(res[0].matchedBy).toBe('explicit_axis')
    expect(res[0].routedPath).toBe('京都/暖色调')

    const vdfRow = db
      .prepare(
        'SELECT relative_path FROM virtual_directory_files WHERE virtual_directory_id = 40 AND file_id = 601'
      )
      .get() as { relative_path: string } | undefined
    expect(vdfRow?.relative_path).toBe('京都/暖色调/红叶街景.jpg')

    // 2. 非中文 locale + 非 AOT OMW 地理实体通过 tag_aliases 按当前 locale 回查译名
    db.exec(`
      CREATE TABLE tag_aliases (
        tag_code TEXT NOT NULL,
        locale TEXT NOT NULL,
        lemma TEXT NOT NULL,
        is_canonical INTEGER DEFAULT 1
      );
      INSERT INTO virtual_directories (id, workspace_id, name) VALUES (41, 1, 'Location Auto Route EN');
      INSERT INTO workspace_files (id, workspace_id, file_fingerprint, path, name)
        VALUES (602, 1, 'fp_602', '/photos/shibuya.jpg', 'shibuya.jpg');
      INSERT INTO files (file_fingerprint, smart_name)
        VALUES ('fp_602', 'shibuya.jpg');
      INSERT INTO tag_paths (path_id, code_path) VALUES
        (3, '${DIMENSION_CODES.GEOGRAPHICAL_LOCATION}/omw.08922668.n');
      INSERT INTO file_tag_relations (file_fingerprint, path_id, tag_code, confidence) VALUES
        ('fp_602', 3, 'omw.08922668.n', 0.96);
      INSERT INTO tag_aliases (tag_code, locale, lemma, is_canonical) VALUES
        ('omw.08922668.n', 'en', 'Tokyo', 1),
        ('omw.08922668.n', 'zh', '东京', 1);
    `)
    saveCentroidsForVirtualDirectory(db, {
      workspaceId: 1,
      virtualDirectoryId: 41,
      embeddingProfile: 'gemma_unified',
      embeddingDim: 4,
      intentConfig: { axes: ['location'] },
      autoRouteEnabled: true,
      leafClusters: [{ relativePath: 'Tokyo', embeddings: [unitVec(0, 4)] }]
    })

    const spyLang = vi
      .spyOn(ConfigOrchestrator.getInstance(), 'getValue')
      .mockImplementation((key: string) => (key === 'DEFAULT_LANGUAGE' ? 'en-US' : undefined) as any)
    try {
      const enRes = routeFileToAutoVirtualDirectories(db, {
        workspaceId: 1,
        fileId: 602,
        fileFingerprint: 'fp_602',
        canonicalVectorState: 'ready',
        fileEmbedding: unitVec(1, 4),
        embeddingProfile: 'gemma_unified',
        embeddingDim: 4
      })
      const v41 = enRes.find(o => o.virtualDirectoryId === 41)
      expect(v41?.matchedBy).toBe('explicit_axis')
      expect(v41?.routedPath).toBe('Tokyo')
      const vdfEnRow = db
        .prepare(
          'SELECT relative_path FROM virtual_directory_files WHERE virtual_directory_id = 41 AND file_id = 602'
        )
        .get() as { relative_path: string } | undefined
      expect(vdfEnRow?.relative_path).toBe('Tokyo/shibuya.jpg')
    } finally {
      spyLang.mockRestore()
    }
  })
})
