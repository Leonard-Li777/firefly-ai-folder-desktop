/**
 * 工作目录「配置审计」Tab (`WorkspaceConfigAuditTab`)
 *
 * 以设置值四态表格统一呈现当前工作目录全量可配置项的生效脉络：
 * - 分组覆盖：检索式引擎、文件内容萃取、目录插件配置（已上线）、文件准入与包含排除（摘要）
 * - 四态列：参数项 | 全局设置 | 工作流默认值（绑定工作流时） | 用户自定义值 | 最终结算值 | 操作
 * - 顶部支持「全部 / 仅已自定义 / 仅受限降级」快速筛选
 * - 操作列支持「去配置」（直达对应 Tab 并滚动高亮）、「去修复」（降级项）、「恢复默认」（自定义项）
 *
 * 【i18n 铁律】所有 UI 文案均为静态字面量 `t('...')`，严禁传入变量。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ClipboardCheck,
  FileSearch,
  Filter,
  GitFork,
  Puzzle,
  RotateCcw,
  Sliders,
  Sparkles,
  UserCheck,
  Wrench
} from 'lucide-react'
import {
  BaseAIConfig,
  DEFAULT_UNBOUND_AI_CONFIG,
  DirectoryContextAnalysis,
  IIgnoreRule,
  parseWorkspaceConfig,
  TechnicalEngineParameters,
  WorkspaceDirectory
} from '@firefly/types'
import { isValidAdmissionExtension, mapIntentToParameters } from '@firefly/shared'
import { extractWorkflowIncludedExtensions } from './workspace-setup-wizard/helpers'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import { Button } from '../../ui/button'
import { toast } from '../../common/Toast'
import {
  getMutationErrorText,
  submitWorkspacePolicyMutation,
  WORKSPACE_AVAILABLE_PLUGIN_IDS,
  type ConfigApplicability,
  type ConfigOriginSource,
  type DegradationFixAction,
  type EffectiveWorkspaceAIConfigResult,
  type WorkspaceRuntimeContextSnapshot
} from '../../../lib/workspace-policy/workspace-ai-client'
import {
  AUDIT_ADMISSION_EXCLUDE_KEY,
  AUDIT_ADMISSION_INCLUDE_KEY,
  AUDIT_BASIC_AI_KEYS,
  AUDIT_CONTENT_EXTRACTION_KEYS,
  AUDIT_CUSTOM_PROMPTS_KEYS,
  AUDIT_DIRECTORY_ANALYSIS_STRATEGY_KEY,
  AUDIT_DIRECTORY_NAMING_PATTERN_KEY,
  AUDIT_UNIT_RECOGNITION_KEYS,
  formatAuditCellValue,
  formatGlobalPluginStateLabel,
  getAuditFieldLabel,
  getAuditPluginLabel,
  getShortDegradationBadge,
  getShortInactiveBadge,
  type AuditFilterMode,
  type AuditGroup,
  type AuditTargetTab
} from './workspace-audit-helpers'

export interface WorkspaceConfigAuditTabProps {
  workspace: WorkspaceDirectory
  resolvedEffectiveConfig: EffectiveWorkspaceAIConfigResult | null
  runtimeSnapshot: WorkspaceRuntimeContextSnapshot | null
  hasBoundWorkflow: boolean
  filterMode: AuditFilterMode
  onFilterModeChange: (mode: AuditFilterMode) => void
  onNavigateToField: (targetTab: AuditTargetTab, fieldKey: string) => void
  onFixAction: (action: DegradationFixAction, pluginId?: string) => void
  onRerunWizard: () => void
  onApplyDefaultReady: () => void
  onMutationSuccess: () => void
}

interface AuditRowItem {
  key: string
  group: AuditGroup
  label: string
  globalSettingText: string
  workflowDefaultText?: string
  customText: string | null
  finalText: string
  finalTooltip?: string
  origin: ConfigOriginSource
  applicability: ConfigApplicability
  shortStatusBadge?: string
  fixAction?: DegradationFixAction
  relatedPluginId?: string
  restoreKind?: 'ai_field' | 'plugin'
}

function getGroupTitle(group: AuditGroup): string {
  switch (group) {
    case 'basic_ai_engine':
      return t('检索式引擎')
    case 'content_extraction':
      return t('文件内容萃取')
    case 'advanced_ai_prompts':
      return t('生成式提示词')
    case 'unit_recognition':
      return t('最小单元识别')
    case 'directory_policy':
      return t('目录分析规则')
    case 'workspace_plugins':
      return t('目录插件配置')
    case 'ignore_rules':
      return t('文件准入与包含排除')
  }
}

function GroupIcon({ group }: { group: AuditGroup }): React.ReactNode {
  switch (group) {
    case 'basic_ai_engine':
      return <Sliders className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'content_extraction':
      return <FileSearch className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'advanced_ai_prompts':
      return <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'unit_recognition':
      return <GitFork className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'directory_policy':
      return <Sliders className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'workspace_plugins':
      return <Puzzle className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
    case 'ignore_rules':
      return <Filter className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
  }
}

const GROUP_ORDER: readonly AuditGroup[] = [
  'basic_ai_engine',
  'content_extraction',
  'advanced_ai_prompts',
  'unit_recognition',
  'directory_policy',
  'workspace_plugins',
  'ignore_rules'
]

export const WorkspaceConfigAuditTab: React.FC<WorkspaceConfigAuditTabProps> = ({
  workspace,
  resolvedEffectiveConfig,
  runtimeSnapshot,
  hasBoundWorkflow,
  filterMode,
  onFilterModeChange,
  onNavigateToField,
  onFixAction,
  onRerunWizard,
  onApplyDefaultReady,
  onMutationSuccess
}) => {
  const [restoringKeys, setRestoringKeys] = useState<Set<string>>(() => new Set())
  const [workflowDefaultIncludeExts, setWorkflowDefaultIncludeExts] = useState<string[] | null>(
    null
  )
  const [directoryPolicyConfig, setDirectoryPolicyConfig] =
    useState<DirectoryContextAnalysis | null>(null)

  // 加载当前工作区根目录的「目录分析规则」（智能文件名格式、分析重点）用于配置审计呈现
  useEffect(() => {
    const dirPath = workspace.path
    const getEffectiveDirectoryConfig = (window as any)?.electronAPI?.getEffectiveDirectoryConfig
    if (!dirPath || typeof getEffectiveDirectoryConfig !== 'function') {
      setDirectoryPolicyConfig(null)
      return
    }
    let cancelled = false
    setDirectoryPolicyConfig(null)
    void getEffectiveDirectoryConfig(dirPath)
      .then((res: DirectoryContextAnalysis | null | undefined) => {
        if (!cancelled) {
          setDirectoryPolicyConfig(res ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) setDirectoryPolicyConfig(null)
      })
    return () => {
      cancelled = true
    }
  }, [workspace.path])

  const parsedConfig = useMemo(
    () => parseWorkspaceConfig(workspace.workspace_config),
    [workspace.workspace_config]
  )

  const boundWorkflowId =
    hasBoundWorkflow && parsedConfig.status === 'ready' ? (parsedConfig.workflowId ?? null) : null

  // 加载已绑定工作流的默认包含扩展名，用于精确判定「文件包含规则」是否被用户自定义
  useEffect(() => {
    if (!boundWorkflowId) {
      setWorkflowDefaultIncludeExts(null)
      return
    }
    const getLocalWorkflows = (
      window as unknown as {
        electronAPI?: {
          getLocalWorkflows?: () => Promise<{ workflows?: any[]; data?: any[] } | any[]>
        }
      }
    )?.electronAPI?.getLocalWorkflows
    if (typeof getLocalWorkflows !== 'function') {
      setWorkflowDefaultIncludeExts(null)
      return
    }
    let cancelled = false
    void getLocalWorkflows()
      .then(res => {
        if (cancelled) return
        const list = Array.isArray(res)
          ? res
          : Array.isArray(res?.workflows)
            ? res.workflows
            : Array.isArray(res?.data)
              ? res.data
              : []
        const matched = list.find((wf: any) => wf?.id === boundWorkflowId)
        if (!matched) {
          setWorkflowDefaultIncludeExts(null)
          return
        }
        const exts = extractWorkflowIncludedExtensions(matched).filter(p =>
          isValidAdmissionExtension(p)
        )
        setWorkflowDefaultIncludeExts(exts)
      })
      .catch(() => {
        if (!cancelled) setWorkflowDefaultIncludeExts(null)
      })
    return () => {
      cancelled = true
    }
  }, [boundWorkflowId])

  const baseDerived = useMemo<BaseAIConfig>(() => {
    if (parsedConfig.status === 'ready') {
      if (parsedConfig.baseAIConfig) {
        return { ...DEFAULT_UNBOUND_AI_CONFIG, ...parsedConfig.baseAIConfig }
      }
      if (parsedConfig.intent) {
        return { ...DEFAULT_UNBOUND_AI_CONFIG, ...mapIntentToParameters(parsedConfig.intent) }
      }
    }
    return DEFAULT_UNBOUND_AI_CONFIG
  }, [parsedConfig])

  // 规范化白名单扩展名
  const whitelistExts = useMemo<string[]>(() => {
    let raw = workspace.whitelist_patterns
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw)
      } catch {
        raw = []
      }
    }
    if (!Array.isArray(raw)) return []
    return Array.from(
      new Set(
        raw.map(p => {
          const trimmed = String(p).trim().toLowerCase()
          return trimmed.startsWith('.') ? trimmed : `.${trimmed}`
        })
      )
    ).filter(p => isValidAdmissionExtension(p))
  }, [workspace.whitelist_patterns])

  // 专属排除规则（已启用条目）
  const activeCustomExcludeRules = useMemo<IIgnoreRule[]>(() => {
    if (parsedConfig.status !== 'ready' || !Array.isArray(parsedConfig.customExcludeRules)) {
      return []
    }
    return parsedConfig.customExcludeRules.filter(r => !r.isSystem && r.isActive !== false)
  }, [parsedConfig])

  // 汇总 4 大模块的全量审计行
  const allRows = useMemo<AuditRowItem[]>(() => {
    if (parsedConfig.status !== 'ready' || !resolvedEffectiveConfig) return []

    const rows: AuditRowItem[] = []
    const fields = resolvedEffectiveConfig.fields
    const plugins = resolvedEffectiveConfig.plugins
    const moduleStates = runtimeSnapshot?.moduleStates ?? {}

    // 1. 检索式引擎
    for (const fieldKey of AUDIT_BASIC_AI_KEYS) {
      const field = fields[fieldKey]
      if (!field || !field.visible) continue
      const isCustom = field.origin === 'user_custom'
      rows.push({
        key: String(fieldKey),
        group: 'basic_ai_engine',
        label: getAuditFieldLabel(String(fieldKey)),
        globalSettingText: formatAuditCellValue(
          String(fieldKey),
          DEFAULT_UNBOUND_AI_CONFIG[fieldKey]
        ),
        workflowDefaultText: hasBoundWorkflow
          ? formatAuditCellValue(String(fieldKey), baseDerived[fieldKey])
          : undefined,
        customText: isCustom ? formatAuditCellValue(String(fieldKey), field.desiredValue) : null,
        finalText: formatAuditCellValue(String(fieldKey), field.effectiveValue),
        origin: field.origin,
        applicability: field.applicability,
        shortStatusBadge:
          field.applicability === 'degraded'
            ? getShortDegradationBadge(field.degradationReason)
            : field.applicability === 'cascaded_off' || field.applicability === 'pending'
              ? getShortInactiveBadge(field.inactiveReason)
              : undefined,
        fixAction: field.fixAction,
        relatedPluginId: field.relatedPluginId,
        restoreKind: isCustom ? 'ai_field' : undefined
      })
    }

    // 2. 文件内容萃取
    for (const fieldKey of AUDIT_CONTENT_EXTRACTION_KEYS) {
      const field = fields[fieldKey]
      if (!field || !field.visible) continue
      const isCustom = field.origin === 'user_custom'
      rows.push({
        key: String(fieldKey),
        group: 'content_extraction',
        label: getAuditFieldLabel(String(fieldKey)),
        globalSettingText: formatAuditCellValue(
          String(fieldKey),
          DEFAULT_UNBOUND_AI_CONFIG[fieldKey as keyof BaseAIConfig]
        ),
        workflowDefaultText: hasBoundWorkflow
          ? formatAuditCellValue(String(fieldKey), baseDerived[fieldKey as keyof BaseAIConfig])
          : undefined,
        customText: isCustom ? formatAuditCellValue(String(fieldKey), field.desiredValue) : null,
        finalText: formatAuditCellValue(String(fieldKey), field.effectiveValue),
        origin: field.origin,
        applicability: field.applicability,
        shortStatusBadge:
          field.applicability === 'degraded'
            ? getShortDegradationBadge(field.degradationReason)
            : field.applicability === 'cascaded_off' || field.applicability === 'pending'
              ? getShortInactiveBadge(field.inactiveReason)
              : undefined,
        fixAction: field.fixAction,
        relatedPluginId: field.relatedPluginId,
        restoreKind: isCustom ? 'ai_field' : undefined
      })
    }

    // 2.5 生成式提示词（工作目录独立生效，支持工作流默认与用户自定义覆盖）
    for (const fieldKey of AUDIT_CUSTOM_PROMPTS_KEYS) {
      const field = fields[fieldKey]
      if (!field || !field.visible) continue
      const isCustom = field.origin === 'user_custom'
      const effectiveStr =
        typeof field.effectiveValue === 'string' ? field.effectiveValue.trim() : ''
      let shortStatusBadge: string | undefined
      if (field.applicability === 'degraded') {
        shortStatusBadge = getShortDegradationBadge(field.degradationReason)
      } else if (field.applicability === 'cascaded_off') {
        shortStatusBadge = getShortInactiveBadge(field.inactiveReason)
      }
      rows.push({
        key: String(fieldKey),
        group: 'advanced_ai_prompts',
        label: getAuditFieldLabel(String(fieldKey)),
        globalSettingText: formatAuditCellValue(
          String(fieldKey),
          DEFAULT_UNBOUND_AI_CONFIG[fieldKey]
        ),
        workflowDefaultText: hasBoundWorkflow
          ? formatAuditCellValue(String(fieldKey), baseDerived[fieldKey])
          : undefined,
        customText: isCustom ? formatAuditCellValue(String(fieldKey), field.desiredValue) : null,
        finalText: formatAuditCellValue(String(fieldKey), field.effectiveValue),
        finalTooltip: effectiveStr || undefined,
        origin: field.origin,
        applicability: field.applicability,
        shortStatusBadge,
        fixAction: field.fixAction,
        relatedPluginId: field.relatedPluginId,
        restoreKind: isCustom ? 'ai_field' : undefined
      })
    }

    // 2.6 最小单元识别（支持目录覆盖工作流默认与全局系统设置）
    for (const fieldKey of AUDIT_UNIT_RECOGNITION_KEYS) {
      const field = fields[fieldKey]
      if (!field || !field.visible) continue
      const isCustom = field.origin === 'user_custom'
      const effectiveStr =
        typeof field.effectiveValue === 'string' ? field.effectiveValue.trim() : ''
      const globalRawValue =
        fieldKey === 'enableUnitRecognition'
          ? (runtimeSnapshot?.globalEnableUnitRecognition ??
            DEFAULT_UNBOUND_AI_CONFIG.enableUnitRecognition)
          : (runtimeSnapshot?.globalUnitRecognitionPrompt ??
            DEFAULT_UNBOUND_AI_CONFIG.unitRecognitionPrompt)
      let shortStatusBadge: string | undefined
      if (field.applicability === 'degraded') {
        shortStatusBadge = getShortDegradationBadge(field.degradationReason)
      } else if (field.applicability === 'cascaded_off') {
        shortStatusBadge = getShortInactiveBadge(field.inactiveReason)
      }
      rows.push({
        key: String(fieldKey),
        group: 'unit_recognition',
        label: getAuditFieldLabel(String(fieldKey)),
        globalSettingText: formatAuditCellValue(String(fieldKey), globalRawValue),
        workflowDefaultText: hasBoundWorkflow
          ? formatAuditCellValue(String(fieldKey), baseDerived[fieldKey])
          : undefined,
        customText: isCustom ? formatAuditCellValue(String(fieldKey), field.desiredValue) : null,
        finalText:
          field.applicability === 'cascaded_off' || field.applicability === 'degraded'
            ? t('未生效')
            : formatAuditCellValue(String(fieldKey), field.effectiveValue),
        finalTooltip: effectiveStr || undefined,
        origin: field.origin,
        applicability: field.applicability,
        shortStatusBadge,
        fixAction: field.fixAction,
        relatedPluginId: field.relatedPluginId,
        restoreKind: isCustom ? 'ai_field' : undefined
      })
    }

    // 2.7 目录分析规则（智能文件名格式、分析重点均依赖生成式引擎才能生效）
    const isGenerativeAiEnabled =
      runtimeSnapshot?.generativeAiEnabled ??
      fields.analysisMode?.degradationReason !== 'generative_ai_disabled'
    const truncateRuleText = (raw?: string | null): string | null => {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (!trimmed) return null
      return trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed
    }
    const rawNamingPattern = directoryPolicyConfig?.namingPattern?.trim() || ''
    const truncatedNamingPattern = truncateRuleText(rawNamingPattern)
    rows.push({
      key: AUDIT_DIRECTORY_NAMING_PATTERN_KEY,
      group: 'directory_policy',
      label: getAuditFieldLabel(AUDIT_DIRECTORY_NAMING_PATTERN_KEY),
      globalSettingText: t('默认智能命名'),
      workflowDefaultText: hasBoundWorkflow ? t('默认智能命名') : undefined,
      customText: truncatedNamingPattern,
      finalText: !isGenerativeAiEnabled
        ? t('未生效')
        : (truncatedNamingPattern ?? t('默认智能命名')),
      finalTooltip: rawNamingPattern || undefined,
      origin: rawNamingPattern ? 'user_custom' : 'system_default',
      applicability: !isGenerativeAiEnabled ? 'degraded' : 'active',
      shortStatusBadge: !isGenerativeAiEnabled
        ? getShortDegradationBadge('generative_ai_disabled')
        : undefined,
      fixAction: !isGenerativeAiEnabled ? 'open_generative_engine' : undefined
    })

    const rawAnalysisStrategy = directoryPolicyConfig?.analysisStrategy?.trim() || ''
    const truncatedAnalysisStrategy = truncateRuleText(rawAnalysisStrategy)
    rows.push({
      key: AUDIT_DIRECTORY_ANALYSIS_STRATEGY_KEY,
      group: 'directory_policy',
      label: getAuditFieldLabel(AUDIT_DIRECTORY_ANALYSIS_STRATEGY_KEY),
      globalSettingText: t('默认分析策略'),
      workflowDefaultText: hasBoundWorkflow ? t('默认分析策略') : undefined,
      customText: truncatedAnalysisStrategy,
      finalText: !isGenerativeAiEnabled
        ? t('未生效')
        : (truncatedAnalysisStrategy ?? t('默认分析策略')),
      finalTooltip: rawAnalysisStrategy || undefined,
      origin: rawAnalysisStrategy ? 'user_custom' : 'system_default',
      applicability: !isGenerativeAiEnabled ? 'degraded' : 'active',
      shortStatusBadge: !isGenerativeAiEnabled
        ? getShortDegradationBadge('generative_ai_disabled')
        : undefined,
      fixAction: !isGenerativeAiEnabled ? 'open_generative_engine' : undefined
    })

    // 3. 目录插件配置（仅已上线可用插件，排除即将上线预告插件）
    for (const pluginId of WORKSPACE_AVAILABLE_PLUGIN_IDS) {
      const plugin = plugins[pluginId]
      if (!plugin) continue
      const isCustom = plugin.origin === 'user_custom'
      const isDegraded = plugin.applicability === 'degraded'
      const baselineEnabled = plugin.workflowRecommendation === 'workflow_recommended_on'
      const desiredEnabled = isCustom
        ? isDegraded
          ? true
          : plugin.effectiveValue
        : baselineEnabled
      const pluginFixAction: DegradationFixAction | undefined = isDegraded
        ? plugin.degradationReason === 'global_plugin_error'
          ? 'fix_global_plugin'
          : plugin.degradationReason === 'global_plugin_inactive'
            ? 'enable_global_plugin'
            : 'install_global_plugin'
        : undefined

      rows.push({
        key: pluginId,
        group: 'workspace_plugins',
        label: getAuditPluginLabel(pluginId),
        globalSettingText: formatGlobalPluginStateLabel(moduleStates[pluginId]),
        workflowDefaultText: hasBoundWorkflow
          ? baselineEnabled
            ? t('推荐开启')
            : t('默认关闭')
          : undefined,
        customText: isCustom ? (desiredEnabled ? t('开启') : t('关闭')) : null,
        finalText: plugin.effectiveValue ? t('开启') : t('关闭'),
        origin: plugin.origin,
        applicability: plugin.applicability,
        shortStatusBadge: isDegraded
          ? getShortDegradationBadge(plugin.degradationReason)
          : plugin.applicability === 'cascaded_off' || plugin.applicability === 'pending'
            ? getShortInactiveBadge(plugin.inactiveReason)
            : undefined,
        fixAction: pluginFixAction,
        relatedPluginId: pluginId,
        restoreKind: isCustom ? 'plugin' : undefined
      })
    }

    // 4. 文件准入与包含排除（2 条摘要行）
    const formatExtCountLabel = (count: number) =>
      count > 0 ? t('仅 {count} 类格式', { count }) : t('不限格式')
    const areExtSetsEqual = (a: readonly string[], b: readonly string[]) => {
      if (a.length !== b.length) return false
      const setB = new Set(b)
      return a.every(ext => setB.has(ext))
    }

    const rawIncludeRules =
      parsedConfig.status === 'ready' && Array.isArray((parsedConfig as any).customIncludeRules)
        ? ((parsedConfig as any).customIncludeRules as Array<{ isSystem?: boolean }>)
        : []
    const allIncludeRulesFromWorkflow =
      hasBoundWorkflow &&
      rawIncludeRules.length > 0 &&
      rawIncludeRules.every(r => r?.isSystem === true)

    let isIncludeCustomized: boolean
    let includeWorkflowDefaultText: string | undefined
    if (hasBoundWorkflow) {
      if (workflowDefaultIncludeExts !== null) {
        isIncludeCustomized = !areExtSetsEqual(whitelistExts, workflowDefaultIncludeExts)
        includeWorkflowDefaultText = formatExtCountLabel(workflowDefaultIncludeExts.length)
      } else if (allIncludeRulesFromWorkflow) {
        isIncludeCustomized = false
        includeWorkflowDefaultText = formatExtCountLabel(whitelistExts.length)
      } else {
        isIncludeCustomized = whitelistExts.length > 0
        includeWorkflowDefaultText = t('随工作流预设')
      }
    } else {
      isIncludeCustomized = whitelistExts.length > 0
      includeWorkflowDefaultText = undefined
    }

    const includePreview =
      whitelistExts.length > 0
        ? whitelistExts.slice(0, 12).join('、') + (whitelistExts.length > 12 ? ' ...' : '')
        : undefined
    rows.push({
      key: AUDIT_ADMISSION_INCLUDE_KEY,
      group: 'ignore_rules',
      label: getAuditFieldLabel(AUDIT_ADMISSION_INCLUDE_KEY),
      globalSettingText: t('不限格式'),
      workflowDefaultText: includeWorkflowDefaultText,
      customText: isIncludeCustomized ? formatExtCountLabel(whitelistExts.length) : null,
      finalText: formatExtCountLabel(whitelistExts.length),
      finalTooltip: includePreview,
      origin: isIncludeCustomized
        ? 'user_custom'
        : hasBoundWorkflow
          ? 'workflow_default'
          : 'system_default',
      applicability: 'active'
    })

    const hasExcludeRules = activeCustomExcludeRules.length > 0
    const excludePreview =
      activeCustomExcludeRules.length > 0
        ? activeCustomExcludeRules
            .slice(0, 8)
            .map(r => r.value)
            .join('、') + (activeCustomExcludeRules.length > 8 ? ' ...' : '')
        : undefined
    rows.push({
      key: AUDIT_ADMISSION_EXCLUDE_KEY,
      group: 'ignore_rules',
      label: getAuditFieldLabel(AUDIT_ADMISSION_EXCLUDE_KEY),
      globalSettingText: t('系统默认排除'),
      workflowDefaultText: hasBoundWorkflow ? t('无额外排除') : undefined,
      customText: hasExcludeRules
        ? t('额外排除 {count} 条', { count: activeCustomExcludeRules.length })
        : null,
      finalText: hasExcludeRules
        ? t('系统默认 + {count} 条专属', { count: activeCustomExcludeRules.length })
        : t('系统默认排除'),
      finalTooltip: excludePreview,
      origin: hasExcludeRules
        ? 'user_custom'
        : hasBoundWorkflow
          ? 'workflow_default'
          : 'system_default',
      applicability: 'active'
    })

    return rows
  }, [
    parsedConfig,
    resolvedEffectiveConfig,
    runtimeSnapshot,
    hasBoundWorkflow,
    baseDerived,
    whitelistExts,
    workflowDefaultIncludeExts,
    activeCustomExcludeRules,
    directoryPolicyConfig
  ])

  const counts = useMemo(() => {
    let custom = 0
    let degraded = 0
    for (const r of allRows) {
      if (r.origin === 'user_custom') custom += 1
      if (r.applicability === 'degraded') degraded += 1
    }
    return { all: allRows.length, custom, degraded }
  }, [allRows])

  const filteredRows = useMemo(() => {
    if (filterMode === 'custom') return allRows.filter(r => r.origin === 'user_custom')
    if (filterMode === 'degraded') return allRows.filter(r => r.applicability === 'degraded')
    return allRows
  }, [allRows, filterMode])

  const groupedRows = useMemo(() => {
    const map = new Map<AuditGroup, AuditRowItem[]>()
    for (const row of filteredRows) {
      const list = map.get(row.group) ?? []
      list.push(row)
      map.set(row.group, list)
    }
    return GROUP_ORDER.filter(g => (map.get(g)?.length ?? 0) > 0).map(group => ({
      group,
      rows: map.get(group)!
    }))
  }, [filteredRows])

  const handleRestoreRow = useCallback(
    async (row: AuditRowItem) => {
      if (!workspace.id || !row.restoreKind) return
      setRestoringKeys(prev => new Set(prev).add(row.key))
      try {
        const result =
          row.restoreKind === 'plugin'
            ? await submitWorkspacePolicyMutation(workspace.id, {
                restorePluginOverrideIds: [row.key]
              })
            : await submitWorkspacePolicyMutation(workspace.id, {
                restoreOverrideFields: [row.key as keyof TechnicalEngineParameters]
              })
        if (!result.success) {
          toast.error(getMutationErrorText(result, t('恢复默认配置失败')))
        } else {
          toast.success(hasBoundWorkflow ? t('已恢复工作流默认配置') : t('已恢复跟随全局设置'))
          onMutationSuccess()
        }
      } catch (err) {
        console.warn('[WorkspaceConfigAuditTab] 恢复单项配置失败:', err)
        toast.error(err instanceof Error ? err.message : t('恢复默认配置失败'))
      } finally {
        setRestoringKeys(prev => {
          const next = new Set(prev)
          next.delete(row.key)
          return next
        })
      }
    },
    [workspace.id, hasBoundWorkflow, onMutationSuccess]
  )

  // 状态 1：工作目录尚未完成初始配置（pending 态）
  if (parsedConfig.status === 'pending') {
    return (
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto mt-10 max-w-md rounded-2xl border border-border/70 bg-card p-6 text-center shadow-xs">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
            <ClipboardCheck className="h-5 w-5" />
          </div>
          <h3 className="text-sm font-semibold text-foreground">
            {t('当前工作目录尚未完成初始配置')}
          </h3>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {t('完成配置向导或应用默认配置后，即可在此集中审计全部生效参数与插件状态。')}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2.5">
            <Button size="sm" onClick={onRerunWizard} className="text-xs">
              <Sparkles className="mr-1.5 h-3.5 w-3.5" />
              {t('运行配置向导')}
            </Button>
            <Button size="sm" variant="outline" onClick={onApplyDefaultReady} className="text-xs">
              {t('应用默认配置')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  // 状态 2：运行时上下文尚未就绪（Loading 骨架屏）
  if (!resolvedEffectiveConfig) {
    return (
      <div className="flex-1 overflow-y-auto p-6 space-y-4" data-testid="config-audit-loading">
        <div className="h-6 w-40 animate-pulse rounded bg-muted" />
        <div className="flex gap-2">
          <div className="h-7 w-20 animate-pulse rounded-full bg-muted" />
          <div className="h-7 w-24 animate-pulse rounded-full bg-muted" />
          <div className="h-7 w-24 animate-pulse rounded-full bg-muted" />
        </div>
        <div className="space-y-2 rounded-xl border border-border/60 p-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="h-8 w-full animate-pulse rounded bg-muted/60" />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-4" data-testid="workspace-config-audit-tab">
      {/* 头部说明与筛选栏（筛选胶囊固定独立一行展示，避免被说明文案挤压折行） */}
      <div className="flex flex-col gap-2.5">
        <div>
          <h2 className="text-base font-bold text-foreground flex items-center gap-2">
            <ClipboardCheck className="h-4 w-4 text-primary" aria-hidden="true" />
            <span>{t('配置审计')}</span>
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(
              '集中对照当前目录的全局设置、工作流默认值、自定义修改与最终生效值，点击操作可直接定位配置。'
            )}
          </p>
        </div>

        {/* 快速筛选胶囊 */}
        <div
          className="flex items-center gap-2 flex-wrap"
          role="tablist"
          aria-label={t('配置审计筛选')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'all'}
            data-testid="audit-filter-all"
            onClick={() => onFilterModeChange('all')}
            className={cn(
              'inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border',
              filterMode === 'all'
                ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                : 'border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground'
            )}
          >
            <span>{t('全部')}</span>
            <span className="font-semibold opacity-90">{counts.all}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'custom'}
            data-testid="audit-filter-custom"
            onClick={() => onFilterModeChange('custom')}
            className={cn(
              'inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border',
              filterMode === 'custom'
                ? 'border-purple-600 bg-purple-600 text-white shadow-xs'
                : 'border-border/70 bg-purple-500/5 text-purple-700 hover:bg-purple-500/15 dark:text-purple-300'
            )}
          >
            <UserCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('仅已自定义')}</span>
            <span className="font-semibold">{counts.custom}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={filterMode === 'degraded'}
            data-testid="audit-filter-degraded"
            onClick={() => onFilterModeChange('degraded')}
            className={cn(
              'inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer border',
              filterMode === 'degraded'
                ? 'border-amber-600 bg-amber-600 text-white shadow-xs'
                : 'border-border/70 bg-amber-500/5 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300'
            )}
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('仅受限降级')}</span>
            <span className="font-semibold">{counts.degraded}</span>
          </button>
        </div>
      </div>

      {/* 状态 3：筛选结果为空的正向空态 */}
      {groupedRows.length === 0 ? (
        <div
          className="rounded-xl border border-border/70 bg-card px-6 py-10 text-center"
          data-testid="config-audit-empty-filter"
        >
          <div className="mx-auto mb-2.5 flex h-10 w-10 items-center justify-center rounded-full bg-green-500/15 text-green-600 dark:text-green-400">
            <CheckCircle2 className="h-5 w-5" />
          </div>
          <p className="text-sm font-medium text-foreground">
            {filterMode === 'custom'
              ? hasBoundWorkflow
                ? t('当前全部沿用工作流默认配置，暂无自定义项')
                : t('当前全部跟随全局设置，暂无自定义项')
              : t('当前运行环境良好，暂无受限降级项')}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-3 text-xs"
            onClick={() => onFilterModeChange('all')}
          >
            {t('查看全部配置')}
          </Button>
        </div>
      ) : (
        /* 状态 4：按模块分组的四态审计表格 */
        <div className="space-y-4">
          {groupedRows.map(({ group, rows }) => (
            <section
              key={group}
              className="overflow-hidden rounded-xl border border-border/70 bg-card shadow-2xs"
              data-testid={`audit-group-${group}`}
            >
              <div className="flex items-center justify-between border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] px-3.5 py-2">
                <div className="flex items-center gap-2">
                  <GroupIcon group={group} />
                  <h3 className="text-xs font-semibold text-foreground">{getGroupTitle(group)}</h3>
                  <span className="rounded-full bg-background/80 px-1.5 py-0.2 text-[10px] font-medium text-muted-foreground border border-border/50">
                    {rows.length}
                  </span>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-muted/20 text-muted-foreground">
                      <th className="px-3 py-2 text-left font-medium whitespace-nowrap">
                        {t('参数项')}
                      </th>
                      <th className="px-2.5 py-2 text-left font-medium whitespace-nowrap">
                        {t('全局设置')}
                      </th>
                      {hasBoundWorkflow && (
                        <th className="px-2.5 py-2 text-left font-medium whitespace-nowrap">
                          {t('工作流默认值')}
                        </th>
                      )}
                      <th className="px-2.5 py-2 text-left font-medium whitespace-nowrap">
                        {t('用户自定义值')}
                      </th>
                      <th className="px-2.5 py-2 text-left font-medium whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          {t('最终结算值')}
                          <span
                            title={t(
                              '结合当前全局设置、工作流基线、您的电脑性能与方案权益后，实际生效的设置值。'
                            )}
                            className="inline-flex h-3.5 w-3.5 cursor-help items-center justify-center rounded-full border border-muted-foreground/50 text-[9px] text-muted-foreground"
                            aria-label={t('最终结算值说明')}
                          >
                            ?
                          </span>
                        </span>
                      </th>
                      <th className="px-3 py-2 text-right font-medium whitespace-nowrap">
                        {t('操作')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(row => {
                      const isDegraded = row.applicability === 'degraded'
                      const isCascadedOff = row.applicability === 'cascaded_off'
                      const isCustom = row.origin === 'user_custom'
                      const isRestoring = restoringKeys.has(row.key)

                      return (
                        <tr
                          key={row.key}
                          data-testid={`audit-row-${row.key}`}
                          className={cn(
                            'border-t border-border/50 transition-colors hover:bg-muted/25',
                            isDegraded && 'bg-amber-500/[0.04]',
                            !isDegraded && isCustom && 'bg-purple-500/[0.03]',
                            isCascadedOff && 'opacity-70'
                          )}
                        >
                          <td className="px-3 py-2 font-medium text-foreground">
                            <span className="inline-flex items-center gap-1.5">
                              {isDegraded && (
                                <AlertTriangle
                                  className="h-3 w-3 text-amber-500 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              {!isDegraded && isCustom && (
                                <span
                                  className="h-1.5 w-1.5 rounded-full bg-purple-500 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span>{row.label}</span>
                            </span>
                          </td>

                          <td className="px-2.5 py-2 text-muted-foreground">
                            {row.globalSettingText}
                          </td>

                          {hasBoundWorkflow && (
                            <td className="px-2.5 py-2 text-muted-foreground">
                              {row.workflowDefaultText ?? row.globalSettingText}
                            </td>
                          )}

                          <td className="px-2.5 py-2">
                            {row.customText ? (
                              <span className="inline-flex items-center rounded bg-purple-100/80 px-1.5 py-0.5 font-medium text-purple-700 dark:bg-purple-950/60 dark:text-purple-300">
                                {row.customText}
                              </span>
                            ) : (
                              <span className="text-muted-foreground/50">—</span>
                            )}
                          </td>

                          <td className="px-2.5 py-2" title={row.finalTooltip}>
                            {isDegraded ? (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-100/90 px-1.5 py-0.5 font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>{row.finalText}</span>
                                {row.shortStatusBadge && (
                                  <span className="text-[10px] opacity-85">
                                    · {row.shortStatusBadge}
                                  </span>
                                )}
                              </span>
                            ) : isCascadedOff ? (
                              <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                                <span>{row.finalText}</span>
                                {row.shortStatusBadge && (
                                  <span className="text-[10px] opacity-80">
                                    · {row.shortStatusBadge}
                                  </span>
                                )}
                              </span>
                            ) : (
                              <span className="font-medium text-foreground">{row.finalText}</span>
                            )}
                          </td>

                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-2">
                              {isDegraded && row.fixAction && row.fixAction !== 'none' && (
                                <button
                                  type="button"
                                  data-testid={`audit-fix-${row.key}`}
                                  onClick={() => onFixAction(row.fixAction!, row.relatedPluginId)}
                                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300 transition-colors cursor-pointer font-medium"
                                >
                                  <Wrench className="h-3 w-3" aria-hidden="true" />
                                  <span>{t('去修复')}</span>
                                </button>
                              )}

                              {row.restoreKind && (
                                <button
                                  type="button"
                                  disabled={isRestoring}
                                  data-testid={`audit-restore-${row.key}`}
                                  title={hasBoundWorkflow ? t('恢复工作流默认') : t('跟随全局设置')}
                                  onClick={() => void handleRestoreRow(row)}
                                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-purple-700 hover:bg-purple-500/10 disabled:opacity-50 dark:text-purple-300 transition-colors cursor-pointer"
                                >
                                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                                  <span>{t('恢复默认')}</span>
                                </button>
                              )}

                              {row.group !== 'directory_policy' && (
                                <button
                                  type="button"
                                  data-testid={`audit-goto-${row.key}`}
                                  onClick={() =>
                                    onNavigateToField(row.group as AuditTargetTab, row.key)
                                  }
                                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer"
                                >
                                  <span>{t('去配置')}</span>
                                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

export default WorkspaceConfigAuditTab
