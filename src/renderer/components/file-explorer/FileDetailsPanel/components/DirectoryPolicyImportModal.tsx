import React, { useEffect, useMemo, useRef, useState } from 'react'
import type {
  DirectoryPolicyFieldErrorCode,
  DirectoryPolicyParseResult,
  DirectoryPolicyRulePack,
  DirectoryProfileView
} from '@firefly/types'
import {
  buildDirectoryPolicyExternalPrompt,
  parseAndValidateDirectoryPolicyPack
} from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../../../lib/utils'
import { openExternalLink } from '../../../../lib/external-link'
import { useSettingsStore } from '../../../../stores/settings-store'
import { toast } from '../../../common/Toast'

export interface DirectoryPolicyImportModalProps {
  open: boolean
  dirPath: string
  profileView?: DirectoryProfileView
  /** 外部直接传入的初始文本（如在输入框粘贴规则文本自动唤起） */
  initialRawText?: string
  /** 仅依赖 DirectoryPolicyRulePack 形状的外部直接导入（面向 v1.7 通道 C 零改造复用） */
  initialPack?: DirectoryPolicyRulePack
  sampleFileNames?: string[]
  onClose: () => void
  onApply: (selectedPack: DirectoryPolicyRulePack) => Promise<void>
}

function renderLocalSamplePreview(
  template: string,
  sampleCoreName: string,
  labels: { author: string; tag: string; meta: string },
  ext = 'pdf'
): { name: string; tooLong: boolean } {
  const now = new Date()
  const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const rendered = template
    .replace(/\{SMART_NAME\}/g, sampleCoreName)
    .replace(/\{ORIG_NAME\}/g, sampleCoreName)
    .replace(/\{EXT\}/g, ext)
    .replace(/\{MOD:[^}]+\}/g, ymd)
    .replace(/\{CRE:[^}]+\}/g, ymd)
    .replace(/\{SEQ(?::\d+)?\}/g, '001')
    .replace(/\{SIZE\}/g, '1.2MB')
    .replace(/\{AUTHOR\}/g, labels.author)
    .replace(/\{LANG\}/g, 'zh')
    .replace(/\{QUALITY_SCORE\}/g, '9')
    .replace(/\{TAG:[^}]+\}/g, labels.tag)
    .replace(/\{META:[^}]+\}/g, labels.meta)
  const finalName = rendered.toLowerCase().endsWith(`.${ext}`) ? rendered : `${rendered}.${ext}`
  return { name: finalName, tooLong: Array.from(finalName).length > 120 }
}

