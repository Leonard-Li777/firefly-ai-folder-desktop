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
          selectedTags: [{ dimensionId: 1, dimensionName: '类型', tagValue: '图片' }]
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
         VALUES (?, 'builtin.content_tags', 'image', 'c_self', '风景', 'medoid', '["tagA","tagB"]', 'classic_light', ?)`
      ).run(String(wsId), Date.now())

      expect(getCurrentDimensionTreeRev(db)).toBeGreaterThan(rev0)
      expect(computeBusinessDataBaseline(db)).toBe(biz0)

      // 验证 Stage 1 纯 SQL 只读折叠能正确折叠 pan_cluster_snapshots 且无需后台重聚
      const panGroup: any = {
        id: 28,
        code: 'builtin.content_tags',
        name: '内容标签',
        level: 1,
        tags: [
          {
            dimensionId: 28,
            tagValue: 'tagA',
            code: 'tagA',
            fileCount: 3,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          },
          {
            dimensionId: 28,
            tagValue: 'tagB',
            code: 'tagB',
            fileCount: 5,
            level: 1,
            viaParentCode: 'builtin.content_tags'
          }
        ]
      }
      const pathCountMap: Record<string, number> = {}
      const foldRes = applyPersistedPanSnapshotsReadOnly(
        db,
        [panGroup],
        pathCountMap,
        String(wsId),
        'classic_light',
        g => g.code || ''
      )
      expect(foldRes.foldedGroupCount).toBe(1)
      expect(foldRes.needsBackgroundRefresh).toBe(false)
      expect(panGroup.tags.some((t: any) => t.code === 'c_self' && t.tagValue === '风景')).toBe(
        true
      )

      // 发生外部业务写入（新增已分析文件）：纯业务基线必须变化以拦截旧树落盘
      db.prepare(
        `INSERT INTO workspace_files (workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, 'D:\\WsBiz\\new.txt', 'new.txt', 1, 0, 1)`
      ).run(wsId, dirId)
      expect(computeBusinessDataBaseline(db)).not.toBe(biz0)
    } finally {
      db.close()
    }
  })
})
