import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

import Database from 'better-sqlite3'
import { concept, DIMENSION_CODES, ensureTagPath } from '@firefly/shared'
import {
  GENESIS_V1_SCHEMA,
  migrations,
  runV5FileTypeExtensionCleanupMigration,
  V5_FILE_TYPE_EXTENSION_CLEANUP_MIGRATION_VERSION
} from '../database'

function createGenesisDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  // 模拟存量 V4 库（user_version = 4，尚无 version=5 迁移记录）
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    INSERT OR REPLACE INTO schema_migrations (version, name, applied_at)
    VALUES (4, 'v4_wemm_av_deep_enhancement', ${Date.now()});
  `)
  db.pragma('user_version = 4')
  db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:/ws', 'ws')`).run()
  db.prepare(
    `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:/ws', 'ws')`
  ).run()
  return db
}

function insertFile(
  db: Database.Database,
  fp: string,
  extension: string,
  fileGroup: string | null,
  paths: string[] = []
) {
  db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
    fp,
    extension,
    fileGroup
  )
  const stmtWf = db.prepare(
    `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
     VALUES (?, 1, 1, ?, ?)`
  )
  for (const p of paths) {
    const name = p.split(/[\\/]/).pop() || 'file'
    stmtWf.run(fp, p, name)
  }
}

function insertRelation(
  db: Database.Database,
  fp: string,
  tagCode: string,
  viaParentCode: string,
  codePath: string,
  tagGroup: string,
  source: 'ai' | 'user' | 'rule'
): number {
  const pathId = ensureTagPath(db, codePath, tagCode)
  const now = Date.now()
  db.prepare(
    `INSERT INTO file_tag_relations
      (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0.9, ?, 0, ?, ?)`
  ).run(fp, tagCode, viaParentCode, pathId, tagGroup, source, now, now)
  return pathId
}

