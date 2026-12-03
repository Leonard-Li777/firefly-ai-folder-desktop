import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import {
  GENESIS_DIMENSION_TREE_SNAPSHOT_DDL,
  GENESIS_V1_SCHEMA,
  ensureDimensionTreeSnapshotTable,
  migrations
} from '../database'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function getTreeRev(db: Database.Database): number {
  const row = db
    .prepare("SELECT value FROM system_config WHERE key = 'dimension_tree_rev'")
    .get() as { value: string } | undefined
  return Number(row?.value ?? 0)
}

describe('Ticket 01: Genesis V1 维度树覆盖索引、快照表与内核 Trigger', () => {
  it('migrations 保持仅 version 1，且覆盖索引与快照表已创世就位', () => {
    expect(migrations).toHaveLength(1)
    expect(migrations[0].version).toBe(1)

    const db = createGenesisDb()
    try {
      expect(getTreeRev(db)).toBe(1)

      // 验证 CHECK 约束物理拦截非法 source_quality
      expect(() =>
        db
          .prepare(
            `INSERT INTO dimension_tree_snapshots
             (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run('ws:1', '1', 1, 'v1', 'sqlite_fallback', Buffer.from('{}'), Date.now())
      ).toThrow()

      // 验证合法 omni_full 可写入
      db.prepare(
        `INSERT INTO dimension_tree_snapshots
         (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run('ws:1', '1', 1, 'v1', 'omni_full', Buffer.from('{}'), Date.now())

      // 验证 EXPLAIN QUERY PLAN 命中 idx_wf_tree_scope 覆盖索引
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT wf.id, wf.file_fingerprint
           FROM workspace_files wf
           WHERE wf.workspace_id = 1 AND wf.is_analyzed = 1 AND wf.is_ignored = 0 AND wf.status = 1`
        )
        .all() as Array<{ detail: string }>
      const details = plan.map(p => p.detail).join(' ')
      expect(details).toContain('idx_wf_tree_scope')
      expect(details).toContain('COVERING INDEX')
    } finally {
      db.close()
    }
  })

  it('6 张受监控表变更自动递增 dimension_tree_rev，且未分析插入与无关列更新零假失效', () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\ws1', 'ws1')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\ws1', 'ws1')`
          )
          .run(wsId).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension)
         VALUES ('fp1', 'a.txt', 10, '.txt')`
      ).run()
      const pathId = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/omw.1', 'omw.1', 2)`
          )
          .run().lastInsertRowid
      )

      let rev = getTreeRev(db)

      // 1. 插入未分析文件 (is_analyzed = 0)：严禁触发 rev 递增
      const unanalyzedId = Number(
        db
          .prepare(
            `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
             VALUES ('fp1', ?, ?, 'D:\\ws1\\a.txt', 'a.txt', 0, 0, 1)`
          )
          .run(wsId, dirId).lastInsertRowid
      )
      expect(getTreeRev(db)).toBe(rev)

      // 2. 更新无关列 mtime_ms：严禁触发 rev 递增
      db.prepare('UPDATE workspace_files SET mtime_ms = 99999 WHERE id = ?').run(unanalyzedId)
      expect(getTreeRev(db)).toBe(rev)

      // 3. 更新白名单列 is_analyzed = 1：必须递增
      db.prepare('UPDATE workspace_files SET is_analyzed = 1 WHERE id = ?').run(unanalyzedId)
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      // 4. file_tag_relations INSERT / UPDATE(file_fingerprint) / DELETE
      const now = Date.now()
      db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES ('fp1', 'omw.1', 'builtin.content_tags', ?, ?, ?)`
      ).run(pathId, now, now)
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      // 5. file_tags_private INSERT / UPDATE
      db.prepare(
        `INSERT INTO file_tags_private (code, name, parent_codes, source) VALUES ('user.x', 'X', '[]', 'user')`
      ).run()
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      // 6. virtual_directory_files INSERT / UPDATE / DELETE
      const vdId = Number(
        db
          .prepare(`INSERT INTO virtual_directories (workspace_id, name) VALUES (?, 'vd1')`)
          .run(wsId).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO virtual_directory_files (virtual_directory_id, file_id, file_fingerprint, relative_path)
         VALUES (?, ?, 'fp1', '/a.txt')`
      ).run(vdId, unanalyzedId)
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      // 7. pan_cluster_snapshots & user_cluster_overrides
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c1', 'C1', 'tier1', '[]', 'local', ?)`
      ).run(String(wsId), now)
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      db.prepare(
        `INSERT INTO user_cluster_overrides
         (workspace_id, root_group_code, override_id, override_type, target_cluster_id, payload_json, updated_at)
         VALUES (?, 'builtin.content_tags', 'o1', 'rename', 'c1', '{}', ?)`
      ).run(String(wsId), now)
      expect(getTreeRev(db)).toBeGreaterThan(rev)
      rev = getTreeRev(db)

      // 8. 写入 dimension_tree_snapshots 后删除 workspaces：验证 CAST(old.workspace_id AS TEXT) 级联清空 0 残留
      db.prepare(
        `INSERT INTO dimension_tree_snapshots
         (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
         VALUES ('ws:del', ?, ?, 'v1', 'omni_full', ?, ?)`
      ).run(String(wsId), rev, Buffer.from('{}'), now)

      db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(wsId)
      expect(getTreeRev(db)).toBeGreaterThan(rev)

      const snapCount = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM dimension_tree_snapshots WHERE workspace_id = ?')
          .get(String(wsId)) as { cnt: number }
      ).cnt
      const panCount = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM pan_cluster_snapshots WHERE workspace_id = ?')
          .get(String(wsId)) as { cnt: number }
      ).cnt
      const ucoCount = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM user_cluster_overrides WHERE workspace_id = ?')
          .get(String(wsId)) as { cnt: number }
      ).cnt
      expect(snapCount).toBe(0)
      expect(panCount).toBe(0)
      expect(ucoCount).toBe(0)
    } finally {
      db.close()
    }
  })

  it('批量插入 1 万条 is_analyzed = 0 未分析文件零假失效且耗时低开销', () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\ws_bulk', 'ws_bulk')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\ws_bulk', 'ws_bulk')`
          )
          .run(wsId).lastInsertRowid
      )
      const revBefore = getTreeRev(db)
      const insertStmt = db.prepare(
        `INSERT INTO workspace_files (workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, ?, ?, 0, 0, 1)`
      )
      const start = performance.now()
      db.transaction(() => {
        for (let i = 0; i < 10_000; i++) {
          insertStmt.run(wsId, dirId, `D:\\ws_bulk\\f_${i}.txt`, `f_${i}.txt`)
        }
      })()
      const elapsedMs = performance.now() - start
      expect(getTreeRev(db)).toBe(revBefore)
      expect(elapsedMs).toBeLessThan(3000)
    } finally {
      db.close()
    }
  })

  it('既有 version=1 旧库同时缺失 virtual_directory_centroids / tag_embeddings / pan_cluster_snapshots / user_cluster_overrides / dimension_tree_snapshots / 触发器时，ensureDimensionTreeSnapshotTable 原子自愈补全', () => {
    const db = createGenesisDb()
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_dim_rev_ws_delete;
        DROP TRIGGER IF EXISTS trg_dim_rev_pcs_insert;
        DROP TRIGGER IF EXISTS trg_dim_rev_uco_insert;
        DROP TABLE IF EXISTS dimension_tree_snapshots;
        DROP TABLE IF EXISTS pan_cluster_snapshots;
        DROP TABLE IF EXISTS user_cluster_overrides;
        DROP TABLE IF EXISTS tag_embeddings;
        DROP TABLE IF EXISTS virtual_directory_centroids;
      `)

      expect(ensureDimensionTreeSnapshotTable(db)).toBe(true)
      // 二次调用保持幂等，不重复执行 DDL
      expect(ensureDimensionTreeSnapshotTable(db)).toBe(false)

      const objCount = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM sqlite_master
             WHERE (type = 'table' AND name IN ('virtual_directory_centroids', 'tag_embeddings', 'pan_cluster_snapshots', 'user_cluster_overrides', 'dimension_tree_snapshots'))
                OR (type = 'index' AND name = 'idx_vdir_centroids_ws_auto')
                OR (type = 'trigger' AND name IN ('trg_dim_rev_ws_delete', 'trg_dim_rev_pcs_insert', 'trg_dim_rev_uco_insert'))`
          )
          .get() as { cnt: number }
      ).cnt
      expect(objCount).toBe(9)

      // 验证补建后触发器与工作区级联删除均完整生效
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\ws_heal', 'ws_heal')`).run()
          .lastInsertRowid
      )
      const revBefore = getTreeRev(db)
      db.prepare(
        `INSERT INTO dimension_tree_snapshots
         (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
         VALUES ('ws:heal', ?, ?, 'v1', 'omni_full', ?, ?)`
      ).run(String(wsId), revBefore, Buffer.from('{}'), Date.now())

      db.prepare('DELETE FROM workspaces WHERE workspace_id = ?').run(wsId)
      expect(getTreeRev(db)).toBeGreaterThan(revBefore)
      const snapAfter = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM dimension_tree_snapshots WHERE workspace_id = ?')
          .get(String(wsId)) as { cnt: number }
      ).cnt
      expect(snapAfter).toBe(0)
      expect(GENESIS_DIMENSION_TREE_SNAPSHOT_DDL).toContain(
        'CREATE TABLE IF NOT EXISTS dimension_tree_snapshots'
      )
    } finally {
      db.close()
    }
  })

  it('既有 version=1 旧库的 pan_cluster_snapshots 缺少 cluster_path_json 列时，ensureDimensionTreeSnapshotTable 原子按创世 DDL 重建并保留用户覆盖', () => {
    const db = createGenesisDb()
    try {
      const now = Date.now()
      db.prepare(
        `INSERT INTO user_cluster_overrides
         (workspace_id, root_group_code, override_id, override_type, target_cluster_id, payload_json, updated_at)
         VALUES ('ws_keep', 'builtin.content_tags', 'ovr_1', 'rename', 'c1', '{"name":"保留名称"}', ?)`
      ).run(now)
      db.prepare(
        `INSERT INTO dimension_tree_snapshots
         (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
         VALUES ('ws:keep', 'ws_keep', 1, 'v1', 'omni_full', ?, ?)`
      ).run(Buffer.from('{}'), now)

      // 模拟早于 cluster_path_json 字段加入前创建的旧表结构
      db.exec(`
        DROP TABLE IF EXISTS pan_cluster_snapshots;
        CREATE TABLE pan_cluster_snapshots (
          workspace_id                TEXT NOT NULL,
          root_group_code             TEXT NOT NULL,
          media_domain                TEXT NOT NULL,
          cluster_id                  TEXT NOT NULL,
          concept_code                TEXT,
          display_name                TEXT NOT NULL,
          naming_tier                 TEXT NOT NULL,
          centroid_blob               BLOB,
          member_tag_keys_json        TEXT NOT NULL,
          embedding_profile           TEXT NOT NULL,
          updated_at                  INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, root_group_code, media_domain, cluster_id)
        );
      `)

      expect(ensureDimensionTreeSnapshotTable(db)).toBe(true)
      // 二次调用应保持幂等
      expect(ensureDimensionTreeSnapshotTable(db)).toBe(false)

      const cols = db.prepare('PRAGMA table_info(pan_cluster_snapshots)').all() as Array<{
        name: string
      }>
      expect(cols.some(c => c.name === 'cluster_path_json')).toBe(true)

      // 确认用户覆盖表完好保留，旧单层树缓存已清空
      const overrideCnt = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM user_cluster_overrides WHERE override_id = ?')
          .get('ovr_1') as { cnt: number }
      ).cnt
      expect(overrideCnt).toBe(1)

      const staleTreeSnapCnt = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM dimension_tree_snapshots WHERE workspace_id = ?')
          .get('ws_keep') as { cnt: number }
      ).cnt
      expect(staleTreeSnapCnt).toBe(0)

      // 确认重建后的 pan_cluster_snapshots 可写入 cluster_path_json 并触发 dimension_tree_rev 递增
      const revBefore = getTreeRev(db)
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, concept_code, display_name, cluster_path_json, naming_tier, centroid_blob, member_tag_keys_json, embedding_profile, updated_at)
         VALUES ('ws_keep', 'builtin.content_tags', 'image', 'c1', NULL, '风景', '["自然","风景"]', 'llm', NULL, '["k1"]', 'gemma_768', ?)`
      ).run(now)
      expect(getTreeRev(db)).toBe(revBefore + 1)
    } finally {
      db.close()
    }
  })
})
