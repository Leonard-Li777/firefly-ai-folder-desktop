import React, { useEffect, useRef, useState } from 'react'
import {
  SettingsCategory,
  type ConfigInheritMode,
  type DirectoryContextAnalysis
} from '@firefly/types'
import {
  isPathEqual,
  isSubPath,
  shouldAutoOpenPolicyImportModal,
  validateNamingTemplateField
} from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../../../lib/utils'
import {
  localizeNamingTemplateSlots,
  resolveNamingTemplateAliases,
  restoreNamingTemplateTagCodes
} from '../../../../lib/localize-naming-template'
import { Button } from '../../../ui/button'
import { Input } from '../../../ui/input'
import { Textarea } from '../../../ui/textarea'
import { Badge } from '../../../ui/badge'
import { toast } from '../../../common/Toast'
import { PersistentTooltip } from '../../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../../constants/onboarding-badges'
import { useLlmGatewaySnapshot } from '../../../../hooks/useLlmGatewaySnapshot'
import { useConfigStore } from '../../../../stores/config-store'
import { useSettingsStore } from '../../../../stores/settings-store'

export interface DirectoryPolicyEditorSectionProps {
  dirPath: string
  contextAnalysis?: DirectoryContextAnalysis | null
  isRootDirectory?: boolean
  isLightweightModel?: boolean
  /** 生成式 AI 引擎是否已开启可用（未传时自动对齐网关快照与配置） */
  isGenerativeAiEnabled?: boolean
  onSaved?: () => void
  onOpenImportModal: (initialText?: string) => void
}

