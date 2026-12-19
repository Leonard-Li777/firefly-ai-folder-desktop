/**
 * 工作区文件准入与过滤策略深模块 (WorkspaceAdmissionService)
 *
 * 职责边界：
 * 1. 单一配置源：所有包含（白名单）与排除（黑名单）规则统一持久化在 `workspaces.workspace_config` JSON 与 `bound_workflow_id` 中，
 *    无 `whitelist_patterns` 物理数据库列。
 * 2. 四阶单层短路决策：系统硬排除 > 用户自定义排除规则 (customExcludeRules) > 排他包含规则 (customIncludeRules + 8 种伴生文件特权) > 默认准入放行。
 * 3. 版本单调递增与指纹短路 (M01/M02)：主进程唯一版本权威。当修改 AI 温度/并发/Prompt/命名模板等非准入字段时，
 *    准入指纹完全一致且元数据已对齐，直接短路返回零 I/O；指纹变化时原子自增 policyVersion。
 * 4. 索引解绑绝不删物理文件 (IN-02 铁律)：策略收紧后仅从 `workspace_files` 与 `analysis_queue` 移除失配索引及待处理任务，
 *    绝对禁止调用 `fs.unlink` / `fs.rm` 删除用户磁盘上的物理文件。
 * 5. 准入对账后置回写与非阻塞自愈 (Y-02/Y-07)：workspaces.meta.admittedPolicyHash 仅在解绑、裁剪与重扫全部成功后回写；
 *    启动时由 reconcileAllWorkspacesOnStartup 异步非阻塞对账自愈。
 */

import type { Database } from 'better-sqlite3'
import path from 'node:path'
import {
  DEFAULT_UNBOUND_AI_CONFIG,
  isWorkspaceConfigReady,
  parseWorkspaceConfig,
  sanitizeWorkspaceAIConfig,
  serializeWorkspaceConfig,
  LAYOUT_KEYS,
  type LayoutKey,
  type IFilterRule,
  type LocalWorkflowRecord,
  type TechnicalEngineParameters,
  type BaseAIConfig,
  type WorkspaceConfig,
  type WorkspaceConfigIntent,
  type WorkspaceConfigReady,
  type WorkspacePluginId
} from '@firefly/types'
import {
  compileFilterPolicy,
  computeAdmissionFingerprint,
  invalidateWorkspacePolicyCache,
  isPolicyRelaxed,
  LogCategory,
  logger,
  resolveEffectiveFilterPolicy,
  shouldDescendDirectory,
  shouldIgnoreFileByRules,
  shouldIngressFile,
  type EffectiveFilterPolicy
} from '@firefly/shared'
import {
  LOCAL_WORKFLOW_SOURCE,
  CURRENT_WORKFLOW_PRESET_VERSION
} from '../../config/local-workflow-source'

/**
 * 【窄边界局部适配 · Group A 合流接缝】
 * 本 Worktree 的 WorkspaceConfigReady 尚未合入 presetVersion/pluginOverrides/workflowPluginDefaults
 * 三个冻结字段（L3 规格书 §2.2.2），此处以交叉类型局部扩展；
 * Group A 合流后删除本定义并直接引用 @firefly/types。
 */
type WorkspaceConfigReadyV2 = WorkspaceConfigReady & {
  presetVersion?: number
  workflowPluginDefaults?: WorkspacePluginId[]
  pluginOverrides?: Partial<Record<WorkspacePluginId, boolean>>
}

export interface WorkspacePolicyMutation {
  workflowId?: string | null
  /** 期望的推荐/适配布局模式（可选，切换工作流或恢复默认时重算） */
  defaultLayout?: LayoutKey
  restoreWorkflowDefault?: boolean
  /** 扩展名期望占比权重映射（null 表示重置为模板默认） */
  extensionWeights?: Record<string, number> | null
  /** 排他包含扩展名列表 (规范对称命名，如 ['.cr3', '.jpg']) */
  includeExts?: string[]
  /** 工作区专有包含规则列表 (标准规范命名) */
  customIncludeRules?: IFilterRule[]
  /** 工作区专有排除规则列表 (标准规范命名) */
  customExcludeRules?: IFilterRule[]
  baseAIConfig?: BaseAIConfig
  /** 工作流默认推荐启用的目录级插件清单（未绑定工作流时为 []） */
  workflowPluginDefaults?: WorkspacePluginId[]
  intent?: WorkspaceConfigIntent
  /** 全量替换或清空 overrides（传 null 表示彻底清空 overrides） */
  overrides?: Partial<TechnicalEngineParameters> | null
  /** 增量合并用补丁：仅包含本次新增或修改的键值（禁止通过传 undefined 表达删除） */
  overridePatch?: Partial<TechnicalEngineParameters>
  /** 显式恢复默认并从 overrides 中 delete 的字段名数组（解决 JSON 序列化丢弃 undefined 问题 [V11-05]） */
  restoreOverrideFields?: Array<keyof TechnicalEngineParameters>
  /** 目录级插件开关整字典替换或清空（传 null 表示清空全部插件覆盖） */
  pluginOverrides?: Partial<Record<WorkspacePluginId, boolean>> | null
  /** 目录级插件开关增量合并补丁：仅修改本次点击的单个/部分插件键 */
  pluginOverridePatch?: Partial<Record<WorkspacePluginId, boolean>>
  /** 显式恢复工作流/系统默认并从 pluginOverrides 中 delete 的插件 ID 数组 */
  restorePluginOverrideIds?: WorkspacePluginId[]
  advancedAIPrompts?: WorkspaceConfigReady['advancedAIPrompts']
  unitRecognition?: WorkspaceConfigReady['unitRecognition']
  /** 工作区级文件名显示优先级（true = 原文件名优先，false = AI 文件名优先） */
  swapFileNameDisplay?: boolean
  /** 工作区级空闲自动后台补全开关（false = 禁用自动空闲补全，true = 允许） */
  autoIdleBackfillEnabled?: boolean
  /** 显式切换工作流时默认清空旧 overrides/pluginOverrides；传 true 可显式保留 */
  preserveOverrides?: boolean
  /** 轻量乐观锁：可选传入期望 policyVersion 防止双端并发写覆写 */
  expectedPolicyVersion?: number
}

export interface PolicyImpactPreview {
  totalFiles: number
  includedFiles: number
  excludedFiles: number
  companionFilesProtected: number
  isSampled?: boolean
}

export interface AdmissionReconcileResult {
  policyVersion: number
  /** 编译后准入指纹是否发生变化（仅修改 AI 温度/并发/Prompt/命名模板时为 false，短路零 I/O） */
  admissionChanged: boolean
  /** 是否放宽了准入范围而触发了增量补扫（仅收紧规则或未变化时为 false） */
  needsRescan: boolean
  prunedFilesCount: number
  cancelledTasksCount: number
  cancelledTaskDetails?: {
    pendingCount: number
    analyzingCount: number
  }
  /** 本次写盘后已落库的最新 ready 配置快照（供旧写口委托方直接返回） */
  appliedConfig?: WorkspaceConfigReady
  /** 本次变更是否因工作流重绑/恢复默认而重置了目录命名与分析策略 */
  directoryContextReset?: boolean
}

export interface IWorkspaceAdmissionService {
  /** 获取编译后的不可变策略快照（内部管理 `${workspaceId}:${policyVersion}` 缓存） */
  getEffectivePolicy(workspaceId: number): EffectiveFilterPolicy

  /**
   * 判定单个文件或目录是否允许准入（封装四阶单层短路与伴生主文件同目录校验）
   */
  shouldAdmitFile(
    workspaceId: number,
    filePath: string,
    isDir: boolean,
    siblingEntries?: string[]
  ): boolean