describe('AC-7: Migration v5 存量脏数据自愈迁移（零 Schema 变更 / 模型 B）', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createGenesisDb()
  })

  afterEach(() => {
    db.close()
  })

  it('Phase 0 双分支直删 AI 物理码与非 fact 回弹，永不触碰 fact，且保留合法纯语义标签', () => {
    insertFile(db, 'fp-lnk', '.lnk', 'application', ['D:/ws/Google Docs.lnk'])
    insertFile(db, 'fp-doc', '.doc', 'document', ['D:/ws/report.doc'])

    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const docPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`
    const contentDocPath = `/${DIMENSION_CODES.CONTENT_TAGS}/${docCode}`
    const semanticPath = `/${DIMENSION_CODES.CONTENT_TAGS}/_ext.project_notes`

    // 1. AI 来源物理扩展名 -> Phase 0 删除
    insertRelation(db, 'fp-lnk', docCode, docExtDim, docPath, 'ai', 'ai')
    // 2. 非 fact 的 /builtin.content_tags/builtin.doc 回弹（fused / ''）-> Phase 0 删除
    insertRelation(
      db,
      'fp-lnk',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      contentDocPath,
      'fused',
      'ai'
    )
    insertRelation(db, 'fp-doc', docCode, DIMENSION_CODES.CONTENT_TAGS, contentDocPath, '', 'ai')
    // 3. 合法 .doc 的 fact 物理扩展名（含正路与 /builtin.content_tags/ 唯一兜底行）-> Phase 0 永不触碰，Phase 2 校验合法保留
    insertRelation(db, 'fp-doc', docCode, docExtDim, docPath, 'fact', 'rule')
    insertFile(db, 'fp-doc-fallback', '.doc', 'document', ['D:/ws/legacy.doc'])
    insertRelation(
      db,
      'fp-doc-fallback',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      contentDocPath,
      'fact',
      'rule'
    )
    // 4. 非法 .lnk 在 /builtin.content_tags/builtin.doc 上的 fact 行 -> Phase 0 不触碰，Phase 2 精准删除
    insertFile(db, 'fp-lnk-fact', '.lnk', 'application', ['D:/ws/fact.lnk'])
    insertRelation(
      db,
      'fp-lnk-fact',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      contentDocPath,
      'fact',
      'rule'
    )
    // 5. 合法纯语义开放标签 -> 保留
    insertRelation(
      db,
      'fp-lnk',
      '_ext.project_notes',
      DIMENSION_CODES.CONTENT_TAGS,
      semanticPath,
      'ai',
      'ai'
    )

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.migrated).toBe(true)
    expect(res.deletedPhase0).toBe(3)
    expect(res.deletedPhase2).toBe(1)

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, tag_code, via_parent_code, tag_group FROM file_tag_relations ORDER BY file_fingerprint, tag_code`
      )
      .all()
    expect(remaining).toEqual([
      {
        file_fingerprint: 'fp-doc',
        tag_code: docCode,
        via_parent_code: docExtDim,
        tag_group: 'fact'
      },
      {
        file_fingerprint: 'fp-doc-fallback',
        tag_code: docCode,
        via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
        tag_group: 'fact'
      },
      {
        file_fingerprint: 'fp-lnk',
        tag_code: '_ext.project_notes',
        via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
        tag_group: 'ai'
      }
    ])
  })

  it('Phase 2 清理跨类别与同域异扩展名违规行（含 V3 tag_group="" 与 fused），且支持多页 Keyset 分页', () => {
    const docCode = concept('doc')
    const pdfCode = concept('pdf')
    const docExtDim = concept('文档扩展名')
    const docPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`
    const pdfPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${pdfCode}`

    // 5 个不同指纹，强制使用 pageSize=2 触发 3 页 Keyset 分页
    insertFile(db, 'fp-01', '.lnk', 'application', ['D:/ws/a.lnk'])
    insertFile(db, 'fp-02', '.pdf', 'document', ['D:/ws/b.pdf'])
    insertFile(db, 'fp-03', '.pdf', 'document', ['D:/ws/c.pdf'])
    insertFile(db, 'fp-04', '.png', 'image', ['D:/ws/d.png'])
    insertFile(db, 'fp-05', '.doc', 'document', ['D:/ws/e.doc'])

    insertRelation(db, 'fp-01', docCode, docExtDim, docPath, 'fact', 'rule') // 非法：.lnk 挂 doc
    insertRelation(db, 'fp-02', docCode, docExtDim, docPath, 'fact', 'rule') // 非法：.pdf 挂 doc
    insertRelation(db, 'fp-02', pdfCode, docExtDim, pdfPath, 'fact', 'rule') // 合法：.pdf 挂 pdf
    insertRelation(db, 'fp-03', docCode, docExtDim, docPath, '', 'rule') // 非法：V3 tag_group=''
    insertRelation(db, 'fp-04', docCode, docExtDim, docPath, 'fused', 'rule') // 非法：fused 跨类
    insertRelation(db, 'fp-05', docCode, docExtDim, docPath, 'fact', 'rule') // 合法：.doc 挂 doc

    const res = runV5FileTypeExtensionCleanupMigration(db, { pageSize: 2 })
    expect(res.migrated).toBe(true)
    expect(res.deletedPhase0).toBe(0)
    expect(res.deletedPhase2).toBe(4)

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, tag_code FROM file_tag_relations ORDER BY file_fingerprint`
      )
      .all()
    expect(remaining).toEqual([
      { file_fingerprint: 'fp-02', tag_code: pdfCode },
      { file_fingerprint: 'fp-05', tag_code: docCode }
    ])
  })

  it('同一指纹多路径证据集遵循「任一合法即保留」，33+ 条路径截断一律保守保留', () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const docPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`

    // Case A: a.doc + 无后缀 a -> 任一路径合法，保留
    insertFile(db, 'fp-multi-ok', '', 'document', ['D:/ws/a', 'D:/ws/a.doc'])
    insertRelation(db, 'fp-multi-ok', docCode, docExtDim, docPath, 'fact', 'rule')

    // Case B: b.pdf + b.txt -> 全部路径均与 doc 冲突，删除
    insertFile(db, 'fp-multi-bad', '', 'document', ['D:/ws/b.pdf', 'D:/ws/b.txt'])
    insertRelation(db, 'fp-multi-bad', docCode, docExtDim, docPath, 'fact', 'rule')

    // Case C: 33 条路径（均是 .pdf）-> 超过 32 条上限触发截断保护，保守保留
    const paths33 = Array.from(
      { length: 33 },
      (_, i) => `D:/ws/dup_${String(i).padStart(2, '0')}.pdf`
    )
    insertFile(db, 'fp-trunc-33', '.pdf', 'document', paths33)
    insertRelation(db, 'fp-trunc-33', docCode, docExtDim, docPath, 'fact', 'rule')

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.deletedPhase2).toBe(1)

    const remaining = db
      .prepare(`SELECT file_fingerprint FROM file_tag_relations ORDER BY file_fingerprint`)
      .all()
    expect(remaining).toEqual([
      { file_fingerprint: 'fp-multi-ok' },
      { file_fingerprint: 'fp-trunc-33' }
    ])
  })

  it('空证据集保守保留，且双列保护 user（source="user" 或 tag_group="user" 均永不删除）', () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const docPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`
    const contentDocPath = `/${DIMENSION_CODES.CONTENT_TAGS}/${docCode}`

    // 空证据：无 workspace_files，且 files.extension=''、file_group='unknown'
    insertFile(db, 'fp-empty-evidence', '', 'unknown', [])
    insertRelation(db, 'fp-empty-evidence', docCode, docExtDim, docPath, 'fact', 'rule')

    // user 双列保护：.lnk 上强挂 doc，分别仅 source='user' 与仅 tag_group='user'
    insertFile(db, 'fp-user-src', '.lnk', 'application', ['D:/ws/u1.lnk'])
    insertRelation(
      db,
      'fp-user-src',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      contentDocPath,
      'ai',
      'user'
    )

    insertFile(db, 'fp-user-grp', '.lnk', 'application', ['D:/ws/u2.lnk'])
    insertRelation(db, 'fp-user-grp', docCode, docExtDim, docPath, 'user', 'ai')

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.deletedPhase0).toBe(0)
    expect(res.deletedPhase2).toBe(0)

    const remaining = db
      .prepare(`SELECT file_fingerprint FROM file_tag_relations ORDER BY file_fingerprint`)
      .all()
    expect(remaining).toEqual([
      { file_fingerprint: 'fp-empty-evidence' },
      { file_fingerprint: 'fp-user-grp' },
      { file_fingerprint: 'fp-user-src' }
    ])
  })

  it('定向回收本次波及的孤立 tag_paths（级联 tag_path_ancestors）、不误删无关孤立路径、失效快照、清理临时表并幂等落账 v5', () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const dirtyDocPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`

    // 预置一条与本次删除完全无关的既有孤立 tag_paths（0 条关联）
    const unrelatedOrphanId = ensureTagPath(
      db,
      `/${DIMENSION_CODES.CONTENT_TAGS}/${concept('音乐')}`,
      concept('音乐')
    )

    // 预置一条会被本次删除波及并变孤立的脏路径
    insertFile(db, 'fp-dirty', '.lnk', 'application', ['D:/ws/x.lnk'])
    const dirtyPathId = insertRelation(db, 'fp-dirty', docCode, docExtDim, dirtyDocPath, 'ai', 'ai')

    // 预置 dimension_tree_snapshots 缓存行
    db.prepare(
      `INSERT INTO dimension_tree_snapshots (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
       VALUES ('ws:1', '1', 1, 'sig', 'omni_full', X'0102', ?)`
    ).run(Date.now())

    // 通过 migrations 数组中的 version=5 钩子执行，验证真实接线
    const v5Migration = migrations.find(
      m => m.version === V5_FILE_TYPE_EXTENSION_CLEANUP_MIGRATION_VERSION
    )
    expect(v5Migration).toBeDefined()
    expect(typeof v5Migration?.run).toBe('function')
    v5Migration!.run!(db)

    // 1. 波及的孤立 tag_paths 及级联 tag_path_ancestors 均已删除
    const dirtyPathRow = db
      .prepare(`SELECT path_id FROM tag_paths WHERE path_id = ?`)
      .get(dirtyPathId)
    expect(dirtyPathRow).toBeUndefined()
    const dirtyAncestors = db
      .prepare(`SELECT path_id FROM tag_path_ancestors WHERE path_id = ?`)
      .all(dirtyPathId)
    expect(dirtyAncestors).toHaveLength(0)

    // 2. 无关既有孤立 tag_paths 完好无损
    const unrelatedRow = db
      .prepare(`SELECT path_id FROM tag_paths WHERE path_id = ?`)
      .get(unrelatedOrphanId)
    expect(unrelatedRow).toEqual({ path_id: unrelatedOrphanId })

    // 3. 快照已清空
    const snapCount = db.prepare(`SELECT COUNT(*) AS cnt FROM dimension_tree_snapshots`).get() as {
      cnt: number
    }
    expect(snapCount.cnt).toBe(0)

    // 4. 临时表已全部清理
    const tempTables = db
      .prepare(`SELECT name FROM sqlite_temp_master WHERE type = 'table' AND name LIKE '_v5_%'`)
      .all()
    expect(tempTables).toHaveLength(0)

    // 5. schema_migrations(version=5) 与 PRAGMA user_version == 5
    const migRow = db.prepare(`SELECT version FROM schema_migrations WHERE version = 5`).get() as {
      version: number
    }
    expect(migRow).toEqual({ version: 5 })
    expect(Number(db.pragma('user_version', { simple: true }))).toBe(5)

    // 6. 二次执行 100% 幂等短路
    const secondRun = runV5FileTypeExtensionCleanupMigration(db)
    expect(secondRun).toEqual({
      migrated: false,
      deletedPhase0: 0,
      deletedPhase2: 0,
      prunedTagPaths: 0
    })
  })

  it('Round1 回归：Magika JSON file_group 透明拆包不误删合法文件，且有效 .doc 同时存在正路副本时清理冗余 fact content_tags 物理码', () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const validDocPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`
    const redundantContentDocPath = `/${DIMENSION_CODES.CONTENT_TAGS}/${docCode}`

    // 1. 合法 .doc 的 files.file_group 为 Magika JSON 字符串，同时挂有正路与冗余 fact content_tags 物理码
    insertFile(db, 'fp-magika-doc', '.doc', '{"group":"document","label":"doc"}', [
      'D:/ws/spec.doc'
    ])
    insertRelation(db, 'fp-magika-doc', docCode, docExtDim, validDocPath, 'fact', 'rule')
    insertRelation(
      db,
      'fp-magika-doc',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      redundantContentDocPath,
      'fact',
      'rule'
    )

    // 2. 合法 .doc 仅剩唯一 fact content_tags 兜底行（无正路副本）时必须保守保留
    insertFile(db, 'fp-only-fallback-doc', '.doc', '{"group":"document","label":"doc"}', [
      'D:/ws/only.doc'
    ])
    insertRelation(
      db,
      'fp-only-fallback-doc',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      redundantContentDocPath,
      'fact',
      'rule'
    )

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.deletedPhase0).toBe(0)
    expect(res.deletedPhase2).toBe(1)

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, via_parent_code FROM file_tag_relations ORDER BY file_fingerprint, via_parent_code`
      )
      .all()
    expect(remaining).toEqual([
      { file_fingerprint: 'fp-magika-doc', via_parent_code: docExtDim },
      { file_fingerprint: 'fp-only-fallback-doc', via_parent_code: DIMENSION_CODES.CONTENT_TAGS }
    ])
  })

  it('Round2 回归：跨分页（pageSize=1）下第 2 页非法兄弟行被删时，第 1 页唯一合法 fact content_tags 行 100% 保留', () => {
    const docCode = concept('doc')
    const videoExtDim = concept('视频扩展名')
    const contentDocPath = `/${DIMENSION_CODES.CONTENT_TAGS}/${docCode}`
    const illegalVideoDocPath = `/${concept('文件类型')}/${concept('视频')}/${videoExtDim}/${docCode}`

    // 按主键 (file_fingerprint, tag_code, via_parent_code) 升序：
    // 第 1 页: (fp-cross-page, builtin.doc, builtin.content_tags) -> 合法 fact 兜底行
    // 第 2 页: (fp-cross-page, builtin.doc, builtin.video_extensions) -> 非法跨类脏行
    insertFile(db, 'fp-cross-page', '.doc', 'document', ['D:/ws/cross.doc'])
    insertRelation(
      db,
      'fp-cross-page',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      contentDocPath,
      'fact',
      'rule'
    )
    insertRelation(db, 'fp-cross-page', docCode, videoExtDim, illegalVideoDocPath, 'fact', 'rule')

    const res = runV5FileTypeExtensionCleanupMigration(db, { pageSize: 1 })
    expect(res.migrated).toBe(true)
    expect(res.deletedPhase0).toBe(0)
    expect(res.deletedPhase2).toBe(1)

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, tag_code, via_parent_code, tag_group FROM file_tag_relations WHERE file_fingerprint = 'fp-cross-page'`
      )
      .all()
    expect(remaining).toEqual([
      {
        file_fingerprint: 'fp-cross-page',
        tag_code: docCode,
        via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
        tag_group: 'fact'
      }
    ])
  })

  it('Round2 回归：无路径 + 空扩展名 + unknown Magika JSON 或截断 JSON file_group 100% 保守保留不误删', () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')
    const docPath = `/${concept('文件类型')}/${concept('文档')}/${docExtDim}/${docCode}`

    insertFile(db, 'fp-no-path-unknown-json', '', '{"group":"unknown","label":"lnk"}', [])
    insertRelation(db, 'fp-no-path-unknown-json', docCode, docExtDim, docPath, 'fact', 'rule')

    insertFile(db, 'fp-no-path-broken-json', '', '{broken', [])
    insertRelation(db, 'fp-no-path-broken-json', docCode, docExtDim, docPath, 'fact', 'rule')

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.migrated).toBe(true)
    expect(res.deletedPhase0).toBe(0)
    expect(res.deletedPhase2).toBe(0)

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, tag_code FROM file_tag_relations ORDER BY file_fingerprint`
      )
      .all()
    expect(remaining).toEqual([
      { file_fingerprint: 'fp-no-path-broken-json', tag_code: docCode },
      { file_fingerprint: 'fp-no-path-unknown-json', tag_code: docCode }
    ])
  })

  it('Round3 回归：开放内容标签合法回落（.pdf 挂音乐、.jpg 挂小说）100% 保留，而 .pdf 挂非法「有水印」或 doc 仍被清理', () => {
    const musicCode = concept('音乐')
    const novelCode = concept('小说')
    const watermarkCode = concept('有水印')
    const docCode = concept('doc')

    insertFile(db, 'fp-pdf-r3', '.pdf', 'document', ['D:/ws/古典音乐赏析.pdf'])
    insertFile(db, 'fp-jpg-r3', '.jpg', 'image', ['D:/ws/小说封面.jpg'])

    insertRelation(
      db,
      'fp-pdf-r3',
      musicCode,
      DIMENSION_CODES.CONTENT_TAGS,
      `/${DIMENSION_CODES.CONTENT_TAGS}/${musicCode}`,
      'ai',
      'ai'
    )
    insertRelation(
      db,
      'fp-jpg-r3',
      novelCode,
      DIMENSION_CODES.CONTENT_TAGS,
      `/${DIMENSION_CODES.CONTENT_TAGS}/${novelCode}`,
      'ai',
      'ai'
    )
    insertRelation(
      db,
      'fp-pdf-r3',
      watermarkCode,
      DIMENSION_CODES.CONTENT_TAGS,
      `/${DIMENSION_CODES.CONTENT_TAGS}/${watermarkCode}`,
      'ai',
      'ai'
    )
    insertRelation(
      db,
      'fp-pdf-r3',
      docCode,
      DIMENSION_CODES.CONTENT_TAGS,
      `/${DIMENSION_CODES.CONTENT_TAGS}/${docCode}`,
      'ai',
      'ai'
    )

    const res = runV5FileTypeExtensionCleanupMigration(db)
    expect(res.migrated).toBe(true)
    expect(res.deletedPhase0).toBe(1) // .pdf 下非 fact 的 builtin.doc 被 Phase 0 清理
    expect(res.deletedPhase2).toBe(1) // .pdf 下封闭受控标签「有水印」被 Phase 2 清理

    const remaining = db
      .prepare(
        `SELECT file_fingerprint, tag_code, via_parent_code, tag_group FROM file_tag_relations ORDER BY file_fingerprint, tag_code`
      )
      .all()
    expect(remaining).toEqual([
      {
        file_fingerprint: 'fp-jpg-r3',
        tag_code: novelCode,
        via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
        tag_group: 'ai'
      },
      {
        file_fingerprint: 'fp-pdf-r3',
        tag_code: musicCode,
        via_parent_code: DIMENSION_CODES.CONTENT_TAGS,
        tag_group: 'ai'
      }
    ])
  })
})
