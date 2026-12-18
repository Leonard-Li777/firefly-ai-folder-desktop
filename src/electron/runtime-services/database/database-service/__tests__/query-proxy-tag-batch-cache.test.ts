import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

import Database from 'better-sqlite3'
import { concept } from '@firefly/shared'
import { GENESIS_V1_SCHEMA } from '../../database'
import { batchApplyTags } from '../query-proxy-tag-batch'

function createDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(GENESIS_V1_SCHEMA)
  db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:/ws', 'ws')`).run()
  db.prepare(
    `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:/ws', 'ws')`
  ).run()
  return db
}

function createHost(db: Database.Database, dimCode: string, tagCode: string): any {
  return {
    db,
    currentLanguage: 'zh-CN',
    resolveDimensionCode: () => dimCode,
    resolveTagCode: () => tagCode,
    resolveBatchTagProvenanceGroup: () => 'user',
    resolveBatchTagScopeMode: () => 'multi',
    syncFTSTags: vi.fn(),
    clearDimensionsCache: vi.fn()
  }
}

describe('AC-5: query-proxy-tag-batch 批处理缓存键与复合后缀/unknown 回退隔离', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createDb()
  })

  afterEach(() => {
    db.close()
  })

  it('同批 [a.doc, b.pdf] 施加文档扩展名 doc 时，a.doc 成功落库且 b.pdf 绝不串缓存被拦截', async () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')

    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-doc',
      '.doc',
      'document'
    )
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-pdf',
      '.pdf',
      'document'
    )
    const wfDocId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
           VALUES ('fp-doc', 1, 1, 'D:/ws/a.doc', 'a.doc')`
        )
        .run().lastInsertRowid
    )
    const wfPdfId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
           VALUES ('fp-pdf', 1, 1, 'D:/ws/b.pdf', 'b.pdf')`
        )
        .run().lastInsertRowid
    )

    const host = createHost(db, docExtDim, docCode)
    const res = await batchApplyTags(host, {
      fileIds: [wfDocId, wfPdfId],
      addTags: [{ tagCode: docCode, tagName: 'doc', dimensionCode: docExtDim }]
    })

    expect(res.successCount).toBe(2)

    const rels = db
      .prepare(
        `SELECT file_fingerprint, tag_code FROM file_tag_relations ORDER BY file_fingerprint`
      )
      .all()
    expect(rels).toEqual([{ file_fingerprint: 'fp-doc', tag_code: docCode }])
  })

  it('无路径空上下文与显式 unknown 上下文缓存键隔离，且无后缀文件正确回退 files.file_group/extension', async () => {
    const docCode = concept('doc')
    const docExtDim = concept('文档扩展名')

    // 1. 纯空上下文（通过 fp 传入，无 workspace_files 路径，files 中 extension='' 且 file_group=null）-> hasCtx=0（兼容放行）
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-empty',
      '',
      null
    )
    // 2. 显式 unknown（有 workspace_files 无后缀路径，且 files.file_group='unknown'）-> hasCtx=1, effectiveCategory='unknown'（Fail-Closed 拦截）
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-unknown',
      '',
      'unknown'
    )
    const wfUnknownId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
           VALUES ('fp-unknown', 1, 1, 'D:/ws/README_NO_EXT', 'README_NO_EXT')`
        )
        .run().lastInsertRowid
    )
    // 3. 无后缀路径但 files.file_group='document' 且 files.extension='.doc' -> 回退查 files 表，但 filePath 无后缀仍受物理后缀校验；
    //    若传入 fp 直接查 files（无 workspace_files 路径）则回退 files.file_group='document' + files.extension='.doc' 放行
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-fallback-doc',
      '.doc',
      'document'
    )

    const host = createHost(db, docExtDim, docCode)
    await batchApplyTags(host, {
      fileIds: ['fp-empty', wfUnknownId, 'fp-fallback-doc'],
      addTags: [{ tagCode: docCode, tagName: 'doc', dimensionCode: docExtDim }]
    })

    const rels = db
      .prepare(
        `SELECT file_fingerprint, tag_code FROM file_tag_relations ORDER BY file_fingerprint`
      )
      .all()
    expect(rels).toEqual([
      { file_fingerprint: 'fp-empty', tag_code: docCode },
      { file_fingerprint: 'fp-fallback-doc', tag_code: docCode }
    ])
  })

  it('多段复合后缀 [backup.tar.gz, single.gz] 施加压缩包扩展名 tar：backup.tar.gz 落库且 single.gz 隔离拦截', async () => {
    const tarCode = concept('tar')
    const archiveExtDim = concept('压缩包扩展名')

    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-targz',
      '.tar.gz',
      'archive'
    )
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-single-gz',
      '.gz',
      'archive'
    )
    const wfTarGzId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
           VALUES ('fp-targz', 1, 1, 'D:/ws/backup.tar.gz', 'backup.tar.gz')`
        )
        .run().lastInsertRowid
    )
    const wfSingleGzId = Number(
      db
        .prepare(
          `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name)
           VALUES ('fp-single-gz', 1, 1, 'D:/ws/single.gz', 'single.gz')`
        )
        .run().lastInsertRowid
    )

    // 同步验证 hasPath 维度隔离：同批次内有路径 single.gz（拦截 tar）与无路径 extension='.gz'（放行 tar）互不串扰
    db.prepare(`INSERT INTO files (file_fingerprint, extension, file_group) VALUES (?, ?, ?)`).run(
      'fp-nopath-gz',
      '.gz',
      'archive'
    )

    const host = createHost(db, archiveExtDim, tarCode)
    await batchApplyTags(host, {
      fileIds: [wfTarGzId, wfSingleGzId, 'fp-nopath-gz'],
      addTags: [{ tagCode: tarCode, tagName: 'tar', dimensionCode: archiveExtDim }]
    })

    const rels = db
      .prepare(
        `SELECT file_fingerprint, tag_code FROM file_tag_relations ORDER BY file_fingerprint`
      )
      .all()
    expect(rels).toEqual([
      { file_fingerprint: 'fp-nopath-gz', tag_code: tarCode },
      { file_fingerprint: 'fp-targz', tag_code: tarCode }
    ])
  })
})
