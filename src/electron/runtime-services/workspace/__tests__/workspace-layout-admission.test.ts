import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import {
  WorkspaceAdmissionService,
  type WorkspacePolicyMutation
} from '../workspace-admission-service'
import { CURRENT_WORKFLOW_PRESET_VERSION } from '../../../config/local-workflow-source'
import { LAYOUT_KEYS, type WorkspaceConfigReady } from '@firefly/types'

describe('WorkspaceAdmissionService defaultLayout Admission & Strategy Merge Algebra', () => {
  let db: Database.Database
  let service: WorkspaceAdmissionService

  beforeEach(() => {
    db = new Database(':memory:')
    // 创建基础 Schema
    db.exec(`
      CREATE TABLE workspaces (
        workspace_id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'SPEEDY',
        is_active BOOLEAN NOT NULL DEFAULT 1,
        auto_watch BOOLEAN NOT NULL DEFAULT 0,
        last_scan_at DATETIME,
        workspace_config TEXT NOT NULL DEFAULT '{"schemaVersion":1,"status":"pending"}',
        meta TEXT NOT NULL DEFAULT '{}',
        bound_workflow_id TEXT,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE workspace_directories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        bound_workflow_id TEXT,
        context_analysis TEXT,
        modified_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE local_workflows (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        author TEXT,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        persona TEXT NOT NULL,
        category TEXT NOT NULL,
        summary TEXT,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        workspace_config TEXT NOT NULL,
        naming_pattern TEXT,
        naming_template TEXT,
        preset_directory_tree TEXT,
        preview_tree TEXT,
        icon_svg TEXT
      );

      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        name TEXT NOT NULL,
        file_name TEXT,
        extension TEXT NOT NULL,
        size INTEGER NOT NULL,
        status INTEGER NOT NULL DEFAULT 0,
        meta TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE analysis_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        file_id INTEGER,
        file_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        priority INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `)

    // 播种两个工作流：
    // 1. 摄影流 (继承 PHOTO_GALLERY: 'tri')
    db.prepare(
      `
      INSERT INTO local_workflows (id, name, version, persona, category, source, status, workspace_config)
      VALUES (
        'builtin.workflow.photography-raw',
        '专业摄影工作流',
        '1.0.0',
        'photographer',
        'creative',
        'official',
        'published',
        '{"schemaVersion":1,"status":"ready","policyVersion":1,"presetVersion":2,"workflowId":"builtin.workflow.photography-raw","defaultLayout":"tri","customExcludeRules":[],"customIncludeRules":[],"baseAIConfig":{}}'
      )
    `
    ).run()

    // 2. 宠物成长相册 (显式重载为 'all-row')
    db.prepare(
      `
      INSERT INTO local_workflows (id, name, version, persona, category, source, status, workspace_config)
      VALUES (
        'builtin.workflow.pet-care-diary',
        '宠物相册工作流',
        '1.0.0',
        'pet_owner',
        'entertainment',
        'official',
        'published',
        '{"schemaVersion":1,"status":"ready","policyVersion":1,"presetVersion":2,"workflowId":"builtin.workflow.pet-care-diary","defaultLayout":"all-row","customExcludeRules":[],"customIncludeRules":[],"baseAIConfig":{}}'
      )
    `
    ).run()

    // 插入初始工作区 (未绑定状态)
    const initialConfig: WorkspaceConfigReady = {
      schemaVersion: 1,
      status: 'ready',
      policyVersion: 1,
      presetVersion: 2,
      customExcludeRules: [],
      customIncludeRules: [],
      baseAIConfig: {} as any,
      configuredAt: Date.now()
    }
    db.prepare(
      `
      INSERT INTO workspaces (workspace_id, path, name, workspace_config, bound_workflow_id)
      VALUES (1, '/test/path', '测试工作区', ?, NULL)
    `
    ).run(JSON.stringify(initialConfig))

    service = new WorkspaceAdmissionService({
      db,
      systemRulesProvider: () => []
    })
  })

  afterEach(() => {
    if (db) {
      db.close()
    }
  })

  it('切换到摄影工作流时，defaultLayout 原子更新为 tri', async () => {
    const mutation: WorkspacePolicyMutation = {
      workflowId: 'builtin.workflow.photography-raw'
    }

    const res = await service.applyPolicyMutation(1, mutation)
    expect(res.policyVersion).toBeGreaterThan(0)
    expect(res.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.TRI)

    const row = db
      .prepare('SELECT workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = 1')
      .get() as any
    expect(row.bound_workflow_id).toBe('builtin.workflow.photography-raw')
    const config = JSON.parse(row.workspace_config) as WorkspaceConfigReady
    expect(config.defaultLayout).toBe(LAYOUT_KEYS.TRI)
  })

  it('切换到手机/宠物相册工作流时，defaultLayout 原子更新为 all-row', async () => {
    const mutation: WorkspacePolicyMutation = {
      workflowId: 'builtin.workflow.pet-care-diary'
    }

    const res = await service.applyPolicyMutation(1, mutation)
    expect(res.policyVersion).toBeGreaterThan(0)
    expect(res.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.ALL_ROW)

    const row = db
      .prepare('SELECT workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = 1')
      .get() as any
    expect(row.bound_workflow_id).toBe('builtin.workflow.pet-care-diary')
    const config = JSON.parse(row.workspace_config) as WorkspaceConfigReady
    expect(config.defaultLayout).toBe(LAYOUT_KEYS.ALL_ROW)
  })

  it('显式解除绑定 (workflowId: null) 时，defaultLayout 安全归一为 all-row', async () => {
    // 先绑定摄影流
    await service.applyPolicyMutation(1, { workflowId: 'builtin.workflow.photography-raw' })

    // 再显式解绑
    const res = await service.applyPolicyMutation(1, { workflowId: null })
    expect(res.policyVersion).toBeGreaterThan(0)
    expect(res.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.ALL_ROW)

    const row = db
      .prepare('SELECT workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = 1')
      .get() as any
    expect(row.bound_workflow_id).toBeNull()
    const config = JSON.parse(row.workspace_config) as WorkspaceConfigReady
    expect(config.defaultLayout).toBe(LAYOUT_KEYS.ALL_ROW)
  })

  it('显式传入 mutation.defaultLayout 时，显式覆盖优先级最高', async () => {
    const mutation: WorkspacePolicyMutation = {
      workflowId: 'builtin.workflow.photography-raw',
      defaultLayout: LAYOUT_KEYS.PIN_LIST_TOP
    }

    const res = await service.applyPolicyMutation(1, mutation)
    expect(res.policyVersion).toBeGreaterThan(0)
    expect(res.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.PIN_LIST_TOP)

    const row = db
      .prepare('SELECT workspace_config FROM workspaces WHERE workspace_id = 1')
      .get() as any
    const config = JSON.parse(row.workspace_config) as WorkspaceConfigReady
    expect(config.defaultLayout).toBe(LAYOUT_KEYS.PIN_LIST_TOP)
  })

  it('restoreWorkflowDefault: true 时，defaultLayout 恢复为当前模板值', async () => {
    // 先绑定摄影流并显式覆盖为 pin-list-top
    await service.applyPolicyMutation(1, {
      workflowId: 'builtin.workflow.photography-raw',
      defaultLayout: LAYOUT_KEYS.PIN_LIST_TOP
    })

    // 触发恢复默认
    const res = await service.applyPolicyMutation(1, { restoreWorkflowDefault: true })
    expect(res.policyVersion).toBeGreaterThan(0)
    expect(res.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.TRI)

    const row = db
      .prepare('SELECT workspace_config FROM workspaces WHERE workspace_id = 1')
      .get() as any
    const config = JSON.parse(row.workspace_config) as WorkspaceConfigReady
    expect(config.defaultLayout).toBe(LAYOUT_KEYS.TRI)
  })

  it('存量 presetVersion=2 绑定工作区在首读升级至 v3 时，自动回填工作流默认提示词且保留用户 overrides', () => {
    // 模拟已刷新的 v3 工作流模板（含默认提示词）
    db.prepare(
      `
      UPDATE local_workflows
      SET workspace_config = ?
      WHERE id = 'builtin.workflow.photography-raw'
    `
    ).run(
      JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 1,
        presetVersion: 3,
        workflowId: 'builtin.workflow.photography-raw',
        defaultLayout: 'tri',
        customExcludeRules: [],
        customIncludeRules: [],
        baseAIConfig: {
          qualityScorePrompt: '侧重画面清晰度、构图与光影层次',
          tagGenerationPrompt: '优先提炼拍摄场景与主体人物'
        }
      })
    )

    // 模拟存量 v2 工作区（baseAIConfig 缺少默认提示词，但用户有其它自定义 override）
    db.prepare(
      `
      UPDATE workspaces
      SET bound_workflow_id = 'builtin.workflow.photography-raw',
          workspace_config = ?
      WHERE workspace_id = 1
    `
    ).run(
      JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 2,
        presetVersion: 2,
        workflowId: 'builtin.workflow.photography-raw',
        defaultLayout: 'tri',
        customExcludeRules: [],
        customIncludeRules: [],
        baseAIConfig: { analysisMode: 'full', videoQuotaMax: 16 },
        overrides: { videoQuotaMax: 40 },
        configuredAt: Date.now()
      })
    )

    const upgraded = service.ensureBaselineVersion(1)
    expect(upgraded).not.toBeNull()
    expect((upgraded as any).presetVersion).toBe(CURRENT_WORKFLOW_PRESET_VERSION)
    expect(upgraded?.baseAIConfig.qualityScorePrompt).toBe('侧重画面清晰度、构图与光影层次')
    expect(upgraded?.baseAIConfig.tagGenerationPrompt).toBe('优先提炼拍摄场景与主体人物')
    expect(upgraded?.overrides?.videoQuotaMax).toBe(40)
  })

  it('重新绑定工作流（含切换工作流与重绑同一工作流）应全面重置目录命名/模板/策略、权重、overrides 与布局；未重绑修改配置时完整保留', async () => {
    // 为测试表补建 workspace_directories 以验证 context_analysis 原子清理
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_directories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        context_analysis TEXT,
        bound_workflow_id TEXT,
        modified_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `)

    // 给两个工作流模板分别写入不同的 extensionWeights
    db.prepare(`UPDATE local_workflows SET workspace_config = ? WHERE id = ?`).run(
      JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 1,
        presetVersion: 3,
        workflowId: 'builtin.workflow.photography-raw',
        defaultLayout: 'tri',
        extensionWeights: { '.cr3': 10, '.jpg': 5 },
        customExcludeRules: [],
        customIncludeRules: [],
        baseAIConfig: { videoQuotaMax: 16 }
      }),
      'builtin.workflow.photography-raw'
    )
    db.prepare(`UPDATE local_workflows SET workspace_config = ? WHERE id = ?`).run(
      JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 1,
        presetVersion: 3,
        workflowId: 'builtin.workflow.pet-care-diary',
        defaultLayout: 'all-row',
        extensionWeights: { '.mp4': 8, '.png': 4 },
        customExcludeRules: [],
        customIncludeRules: [],
        baseAIConfig: { videoQuotaMax: 24 }
      }),
      'builtin.workflow.pet-care-diary'
    )

    // 先绑定摄影流，并模拟用户在未重绑时修改 AI 参数、插件覆盖、布局，以及在目录属性面板自定义了命名规则与模板
    await service.applyPolicyMutation(1, { workflowId: 'builtin.workflow.photography-raw' })
    db.prepare(
      `INSERT INTO workspace_directories (workspace_id, path, name, context_analysis, bound_workflow_id)
       VALUES (1, '/test/ws', 'ws', ?, 'builtin.workflow.photography-raw')`
    ).run(
      JSON.stringify({
        directoryPath: '/test/ws',
        description: '保留的目录摘要',
        fileTypeDistribution: { '.jpg': 12 },
        namingPattern: '[用户手改]_[名称]',
        namingTemplate: '{MOD:YYYYMMDD}_{SMART_NAME}',
        analysisStrategy: '只关注人物表情',
        customConfigSnapshot: {
          namingPattern: '[用户手改]_[名称]',
          namingTemplate: '{MOD:YYYYMMDD}_{SMART_NAME}',
          analysisStrategy: '只关注人物表情'
        },
        inheritMode: {
          namingPattern: 'current_only',
          namingTemplate: 'current_only',
          analysisStrategy: 'current_only'
        }
      })
    )

    // 1. 未重绑工作流时修改工作区配置：必须保留用户的目录命名/模板与自定义覆盖
    const normalRes = await service.applyPolicyMutation(1, {
      overridePatch: { videoQuotaMax: 60 },
      pluginOverridePatch: { face_recognition_tool: true },
      defaultLayout: LAYOUT_KEYS.PIN_LIST_TOP
    })
    expect(normalRes.directoryContextReset).toBe(false)
    expect(normalRes.appliedConfig?.overrides?.videoQuotaMax).toBe(60)
    expect((normalRes.appliedConfig as any)?.pluginOverrides?.face_recognition_tool).toBe(true)
    const dirAfterNormal = JSON.parse(
      (
        db
          .prepare('SELECT context_analysis FROM workspace_directories WHERE workspace_id = 1')
          .get() as any
      ).context_analysis
    )
    expect(dirAfterNormal.namingPattern).toBe('[用户手改]_[名称]')
    expect(dirAfterNormal.namingTemplate).toBe('{MOD:YYYYMMDD}_{SMART_NAME}')
    expect(dirAfterNormal.analysisStrategy).toBe('只关注人物表情')

    // 2. 重新绑定「同一个」工作流 (preserveOverrides: false)：必须清空 overrides/pluginOverrides/布局与目录命名覆盖
    const rebindSameRes = await service.applyPolicyMutation(1, {
      workflowId: 'builtin.workflow.photography-raw',
      preserveOverrides: false
    })
    expect(rebindSameRes.directoryContextReset).toBe(true)
    expect(rebindSameRes.appliedConfig?.overrides).toBeUndefined()
    expect((rebindSameRes.appliedConfig as any)?.pluginOverrides).toBeUndefined()
    expect(rebindSameRes.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.TRI)
    expect(rebindSameRes.appliedConfig?.extensionWeights).toEqual({ '.cr3': 10, '.jpg': 5 })
    const dirAfterSameRebind = JSON.parse(
      (
        db
          .prepare('SELECT context_analysis FROM workspace_directories WHERE workspace_id = 1')
          .get() as any
      ).context_analysis
    )
    expect(dirAfterSameRebind.namingPattern).toBeUndefined()
    expect(dirAfterSameRebind.namingTemplate).toBeUndefined()
    expect(dirAfterSameRebind.analysisStrategy).toBeUndefined()
    expect(dirAfterSameRebind.customConfigSnapshot).toBeUndefined()
    expect(dirAfterSameRebind.inheritMode).toBeUndefined()
    // 非策略画像字段（摘要、类型分布）必须完整保留
    expect(dirAfterSameRebind.description).toBe('保留的目录摘要')
    expect(dirAfterSameRebind.fileTypeDistribution).toEqual({ '.jpg': 12 })

    // 3. 切换到另一套工作流：extensionWeights / defaultLayout / baseAIConfig 全部被新模板覆盖
    const switchRes = await service.applyPolicyMutation(1, {
      workflowId: 'builtin.workflow.pet-care-diary',
      preserveOverrides: false
    })
    expect(switchRes.directoryContextReset).toBe(true)
    expect(switchRes.appliedConfig?.extensionWeights).toEqual({ '.mp4': 8, '.png': 4 })
    expect(switchRes.appliedConfig?.defaultLayout).toBe(LAYOUT_KEYS.ALL_ROW)
    expect(switchRes.appliedConfig?.baseAIConfig.videoQuotaMax).toBe(24)

    // 4. 兼容旧全量写口：携带未变 workflowId 且未显式 preserveOverrides: false 时，不得误清空目录策略或覆盖
    db.prepare(
      `UPDATE workspace_directories
       SET context_analysis = ?
       WHERE workspace_id = 1`
    ).run(JSON.stringify({ namingPattern: 'keep-me', description: '保留的目录摘要' }))
    const legacySaveRes = await service.applyPolicyMutation(1, {
      workflowId: 'builtin.workflow.pet-care-diary',
      overridePatch: { videoQuotaMax: 50 },
      extensionWeights: { '.mp4': 99 }
    })
    expect(legacySaveRes.directoryContextReset).toBe(false)
    expect(legacySaveRes.appliedConfig?.overrides?.videoQuotaMax).toBe(50)
    expect(legacySaveRes.appliedConfig?.extensionWeights).toEqual({ '.mp4': 99 })
    const dirAfterLegacy = JSON.parse(
      (
        db
          .prepare('SELECT context_analysis FROM workspace_directories WHERE workspace_id = 1')
          .get() as any
      ).context_analysis
    )
    expect(dirAfterLegacy.namingPattern).toBe('keep-me')

    // 5. restoreWorkflowDefault: true 即使携带旧表单 extensionWeights，也必须优先恢复模板权重并重置目录策略
    const restoreRes = await service.applyPolicyMutation(1, {
      restoreWorkflowDefault: true,
      extensionWeights: { '.mp4': 99 }
    })
    expect(restoreRes.directoryContextReset).toBe(true)
    expect(restoreRes.appliedConfig?.overrides).toBeUndefined()
    expect(restoreRes.appliedConfig?.extensionWeights).toEqual({ '.mp4': 8, '.png': 4 })
    const dirAfterRestore = JSON.parse(
      (
        db
          .prepare('SELECT context_analysis FROM workspace_directories WHERE workspace_id = 1')
          .get() as any
      ).context_analysis
    )
    expect(dirAfterRestore.namingPattern).toBeUndefined()
    expect(dirAfterRestore.description).toBe('保留的目录摘要')
  })
})
