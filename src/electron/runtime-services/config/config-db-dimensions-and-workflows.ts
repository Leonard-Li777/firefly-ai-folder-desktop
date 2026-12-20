import * as fs from 'fs'
import * as path from 'path'
import {
  LogCategory,
  logger,
  ResourceLocator,
  updateRuntimeFileConstants,
  getCanonicalConceptName,
  CATEGORY_EXT_MAP,
  CATEGORY_MIME_MAP,
  EXT_TO_MIME_MAP,
  BROWSER_NATIVE_IMAGE_EXTS,
  DECODABLE_IMAGE_EXTS,
  invalidateWorkspacePolicyCache
} from '@firefly/shared'
import { parseWorkspaceConfig, serializeWorkspaceConfig } from '@firefly/types'
import type Database from 'better-sqlite3'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale } from '../database/database'
import { LocalWorkflowDao, LocalWorkflowRecord } from '../database/dao/modular-resource-dao'
import { t } from '@app/languages'
// 第 71 个运行时通用流唯一基线：与未绑定工作流默认值同源对齐（§2.1 唯一事实源统一替换）
import {
  DEFAULT_UNBOUND_AI_CONFIG,
  CURRENT_WORKFLOW_PRESET_VERSION
} from '../../config/local-workflow-source'
import type { ConfigDbDimensionsAndWorkflowsHost } from './config-db-host'

/**
 * 5 个受控 OMW 根维度（当 identity 中尚未包含时补齐，达到权威全集 96 个受控维度）
 */
export const OMW_CONTROLLED_DIMENSIONS = [
  { id: 201, code: 'omw.00202784.v', en: 'Action', zh: '动作', parentCodes: [] },
  { id: 202, code: 'omw.00001740.a', en: 'State', zh: '状态', parentCodes: [] },
  { id: 203, code: 'omw.03234306.n', en: 'Entity', zh: '实体', parentCodes: [] },
  { id: 204, code: 'omw.13841863.n', en: 'Time', zh: '时间', parentCodes: [] },
  { id: 205, code: 'omw.00001740.a.en', en: 'Description', zh: '描述', parentCodes: [] }
] as const

/**
 * 定位预置受控身份字典路径 (builtin-tag-identity.json)
 */
