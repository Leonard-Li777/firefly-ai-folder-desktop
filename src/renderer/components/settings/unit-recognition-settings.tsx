import { GitFork, HelpCircle, Info, Lock, RotateCcw, Sparkles, UserCheck } from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Label } from '../ui/label'
import {
  DEFAULT_UNBOUND_AI_CONFIG,
  MAX_CUSTOM_PROMPT_LENGTH,
  parseWorkspaceConfig,
  SettingsCategory,
  type WorkspaceDirectory
} from '@firefly/types'
import { Switch } from '../ui/switch'
import { Textarea } from '../ui/textarea'
import { toast } from '../common/Toast'
import { captureEvent } from '../../lib/posthog'
import i18nScope from '@app/languages'
import { useSettingsConfig, useSettingsStore } from '../../stores/settings-store'
import { useVoerkaI18n } from '@voerkai18n/react'
import {
  getMutationErrorText,
  submitWorkspacePolicyMutation,
  type DegradationFixAction,
  type ResolvedTriStateField
} from '../../lib/workspace-policy/workspace-ai-client'
import { useAuditFieldHighlight } from './workspace/workspace-audit-helpers'
import { getEditionPolicy } from '../../../shared/edition'

export interface UnitRecognitionSettingsProps {
  /** 传入时为「工作目录模式」（可覆盖工作流默认与全局默认）；未传入时为「全局系统设置模式」 */
  workspace?: WorkspaceDirectory | null
  resolvedFields?: Record<string, ResolvedTriStateField>
  hasBoundWorkflow?: boolean
  /** 主进程运行态生成式引擎是否实际可用（工作目录模式优先消费此值，与顶栏/配置审计保持单一事实源） */
  isGenerativeAiEnabled?: boolean
  isActive?: boolean
  highlightedFieldKey?: string | null
  highlightSeq?: number
  onConfigSaved?: () => void | Promise<void>
  onFixAction?: (action: DegradationFixAction, pluginId?: string) => void
}

/**
 * 辅助悬浮气泡组件
 */
const HelpTooltip: React.FC<{ content: string }> = ({ content }) => {
  const [visible, setVisible] = useState(false)
  return (
    <span
      className="relative inline-flex items-center ml-1 cursor-pointer text-muted-foreground hover:text-foreground"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
    >
      <HelpCircle className="h-3.5 w-3.5" />
      {visible && (
        <span className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-64 p-2 text-xs bg-popover text-popover-foreground border rounded-lg shadow-md z-50 pointer-events-none whitespace-normal normal-case leading-normal font-normal">
          {content}
        </span>
      )}
    </span>
  )
}

/**
 * 最小单元识别设置组件
 * - 系统设置（未传 workspace）：配置全局默认开关与默认提示词
 * - 工作目录设置（传入 workspace）：按工作目录独立生效，可覆盖工作流默认与全局设置
 */
