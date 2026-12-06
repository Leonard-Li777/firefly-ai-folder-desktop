import React, { useEffect, useState } from 'react'
import type { ConfigInheritMode, DirectoryContextAnalysis } from '@firefly/types'
import { shouldAutoOpenPolicyImportModal, validateNamingTemplateField } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../../../lib/utils'
import { toast } from '../../../common/Toast'

export interface DirectoryPolicyEditorSectionProps {
  dirPath: string
  contextAnalysis?: DirectoryContextAnalysis | null
  isRootDirectory?: boolean
  isLightweightModel?: boolean
  onSaved?: () => void
  onOpenImportModal: (initialText?: string) => void
}

export const DirectoryPolicyEditorSection: React.FC<DirectoryPolicyEditorSectionProps> = ({
  dirPath,
  contextAnalysis,
  isRootDirectory = false,
  isLightweightModel = false,
  onSaved,
  onOpenImportModal
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const [effectiveConfig, setEffectiveConfig] = useState<DirectoryContextAnalysis | null>(
    contextAnalysis ?? null
  )
  const [editingPattern, setEditingPattern] = useState(false)
  const [patternDraft, setPatternDraft] = useState('')
  const [templateDraft, setTemplateDraft] = useState('')
  const [strategyDraft, setStrategyDraft] = useState('')
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [eligibleCount, setEligibleCount] = useState<number | null>(null)
  const [applyingBatch, setApplyingBatch] = useState(false)

  // 未入库子目录（contextAnalysis === null）下直接通过 getEffectiveDirectoryConfig 回显祖先继承态
  useEffect(() => {
    let cancelled = false
    const syncEffective = async () => {
      try {
        const api = window.electronAPI as any
        if (api?.getEffectiveDirectoryConfig) {
          const eff = await api.getEffectiveDirectoryConfig(dirPath)
          if (!cancelled) {
            const next = eff || contextAnalysis || null
            setEffectiveConfig(next)
            setPatternDraft(next?.namingPattern || '')
            setTemplateDraft(next?.namingTemplate || '')
            setStrategyDraft(next?.analysisStrategy || '')
            return
          }
        }
      } catch {
        // 回退传入的 contextAnalysis
      }
      if (!cancelled) {
        setEffectiveConfig(contextAnalysis ?? null)
        setPatternDraft(contextAnalysis?.namingPattern || '')
        setTemplateDraft(contextAnalysis?.namingTemplate || '')
        setStrategyDraft(contextAnalysis?.analysisStrategy || '')
      }
    }
    syncEffective()
    return () => {
      cancelled = true
    }
  }, [dirPath, contextAnalysis])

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
    if (updates.namingTemplate !== undefined && updates.namingTemplate.trim()) {
      const check = validateNamingTemplateField(updates.namingTemplate)
      if (!check.valid) {
        setTemplateError(t('附加属性模板格式无效，必须包含核心文件名占位符且不含非法字符'))
        return
      }
    }
    setTemplateError(null)
    setSaving(true)
    try {
      await window.electronAPI?.updateDirectoryContextAnalysis?.(dirPath, updates)
      toast.success(t('目录规则已保存'))
      if (options?.checkTemplateBatch) {
        await refreshEligibleCount()
      }
      onSaved?.()
    } catch {
      toast.error(t('保存目录规则失败'))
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
      <div className="flex items-center gap-1.5 shrink-0">
        {inheritedFrom && mode === 'inherit' && (
          <span
            className="text-[10px] text-muted-foreground truncate max-w-[90px]"
            title={inheritedFrom}
          >
            {t('继承自上级')}
          </span>
        )}
        <select
          aria-label={t('生效范围')}
          value={mode}
          onChange={e =>
            handleSaveField({
              inheritMode: { [field]: e.target.value as ConfigInheritMode }
            })
          }
          className="text-[10px] rounded border border-border/60 bg-background px-1.5 py-0.5 text-muted-foreground max-w-[110px]"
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
      className="bg-muted/30 rounded-xl p-3 border border-border/50 space-y-3 text-xs"
    >
      {/* 头部标题 + AI 定制规则统一入口 */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span
          className="font-semibold text-foreground flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden"
          title={t('目录分析规则')}
        >
          <MaterialIcon icon="tune" className="text-sm text-primary shrink-0" />
          <span className="truncate min-w-0 i18n-truncate">{t('目录分析规则')}</span>
        </span>
        <button
          type="button"
          data-testid="open-policy-import-btn"
          onClick={() => onOpenImportModal()}
          className="text-[11px] px-2 py-0.5 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 inline-flex items-center gap-1 shrink-0 whitespace-nowrap i18n-expand-fit"
        >
          <MaterialIcon icon="auto_awesome" className="text-xs shrink-0" />
          {t('AI 定制目录规则')}
        </button>
      </div>

      {/* 轻量模型大白话提示 */}
      {isLightweightModel && (
        <div
          data-testid="lightweight-model-hint"
          className="p-2 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px]"
        >
          {t('当前模型较轻量，命名格式可能不生效，附加属性模板仍有效。')}
        </div>
      )}

      {/* 1. 智能文件名格式 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            className="text-muted-foreground font-medium truncate min-w-0 flex-1 i18n-truncate"
            title={t('智能文件名格式')}
          >
            {t('智能文件名格式')}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            {renderInheritSelector('namingPattern')}
            <button
              type="button"
              title={t('编辑智能文件名格式')}
              onClick={() => setEditingPattern(v => !v)}
              className="min-w-0 p-1 rounded inline-flex items-center justify-center shrink-0 text-muted-foreground hover:text-foreground"
            >
              <MaterialIcon icon={editingPattern ? 'close' : 'edit'} className="text-sm" />
            </button>
          </div>
        </div>

        {editingPattern ? (
          <div className="space-y-1.5">
            <input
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
              className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs"
            />
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => onOpenImportModal()}
                className="text-[11px] text-primary hover:underline"
              >
                {t('让外部助手帮生成格式')}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  await handleSaveField({ namingPattern: patternDraft })
                  setEditingPattern(false)
                }}
                className="px-2.5 py-1 rounded bg-primary text-primary-foreground text-[11px]"
              >
                {t('保存')}
              </button>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-foreground/90 bg-background/60 rounded-lg px-2 py-1.5 border border-border/40">
            {effectiveConfig?.namingPattern || t('未设置（使用默认智能命名）')}
          </div>
        )}
      </div>

      {/* 2. 附加属性模板 */}
      <div className="space-y-1.5 pt-2 border-t border-border/40">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            className="text-muted-foreground font-medium truncate min-w-0 flex-1 i18n-truncate"
            title={t('附加属性模板')}
          >
            {t('附加属性模板')}
          </span>
          {renderInheritSelector('namingTemplate')}
        </div>
        <div className="flex gap-1.5">
          <input
            data-testid="naming-template-input"
            type="text"
            value={templateDraft}
            onChange={e => {
              setTemplateDraft(e.target.value)
              setTemplateError(null)
            }}
            placeholder={t('例如：{MOD:YYYY-MM}_{SMART_NAME}')}
            className="flex-1 rounded-lg border border-border bg-background px-2 py-1 text-xs font-mono"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() =>
              handleSaveField({ namingTemplate: templateDraft }, { checkTemplateBatch: true })
            }
            className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 text-[11px] shrink-0"
          >
            {t('保存')}
          </button>
        </div>
        {templateError && <div className="text-[11px] text-destructive">{templateError}</div>}

        {/* 保存模板后的安全批量应用操作条（明示保留手改名 & 恢复说明） */}
        {eligibleCount !== null && eligibleCount > 0 && (
          <div
            data-testid="batch-apply-template-bar"
            className="p-2 rounded-lg bg-primary/5 border border-primary/20 space-y-1.5 text-[11px]"
          >
            <div className="text-foreground/90">
              {t(
                '可立即应用到已有 {count} 个文件（保留你手动改过的名字；后续移除模板可基于原核心名恢复）。',
                {
                  count: eligibleCount
                }
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={applyingBatch}
                onClick={handleApplyBatchTemplate}
                className="px-2.5 py-1 rounded bg-primary text-primary-foreground min-w-0 i18n-expand-fit"
              >
                {applyingBatch ? t('正在应用…') : t('立即应用到已有文件')}
              </button>
              <button
                type="button"
                onClick={() => setEligibleCount(null)}
                className="text-muted-foreground hover:text-foreground min-w-0 i18n-expand-fit"
              >
                {t('暂不应用')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 3. 分析重点 */}
      <div className="space-y-1.5 pt-2 border-t border-border/40">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span
            className="text-muted-foreground font-medium truncate min-w-0 flex-1 i18n-truncate"
            title={t('分析重点')}
          >
            {t('分析重点')}
          </span>
          {renderInheritSelector('analysisStrategy')}
        </div>
        <div className="flex gap-1.5">
          <input
            data-testid="analysis-strategy-input"
            type="text"
            value={strategyDraft}
            onChange={e => setStrategyDraft(e.target.value)}
            placeholder={t('告诉助手分析此类文件时重点关注什么')}
            className="flex-1 rounded-lg border border-border bg-background px-2 py-1 text-xs"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSaveField({ analysisStrategy: strategyDraft })}
            className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 text-[11px] shrink-0"
          >
            {t('保存')}
          </button>
        </div>
      </div>
    </div>
  )
}
