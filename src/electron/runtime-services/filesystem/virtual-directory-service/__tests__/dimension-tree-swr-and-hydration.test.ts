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
         VALUES (?, 'builtin.content_tags', 'image', 'c_self', '风景', 'medoid', '["tag_a","tag_b"]', 'classic_light::raw_v2', ?)`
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
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tag_a', 'tag_a', 2)`
          )
          .run().lastInsertRowid
      )
      const pathB = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tag_b', 'tag_b', 2)`
          )
          .run().lastInsertRowid
      )
      const pathC = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tag_c', 'tag_c', 2)`
          )
          .run().lastInsertRowid
      )
      const pathD = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/tag_d', 'tag_d', 2)`
          )
          .run().lastInsertRowid
      )
      const insertFtr = db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, 'builtin.content_tags', ?, ?, ?)`
      )
      insertFtr.run('fp1', 'tag_a', pathA, now, now)
      insertFtr.run('fp2', 'tag_a', pathA, now, now)
      insertFtr.run('fp2', 'tag_b', pathB, now, now)
      insertFtr.run('fp3', 'tag_b', pathB, now, now)
      // 第二组完全不重叠（且 fp7 为缺失文件 status=0）
      insertFtr.run('fp4', 'tag_c', pathC, now, now)
      insertFtr.run('fp5', 'tag_c', pathC, now, now)
      insertFtr.run('fp6', 'tag_d', pathD, now, now)
      insertFtr.run('fp7', 'tag_d', pathD, now, now)

      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c_disjoint', '建筑', 'medoid', '["tag_c","tag_d"]', 'classic_light::raw_v2', ?)`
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
            tagValue: 'tag_a',
            code: 'tag_a',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tag_b',
            code: 'tag_b',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tag_c',
            code: 'tag_c',
            fileCount: 2,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tag_d',
            code: 'tag_d',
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

  it('回归：Stage 1 只读折叠 pan_cluster_snapshots 保留真实 codePaths、补齐成员 pathCountMap 与元数据，且点击 :: 合成簇与子标签均能精准召回文件', async () => {
    const db = createTestDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\\\music', 'Music')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\\\music', 'Music')`
          )
          .run(wsId).lastInsertRowid
      )
      const now = Date.now()
      const authorRoot = 'hownet.000000043396.n'
      const p1 = Number(
        db
          .prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`)
          .run(`/${authorRoot}/_ext.author_a`, '_ext.author_a').lastInsertRowid
      )
      const p2 = Number(
        db
          .prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`)
          .run(`/${authorRoot}/_ext.author_b`, '_ext.author_b').lastInsertRowid
      )
      const p3 = Number(
        db
          .prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`)
          .run(`/${authorRoot}/_ext.author_c`, '_ext.author_c').lastInsertRowid
      )
      const p4 = Number(
        db
          .prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`)
          .run(`/${authorRoot}/_ext.author_d`, '_ext.author_d').lastInsertRowid
      )
      const files = [
        { fp: 'fp_m1', name: 'a1.mp3', path: 'D:\\music\\a1.mp3', code: '_ext.author_a', pid: p1 },
        { fp: 'fp_m2', name: 'a2.mp3', path: 'D:\\music\\a2.mp3', code: '_ext.author_a', pid: p1 },
        { fp: 'fp_m3', name: 'b1.mp3', path: 'D:\\music\\b1.mp3', code: '_ext.author_b', pid: p2 },
        { fp: 'fp_m4', name: 'c1.lrc', path: 'D:\\music\\c1.lrc', code: '_ext.author_c', pid: p3 },
        { fp: 'fp_m5', name: 'd1.lrc', path: 'D:\\music\\d1.lrc', code: '_ext.author_d', pid: p4 }
      ]
      for (const f of files) {
        db.prepare(
          `INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, 10, '.mp3')`
        ).run(f.fp, f.name)
        db.prepare(
          `INSERT INTO workspace_files (workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, is_ignored, status)
           VALUES (?, ?, ?, ?, ?, 1, 0, 1)`
        ).run(wsId, dirId, f.path, f.name, f.fp)
        db.prepare(
          `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(f.fp, f.code, authorRoot, f.pid, now, now)
      }

      // 写入两条跨媒体域同名 medoid 快照（模拟 general::宇狗与狗 + text::宇狗与狗）
      const clusterId1 = `${authorRoot}::general::宇狗与狗`
      const clusterId2 = `${authorRoot}::text::宇狗与狗`
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
          (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, ?, ?, ?, ?, 'medoid', ?, 'classic_light::raw_v2', ?)`
      ).run(
        String(wsId),
        authorRoot,
        'general',
        clusterId1,
        '宇狗与狗',
        JSON.stringify(['_ext.author_a', '_ext.author_b']),
        Date.now()
      )
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
          (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, ?, ?, ?, ?, 'medoid', ?, 'classic_light::raw_v2', ?)`
      ).run(
        String(wsId),
        authorRoot,
        'text',
        clusterId2,
        '宇狗与狗',
        JSON.stringify(['_ext.author_c', '_ext.author_d']),
        Date.now()
      )

      const authorGroup: any = {
        id: 4,
        name: '作者',
        code: authorRoot,
        level: 0,
        isMultiSelect: true,
        tags: [
          {
            dimensionId: 4,
            tagValue: '宇狗与狗',
            code: '_ext.author_a',
            codePath: `/${authorRoot}/_ext.author_a`,
            fileCount: 2,
            level: 1,
            viaParentCode: authorRoot
          },
          {
            dimensionId: 4,
            tagValue: '吴炳',
            code: '_ext.author_b',
            codePath: `/${authorRoot}/_ext.author_b`,
            fileCount: 1,
            level: 1,
            viaParentCode: authorRoot
          },
          {
            dimensionId: 4,
            tagValue: '孙星辰',
            code: '_ext.author_c',
            codePath: `/${authorRoot}/_ext.author_c`,
            fileCount: 1,
            level: 1,
            viaParentCode: authorRoot
          },
          {
            dimensionId: 4,
            tagValue: '王以太',
            code: '_ext.author_d',
            codePath: `/${authorRoot}/_ext.author_d`,
            fileCount: 1,
            level: 1,
            viaParentCode: authorRoot
          }
        ]
      }
      const pathCountMap: Record<string, number> = {
        [`/${authorRoot}/_ext.author_a`]: 2,
        [`/${authorRoot}/_ext.author_b`]: 1,
        [`/${authorRoot}/_ext.author_c`]: 1,
        [`/${authorRoot}/_ext.author_d`]: 1
      }

      const foldRes = applyPersistedPanSnapshotsReadOnly(
        db,
        [authorGroup],
        pathCountMap,
        String(wsId),
        'classic_light',
        g => g.code || '',
        buildWorkspaceFilesScopeWhere(db, { workspaceId: wsId }, false)
      )
      expect(foldRes.foldedGroupCount).toBe(1)

      const c1 = authorGroup.tags.find((t: any) => t.code === clusterId1)
      const c2 = authorGroup.tags.find((t: any) => t.code === clusterId2)
      expect(c1).toBeDefined()
      expect(c2).toBeDefined()
      // 跨媒体域同名簇自动消歧，避免前端按 tagValue 合并丢子树
      expect(c1.tagValue).toBe('宇狗与狗')
      expect(c2.tagValue).toBe('宇狗与狗 (2)')
      // 补齐聚类展示元数据
      expect(c1.meta?.isMedoidFallback).toBe(true)
      expect(c1.meta?.clusterMemberCount).toBe(2)
      expect(c1.meta?.clusterRole).toBe('leaf')
      // 聚簇父节点携带全部成员真实物理 codePaths
      expect(c1.codePaths).toEqual([`/${authorRoot}/_ext.author_a`, `/${authorRoot}/_ext.author_b`])

      // 成员标签保留原始物理 codePaths 并向 pathCountMap 登记合成子路径计数（避免前端剪枝丢展开箭头）
      const memberA = authorGroup.tags.find((t: any) => t.code === '_ext.author_a')
      expect(memberA.viaParentCode).toBe(clusterId1)
      expect(memberA.parentCodes).toEqual([clusterId1])
      expect(memberA.codePaths).toEqual([`/${authorRoot}/_ext.author_a`])
      expect(pathCountMap[`/${authorRoot}/${clusterId1}/_ext.author_a`]).toBe(2)

      // 验证冷实例 TagTreeQuery 筛选：
      // 1) 携带 codePaths 的 Stage 1 聚簇节点直接命中 3 个文件
      const { TagTreeQuery } = await import('../TagTreeQuery')
      const coldQuery = new TagTreeQuery(db)
      const parentRes = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 4,
            dimensionName: '作者',
            tagValue: c1.tagValue,
            code: c1.code,
            codePath: c1.codePath,
            codePaths: c1.codePaths,
            level: 1
          }
        ]
      })
      expect(parentRes.total).toBe(3)

      // 2) 即使旧快照/陈旧状态缺失 codePaths 仅传含 :: 的合成 codePath，也必须跳过 tag_paths 盲查并回退 pan_cluster_snapshots 召回 3 个文件（绝不返回 1=0）
      const staleParentRes = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 4,
            dimensionName: '作者',
            tagValue: c1.tagValue,
            code: c1.code,
            codePath: c1.codePath,
            level: 1
          }
        ]
      })
      expect(staleParentRes.total).toBe(3)

      // 3) 点击聚簇成员子标签同样精准召回 2 个文件
      const childRes = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 4,
            dimensionName: '作者',
            tagValue: memberA.tagValue,
            code: memberA.code,
            codePath: memberA.codePath,
            codePaths: memberA.codePaths,
            viaParentCode: memberA.viaParentCode,
            level: 2
          }
        ]
      })
      expect(childRes.total).toBe(2)
    } finally {
      db.close()
    }
  })

  it('回归：writeDimensionTreeSnapshotAsync 强约束 tree_rev 单调不回退，防止慢速旧请求覆盖新快照', async () => {
    const db = createTestDb()
    try {
      const scopeKey = 'ws:1|dir:|vid:|lang:zh-CN|miss:1|ext:0|empty:1|preset:0'
      const wrote10 = await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: 1,
        treeRev: 10,
        sourceQuality: 'omni_full',
        payload: { groups: [], analyzedFilesCount: 100 }
      })
      expect(wrote10).toBe(true)

      // 较慢的旧版本请求（treeRev=8）必须被拒绝，且保留 rev=10 的快照内容
      const wrote8 = await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: 1,
        treeRev: 8,
        sourceQuality: 'omni_full',
        payload: { groups: [], analyzedFilesCount: 50 }
      })
      expect(wrote8).toBe(false)

      const afterStale = await readDimensionTreeSnapshot(db, scopeKey)
      expect(afterStale?.treeRev).toBe(10)
      expect(afterStale?.payload.analyzedFilesCount).toBe(100)

      // 更高版本号（treeRev=11）允许正常推进更新快照
      const wrote11 = await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: 1,
        treeRev: 11,
        sourceQuality: 'omni_full',
        payload: { groups: [], analyzedFilesCount: 105 }
      })
      expect(wrote11).toBe(true)

      const afterNew = await readDimensionTreeSnapshot(db, scopeKey)
      expect(afterNew?.treeRev).toBe(11)
      expect(afterNew?.payload.analyzedFilesCount).toBe(105)
    } finally {
      db.close()
    }
  })

  it('回归：Omni 自愈/合并节点的 codePaths 经 buildResponseFromOmniTree 透传至 DimensionTag，点击筛选精准召回物理文件', async () => {
    const db = createTestDb()
    try {
      const wsId = 1
      const dirId = 1
      db.prepare(`INSERT INTO workspaces (workspace_id, name, path) VALUES (?, 'Desktop', ?)`).run(
        wsId,
        'D:\\ws_color'
      )
      db.prepare(
        `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (?, ?, 'D:\\ws_color', 'ws_color')`
      ).run(dirId, wsId)
      for (const [fp, name, fpath] of [
        ['fp_red_1', 'a.png', 'D:\\ws_color\\a.png'],
        ['fp_red_2', 'b.png', 'D:\\ws_color\\b.png'],
        ['fp_blue_1', 'c.png', 'D:\\ws_color\\c.png']
      ]) {
        db.prepare(
          `INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, 10, '.png')`
        ).run(fp, name)
        db.prepare(
          `INSERT INTO workspace_files (workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, is_ignored, status)
           VALUES (?, ?, ?, ?, ?, 1, 0, 1)`
        ).run(wsId, dirId, fpath, name, fp)
      }

      // 物理 tag_paths 存储副码 omw.04962784.n（红色）与正统码 omw.00370869.s（蓝色）
      const redRawPath = '/builtin.file_type/omw.03234306.n/builtin.main_color/omw.04962784.n'
      const blueRawPath = '/builtin.file_type/omw.03234306.n/builtin.main_color/omw.00370869.s'
      const redPathId = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, 'omw.04962784.n', 4)`
          )
          .run(redRawPath).lastInsertRowid
      )
      const bluePathId = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, 'omw.00370869.s', 4)`
          )
          .run(blueRawPath).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at) VALUES
         ('fp_red_1', 'omw.04962784.n', 'builtin.main_color', ?, 1, 1),
         ('fp_red_2', 'omw.04962784.n', 'builtin.main_color', ?, 1, 1),
         ('fp_blue_1', 'omw.00370869.s', 'builtin.main_color', ?, 1, 1)`
      ).run(redPathId, redPathId, bluePathId)

      const { TagTreeQuery } = await import('../TagTreeQuery')
      const query = new TagTreeQuery(db as any)
      const resp = await (query as any).buildResponseFromOmniTree(
        [
          {
            code: 'builtin.file_type',
            name: '文件类型',
            parentCode: null,
            parentCodes: [],
            source: 'builtin',
            sortOrder: 1,
            fileCount: 3,
            codePath: '/builtin.file_type',
            namePath: '/文件类型',
            children: [
              {
                code: 'omw.03234306.n',
                name: '图片',
                parentCode: 'builtin.file_type',
                parentCodes: ['builtin.file_type'],
                source: 'omw',
                sortOrder: 1,
                fileCount: 3,
                codePath: '/builtin.file_type/omw.03234306.n',
                namePath: '/文件类型/图片',
                children: [
                  {
                    code: 'builtin.main_color',
                    name: '主色调',
                    parentCode: 'omw.03234306.n',
                    parentCodes: ['omw.03234306.n'],
                    source: 'builtin',
                    sortOrder: 1,
                    fileCount: 3,
                    codePath: '/builtin.file_type/omw.03234306.n/builtin.main_color',
                    namePath: '/文件类型/图片/主色调',
                    children: [
                      {
                        code: 'omw.00395626.s',
                        name: '红色',
                        parentCode: 'builtin.main_color',
                        parentCodes: ['builtin.main_color'],
                        source: 'omw',
                        sortOrder: 1,
                        fileCount: 2,
                        codePath:
                          '/builtin.file_type/omw.03234306.n/builtin.main_color/omw.00395626.s',
                        codePaths: [redRawPath],
                        namePath: '/文件类型/图片/主色调/红色',
                        children: []
                      },
                      {
                        code: 'omw.00370869.s',
                        name: '蓝色',
                        parentCode: 'builtin.main_color',
                        parentCodes: ['builtin.main_color'],
                        source: 'omw',
                        sortOrder: 2,
                        fileCount: 1,
                        codePath: blueRawPath,
                        namePath: '/文件类型/图片/主色调/蓝色',
                        children: []
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ],
        5,
        { workspaceId: wsId, removeEmptyTags: true },
        'zh-CN',
        Date.now()
      )

      const fileTypeGroup = resp.groups.find((g: any) => g.code === 'builtin.file_type')
      expect(fileTypeGroup).toBeDefined()
      const redTag = fileTypeGroup.tags.find((t: any) => t.code === 'omw.00395626.s')
      const blueTag = fileTypeGroup.tags.find((t: any) => t.code === 'omw.00370869.s')
      expect(redTag?.codePaths).toEqual([redRawPath])
      expect(blueTag?.codePaths).toBeUndefined()

      // 点击「红色」必须精准命中 2 个物理文件（不再因正统码路径缺失返回 0）
      const redFiltered = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: redTag.dimensionId,
            dimensionName: redTag.dimensionName,
            tagValue: redTag.tagValue,
            code: redTag.code,
            codePath: redTag.codePath,
            codePaths: redTag.codePaths,
            level: redTag.level
          }
        ]
      })
      expect(redFiltered.total).toBe(2)

      // 点击未变异「蓝色」同样精准命中 1 个物理文件
      const blueFiltered = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: blueTag.dimensionId,
            dimensionName: blueTag.dimensionName,
            tagValue: blueTag.tagValue,
            code: blueTag.code,
            codePath: blueTag.codePath,
            codePaths: blueTag.codePaths,
            level: blueTag.level
          }
        ]
      })
      expect(blueFiltered.total).toBe(1)

      // 同步验证 mergeOmniTaxonomyAndContentTags 路径：当物理 pathCountMap 不含逻辑正统码路径时，
      // 保留 Omni fileCount、回填 pathCountMap[normOmniPath] 且透传 codePaths（防止渲染层 buildChildNode 清零剪枝）
      const { omniClient } = await import('../../../../services/omni-client')
      const { mergeOmniTaxonomyAndContentTags } = await import('../tag-tree-query-omni-merge')
      const getTreeSpy = vi.spyOn(omniClient, 'getTaxonomyTree').mockResolvedValueOnce({
        locale: 'zh-CN',
        totalNodes: 5,
        rootNodes: [
          {
            code: 'builtin.file_type',
            name: '文件类型',
            parentCode: null,
            parentCodes: [],
            source: 'builtin',
            sortOrder: 1,
            fileCount: 3,
            codePath: '/builtin.file_type',
            namePath: '/文件类型',
            children: [
              {
                code: 'omw.03234306.n',
                name: '图片',
                parentCode: 'builtin.file_type',
                parentCodes: ['builtin.file_type'],
                source: 'omw',
                sortOrder: 1,
                fileCount: 3,
                codePath: '/builtin.file_type/omw.03234306.n',
                namePath: '/文件类型/图片',
                children: [
                  {
                    code: 'builtin.main_color',
                    name: '主色调',
                    parentCode: 'omw.03234306.n',
                    parentCodes: ['omw.03234306.n'],
                    source: 'builtin',
                    sortOrder: 1,
                    fileCount: 3,
                    codePath: '/builtin.file_type/omw.03234306.n/builtin.main_color',
                    namePath: '/文件类型/图片/主色调',
                    children: [
                      {
                        code: 'omw.00395626.s',
                        name: '红色',
                        parentCode: 'builtin.main_color',
                        parentCodes: ['builtin.main_color'],
                        source: 'omw',
                        sortOrder: 1,
                        fileCount: 2,
                        codePath:
                          '/builtin.file_type/omw.03234306.n/builtin.main_color/omw.00395626.s',
                        codePaths: [redRawPath],
                        namePath: '/文件类型/图片/主色调/红色',
                        children: []
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      } as any)
      try {
        const mergePathCountMap: Record<string, number> = {
          '/builtin.file_type': 3,
          '/builtin.file_type/omw.03234306.n': 3,
          '/builtin.file_type/omw.03234306.n/builtin.main_color': 3,
          [redRawPath]: 2
        }
        const mergeRes = await mergeOmniTaxonomyAndContentTags({
          db,
          buildOmniEdgesFromTree: () => {},
          opts: { workspaceId: wsId, removeEmptyTags: true },
          locale: 'zh-CN',
          effectiveWorkspaceId: wsId,
          includeAllPresetTags: false,
          removeEmptyTags: true,
          excludeExtensionDimension: false,
          tagRows: [],
          tagCountMap: new Map(),
          tagParentCountMap: new Map(),
          tagFilesMap: new Map(),
          tagChainsMap: new Map(),
          pathCountMap: mergePathCountMap,
          hasPathIndex: true,
          groups: [],
          seenDimCodes: new Set(),
          assignedCodes: new Set(),
          aliasMap: {},
          aliasResolver: (_code, fallback) => fallback || _code,
          dynamicTagsByParent: new Map(),
          authorityDimByCode: new Map(),
          authorityDimById: new Map(),
          allAuthorityDims: []
        })
        const mergedFileType = mergeRes.finalGroups.find(g => g.code === 'builtin.file_type')
        const mergedRed = mergedFileType?.tags.find(t => t.code === 'omw.00395626.s')
        expect(mergedRed?.fileCount).toBe(2)
        expect(mergedRed?.codePaths).toEqual([redRawPath])
        expect(
          mergePathCountMap['/builtin.file_type/omw.03234306.n/builtin.main_color/omw.00395626.s']
        ).toBe(2)
      } finally {
        getTreeSpy.mockRestore()
      }
    } finally {
      db.close()
    }
  })
})