export const UnitRecognitionSettings: React.FC<UnitRecognitionSettingsProps> = ({
  workspace,
  resolvedFields,
  hasBoundWorkflow = false,
  isGenerativeAiEnabled,
  isActive = true,
  highlightedFieldKey = null,
  highlightSeq = 0,
  onConfigSaved,
  onFixAction
}) => {
  useSettingsConfig()
  const getConfigValue = useSettingsStore(s => s.getConfigValue)
  const updateConfigValue = useSettingsStore(s => s.updateConfigValue)
  const openSettings = useSettingsStore(s => s.openSettings)
  const { t } = useVoerkaI18n(i18nScope)
  const containerRef = useRef<HTMLDivElement | null>(null)

  useAuditFieldHighlight(containerRef, highlightedFieldKey, highlightSeq, isActive)

  const isWorkspaceMode = workspace !== undefined
  const hasValidWorkspace = workspace?.id != null

  // 是否开启了生成式引擎（工作目录模式优先对齐主进程运行态快照，与顶栏和配置审计页保持单一事实源）
  const aiServiceMode = getConfigValue<string>('AI_SERVICE_MODE') ?? 'disabled'
  const isAdvancedAiEnabled = isWorkspaceMode
    ? (isGenerativeAiEnabled ??
      (resolvedFields?.unitRecognitionPrompt?.degradationReason !== 'generative_ai_disabled' &&
        aiServiceMode !== 'disabled'))
    : aiServiceMode !== 'disabled'

  const globalEnabled = Boolean(getConfigValue<boolean>('ENABLE_UNIT_RECOGNITION') ?? false)
  const globalPrompt = (getConfigValue<string>('UNIT_RECOGNITION_PROMPT') || '').trim()

  const parsedConfig = useMemo(
    () => (isWorkspaceMode ? parseWorkspaceConfig(workspace?.workspace_config) : null),
    [isWorkspaceMode, workspace?.workspace_config]
  )

  // 工作目录基线：绑定工作流取工作流预设，未绑定动态继承全局系统设置
  const baselineEnabled = useMemo(() => {
    if (!isWorkspaceMode) return globalEnabled
    if (hasBoundWorkflow && parsedConfig?.status === 'ready') {
      return Boolean(
        parsedConfig.baseAIConfig.enableUnitRecognition ??
        DEFAULT_UNBOUND_AI_CONFIG.enableUnitRecognition
      )
    }
    return globalEnabled
  }, [isWorkspaceMode, hasBoundWorkflow, parsedConfig, globalEnabled])

  const baselinePrompt = useMemo(() => {
    if (!isWorkspaceMode) return globalPrompt
    if (hasBoundWorkflow && parsedConfig?.status === 'ready') {
      return (
        parsedConfig.baseAIConfig.unitRecognitionPrompt ??
        DEFAULT_UNBOUND_AI_CONFIG.unitRecognitionPrompt
      ).trim()
    }
    return globalPrompt
  }, [isWorkspaceMode, hasBoundWorkflow, parsedConfig, globalPrompt])

  const persistedEnabled = useMemo(() => {
    if (!isWorkspaceMode) return globalEnabled
    if (
      parsedConfig?.status === 'ready' &&
      parsedConfig.overrides?.enableUnitRecognition !== undefined
    ) {
      return Boolean(parsedConfig.overrides.enableUnitRecognition)
    }
    return baselineEnabled
  }, [isWorkspaceMode, parsedConfig, baselineEnabled, globalEnabled])

  const persistedPrompt = useMemo(() => {
    if (!isWorkspaceMode) return globalPrompt
    if (
      parsedConfig?.status === 'ready' &&
      parsedConfig.overrides?.unitRecognitionPrompt !== undefined
    ) {
      return parsedConfig.overrides.unitRecognitionPrompt
    }
    return baselinePrompt
  }, [isWorkspaceMode, parsedConfig, baselinePrompt, globalPrompt])

  const enableField = resolvedFields?.enableUnitRecognition
  const promptField = resolvedFields?.unitRecognitionPrompt

  const [isEnabled, setIsEnabled] = useState<boolean>(persistedEnabled)
  const [unitPrompt, setUnitPrompt] = useState<string>(persistedPrompt)
  const [savingPrompt, setSavingPrompt] = useState<boolean>(false)

  const lastSyncedEnabledRef = useRef<boolean>(persistedEnabled)
  const lastSyncedPromptRef = useRef<string>(persistedPrompt)
  const promptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<{ value: string; baseline: string } | null>(null)
  const promptReqSeqRef = useRef<number>(0)
  const switchReqSeqRef = useRef<number>(0)

  useEffect(() => {
    if (persistedEnabled !== lastSyncedEnabledRef.current) {
      lastSyncedEnabledRef.current = persistedEnabled
      setIsEnabled(persistedEnabled)
    }
  }, [persistedEnabled])

  useEffect(() => {
    if (persistedPrompt !== lastSyncedPromptRef.current) {
      lastSyncedPromptRef.current = persistedPrompt
      setUnitPrompt(persistedPrompt)
    }
  }, [persistedPrompt])

  const persistSwitch = useCallback(
    async (checked: boolean, baseline: boolean) => {
      if (!isWorkspaceMode) {
        const seq = switchReqSeqRef.current + 1
        switchReqSeqRef.current = seq
        try {
          await updateConfigValue('ENABLE_UNIT_RECOGNITION', checked)
          if (seq !== switchReqSeqRef.current) return
          lastSyncedEnabledRef.current = checked
          captureEvent('切换最小单元识别', { enabled: checked, scope: 'global' })
        } catch (err) {
          console.warn('[UnitRecognitionSettings] 保存全局最小单元开关失败:', err)
          if (seq === switchReqSeqRef.current) {
            setIsEnabled(lastSyncedEnabledRef.current)
            toast.error(t('保存最小单元识别开关失败'))
          }
        }
        return
      }
      if (workspace?.id == null) return

      const seq = switchReqSeqRef.current + 1
      switchReqSeqRef.current = seq
      const mutation =
        checked === baseline
          ? { restoreOverrideFields: ['enableUnitRecognition' as const] }
          : { overridePatch: { enableUnitRecognition: checked } }

      try {
        const res = await submitWorkspacePolicyMutation(workspace.id, mutation)
        const isLatest = seq === switchReqSeqRef.current
        if (!res.success) {
          console.warn('[UnitRecognitionSettings] 保存目录最小单元开关失败:', res.error)
          if (isLatest) {
            setIsEnabled(lastSyncedEnabledRef.current)
            toast.error(getMutationErrorText(res, t('保存最小单元识别开关失败')))
          }
          return
        }
        if (!isLatest) return
        lastSyncedEnabledRef.current = checked
        captureEvent('切换最小单元识别', {
          enabled: checked,
          scope: 'workspace',
          workspace_id: workspace.id,
          is_restored_default: checked === baseline
        })
        await onConfigSaved?.()
      } catch (err) {
        console.warn('[UnitRecognitionSettings] 保存目录最小单元开关异常:', err)
        if (seq === switchReqSeqRef.current) {
          setIsEnabled(lastSyncedEnabledRef.current)
          toast.error(t('保存最小单元识别开关失败'))
        }
      }
    },
    [isWorkspaceMode, workspace?.id, updateConfigValue, onConfigSaved, t]
  )

  const persistPrompt = useCallback(
    async (rawValue: string, baseline: string) => {
      const trimmed = rawValue.trim().slice(0, MAX_CUSTOM_PROMPT_LENGTH)
      const normalizedBaseline = baseline.trim()

      if (!isWorkspaceMode) {
        if (trimmed === lastSyncedPromptRef.current) return
        const seq = promptReqSeqRef.current + 1
        promptReqSeqRef.current = seq
        setSavingPrompt(true)
        try {
          await updateConfigValue('UNIT_RECOGNITION_PROMPT', trimmed)
          if (seq !== promptReqSeqRef.current) return
          lastSyncedPromptRef.current = trimmed
          captureEvent('更新自定义提示词', {
            prompt_type: 'UNIT_RECOGNITION_PROMPT',
            scope: 'global',
            content_length: trimmed.length
          })
        } catch (err) {
          console.warn('[UnitRecognitionSettings] 保存全局最小单元提示词失败:', err)
          if (seq === promptReqSeqRef.current) {
            toast.error(t('保存最小单元识别提示词失败'))
          }
        } finally {
          if (seq === promptReqSeqRef.current) {
            setSavingPrompt(false)
          }
        }
        return
      }
      if (workspace?.id == null) return

      const hasExistingOverride =
        parsedConfig?.status === 'ready' &&
        parsedConfig.overrides?.unitRecognitionPrompt !== undefined
      const shouldRestore = trimmed === normalizedBaseline
      if (
        trimmed === lastSyncedPromptRef.current.trim() &&
        (!shouldRestore || !hasExistingOverride)
      ) {
        return
      }

      const seq = promptReqSeqRef.current + 1
      promptReqSeqRef.current = seq
      const mutation = shouldRestore
        ? { restoreOverrideFields: ['unitRecognitionPrompt' as const] }
        : { overridePatch: { unitRecognitionPrompt: trimmed } }

      setSavingPrompt(true)
      try {
        const res = await submitWorkspacePolicyMutation(workspace.id, mutation)
        const isLatest = seq === promptReqSeqRef.current
        if (!res.success) {
          console.warn('[UnitRecognitionSettings] 保存目录最小单元提示词失败:', res.error)
          if (isLatest) {
            toast.error(getMutationErrorText(res, t('保存最小单元识别提示词失败')))
          }
          return
        }
        if (!isLatest) return
        lastSyncedPromptRef.current = trimmed
        captureEvent('更新自定义提示词', {
          prompt_type: 'unitRecognitionPrompt',
          scope: 'workspace',
          workspace_id: workspace.id,
          is_restored_default: trimmed === normalizedBaseline,
          content_length: trimmed.length
        })
        await onConfigSaved?.()
      } catch (err) {
        console.warn('[UnitRecognitionSettings] 保存目录最小单元提示词异常:', err)
        if (seq === promptReqSeqRef.current) {
          toast.error(t('保存最小单元识别提示词失败'))
        }
      } finally {
        if (seq === promptReqSeqRef.current) {
          setSavingPrompt(false)
        }
      }
    },
    [isWorkspaceMode, workspace?.id, parsedConfig, updateConfigValue, onConfigSaved, t]
  )

  const persistPromptRef = useRef(persistPrompt)
  persistPromptRef.current = persistPrompt

  const flushPendingPrompt = useCallback(() => {
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current)
      promptTimerRef.current = null
    }
    const pending = pendingDraftRef.current
    if (pending) {
      pendingDraftRef.current = null
      void persistPromptRef.current(pending.value, pending.baseline)
    }
  }, [])

  // 切出 Tab 时立即落盘未保存草稿
  useEffect(() => {
    if (!isActive) {
      flushPendingPrompt()
    }
  }, [isActive, flushPendingPrompt])

  // 组件卸载（关窗/切目录）时立即落盘未保存草稿
  useEffect(() => {
    return () => {
      flushPendingPrompt()
    }
  }, [flushPendingPrompt])

  const handleSwitchChange = (checked: boolean) => {
    if (isWorkspaceMode && !hasValidWorkspace) return
    setIsEnabled(checked)
    void persistSwitch(checked, baselineEnabled)
  }

  const handleRestoreSwitchDefault = () => {
    if (!isWorkspaceMode || !hasValidWorkspace) return
    setIsEnabled(baselineEnabled)
    void persistSwitch(baselineEnabled, baselineEnabled)
  }

  const handlePromptChange = (nextVal: string) => {
    if (isWorkspaceMode && !hasValidWorkspace) return
    const clamped = nextVal.slice(0, MAX_CUSTOM_PROMPT_LENGTH)
    setUnitPrompt(clamped)
    pendingDraftRef.current = { value: clamped, baseline: baselinePrompt }
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current)
      promptTimerRef.current = null
    }
    promptTimerRef.current = setTimeout(() => {
      promptTimerRef.current = null
      pendingDraftRef.current = null
      void persistPromptRef.current(clamped, baselinePrompt)
    }, 500)
  }

  const handlePromptBlur = () => {
    if (isWorkspaceMode && !hasValidWorkspace) return
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current)
      promptTimerRef.current = null
    }
    pendingDraftRef.current = null
    if (unitPrompt.trim() !== lastSyncedPromptRef.current.trim()) {
      void persistPrompt(unitPrompt, baselinePrompt)
    }
  }

  const handleClearPrompt = () => {
    if (isWorkspaceMode && !hasValidWorkspace) return
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current)
      promptTimerRef.current = null
    }
    pendingDraftRef.current = null
    setUnitPrompt('')
    void persistPrompt('', baselinePrompt)
  }

  const handleRestorePromptDefault = () => {
    if (!isWorkspaceMode || !hasValidWorkspace) return
    if (promptTimerRef.current) {
      clearTimeout(promptTimerRef.current)
      promptTimerRef.current = null
    }
    pendingDraftRef.current = null
    setUnitPrompt(baselinePrompt)
    void persistPrompt(baselinePrompt, baselinePrompt)
  }

  const handleJumpToGenerativeEngine = () => {
    if (onFixAction) {
      onFixAction('open_generative_engine')
    } else {
      openSettings(SettingsCategory.AI_ENGINE_CONFIG)
    }
  }

  const defaultPromptPlaceholder = useMemo(
    () =>
      t(
        '示例：作为整体单元的文件集合特征为：文件命名带数字后缀的文件集合，例如：1.txt, 2.txt, 3.txt'
      ),
    [t]
  )

  const isSwitchCustom =
    isWorkspaceMode && (enableField?.origin === 'user_custom' || isEnabled !== baselineEnabled)
  const isPromptCustom =
    isWorkspaceMode &&
    (promptField?.origin === 'user_custom' || unitPrompt.trim() !== baselinePrompt.trim())

  const renderOriginBadge = (isCustom: boolean) => {
    if (!isWorkspaceMode) return null
    if (isCustom) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-purple-500/10 px-2 py-0.5 text-[11px] font-medium text-purple-600 dark:text-purple-400">
          <UserCheck className="h-3 w-3 shrink-0" />
          {t('用户自定义')}
        </span>
      )
    }
    if (hasBoundWorkflow) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400">
          <Sparkles className="h-3 w-3 shrink-0" />
          {t('工作流默认')}
        </span>
      )
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        {t('沿用全局设置')}
      </span>
    )
  }

  const getPromptStatusText = (): string => {
    if (savingPrompt) return t('正在保存...')
    if (!unitPrompt.trim()) return t('留空则使用默认提示词模板')
    if (isWorkspaceMode) {
      if (isPromptCustom) return t('已配置当前目录自定义提示词')
      return hasBoundWorkflow ? t('当前沿用工作流默认提示词') : t('当前沿用全局默认提示词')
    }
    return t('已配置全局默认提示词')
  }

  const renderPromptLockBadge = () => {
    if (!isEnabled) {
      return (
        <span className="text-[11px] text-amber-600 dark:text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full font-medium">
          {t('需开启上方开关方可生效')}
        </span>
      )
    }
    if (!isAdvancedAiEnabled) {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full">
          <Lock className="h-3 w-3" />
          {t('需开启生成式引擎')}
        </span>
      )
    }
    return null
  }

  const renderPromptFooterStatus = () => {
    if (!isEnabled) {
      return (
        <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
          <Lock className="h-3 w-3" />
          {t('上方开关未开启，提示词暂不生效')}
        </span>
      )
    }
    if (!isAdvancedAiEnabled) {
      return (
        <span className="text-[11px] text-amber-600 dark:text-amber-400 flex items-center gap-1 font-medium">
          <Lock className="h-3 w-3" />
          {t('生成式引擎未开启，提示词暂不生效')}
        </span>
      )
    }
    return <span className="text-[11px] italic">{getPromptStatusText()}</span>
  }

  const controlsDisabled = isWorkspaceMode && !hasValidWorkspace

  return (
    <div ref={containerRef} className="p-6 space-y-6">
      <div>
        <h3 className="text-lg font-semibold mb-2">{t('最小单元识别')}</h3>
        <p className="text-sm text-muted-foreground">
          {isWorkspaceMode
            ? t('按当前工作目录独立控制最小单元识别开关与提示词，可覆盖工作流默认与全局设置')
            : t(
                '配置未绑定工作流目录的默认最小单元识别开关与提示词，已绑定工作流的目录默认沿用工作流预设，均可按需单独覆盖'
              )}
        </p>
      </div>

      {/* 最小单元识别开关卡片 */}
      <Card data-audit-field="enableUnitRecognition" className="p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-start gap-2.5 flex-1 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary mt-0.5">
              <GitFork className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <Label
                  htmlFor="unit-recognition-switch"
                  className="text-base font-semibold leading-none cursor-pointer"
                >
                  {t('启用最小单元识别')}
                </Label>
                <HelpTooltip
                  content={t(
                    '以下类别强制识别，无需开启：系统目录、软件安装目录、工程项目、游戏包、AI数据集/模型、缓存与LFS、虚拟环境'
                  )}
                />
                {renderOriginBadge(isSwitchCustom)}
              </div>
              <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                {t('启用后，识别为最小单元的目录，跳过文件逐一分析')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isSwitchCustom && (
              <Button
                variant="ghost"
                size="sm"
                disabled={controlsDisabled}
                className="h-7 text-xs text-purple-600 dark:text-purple-400 hover:text-purple-700 gap-1"
                onClick={handleRestoreSwitchDefault}
              >
                <RotateCcw className="h-3 w-3" />
                {hasBoundWorkflow ? t('恢复工作流默认') : t('恢复全局默认')}
              </Button>
            )}
            <Switch
              id="unit-recognition-switch"
              disabled={controlsDisabled}
              checked={isEnabled}
              onCheckedChange={handleSwitchChange}
            />
          </div>
        </div>

        {/* 最小单元详细说明 */}
        <div className="text-xs text-muted-foreground bg-muted/30 border border-border/50 rounded-lg p-3 space-y-2">
          <ul className="list-disc list-inside space-y-1">
            <li>{t('系列文件：连续编号的文档或图片（如 01.jpg, 02.jpg, 03.jpg）')}</li>
            <li>{t('音频专辑：同一专辑的音轨文件集合（如 .flac, .mp3）')}</li>
          </ul>
          <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
            {t('提示：关闭后所有文件将独立分析，适用于需对每个文件单独生成描述和标签的场景')}
          </p>
        </div>
      </Card>

      {/* 最小单元识别提示词卡片（search_free 仅保留启用开关，隐藏自定义提示词） */}
      {getEditionPolicy().hasCapability('advanced_ai_prompts') && (
        <Card
          data-audit-field="unitRecognitionPrompt"
          className={`p-5 space-y-3 transition-opacity ${!isAdvancedAiEnabled || !isEnabled ? 'opacity-80 bg-muted/10' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <Label htmlFor="unit-prompt" className="text-sm font-semibold">
                  {t('最小单元识别提示词')}
                </Label>
                {renderOriginBadge(isPromptCustom)}
                {renderPromptLockBadge()}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('定义什么样的文件集合应被视作一个整体单元，微调模型的识别判断')}
              </p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {isPromptCustom && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={controlsDisabled}
                  className="h-7 text-xs text-purple-600 dark:text-purple-400 hover:text-purple-700 gap-1"
                  onClick={handleRestorePromptDefault}
                >
                  <RotateCcw className="h-3 w-3" />
                  {hasBoundWorkflow ? t('恢复工作流默认') : t('恢复全局默认')}
                </Button>
              )}
              {unitPrompt && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={controlsDisabled}
                  className="h-7 text-xs text-muted-foreground hover:text-foreground gap-1"
                  onClick={handleClearPrompt}
                >
                  {t('清空')}
                </Button>
              )}
            </div>
          </div>

          {/* 未开启生成式引擎时呈现锁定说明与直达按钮 */}
          {!isAdvancedAiEnabled && (
            <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] dark:bg-amber-500/[0.12] flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300 min-w-0">
                <Lock className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {t('自定义最小单元提示词依赖生成式引擎的语言模型理解能力，当前未开启。')}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs shrink-0 border-amber-500/30 text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
                onClick={handleJumpToGenerativeEngine}
              >
                {t('前往开启生成式引擎')}
              </Button>
            </div>
          )}

          <Textarea
            id="unit-prompt"
            disabled={controlsDisabled}
            placeholder={defaultPromptPlaceholder}
            value={unitPrompt}
            onChange={e => handlePromptChange(e.target.value)}
            onBlur={handlePromptBlur}
            rows={4}
            className="font-mono text-xs"
            maxLength={MAX_CUSTOM_PROMPT_LENGTH}
          />
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            {renderPromptFooterStatus()}
            <span
              className={
                unitPrompt.length >= MAX_CUSTOM_PROMPT_LENGTH ? 'text-destructive font-medium' : ''
              }
            >
              {unitPrompt.length} / {MAX_CUSTOM_PROMPT_LENGTH} {t('字符')}
            </span>
          </div>
        </Card>
      )}

      {/* 底部说明 */}
      <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-blue-500" />
        <p>
          {t(
            '作为最小单元识别的目录将被整体作为一个文件处理，避免产生过多碎片分析结果；编辑后将自动保存。'
          )}
        </p>
      </div>
    </div>
  )
}

export default UnitRecognitionSettings