  /**
   * 预览策略变更对当前工作区或探测画像的影响（含伴生文件保护计数，零污染生产策略缓存）
   */
  previewPolicyImpact(
    workspaceId: number,
    mutation: WorkspacePolicyMutation,
    probeExtensionCounts?: Record<string, number>
  ): Promise<PolicyImpactPreview>

  /**
   * 原子应用策略变更（唯一写入口，按 workspaceId 串行队列执行）：
   * 1. 忽略前端传入的旧版本，主进程为单一权威；
   * 2. 准入指纹比对：若指纹未变且 meta.admittedPolicyHash 匹配，短路返回零 I/O；
   * 3. 若指纹变化：自增 policyVersion，第一阶段微事务写入配置；
   * 4. 第二阶段非阻塞批量解绑失配文件（零磁盘 I/O）并取消队列任务；
   * 5. 若规则放宽则通知重扫；全流程成功后后置回写 workspaces.meta.admittedPolicyHash。
   */
  applyPolicyMutation(
    workspaceId: number,
    mutation: WorkspacePolicyMutation
  ): Promise<AdmissionReconcileResult>

  /**
   * 启动期电平触发自愈对账 (ALT-1 / Y-02 / Y-07)
   */
  reconcileAllWorkspacesOnStartup?(): Promise<number>
}

export interface WorkspaceAdmissionDependencies {
  db?: Database
  /** 运行期数据库提供者；返回 null 表示数据库尚未初始化，由 resolveDb 给出明确错误 */
  getDb?: () => Database | null
  systemRulesProvider?: () => IFilterRule[]
  queueCancelUnmatched?: (
    workspaceId: number,
    policy: EffectiveFilterPolicy
  ) => { cancelledCount: number } | Promise<{ cancelledCount: number }>
  onPolicyApplied?: (workspaceId: number, policy: EffectiveFilterPolicy) => void | Promise<void>
}

/**
 * 将扩展名字符串数组转换为标准 IFilterRule 数组
 */
export function normalizeExtensionsToFilterRules(exts: string[]): IFilterRule[] {
  const seen = new Set<string>()
  const rules: IFilterRule[] = []
  for (let i = 0; i < exts.length; i++) {
    const raw = typeof exts[i] === 'string' ? exts[i].trim().toLowerCase() : ''
    if (!raw) continue
    const normalized = raw.startsWith('.') ? raw : `.${raw}`
    if (seen.has(normalized)) continue
    seen.add(normalized)
    rules.push({
      id: `whitelist-${rules.length + 1}-${normalized.slice(1)}`,
      type: 'extension',
      value: normalized,
      isActive: true,
      isSystem: false
    })
  }
  return rules
}

/**
 * 归一化规则列表（兼容纯字符串与 IFilterRule 对象）
 */
function normalizeRuleList(
  rules: Array<IFilterRule | string> | undefined | null,
  prefix = 'rule'
): IFilterRule[] {
  if (!Array.isArray(rules)) return []
  const result: IFilterRule[] = []
  for (let i = 0; i < rules.length; i++) {
    const item = rules[i]
    if (typeof item === 'string') {
      const trimmed = item.trim().toLowerCase()
      if (!trimmed) continue
      const normalized = trimmed.startsWith('.') ? trimmed : `.${trimmed}`
      result.push({
        id: `${prefix}-${i + 1}-${normalized.slice(1)}`,
        type: 'extension',
        value: normalized,
        isActive: true,
        isSystem: false
      })
    } else if (item && typeof item === 'object' && typeof item.value === 'string') {
      const trimmed = item.value.trim()
      if (!trimmed) continue
      const value =
        item.type === 'extension'
          ? trimmed.toLowerCase().startsWith('.')
            ? trimmed.toLowerCase()
            : `.${trimmed.toLowerCase()}`
          : trimmed
      result.push({
        ...item,
        id: item.id || `${prefix}-${i + 1}`,
        value,
        isActive: item.isActive !== undefined ? Boolean(item.isActive) : true,
        isSystem: Boolean(item.isSystem)
      })
    }
  }
  return result
}

export class WorkspaceAdmissionService implements IWorkspaceAdmissionService {
  private deps: WorkspaceAdmissionDependencies
  /**
   * 按 workspaceId 维度的进程级串行执行队列（静态共享）：
   * DAO 委托路径与 IPC 单例路径共享同一队列，杜绝多实例并发写造成的 lost update [SLICE-07]
   */
  private static workspaceQueues = new Map<number, Promise<any>>()

  constructor(deps: WorkspaceAdmissionDependencies = {}) {
    this.deps = deps
  }

  /**
   * 启动期注入运行时依赖（生产单例为无参构造，由 initialization 在数据库就绪后调用）。
   *
   * 历史实现在这里用 `require('../database/database-service')` 兜底，但 electron-vite 会把
   * 主进程源码整体打进 main.js，产物中并不存在该相对路径，require 必然 MODULE_NOT_FOUND；
   * 且 DatabaseService 暴露的是 `db` getter 而非 `getDb()`。空 catch 把两种真实异常统一
   * 伪装成「数据库未初始化且未提供 db 依赖」，使「更新工作区配置」恒定失败且无法排障。
   * 因此改由启动链路注入静态 import 的实例，彻底绕开打包后的模块解析问题。
   */
  configureRuntimeDependencies(deps: {
    getDb: () => Database | null
    systemRulesProvider: () => IFilterRule[]
  }): void {
    this.deps.getDb = deps.getDb
    this.deps.systemRulesProvider = deps.systemRulesProvider
  }

  private resolveDb(): Database {
    if (this.deps.db) return this.deps.db
    if (this.deps.getDb) {
      const db = this.deps.getDb()
      if (db) return db
      throw new Error(
        '[WorkspaceAdmissionService] DB_NOT_INITIALIZED: databaseService.db is null, ensure databaseService.initialize() has completed'
      )
    }
    throw new Error(
      '[WorkspaceAdmissionService] DB_NOT_INITIALIZED: missing db dependency, pass { db } or call configureRuntimeDependencies()'
    )
  }

  private resolveSystemRules(): IFilterRule[] {
    if (this.deps.systemRulesProvider) {
      return this.deps.systemRulesProvider()
    }
    try {
      // 仅保留给单测 / 未打包环境；生产路径必须由 configureRuntimeDependencies 注入，
      // 因为打包产物里不存在该相对模块路径。
      const { loadIgnoreRules } = require('../analysis/analysis-exclusion-service')
      return loadIgnoreRules()
    } catch (error) {
      // 禁止静默降级：系统硬排除规则为空会让准入四阶判定的第一阶整段失效。
      logger.warn(
        LogCategory.MAIN,
        '[WorkspaceAdmissionService] 系统排除规则加载失败，请在启动期注入 systemRulesProvider:',
        error
      )
      return []
    }
  }

  /**
   * 串行包装执行器 (M02)
   */
  private async runSerialized<T>(workspaceId: number, fn: () => Promise<T>): Promise<T> {
    const prev = WorkspaceAdmissionService.workspaceQueues.get(workspaceId) || Promise.resolve()
    const next = (async () => {
      try {
        await prev
      } catch {
        // 忽略前一个任务的异常，不阻断后续任务排队
      }
      return await fn()
    })()
    WorkspaceAdmissionService.workspaceQueues.set(workspaceId, next)
    try {
      return await next
    } finally {
      if (WorkspaceAdmissionService.workspaceQueues.get(workspaceId) === next) {
        WorkspaceAdmissionService.workspaceQueues.delete(workspaceId)
      }
    }
  }