export function resolveBuiltinIdentityPath(): string | null {
  const candidates = [
    ResourceLocator.resolveResourcePath('presetResources/taxonomy/builtin-tag-identity.json'),
    ResourceLocator.resolveResourcePath('taxonomy/builtin-tag-identity.json'),
    path.resolve(
      process.cwd(),
      'apps/desktop/build/presetResources/taxonomy/builtin-tag-identity.json'
    ),
    path.resolve(process.cwd(), 'build/presetResources/taxonomy/builtin-tag-identity.json'),
    path.resolve(__dirname, '../../../../build/presetResources/taxonomy/builtin-tag-identity.json'),
    path.resolve(
      __dirname,
      '../../../../../apps/desktop/build/presetResources/taxonomy/builtin-tag-identity.json'
    )
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/**
 * 定位预置维度策略文件路径 (dimension-policies.json)
 */
export function resolvePresetPolicyPath(host: ConfigDbDimensionsAndWorkflowsHost): string | null {
  const candidates = [
    host.getConfigFilePath('dimension-policies.json'),
    ResourceLocator.resolveResourcePath('configs/dimension-policies.json'),
    path.resolve(
      process.cwd(),
      'apps/desktop/build/extraResources/configs/dimension-policies.json'
    ),
    path.resolve(process.cwd(), 'build/extraResources/configs/dimension-policies.json'),
    path.resolve(__dirname, '../../../../build/extraResources/configs/dimension-policies.json'),
    path.resolve(
      __dirname,
      '../../../../../apps/desktop/build/extraResources/configs/dimension-policies.json'
    )
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/**
 * 从 system-config_[lang].json 和 model_[lang].json 读取初始配置写入 system_config 表（增量合并，DEC-03）
 * 绝对禁止执行 DELETE FROM system_config，确保离线启动不丢失云端同步策略
 * 【种子导入，非客户端配置变更写库】仅首次启动无云端托管数据时落本地基础配置（模型/Ollama/服务商/维度策略），
 * 统一使用 INSERT OR IGNORE 幂等落库；DIMENSION_POLICIES 走 INSERT OR REPLACE 以便预置策略升级时刷新。
 */
export function loadInitialSystemConfigToDb(
  host: ConfigDbDimensionsAndWorkflowsHost,
  db: Database.Database,
  language: string,
  forceLocalizedRefresh: boolean = false
): void {
  try {
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
    )
    const replaceStmt = db.prepare(
      `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
    )

    // 1. 加载 system-config_[lang].json
    const systemConfigPath = host.getConfigFilePath(`system-config_${language}.json`)
    try {
      const raw = fs.readFileSync(systemConfigPath, 'utf-8')
      const parsed = JSON.parse(raw)

      // 映射为全大写字段
      const mappings: Record<string, string> = {
        nextVersion: 'NEXT_VERSION',
        latestNews: 'LATEST_NEWS'
      }

      db.transaction(() => {
        Object.entries(parsed).forEach(([key, value]) => {
          const upperKey = mappings[key] || key.toUpperCase()
          // 语言切换强制刷新时，LATEST_NEWS 等多语言展示项必须覆写单主库中的旧语种残留，
          // 避免「中文 → 英文 → 中文」切换后顶部最新消息仍滞留英文。
          const stmt =
            forceLocalizedRefresh && upperKey === 'LATEST_NEWS' ? replaceStmt : insertStmt
          stmt.run(upperKey, JSON.stringify(value), new Date().toISOString())
        })
      })()

      logger.debug(LogCategory.CONFIG, `ConfigDbManager: 成功增量导入初始 system_config 数据`)
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 初始 system-config 配置文件不存在: ${systemConfigPath}`
        )
      } else {
        logger.error(
          LogCategory.CONFIG,
          `ConfigDbManager: 导入 system-config_${language}.json 失败:`,
          err
        )
      }
    }

    // 2. 加载 model_[lang].json、ollama_[lang].json、providers_[lang].json
    const now = new Date().toISOString()

    // 加载 model_[lang].json（desktop 本地 extraResources，由 generate:dims 双写至 engine）
    const localPresetPath = ResourceLocator.resolveModelConfig(`model_${language}.json`)
    if (fs.existsSync(localPresetPath)) {
      try {
        const content = fs.readFileSync(localPresetPath, 'utf-8')
        if (content && content.trim() !== '') {
          const config = JSON.parse(content)
          insertStmt.run('LOCAL_MODEL_CONFIGS', JSON.stringify(config), now)
          logger.debug(LogCategory.CONFIG, `ConfigDbManager: 成功导入初始 LOCAL_MODEL_CONFIGS 数据`)
        }
      } catch (err) {
        logger.error(LogCategory.CONFIG, `ConfigDbManager: 导入 model_${language}.json 失败:`, err)
      }
    } else {
      logger.warn(LogCategory.CONFIG, `ConfigDbManager: 模型配置文件不存在: ${localPresetPath}`)
    }

    // 加载 ollama_[lang].json
    const ollamaPresetPath = ResourceLocator.resolveModelConfig(`ollama_${language}.json`)
    if (fs.existsSync(ollamaPresetPath)) {
      try {
        const content = fs.readFileSync(ollamaPresetPath, 'utf-8')
        if (content && content.trim() !== '') {
          const config = JSON.parse(content)
          insertStmt.run('LOCAL_MODEL_CONFIGS_OLLAMA', JSON.stringify(config), now)
          logger.debug(
            LogCategory.CONFIG,
            `ConfigDbManager: 成功导入初始 LOCAL_MODEL_CONFIGS_OLLAMA 数据`
          )
        }
      } catch (err) {
        logger.error(LogCategory.CONFIG, `ConfigDbManager: 导入 ollama_${language}.json 失败:`, err)
      }
    } else {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: Ollama 模型配置文件不存在: ${ollamaPresetPath}`
      )
    }

    // 加载 providers_[lang].json 到 CLOUD_MODEL_CONFIGS
    const providersPresetPath = ResourceLocator.resolveModelConfig(`providers_${language}.json`)
    if (fs.existsSync(providersPresetPath)) {
      try {
        const content = fs.readFileSync(providersPresetPath, 'utf-8')
        if (content && content.trim() !== '') {
          const localPresets = JSON.parse(content)
          if (Array.isArray(localPresets)) {
            // 映射预设确保包含 provider 字段
            const mappedPresets = localPresets.map((p: any) => ({ ...p, provider: p.id }))
            insertStmt.run('CLOUD_MODEL_CONFIGS', JSON.stringify(mappedPresets), now)
            logger.debug(
              LogCategory.CONFIG,
              `ConfigDbManager: 成功导入初始 CLOUD_MODEL_CONFIGS 数据 (${mappedPresets.length} 个服务商)`
            )
          }
        }
      } catch (err) {
        logger.error(
          LogCategory.CONFIG,
          `ConfigDbManager: 导入 providers_${language}.json 失败:`,
          err
        )
      }
    } else {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: 云端模型配置文件不存在: ${providersPresetPath}`
      )
    }

    // 3. 构建并写入/更新初始 DIMENSION_POLICIES 策略项（DEC-03 & PRD-0059）
    // 必须使用 INSERT OR REPLACE 确保预置策略（如 isPanDimension、isMultiSelect）变更时能同步刷新主库策略，
    // 避免旧库中的历史策略因 INSERT OR IGNORE 永久冻结
    try {
      const presetPolicyPath = resolvePresetPolicyPath(host)
      if (presetPolicyPath && fs.existsSync(presetPolicyPath)) {
        const raw = fs.readFileSync(presetPolicyPath, 'utf-8')
        db.prepare(
          `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('DIMENSION_POLICIES', ?, ?)`
        ).run(raw, now)
        logger.debug(
          LogCategory.CONFIG,
          'ConfigDbManager: 成功从 preset 导入并刷新 DIMENSION_POLICIES 数据'
        )
      }
    } catch (policyErr) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 写入 DIMENSION_POLICIES 失败:', policyErr)
    }
  } catch (error) {
    logger.error(LogCategory.CONFIG, 'ConfigDbManager: 导入初始 system_config 失败:', error)
  }
}

