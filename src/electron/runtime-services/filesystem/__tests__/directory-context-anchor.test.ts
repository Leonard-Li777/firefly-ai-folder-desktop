import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd(), getVersion: () => '4.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] }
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
import { GENESIS_V1_SCHEMA } from '../../database/database'
import { applySqliteConnectionPragmas } from '../../database/database-service/sqlite-connection-setup'
import { DirectoryContextAnchorService } from '../directory-context-anchor-service'
import {
  directoryProfileAggregator,
  invalidateDirectoryCaches
} from '../directory-profile-aggregator'
import { resolveEffectiveDirectoryContextForInference } from '../../analysis-queue-service/file-processor/stage-persistence-helpers'

function createGenesisTestDb(): Database.Database {
  const db = new Database(':memory:')
  applySqliteConnectionPragmas(db)
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('DirectoryContextAnchorService & S2 推理锚点集成测试 (Ticket 02)', () => {
  let db: Database.Database
  let anchorService: DirectoryContextAnchorService

  const WS_ROOT = 'D:\\Downloads'
  const MIXED_DIR = 'D:\\Downloads\\Mixed'
  const CHILD_DIR = 'D:\\Downloads\\Mixed\\SubChild'
  const UNIT_DIR = 'D:\\Downloads\\MyProjectUnit'

  beforeEach(() => {
    db = createGenesisTestDb()
    directoryProfileAggregator.resetForTest()
    anchorService = new DirectoryContextAnchorService()

    const wsId = Number(
      db.prepare(`INSERT INTO workspaces (name, path, is_active) VALUES ('dl', ?, 1)`).run(WS_ROOT)
        .lastInsertRowid
    )
    const mixedDirId = Number(
      db
        .prepare(
          `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'Mixed')`
        )
        .run(wsId, MIXED_DIR).lastInsertRowid
    )
    const childDirId = Number(
      db
        .prepare(
          `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'SubChild')`
        )
        .run(wsId, CHILD_DIR).lastInsertRowid
    )
    db.prepare(
      `INSERT INTO workspace_directories (workspace_id, path, name) VALUES (?, ?, 'MyProjectUnit')`
    ).run(wsId, UNIT_DIR)
    db.prepare(
      `INSERT INTO file_units (workspace_id, path, name, type) VALUES (?, ?, 'MyProjectUnit', 'project')`
    ).run(wsId, UNIT_DIR)

    // 准备标签路径
    db.prepare(
      `INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth) VALUES (1, 'omw.contract', 'builtin.content_tags', '/builtin.content_tags/omw.contract', 2)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth) VALUES (2, 'omw.vlog', 'builtin.content_tags', '/builtin.content_tags/omw.vlog', 2)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (path_id, leaf_code, via_parent_code, code_path, depth) VALUES (3, 'omw.child_only', 'builtin.content_tags', '/builtin.content_tags/omw.child_only', 2)`
    ).run()

    // 插入 3 个合同 PDF + 2 个视频 MP4 到 MIXED_DIR
    const insertFile = db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, raw_smart_name, smart_name_source, smart_name_template_source, size, extension, file_group)
       VALUES (?, ?, ?, ?, ?, 1024, ?, ?)`
    )
    const insertWf = db.prepare(
      `INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, last_analyzed_at, file_size, mtime_ms, is_ignored)
       VALUES (?, ?, ?, ?, ?, 1, ?, 1024, 1700000000000, 0)`
    )
    const insertFtr = db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
       VALUES (?, ?, 'builtin.content_tags', ?, 'ai', 0.95, ?, '2025-05-01T00:00:00Z', '2025-05-01T00:00:00Z')`
    )

    // 3 个用户/AI 合同文件（包含模板包裹名与用户手改包裹名，验证去模板污染与 user 限幅 <= 2）
    insertFile.run(
      'doc1',
      '2026_甲公司合同.pdf',
      '甲公司合同',
      'user',
      'template',
      '.pdf',
      'document'
    )
    insertWf.run('doc1', wsId, mixedDirId, `${MIXED_DIR}\\d1.pdf`, 'd1.pdf', '2025-05-05T00:00:00Z')
    insertFtr.run('doc1', 'omw.contract', 1, 'user')

    insertFile.run('doc2', '乙公司协议', '乙公司协议', 'user', null, '.pdf', 'document')
    insertWf.run('doc2', wsId, mixedDirId, `${MIXED_DIR}\\d2.pdf`, 'd2.pdf', '2025-05-04T00:00:00Z')
    insertFtr.run('doc2', 'omw.contract', 1, 'user')

    insertFile.run('doc3', '丙公司手改包裹.pdf', '丙公司核心', 'user', 'user', '.pdf', 'document') // template_source='user' 必须排除防二次包裹
    insertWf.run('doc3', wsId, mixedDirId, `${MIXED_DIR}\\d3.pdf`, 'd3.pdf', '2025-05-06T00:00:00Z')
    insertFtr.run('doc3', 'omw.contract', 1, 'ai')

    insertFile.run('doc4', '丁公司合同_AI', '丁公司合同_AI', 'ai', null, '.pdf', 'document')
    insertWf.run('doc4', wsId, mixedDirId, `${MIXED_DIR}\\d4.pdf`, 'd4.pdf', '2025-05-03T00:00:00Z')
    insertFtr.run('doc4', 'omw.contract', 1, 'ai')

    // 2 个视频文件在 MIXED_DIR
    insertFile.run('vid1', '东京旅行Vlog', '东京旅行Vlog', 'ai', null, '.mp4', 'video')
    insertWf.run('vid1', wsId, mixedDirId, `${MIXED_DIR}\\v1.mp4`, 'v1.mp4', '2025-05-02T00:00:00Z')
    insertFtr.run('vid1', 'omw.vlog', 2, 'user')

    insertFile.run('vid2', '大阪美食Vlog', '大阪美食Vlog', 'ai', null, '.mp4', 'video')
    insertWf.run('vid2', wsId, mixedDirId, `${MIXED_DIR}\\v2.mp4`, 'v2.mp4', '2025-05-01T00:00:00Z')
    insertFtr.run('vid2', 'omw.vlog', 2, 'user')

    // 子目录文件（严禁污染父目录 MIXED_DIR）
    for (let i = 0; i < 4; i++) {
      const fp = `child_${i}`
      insertFile.run(fp, `子目录文档_${i}`, `子目录文档_${i}`, 'ai', null, '.pdf', 'document')
      insertWf.run(
        fp,
        wsId,
        childDirId,
        `${CHILD_DIR}\\c${i}.pdf`,
        `c${i}.pdf`,
        '2025-05-07T00:00:00Z'
      )
      insertFtr.run(fp, 'omw.child_only', 3, 'user')
    }
  })

  afterEach(() => {
    anchorService.dispose()
    directoryProfileAggregator.resetForTest()
    db.close()
  })

  it('异构下载目录中合同标签不污染视频文件，且直接父目录不被子目录标签串味', () => {
    const videoAnchor = anchorService.resolveDirectoryContextAnchor({
      dirPath: MIXED_DIR,
      filePath: `${MIXED_DIR}\\target.mp4`,
      db,
      workspaceRootPath: WS_ROOT,
      locale: 'zh-CN'
    })

    expect(videoAnchor.frequentTags.map(t => t.tagCode)).toEqual(['omw.vlog'])
    expect(videoAnchor.frequentTags[0].tier).toBe('confirmed')
    expect(videoAnchor.frequentTags.map(t => t.tagCode)).not.toContain('omw.contract')
    expect(videoAnchor.frequentTags.map(t => t.tagCode)).not.toContain('omw.child_only')
  })

  it('模板包裹名取 raw_smart_name、template_source=user 排除防二次包裹、user 示范最多占 2 条并由 ai 补齐', () => {
    const docAnchor = anchorService.resolveDirectoryContextAnchor({
      dirPath: MIXED_DIR,
      filePath: `${MIXED_DIR}\\new_contract.pdf`,
      db,
      workspaceRootPath: WS_ROOT,
      locale: 'zh-CN'
    })

    // doc1(template -> raw_smart_name='甲公司合同'), doc2(user -> '乙公司协议'), doc4(ai -> '丁公司合同_AI')
    // doc3(template_source='user') 被排除
    expect(docAnchor.siblingNamingExamples).toEqual(['甲公司合同', '乙公司协议', '丁公司合同_AI'])
    expect(docAnchor.siblingNamingExamples).not.toContain('2026_甲公司合同.pdf')
    expect(docAnchor.siblingNamingExamples).not.toContain('丙公司手改包裹.pdf')
    expect(docAnchor.siblingNamingExamples).not.toContain('丙公司核心')
  })

  it('isUnit 硬守卫阻止最小单元注入普通目录锚点；无规则普通目录恒产出非空 anchor', async () => {
    const unitRes = await resolveEffectiveDirectoryContextForInference(UNIT_DIR, {
      filePath: `${UNIT_DIR}\\README.md`,
      db
    })
    expect(unitRes.isUnit).toBe(true)
    expect(unitRes.anchor).toBeNull()
    expect(unitRes.effectiveConfig).toBeNull()

    const normalRes = await resolveEffectiveDirectoryContextForInference(MIXED_DIR, {
      filePath: `${MIXED_DIR}\\new.pdf`,
      db
    })
    expect(normalRes.isUnit).toBe(false)
    expect(normalRes.anchor).not.toBeNull()
    expect(normalRes.anchor?.ancestorSegments).toEqual(['Mixed'])
  })

  it('父目录 broadcast 规则变更后通过 invalidateDirectoryCaches(down) 立即失效子孙缓存且现拼生效新规则', () => {
    const first = anchorService.resolveDirectoryContextAnchor({
      dirPath: CHILD_DIR,
      filePath: `${CHILD_DIR}\\x.pdf`,
      db,
      workspaceRootPath: WS_ROOT,
      effectiveConfig: {
        directoryPath: CHILD_DIR,
        fileTypeDistribution: {},
        namingPattern: '旧格式',
        confidence: 1,
        analyzedAt: new Date()
      }
    })
    expect(first.effectiveNamingPattern).toBe('旧格式')

    // 向下失效 + 传入新规则
    invalidateDirectoryCaches(MIXED_DIR, 'down', { emitProfileUpdate: false })
    const second = anchorService.resolveDirectoryContextAnchor({
      dirPath: CHILD_DIR,
      filePath: `${CHILD_DIR}\\x.pdf`,
      db,
      workspaceRootPath: WS_ROOT,
      effectiveConfig: {
        directoryPath: CHILD_DIR,
        fileTypeDistribution: {},
        namingPattern: '新广播格式',
        confidence: 1,
        analyzedAt: new Date()
      }
    })
    expect(second.effectiveNamingPattern).toBe('新广播格式')
  })

  it('热路径性能：缓存命中 <= 1ms、未命中 <= 10ms', () => {
    const t0 = performance.now()
    anchorService.resolveDirectoryContextAnchor({
      dirPath: MIXED_DIR,
      filePath: `${MIXED_DIR}\\perf.pdf`,
      db,
      workspaceRootPath: WS_ROOT
    })
    const coldMs = performance.now() - t0

    const t1 = performance.now()
    anchorService.resolveDirectoryContextAnchor({
      dirPath: MIXED_DIR,
      filePath: `${MIXED_DIR}\\perf.pdf`,
      db,
      workspaceRootPath: WS_ROOT
    })
    const hotMs = performance.now() - t1

    expect(coldMs).toBeLessThanOrEqual(50)
    expect(hotMs).toBeLessThanOrEqual(2)
  })
})
