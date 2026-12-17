import { AlertTriangle, Info, Lock, RotateCcw, Sparkles, UserCheck } from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  DEFAULT_UNBOUND_AI_CONFIG,
  MAX_CUSTOM_PROMPT_LENGTH,
  parseWorkspaceConfig,
  SettingsCategory,
  type WorkspaceDirectory
} from '@firefly/types'
import { SUPPORTED_LANGUAGES } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'

import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { toast } from '../common/Toast'
import { captureEvent } from '../../lib/posthog'
import { useSettingsConfig, useSettingsStore } from '../../stores/settings-store'
import {
  getMutationErrorText,
  submitWorkspacePolicyMutation,
  type DegradationFixAction,
  type ResolvedTriStateField
} from '../../lib/workspace-policy/workspace-ai-client'
import { useAuditFieldHighlight } from './workspace/workspace-audit-helpers'

type PromptFieldKey = 'qualityScorePrompt' | 'tagGenerationPrompt'

export interface AdvancedAIPromptsSettingsProps {
  /** 当前编辑的工作目录实体（工作目录独立生效核心上下文） */
  workspace?: WorkspaceDirectory | null
  /** 三态仲裁字段映射（由 WorkspaceSettingsDialog 下发） */
  resolvedFields?: Record<string, ResolvedTriStateField>
  /** 当前工作目录是否绑定了工作流 */
  hasBoundWorkflow?: boolean
  /** 主进程运行态生成式引擎是否实际可用（优先消费此值，与顶栏/基础引擎/配置审计保持单一事实源） */
  isGenerativeAiEnabled?: boolean
  /** 当前 Tab 是否处于可见激活态 */
  isActive?: boolean
  /** 从「配置审计」跳转定位的高亮字段键 */
  highlightedFieldKey?: string | null
  /** 高亮递增序号 */
  highlightSeq?: number
  /** 保存成功后的刷新回调（同步刷新工作区快照与运行时上下文） */
  onConfigSaved?: () => void | Promise<void>
  /** 降级一键修复动作回调 */
  onFixAction?: (action: DegradationFixAction, pluginId?: string) => void
  /** 兼容直达生成式引擎设置的回调 */
  onOpenGenerativeEngine?: () => void
}

/** 依据当前生效生成式引擎底座计算推荐单条提示词软字数上限 */
function getRecommendedSoftLimit(aiServiceMode: string): number {
  if (aiServiceMode === 'cpu') return 100
  if (aiServiceMode === 'local') return 300
  return MAX_CUSTOM_PROMPT_LENGTH
}

/**
 * 工作目录级自定义提示词设置组件（对齐三态与工作流绑定契约）
 *
 * - 每个工作目录独立持久化 `qualityScorePrompt` / `tagGenerationPrompt`（写入 `overrides` / `restoreOverrideFields`）
 * - 绑定工作流时默认继承工作流预设提示词，用户修改后自动进入「用户自定义」态，支持一键「恢复工作流默认」
 * - 等值回退：当输入内容与当前基线完全一致时自动走 `restoreOverrideFields`，还原为默认态
 * - 底座感知：根据当前生成式引擎模式（轻量本地 / 本地大模型 / 云端模型）动态给出字数建议
 */