export const DirectoryPolicyImportModal: React.FC<DirectoryPolicyImportModalProps> = ({
  open,
  dirPath,
  profileView,
  initialRawText,
  initialPack,
  sampleFileNames,
  onClose,
  onApply
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const openSettings = useSettingsStore(s => s.openSettings)
  const [activeChannel, setActiveChannel] = useState<'external' | 'engine'>('external')
  const [rawText, setRawText] = useState(initialRawText || '')
  const [copiedPromptPreview, setCopiedPromptPreview] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [engineError, setEngineError] = useState<{
    message: string
    showSettings?: boolean
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const activeSignalIdRef = useRef<string | null>(null)

  const externalProviders = useMemo(
    () => [
      { name: t('豆包'), url: 'https://www.doubao.com/chat/', icon: 'smart_toy' },
      { name: 'DeepSeek', url: 'https://chat.deepseek.com/', icon: 'psychology' },
      { name: 'Kimi', url: 'https://kimi.moonshot.cn/', icon: 'auto_awesome' },
      { name: 'ChatGPT', url: 'https://chatgpt.com/', icon: 'bolt' }
    ],
    [t]
  )

  const [selectedFields, setSelectedFields] = useState({
    namingPattern: false,
    namingTemplate: false,
    analysisStrategy: false
  })

  useEffect(() => {
    if (!open) return
    if (initialPack) {
      setRawText(JSON.stringify(initialPack, null, 2))
    } else if (initialRawText) {
      setRawText(initialRawText)
    }
  }, [open, initialRawText, initialPack])

  useEffect(() => {
    if (!generating) {
      setElapsedSec(0)
      return
    }
    const timer = setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => clearInterval(timer)
  }, [generating])

  const parseResult: DirectoryPolicyParseResult | null = useMemo(() => {
    if (!rawText.trim()) return null
    return parseAndValidateDirectoryPolicyPack(rawText)
  }, [rawText])

  // 解析结果变化时，仅默认勾选非空且合法的字段
  useEffect(() => {
    if (!parseResult || parseResult.parseError) {
      setSelectedFields({ namingPattern: false, namingTemplate: false, analysisStrategy: false })
      return
    }
    setSelectedFields({
      namingPattern:
        !parseResult.fields.namingPattern.isEmpty && parseResult.fields.namingPattern.valid,
      namingTemplate:
        !parseResult.fields.namingTemplate.isEmpty && parseResult.fields.namingTemplate.valid,
      analysisStrategy:
        !parseResult.fields.analysisStrategy.isEmpty && parseResult.fields.analysisStrategy.valid
    })
  }, [parseResult])

  const formatFieldError = (code?: DirectoryPolicyFieldErrorCode): string => {
    const map: Partial<Record<DirectoryPolicyFieldErrorCode, string>> = {
      INVALID_NAMING_PATTERN: t('命名格式需包含「内容描述」或结构化属性槽位'),
      PATTERN_TOO_LONG: t('命名格式长度不能超过 200 字'),
      TEMPLATE_MISSING_CORE: t('附加属性模板必须包含核心文件名占位符'),
      TEMPLATE_ILLEGAL_LITERAL: t('附加属性模板包含系统不允许的文件名字符或保留词'),
      INVALID_TEMPLATE_PLACEHOLDER: t('包含不支持的占位符写法'),
      TEMPLATE_TOO_LONG: t('附加属性模板过长或占位符过多'),
      STRATEGY_FORBIDDEN_PATTERN: t('分析重点包含不允许的控制格式，请改用纯自然语言描述'),
      STRATEGY_TOO_LONG: t('分析重点不能超过 200 字')
    }
    return (code && map[code]) || t('该字段格式不符合要求')
  }

  const handleCopyExternalGuide = async () => {
    try {
      const snapshotView: DirectoryProfileView = profileView || {
        directoryPath: dirPath,
        phase: 'cold_start',
        dataSource: 'probe',
        isSampled: true,
        totalFileCount: 0,
        analyzedFileCount: 0,
        fileTypeDistribution: {},
        topTags: [],
        updatedAt: new Date().toISOString()
      }
      const promptText = await buildDirectoryPolicyExternalPrompt(
        { profile: snapshotView },
        activeLanguage || 'zh-CN'
      )
      setCopiedPromptPreview(promptText)
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(promptText)
      toast.success(t('已复制目录概览与定制说明（不含本地绝对路径）'))
    } catch {
      toast.error(t('复制失败，请稍后重试'))
    }
  }

  const handleRunEngineChannel = async () => {
    const api = window.electronAPI as any
    if (!api?.generateDirectoryPolicyPack) {
      setEngineError({
        message: t('未检测到已就绪的生成式引擎，请先在设置中开启或直接切到外部助手。'),
        showSettings: true
      })
      return
    }
    const signalId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    activeSignalIdRef.current = signalId
    setEngineError(null)
    setGenerating(true)
    setStopping(false)
    try {
      const res = await api.generateDirectoryPolicyPack(dirPath, signalId)
      if (res?.success && res.pack) {
        setRawText(JSON.stringify(res.pack, null, 2))
      } else if (res?.errorCode === 'MODE_NOT_SUPPORTED') {
        setEngineError({
          message: t('当前未开启生成式引擎（处于标准分析模式），请在设置中开启或切到外部助手。'),
          showSettings: true
        })
      } else if (res?.errorCode === 'ENGINE_UNAVAILABLE') {
        setEngineError({
          message: t('未检测到已就绪的生成式引擎，请检查本地引擎或云端模型配置，或切到外部助手。'),
          showSettings: true
        })
      } else if (res?.errorCode === 'ENGINE_BUSY') {
        setEngineError({
          message: t('文件分析队列正在使用本机算力，可稍后再试或一键切到外部助手。')
        })
      } else if (res?.errorCode === 'GENERATION_ABORTED') {
        setEngineError({ message: t('已取消本次生成。') })
      } else if (res?.errorCode === 'GENERATION_TIMEOUT') {
        setEngineError({ message: t('引擎生成超时，可重试或切到外部助手。') })
      } else if (res?.errorCode === 'VALIDATION_FAILED') {
        setEngineError({ message: t('生成结果未通过格式校验，建议重试或切到外部助手。') })
      } else {
        setEngineError({
          message: t('生成式引擎调用出错，请检查引擎状态或切到外部助手。'),
          showSettings: true
        })
      }
    } catch {
      setEngineError({
        message: t('生成式引擎调用异常，请检查引擎状态或切到外部助手。'),
        showSettings: true
      })
    } finally {
      setGenerating(false)
      setStopping(false)
      activeSignalIdRef.current = null
    }
  }

  const handleCancelEngine = async () => {
    const signalId = activeSignalIdRef.current
    const api = window.electronAPI as any
    if (!signalId || !api?.cancelDirectoryPolicyGeneration) return
    const res = await api.cancelDirectoryPolicyGeneration(signalId)
    if (res?.deferred) {
      setStopping(true)
    }
  }

  const handleConfirmApply = async () => {
    if (!parseResult || parseResult.parseError) return
    const pack: DirectoryPolicyRulePack = {}
    if (selectedFields.namingPattern && parseResult.fields.namingPattern.valid) {
      pack.namingPattern = parseResult.fields.namingPattern.value
    }
    if (selectedFields.namingTemplate && parseResult.fields.namingTemplate.valid) {
      pack.namingTemplate = parseResult.fields.namingTemplate.value
    }
    if (selectedFields.analysisStrategy && parseResult.fields.analysisStrategy.valid) {
      pack.analysisStrategy = parseResult.fields.analysisStrategy.value
    }
    if (!pack.namingPattern && !pack.namingTemplate && !pack.analysisStrategy) return

    setSaving(true)
    try {
      await onApply(pack)
      onClose()
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  const effectiveSamples =
    sampleFileNames && sampleFileNames.length > 0
      ? sampleFileNames.slice(0, 3)
      : [t('年度采购合同'), t('项目需求评审纪要')]
  const previewLabels = {
    author: t('示例作者'),
    tag: t('主题'),
    meta: t('属性')
  }

  const canApply =
    Boolean(parseResult && !parseResult.parseError) &&
    ((selectedFields.namingPattern && parseResult!.fields.namingPattern.valid) ||
      (selectedFields.namingTemplate && parseResult!.fields.namingTemplate.valid) ||
      (selectedFields.analysisStrategy && parseResult!.fields.analysisStrategy.valid))

  return (
    <div
      data-testid="directory-policy-import-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    >
      <div className="bg-card border border-border rounded-2xl w-full max-w-lg max-h-[85vh] overflow-y-auto p-4 space-y-3 text-xs shadow-xl">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">{t('AI 定制目录规则')}</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground"
          >
            <MaterialIcon icon="close" className="text-base" />
          </button>
        </div>

        {/* 双通道切换 */}
        <div className="flex gap-2 border-b border-border/60 pb-2">
          <button
            type="button"
            onClick={() => setActiveChannel('external')}
            className={`px-2.5 py-1 rounded-lg font-medium ${activeChannel === 'external' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 text-muted-foreground'}`}
          >
            {t('外部助手生成')}
          </button>
          <button
            type="button"
            onClick={() => setActiveChannel('engine')}
            className={`px-2.5 py-1 rounded-lg font-medium ${activeChannel === 'engine' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 text-muted-foreground'}`}
          >
            {t('当前引擎直出')}
          </button>
        </div>

        {activeChannel === 'external' ? (
          <div className="space-y-2 bg-muted/20 rounded-xl p-2.5 border border-border/50 text-[11px] text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <span>{t('1. 复制已脱敏的目录概览与定制说明（不含本地路径）')}</span>
              <button
                type="button"
                onClick={handleCopyExternalGuide}
                className="px-2.5 py-1 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 font-medium inline-flex items-center gap-1 shrink-0"
              >
                <MaterialIcon icon="content_copy" className="text-xs" />
                {t('一键复制')}
              </button>
            </div>
            <div>{t('2. 打开任意外部助手并粘贴发送：')}</div>
            <div className="grid grid-cols-2 gap-1.5">
              {externalProviders.map(p => (
                <button
                  key={p.name}
                  type="button"
                  onClick={() => openExternalLink(p.url)}
                  title={p.url}
                  className="flex items-center justify-between px-2 py-1 rounded-lg border border-border/60 bg-background hover:border-primary/40 text-foreground/90"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <MaterialIcon icon={p.icon} className="text-xs text-primary" />
                    <span>{p.name}</span>
                  </span>
                  <MaterialIcon icon="open_in_new" className="text-xs text-muted-foreground" />
                </button>
              ))}
            </div>
            <div>{t('3. 与外部助手沟通你的命名习惯与整理想法，确认满意的规则')}</div>
            <div>{t('4. 将外部助手返回的规则结果粘贴到下方，预览效果并勾选保存')}</div>
            {copiedPromptPreview && (
              <details>
                <summary className="cursor-pointer hover:text-foreground">
                  {t('查看已复制的概览内容')}
                </summary>
                <pre className="mt-1 p-2 rounded bg-muted/40 whitespace-pre-wrap max-h-24 overflow-y-auto">
                  {copiedPromptPreview}
                </pre>
              </details>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={generating}
                onClick={handleRunEngineChannel}
                className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
              >
                {generating
                  ? stopping
                    ? t('正在停止…')
                    : t('生成中 ({sec}秒)…', { sec: elapsedSec })
                  : t('使用当前引擎生成规则')}
              </button>
              {generating && (
                <button
                  type="button"
                  onClick={handleCancelEngine}
                  className="px-2.5 py-1.5 rounded-lg border border-border text-muted-foreground hover:text-foreground"
                >
                  {t('取消')}
                </button>
              )}
            </div>
            {engineError && (
              <div
                data-testid="policy-engine-error"
                className="p-2 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300 flex items-center justify-between gap-2"
              >
                <span>{engineError.message}</span>
                <div className="flex items-center gap-2 shrink-0">
                  {engineError.showSettings && (
                    <button
                      type="button"
                      onClick={() => openSettings?.('ai' as any)}
                      className="underline"
                    >
                      {t('前往引擎设置')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setActiveChannel('external')}
                    className="underline font-medium"
                  >
                    {t('切到外部助手')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 规则文本粘贴框 */}
        <textarea
          data-testid="policy-import-textarea"
          value={rawText}
          onChange={e => setRawText(e.target.value)}
          rows={5}
          placeholder={t('在此粘贴助手返回的规则文本…')}
          className="w-full rounded-lg border border-border bg-background p-2 font-mono text-[11px]"
        />

        {/* 解析报错与非阻断日期重复告警 */}
        {parseResult?.parseError && (
          <div data-testid="policy-parse-error" className="text-destructive text-[11px]">
            {t('未能识别有效的规则内容，请确认完整复制了返回的规则块')}
          </div>
        )}
        {parseResult?.warnings?.includes('POSSIBLE_DATE_DUPLICATION') && (
          <div
            data-testid="policy-date-duplication-warning"
            className="p-2 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px]"
          >
            {t('提示：命名格式与附加属性模板似乎都包含日期，可能导致文件名出现重复日期。')}
          </div>
        )}

        {/* 逐字段校验与勾选回填 */}
        {parseResult && !parseResult.parseError && (
          <div className="space-y-2 border-t border-border/50 pt-2">
            {(['namingPattern', 'namingTemplate', 'analysisStrategy'] as const).map(fieldKey => {
              const field = parseResult.fields[fieldKey]
              if (field.isEmpty && field.valid) return null
              const label =
                fieldKey === 'namingPattern'
                  ? t('智能文件名格式')
                  : fieldKey === 'namingTemplate'
                    ? t('附加属性模板')
                    : t('分析重点')

              return (
                <div
                  key={fieldKey}
                  className="p-2 rounded-lg bg-muted/30 border border-border/50 space-y-1"
                >
                  <label className="flex items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      disabled={!field.valid}
                      checked={selectedFields[fieldKey]}
                      onChange={e =>
                        setSelectedFields(prev => ({ ...prev, [fieldKey]: e.target.checked }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                  <div className="font-mono text-[11px] break-all text-foreground/90">
                    {field.value}
                  </div>
                  {!field.valid && (
                    <div className="text-[11px] text-destructive">
                      {formatFieldError(field.errorCode)}
                    </div>
                  )}
                  {fieldKey === 'namingTemplate' && field.valid && !field.isEmpty && (
                    <div
                      data-testid="policy-template-preview"
                      className="pt-1 space-y-0.5 text-[11px] text-muted-foreground"
                    >
                      <div>{t('样本效果预览：')}</div>
                      {effectiveSamples.map((sample, i) => {
                        const preview = renderLocalSamplePreview(field.value, sample, previewLabels)
                        return (
                          <div key={i} className="font-mono text-foreground/80">
                            {preview.name}
                            {preview.tooLong && (
                              <span className="ml-1 text-amber-600">{t('（文件名较长）')}</span>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-border/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg border border-border text-muted-foreground"
          >
            {t('取消')}
          </button>
          <button
            type="button"
            disabled={!canApply || saving}
            onClick={handleConfirmApply}
            data-testid="policy-import-apply-btn"
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
          >
            {saving ? t('正在保存…') : t('保存所选规则')}
          </button>
        </div>
      </div>
    </div>
  )
}
