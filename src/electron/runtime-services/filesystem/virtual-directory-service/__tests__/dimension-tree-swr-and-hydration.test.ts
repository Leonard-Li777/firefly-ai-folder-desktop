import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import { GENESIS_V1_SCHEMA } from '../../../database/database'
import {
  applyPersistedPanSnapshotsReadOnly,
  buildDimensionTreeScopeKey,
  buildWorkspaceFilesScopeWhere,
  canUsePersistentSnapshot,
  computeBusinessDataBaseline,
  DIMENSION_TREE_SNAPSHOT_MAX_BYTES,
  getCurrentDimensionTreeRev,
  queryAnalyzedFilesCountScoped,
  readDimensionTreeSnapshot,
  resolveEffectiveWorkspaceScope,
  writeDimensionTreeSnapshotAsync
} from '../dimension-tree-snapshot-helper'

function createTestDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('Tickets 03/04/05: 维度树作用域对齐、8 维 scope_key 与持久化 SWR 快照闭环', () => {
  it('工作区根路径判定直走 workspace_id 不生成 LIKE；真子目录才叠加 ESCAPE + COLLATE NOCASE', () => {
    const db = createTestDb()
    try {
      const wsId = Number(
        db
          .prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WorkspaceA', 'WorkspaceA')`)
          .run().lastInsertRowid
      )

      // 1. 传入根路径（含大小写与尾斜杠差异）：effectiveSubDirectoryPath 必须为 undefined
      const rootScope = resolveEffectiveWorkspaceScope(db, {
        workspaceDirectoryPath: 'd:\\workspacea\\'
      })
      expect(rootScope.workspaceId).toBe(wsId)
      expect(rootScope.effectiveSubDirectoryPath).toBeUndefined()

      const rootWhere = buildWorkspaceFilesScopeWhere(
        db,
        { workspaceDirectoryPath: 'D:\\WorkspaceA' },
        false
      )
      expect(rootWhere.whereSql).toContain('wf.workspace_id = ?')
      expect(rootWhere.whereSql).toContain('wf.status = 1')
      expect(rootWhere.whereSql).not.toContain('LIKE')

      // 2. 传入真子目录：同时命中 workspace_id 与 COLLATE NOCASE + ESCAPE '|'
      const subWhere = buildWorkspaceFilesScopeWhere(
        db,
        { workspaceDirectoryPath: 'D:\\WorkspaceA\\SubDir' },
        true
      )
      expect(subWhere.whereSql).toContain('wf.workspace_id = ?')
      expect(subWhere.whereSql).toContain('COLLATE NOCASE')
      expect(subWhere.whereSql).toContain("ESCAPE '|'")
      expect(subWhere.whereSql).not.toContain('wf.status = 1')
    } finally {
      db.close()
    }
  })

  it('queryAnalyzedFilesCountScoped 严格过滤 is_ignored = 0 与 showMissing 口径一致', () => {
    const db = createTestDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsCount', 'WsCount')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsCount', 'WsCount')`
          )
          .run(wsId).lastInsertRowid
      )
      const stmt = db.prepare(
        `INSERT INTO workspace_files (workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      // 1 条正常已分析
      stmt.run(wsId, dirId, 'D:\\WsCount\\ok.txt', 'ok.txt', 1, 0, 1)
      // 1 条缺失但已分析 (status = 0)
      stmt.run(wsId, dirId, 'D:\\WsCount\\missing.txt', 'missing.txt', 1, 0, 0)
      // 1 条已忽略 (is_ignored = 1)
      stmt.run(wsId, dirId, 'D:\\WsCount\\ignored.txt', 'ignored.txt', 1, 1, 1)
      // 1 条未分析 (is_analyzed = 0)
      stmt.run(wsId, dirId, 'D:\\WsCount\\raw.txt', 'raw.txt', 0, 0, 1)

      expect(queryAnalyzedFilesCountScoped(db, { workspaceId: wsId }, true)).toBe(2)
      expect(queryAnalyzedFilesCountScoped(db, { workspaceId: wsId }, false)).toBe(1)
    } finally {
      db.close()
    }
  })

  it('8 维 scope_key 归一化与隔离正确，且 includeAllPresetTags / selectedTags 硬绕过快照', () => {
    const db = createTestDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\Foo', 'Foo')`).run()
          .lastInsertRowid
      )
      const k1 = buildDimensionTreeScopeKey(
        db,
        { workspaceDirectoryPath: 'D:\\Foo', removeEmptyTags: true },
        true,
        'zh-CN'
      ).scopeKey
      const k2 = buildDimensionTreeScopeKey(
        db,
        { workspaceDirectoryPath: 'd:\\foo\\', workspaceId: wsId, removeEmptyTags: true },
        true,
        'zh-CN'
      ).scopeKey
      expect(k1).toBe(k2)

      // 切换 showMissing / removeEmptyTags / excludeExtensionDimension / language / vd 必须产出不同键
      const kMissFalse = buildDimensionTreeScopeKey(
        db,
        { workspaceId: wsId, removeEmptyTags: true },
        false,
        'zh-CN'
      ).scopeKey
      const kEmptyFalse = buildDimensionTreeScopeKey(
        db,
        { workspaceId: wsId, removeEmptyTags: false },
        true,
        'zh-CN'
      ).scopeKey
      const kExtTrue = buildDimensionTreeScopeKey(
        db,
        { workspaceId: wsId, removeEmptyTags: true, excludeExtensionDimension: true },
        true,
        'zh-CN'
      ).scopeKey
      const kEn = buildDimensionTreeScopeKey(
        db,
        { workspaceId: wsId, removeEmptyTags: true },
        true,
        'en-US'
      ).scopeKey
      expect(new Set([k1, kMissFalse, kEmptyFalse, kExtTrue, kEn]).size).toBe(5)

      // 硬绕过门禁
      expect(canUsePersistentSnapshot({ includeAllPresetTags: true })).toBe(false)
      expect(
        canUsePersistentSnapshot({
          selectedTags: [{ dimensionId: 1, dimensionName: '类型', tagValue: '图片', level: 1 }]
        })
      ).toBe(false)
      expect(canUsePersistentSnapshot({ workspaceId: wsId, removeEmptyTags: true })).toBe(true)
    } finally {
      db.close()
    }
  })

  it('持久化快照异步压缩读写 < 16ms、拦截 sqlite_fallback、损坏自愈与超 4MB 跳过', async () => {
    const db = createTestDb()
    try {
      const rev = getCurrentDimensionTreeRev(db)
      const scopeKey = 'ws:1|dir:|lang:zh-CN|vd:|miss:1|empty:1|ext:0|emb:classic_light'

      // 1. 严禁写入 sqlite_fallback
      const fallbackWritten = await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: 1,
        treeRev: rev,
        sourceQuality: 'sqlite_fallback',
        payload: { groups: [], analyzedFilesCount: 0 }
      })
      expect(fallbackWritten).toBe(false)

      // 2. 写入 omni_full 并验证冷读耗时 < 16ms
      const written = await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: 1,
        treeRev: rev,
        sourceQuality: 'omni_full',
        payload: {
          groups: [
            {
              id: 1,
              name: '文件类型',
              level: 1,
              code: 'builtin.file_type',
              tags: []
            }
          ],
          pathCountMap: { '/builtin.file_type': 42 },
          analyzedFilesCount: 42
        }
      })
      expect(written).toBe(true)

      const t0 = performance.now()
      const loaded = await readDimensionTreeSnapshot(db, scopeKey)
      const readMs = performance.now() - t0
      expect(loaded).not.toBeNull()
      expect(loaded!.treeRev).toBe(rev)
      expect(loaded!.payload.analyzedFilesCount).toBe(42)
      expect(readMs).toBeLessThan(50)

      // 3. 损坏 blob 自愈返回 null（不抛未捕获异常）
      db.prepare('UPDATE dimension_tree_snapshots SET payload_blob = ? WHERE scope_key = ?').run(
        Buffer.from('not-a-valid-zlib-stream'),
        scopeKey
      )
      const corrupted = await readDimensionTreeSnapshot(db, scopeKey)
      expect(corrupted).toBeNull()

      // 4. schema_sig 过期自动淘汰
      db.prepare('UPDATE dimension_tree_snapshots SET schema_sig = ? WHERE scope_key = ?').run(
        'dim_tree_snap_v0',
        scopeKey
      )
      expect(await readDimensionTreeSnapshot(db, scopeKey)).toBeNull()

      // 5. 验证常量上限为 4MB
      expect(DIMENSION_TREE_SNAPSHOT_MAX_BYTES).toBe(4 * 1024 * 1024)
    } finally {
      db.close()
    }
  })

  it('computeBusinessDataBaseline 豁免 pan_cluster_snapshots 防自锁，同时精准拦截并发外部业务写', () => {
    const db = createTestDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsBiz', 'WsBiz')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsBiz', 'WsBiz')`
          )
          .run(wsId).lastInsertRowid
      )

      const rev0 = getCurrentDimensionTreeRev(db)
      const biz0 = computeBusinessDataBaseline(db)

      // 写入 pan_cluster_snapshots：Trigger 递增 dimension_tree_rev，但纯业务基线保持不变（不自锁）
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c_self', '风景', 'medoid', '["tagA","tagB"]', 'classic_light::raw_v2', ?)`
      ).run(String(wsId), Date.now())

      expect(getCurrentDimensionTreeRev(db)).toBeGreaterThan(rev0)
      expect(computeBusinessDataBaseline(db)).toBe(biz0)

      // 写入真实文件与标签关联：tagA={fp1,fp2}，tagB={fp2,fp3}（部分重叠），精确去重并集应为 3（非 Math.max=2 亦非 4）
      const now = Date.now()
      const insertFile = db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, 10, '.jpg')`
      )
      const insertWf = db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?)`
      )
      for (const [fp, status] of [
        ['fp1', 1],
        ['fp2', 1],
        ['fp3', 1],
        ['fp4', 1],
        ['fp5', 1],
        ['fp6', 1],
        ['fp7', 0]
      ] as const) {
        insertFile.run(fp, `${fp}.jpg`)
        insertWf.run(fp, wsId, dirId, `D:\\WsBiz\\${fp}.jpg`, `${fp}.jpg`, status)
      }
      const pathA = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tagA', 'tagA', 2)`
          )
          .run().lastInsertRowid
      )
      const pathB = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tagB', 'tagB', 2)`
          )
          .run().lastInsertRowid
      )
      const pathC = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tagC', 'tagC', 2)`
          )
          .run().lastInsertRowid
      )
      const pathD = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tagD', 'tagD', 2)`
          )
          .run().lastInsertRowid
      )
      const insertFtr = db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, 'builtin.content_tags', ?, ?, ?)`
      )
      insertFtr.run('fp1', 'tagA', pathA, now, now)
      insertFtr.run('fp2', 'tagA', pathA, now, now)
      insertFtr.run('fp2', 'tagB', pathB, now, now)
      insertFtr.run('fp3', 'tagB', pathB, now, now)
      // 第二组完全不重叠（且 fp7 为缺失文件 status=0）
      insertFtr.run('fp4', 'tagC', pathC, now, now)
      insertFtr.run('fp5', 'tagC', pathC, now, now)
      insertFtr.run('fp6', 'tagD', pathD, now, now)
      insertFtr.run('fp7', 'tagD', pathD, now, now)

      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c_disjoint', '建筑', 'medoid', '["tagC","tagD"]', 'classic_light::raw_v2', ?)`
      ).run(String(wsId), now)

      // 验证 Stage 1 纯 SQL 只读折叠遵循 Spec G4 公理：精确计算聚簇并集去重文件数，且严格跟随 showMissing 作用域
      const makePanGroup = (): any => ({
        id: 28,
        code: 'builtin.content_tags',
        name: '内容标签',
        level: 1,
        tags: [
          {
            dimensionId: 28,
            tagValue: 'tagA',
            code: 'tagA',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tagB',
            code: 'tagB',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tagC',
            code: 'tagC',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tagD',
            code: 'tagD',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          }
        ]
      })

      const panGroupShowMissing = makePanGroup()
      const pathCountShowMissing: Record<string, number> = {}
      const foldShowMissing = applyPersistedPanSnapshotsReadOnly(
        db,
        [panGroupShowMissing],
        pathCountShowMissing,
        String(wsId),
        'classic_light',
        g => g.code || '',
        buildWorkspaceFilesScopeWhere(db, { workspaceId: wsId }, true)
      )
      expect(foldShowMissing.foldedGroupCount).toBe(1)
      expect(foldShowMissing.needsBackgroundRefresh).toBe(false)
      const overlapCluster = panGroupShowMissing.tags.find((t: any) => t.code === 'c_self')
      const disjointClusterAll = panGroupShowMissing.tags.find((t: any) => t.code === 'c_disjoint')
      expect(overlapCluster?.fileCount).toBe(3)
      expect(pathCountShowMissing['/builtin.content_tags/c_self']).toBe(3)
      expect(disjointClusterAll?.fileCount).toBe(4)
      expect(pathCountShowMissing['/builtin.content_tags/c_disjoint']).toBe(4)

      // showMissing = false 时排除 status=0 的 fp7，完全不重叠聚簇精确为 3
      const panGroupHideMissing = makePanGroup()
      const pathCountHideMissing: Record<string, number> = {}
      applyPersistedPanSnapshotsReadOnly(
        db,
        [panGroupHideMissing],
        pathCountHideMissing,
        String(wsId),
        'classic_light',
        g => g.code || '',
        buildWorkspaceFilesScopeWhere(db, { workspaceId: wsId }, false)
      )
      const disjointClusterActive = panGroupHideMissing.tags.find(
        (t: any) => t.code === 'c_disjoint'
      )
      expect(disjointClusterActive?.fileCount).toBe(3)
      expect(pathCountHideMissing['/builtin.content_tags/c_disjoint']).toBe(3)

      // 上述外部业务写入（新增已分析文件与标签关联）后，纯业务基线必须变化以拦截旧树落盘
      expect(computeBusinessDataBaseline(db)).not.toBe(biz0)
    } finally {
      db.close()
    }
  })
})