/**
 * 将源自 file-extension-policies.json (SSOT) 的全局文件常量配置写入 file_constants 表（先清空再导入）
 * 【种子导入，非客户端配置变更写库】file_constants 由 @firefly/shared JSON SSOT 派生，云端无对应托管端点，
 * 必须保留以支撑离线首启；云端下行不覆盖此表。
 */
export function loadInitialFileConstantsToDb(
  host: ConfigDbDimensionsAndWorkflowsHost,
  db: Database.Database
): void {
  try {
    // 默认基于 @firefly/shared (file-extension-policies.json) 单一事实源派生标准常量
    const defaultConstants: Record<string, any> = {
      group_ext_map: CATEGORY_EXT_MAP,
      group_mime_map: CATEGORY_MIME_MAP,
      ext_to_mime_map: EXT_TO_MIME_MAP,
      browser_native_image_exts: BROWSER_NATIVE_IMAGE_EXTS,
      decodable_image_exts: DECODABLE_IMAGE_EXTS
    }

    let parsed = defaultConstants
    const configPath = host.getConfigFilePath('file-constants.json')
    if (fs.existsSync(configPath)) {
      try {
        const raw = fs.readFileSync(configPath, 'utf-8')
        parsed = { ...defaultConstants, ...JSON.parse(raw) }
      } catch (e: any) {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 解析外部 file-constants.json 异常: ${e.message}`
        )
      }
    }

    const insertStmt = db.prepare(
      `INSERT OR REPLACE INTO file_constants (key, value, updated_at) VALUES (?, ?, ?)`
    )

    db.transaction(() => {
      db.prepare('DELETE FROM file_constants').run()
      Object.entries(parsed).forEach(([key, value]) => {
        insertStmt.run(key, JSON.stringify(value), new Date().toISOString())
      })
    })()

    // 同步更新 @firefly/shared 运行时常量缓存
    updateRuntimeFileConstants(parsed)

    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: 成功导入初始 file_constants 数据 (SSOT 对齐)`
    )
  } catch (error) {
    logger.error(LogCategory.CONFIG, 'ConfigDbManager: 导入初始 file_constants 失败:', error)
  }
}

/**
 * 从 local_workflow_{language}.json 读取初始官方工作流配置写入 DB
 */
export function loadInitialLocalWorkflowsToDb(
  host: ConfigDbDimensionsAndWorkflowsHost,
  db: Database.Database,
  language: string
): void {
  try {
    let configPath = host.getConfigFilePath(`local_workflow_${language}.json`)
    if (!fs.existsSync(configPath)) {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: 未找到语言 [${language}] 的工作流配置，降级使用 local_workflow_zh-CN.json`
      )
      configPath = host.getConfigFilePath('local_workflow_zh-CN.json')
    }

    if (!fs.existsSync(configPath)) {
      logger.error(
        LogCategory.CONFIG,
        `ConfigDbManager: 初始 local_workflow 配置文件不存在: ${configPath}`
      )
      return
    }

    // 启动防卡顿快路径：仅当文件尺寸/mtime 与语种印记未变，且全部官方流与通用流完整存在时才跳过解析与写库
    const fileStat = fs.statSync(configPath)
    const seedPrefix = `${language}|${path.basename(configPath)}|${fileStat.size}|${Math.trunc(fileStat.mtimeMs)}`
    try {
      const storedStampRow = db
        .prepare(`SELECT value FROM system_config WHERE key = 'LOCAL_WORKFLOWS_SEED_STAMP' LIMIT 1`)
        .get() as { value: string } | undefined
      const storedStamp = storedStampRow?.value ? JSON.parse(storedStampRow.value) : undefined
      if (typeof storedStamp === 'string' && storedStamp.startsWith(`${seedPrefix}|`)) {
        const expectedCount = Number(storedStamp.slice(seedPrefix.length + 1))
        const officialCountRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM local_workflows WHERE source = 'official'`)
          .get() as { cnt: number } | undefined
        const generalInboxRow = db
          .prepare(
            `SELECT 1 FROM local_workflows WHERE id = 'builtin.workflow.general-inbox' LIMIT 1`
          )
          .get()
        if (
          Number.isFinite(expectedCount) &&
          expectedCount > 0 &&
          (officialCountRow?.cnt ?? 0) >= expectedCount &&
          generalInboxRow
        ) {
          logger.debug(
            LogCategory.CONFIG,
            `ConfigDbManager: local_workflows 种子印记未变化 (${storedStamp})，跳过重复 JSON 解析与事务 upsert`
          )
          // 即使种子印记未变，仍幂等对账已绑定官方工作区的多语言默认提示词（自愈切语种前的存量中文快照）
          syncBoundWorkspaceLocalizedPrompts(db)
          return
        }
      }
    } catch (stampErr) {
      // 印记探测异常时按正常全量导入兜底，不阻断初始化
      logger.debug(
        LogCategory.CONFIG,
        'ConfigDbManager: local_workflows 种子印记探测异常，降级全量导入:',
        stampErr
      )
    }

    const raw = fs.readFileSync(configPath, 'utf-8')
    let workflows: any[] = []
    try {
      workflows = JSON.parse(raw)
    } catch (e) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 解析 local_workflow JSON 失败:', e)
      return
    }

    if (!Array.isArray(workflows) || workflows.length === 0) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: local_workflow 配置格式非法或内容为空')
      return
    }

    const dao = new LocalWorkflowDao(db)
    let failedUpserts = 0
    db.transaction(() => {
      for (const item of workflows) {
        try {
          dao.upsert({
            id: item.id,
            user_id: null,
            author: item.author || 'Firefly Official',
            name: item.name,
            version: item.version || '1.0.0',
            persona: item.persona,
            category: item.category,
            summary: item.summary,
            source: 'official',
            status: item.status || 'published',
            workspace_config:
              typeof item.workspace_config === 'object'
                ? JSON.stringify(item.workspace_config)
                : item.workspace_config,
            naming_pattern: item.naming_pattern,
            naming_template: item.naming_template,
            preset_directory_tree:
              typeof item.preset_directory_tree === 'object'
                ? JSON.stringify(item.preset_directory_tree)
                : item.preset_directory_tree,
            preview_tree:
              typeof item.preview_tree === 'object'
                ? JSON.stringify(item.preview_tree)
                : item.preview_tree,
            icon_svg: item.icon_svg
          } as any)
        } catch (err) {
          failedUpserts += 1
          logger.error(LogCategory.CONFIG, `ConfigDbManager: 写入工作流失败 [${item.id}]:`, err)
        }
      }
      // 确保官方通用文件工作流始终落库持久化，满足外键约束
      try {
        host.ensureUniversalGeneralWorkflowInDb(db)
      } catch (err) {
        failedUpserts += 1
        logger.error(LogCategory.CONFIG, 'ConfigDbManager: 写入官方通用工作流失败:', err)
      }
      if (failedUpserts === 0) {
        const seedStamp = `${seedPrefix}|${workflows.length}`
        db.prepare(
          `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('LOCAL_WORKFLOWS_SEED_STAMP', ?, ?)`
        ).run(JSON.stringify(seedStamp), new Date().toISOString())
      }
    })()

    // 紧接着 loadAllConfigsFromDb 会统一反序列化一次 local_workflows，此处不再冗余全表 getAll()
    syncBoundWorkspaceLocalizedPrompts(db)
    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: 初始 local_workflows 配置写入完成 (${workflows.length} 个官方流, 语言: ${language})`
    )
  } catch (error) {
    logger.error(LogCategory.CONFIG, 'ConfigDbManager: 加载初始 local_workflow 失败:', error)
  }
}

const LOCALIZED_WORKFLOW_PROMPT_KEYS = [
  'qualityScorePrompt',
  'tagGenerationPrompt',
  'unitRecognitionPrompt'
] as const

/**
 * 同步已绑定官方工作流的工作区基线提示词为当前语言版本：
 * 切换语言或重启后，local_workflows 已刷新为目标语言，但 workspaces.workspace_config.baseAIConfig
 * 中持久化的是绑定时的语言快照；本函数仅刷新 baseAIConfig 中的官方默认提示词字段，
 * 严禁修改用户 overrides（遵循 ADR-0062 用户显式意图优先）。
 */
export function syncBoundWorkspaceLocalizedPrompts(db: Database.Database): number {
  try {
    const hasWorkspacesTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspaces' LIMIT 1`)
      .get()
    if (!hasWorkspacesTable) return 0

    const rows = db
      .prepare(
        `SELECT workspace_id, bound_workflow_id, workspace_config
         FROM workspaces
         WHERE workspace_config IS NOT NULL`
      )
      .all() as Array<{
      workspace_id: number
      bound_workflow_id: string | null
      workspace_config: string | null
    }>
    if (rows.length === 0) return 0

    const selectOfficialWorkflow = db.prepare(
      `SELECT workspace_config FROM local_workflows WHERE id = ? AND source = 'official' LIMIT 1`
    )
    const updateWorkspaceConfig = db.prepare(
      `UPDATE workspaces SET workspace_config = ? WHERE workspace_id = ?`
    )

    const templatePromptCache = new Map<
      string,
      Partial<Record<(typeof LOCALIZED_WORKFLOW_PROMPT_KEYS)[number], string>> | null
    >()
    const updates: Array<{ workspaceId: number; serialized: string }> = []

    for (const row of rows) {
      const parsed = parseWorkspaceConfig(row.workspace_config)
      if (parsed.status !== 'ready') continue

      const workflowId = row.bound_workflow_id || parsed.workflowId || null
      if (!workflowId) continue

      let templatePrompts = templatePromptCache.get(workflowId)
      if (templatePrompts === undefined) {
        const wfRow = selectOfficialWorkflow.get(workflowId) as
          | { workspace_config: string | null }
          | undefined
        templatePrompts = null
        if (wfRow?.workspace_config) {
          try {
            const wfParsed = JSON.parse(wfRow.workspace_config)
            const baseAi = wfParsed?.baseAIConfig
            if (baseAi && typeof baseAi === 'object') {
              const extracted: Partial<
                Record<(typeof LOCALIZED_WORKFLOW_PROMPT_KEYS)[number], string>
              > = {}
              for (const key of LOCALIZED_WORKFLOW_PROMPT_KEYS) {
                if (typeof baseAi[key] === 'string') {
                  extracted[key] = baseAi[key]
                }
              }
              templatePrompts = extracted
            }
          } catch {
            // 忽略损坏的模板 JSON
          }
        }
        templatePromptCache.set(workflowId, templatePrompts)
      }
      if (!templatePrompts) continue

      const nextBaseAIConfig = { ...parsed.baseAIConfig }
      let changed = false
      for (const key of LOCALIZED_WORKFLOW_PROMPT_KEYS) {
        const localizedPrompt = templatePrompts[key]
        if (typeof localizedPrompt === 'string' && nextBaseAIConfig[key] !== localizedPrompt) {
          nextBaseAIConfig[key] = localizedPrompt
          changed = true
        }
      }
      if (!changed) continue

      const updated = {
        ...parsed,
        baseAIConfig: nextBaseAIConfig,
        policyVersion: parsed.policyVersion + 1
      }
      updates.push({
        workspaceId: row.workspace_id,
        serialized: serializeWorkspaceConfig(updated)
      })
    }

    if (updates.length === 0) return 0

    db.transaction(() => {
      for (const item of updates) {
        updateWorkspaceConfig.run(item.serialized, item.workspaceId)
      }
    })()

    for (const item of updates) {
      invalidateWorkspacePolicyCache(item.workspaceId)
    }

    logger.info(
      LogCategory.CONFIG,
      `ConfigDbManager: 已同步 ${updates.length} 个已绑定工作区的官方默认提示词为当前语言`
    )
    return updates.length
  } catch (error) {
    logger.warn(
      LogCategory.CONFIG,
      'ConfigDbManager: 同步已绑定工作区多语言提示词失败（不阻断初始化）:',
      error
    )
    return 0
  }
}