export const AdvancedAIPromptsSettings: React.FC<AdvancedAIPromptsSettingsProps> = ({
  workspace,
  resolvedFields,
  hasBoundWorkflow = false,
  isGenerativeAiEnabled,
  isActive = true,
  highlightedFieldKey,
  highlightSeq,
  onConfigSaved,
  onFixAction,
  onOpenGenerativeEngine
}) => {
  // 订阅全局配置对象，用于感知生成式引擎开启状态与当前引擎底座（cpu / local / cloud）
  useSettingsConfig()
  const getConfigValue = useSettingsStore(s => s.getConfigValue)
  const openSettings = useSettingsStore(s => s.openSettings)
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const containerRef = useRef<HTMLDivElement | null>(null)

  useAuditFieldHighlight(containerRef, highlightedFieldKey, highlightSeq, isActive)

  const hasWorkspaceContext = workspace?.id != null

  // 生成式引擎状态与底座模式（优先对齐主进程运行态快照与三态仲裁结果，避免未配置生成式引擎时仅凭静态 AI_SERVICE_MODE 误判为已生效）
  const aiServiceMode = getConfigValue<string>('AI_SERVICE_MODE') ?? 'disabled'
  const isAdvancedAiEnabled =
    isGenerativeAiEnabled ??
    (resolvedFields?.qualityScorePrompt?.degradationReason !== 'generative_ai_disabled' &&
      resolvedFields?.tagGenerationPrompt?.degradationReason !== 'generative_ai_disabled' &&
      aiServiceMode !== 'disabled')
  const isLightweightCpuMode = aiServiceMode === 'cpu'
  const recommendedSoftLimit = getRecommendedSoftLimit(aiServiceMode)

  // 从工作目录配置解析基线与当前期望值
  const parsedConfig = useMemo(
    () => parseWorkspaceConfig(workspace?.workspace_config),
    [workspace?.workspace_config]
  )

  const baselineQualityPrompt =
    parsedConfig.status === 'ready'
      ? (parsedConfig.baseAIConfig.qualityScorePrompt ??
        DEFAULT_UNBOUND_AI_CONFIG.qualityScorePrompt)
      : DEFAULT_UNBOUND_AI_CONFIG.qualityScorePrompt
  const baselineTagPrompt =
    parsedConfig.status === 'ready'
      ? (parsedConfig.baseAIConfig.tagGenerationPrompt ??
        DEFAULT_UNBOUND_AI_CONFIG.tagGenerationPrompt)
      : DEFAULT_UNBOUND_AI_CONFIG.tagGenerationPrompt

  const persistedQualityPrompt =
    parsedConfig.status === 'ready' && parsedConfig.overrides?.qualityScorePrompt !== undefined
      ? parsedConfig.overrides.qualityScorePrompt
      : baselineQualityPrompt
  const persistedTagPrompt =
    parsedConfig.status === 'ready' && parsedConfig.overrides?.tagGenerationPrompt !== undefined
      ? parsedConfig.overrides.tagGenerationPrompt
      : baselineTagPrompt

  const qualityField = resolvedFields?.qualityScorePrompt
  const tagField = resolvedFields?.tagGenerationPrompt

  const [qualityPrompt, setQualityPrompt] = useState(persistedQualityPrompt)
  const [tagPrompt, setTagPrompt] = useState(persistedTagPrompt)
  const [savingField, setSavingField] = useState<PromptFieldKey | null>(null)

  const lastSyncedQualityRef = useRef(persistedQualityPrompt)
  const lastSyncedTagRef = useRef(persistedTagPrompt)
  const qualityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<
    Record<PromptFieldKey, { value: string; baseline: string } | null>
  >({
    qualityScorePrompt: null,
    tagGenerationPrompt: null
  })
  const reqSeqRef = useRef<Record<PromptFieldKey, number>>({
    qualityScorePrompt: 0,
    tagGenerationPrompt: 0
  })

  // 当工作目录配置从外部刷新（如切换工作流、恢复默认、跨 Tab 审计页恢复）时同步本地输入态
  useEffect(() => {
    if (persistedQualityPrompt !== lastSyncedQualityRef.current) {
      lastSyncedQualityRef.current = persistedQualityPrompt
      setQualityPrompt(persistedQualityPrompt)
    }
  }, [persistedQualityPrompt])

  useEffect(() => {
    if (persistedTagPrompt !== lastSyncedTagRef.current) {
      lastSyncedTagRef.current = persistedTagPrompt
      setTagPrompt(persistedTagPrompt)
    }
  }, [persistedTagPrompt])

  const persistPromptField = useCallback(
    async (fieldKey: PromptFieldKey, rawValue: string, baselineValue: string) => {
      if (workspace?.id == null) return
      const trimmed = rawValue.trim().slice(0, MAX_CUSTOM_PROMPT_LENGTH)
      const normalizedBaseline = baselineValue.trim()

      // 递增请求序号，拦截乱序回写的过期响应
      const seq = reqSeqRef.current[fieldKey] + 1
      reqSeqRef.current[fieldKey] = seq

      // 等值回退：与基线一致时走 restoreOverrideFields，保证 origin 准确回到工作流默认/系统默认
      const mutation =
        trimmed === normalizedBaseline
          ? { restoreOverrideFields: [fieldKey] }
          : { overridePatch: { [fieldKey]: trimmed } }

      setSavingField(fieldKey)
      try {
        const res = await submitWorkspacePolicyMutation(workspace.id, mutation)
        const isLatest = seq === reqSeqRef.current[fieldKey]
        if (!res.success) {
          console.warn(`[AdvancedAIPromptsSettings] 保存 ${fieldKey} 失败:`, res.error)
          if (isLatest) {
            toast.error(getMutationErrorText(res, t('保存自定义提示词失败')))
          }
          return
        }
        if (!isLatest) {
          return
        }
        if (fieldKey === 'qualityScorePrompt') {
          lastSyncedQualityRef.current = trimmed
        } else {
          lastSyncedTagRef.current = trimmed
        }
        captureEvent('更新自定义提示词', {
          prompt_type: fieldKey,
          workspace_id: workspace.id,
          is_restored_default: trimmed === normalizedBaseline,
          content_length: trimmed.length
        })
        await onConfigSaved?.()
      } catch (err) {
        console.warn(`[AdvancedAIPromptsSettings] 保存 ${fieldKey} 异常:`, err)
        if (seq === reqSeqRef.current[fieldKey]) {
          toast.error(t('保存自定义提示词失败'))
        }
      } finally {
        if (seq === reqSeqRef.current[fieldKey]) {
          setSavingField(prev => (prev === fieldKey ? null : prev))
        }
      }
    },
    [workspace?.id, onConfigSaved, t]
  )

  const persistPromptFieldRef = useRef(persistPromptField)
  persistPromptFieldRef.current = persistPromptField

  const flushAllPendingDrafts = useCallback(() => {
    const entries: Array<
      [PromptFieldKey, React.MutableRefObject<ReturnType<typeof setTimeout> | null>]
    > = [
      ['qualityScorePrompt', qualityTimerRef],
      ['tagGenerationPrompt', tagTimerRef]
    ]
    for (const [fieldKey, timerRef] of entries) {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      const pending = pendingDraftRef.current[fieldKey]
      if (pending) {
        pendingDraftRef.current[fieldKey] = null
        void persistPromptFieldRef.current(fieldKey, pending.value, pending.baseline)
      }
    }
  }, [])

  // 切换 Tab 失活时立即 flush 挂起草稿，避免等待计时器导致修改未及时落盘
  useEffect(() => {
    if (!isActive) {
      flushAllPendingDrafts()
    }
  }, [isActive, flushAllPendingDrafts])

  // 组件卸载（如按 Esc 关弹窗或切换工作目录）时立即 flush 挂起草稿，杜绝静默丢稿
  useEffect(() => {
    return () => {
      flushAllPendingDrafts()
    }
  }, [flushAllPendingDrafts])

  const scheduleSave = useCallback(
    (fieldKey: PromptFieldKey, nextValue: string, baselineValue: string) => {
      const timerRef = fieldKey === 'qualityScorePrompt' ? qualityTimerRef : tagTimerRef
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      pendingDraftRef.current[fieldKey] = { value: nextValue, baseline: baselineValue }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        const pending = pendingDraftRef.current[fieldKey]
        pendingDraftRef.current[fieldKey] = null
        if (pending) {
          void persistPromptField(fieldKey, pending.value, pending.baseline)
        }
      }, 500)
    },
    [persistPromptField]
  )

  const handlePromptChange = (fieldKey: PromptFieldKey, value: string) => {
    if (!hasWorkspaceContext || value.length > MAX_CUSTOM_PROMPT_LENGTH) return
    if (fieldKey === 'qualityScorePrompt') {
      setQualityPrompt(value)
      scheduleSave('qualityScorePrompt', value, baselineQualityPrompt)
    } else {
      setTagPrompt(value)
      scheduleSave('tagGenerationPrompt', value, baselineTagPrompt)
    }
  }

  const flushPromptOnBlur = (fieldKey: PromptFieldKey, value: string, baselineValue: string) => {
    const timerRef = fieldKey === 'qualityScorePrompt' ? qualityTimerRef : tagTimerRef
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
      pendingDraftRef.current[fieldKey] = null
      void persistPromptField(fieldKey, value, baselineValue)
    }
  }

  const handleClearPrompt = (fieldKey: PromptFieldKey) => {
    if (!hasWorkspaceContext) return
    const timerRef = fieldKey === 'qualityScorePrompt' ? qualityTimerRef : tagTimerRef
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingDraftRef.current[fieldKey] = null
    if (fieldKey === 'qualityScorePrompt') {
      setQualityPrompt('')
      void persistPromptField('qualityScorePrompt', '', baselineQualityPrompt)
    } else {
      setTagPrompt('')
      void persistPromptField('tagGenerationPrompt', '', baselineTagPrompt)
    }
  }

  const handleRestoreDefault = (fieldKey: PromptFieldKey) => {
    if (!hasWorkspaceContext) return
    const timerRef = fieldKey === 'qualityScorePrompt' ? qualityTimerRef : tagTimerRef
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingDraftRef.current[fieldKey] = null
    if (fieldKey === 'qualityScorePrompt') {
      setQualityPrompt(baselineQualityPrompt)
      void persistPromptField('qualityScorePrompt', baselineQualityPrompt, baselineQualityPrompt)
    } else {
      setTagPrompt(baselineTagPrompt)
      void persistPromptField('tagGenerationPrompt', baselineTagPrompt, baselineTagPrompt)
    }
  }

  const handleJumpToGenerativeEngine = () => {
    if (onFixAction) {
      onFixAction('open_generative_engine')
    } else if (onOpenGenerativeEngine) {
      onOpenGenerativeEngine()
    } else {
      openSettings(SettingsCategory.AI_ENGINE_CONFIG)
    }
  }

  /** 默认提示词示例 */
  const defaultPrompts = useMemo(
    () => ({
      qualityScore: t(
        '示例：为喜剧故事多加分；为技术指标降低权重; 多模态内容描述着重人物关系, 翻译为{activeLanguage}',
        {
          activeLanguage: SUPPORTED_LANGUAGES.find(lang => lang.code === activeLanguage)?.nativeName
        }
      ),
      tagGeneration: t(
        '示例：智能文件名需要翻译成{activeLanguage}。标签最多生成20个，且每个不要超过2个字，至少从文件名提取一个标签，其它必须从此集合里提取：[开心,痛苦,愤恨,...]',
        {
          activeLanguage: SUPPORTED_LANGUAGES.find(lang => lang.code === activeLanguage)?.nativeName
        }
      )
    }),
    [activeLanguage, t]
  )

  const renderOriginBadge = (
    field: ResolvedTriStateField | undefined,
    localValue: string,
    baselineValue: string
  ) => {
    const isCustom = field?.origin === 'user_custom' || localValue.trim() !== baselineValue.trim()
    if (isCustom) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-purple-500/10 px-2 py-0.5 text-[11px] font-medium text-purple-600 dark:text-purple-400">
          <UserCheck className="h-3 w-3 shrink-0" />
          {t('用户自定义')}
        </span>
      )
    }
    if (hasBoundWorkflow && baselineValue.trim().length > 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
          <Sparkles className="h-3 w-3 shrink-0" />
          {t('工作流默认')}
        </span>
      )
    }
    return null
  }

  const getPromptStatusText = (
    fieldKey: PromptFieldKey,
    promptValue: string,
    isCustom: boolean,
    field?: ResolvedTriStateField
  ): string => {
    if (savingField === fieldKey) return t('正在保存...')
    if (field?.applicability === 'cascaded_off') {
      return t('当前目录分析模式未启用该步骤，切换为对应分析模式后自动生效')
    }
    if (!promptValue.trim()) return t('留空则使用默认提示词模板')
    if (isCustom) return t('已配置当前目录自定义提示词')
    return t('当前沿用工作流默认提示词')
  }

  const isQualityCustom =
    qualityField?.origin === 'user_custom' || qualityPrompt.trim() !== baselineQualityPrompt.trim()
  const isTagCustom =
    tagField?.origin === 'user_custom' || tagPrompt.trim() !== baselineTagPrompt.trim()

  return (
    <div ref={containerRef} className="p-6 space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h3 className="text-lg font-semibold">{t('生成式提示词')}</h3>
            <Badge
              className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${
                isAdvancedAiEnabled
                  ? 'bg-primary/10 text-primary border-primary/20'
                  : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20'
              }`}
            >
              {isAdvancedAiEnabled ? t('已生效') : t('需开启生成式引擎')}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            {t('自定义提示词以微调模型对分类命名和质量评分的生成规则')}
          </p>
        </div>
      </div>

      {!hasWorkspaceContext && (
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/[0.08] flex items-center gap-3 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{t('请先选择一个工作目录，再为其配置独立生效的自定义提示词。')}</span>
        </div>
      )}

      {/* 未开启高级AI引擎时呈现锁定说明与直达按钮 */}
      {!isAdvancedAiEnabled && (
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/[0.08] dark:bg-amber-500/[0.12] flex items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-500/20 text-amber-600 dark:text-amber-400 mt-0.5">
              <Lock className="h-4 w-4" />
            </div>
            <div className="space-y-0.5 min-w-0">
              <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
                {t('生成式引擎当前未开启，提示词暂不生效')}
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t(
                  '自定义质量评分和标签生成提示词依赖生成式引擎的语言模型理解能力。开启生成式引擎后方可生效。'
                )}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 border-amber-500/30 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
            onClick={handleJumpToGenerativeEngine}
          >
            {t('前往开启生成式引擎')}
          </Button>
        </div>
      )}

      {/* 提示与底座感知建议卡片 */}
      <div className="p-4 rounded-xl border border-blue-500/20 bg-blue-500/5 dark:bg-blue-500/10 flex items-start gap-3">
        <Info className="h-4 w-4 text-blue-600 dark:text-blue-400 mt-0.5 shrink-0" />
        <div className="text-xs space-y-1 text-foreground/80 leading-relaxed">
          <p className="font-semibold text-blue-700 dark:text-blue-300">{t('提示词调优说明')}</p>
          <p>
            {isLightweightCpuMode
              ? t(
                  '当前使用轻量本地引擎，建议单条提示词精简至 100 字以内，只写最核心的命名或评分偏好，避免规则过长导致偏离。'
                )
              : t(
                  '当前配置仅针对所选工作目录独立生效；绑定工作流时自动继承工作流默认提示词，修改后可随时一键恢复默认。'
                )}
          </p>
        </div>
      </div>

      {/* 提示词列表 */}
      <div className="space-y-5">
        {/* 1. 质量评分提示词 */}
        <Card
          data-audit-field="qualityScorePrompt"
          className={`p-5 space-y-3 transition-opacity ${!isAdvancedAiEnabled ? 'opacity-80 bg-muted/10' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <Label htmlFor="quality-prompt" className="text-sm font-semibold">
                  {t('质量评分提示词')}
                </Label>
                {renderOriginBadge(qualityField, qualityPrompt, baselineQualityPrompt)}
                {!isAdvancedAiEnabled && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    <Lock className="h-3 w-3" />
                    {t('未开启生成式引擎')}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('调整多模态内容评分侧重点与权重逻辑')}
              </p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {isQualityCustom && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hasWorkspaceContext}
                  className="h-7 text-xs text-purple-600 dark:text-purple-400 hover:text-purple-700 gap-1"
                  onClick={() => handleRestoreDefault('qualityScorePrompt')}
                >
                  <RotateCcw className="h-3 w-3" />
                  {hasBoundWorkflow ? t('恢复工作流默认') : t('恢复默认')}
                </Button>
              )}
              {qualityPrompt && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hasWorkspaceContext}
                  className="h-7 text-xs text-muted-foreground hover:text-foreground gap-1"
                  onClick={() => handleClearPrompt('qualityScorePrompt')}
                >
                  {t('清空')}
                </Button>
              )}
            </div>
          </div>

          <Textarea
            id="quality-prompt"
            disabled={!hasWorkspaceContext}
            placeholder={defaultPrompts.qualityScore}
            value={qualityPrompt}
            onChange={e => handlePromptChange('qualityScorePrompt', e.target.value)}
            onBlur={() =>
              flushPromptOnBlur('qualityScorePrompt', qualityPrompt, baselineQualityPrompt)
            }
            rows={4}
            className="font-mono text-xs"
            maxLength={MAX_CUSTOM_PROMPT_LENGTH}
          />

          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            {!isAdvancedAiEnabled ? (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
                <Lock className="h-3 w-3" />
                {t('生成式引擎未开启，提示词暂不生效')}
              </span>
            ) : qualityPrompt.length > recommendedSoftLimit ? (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                {t('当前引擎建议精简至 {limit} 字以内以获得更稳定效果', {
                  limit: recommendedSoftLimit
                })}
              </span>
            ) : (
              <span className="text-[11px] italic">
                {getPromptStatusText(
                  'qualityScorePrompt',
                  qualityPrompt,
                  isQualityCustom,
                  qualityField
                )}
              </span>
            )}
            <span
              className={
                qualityPrompt.length >= MAX_CUSTOM_PROMPT_LENGTH
                  ? 'text-destructive font-medium'
                  : ''
              }
            >
              {qualityPrompt.length} / {MAX_CUSTOM_PROMPT_LENGTH} {t('字符')}
            </span>
          </div>
        </Card>

        {/* 2. AI标签与智能文件名生成提示词 */}
        <Card
          data-audit-field="tagGenerationPrompt"
          className={`p-5 space-y-3 transition-opacity ${!isAdvancedAiEnabled ? 'opacity-80 bg-muted/10' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <Label htmlFor="tag-prompt" className="text-sm font-semibold">
                  {t('标签与智能文件名生成提示词')}
                </Label>
                {renderOriginBadge(tagField, tagPrompt, baselineTagPrompt)}
                {!isAdvancedAiEnabled && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    <Lock className="h-3 w-3" />
                    {t('未开启生成式引擎')}
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('指导模型如何提炼关键词、格式化文件名与挑选分类标签')}
              </p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {isTagCustom && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hasWorkspaceContext}
                  className="h-7 text-xs text-purple-600 dark:text-purple-400 hover:text-purple-700 gap-1"
                  onClick={() => handleRestoreDefault('tagGenerationPrompt')}
                >
                  <RotateCcw className="h-3 w-3" />
                  {hasBoundWorkflow ? t('恢复工作流默认') : t('恢复默认')}
                </Button>
              )}
              {tagPrompt && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!hasWorkspaceContext}
                  className="h-7 text-xs text-muted-foreground hover:text-foreground gap-1"
                  onClick={() => handleClearPrompt('tagGenerationPrompt')}
                >
                  {t('清空')}
                </Button>
              )}
            </div>
          </div>

          <Textarea
            id="tag-prompt"
            disabled={!hasWorkspaceContext}
            placeholder={defaultPrompts.tagGeneration}
            value={tagPrompt}
            onChange={e => handlePromptChange('tagGenerationPrompt', e.target.value)}
            onBlur={() => flushPromptOnBlur('tagGenerationPrompt', tagPrompt, baselineTagPrompt)}
            rows={4}
            className="font-mono text-xs"
            maxLength={MAX_CUSTOM_PROMPT_LENGTH}
          />

          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            {!isAdvancedAiEnabled ? (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
                <Lock className="h-3 w-3" />
                {t('生成式引擎未开启，提示词暂不生效')}
              </span>
            ) : tagPrompt.length > recommendedSoftLimit ? (
              <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                {t('当前引擎建议精简至 {limit} 字以内以获得更稳定效果', {
                  limit: recommendedSoftLimit
                })}
              </span>
            ) : (
              <span className="text-[11px] italic">
                {getPromptStatusText('tagGenerationPrompt', tagPrompt, isTagCustom, tagField)}
              </span>
            )}
            <span
              className={
                tagPrompt.length >= MAX_CUSTOM_PROMPT_LENGTH ? 'text-destructive font-medium' : ''
              }
            >
              {tagPrompt.length} / {MAX_CUSTOM_PROMPT_LENGTH} {t('字符')}
            </span>
          </div>
        </Card>
      </div>

      {/* 底部提示 */}
      <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-blue-500" />
        <p>
          {isAdvancedAiEnabled
            ? t('提示词修改后会自动保存至当前工作目录，并应用于后续新增或重新分析的文件任务。')
            : t('提示词依赖生成式引擎的大语言模型能力。开启生成式引擎后，此处配置将自动参与分析。')}
        </p>
      </div>
    </div>
  )
}

export default AdvancedAIPromptsSettings