  /**
   * 从数据库或内置配置源加载工作流记录
   */
  private findWorkflowTemplate(
    db: Database,
    workflowId: string | null | undefined
  ): Partial<LocalWorkflowRecord> | null {
    if (!workflowId) return null
    try {
      const row = db.prepare('SELECT * FROM local_workflows WHERE id = ?').get(workflowId) as
        | Partial<LocalWorkflowRecord>
        | undefined
      if (row) return row
    } catch {
      // 表未就绪或查询异常时回退内置源
    }

    try {
      const builtins = LOCAL_WORKFLOW_SOURCE()
      const found = builtins.find(w => w.id === workflowId)
      if (found) {
        return found as unknown as Partial<LocalWorkflowRecord>
      }
    } catch {
      // 忽略内置源读取异常
    }
    return null
  }

  /**
   * 提取工作流模板中的预设 WorkspaceConfigReady
   */
  private extractWorkflowTemplateConfig(
    workflow: Partial<LocalWorkflowRecord> | null
  ): Partial<WorkspaceConfigReadyV2> | null {
    if (!workflow) return null
    const result: Partial<WorkspaceConfigReadyV2> = {}

    if (workflow.workspace_config) {
      try {
        const parsed =
          typeof workflow.workspace_config === 'string'
            ? JSON.parse(workflow.workspace_config)
            : workflow.workspace_config
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.customIncludeRules)) {
            result.customIncludeRules = normalizeRuleList(parsed.customIncludeRules, 'wf-include')
          }
          if (Array.isArray(parsed.customExcludeRules)) {
            result.customExcludeRules = normalizeRuleList(parsed.customExcludeRules, 'wf-exclude')
          }
          if (parsed.baseAIConfig) {
            result.baseAIConfig = parsed.baseAIConfig
          }
          if (parsed.extensionWeights && typeof parsed.extensionWeights === 'object') {
            result.extensionWeights = parsed.extensionWeights
          }
          if (Array.isArray(parsed.workflowPluginDefaults)) {
            result.workflowPluginDefaults = parsed.workflowPluginDefaults
          }
          if (typeof parsed.presetVersion === 'number') {
            result.presetVersion = parsed.presetVersion
          }
          if (
            typeof parsed.defaultLayout === 'string' &&
            Object.values(LAYOUT_KEYS).includes(parsed.defaultLayout as any)
          ) {
            result.defaultLayout = parsed.defaultLayout as LayoutKey
          }
        }
      } catch {
        // 忽略损坏的模板 JSON
      }
    }

    if (!result.extensionWeights && workflow.extensionWeights) {
      result.extensionWeights = workflow.extensionWeights
    }

    // 向下兼容旧版 filter_rules + filter_mode
    if (workflow.filter_rules) {
      try {
        const rawRules =
          typeof workflow.filter_rules === 'string'
            ? JSON.parse(workflow.filter_rules)
            : workflow.filter_rules
        if (Array.isArray(rawRules)) {
          const normalized = normalizeRuleList(rawRules, 'wf-legacy')
          if (workflow.filter_mode === 'whitelist') {
            result.customIncludeRules = [...(result.customIncludeRules || []), ...normalized]
          } else {
            result.customExcludeRules = [...(result.customExcludeRules || []), ...normalized]
          }
        }
      } catch {}
    }

    return result
  }

  /**
   * 获取指定工作区编译后的不可变过滤策略快照
   */
  getEffectivePolicy(workspaceId: number): EffectiveFilterPolicy {
    const db = this.resolveDb()
    const row = db
      .prepare(
        'SELECT workspace_id, workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = ?'
      )
      .get(workspaceId) as
      | {
          workspace_id: number
          workspace_config: string | null
          bound_workflow_id: string | null
        }
      | undefined

    const parsedConfig = parseWorkspaceConfig(row?.workspace_config)
    const isReady = parsedConfig.status === 'ready'
    const policyVersion = isReady ? parsedConfig.policyVersion || 1 : 0
    const systemRules = this.resolveSystemRules()

    // 若工作区配置已就绪，workspaces.workspace_config 即为唯一权威事实源；
    // 仅当工作区尚未物化就绪且绑定了 workflow 时，才回退读取 workflow 模板规则
    const boundWorkflowId =
      row?.bound_workflow_id ?? (isReady ? (parsedConfig.workflowId ?? null) : null)
    const workflowForFallback =
      !isReady && boundWorkflowId ? this.findWorkflowTemplate(db, boundWorkflowId) : null

    return resolveEffectiveFilterPolicy({
      workspaceId,
      policyVersion,
      systemRules,
      workflow: workflowForFallback,
      customExcludeRules: isReady ? parsedConfig.customExcludeRules : [],
      customIncludeRules: isReady ? parsedConfig.customIncludeRules : []
    })
  }

  /**
   * 判定单个文件或目录是否允许准入（封装四阶短路与伴生文件同目录校验）
   */
  shouldAdmitFile(
    workspaceId: number,
    filePath: string,
    isDir: boolean,
    siblingEntries?: string[]
  ): boolean {
    const policy = this.getEffectivePolicy(workspaceId)
    if (isDir) {
      return shouldDescendDirectory(filePath, policy)
    }
    return shouldIngressFile(filePath, false, policy, siblingEntries)
  }

  /**
   * 根据当前工作区状态与变更请求，构造合并后的目标配置与绑定工作流
   */
  private computeMergedState(
    db: Database,
    workspaceId: number,
    mutation: WorkspacePolicyMutation
  ): {
    nextConfig: WorkspaceConfigReady
    nextBoundWorkflowId: string | null
    currentPolicyVersion: number
    isWorkflowReset: boolean
  } {
    const row = db
      .prepare(
        'SELECT workspace_id, workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = ?'
      )
      .get(workspaceId) as
      | {
          workspace_id: number
          workspace_config: string | null
          bound_workflow_id: string | null
        }
      | undefined

    if (!row) {
      throw new Error(`WORKSPACE_NOT_FOUND: ${workspaceId}`)
    }

    const currentConfig = parseWorkspaceConfig(row.workspace_config)
    const currentReady = currentConfig.status === 'ready' ? currentConfig : null
    const currentPolicyVersion = currentReady ? currentReady.policyVersion || 0 : 0

    let nextBoundWorkflowId: string | null =
      row.bound_workflow_id ?? currentReady?.workflowId ?? null
    let templateOverlay: Partial<WorkspaceConfigReadyV2> | null = null

    // 轻量乐观锁：可选传入期望 policyVersion 防止双端并发写覆写
    if (
      mutation.expectedPolicyVersion !== undefined &&
      mutation.expectedPolicyVersion !== currentPolicyVersion
    ) {
      throw new Error(
        `POLICY_VERSION_CONFLICT: expected=${mutation.expectedPolicyVersion}, actual=${currentPolicyVersion}`
      )
    }

    // 显式解绑标记：mutation.workflowId === null（【解除绑定 (保留快照)】安全契约）
    const isExplicitUnbind = mutation.workflowId === null
    // 绑定切换标记：显式传入非空新工作流 ID（触发旧模板 isSystem: true 规则剥离）
    const isBindSwitch =
      !isExplicitUnbind && mutation.workflowId !== undefined && mutation.workflowId !== null

    if (mutation.restoreWorkflowDefault) {
      // 修复 High-01：未绑定工作流时严禁抛 BOUND_WORKFLOW_NOT_FOUND，
      // 改为加载 DEFAULT_UNBOUND_AI_CONFIG 与 workflowPluginDefaults: []
      const targetWfId =
        mutation.workflowId !== undefined ? mutation.workflowId : nextBoundWorkflowId
      if (!targetWfId) {
        nextBoundWorkflowId = null
        templateOverlay = {
          baseAIConfig: DEFAULT_UNBOUND_AI_CONFIG as unknown as BaseAIConfig,
          workflowPluginDefaults: []
        }
      } else {
        const wfRecord = this.findWorkflowTemplate(db, targetWfId)
        if (!wfRecord) {
          throw new Error(`WORKFLOW_TEMPLATE_NOT_FOUND: ${targetWfId}`)
        }
        nextBoundWorkflowId = targetWfId
        templateOverlay = this.extractWorkflowTemplateConfig(wfRecord)
      }
    } else if (mutation.workflowId !== undefined) {
      nextBoundWorkflowId = mutation.workflowId || null
      if (nextBoundWorkflowId) {
        const wfRecord = this.findWorkflowTemplate(db, nextBoundWorkflowId)
        if (wfRecord) {
          templateOverlay = this.extractWorkflowTemplateConfig(wfRecord)
        }
      }
    }

    // 1. 包含规则解包（§2.2.3 切换/解绑快照保护）：
    //    includeExts > customIncludeRules > restoreWorkflowDefault > 绑定切换剥离合并 > 显式解绑固化快照 > 常规保留既有
    const incomingExts = mutation.includeExts
    const incomingIncludeRules = mutation.customIncludeRules
    let nextIncludeRules: IFilterRule[]
    if (incomingExts !== undefined) {
      nextIncludeRules = normalizeExtensionsToFilterRules(incomingExts)
    } else if (incomingIncludeRules !== undefined) {
      nextIncludeRules = normalizeRuleList(incomingIncludeRules, 'include')
    } else if (mutation.restoreWorkflowDefault && templateOverlay) {
      nextIncludeRules = templateOverlay.customIncludeRules || []
    } else if (isBindSwitch) {
      // 切换非空工作流：剥离旧工作流注入的 isSystem: true 规则后，合并新模板规则与用户 !isSystem 规则（防无限累加）
      const userRules = (currentReady?.customIncludeRules || []).filter(r => !r.isSystem)
      const templateRules = (templateOverlay?.customIncludeRules || []).filter(r => r.isSystem)
      nextIncludeRules = [...templateRules, ...userRules]
    } else if (isExplicitUnbind) {
      // 显式解绑且未指定自定义包含规则时，完整保留既有规则快照并将 isSystem 固化为 false
      nextIncludeRules = (currentReady?.customIncludeRules || []).map(r => ({
        ...r,
        isSystem: false
      }))
    } else {
      // 常规参数/插件增量更新：原样保留既有包含规则（严禁篡改 isSystem: true 标记）
      nextIncludeRules = currentReady?.customIncludeRules || []
    }

    // 2. 排除规则解包（同包含规则快照保护语义）：
    //    customExcludeRules > restoreWorkflowDefault 模板覆盖 > 绑定切换剥离合并 > 显式解绑固化快照 > 常规保留既有
    const incomingExcludeRules = mutation.customExcludeRules
    let nextExcludeRules: IFilterRule[]
    if (incomingExcludeRules !== undefined) {
      nextExcludeRules = normalizeRuleList(incomingExcludeRules, 'exclude')
    } else if (mutation.restoreWorkflowDefault && templateOverlay) {
      nextExcludeRules = templateOverlay.customExcludeRules || []
    } else if (isBindSwitch) {
      const existing = (currentReady?.customExcludeRules || []).filter(r => !r.isSystem)
      const templateRules = (templateOverlay?.customExcludeRules || []).filter(r => r.isSystem)
      nextExcludeRules = normalizeRuleList([...templateRules, ...existing], 'exclude')
    } else if (isExplicitUnbind) {
      nextExcludeRules = (currentReady?.customExcludeRules || []).map(r => ({
        ...r,
        isSystem: false
      }))
    } else {
      nextExcludeRules = currentReady?.customExcludeRules || []
    }

    // 3. 计算 AI 分析基础参数（未绑定/解绑基线统一为 DEFAULT_UNBOUND_AI_CONFIG，对齐 MIXED_INBOX 策略）
    const nextBaseAi: BaseAIConfig =
      mutation.baseAIConfig ||
      (mutation.restoreWorkflowDefault ? templateOverlay?.baseAIConfig : undefined) ||
      templateOverlay?.baseAIConfig ||
      (isExplicitUnbind ? DEFAULT_UNBOUND_AI_CONFIG : undefined) ||
      currentReady?.baseAIConfig ||
      DEFAULT_UNBOUND_AI_CONFIG

    // 3b. 工作流默认插件清单：mutation 显式声明 > 模板覆盖 > 解绑置 [] > 既有
    const nextWorkflowPluginDefaults =
      mutation.workflowPluginDefaults ??
      (templateOverlay?.workflowPluginDefaults as WorkspacePluginId[] | undefined) ??
      (isExplicitUnbind
        ? []
        : ((currentReady as WorkspaceConfigReadyV2 | null)?.workflowPluginDefaults as
            | WorkspacePluginId[]
            | undefined)) ??
      []

    // 4. 计算扩展名期望占比权重 (Spec §3.1.3 覆盖优先级修复)
    // 工作流重绑/恢复默认（含切换不同工作流、显式 preserveOverrides: false 重绑同工作流、restoreWorkflowDefault）时，
    // 必须用新模板权重覆盖旧权重；普通全量保存携带未变 workflowId 且未显式 preserveOverrides: false 时不得误触发重置
    const isWorkflowIdChanged =
      mutation.workflowId !== undefined &&
      mutation.workflowId !== (currentReady?.workflowId ?? null)
    const isWorkflowReset =
      Boolean(mutation.restoreWorkflowDefault) ||
      (isBindSwitch &&
        (isWorkflowIdChanged
          ? mutation.preserveOverrides !== true
          : mutation.preserveOverrides === false))

    const hasPositiveFiniteWeights = (weights: unknown): weights is Record<string, number> => {
      if (!weights || typeof weights !== 'object') return false
      const entries = Object.entries(weights as Record<string, unknown>)
      return (
        entries.length > 0 &&
        entries.every(([, v]) => typeof v === 'number' && Number.isFinite(v) && v > 0)
      )
    }
    const nextExtensionWeights = mutation.restoreWorkflowDefault
      ? templateOverlay?.extensionWeights
      : mutation.extensionWeights === null
        ? (templateOverlay?.extensionWeights ?? currentReady?.extensionWeights)
        : hasPositiveFiniteWeights(mutation.extensionWeights)
          ? mutation.extensionWeights
          : isWorkflowReset
            ? templateOverlay?.extensionWeights
            : hasPositiveFiniteWeights(currentReady?.extensionWeights)
              ? currentReady?.extensionWeights
              : templateOverlay?.extensionWeights

    // Step 1/2 清空语义（§2.2.3 四步确定性优先级）：
    // Step 1 restoreWorkflowDefault === true 无条件清空 overrides/pluginOverrides；
    // Step 2 workflowId 变更且未 preserveOverrides: true，或同流显式重绑 (preserveOverrides === false) 时清空旧覆盖
    let effectiveOverrides = mutation.overrides ?? currentReady?.overrides
    let effectivePluginOverrides =
      mutation.pluginOverrides ?? (currentReady as WorkspaceConfigReadyV2 | null)?.pluginOverrides
    if (mutation.restoreWorkflowDefault) {
      if (mutation.preserveOverrides === true) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          '[WorkspaceAdmissionService] restoreWorkflowDefault 与 preserveOverrides 同时传入，以 restoreWorkflowDefault 为准清空 overrides'
        )
      }
      effectiveOverrides = undefined
      effectivePluginOverrides = undefined
    } else if (
      (isWorkflowIdChanged && mutation.preserveOverrides !== true) ||
      (isBindSwitch && mutation.preserveOverrides === false)
    ) {
      effectiveOverrides = mutation.overrides ?? undefined
      effectivePluginOverrides = mutation.pluginOverrides ?? undefined
    }

    // Step 4（字段级恢复与增量补丁合并）：
    // 先 restoreOverrideFields / restorePluginOverrideIds 精确 delete，
    // 再整字典与增量补丁合并，最后统一 sanitizeWorkspaceAIConfig 清洗。
    let mergedOverrides: Record<string, unknown> | undefined =
      mutation.overrides === null
        ? undefined
        : {
            ...(effectiveOverrides as Record<string, unknown> | undefined)
          }
    if (mergedOverrides) {
      for (const field of mutation.restoreOverrideFields || []) {
        delete mergedOverrides[field as string]
      }
      if (mutation.overridePatch) {
        Object.assign(mergedOverrides, mutation.overridePatch)
      }
    } else if (mutation.overridePatch) {
      mergedOverrides = { ...mutation.overridePatch }
    }
    let mergedPluginOverrides: Record<string, boolean> | undefined =
      mutation.pluginOverrides === null
        ? undefined
        : {
            ...(effectivePluginOverrides as Record<string, boolean> | undefined)
          }
    if (mergedPluginOverrides) {
      for (const pluginId of mutation.restorePluginOverrideIds || []) {
        delete mergedPluginOverrides[pluginId as string]
      }
      if (mutation.pluginOverridePatch) {
        Object.assign(mergedPluginOverrides, mutation.pluginOverridePatch)
      }
    } else if (mutation.pluginOverridePatch) {
      mergedPluginOverrides = { ...(mutation.pluginOverridePatch as Record<string, boolean>) }
    }

    const sanitized = sanitizeWorkspaceAIConfig({
      baseAIConfig: nextBaseAi,
      overrides: mergedOverrides as Partial<BaseAIConfig> | undefined,
      pluginOverrides: mergedPluginOverrides
    })

    const nextDefaultLayout: LayoutKey = mutation.restoreWorkflowDefault
      ? (templateOverlay?.defaultLayout ?? 'all-row')
      : (mutation.defaultLayout ??
        (isExplicitUnbind
          ? 'all-row'
          : isWorkflowReset || isWorkflowIdChanged
            ? (templateOverlay?.defaultLayout ?? 'all-row')
            : ((currentReady as WorkspaceConfigReadyV2)?.defaultLayout ??
              templateOverlay?.defaultLayout ??
              'all-row')))

    const nextConfig: WorkspaceConfigReadyV2 = {
      schemaVersion: 1,
      status: 'ready',
      policyVersion: currentPolicyVersion, // 初始保持当前版本，若指纹改变由主写入口递增
      presetVersion:
        templateOverlay?.presetVersion ?? (currentReady as WorkspaceConfigReadyV2)?.presetVersion,
      workflowId: nextBoundWorkflowId ?? undefined,
      defaultLayout: nextDefaultLayout,
      intent: mutation.restoreWorkflowDefault
        ? undefined
        : isWorkflowReset
          ? mutation.intent
          : (mutation.intent ?? currentReady?.intent),
      overrides: sanitized.overrides as WorkspaceConfigReady['overrides'],
      pluginOverrides: sanitized.pluginOverrides as Partial<Record<WorkspacePluginId, boolean>>,
      workflowPluginDefaults: nextWorkflowPluginDefaults,
      extensionWeights: nextExtensionWeights,
      customExcludeRules: nextExcludeRules,
      customIncludeRules: nextIncludeRules,
      baseAIConfig: sanitized.baseAIConfig as BaseAIConfig,
      advancedAIPrompts: mutation.restoreWorkflowDefault
        ? undefined
        : isWorkflowReset
          ? mutation.advancedAIPrompts
          : (mutation.advancedAIPrompts ?? currentReady?.advancedAIPrompts),
      unitRecognition: mutation.restoreWorkflowDefault
        ? undefined
        : isWorkflowReset
          ? mutation.unitRecognition
          : (mutation.unitRecognition ?? currentReady?.unitRecognition),
      swapFileNameDisplay:
        mutation.swapFileNameDisplay !== undefined
          ? mutation.swapFileNameDisplay
          : currentReady?.swapFileNameDisplay,
      autoIdleBackfillEnabled:
        mutation.autoIdleBackfillEnabled !== undefined
          ? mutation.autoIdleBackfillEnabled
          : currentReady?.autoIdleBackfillEnabled,
      configuredAt: Date.now()
    }

    return {
      nextConfig,
      nextBoundWorkflowId,
      currentPolicyVersion,
      isWorkflowReset
    }
  }

  /**
   * 工作流重绑/恢复默认时，原子清理该工作区下所有目录节点（含根目录与子目录）的自定义命名规则、
   * 文件名模板、AI 分析策略与继承覆盖字段，使新绑定工作流的 naming_pattern / naming_template 立即生效，
   * 同时完整保留 description、fileTypeDistribution 等已分析画像信息。
   */
  private resetWorkspaceDirectoryPoliciesInTx(db: Database, workspaceId: number): void {
    try {
      db.prepare(
        `UPDATE workspace_directories
         SET context_analysis = json_remove(
               context_analysis,
               '$.namingPattern',
               '$.namingTemplate',
               '$.analysisStrategy',
               '$.customConfigSnapshot',
               '$.inheritMode',
               '$.namingPattern_suggestion',
               '$.analysisStrategy_suggestion'
             ),
             modified_at = CURRENT_TIMESTAMP
         WHERE workspace_id = ?
           AND context_analysis IS NOT NULL
           AND json_valid(context_analysis) = 1`
      ).run(workspaceId)
    } catch (resetErr) {
      logger.error(
        LogCategory.SYSTEM,
        `[WorkspaceAdmission] 重置工作区目录命名与分析策略失败，回滚事务 (workspaceId=${workspaceId}):`,
        resetErr
      )
      throw resetErr
    }
  }

  private async invalidateDirectoryPolicyCaches(db: Database, workspaceId: number): Promise<void> {
    let workspacePath: string | null = null
    try {
      const pathRow = db
        .prepare('SELECT path FROM workspaces WHERE workspace_id = ?')
        .get(workspaceId) as { path?: string | null } | undefined
      workspacePath = pathRow?.path || null
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[WorkspaceAdmission] 查询工作区路径以失效目录缓存失败 (workspaceId=${workspaceId}):`,
        err
      )
      return
    }
    if (!workspacePath) return
    try {
      const { invalidateDirectoryCaches } =
        await import('../filesystem/directory-profile-aggregator')
      invalidateDirectoryCaches(workspacePath, 'down', { emitProfileUpdate: true })
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[WorkspaceAdmission] 失效目录画像缓存失败 (workspaceId=${workspaceId}, path=${workspacePath}):`,
        err
      )
    }
  }

  /**
   * 纯内存构造同级目录文件名映射表（基于已查出的 workspace_files，零同步磁盘 fs.readdirSync [M06/ALT-4]）
   */
  private buildDirectorySiblingsMap(
    rows: Array<{ id: number; path: string; name: string }>
  ): Map<string, string[]> {
    const dirSets = new Map<string, Set<string>>()

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const filePath = row.path || row.name || ''
      const dir = path.dirname(filePath)
      const fileName = row.name || path.basename(filePath)
      let set = dirSets.get(dir)
      if (!set) {
        set = new Set<string>()
        dirSets.set(dir, set)
      }
      if (fileName) {
        set.add(fileName)
      }
    }

    const result = new Map<string, string[]>()
    for (const [dir, set] of dirSets.entries()) {
      result.set(dir, Array.from(set))
    }
    return result
  }

  /**
   * 预览策略变更对当前工作区或探测画像的影响（含伴生文件保护计数，零污染生产策略缓存 [M03]）
   */
  async previewPolicyImpact(
    workspaceId: number,
    mutation: WorkspacePolicyMutation,
    probeExtensionCounts?: Record<string, number>
  ): Promise<PolicyImpactPreview> {
    const db = this.resolveDb()
    const { nextConfig } = this.computeMergedState(db, workspaceId, mutation)
    const systemRules = this.resolveSystemRules()

    // 调用纯函数 compileFilterPolicy 编译候选策略，彻底杜绝污染生产 policyCache
    const candidatePolicy = compileFilterPolicy({
      workspaceId,
      policyVersion: -1,
      systemRules,
      workflow: null,
      customExcludeRules: nextConfig.customExcludeRules,
      customIncludeRules: nextConfig.customIncludeRules
    })

    // 模式 A：基于冷启动探测画像 (probeExtensionCounts) 估算影响
    if (probeExtensionCounts && Object.keys(probeExtensionCounts).length > 0) {
      let totalFiles = 0
      let includedFiles = 0
      let companionFilesProtected = 0

      // 先判定画像中是否存在任何可通过准入的非伴生主文件格式
      let hasAdmittedPrimaryInProbe = false
      for (const [rawExt, count] of Object.entries(probeExtensionCounts)) {
        if (!count || count <= 0) continue
        if (rawExt === 'no_ext') continue
        const ext = rawExt.startsWith('.') ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`
        if (candidatePolicy.companionExtensions.has(ext)) continue
        const virtualName = `probe_sample${ext}`
        if (shouldIngressFile(virtualName, false, candidatePolicy, [virtualName])) {
          hasAdmittedPrimaryInProbe = true
          break
        }
      }

      for (const [rawExt, count] of Object.entries(probeExtensionCounts)) {
        if (!count || count <= 0) continue
        totalFiles += count
        const ext =
          rawExt === 'no_ext'
            ? ''
            : rawExt.startsWith('.')
              ? rawExt.toLowerCase()
              : `.${rawExt.toLowerCase()}`
        const virtualName = ext ? `probe_sample${ext}` : 'probe_sample'

        // 1. 黑名单拦截检查
        if (
          (candidatePolicy.systemDenyRules.length > 0 &&
            shouldIgnoreFileByRules(virtualName, virtualName, candidatePolicy.systemDenyRules)) ||
          (candidatePolicy.userDenyRules.length > 0 &&
            shouldIgnoreFileByRules(virtualName, virtualName, candidatePolicy.userDenyRules))
        ) {
          continue
        }

        // 2. 包含模式检查
        if (candidatePolicy.whitelistRules.length > 0) {
          if (shouldIgnoreFileByRules(virtualName, virtualName, candidatePolicy.whitelistRules)) {
            includedFiles += count
          } else if (
            ext &&
            candidatePolicy.companionExtensions.has(ext) &&
            hasAdmittedPrimaryInProbe
          ) {
            includedFiles += count
            companionFilesProtected += count
          }
        } else {
          // 3. 默认放行模式
          includedFiles += count
        }
      }

      return {
        totalFiles,
        includedFiles,
        excludedFiles: Math.max(0, totalFiles - includedFiles),
        companionFilesProtected,
        isSampled: true
      }
    }

    // 模式 B：基于已入库 workspace_files 精确计算影响（纯内存伴生文件保护判定）
    const rows = db
      .prepare('SELECT id, path, name FROM workspace_files WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ id: number; path: string; name: string }>

    const totalFiles = rows.length
    if (totalFiles === 0) {
      return {
        totalFiles: 0,
        includedFiles: 0,
        excludedFiles: 0,
        companionFilesProtected: 0,
        isSampled: false
      }
    }

    const dirSiblingsMap = this.buildDirectorySiblingsMap(rows)
    let includedFiles = 0
    let companionFilesProtected = 0

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const filePath = row.path || row.name || ''
      const fileName = row.name || path.basename(filePath)
      const dir = path.dirname(filePath)
      const siblings = dirSiblingsMap.get(dir) || [fileName]

      if (shouldIngressFile(filePath, false, candidatePolicy, siblings)) {
        includedFiles++
        if (
          candidatePolicy.whitelistRules.length > 0 &&
          !shouldIgnoreFileByRules(filePath, fileName, candidatePolicy.whitelistRules)
        ) {
          companionFilesProtected++
        }
      }
    }

    return {
      totalFiles,
      includedFiles,
      excludedFiles: totalFiles - includedFiles,
      companionFilesProtected,
      isSampled: false
    }
  }

  /**
   * 原子应用策略变更（唯一写入口，按 workspaceId 串行执行 [M01/M02/M03/M04/M05/M07/Y-01/Y-02/Y-07]）
   */
  async applyPolicyMutation(
    workspaceId: number,
    mutation: WorkspacePolicyMutation
  ): Promise<AdmissionReconcileResult> {
    return this.runSerialized(workspaceId, async () => {
      // 变更开始时立即锁定 30 秒自动监听静默期，留足充分时间处理变动并杜绝任何误入队
      try {
        const { fileWatcherService } = await import('../filesystem/file-watcher-service')
        fileWatcherService.muteAutoWatch(workspaceId, 30000)
      } catch {
        // 单测或未初始化环境忽略
      }

      const db = this.resolveDb()

      // 读取当前工作区物理元数据与配置
      const row = db
        .prepare(
          'SELECT workspace_id, workspace_config, bound_workflow_id, meta FROM workspaces WHERE workspace_id = ?'
        )
        .get(workspaceId) as
        | {
            workspace_id: number
            workspace_config: string | null
            bound_workflow_id: string | null
            meta: string | null
          }
        | undefined

      if (!row) {
        throw new Error(`WORKSPACE_NOT_FOUND: ${workspaceId}`)
      }

      let parsedMeta: Record<string, any> = {}
      try {
        parsedMeta = JSON.parse(row.meta || '{}')
      } catch {
        parsedMeta = {}
      }

      const admittedPolicyHash =
        typeof parsedMeta.admittedPolicyHash === 'string' ? parsedMeta.admittedPolicyHash : null

      const { nextConfig, nextBoundWorkflowId, currentPolicyVersion, isWorkflowReset } =
        this.computeMergedState(db, workspaceId, mutation)

      if (!isWorkspaceConfigReady(nextConfig)) {
        throw new Error(
          '[WorkspaceAdmissionService] 拒绝写入非法 ready 配置: 缺少必要基础 AI 配置或过滤规则数组'
        )
      }

      const systemRules = this.resolveSystemRules()

      // 编译当前已有有效策略并计算指纹
      const currentConfig = parseWorkspaceConfig(row.workspace_config)
      const isReady = currentConfig.status === 'ready'
      const currentEffectivePolicy = compileFilterPolicy({
        workspaceId,
        policyVersion: currentPolicyVersion,
        systemRules,
        workflow:
          !isReady && row.bound_workflow_id
            ? this.findWorkflowTemplate(db, row.bound_workflow_id)
            : null,
        customExcludeRules: isReady ? currentConfig.customExcludeRules : [],
        customIncludeRules: isReady ? currentConfig.customIncludeRules : []
      })
      const currentFingerprint = computeAdmissionFingerprint(currentEffectivePolicy)

      // 编译候选策略并计算新指纹
      const candidatePolicy = compileFilterPolicy({
        workspaceId,
        policyVersion: currentPolicyVersion + 1,
        systemRules,
        workflow: null,
        customExcludeRules: nextConfig.customExcludeRules,
        customIncludeRules: nextConfig.customIncludeRules
      })
      const candidateFingerprint = computeAdmissionFingerprint(candidatePolicy)

      // 判定准入指纹是否发生变化
      const isFingerprintIdentical = candidateFingerprint === currentFingerprint
      const isReconciled = admittedPolicyHash === candidateFingerprint

      // 准入指纹未变且历史对账一致：仅跳过准入重扫与文件裁剪（admissionChanged: false），
      // 但仍必须原子递增 policyVersion + 1 并落盘（修复指纹未变不递增漏洞），
      // 确保策略缓存（${workspaceId}:${policyVersion}）在 AI 参数或插件开关变更后严格失效
      if (isFingerprintIdentical && isReconciled) {
        nextConfig.policyVersion = currentPolicyVersion + 1
        const serializedConfig = serializeWorkspaceConfig(nextConfig)
        db.transaction(() => {
          db.prepare(
            'UPDATE workspaces SET workspace_config = ?, bound_workflow_id = ? WHERE workspace_id = ?'
          ).run(serializedConfig, nextBoundWorkflowId, workspaceId)
          try {
            // 同步 workspace_directories.bound_workflow_id（workflowId 变更时保持两表一致）
            db.prepare(
              'UPDATE workspace_directories SET bound_workflow_id = ? WHERE workspace_id = ?'
            ).run(nextBoundWorkflowId, workspaceId)
          } catch (syncErr) {
            logger.warn(
              LogCategory.SYSTEM,
              `[WorkspaceAdmission] 同步 workspace_directories.bound_workflow_id 失败 (workspaceId=${workspaceId}):`,
              syncErr
            )
          }
          if (isWorkflowReset) {
            this.resetWorkspaceDirectoryPoliciesInTx(db, workspaceId)
          }
        })()

        // 版本已递增，作废旧版本策略缓存
        invalidateWorkspacePolicyCache(workspaceId)
        if (isWorkflowReset) {
          await this.invalidateDirectoryPolicyCaches(db, workspaceId)
        }

        return {
          policyVersion: currentPolicyVersion + 1,
          admissionChanged: false,
          needsRescan: false,
          prunedFilesCount: 0,
          cancelledTasksCount: 0,
          appliedConfig: nextConfig,
          directoryContextReset: isWorkflowReset
        }
      }

      // 指纹发生变化或历史对账未完成：递增版本号并启动两阶段执行
      const nextPolicyVersion = currentPolicyVersion + 1
      nextConfig.policyVersion = nextPolicyVersion
      const serializedConfig = serializeWorkspaceConfig(nextConfig)

      // 阶段 1：微事务原子持久化配置（先不回写 admittedPolicyHash，保持后置回写）
      db.transaction(() => {
        db.prepare(
          'UPDATE workspaces SET workspace_config = ?, bound_workflow_id = ? WHERE workspace_id = ?'
        ).run(serializedConfig, nextBoundWorkflowId, workspaceId)

        try {
          db.prepare(
            'UPDATE workspace_directories SET bound_workflow_id = ? WHERE workspace_id = ?'
          ).run(nextBoundWorkflowId, workspaceId)
        } catch {
          // 忽略子目录表同步异常
        }
        if (isWorkflowReset) {
          this.resetWorkspaceDirectoryPoliciesInTx(db, workspaceId)
        }
      })()

      // 作废旧缓存并编译新策略
      invalidateWorkspacePolicyCache(workspaceId)
      if (isWorkflowReset) {
        await this.invalidateDirectoryPolicyCaches(db, workspaceId)
      }
      const newPolicy = this.getEffectivePolicy(workspaceId)

      // 驱动队列管理器取消失配任务（内存队列 + DB 队列）
      let cancelledFromQueueManager = 0
      if (this.deps.queueCancelUnmatched) {
        const res = await this.deps.queueCancelUnmatched(workspaceId, newPolicy)
        cancelledFromQueueManager = res?.cancelledCount || 0
      } else {
        try {
          const { analysisQueueService } = await import('../analysis-queue-service')
          const res = await analysisQueueService.cancelUnmatchedTasks(workspaceId, newPolicy as any)
          cancelledFromQueueManager = res?.cancelledCount || 0
        } catch {
          // 测试环境或服务未初始化时安全降级
        }
      }

      // 阶段 2：伴生文件感知索引解绑（IN-02 铁律：纯内存构建 Set<lowerStem>，零 fs.readdirSync，零删物理文件）
      const rows = db
        .prepare('SELECT id, path, name FROM workspace_files WHERE workspace_id = ?')
        .all(workspaceId) as Array<{ id: number; path: string; name: string }>

      const prunedFileIds: number[] = []
      if (rows.length > 0) {
        const dirSiblingsMap = this.buildDirectorySiblingsMap(rows)
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          const filePath = row.path || row.name || ''
          const fileName = row.name || path.basename(filePath)
          const dir = path.dirname(filePath)
          const siblings = dirSiblingsMap.get(dir) || [fileName]

          if (!shouldIngressFile(filePath, false, newPolicy, siblings)) {
            prunedFileIds.push(row.id)
          }
        }
      }

      let dbQueueCancelledCount = 0
      if (prunedFileIds.length > 0) {
        const batchSize = 1000
        for (let i = 0; i < prunedFileIds.length; i += batchSize) {
          const batch = prunedFileIds.slice(i, i + batchSize)
          const placeholders = batch.map(() => '?').join(',')

          db.transaction(() => {
            // 清理待处理分析队列记录
            const queueDelRes = db
              .prepare(
                `DELETE FROM analysis_queue WHERE item_type = 'file' AND item_id IN (${placeholders})`
              )
              .run(...batch)
            dbQueueCancelledCount += queueDelRes.changes

            // 仅从 workspace_files 索引表解绑记录（IN-02：严禁触碰物理文件与全局 files 缓存）
            db.prepare(`DELETE FROM workspace_files WHERE id IN (${placeholders})`).run(...batch)
          })()

          // 批次间出让事件循环，防止阻塞渲染进程通信 (Y-02)
          if (i + batchSize < prunedFileIds.length) {
            await new Promise(r => setImmediate(r))
          }
        }

        logger.info(
          LogCategory.DATABASE_SERVICE,
          `[WorkspaceAdmissionService] 策略更新完成索引解绑 (workspaceId=${workspaceId}, policyVersion=${nextPolicyVersion}, pruned=${prunedFileIds.length})`
        )
      }

      // 策略更新时仅通知文件监听服务刷新内存策略缓存
      // 系统铁律：分析队列只允许自动删除文件，绝不允许自动添加文件；严禁触发自动补扫加入分析队列
      try {
        if (this.deps.onPolicyApplied) {
          await this.deps.onPolicyApplied(workspaceId, newPolicy)
        } else {
          const { fileWatcherService } = await import('../filesystem/file-watcher-service')
          await fileWatcherService.onWorkspacePolicyUpdated(workspaceId, newPolicy)
        }
      } catch {
        // 监听服务未启动或处于纯单测环境时忽略
      }

      // 后置回写：仅当解绑与裁剪全部成功后，才回写 admittedPolicyHash (Y-07)
      try {
        const nextMeta = { ...parsedMeta, admittedPolicyHash: candidateFingerprint }
        db.prepare('UPDATE workspaces SET meta = ? WHERE workspace_id = ?').run(
          JSON.stringify(nextMeta),
          workspaceId
        )
      } catch (err) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[WorkspaceAdmissionService] 回写 admittedPolicyHash 失败: ${String(err)}`
        )
      }

      return {
        policyVersion: nextPolicyVersion,
        admissionChanged: true,
        needsRescan: false,
        prunedFilesCount: prunedFileIds.length,
        cancelledTasksCount: cancelledFromQueueManager + dbQueueCancelledCount,
        appliedConfig: nextConfig,
        directoryContextReset: isWorkflowReset
      }
    })
  }

  /**
   * 存量 v1 工作区共用读路径同步升级 (§2.2.2 [V12-E09] & High-04，消除快照竞态 OBS-02)：
   * 检测到 Boolean(workflowId) && (presetVersion ?? 1) < 2 时，同步于 SQLite 事务内刷新基线
   * （从 local_workflows 读取最新 baseAIConfig 与 workflowPluginDefaults 替换旧基线，原封不动保留
   * 用户 overrides 与 pluginOverrides 并清洗底座字段），置 presetVersion = 2 与 policyVersion + 1，
   * 直接返回刷新后的最新 WorkspaceConfigReady；无需升级或配置非 ready 时返回 null。
   */
  ensureBaselineVersion(workspaceId: number): WorkspaceConfigReady | null {
    const db = this.resolveDb()
    const row = db
      .prepare(
        'SELECT workspace_id, workspace_config, bound_workflow_id FROM workspaces WHERE workspace_id = ?'
      )
      .get(workspaceId) as
      | { workspace_id: number; workspace_config: string | null; bound_workflow_id: string | null }
      | undefined
    if (!row) return null

    const parsed = parseWorkspaceConfig(row.workspace_config)
    if (parsed.status !== 'ready') return null
    const current = parsed as WorkspaceConfigReadyV2
    const fromPresetVersion = current.presetVersion ?? 1
    const boundWorkflowId = row.bound_workflow_id ?? current.workflowId ?? null

    if (!boundWorkflowId || fromPresetVersion >= CURRENT_WORKFLOW_PRESET_VERSION) {
      return null
    }

    const wfRecord = this.findWorkflowTemplate(db, boundWorkflowId)
    if (!wfRecord) return null
    const templateOverlay = this.extractWorkflowTemplateConfig(wfRecord)
    if (!templateOverlay?.baseAIConfig) return null

    const toPresetVersion = CURRENT_WORKFLOW_PRESET_VERSION
    const nextPolicyVersion = current.policyVersion + 1
    // 原封不动保留用户 overrides/pluginOverrides，并顺带清洗遗留底座字段
    const sanitized = sanitizeWorkspaceAIConfig({
      baseAIConfig: templateOverlay.baseAIConfig,
      overrides: current.overrides ? { ...current.overrides } : undefined,
      pluginOverrides: current.pluginOverrides ? { ...current.pluginOverrides } : undefined
    })

    const upgraded = {
      ...current,
      baseAIConfig: sanitized.baseAIConfig as BaseAIConfig,
      overrides: sanitized.overrides as WorkspaceConfigReady['overrides'],
      pluginOverrides: sanitized.pluginOverrides as Partial<Record<WorkspacePluginId, boolean>>,
      workflowPluginDefaults:
        ((templateOverlay as WorkspaceConfigReadyV2).workflowPluginDefaults as
          | WorkspacePluginId[]
          | undefined) ??
        (current as WorkspaceConfigReadyV2).workflowPluginDefaults ??
        [],
      presetVersion: toPresetVersion,
      defaultLayout:
        (current as WorkspaceConfigReadyV2).defaultLayout ??
        (templateOverlay as WorkspaceConfigReadyV2).defaultLayout ??
        'all-row',
      policyVersion: nextPolicyVersion
    } as WorkspaceConfigReady

    const serialized = serializeWorkspaceConfig(upgraded)
    db.transaction(() => {
      db.prepare('UPDATE workspaces SET workspace_config = ? WHERE workspace_id = ?').run(
        serialized,
        workspaceId
      )
    })()
    invalidateWorkspacePolicyCache(workspaceId)

    logger.info(
      LogCategory.DATABASE_SERVICE,
      '[WorkspaceAdmission] Upgraded workflow preset baseline',
      {
        workspaceId,
        workflowId: boundWorkflowId,
        fromPresetVersion,
        toPresetVersion,
        policyVersion: nextPolicyVersion
      }
    )
    return upgraded
  }

  /**
   * 启动期电平触发自愈对账 (ALT-1 / Y-02 / Y-07)
   * 遍历所有已就绪工作区，比对编译指纹与 meta.admittedPolicyHash。
   * 若不一致，按批次 500 行出让事件循环执行幂等修剪，全部成功后回写 admittedPolicyHash。
   */
  async reconcileAllWorkspacesOnStartup(): Promise<number> {
    const db = this.resolveDb()
    let rows: Array<{
      workspace_id: number
      workspace_config: string | null
      meta: string | null
    }> = []
    try {
      rows = db.prepare('SELECT workspace_id, workspace_config, meta FROM workspaces').all() as any
    } catch {
      return 0
    }

    let reconciledCount = 0

    for (let w = 0; w < rows.length; w++) {
      const row = rows[w]
      const workspaceId = row.workspace_id
      const config = parseWorkspaceConfig(row.workspace_config)
      if (config.status !== 'ready') continue

      // 启动期共用读路径同步升级：存量 v1 工作区先刷新 presetVersion: 2 基线（OBS-02 无竞态）
      try {
        this.ensureBaselineVersion(workspaceId)
      } catch (upgradeErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[WorkspaceAdmission] 启动期升级工作区 ${workspaceId} presetVersion 基线失败:`,
          upgradeErr
        )
      }

      let meta: Record<string, any> = {}
      try {
        meta = JSON.parse(row.meta || '{}')
      } catch {
        meta = {}
      }

      const policy = this.getEffectivePolicy(workspaceId)
      const currentFingerprint = computeAdmissionFingerprint(policy)

      if (meta.admittedPolicyHash === currentFingerprint) {
        continue
      }

      // 指纹失配，启动修剪自愈
      logger.info(
        LogCategory.DATABASE_SERVICE,
        `[WorkspaceAdmissionService] 工作区 ${workspaceId} 启动指纹失配，执行自愈对账...`
      )

      const fileRows = db
        .prepare('SELECT id, path, name FROM workspace_files WHERE workspace_id = ?')
        .all(workspaceId) as Array<{ id: number; path: string; name: string }>

      const prunedIds: number[] = []
      if (fileRows.length > 0) {
        const dirSiblingsMap = this.buildDirectorySiblingsMap(fileRows)
        for (let i = 0; i < fileRows.length; i++) {
          const f = fileRows[i]
          const filePath = f.path || f.name || ''
          const fileName = f.name || path.basename(filePath)
          const dir = path.dirname(filePath)
          const siblings = dirSiblingsMap.get(dir) || [fileName]

          if (!shouldIngressFile(filePath, false, policy, siblings)) {
            prunedIds.push(f.id)
          }
        }
      }

      if (prunedIds.length > 0) {
        const batchSize = 500
        for (let i = 0; i < prunedIds.length; i += batchSize) {
          const batch = prunedIds.slice(i, i + batchSize)
          const placeholders = batch.map(() => '?').join(',')
          db.transaction(() => {
            db.prepare(
              `DELETE FROM analysis_queue WHERE item_type = 'file' AND item_id IN (${placeholders})`
            ).run(...batch)
            db.prepare(`DELETE FROM workspace_files WHERE id IN (${placeholders})`).run(...batch)
          })()
          await new Promise(r => setImmediate(r))
        }
      }

      // 修剪完成，回写 admittedPolicyHash
      meta.admittedPolicyHash = currentFingerprint
      db.prepare('UPDATE workspaces SET meta = ? WHERE workspace_id = ?').run(
        JSON.stringify(meta),
        workspaceId
      )

      reconciledCount++
      await new Promise(r => setImmediate(r))
    }

    return reconciledCount
  }
}

export const workspaceAdmissionService = new WorkspaceAdmissionService()
