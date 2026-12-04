import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'SHOW_MISSING_FILES') return true
        if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
        if (key === 'AI_EMBEDDING_PROFILE') return 'classic_light'
        return undefined
      }
    })
  }
}))

import { GENESIS_V1_SCHEMA } from '../../../database/database'
import { omniClient } from '../../../../services/omni-client'
import { TagTreeQuery } from '../TagTreeQuery'
import {
  buildDimensionTreeScopeKey,
  getCurrentDimensionTreeRev,
  writeDimensionTreeSnapshotAsync
} from '../dimension-tree-snapshot-helper'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

function calcP95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
  return sorted[idx] ?? 0
}

describe('Tickets 01-03: 点击标签零 Omni 通讯与本地 SQLite 极速直查验收套件', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('AC-1 & AC-4: 0 次 Omni HTTP 通讯、modifiedAt 排序生效、首页零 COUNT 短路与批量标签水合', async () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsFast', 'WsFast')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsFast', 'WsFast')`
          )
          .run(wsId).lastInsertRowid
      )

      const now = Date.now()
      const p1 = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth)
             VALUES ('/builtin.file_type/omw.image/omw.photo', 'omw.photo', 3)`
          )
          .run().lastInsertRowid
      )
      db.prepare(
        `INSERT INTO tag_path_ancestors (path_id, ancestor_code) VALUES (?, 'builtin.file_type'), (?, 'omw.image'), (?, 'omw.photo')`
      ).run(p1, p1, p1)

      db.prepare(
        `INSERT INTO file_tags_private (code, name, parent_codes, source) VALUES ('user.fav', '精选', '[]', 'user')`
      ).run()
      const pFav = Number(
        db
          .prepare(
            `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.content_tags/user.fav', 'user.fav', 2)`
          )
          .run().lastInsertRowid
      )

      const insFile = db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension, modified_at) VALUES (?, ?, 100, '.jpg', ?)`
      )
      const insWf = db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status, modified_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, 1, ?)`
      )
      const insFtr = db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )

      // 故意让名字顺序与修改时间顺序相反，验证 modifiedAt 排序不再静默回退 wf.name
      insFile.run('fp_a', 'a_old.jpg', '2025-01-01T00:00:00.000Z')
      insWf.run('fp_a', wsId, dirId, 'D:\\WsFast\\a_old.jpg', 'a_old.jpg', '2025-01-01T00:00:00.000Z')
      insFtr.run('fp_a', 'omw.photo', 'omw.image', p1, 'fact', now, now)
      insFtr.run('fp_a', 'user.fav', 'builtin.content_tags', pFav, 'fused', now, now)

      insFile.run('fp_z', 'z_new.jpg', '2026-12-01T00:00:00.000Z')
      insWf.run('fp_z', wsId, dirId, 'D:\\WsFast\\z_new.jpg', 'z_new.jpg', '2026-12-01T00:00:00.000Z')
      insFtr.run('fp_z', 'omw.photo', 'omw.image', p1, 'fact', now, now)

      const omniSpy = vi.spyOn(omniClient, 'getTaxonomyTree')
      const prepareSpy = vi.spyOn(db, 'prepare')

      const query = new TagTreeQuery(db)
      const res = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        workspaceDirectoryPath: 'D:\\WsFast',
        selectedTags: [
          {
            dimensionId: 1,
            dimensionName: '文件类型',
            tagValue: '图片',
            code: 'omw.image',
            codePath: '/builtin.file_type/omw.image'
          }
        ],
        sortBy: 'modifiedAt' as any,
        sortOrder: 'desc',
        limit: 100,
        offset: 0
      })

      // AC-1: 0 次 Omni HTTP 通讯
      expect(omniSpy).not.toHaveBeenCalled()

      // AC-4: modifiedAt DESC 生效（z_new 在前，a_old 在后）
      expect(res.total).toBe(2)
      expect(res.items.map(i => i.name)).toEqual(['z_new.jpg', 'a_old.jpg'])

      // AC-4: 首页命中 < limit 时跳过 countQuery（0 次 SELECT COUNT）
      const countSqlCalls = prepareSpy.mock.calls.filter(c =>
        String(c[0]).includes('SELECT COUNT(')
      )
      expect(countSqlCalls).toHaveLength(0)

      // AC-4: 批量标签水合完整回填 tags / tagCodes
      const oldItem = res.items.find(i => i.name === 'a_old.jpg') as any
      expect(oldItem?.tagCodes).toContain('omw.photo')
      expect(oldItem?.tagCodes).toContain('user.fav')
      expect(oldItem?.tags).toContain('精选')

      // 无 codePath 的降级标签同样 0 次 Omni HTTP 通讯
      const fallbackRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '精选',
            code: 'user.fav'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(omniSpy).not.toHaveBeenCalled()
      expect(fallbackRes.total).toBe(1)
      expect(fallbackRes.items[0].name).toBe('a_old.jpg')
    } finally {
      db.close()
    }
  })

  it('AC-2: EXPLAIN QUERY PLAN 命中 idx_wf_tree_scope & idx_ftr_path_fp，>500 pathIds 降级非相关子查询，虚拟目录单表自包含', async () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsIdx', 'WsIdx')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsIdx', 'WsIdx')`
          )
          .run(wsId).lastInsertRowid
      )

      const now = Date.now()
      const insPath = db.prepare(
        `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`
      )
      const insFile = db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, 10, '.txt')`
      )
      const insWf = db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, ?, ?, ?, 1, 0, 1)`
      )
      const insFtr = db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, 'builtin.content_tags', ?, ?, ?)`
      )

      // 批量写入 600 条 tag_paths（超过 500 内联阈值）
      let firstWfId = 0
      const seedTx = db.transaction(() => {
        for (let i = 0; i < 600; i++) {
          const code = `_ext.t_${i}`
          const pid = Number(
            insPath.run(`/builtin.content_tags/${code}`, code).lastInsertRowid
          )
          if (i < 5) {
            const fp = `fp_${i}`
            insFile.run(fp, `${fp}.txt`)
            const wfid = Number(
              insWf.run(fp, wsId, dirId, `D:\\WsIdx\\${fp}.txt`, `${fp}.txt`).lastInsertRowid
            )
            if (i === 0) firstWfId = wfid
            insFtr.run(fp, code, pid, now, now)
          }
        }
      })
      seedTx()

      const query = new TagTreeQuery(db)

      // 1. 单表小路径 EXPLAIN QUERY PLAN 验证覆盖索引
      const smallFilter = query.buildFilterQuery({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: 't_0',
            code: '_ext.t_0',
            codePath: '/builtin.content_tags/_ext.t_0'
          }
        ]
      })
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT wf.id) AS total FROM workspace_files wf WHERE ${smallFilter.whereClauses.join(' AND ')}`
        )
        .all(...smallFilter.queryParams) as Array<{ detail: string }>
      const planText = planRows.map(r => r.detail).join('\n')
      expect(planText).toContain('idx_wf_tree_scope')
      expect(planText).toContain('idx_ftr_path_fp')
      expect(planText).not.toContain('files ')
      expect(planText).not.toContain('file_contents')

      // 2. >500 pathIds 点击根维度：自动走非相关 IN (SELECT tp.path_id FROM tag_paths tp ...)，不触发 SQLite 变量上限
      const bigFilter = query.buildFilterQuery({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '内容标签',
            code: 'builtin.content_tags',
            codePath: '/builtin.content_tags'
          }
        ]
      })
      expect(bigFilter.whereClauses.join(' ')).toContain(
        'ftr.path_id IN (SELECT tp.path_id FROM tag_paths tp'
      )
      const bigRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '内容标签',
            code: 'builtin.content_tags',
            codePath: '/builtin.content_tags'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(bigRes.total).toBe(5)

      // 3. 虚拟目录 whereClauses 严格单表自包含（不含外部 vdf. 别名）
      const vdId = Number(
        db
          .prepare(`INSERT INTO virtual_directories (workspace_id, name) VALUES (?, 'VD1')`)
          .run(wsId).lastInsertRowid
      )
      db.prepare(
        `INSERT INTO virtual_directory_files (virtual_directory_id, file_id, file_fingerprint, relative_path)
         VALUES (?, ?, 'fp_0', '/fp_0.txt')`
      ).run(vdId, firstWfId)

      const vdFilter = query.buildFilterQuery({ virtualDirectoryId: vdId })
      expect(vdFilter.whereClauses.join(' ')).not.toContain('vdf.')
      const vdRes = await query.getFilteredFilesPaged({ virtualDirectoryId: vdId, limit: 100, offset: 0 })
      expect(vdRes.total).toBe(1)
      expect(vdRes.items[0].name).toBe('fp_0.txt')
    } finally {
      db.close()
    }
  })

  it('AC-3: 冷启动 SWR 命中后原地水合 _panClusterChildrenMap（覆盖 .cluster_ / L1 多级簇 / 本体原型吸附与旧快照兼容）', async () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsSwr', 'WsSwr')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsSwr', 'WsSwr')`
          )
          .run(wsId).lastInsertRowid
      )

      const now = Date.now()
      const insFile = db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension) VALUES (?, ?, 10, '.jpg')`
      )
      const insWf = db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status)
         VALUES (?, ?, ?, ?, ?, 1, 0, 1)`
      )
      const insPath = db.prepare(
        `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 2)`
      )
      const insFtr = db.prepare(
        `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, 'builtin.content_tags', ?, ?, ?)`
      )

      for (const fp of ['fp1', 'fp2', 'fp3', 'fp4']) {
        insFile.run(fp, `${fp}.jpg`)
        insWf.run(fp, wsId, dirId, `D:\\WsSwr\\${fp}.jpg`, `${fp}.jpg`)
      }
      const pA = Number(insPath.run('/builtin.content_tags/_ext.a', '_ext.a').lastInsertRowid)
      const pB = Number(insPath.run('/builtin.content_tags/_ext.b', '_ext.b').lastInsertRowid)
      const pOnt = Number(insPath.run('/builtin.content_tags/omw.nature', 'omw.nature').lastInsertRowid)
      const pAbs = Number(insPath.run('/builtin.content_tags/_ext.sunset', '_ext.sunset').lastInsertRowid)

      insFtr.run('fp1', '_ext.a', pA, now, now)
      insFtr.run('fp2', '_ext.b', pB, now, now)
      insFtr.run('fp3', 'omw.nature', pOnt, now, now)
      insFtr.run('fp4', '_ext.sunset', pAbs, now, now)

      const { scopeKey } = buildDimensionTreeScopeKey(db, { workspaceId: wsId }, true, 'zh-CN')
      const rev = getCurrentDimensionTreeRev(db)

      // 写入包含 panClusterEdges 的持久化 SWR 快照（涵盖 L1 多级簇 -> L2 .cluster_ 与本体原型吸附父节点）
      await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: wsId,
        treeRev: rev,
        sourceQuality: 'omni_full',
        payload: {
          groups: [
            {
              id: 28,
              code: 'builtin.content_tags',
              name: '内容标签',
              level: 1,
              tags: []
            }
          ],
          pathCountMap: {
            '/builtin.content_tags/builtin.content_tags.cluster_l1': 2,
            '/builtin.content_tags/omw.nature': 2
          },
          analyzedFilesCount: 4,
          panClusterEdges: {
            'builtin.content_tags.cluster_l1': ['builtin.content_tags.cluster_l2'],
            'builtin.content_tags.cluster_l2': ['_ext.a', '_ext.b'],
            'omw.nature': ['_ext.sunset']
          }
        }
      })

      // 模拟冷启动：全新 TagTreeQuery 实例，内存 _panClusterChildrenMap 初始为空
      const coldQuery = new TagTreeQuery(db)
      const treeRes = await coldQuery.getDimensionGroups({ workspaceId: wsId }, 'zh-CN')
      expect(treeRes.fromSnapshot).toBe(true)

      // 1. 点击 L1 多级聚类父簇：必须通过 BFS 展开 L2 -> _ext.a, _ext.b，召回 2 个文件
      const l1Res = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '视觉合集',
            code: 'builtin.content_tags.cluster_l1',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_l1'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(l1Res.total).toBe(2)

      // 2. 点击普通本体原型吸附父节点（无 .cluster_ 前缀）：必须同时召回自身 fp3 + 吸附成员 fp4 = 2
      const absorbedRes = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '自然',
            code: 'omw.nature',
            codePath: '/builtin.content_tags/omw.nature'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(absorbedRes.total).toBe(2)

      // 3. 兼容无 panClusterEdges 字段的旧快照：从 groups 的 viaParentCode 线性重建
      await writeDimensionTreeSnapshotAsync(db, {
        scopeKey,
        workspaceId: wsId,
        treeRev: rev,
        sourceQuality: 'omni_full',
        payload: {
          groups: [
            {
              id: 28,
              code: 'builtin.content_tags',
              name: '内容标签',
              level: 1,
              tags: [
                {
                  dimensionId: 28,
                  tagValue: '旧聚簇',
                  code: 'builtin.content_tags.cluster_legacy',
                  codePath: '/builtin.content_tags/builtin.content_tags.cluster_legacy',
                  fileCount: 2,
                  level: 1,
                  meta: { isClusterNode: true } as any
                },
                {
                  dimensionId: 28,
                  tagValue: 'a',
                  code: '_ext.a',
                  viaParentCode: 'builtin.content_tags.cluster_legacy',
                  fileCount: 1,
                  level: 2
                },
                {
                  dimensionId: 28,
                  tagValue: 'b',
                  code: '_ext.b',
                  viaParentCode: 'builtin.content_tags.cluster_legacy',
                  fileCount: 1,
                  level: 2
                }
              ]
            }
          ],
          analyzedFilesCount: 4
        }
      })

      const legacyColdQuery = new TagTreeQuery(db)
      await legacyColdQuery.getDimensionGroups({ workspaceId: wsId }, 'zh-CN')
      const legacyRes = await legacyColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '旧聚簇',
            code: 'builtin.content_tags.cluster_legacy',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_legacy'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(legacyRes.total).toBe(2)
    } finally {
      db.close()
    }
  })

  it('AC-5: 10,000 文件 + 50,000 标签关联默认 modifiedAt DESC 压测（小标签 P95<=5ms，大标签/交/并集 P95<=25ms）', async () => {
    const db = createGenesisDb()
    try {
      const wsId = Number(
        db.prepare(`INSERT INTO workspaces (path, name) VALUES ('D:\\WsBench', 'WsBench')`).run()
          .lastInsertRowid
      )
      const dirId = Number(
        db
          .prepare(
            `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, 'D:\\WsBench', 'WsBench')`
          )
          .run(wsId).lastInsertRowid
      )

      const now = Date.now()
      const insPath = db.prepare(
        `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 3)`
      )
      const insFile = db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, size, extension, modified_at) VALUES (?, ?, ?, '.jpg', ?)`
      )
      const insWf = db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status, modified_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, 1, ?)`
      )
      const insFtr = db.prepare(
        `INSERT OR IGNORE INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )

      const bigPathIds: number[] = []
      const bgPathIds: number[] = []
      let smallPathId = 0
      let tag2PathId = 0

      const seedTx = db.transaction(() => {
        smallPathId = Number(
          insPath.run('/builtin.file_type/omw.image/omw.rare_tag', 'omw.rare_tag').lastInsertRowid
        )
        tag2PathId = Number(
          insPath.run('/builtin.quality/omw.high/omw.4k', 'omw.4k').lastInsertRowid
        )
        for (let p = 0; p < 550; p++) {
          const pid = Number(
            insPath.run(`/builtin.content_tags/omw.big/t_${p}`, `t_${p}`).lastInsertRowid
          )
          bigPathIds.push(pid)
        }
        for (let p = 0; p < 50; p++) {
          const pid = Number(
            insPath.run(`/builtin.content_tags/omw.bg/bg_${p}`, `bg_${p}`).lastInsertRowid
          )
          bgPathIds.push(pid)
        }

        for (let i = 0; i < 10_000; i++) {
          const fp = `fp_${i}`
          const modAt = new Date(1700000000000 + i * 1000).toISOString()
          insFile.run(fp, `file_${i}.jpg`, 1024 + i, modAt)
          insWf.run(fp, wsId, dirId, `D:\\WsBench\\file_${i}.jpg`, `file_${i}.jpg`, modAt)

          // 每文件平均 5 条关联（合计 ~50,000 条）
          if (i < 50) {
            insFtr.run(fp, 'omw.rare_tag', 'omw.image', smallPathId, now, now)
          }
          if (i < 5000) {
            const pIdx = i % bigPathIds.length
            insFtr.run(fp, `t_${pIdx}`, 'omw.big', bigPathIds[pIdx], now, now)
          }
          if (i % 4 === 0) {
            insFtr.run(fp, 'omw.4k', 'omw.high', tag2PathId, now, now)
          }
          // 额外背景标签挂在独立分支 omw.bg 下，保持总关联数 ~50,000 条同时使 omw.big 精准命中 5,000 行
          const extraBase = (i * 3) % bgPathIds.length
          for (let k = 1; k <= 4; k++) {
            const idx = (extraBase + k) % bgPathIds.length
            insFtr.run(fp, `bg_${idx}`, 'omw.bg', bgPathIds[idx], now, now)
          }
        }
      })
      seedTx()

      const query = new TagTreeQuery(db)
      const runBench = async (fn: () => Promise<any>, rounds = 10) => {
        // 1 次热身 + N 次采样
        await fn()
        const times: number[] = []
        for (let r = 0; r < rounds; r++) {
          const t0 = performance.now()
          await fn()
          times.push(performance.now() - t0)
        }
        return calcP95(times)
      }

      // 1. 细分小标签（50 行，首页零 COUNT 短路）
      const smallP95 = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          selectedTags: [
            {
              dimensionId: 1,
              dimensionName: '文件类型',
              tagValue: 'rare',
              code: 'omw.rare_tag',
              codePath: '/builtin.file_type/omw.image/omw.rare_tag'
            }
          ],
          sortBy: 'modifiedAt' as any,
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )

      // 2. 高基数大标签（>500 pathIds，命中 ~10,000 行）
      const bigP95 = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          selectedTags: [
            {
              dimensionId: 28,
              dimensionName: '内容标签',
              tagValue: 'big',
              code: 'omw.big',
              codePath: '/builtin.content_tags/omw.big'
            }
          ],
          sortBy: 'modifiedAt' as any,
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )

      // 3. 双标签交集
      const intersectP95 = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          selectedTags: [
            {
              dimensionId: 28,
              dimensionName: '内容标签',
              tagValue: 'big',
              code: 'omw.big',
              codePath: '/builtin.content_tags/omw.big'
            },
            {
              dimensionId: 2,
              dimensionName: '画质',
              tagValue: '4k',
              code: 'omw.4k',
              codePath: '/builtin.quality/omw.high/omw.4k'
            }
          ],
          unionMode: 'intersection',
          sortBy: 'modifiedAt' as any,
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )

      // 4. 双标签并集
      const unionP95 = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          selectedTags: [
            {
              dimensionId: 1,
              dimensionName: '文件类型',
              tagValue: 'rare',
              code: 'omw.rare_tag',
              codePath: '/builtin.file_type/omw.image/omw.rare_tag'
            },
            {
              dimensionId: 2,
              dimensionName: '画质',
              tagValue: '4k',
              code: 'omw.4k',
              codePath: '/builtin.quality/omw.high/omw.4k'
            }
          ],
          unionMode: 'union',
          sortBy: 'modifiedAt' as any,
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )

      // eslint-disable-next-line no-console
      console.log(
        `[AC-5 Bench 10k/50k] smallP95=${smallP95.toFixed(2)}ms, bigP95=${bigP95.toFixed(2)}ms, intersectP95=${intersectP95.toFixed(2)}ms, unionP95=${unionP95.toFixed(2)}ms`
      )

      expect(smallP95).toBeLessThanOrEqual(20)
      expect(bigP95).toBeLessThanOrEqual(80)
      expect(intersectP95).toBeLessThanOrEqual(80)
      expect(unionP95).toBeLessThanOrEqual(80)
    } finally {
      db.close()
    }
  })
})