/**
 * 确保官方通用文件工作流持久化落库到 local_workflows 表中，物理满足外键约束
 */
export function ensureUniversalGeneralWorkflowInDb(db?: Database.Database): LocalWorkflowRecord {
  const targetDb = db || databaseService.db
  const universalWf = createUniversalGeneralWorkflow()
  if (targetDb) {
    try {
      const dao = new LocalWorkflowDao(targetDb)
      dao.upsert({
        id: universalWf.id,
        user_id: null,
        author: universalWf.author || 'Firefly Official',
        name: universalWf.name,
        version: universalWf.version || '1.0.0',
        persona: universalWf.persona,
        category: universalWf.category,
        summary: universalWf.summary,
        source: 'official',
        status: universalWf.status || 'published',
        workspace_config:
          typeof universalWf.workspace_config === 'object'
            ? JSON.stringify(universalWf.workspace_config)
            : universalWf.workspace_config,
        naming_pattern: universalWf.naming_pattern,
        naming_template: universalWf.naming_template,
        preset_directory_tree:
          typeof universalWf.preset_directory_tree === 'object'
            ? JSON.stringify(universalWf.preset_directory_tree)
            : universalWf.preset_directory_tree,
        preview_tree:
          typeof universalWf.preview_tree === 'object'
            ? JSON.stringify(universalWf.preview_tree)
            : universalWf.preview_tree,
        icon_svg: universalWf.icon_svg
      } as any)
    } catch (err) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 写入通用工作流到 DB 异常:', err)
    }
  }
  return universalWf
}

