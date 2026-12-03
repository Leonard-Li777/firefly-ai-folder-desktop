import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'C:\\tmp'),
    getName: vi.fn(() => 'firefly-ai-folder')
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  }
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
import { DirectoryContextService } from '../directory-context-service'
import { databaseService } from '../../database/database-service'

describe('DirectoryContextService: 多层级目录继承 / 阻断 / 广播 / 批量应用回归矩阵', () => {
  let db: Database.Database
  let service: DirectoryContextService

  const ROOT = 'D:\\workspace\\media'
  const DIR_A = 'D:\\workspace\\media\\dirA'
  const DIR_B = 'D:\\workspace\\media\\dirA\\dirB'
  const SIBLING_WS = 'D:\\workspace\\mediaArchive'

  beforeEach(() => {
    db = new Database(':memory:')
    db.function('decompress_text', val => val)
    db.function('compress_text', val => val)
    db.exec(GENESIS_V1_SCHEMA)

    service = new DirectoryContextService({} as any)
    ;(databaseService as any)._db = db
    ;(databaseService as any)._initialized = true
    vi.spyOn(databaseService, 'addDirectory').mockImplementation(async (dirPath: string) => {
      const existing = db
        .prepare('SELECT id FROM workspace_directories WHERE path = ?')
        .get(dirPath) as { id: number } | undefined
      if (existing) return existing.id
      const res = db
        .prepare(
          `INSERT INTO workspace_directories (workspace_id, path, name, context_analysis, is_analyzed)
           VALUES (1, ?, ?, NULL, 0)`
        )
        .run(dirPath, dirPath.split('\\').pop() || dirPath)
      return Number(res.lastInsertRowid)
    })

    // 建根工作区（无绑定工作流）及三级目录
    db.prepare(
      `INSERT INTO workspaces (workspace_id, path, name, type, is_active, auto_watch, workspace_config, bound_workflow_id)
       VALUES (1, ?, 'media', 'SPEEDY', 1, 0, '{"schemaVersion":1}', NULL)`
    ).run(ROOT)

    db.prepare(
      `INSERT INTO workspace_directories (id, workspace_id, path, name, context_analysis, is_analyzed)
       VALUES (1, 1, ?, 'media', NULL, 0),
              (2, 1, ?, 'dirA', NULL, 0),
              (3, 1, ?, 'dirB', NULL, 0)`
    ).run(ROOT, DIR_A, DIR_B)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      db.close()
    } catch {}
  })

  it('P0-1: 保存空 namingPattern（如仅修改其他字段）不得强塞 [领域]内容描述，保持允许继承父级', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingPattern: '[摄影]内容描述',
      inheritMode: { namingPattern: 'broadcast' }
    })

    // 子目录只修改 namingTemplate，不改 namingPattern
    await service.updateDirectoryContextAnalysis(DIR_A, {
      namingTemplate: '{MOD:YYYY-MM-DD}_{SMART_NAME}'
    })

    const rawA = await service.getDirectoryContext(DIR_A)
    expect(rawA?.namingPattern).toBe('')

    const effectiveA = await service.getEffectiveDirectoryConfig(DIR_A)
    expect(effectiveA?.namingPattern).toBe('[摄影]内容描述')
    expect(effectiveA?.inheritedFrom?.namingPattern).toBe(ROOT)
  })

  it('P0-4 (M2): Root(broadcast) -> DirA(current_only) -> DirB(inherit) 时，DirA 必须阻断 Root 穿透', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingPattern: '[项目]内容描述',
      namingTemplate: '{MOD:YYYY-MM-DD}_{SMART_NAME}',
      analysisStrategy: '关注根策略',
      inheritMode: {
        namingPattern: 'broadcast',
        namingTemplate: 'broadcast',
        analysisStrategy: 'broadcast'
      }
    })

    await service.updateDirectoryContextAnalysis(DIR_A, {
      namingPattern: '[局部]内容描述',
      namingTemplate: '{SMART_NAME}_local',
      analysisStrategy: '局部策略',
      inheritMode: {
        namingPattern: 'current_only',
        namingTemplate: 'current_only',
        analysisStrategy: 'current_only'
      }
    })

    const effectiveB = await service.getEffectiveDirectoryConfig(DIR_B)
    // DirB 未分析且三个字段均被 DirA 的 current_only 阻断，不应穿透继承 Root
    expect(effectiveB).toBeNull()
  })

  it('P0-5 (M3): Root(broadcast 模板) -> DirA(inherit, 已分析但 namingTemplate="") -> DirB(inherit) 必须透传 Root 模板', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingTemplate: '{CRE:YYYY-MM-DD}_{SMART_NAME}',
      inheritMode: { namingTemplate: 'broadcast' }
    })

    // DirA 跑过画像或改过别的字段，namingTemplate 为空串且模式为 inherit
    await service.updateDirectoryContextAnalysis(DIR_A, {
      analysisStrategy: '仅改策略',
      inheritMode: { namingTemplate: 'inherit' }
    })

    const effectiveB = await service.getEffectiveDirectoryConfig(DIR_B)
    expect(effectiveB?.namingTemplate).toBe('{CRE:YYYY-MM-DD}_{SMART_NAME}')
    expect(effectiveB?.inheritedFrom?.namingTemplate).toBe(ROOT)
  })

  it('P0-6 (M6): 子目录自定义 namingPattern / namingTemplate 后切回 inherit，应立即恢复继承父级', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingPattern: '[项目]内容描述',
      namingTemplate: '{MOD:YYYY-MM-DD}_{SMART_NAME}',
      inheritMode: { namingPattern: 'broadcast', namingTemplate: 'broadcast' }
    })

    // DirA 先自定义（自动变为 current_only）
    await service.updateDirectoryContextAnalysis(DIR_A, {
      namingPattern: '[自定义]内容描述',
      namingTemplate: '{SMART_NAME}_custom'
    })
    const customA = await service.getEffectiveDirectoryConfig(DIR_A)
    expect(customA?.namingPattern).toBe('[自定义]内容描述')
    expect(customA?.namingTemplate).toBe('{SMART_NAME}_custom')

    // 再切回 inherit
    await service.updateDirectoryContextAnalysis(DIR_A, {
      inheritMode: { namingPattern: 'inherit', namingTemplate: 'inherit' }
    })
    const inheritedA = await service.getEffectiveDirectoryConfig(DIR_A)
    expect(inheritedA?.namingPattern).toBe('[项目]内容描述')
    expect(inheritedA?.namingTemplate).toBe('{MOD:YYYY-MM-DD}_{SMART_NAME}')
    expect(inheritedA?.inheritedFrom?.namingPattern).toBe(ROOT)
    expect(inheritedA?.inheritedFrom?.namingTemplate).toBe(ROOT)
  })

  it('P0-7 (M4): 无工作流时，未分析子目录（context_analysis = NULL）仍应继承祖先 broadcast 配置', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingPattern: '[归档]内容描述',
      analysisStrategy: '关注归档日期',
      inheritMode: { namingPattern: 'broadcast', analysisStrategy: 'broadcast' }
    })

    // DIR_B 从未分析过（context_analysis 为 NULL）
    const effectiveB = await service.getEffectiveDirectoryConfig(DIR_B)
    expect(effectiveB).not.toBeNull()
    expect(effectiveB?.namingPattern).toBe('[归档]内容描述')
    expect(effectiveB?.analysisStrategy).toBe('关注归档日期')
    expect(effectiveB?.inheritedFrom?.namingPattern).toBe(ROOT)
    expect(effectiveB?.inheritedFrom?.analysisStrategy).toBe(ROOT)
  })

  it('P1-3 (M5) & P1-5: current_only 空值不得回退工作流默认值，且同前缀工作区不得误匹配', async () => {
    db.prepare(
      `INSERT INTO local_workflows (
        id, user_id, author, name, version, persona, category, summary, source, status,
        workspace_config, naming_pattern, naming_template, created_at, modified_at
      ) VALUES (
        'wf.test', NULL, '官方', '测试流', '1.0.0', 'p', 'creative', 's', 'official', 'published',
        '{}', '[拍摄场景]_[主题主体]', '{MOD:YYYY-MM-DD}_{SMART_NAME}', '2026-12-01', '2026-12-01'
      )`
    ).run()

    db.prepare(`UPDATE workspaces SET bound_workflow_id = 'wf.test' WHERE workspace_id = 1`).run()

    // 插入同前缀的独立工作区 mediaArchive（未绑定工作流）
    db.prepare(
      `INSERT INTO workspaces (workspace_id, path, name, type, is_active, auto_watch, workspace_config, bound_workflow_id)
       VALUES (2, ?, 'mediaArchive', 'SPEEDY', 1, 0, '{"schemaVersion":1}', NULL)`
    ).run(SIBLING_WS)
    db.prepare(
      `INSERT INTO workspace_directories (id, workspace_id, path, name, context_analysis, is_analyzed)
       VALUES (4, 2, ?, 'mediaArchive', NULL, 0)`
    ).run(SIBLING_WS)

    // P1-5: mediaArchive 不应误匹配 media 的工作流
    const siblingEffective = await service.getEffectiveDirectoryConfig(SIBLING_WS)
    expect(siblingEffective).toBeNull()

    // P1-3: DIR_A 切为 current_only 且自身为空，不得回退工作流默认值
    await service.updateDirectoryContextAnalysis(DIR_A, {
      inheritMode: { namingPattern: 'current_only', namingTemplate: 'current_only' }
    })
    const effectiveA = await service.getEffectiveDirectoryConfig(DIR_A)
    expect(effectiveA?.namingPattern).toBe('')
    expect(effectiveA?.namingTemplate).toBe('')
  })

  it('P0-8 (M8): 根批量应用模板不得越界覆盖中间 current_only 目录及其下属子目录文件', async () => {
    await service.updateDirectoryContextAnalysis(ROOT, {
      namingTemplate: 'ROOT_{SMART_NAME}',
      inheritMode: { namingTemplate: 'broadcast' }
    })
    await service.updateDirectoryContextAnalysis(DIR_A, {
      namingTemplate: 'LOCAL_{SMART_NAME}',
      inheritMode: { namingTemplate: 'current_only' }
    })

    // 插入 3 个已分析文件：分别位于 ROOT、DIR_A、DIR_B
    const insertFile = (fp: string, dirId: number, filePath: string, name: string, raw: string) => {
      db.prepare(
        `INSERT INTO files (file_fingerprint, smart_name, raw_smart_name, extension, size)
         VALUES (?, ?, ?, 'jpg', 1024)`
      ).run(fp, `${raw}.jpg`, raw)
      db.prepare(
        `INSERT INTO workspace_files (workspace_id, directory_id, path, name, file_fingerprint, is_analyzed)
         VALUES (1, ?, ?, ?, ?, 1)`
      ).run(dirId, filePath, name, fp)
    }

    insertFile('fp-root', 1, `${ROOT}\\r.jpg`, 'r.jpg', '根图')
    insertFile('fp-a', 2, `${DIR_A}\\a.jpg`, 'a.jpg', '中层图')
    insertFile('fp-b', 3, `${DIR_B}\\b.jpg`, 'b.jpg', '深层图')

    const res = await service.applyNamingTemplateToDirectoryFiles(ROOT)
    expect(res.success).toBe(true)
    expect(res.updatedCount).toBe(1)

    const getSmartName = (fp: string) =>
      (db.prepare('SELECT smart_name FROM files WHERE file_fingerprint = ?').get(fp) as any)
        ?.smart_name

    // 仅 ROOT 直属文件被更新；DIR_A 与被 DIR_A 阻断的 DIR_B 均不得被覆盖
    expect(getSmartName('fp-root')).toBe('ROOT_根图.jpg')
    expect(getSmartName('fp-a')).toBe('中层图.jpg')
    expect(getSmartName('fp-b')).toBe('深层图.jpg')
  })
})