export const DirectoryPolicyEditorSection: React.FC<DirectoryPolicyEditorSectionProps> = ({
  dirPath,
  contextAnalysis,
  isRootDirectory = false,
  isLightweightModel = false,
  isGenerativeAiEnabled,
  onSaved,
  onOpenImportModal
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const { snapshot: llmSnapshot } = useLlmGatewaySnapshot()
  const rawAiServiceMode = useConfigStore(s => (s.config as any)?.AI_SERVICE_MODE)
  const openSettings = useSettingsStore(s => s.openSettings)
  // 用户在全局设置中明确关闭生成式引擎（与 effectiveIsGenerativeAiEnabled 共用同一份网关快照，避免状态撕裂）
  const isGenerativeAiExplicitlyDisabled =
    llmSnapshot !== null
      ? llmSnapshot.desiredMode === 'disabled'
      : rawAiServiceMode === 'disabled' || rawAiServiceMode === 'none'
  const effectiveIsGenerativeAiEnabled =
    isGenerativeAiEnabled ??
    (llmSnapshot !== null
      ? llmSnapshot.effectiveMode !== 'disabled'
      : rawAiServiceMode !== 'disabled' && rawAiServiceMode !== 'none')
  const aliasMapRef = useRef<Record<string, string>>({})
  // 将受控 code（如 {TAG:builtin.file_type}）按当前语言 tag_aliases 映射为本地化维度名，并剥离末尾扩展名占位符
  const localizeTemplateSlots = (raw: string, aliasMap?: Record<string, string>): string =>
    localizeNamingTemplateSlots(raw, {
      stripExtension: true,
      aliasMap: aliasMap ?? aliasMapRef.current
    })
  const [effectiveConfig, setEffectiveConfig] = useState<DirectoryContextAnalysis | null>(
    contextAnalysis ?? null
  )
  const [editingPattern, setEditingPattern] = useState(false)
  const editingPatternRef = useRef(false)
  editingPatternRef.current = editingPattern
  const [patternDraft, setPatternDraft] = useState('')
  const [templateDraft, setTemplateDraft] = useState('')
  const [strategyDraft, setStrategyDraft] = useState('')
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [eligibleCount, setEligibleCount] = useState<number | null>(null)
  const [applyingBatch, setApplyingBatch] = useState(false)

  useEffect(() => {
    let cancelled = false
    let reqSeq = 0
    const syncEffective = async (options?: { preserveDrafts?: boolean }) => {
      const seq = ++reqSeq
      try {
        const api = window.electronAPI as any
        if (api?.getEffectiveDirectoryConfig) {
          const eff = await api.getEffectiveDirectoryConfig(dirPath)
          if (!cancelled && seq === reqSeq) {
            const next = eff || contextAnalysis || null
            setEffectiveConfig(next)
            if (!options?.preserveDrafts) {
              const rawTpl = next?.namingTemplate || ''
              const aliases = await resolveNamingTemplateAliases([rawTpl], activeLanguage)
              if (cancelled || seq !== reqSeq) return
              aliasMapRef.current = aliases
              setPatternDraft(next?.namingPattern || '')
              setTemplateDraft(localizeTemplateSlots(rawTpl, aliasMapRef.current))
              setStrategyDraft(next?.analysisStrategy || '')
            }
            return
          }
          if (cancelled || seq !== reqSeq) return
        }
      } catch (err) {
        console.warn('[DirectoryPolicyEditorSection] 读取有效目录配置失败，回退本地快照:', err)
      }
      if (!cancelled && seq === reqSeq) {
        setEffectiveConfig(contextAnalysis ?? null)
        if (!options?.preserveDrafts) {
          const rawTpl = contextAnalysis?.namingTemplate || ''
          const aliases = await resolveNamingTemplateAliases([rawTpl], activeLanguage)
          if (cancelled || seq !== reqSeq) return
          aliasMapRef.current = aliases
          setPatternDraft(contextAnalysis?.namingPattern || '')
          setTemplateDraft(localizeTemplateSlots(rawTpl, aliasMapRef.current))
          setStrategyDraft(contextAnalysis?.analysisStrategy || '')
        }
      }
    }
    syncEffective()
    const api = window.electronAPI as any
    let unsubscribeContext: (() => void) | undefined
    if (api?.onDirectoryContextUpdated && dirPath) {
      unsubscribeContext = api.onDirectoryContextUpdated((payload: { directoryPath?: string }) => {
        const updatedDir = payload?.directoryPath
        if (!updatedDir) return
        if (isPathEqual(updatedDir, dirPath) || isSubPath(updatedDir, dirPath)) {
          void syncEffective({ preserveDrafts: editingPatternRef.current })
        }
      })
    }
    return () => {
      cancelled = true
      try {
        unsubscribeContext?.()
      } catch (err) {
        console.warn('[DirectoryPolicyEditorSection] 退订目录上下文更新事件失败:', err)
      }
    }
  }, [dirPath, contextAnalysis, activeLanguage])

  const refreshEligibleCount = async () => {
    try {
      const api = window.electronAPI as any
      if (api?.countDirectoryNamingTemplateTargets) {
        const cnt = await api.countDirectoryNamingTemplateTargets(dirPath)
        setEligibleCount(typeof cnt === 'number' ? cnt : 0)
      }
    } catch {
      setEligibleCount(null)
    }
  }

  const handleSaveField = async (
    updates: {
      namingPattern?: string
      namingTemplate?: string
      analysisStrategy?: string
      inheritMode?: {
        namingPattern?: ConfigInheritMode
        namingTemplate?: ConfigInheritMode
        analysisStrategy?: ConfigInheritMode
      }
    },
    options?: { checkTemplateBatch?: boolean }
  ) => {
    let payload = updates
    if (updates.namingTemplate !== undefined && updates.namingTemplate.trim()) {
      const restoredTemplate = restoreNamingTemplateTagCodes(
        updates.namingTemplate,
        aliasMapRef.current
      )
      const check = validateNamingTemplateField(restoredTemplate)
      if (!check.valid && check.errorCode !== 'TEMPLATE_UNKNOWN_TAG_DIMENSION') {
        const errMsg = t('附加属性模板格式无效，必须包含核心文件名占位符且不含非法字符')
        setTemplateError(errMsg)
        toast.error(errMsg)
        return
      }
      // 若仅命中 TEMPLATE_UNKNOWN_TAG_DIMENSION，交由主进程查询 tag_aliases DB 做多语言译名反查与严格校验
      payload = { ...updates, namingTemplate: check.valid ? check.value : restoredTemplate }
    }
    setTemplateError(null)
    setSaving(true)
    try {
      await window.electronAPI?.updateDirectoryContextAnalysis?.(dirPath, payload)
      if (payload.namingTemplate !== undefined) {
        const aliases = await resolveNamingTemplateAliases([payload.namingTemplate], activeLanguage)
        aliasMapRef.current = { ...aliasMapRef.current, ...aliases }
        setTemplateDraft(localizeTemplateSlots(payload.namingTemplate, aliasMapRef.current))
      }
      toast.success(t('目录规则已保存'))
      if (options?.checkTemplateBatch) await refreshEligibleCount()
      onSaved?.()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '')
      if (msg.includes('TEMPLATE_UNKNOWN_TAG_DIMENSION')) {
        const errMsg = t('附加属性模板中的维度标签未匹配到系统受控编码，请检查后重试')
        setTemplateError(errMsg)
        toast.error(errMsg)
      } else {
        toast.error(t('保存目录规则失败'))
      }
    } finally {
      setSaving(false)
    }
  }

  const handleApplyBatchTemplate = async () => {
    setApplyingBatch(true)
    try {
      const res = await window.electronAPI?.applyDirectoryNamingTemplateToFiles?.(dirPath)
      toast.success(
        t('已更新 {count} 个文件的智能名（已保留你手动改过的名字）', {
          count: res?.updatedCount ?? 0
        })
      )
      setEligibleCount(null)
      onSaved?.()
    } catch {
      toast.error(t('批量应用附加属性模板失败'))
    } finally {
      setApplyingBatch(false)
    }
  }

  const renderInheritSelector = (
    field: 'namingPattern' | 'namingTemplate' | 'analysisStrategy'
  ) => {
    const mode: ConfigInheritMode =
      effectiveConfig?.inheritMode?.[field] || (isRootDirectory ? 'broadcast' : 'inherit')
    const inheritedFrom = effectiveConfig?.inheritedFrom?.[field]

    return (
      <div className="flex items-center gap-1 min-w-0 shrink-0">
        {inheritedFrom && mode === 'inherit' && (
          <Badge
            variant="secondary"
            className="text-[10px] font-normal px-1.5 py-0 h-5 max-w-[72px] truncate shrink-0"
            title={inheritedFrom}
          >
            {t('继承自上级')}
          </Badge>
        )}
        <select
          aria-label={t('生效范围')}
          title={
            mode === 'inherit'
              ? t('继承上级')
              : mode === 'current_only'
                ? t('仅当前目录')
                : t('应用到子目录')
          }
          value={mode}
          onChange={e =>
            handleSaveField({
              inheritMode: { [field]: e.target.value as ConfigInheritMode }
            })
          }
          className="h-6 max-w-[116px] text-[11px] rounded-md border border-border/60 bg-background/90 px-1.5 text-muted-foreground hover:border-primary/40 focus:outline-none focus:ring-1 focus:ring-primary/40 transition-colors cursor-pointer truncate"
        >
          {!isRootDirectory && <option value="inherit">{t('继承上级')}</option>}
          <option value="current_only">{t('仅当前目录')}</option>
          <option value="broadcast">{t('应用到子目录')}</option>
        </select>
      </div>
    )
  }

  return (
    <div
      data-testid="directory-policy-editor"
      className="bg-muted/20 rounded-xl p-3 border border-border/50 space-y-3.5 text-xs min-w-0 overflow-hidden"
    >
      {/* 头部标题 + AI帮你填写入口及系统持久提示气泡 */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span
          className="font-semibold text-foreground flex items-center gap-1.5 min-w-0 flex-1"
          title={t('目录分析规则')}
        >
          <MaterialIcon icon="tune" className="text-sm text-primary shrink-0" />
          <span className="truncate">{t('目录分析规则')}</span>
        </span>
        <PersistentTooltip
          mode="badge"
          id={ONBOARDING_BADGES.REAL_DIR_AI_FILL.id}
          step={ONBOARDING_BADGES.REAL_DIR_AI_FILL.step}
          position={ONBOARDING_BADGES.REAL_DIR_AI_FILL.position}
          triggerClassName="shrink-0"
          visible={Boolean(dirPath)}
        >
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="open-policy-import-btn"
            onClick={() => onOpenImportModal()}
            className="h-6 px-2 text-[11px] gap-1 bg-primary/10 text-primary hover:bg-primary/20 border-0 shrink-0 whitespace-nowrap"
          >
            <MaterialIcon icon="auto_awesome" className="text-xs shrink-0" />
            {t('AI帮你填写')}
          </Button>
        </PersistentTooltip>
      </div>

      {/* 生成式引擎未开启提示（仅在未明确关闭时显示；用户明确关闭后不再打扰） */}
      {!effectiveIsGenerativeAiEnabled && !isGenerativeAiExplicitlyDisabled && (
        <div
          data-testid="generative-ai-disabled-hint"
          className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 text-[11px] leading-relaxed flex items-start justify-between gap-2"
        >
          <span className="flex items-start gap-1.5 min-w-0">
            <MaterialIcon icon="lock" className="text-xs shrink-0 mt-0.5" />
            <span>{t('有两项配置需要开启生成式引擎。')}</span>
          </span>
          <button
            type="button"
            data-testid="directory-policy-enable-ai-btn"
            onClick={() => openSettings(SettingsCategory.AI_ENGINE_CONFIG)}
            className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80 cursor-pointer"
          >
            {t('去开启')}
          </button>
        </div>
      )}

      {/* 轻量模型大白话提示 */}
      {effectiveIsGenerativeAiEnabled && isLightweightModel && (
        <div
          data-testid="lightweight-model-hint"
          className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 text-[11px] leading-relaxed"
        >
          {t('当前模型较轻量，命名格式可能不生效，附加属性模板仍有效。')}
        </div>
      )}

      {/* 1. 智能文件名格式（明确关闭生成式引擎时隐藏，减少属性面板干扰） */}
      {!isGenerativeAiExplicitlyDisabled && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">
              <span
                className="text-muted-foreground font-medium truncate"
                title={t('智能文件名格式')}
              >
                {t('智能文件名格式')}
              </span>
              {!effectiveIsGenerativeAiEnabled && (
                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded-full shrink-0">
                  <MaterialIcon icon="lock" className="text-[11px]" />
                  {t('需开启生成式引擎')}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {renderInheritSelector('namingPattern')}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                title={t('编辑智能文件名格式')}
                onClick={() => setEditingPattern(v => !v)}
                className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
              >
                <MaterialIcon icon={editingPattern ? 'close' : 'edit'} className="text-sm" />
              </Button>
            </div>
          </div>

          {editingPattern ? (
            <div className="space-y-2 pt-0.5">
              <Input
                data-testid="naming-pattern-input"
                type="text"
                value={patternDraft}
                onChange={e => setPatternDraft(e.target.value)}
                onPaste={e => {
                  const pasted = e.clipboardData.getData('text')
                  if (shouldAutoOpenPolicyImportModal(pasted)) {
                    e.preventDefault()
                    onOpenImportModal(pasted)
                  }
                }}
                placeholder={t('例如：[项目]主体_内容描述')}
                className="h-8 text-xs bg-background"
              />
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <button
                  type="button"
                  onClick={() => onOpenImportModal()}
                  className="text-[11px] text-primary hover:underline inline-flex items-center gap-1"
                >
                  <MaterialIcon icon="auto_awesome" className="text-xs" />
                  {t('让外部助手帮生成格式')}
                </button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={async () => {
                    await handleSaveField({ namingPattern: patternDraft })
                    setEditingPattern(false)
                  }}
                  className="h-7 px-3 text-[11px]"
                >
                  {t('保存')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-foreground/90 bg-background/70 rounded-lg px-2.5 py-2 border border-border/40 break-all">
              {effectiveConfig?.namingPattern || (
                <span className="text-muted-foreground/70">{t('未设置（使用默认智能命名）')}</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* 2. 附加属性模板 */}
      <div
        className={
          isGenerativeAiExplicitlyDisabled
            ? 'space-y-1.5'
            : 'space-y-1.5 pt-2.5 border-t border-border/40'
        }
      >
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            className="text-muted-foreground font-medium truncate min-w-0 flex-1"
            title={t('附加属性模板')}
          >
            {t('附加属性模板')}
          </span>
          {renderInheritSelector('namingTemplate')}
        </div>
        <div className="flex gap-1.5">
          <Input
            data-testid="naming-template-input"
            type="text"
            value={templateDraft}
            onChange={e => {
              setTemplateDraft(e.target.value)
              setTemplateError(null)
            }}
            placeholder={t('例如：{MOD:YYYY-MM}_{SMART_NAME}')}
            className="flex-1 h-8 text-xs font-mono bg-background"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={saving}
            onClick={() =>
              handleSaveField({ namingTemplate: templateDraft }, { checkTemplateBatch: true })
            }
            className="h-8 px-3 text-[11px] shrink-0"
          >
            {t('保存')}
          </Button>
        </div>
        {templateError && <div className="text-[11px] text-destructive">{templateError}</div>}

        {eligibleCount !== null && eligibleCount > 0 && (
          <div
            data-testid="batch-apply-template-bar"
            className="p-2.5 rounded-xl bg-primary/5 border border-primary/20 space-y-2 text-[11px]"
          >
            <div className="text-foreground/90 leading-relaxed">
              {t(
                '可立即应用到已有 {count} 个文件（保留你手动改过的名字；后续移除模板可基于原核心名恢复）。',
                {
                  count: eligibleCount
                }
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={applyingBatch}
                onClick={handleApplyBatchTemplate}
                className="h-7 px-2.5 text-[11px]"
              >
                {applyingBatch ? t('正在应用…') : t('立即应用到已有文件')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEligibleCount(null)}
                className="h-7 px-2 text-[11px] text-muted-foreground"
              >
                {t('暂不应用')}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 3. 分析重点（多行控件；明确关闭生成式引擎时隐藏） */}
      {!isGenerativeAiExplicitlyDisabled && (
        <div className="space-y-1.5 pt-2.5 border-t border-border/40">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">
              <span className="text-muted-foreground font-medium truncate" title={t('分析重点')}>
                {t('分析重点')}
              </span>
              {!effectiveIsGenerativeAiEnabled && (
                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded-full shrink-0">
                  <MaterialIcon icon="lock" className="text-[11px]" />
                  {t('需开启生成式引擎')}
                </span>
              )}
            </div>
            {renderInheritSelector('analysisStrategy')}
          </div>
          <Textarea
            data-testid="analysis-strategy-input"
            value={strategyDraft}
            onChange={e => setStrategyDraft(e.target.value)}
            rows={3}
            maxLength={200}
            placeholder={t(
              '告诉助手分析此类文件时重点关注什么，例如：优先识别项目名、签约方与文档阶段'
            )}
            className="text-xs leading-relaxed bg-background resize-y min-h-[72px]"
          />
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-muted-foreground/70">
              {Array.from(strategyDraft).length} / 200
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => handleSaveField({ analysisStrategy: strategyDraft })}
              className="h-7 px-3 text-[11px]"
            >
              {t('保存')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