/**
 * 构造官方标准通用文件工作流 (不设包含规则白名单，全格式放行)
 */
export function createUniversalGeneralWorkflow(): LocalWorkflowRecord {
  return {
    id: 'builtin.workflow.general-inbox',
    user_id: null,
    author: 'Firefly Official',
    name: t('通用文件收纳与分类体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    summary: t('适用于日常杂项文件、通用资料与冷门未分类文件的综合整理体系，全格式放行不设限'),
    source: 'official',
    status: 'published',
    naming_pattern: t('[创建日期]_[业务分类]_[文件名称]'),
    naming_template: `[{TAG:${t('属性')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: JSON.stringify([
      {
        name: t('01-收件整理'),
        children: [{ name: t('待处理与临时中转') }, { name: t('近期常用') }]
      },
      {
        name: t('02-分类存放'),
        children: [{ name: t('文档与资料') }, { name: t('媒体与图片') }, { name: t('应用与软件') }]
      },
      {
        name: t('03-长期归档'),
        children: [{ name: t('已完结归档') }, { name: t('重要备份') }]
      }
    ]),
    preview_tree: null,
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
    workspace_config: JSON.stringify({
      schemaVersion: 1,
      status: 'ready',
      policyVersion: 1,
      presetVersion: CURRENT_WORKFLOW_PRESET_VERSION,
      workflowId: 'builtin.workflow.general-inbox',
      extensionWeights: {},
      customExcludeRules: [],
      customIncludeRules: [],
      // 【窄边界适配】第 71 个通用流唯一基线：统一直接消费 DEFAULT_UNBOUND_AI_CONFIG，
      // 彻底删除 quick_name/classic_light/256 旧默认值（§2.1 唯一事实源统一替换点 2）
      baseAIConfig: DEFAULT_UNBOUND_AI_CONFIG,
      workflowPluginDefaults: [],
      configuredAt: 1762425600000
    }),
    created_at: '2026-01-01T00:00:00.000Z',
    modified_at: '2026-01-01T00:00:00.000Z'
  }
}

/**
 * 获取本地工作流列表（从数据中枢缓存获取，无缓存时回退 DB 查询）
 */
export function getLocalWorkflows(
  host: ConfigDbDimensionsAndWorkflowsHost,
  filter?: { source?: string; category?: string }
): LocalWorkflowRecord[] {
  let list = host.getLocalWorkflowsCache()
  if (list.length === 0) {
    const db = databaseService.db
    if (db) {
      try {
        const dao = new LocalWorkflowDao(db)
        const loaded = dao.getAll()
        host.setLocalWorkflowsCache(loaded)
        list = loaded
      } catch (err) {
        logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 兜底查询 local_workflows 失败:', err)
      }
    }
  }
  // 确保列表常驻包含官方预置的通用文件工作流（零白名单限制），且确保持久化入库以满足外键约束
  if (!list.some(w => w.id === 'builtin.workflow.general-inbox')) {
    const universalWf = host.ensureUniversalGeneralWorkflowInDb()
    list = [universalWf, ...list]
    host.setLocalWorkflowsCache(list)
  }
  if (filter?.source) {
    list = list.filter(w => w.source === filter.source)
  }
  if (filter?.category) {
    list = list.filter(w => w.category === filter.category)
  }
  return list
}

/**
 * 从权威数据源构建受控维度列表（PRD-0059 核心架构重构）
 *
 * 【已裁定目标态（PRD-0059 v1.1 §1）】主源 = **本地 AOT 受控事实源**，不经 Omni HTTP 拉取：
 *   · 桌面主进程严禁直接解密/挂载 `semantic.pack`（AGENTS.md 硬性契约）；
 *   · Omni 侧亦未提供 `/api/v1/taxonomy/dimensions` 端点（全仓 0 命中，仅 `taxonomy/aliases`）；
 *   · 故读取侧以随包分发的 `builtin-tag-identity.json`（+ OMW 根维度常量）为权威源，
 *     展示名经 `tag_aliases` 分表按 locale 还原 —— 即原设计中的「三级降级第 3 级」，
 *     经裁定**升格为确定性主路径**（随包分发、无网络依赖、单测可复现）。
 *
 * 1. 主源：内置受控事实源 (builtin-tag-identity.json + OMW 受控根维度)，以稳定 code 为唯一主键
 * 2. 展示名：优先从当前语言 tag_aliases 单表还原，回退别名表与 en/slug
 * 3. 增量策略：从 system_config.DIMENSION_POLICIES 或 dimension-policies.json 合并门限与 flag
 */
export function loadDimensionsFromAuthority(
  host: ConfigDbDimensionsAndWorkflowsHost,
  language: string,
  db?: Database.Database
): Array<any> {
  const dimensions: Array<any> = []
  const dimCodeSet = new Set<string>()

  // 1. 尝试从单表 tag_aliases 加载当前语言规范展示名 (tag_code -> lemma WHERE is_canonical = 1)
  const aliasMap = new Map<string, string>()
  if (db) {
    const safeLocale = normalizeSupportedLocale(language)
    try {
      const rows = db
        .prepare(
          `SELECT tag_code, lemma FROM tag_aliases
           WHERE locale = ? AND is_canonical = 1`
        )
        .all(safeLocale) as Array<{ tag_code: string; lemma: string }>
      for (const r of rows) {
        aliasMap.set(r.tag_code, r.lemma)
      }
    } catch (err) {
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 读取 tag_aliases(${safeLocale}) 规范名失败，降级本地别名:`,
        err
      )
    }
  }

  // 2. 加载 DIMENSION_POLICIES 增量策略 (门限、适用格式、上下文线索、flags)
  let policies: Record<string, any> = {}
  if (db) {
    try {
      const row = db
        .prepare(`SELECT value FROM system_config WHERE key = 'DIMENSION_POLICIES' LIMIT 1`)
        .get() as { value: string } | undefined
      if (row?.value) {
        policies = JSON.parse(row.value)
      }
    } catch (policyErr) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 读取 DIMENSION_POLICIES 失败:', policyErr)
    }
  }
  if (Object.keys(policies).length === 0) {
    const presetPolicyPath = resolvePresetPolicyPath(host)
    if (presetPolicyPath && fs.existsSync(presetPolicyPath)) {
      try {
        policies = JSON.parse(fs.readFileSync(presetPolicyPath, 'utf-8'))
      } catch (error) {
        logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 解析预置 DIMENSION_POLICIES 失败:', error)
      }
    }
  }

  // 辅助策略查找：优先按 code，其次按 id 查找策略项
  const getPolicy = (code: string, id?: number) => {
    if (policies[code]) return policies[code]
    if (id !== undefined) {
      for (const p of Object.values(policies)) {
        if (p && typeof p === 'object' && p.id === id) return p
      }
    }
    return undefined
  }

  // 3. 加载预置权威事实源 builtin-tag-identity.json
  const identityPath = resolveBuiltinIdentityPath()
  let identityData: any = null
  if (identityPath && fs.existsSync(identityPath)) {
    try {
      identityData = JSON.parse(fs.readFileSync(identityPath, 'utf-8'))
    } catch (err) {
      logger.warn(LogCategory.CONFIG, `ConfigDbManager: 读取 builtin-tag-identity 失败:`, err)
    }
  }

  if (identityData && Array.isArray(identityData.dimensions)) {
    // 3.1 聚合子标签词表：按 dimId 或 parentCodes 聚合成 tags 数组
    const dimTagsMap = new Map<number, string[]>()
    const codeTagsMap = new Map<string, string[]>()
    if (Array.isArray(identityData.tags)) {
      for (const tagItem of identityData.tags) {
        const isZh = language.toLowerCase().startsWith('zh')
        const canonical = isZh ? getCanonicalConceptName(tagItem.code) : undefined
        const identityAlias =
          tagItem.aliases?.[language] || tagItem.aliases?.['zh-CN'] || tagItem.en
        const dbAlias = aliasMap.get(tagItem.code)
        // 若 dbAlias 为单字且 identityAlias 存在且长度大于 1（例如 '内' vs '内部', '共' vs '公开'），严禁被单字污染覆盖
        const safeDbAlias =
          dbAlias && isZh && dbAlias.length === 1 && identityAlias && identityAlias.length > 1
            ? undefined
            : dbAlias
        const tagDisplay = canonical || safeDbAlias || identityAlias || tagItem.code
        if (tagItem.dimId !== undefined) {
          const list = dimTagsMap.get(tagItem.dimId) || []
          list.push(tagDisplay)
          dimTagsMap.set(tagItem.dimId, list)
        }
        if (Array.isArray(tagItem.parentCodes)) {
          for (const p of tagItem.parentCodes) {
            const list = codeTagsMap.get(p) || []
            list.push(tagDisplay)
            codeTagsMap.set(p, list)
          }
        }
      }
    }

    // 3.2 遍历构建受控维度
    for (const d of identityData.dimensions) {
      const code = d.code
      if (!code || dimCodeSet.has(code)) continue
      dimCodeSet.add(code)

      const policy = getPolicy(code, d.dimId)
      const dimName =
        aliasMap.get(code) || d.aliases?.[language] || d.aliases?.['zh-CN'] || d.en || code

      const aft = policy?.applicableFileTypes || policy?.applicable_file_types || ['*']
      const ch = policy?.contextHints || policy?.context_hints || []
      const threshold = policy?.threshold !== undefined ? policy.threshold : 0.6
      const parentCodes = Array.isArray(d.parentCodes) ? [...d.parentCodes] : []
      const depth = d.depth !== undefined ? d.depth : parentCodes.length > 0 ? 2 : 1
      const codeTags = codeTagsMap.get(code) || []
      const dimTags = d.dimId !== undefined ? dimTagsMap.get(d.dimId) || [] : []
      const childTags = Array.from(new Set([...codeTags, ...dimTags]))

      const isExtensionDim =
        policy?.metadata?.flag?.isExtensionDimension !== undefined
          ? Boolean(policy.metadata.flag.isExtensionDimension)
          : Boolean(code.endsWith('_extensions') || code.endsWith('.extensions'))

      const metaObj: any = {
        flag: {
          isPanDimension: Boolean(policy?.metadata?.flag?.isPanDimension),
          isRequiresAI: Boolean(policy?.metadata?.flag?.isRequiresAI),
          isMultiSelect: Boolean(policy?.metadata?.flag?.isMultiSelect),
          isExtensionDimension: isExtensionDim
        }
      }

      dimensions.push({
        id: policy?.id ?? d.dimId,
        code,
        name: dimName,
        level: depth,
        depth,
        tags: childTags,
        description: '', // PRD-0059 AC-4: 维度元数据描述退役
        applicableFileTypes: aft,
        applicable_file_types: aft,
        contextHints: ch,
        context_hints: ch,
        triggerConditions: d.triggerConditions || [],
        parentCodes,
        threshold,
        metadata: metaObj
      })
    }
  }

  // 4. 补充受控 OMW 根维度（若尚未包含）以补齐权威全集 96 个受控维度
  for (const omw of OMW_CONTROLLED_DIMENSIONS) {
    if (dimCodeSet.has(omw.code)) continue
    dimCodeSet.add(omw.code)
    const policy = getPolicy(omw.code, omw.id)
    const dimName = aliasMap.get(omw.code) || (language.startsWith('zh') ? omw.zh : omw.en)
    const aft = policy?.applicableFileTypes || policy?.applicable_file_types || ['*']
    const ch = policy?.contextHints || policy?.context_hints || []
    const threshold = policy?.threshold !== undefined ? policy.threshold : 0.6
    const metaObj: any = {
      flag: {
        isPanDimension: Boolean(policy?.metadata?.flag?.isPanDimension),
        isRequiresAI: Boolean(policy?.metadata?.flag?.isRequiresAI),
        isMultiSelect: Boolean(policy?.metadata?.flag?.isMultiSelect),
        isExtensionDimension: Boolean(policy?.metadata?.flag?.isExtensionDimension)
      }
    }

    dimensions.push({
      id: policy?.id ?? omw.id,
      code: omw.code,
      name: dimName,
      level: 1,
      depth: 1,
      tags: [],
      description: '',
      applicableFileTypes: aft,
      applicable_file_types: aft,
      contextHints: ch,
      context_hints: ch,
      triggerConditions: [],
      parentCodes: omw.parentCodes,
      threshold,
      metadata: metaObj
    })
  }

  return dimensions
}

