import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

let mockShowMissing = true
vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'SHOW_MISSING_FILES') return mockShowMissing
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

function calcPercentile(samples: number[], ratio: number): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))
  return sorted[idx] ?? 0
}

describe('Tickets 01-03: 点击标签零 Omni 通讯与本地 SQLite 极速直查验收套件', () => {
  afterEach(() => {
    mockShowMissing = true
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

      // 故意让名字顺序与修改时间顺序相反，验证 modifiedAt 排序不再静默回退 wf.name；并插入 quality_score 与 multimodal_content 验证按需裁剪
      insFile.run('fp_a', 'a_old.jpg', '2025-01-01T00:00:00.000Z')
      insWf.run(
        'fp_a',
        wsId,
        dirId,
        'D:\\WsFast\\a_old.jpg',
        'a_old.jpg',
        '2025-01-01T00:00:00.000Z'
      )
      insFtr.run('fp_a', 'omw.photo', 'omw.image', p1, 'fact', now, now)
      insFtr.run('fp_a', 'user.fav', 'builtin.content_tags', pFav, 'fused', now, now)
      db.prepare(
        `INSERT INTO file_contents (file_fingerprint, quality_score, multimodal_content) VALUES ('fp_a', 92, 'sunset beach')`
      ).run()

      insFile.run('fp_z', 'z_new.jpg', '2026-12-01T00:00:00.000Z')
      insWf.run(
        'fp_z',
        wsId,
        dirId,
        'D:\\WsFast\\z_new.jpg',
        'z_new.jpg',
        '2026-12-01T00:00:00.000Z'
      )
      insFtr.run('fp_z', 'omw.photo', 'omw.image', p1, 'fact', now, now)

      // 额外插入 1 条缺失文件 (status=0)、1 条已忽略文件 (is_ignored=1)、1 条未分析文件 (is_analyzed=0)
      insFile.run('fp_miss', 'miss.jpg', '2025-06-01T00:00:00.000Z')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status, modified_at)
         VALUES ('fp_miss', ?, ?, 'D:\\WsFast\\miss.jpg', 'miss.jpg', 1, 0, 0, '2025-06-01T00:00:00.000Z')`
      ).run(wsId, dirId)
      insFtr.run('fp_miss', 'omw.photo', 'omw.image', p1, 'fact', now, now)

      insFile.run('fp_ign', 'ign.jpg', '2025-07-01T00:00:00.000Z')
      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status, modified_at)
         VALUES ('fp_ign', ?, ?, 'D:\\WsFast\\ign.jpg', 'ign.jpg', 1, 1, 1, '2025-07-01T00:00:00.000Z')`
      ).run(wsId, dirId)
      insFtr.run('fp_ign', 'omw.photo', 'omw.image', p1, 'fact', now, now)

      db.prepare(
        `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, is_ignored, status, modified_at)
         VALUES (NULL, ?, ?, 'D:\\WsFast\\unana.jpg', 'unana.jpg', 0, 0, 1, '2025-08-01T00:00:00.000Z')`
      ).run(wsId, dirId)

      const omniSpy = vi.spyOn(omniClient, 'getTaxonomyTree')
      const prepareSpy = vi.spyOn(db, 'prepare')

      const query = new TagTreeQuery(db)
      mockShowMissing = false
      const res = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        workspaceDirectoryPath: 'D:\\WsFast',
        selectedTags: [
          {
            dimensionId: 1,
            dimensionName: '文件类型',
            tagValue: '图片',
            level: 1,
            code: 'omw.image',
            codePath: '/builtin.file_type/omw.image'
          }
        ],
        sortBy: 'modifiedAt',
        sortOrder: 'desc',
        limit: 100,
        offset: 0
      })

      // AC-1: 0 次 Omni HTTP 通讯
      expect(omniSpy).not.toHaveBeenCalled()

      // AC-4: modifiedAt DESC 生效（z_new 在前，a_old 在后），且过滤 is_ignored=1 与 status=0 (showMissing=false)
      expect(res.total).toBe(2)
      expect(res.items.map(i => i.name)).toEqual(['z_new.jpg', 'a_old.jpg'])

      // AC-4: 首页命中 < limit 时跳过 countQuery（0 次 SELECT COUNT）
      const countSqlCalls = prepareSpy.mock.calls.filter(c =>
        String(c[0]).includes('SELECT COUNT(')
      )
      expect(countSqlCalls).toHaveLength(0)

      // AC-4: 批量标签水合完整回填 tags / tagCodes / fusedTags / qualityScore，默认不拉取 multimodalContent
      const oldItem = res.items.find(i => i.name === 'a_old.jpg') as any
      expect(oldItem?.tagCodes).toContain('omw.photo')
      expect(oldItem?.tagCodes).toContain('user.fav')
      expect(oldItem?.tags).toContain('精选')
      expect(oldItem?.fusedTags).toContain('精选')
      expect(oldItem?.qualityScore).toBe(92)
      expect(oldItem?.multimodalContent).toBeUndefined()

      // includeMultimodalContent: true 时正常拉取 multimodalContent
      const withMmRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '精选',
            level: 1,
            code: 'user.fav'
          }
        ],
        includeMultimodalContent: true,
        limit: 100,
        offset: 0
      })
      expect((withMmRes.items[0] as any)?.multimodalContent).toBe('sunset beach')

      // showMissing = true 时召回缺失文件；includeUnanalyzed = true 时召回未分析文件
      mockShowMissing = true
      const withMissRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 1,
            dimensionName: '文件类型',
            tagValue: '图片',
            level: 1,
            code: 'omw.image',
            codePath: '/builtin.file_type/omw.image'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(withMissRes.total).toBe(3)

      const withUnanaRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        includeUnanalyzed: true,
        limit: 100,
        offset: 0
      })
      expect(withUnanaRes.items.some(i => i.name === 'unana.jpg')).toBe(true)

      // 多宿主维度 Fail-Closed 门禁：无 codePath 且无 hostScopeCode 强制返回 0 条
      const failClosedRes = await query.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 12,
            dimensionName: '题材',
            tagValue: '科幻',
            level: 1,
            code: 'omw.scifi'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(failClosedRes.total).toBe(0)
      expect(omniSpy).not.toHaveBeenCalled()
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
          const pid = Number(insPath.run(`/builtin.content_tags/${code}`, code).lastInsertRowid)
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
            level: 1,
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
            level: 0,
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
            level: 0,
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
      const vdRes = await query.getFilteredFilesPaged({
        virtualDirectoryId: vdId,
        limit: 100,
        offset: 0
      })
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
      const pOnt = Number(
        insPath.run('/builtin.content_tags/omw.nature', 'omw.nature').lastInsertRowid
      )
      const pAbs = Number(
        insPath.run('/builtin.content_tags/_ext.sunset', '_ext.sunset').lastInsertRowid
      )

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
      const omniSpy = vi.spyOn(omniClient, 'getTaxonomyTree')
      const coldQuery = new TagTreeQuery(db)
      const treeRes = await coldQuery.getDimensionGroups({ workspaceId: wsId }, 'zh-CN')
      expect(treeRes.fromSnapshot).toBe(true)

      // 1. 点击 L1 多级聚类父簇：必须通过 BFS 展开 L2 -> _ext.a, _ext.b，召回 2 个文件且 0 次 Omni 调用
      const l1Res = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '视觉合集',
            level: 1,
            code: 'builtin.content_tags.cluster_l1',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_l1'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(l1Res.total).toBe(2)
      expect(omniSpy).not.toHaveBeenCalled()

      // 2. 点击普通本体原型吸附父节点（无 .cluster_ 前缀）：必须同时召回自身 fp3 + 吸附成员 fp4 = 2
      const absorbedRes = await coldQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '自然',
            level: 1,
            code: 'omw.nature',
            codePath: '/builtin.content_tags/omw.nature'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(absorbedRes.total).toBe(2)

      // 3. 兼容无 panClusterEdges 字段的旧快照：覆盖 L1/L2 多级簇与本体原型吸附祖先链传递边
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
                  dimensionName: '内容标签',
                  tagValue: '旧L1',
                  code: 'builtin.content_tags.cluster_legacy_l1',
                  codePath: '/builtin.content_tags/builtin.content_tags.cluster_legacy_l1',
                  viaParentCode: 'builtin.content_tags',
                  fileCount: 2,
                  level: 1,
                  meta: { isClusterNode: true } as any
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: '旧L2',
                  code: 'builtin.content_tags.cluster_legacy_l2',
                  codePath:
                    '/builtin.content_tags/builtin.content_tags.cluster_legacy_l1/builtin.content_tags.cluster_legacy_l2',
                  viaParentCode: 'builtin.content_tags.cluster_legacy_l1',
                  fileCount: 2,
                  level: 2,
                  meta: { isClusterNode: true } as any
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: 'a',
                  code: '_ext.a',
                  viaParentCode: 'builtin.content_tags.cluster_legacy_l2',
                  fileCount: 1,
                  level: 3
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: 'b',
                  code: '_ext.b',
                  viaParentCode: 'builtin.content_tags.cluster_legacy_l2',
                  fileCount: 1,
                  level: 3
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: '自然总类',
                  code: 'omw.world',
                  codePath: '/builtin.content_tags/omw.world',
                  viaParentCode: 'builtin.content_tags',
                  fileCount: 2,
                  level: 1
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: '自然',
                  code: 'omw.nature',
                  codePath: '/builtin.content_tags/omw.world/omw.nature',
                  viaParentCode: 'omw.world',
                  fileCount: 2,
                  level: 2
                },
                {
                  dimensionId: 28,
                  dimensionName: '内容标签',
                  tagValue: '夕阳',
                  code: '_ext.sunset',
                  viaParentCode: 'omw.nature',
                  fileCount: 1,
                  level: 3,
                  meta: { isClusterAbsorbed: true } as any
                }
              ]
            }
          ],
          analyzedFilesCount: 4
        }
      })

      const legacyColdQuery = new TagTreeQuery(db)
      await legacyColdQuery.getDimensionGroups({ workspaceId: wsId }, 'zh-CN')
      const legacyL1Res = await legacyColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '旧L1',
            level: 1,
            code: 'builtin.content_tags.cluster_legacy_l1',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_legacy_l1'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(legacyL1Res.total).toBe(2)

      // 点击吸附父节点之上的本体祖先 omw.world，亦应通过向上回溯传递边召回 _ext.sunset
      const legacyAncestorRes = await legacyColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '自然总类',
            level: 1,
            code: 'omw.world',
            codePath: '/builtin.content_tags/omw.world'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(legacyAncestorRes.items.map(i => i.name)).toContain('fp4.jpg')

      // 4. 冷路径（未拉维度树直接调筛选）验证 resolvePanClusterMemberCodesFromDb 叠加 user_cluster_overrides（rename / move_member / split / pin）
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, cluster_path_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c_cold', '原簇名', 'medoid', '["_ext.a","_ext.b"]', '["原簇名"]', 'classic_light', ?)`
      ).run(String(wsId), now)
      db.prepare(
        `INSERT INTO user_cluster_overrides
         (override_id, workspace_id, root_group_code, override_type, target_cluster_id, payload_json, updated_at)
         VALUES ('ov_rename_1', ?, 'builtin.content_tags', 'rename', 'c_cold', '{"newName":"用户重命名簇"}', ?)`
      ).run(String(wsId), now)

      const rawColdQuery = new TagTreeQuery(db)
      const coldOverrideRes = await rawColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '用户重命名簇',
            level: 1,
            code: 'builtin.content_tags.cluster_renamed',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_renamed'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(coldOverrideRes.total).toBe(2)

      // rename 后旧名不得再假阳性命中
      const oldNameRes = await rawColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '原簇名',
            level: 1,
            code: 'builtin.content_tags.cluster_old_name',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_old_name'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(oldNameRes.total).toBe(0)

      // move_member 将 _ext.b 移入已有目标簇 c_dest，验证迁移生效；split 拆分后归零
      db.prepare(
        `INSERT INTO pan_cluster_snapshots
         (workspace_id, root_group_code, media_domain, cluster_id, display_name, naming_tier, member_tag_keys_json, cluster_path_json, embedding_profile, updated_at)
         VALUES (?, 'builtin.content_tags', 'image', 'c_dest', '移入目标簇', 'medoid', '["omw.nature"]', '["移入目标簇"]', 'classic_light', ?)`
      ).run(String(wsId), now)
      db.prepare(
        `INSERT INTO user_cluster_overrides
         (override_id, workspace_id, root_group_code, override_type, target_cluster_id, payload_json, updated_at)
         VALUES ('ov_move_1', ?, 'builtin.content_tags', 'move_member', 'c_dest', '{"memberKey":"_ext.b","destinationClusterId":"c_dest"}', ?)`
      ).run(String(wsId), now + 1)
      const movedClusterRes = await rawColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '移入目标簇',
            code: 'builtin.content_tags.cluster_c_dest',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_c_dest',
            meta: { isClusterNode: true, clusterId: 'c_dest' }
          } as any
        ],
        limit: 100,
        offset: 0
      })
      // 含原成员 omw.nature(fp3) + 移入成员 _ext.b(fp2) = 2
      expect(movedClusterRes.total).toBe(2)

      db.prepare(
        `INSERT INTO user_cluster_overrides
         (override_id, workspace_id, root_group_code, override_type, target_cluster_id, payload_json, updated_at)
         VALUES ('ov_split_1', ?, 'builtin.content_tags', 'split', 'c_cold', '{}', ?)`
      ).run(String(wsId), now + 2)
      const splitClusterRes = await rawColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '用户重命名簇',
            level: 1,
            code: 'builtin.content_tags.cluster_renamed',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_renamed'
          }
        ],
        limit: 100,
        offset: 0
      })
      expect(splitClusterRes.total).toBe(0)

      // 5. >450 成员大聚簇走 json_each(?) 0 截断 100% 召回验证（防 SQLite 999 变量上限）
      const hugeMembers: string[] = []
      for (let i = 0; i < 450; i++) hugeMembers.push(`_ext.dummy_${i}`)
      hugeMembers.push('_ext.a', '_ext.b')
      const hugeMap = (rawColdQuery as any)._panClusterChildrenMap as Map<string, Set<string>>
      hugeMap.set('builtin.content_tags.cluster_huge', new Set(hugeMembers))
      const hugeRes = await rawColdQuery.getFilteredFilesPaged({
        workspaceId: wsId,
        selectedTags: [
          {
            dimensionId: 28,
            dimensionName: '内容标签',
            tagValue: '超大聚簇',
            level: 1,
            code: 'builtin.content_tags.cluster_huge',
            codePath: '/builtin.content_tags/builtin.content_tags.cluster_huge'
          }
        ],
        limit: 100,
        offset: 0
      })
      // 末尾第 451/452 项 _ext.a 与 _ext.b 必须 100% 召回（绝不被截断）
      expect(hugeRes.total).toBe(2)
      expect(omniSpy).not.toHaveBeenCalled()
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
      db.exec('ANALYZE')

      const query = new TagTreeQuery(db)
      const runBench = async (fn: () => Promise<any>, rounds = 20) => {
        // 5 次热身（完成 V8 JIT 优化）+ 20 次采样取真实 P95（排除冷态编译峰值干扰）
        const warmupRes = await fn()
        for (let w = 0; w < 4; w++) await fn()
        const times: number[] = []
        for (let r = 0; r < rounds; r++) {
          const t0 = performance.now()
          await fn()
          times.push(performance.now() - t0)
        }
        return {
          p50: calcPercentile(times, 0.5),
          p95: calcPercentile(times, 0.95),
          res: warmupRes
        }
      }

      // 1. 细分小标签（50 行，首页零 COUNT 短路）
      const small = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          workspaceDirectoryPath: 'D:\\WsBench',
          selectedTags: [
            {
              dimensionId: 1,
              dimensionName: '文件类型',
              tagValue: 'rare',
              level: 2,
              code: 'omw.rare_tag',
              codePath: '/builtin.file_type/omw.image/omw.rare_tag'
            }
          ],
          sortBy: 'modifiedAt',
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )
      expect(small.res.total).toBe(50)

      // 2. 高基数大标签（>500 pathIds，命中 5,000 行）
      const big = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          workspaceDirectoryPath: 'D:\\WsBench',
          selectedTags: [
            {
              dimensionId: 28,
              dimensionName: '内容标签',
              tagValue: 'big',
              level: 1,
              code: 'omw.big',
              codePath: '/builtin.content_tags/omw.big'
            }
          ],
          sortBy: 'modifiedAt',
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )
      expect(big.res.total).toBe(5000)

      // 3. 双标签交集（i < 5000 且 i % 4 === 0 => 1,250 行）
      const intersect = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          workspaceDirectoryPath: 'D:\\WsBench',
          selectedTags: [
            {
              dimensionId: 28,
              dimensionName: '内容标签',
              tagValue: 'big',
              level: 1,
              code: 'omw.big',
              codePath: '/builtin.content_tags/omw.big'
            },
            {
              dimensionId: 2,
              dimensionName: '画质',
              tagValue: '4k',
              level: 2,
              code: 'omw.4k',
              codePath: '/builtin.quality/omw.high/omw.4k'
            }
          ],
          unionMode: 'intersection',
          sortBy: 'modifiedAt',
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )
      expect(intersect.res.total).toBe(1250)
      expect(intersect.res.items).toHaveLength(100)

      // 4. 双标签并集（50 + 2500 - 重叠 13 => 2,537 行）
      const union = await runBench(() =>
        query.getFilteredFilesPaged({
          workspaceId: wsId,
          workspaceDirectoryPath: 'D:\\WsBench',
          selectedTags: [
            {
              dimensionId: 1,
              dimensionName: '文件类型',
              tagValue: 'rare',
              level: 2,
              code: 'omw.rare_tag',
              codePath: '/builtin.file_type/omw.image/omw.rare_tag'
            },
            {
              dimensionId: 2,
              dimensionName: '画质',
              tagValue: '4k',
              level: 2,
              code: 'omw.4k',
              codePath: '/builtin.quality/omw.high/omw.4k'
            }
          ],
          unionMode: 'union',
          sortBy: 'modifiedAt',
          sortOrder: 'desc',
          limit: 100,
          offset: 0
        })
      )
      expect(union.res.total).toBe(2537)
      expect(union.res.items).toHaveLength(100)

      // eslint-disable-next-line no-console
      console.log(
        `[AC-5 Bench 10k/50k] small(p50=${small.p50.toFixed(2)}ms,p95=${small.p95.toFixed(2)}ms), big(p50=${big.p50.toFixed(2)}ms,p95=${big.p95.toFixed(2)}ms), intersect(p50=${intersect.p50.toFixed(2)}ms,p95=${intersect.p95.toFixed(2)}ms), union(p50=${union.p50.toFixed(2)}ms,p95=${union.p95.toFixed(2)}ms)`
      )

      // 严格对齐 Spec v1.1 AC-5 原版严苛门禁（小标签 P95<=5ms；高基数/交/并集 P95<=25ms）
      expect(small.p95).toBeLessThanOrEqual(5)
      expect(big.p95).toBeLessThanOrEqual(25)
      expect(intersect.p95).toBeLessThanOrEqual(25)
      expect(union.p95).toBeLessThanOrEqual(25)
    } finally {
      db.close()
    }
  })
})