/**
 * 启动期异步预载维度数据源并缓存 (PRD-0059)
 */
export async function preloadFileDimensions(
  host: ConfigDbDimensionsAndWorkflowsHost,
  language: string
): Promise<void> {
  try {
    const db = databaseService.db
    const dims = host.loadDimensionsFromAuthority(language, db || undefined)
    host.setFileDimensionsCache(dims)
    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: 维度数据源预载完成，共 ${dims.length} 个维度 (语言: ${language})`
    )
  } catch (err) {
    logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 预载维度数据源异常:', err)
  }
}

/**
 * 获取维度数据 (PRD-0059 权威维度数据源重构)
 * 1. 优先微秒级返回已预载并物化的内存缓存 fileDimensionsCache
 * 2. 若未缓存 (离线/单测)，执行三级降级状态机从权威事实源同步组装并回填缓存
 */
export function getFileDimensions(host: ConfigDbDimensionsAndWorkflowsHost): Array<any> {
  const cached = host.getFileDimensionsCache()
  if (cached.length > 0) {
    return cached
  }

  try {
    const language = host.getCurrentLanguage() || 'zh-CN'
    const db = databaseService.db
    const dims = host.loadDimensionsFromAuthority(language, db || undefined)
    host.setFileDimensionsCache(dims)
    return host.getFileDimensionsCache()
  } catch (err) {
    logger.error(LogCategory.CONFIG, 'ConfigDbManager: 获取维度数据失败:', err)
    return []
  }
}

/**
 * 维度名黑名单（R-G2-07 按名拒绝的数据源）
 *
 * 从权威维度集 getFileDimensions() 收集全部维度展示名（当前语言），
 * 供标签准入闸 isTagAdmissible 的 dimensionNames 入参消费：AI 误将维度名
 * 本身作为内容标签时按名拒绝（如「作者」同时是 OMW 受控根维度 hownet.*[作者]）。
 */
export function getDimensionNameBlacklist(host: ConfigDbDimensionsAndWorkflowsHost): Set<string> {
  const set = new Set<string>()
  try {
    for (const dim of host.getFileDimensions()) {
      const name = typeof dim?.name === 'string' ? dim.name.trim() : ''
      // 占位名 = code 本身（维度别名缺失时的兜底），不属于用户可读维度名，排除
      if (name && name !== dim?.code) {
        set.add(name)
      }
    }
  } catch (err) {
    // 降级不静默：黑名单构建失败时上报，闸门退化为仅按受控根 code 拦截（仍安全）
    logger.warn(
      LogCategory.CONFIG,
      'ConfigDbManager: 构建维度名黑名单失败，闸门退化为仅受控根 code 拦截:',
      err
    )
  }
  return set
}
