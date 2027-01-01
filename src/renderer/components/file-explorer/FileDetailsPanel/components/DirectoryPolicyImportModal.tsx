import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  SettingsCategory,
  type DirectoryPolicyParseResult,
  type DirectoryPolicyRulePack,
  type DirectoryProfileView
} from '@firefly/types'
import {
  buildDirectoryPolicyExternalPrompt,
  parseAndValidateDirectoryPolicyPack
} from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { localizeNamingTemplateSlots } from '../../../../lib/localize-naming-template'
import { useLocalizedNamingTemplateAliases } from '../../../../lib/use-localized-naming-template'
import { openExternalLink } from '../../../../lib/external-link'
import { getExternalAiProviders } from '../../../../lib/external-ai-providers'
import {
  EXTERNAL_AI_PASTE_GUARD_TOAST_DURATION_MS,
  EXTERNAL_AI_PASTE_GUARD_TOAST_ID,
  isPastedExternalAiPrompt,
  useStepFocusHighlight
} from '../../../../lib/external-ai-prompt-guard'
import { useSettingsStore } from '../../../../stores/settings-store'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../../ui/dialog'
import { Button } from '../../../ui/button'
import { Textarea } from '../../../ui/textarea'
import { Badge } from '../../../ui/badge'
import { toast } from '../../../common/Toast'
import {
  ExternalAiWizardStepper,
  type ExternalAiWizardStep
} from '../../../common/ExternalAiWizardStepper'
import { ExternalAiPasteDemoSkeleton } from '../../../common/ExternalAiPasteDemoSkeleton'
import {
  buildSelectedPolicyPack,
  createFallbackProfileView,
  formatPolicyFieldError,
  mapPolicyEngineError,
  renderLocalSamplePreview,
  type EngineErrorState,
  type PolicyFieldSelection
} from './directory-policy-modal-helpers'

export interface DirectoryPolicyImportModalProps {
  open: boolean
  dirPath: string
  profileView?: DirectoryProfileView
  initialRawText?: string
  /** 仅依赖 DirectoryPolicyRulePack 形状（面向 v1.7 通道 C 零改造复用） */
  initialPack?: DirectoryPolicyRulePack
  sampleFileNames?: string[]
  onClose: () => void
  onApply: (selectedPack: DirectoryPolicyRulePack) => Promise<void>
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
  const [currentStep, setCurrentStep] = useState<ExternalAiWizardStep>(() =>
    initialPack || initialRawText ? 4 : 1
  )
  const [selectedProviderName, setSelectedProviderName] = useState('')
  const [rawText, setRawText] = useState(initialRawText || '')
  const [promptPreview, setPromptPreview] = useState('')
  const [anonymizePrompt, setAnonymizePrompt] = useState(false)
  const [copied, setCopied] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [engineError, setEngineError] = useState<EngineErrorState | null>(null)
  const [saving, setSaving] = useState(false)
  const [step2HighlightSeq, setStep2HighlightSeq] = useState(0)
  const activeSignalIdRef = useRef<string | null>(null)
  const step2Ref = useRef<HTMLElement | null>(null)
  const knownPromptsRef = useRef<Set<string>>(new Set())
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [selectedFields, setSelectedFields] = useState<PolicyFieldSelection>({
    namingPattern: false,
    namingTemplate: false,
    analysisStrategy: false
  })

  const externalProviders = useMemo(() => getExternalAiProviders(t), [t])

  useStepFocusHighlight(step2Ref, step2HighlightSeq)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!open) {
      knownPromptsRef.current.clear()
      setStep2HighlightSeq(0)
      setPromptPreview('')
      setSelectedProviderName('')
      setCopied(false)
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      return
    }
    setEngineError(null)
    setSelectedProviderName('')
    if (initialPack) {
      setRawText(JSON.stringify(initialPack, null, 2))
      setCurrentStep(4)
    } else if (initialRawText) {
      setRawText(initialRawText)
      setCurrentStep(4)
    } else {
      setRawText('')
      setCurrentStep(1)
    }
  }, [open, initialRawText, initialPack])

  // 打开弹窗或切换脱敏开关即异步构建左侧提示词预览（永不含本地绝对路径）
  useEffect(() => {
    if (!open) return
    let cancelled = false
    const snapshotView = profileView || createFallbackProfileView(dirPath)
    buildDirectoryPolicyExternalPrompt(
      { profile: snapshotView, anonymize: anonymizePrompt },
      activeLanguage || 'zh-CN'
    )
      .then(text => {
        if (!cancelled) {
          setPromptPreview(text)
          if (text) knownPromptsRef.current.add(text)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, dirPath, profileView, activeLanguage, anonymizePrompt])

  useEffect(() => {
    if (!generating) {
      setElapsedSec(0)
      return
    }
    const timer = setInterval(() => setElapsedSec(s => s + 1), 1000)
    return () => clearInterval(timer)
  }, [generating])

  const parseResult: DirectoryPolicyParseResult | null = useMemo(
    () => (rawText.trim() ? parseAndValidateDirectoryPolicyPack(rawText) : null),
    [rawText]
  )
  const parsedTemplateForAliases = useMemo(
    () => [parseResult?.fields?.namingTemplate?.value],
    [parseResult?.fields?.namingTemplate?.value]
  )
  const namingTemplateAliasMap = useLocalizedNamingTemplateAliases(parsedTemplateForAliases)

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

  const handleCopyExternalGuide = async () => {
    try {
      let text = promptPreview
      if (!text) {
        text = await buildDirectoryPolicyExternalPrompt(
          {
            profile: profileView || createFallbackProfileView(dirPath),
            anonymize: anonymizePrompt
          },
          activeLanguage || 'zh-CN'
        )
        setPromptPreview(text)
      }
      if (text) knownPromptsRef.current.add(text)
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 2000)
      toast.success(
        anonymizePrompt
          ? t('已复制脱敏后的提示词，请选择外部 AI 打开')
          : t('已复制提示词（不含本地绝对路径），请选择外部 AI 打开')
      )
      setCurrentStep(2)
    } catch {
      toast.error(t('复制失败，请稍后重试'))
    }
  }

  const handleSelectExternalProvider = (providerName: string, url: string) => {
    openExternalLink(url)
    setSelectedProviderName(providerName)
    setCurrentStep(3)
  }

  const handleRunEngineChannel = async () => {
    const api = window.electronAPI as any
    if (!api?.generateDirectoryPolicyPack) {
      setEngineError(mapPolicyEngineError(t, 'ENGINE_UNAVAILABLE'))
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
      const res = await api.generateDirectoryPolicyPack(
        dirPath,
        signalId,
        activeLanguage || 'zh-CN'
      )
      if (res?.success && res.pack) setRawText(JSON.stringify(res.pack, null, 2))
      else setEngineError(mapPolicyEngineError(t, res?.errorCode))
    } catch {
      setEngineError(mapPolicyEngineError(t))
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
    if (res?.deferred) setStopping(true)
  }

  const selectedPack = useMemo(
    () => buildSelectedPolicyPack(parseResult, selectedFields),
    [parseResult, selectedFields]
  )

  const handleConfirmApply = async () => {
    if (!selectedPack) return
    setSaving(true)
    try {
      await onApply(selectedPack)
      onClose()
    } finally {
      setSaving(false)
    }
  }

  const notifyStep2Required = () => {
    setCurrentStep(2)
    setStep2HighlightSeq(seq => seq + 1)
    toast.warning(
      t(
        '检测到你粘贴的是第 1 步提示词，请先在第 2 步选择一个外部 AI 按钮打开外部链接，发送后再粘贴回复'
      ),
      EXTERNAL_AI_PASTE_GUARD_TOAST_DURATION_MS,
      EXTERNAL_AI_PASTE_GUARD_TOAST_ID
    )
  }

  const isKnownStep1Prompt = (text: string) => {
    const candidates = promptPreview
      ? [promptPreview, ...knownPromptsRef.current]
      : Array.from(knownPromptsRef.current)
    return isPastedExternalAiPrompt(text, candidates)
  }

  const handleStep3Paste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedText = e.clipboardData?.getData('text') || ''
    if (isKnownStep1Prompt(pastedText)) {
      e.preventDefault()
      notifyStep2Required()
    }
  }

  const handleStep3Change = (nextValue: string) => {
    if (isKnownStep1Prompt(nextValue)) {
      notifyStep2Required()
      return
    }
    setRawText(nextValue)
  }

  if (!open) return null

  const effectiveSamples =
    sampleFileNames && sampleFileNames.length > 0
      ? sampleFileNames.slice(0, 3)
      : [t('年度采购合同'), t('项目需求评审纪要')]
  const previewLabels = { author: t('示例作者'), tag: t('主题'), meta: t('属性') }
  const hasRecognizedFields = Boolean(
    parseResult &&
    !parseResult.parseError &&
    (['namingPattern', 'namingTemplate', 'analysisStrategy'] as const).some(
      fieldKey => !(parseResult.fields[fieldKey].isEmpty && parseResult.fields[fieldKey].valid)
    )
  )
  const recognizedBadge = hasRecognizedFields ? (
    <Badge
      variant="outline"
      className="text-[10px] border-emerald-500/40 text-emerald-600 dark:text-emerald-400 shrink-0"
    >
      {t('已识别规则')}
    </Badge>
  ) : null

  const parsedResultSection = (
    <>
      {parseResult?.parseError && (
        <div
          data-testid="policy-parse-error"
          className="p-2.5 rounded-lg bg-destructive/10 text-destructive text-[11px]"
        >
          {t('未能识别有效的规则内容，请确认外部AI回复了正确的规则块')}
        </div>
      )}

      {parseResult?.warnings?.includes('POSSIBLE_DATE_DUPLICATION') && (
        <div
          data-testid="policy-date-duplication-warning"
          className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 text-[11px]"
        >
          {t('提示：命名格式与附加属性模板似乎都包含日期，可能导致文件名出现重复日期。')}
        </div>
      )}

      {parseResult && !parseResult.parseError && (
        <div className="space-y-2">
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
                className="p-2.5 rounded-xl bg-muted/25 border border-border/50 space-y-1.5"
              >
                <label className="flex items-center gap-2 font-medium cursor-pointer text-foreground">
                  <input
                    type="checkbox"
                    disabled={!field.valid}
                    checked={selectedFields[fieldKey]}
                    onChange={e =>
                      setSelectedFields(prev => ({ ...prev, [fieldKey]: e.target.checked }))
                    }
                    className="rounded border-border accent-primary"
                  />
                  <span>{label}</span>
                </label>
                <div className="font-mono text-[11px] break-all text-foreground/90 bg-background/70 rounded-lg px-2 py-1 border border-border/40">
                  {fieldKey === 'namingTemplate'
                    ? localizeNamingTemplateSlots(field.value, {
                        aliasMap: namingTemplateAliasMap
                      })
                    : field.value}
                </div>
                {!field.valid && (
                  <div className="text-[11px] text-destructive">
                    {formatPolicyFieldError(t, field.errorCode)}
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
                        <div key={i} className="font-mono text-foreground/85 truncate">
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
    </>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={v => {
        if (!v) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        data-testid="directory-policy-import-modal"
        className="max-w-4xl w-[92vw] max-h-[86vh] p-0 overflow-hidden flex flex-col gap-0 bg-card border-border/80 shadow-2xl"
      >
        <DialogHeader className="px-5 py-3.5 border-b border-border/60 bg-muted/20 flex-row items-center justify-between space-y-0 pr-14">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <MaterialIcon icon="auto_awesome" className="text-base" />
            </span>
            <DialogTitle className="text-sm font-semibold">{t('AI帮你填写')}</DialogTitle>
          </div>
          <div
            role="tablist"
            aria-label={t('规则生成方式')}
            className="inline-flex items-center rounded-lg bg-muted/70 p-0.5 border border-border/50 text-xs"
          >
            {(['external', 'engine'] as const).map(ch => (
              <button
                key={ch}
                type="button"
                role="tab"
                aria-selected={activeChannel === ch}
                onClick={() => setActiveChannel(ch)}
                className={cn(
                  'px-3 py-1 rounded-md font-medium transition-all',
                  activeChannel === ch
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {ch === 'external' ? t('外部助手生成') : t('当前引擎直出')}
              </button>
            ))}
          </div>
        </DialogHeader>

        {activeChannel === 'external' ? (
          <div className="flex flex-col flex-1 min-h-0 overflow-hidden text-xs">
            {/* 4 步引导指示器 */}
            <div className="px-5 py-3 border-b border-border/50 bg-muted/10 shrink-0">
              <ExternalAiWizardStepper
                currentStep={currentStep}
                onStepChange={setCurrentStep}
                compact
              />
            </div>

            {/* 当前步骤主内容区 */}
            <div
              data-testid="policy-external-steps"
              className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col"
            >
              {currentStep === 1 && (
                <section
                  data-testid="policy-external-step-1"
                  className="flex flex-col gap-3 flex-1 min-h-0"
                >
                  <div className="space-y-1 shrink-0">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('第 1 步：复制目录概览与定制提示词')}
                    </h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '下方已根据当前目录自动生成提示词（不含本地绝对路径）。点击右下角「复制提示词并下一步」，即可自动进入外部 AI 选择。'
                      )}
                    </p>
                  </div>

                  <label
                    className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer select-none min-w-0 shrink-0"
                    title={t('脱敏，移除文件名（会降低AI对工作目录的理解）')}
                  >
                    <input
                      type="checkbox"
                      data-testid="policy-anonymize-checkbox"
                      checked={anonymizePrompt}
                      onChange={e => setAnonymizePrompt(e.target.checked)}
                      className="rounded border-border accent-primary h-3.5 w-3.5 cursor-pointer shrink-0"
                    />
                    <span className="truncate">
                      {t('脱敏，移除文件名（会降低AI对工作目录的理解）')}
                    </span>
                  </label>

                  <div className="relative flex-1 min-h-[240px]">
                    <pre
                      tabIndex={0}
                      aria-label={t('目录概览与提示词预览')}
                      data-testid="policy-prompt-preview"
                      className="absolute inset-0 overflow-y-auto rounded-xl border border-border/60 bg-muted/20 p-3.5 text-[11px] leading-relaxed whitespace-pre-wrap text-foreground/85 font-sans"
                    >
                      {promptPreview || t('正在准备目录概览说明…')}
                    </pre>
                  </div>
                </section>
              )}

              {currentStep === 2 && (
                <section
                  ref={step2Ref}
                  tabIndex={-1}
                  data-testid="policy-external-step-2"
                  className="flex flex-col gap-3.5 flex-1 scroll-mt-4 focus:outline-none rounded-xl p-1"
                >
                  <div className="space-y-1 shrink-0">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('第 2 步：选择一个外部 AI 网页打开')}
                    </h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '点击任意外部 AI 服务商，将在浏览器中打开对话页并自动进入下一步操作指引。'
                      )}
                    </p>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {externalProviders.map(p => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleSelectExternalProvider(p.name, p.url)}
                        title={p.url}
                        className="group flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-border/60 bg-card hover:border-primary/50 hover:bg-primary/5 text-foreground/90 transition-all min-w-0 overflow-hidden text-left shadow-xs"
                      >
                        <span className="inline-flex items-center gap-2 font-medium min-w-0 flex-1">
                          <span className="h-7 w-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                            <MaterialIcon icon={p.icon} className="text-sm" />
                          </span>
                          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 flex-1">
                            <span className="shrink-0 max-w-full truncate text-xs font-semibold">
                              {p.name}
                            </span>
                            {p.noLogin && (
                              <span
                                title={t('免登录')}
                                className="text-[9px] leading-tight font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 max-w-full truncate"
                              >
                                {t('免登录')}
                              </span>
                            )}
                          </span>
                        </span>
                        <MaterialIcon
                          icon="open_in_new"
                          className="text-sm text-muted-foreground group-hover:text-primary shrink-0"
                        />
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {currentStep === 3 && (
                <section
                  data-testid="policy-external-step-3"
                  className="flex flex-col gap-3.5 flex-1 items-center justify-center"
                >
                  <div className="w-full max-w-[560px] space-y-1">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('第 3 步：在外部 AI 网页中粘贴提示词并获取回复')}
                    </h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '请切到刚打开的外部 AI 网页，粘贴第 1 步复制的提示词并发送。拿到回复后复制全文，再点击右下角按钮进入下一步。'
                      )}
                    </p>
                  </div>

                  <ExternalAiPasteDemoSkeleton
                    scene="policy"
                    selectedProviderName={selectedProviderName || undefined}
                    compact
                  />
                </section>
              )}

              {currentStep === 4 && (
                <section data-testid="policy-external-step-4" className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-2 shrink-0">
                    <div className="space-y-1 min-w-0">
                      <h3 className="text-sm font-semibold text-foreground">
                        {t('第 4 步：粘贴外部 AI 回复的规则结果')}
                      </h3>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        {t(
                          '将外部 AI 返回的规则内容粘贴到下方输入框，系统将自动解析命名格式、附加属性模板与分析重点供你勾选保存。'
                        )}
                      </p>
                    </div>
                    {recognizedBadge}
                  </div>

                  <Textarea
                    aria-label={t('粘贴外部助手的回复')}
                    data-testid="policy-import-textarea"
                    value={rawText}
                    onPaste={handleStep3Paste}
                    onChange={e => handleStep3Change(e.target.value)}
                    rows={hasRecognizedFields ? 4 : 7}
                    placeholder={t('在此粘贴外部 AI 返回的规则文本…')}
                    className={cn(
                      'shrink-0 font-mono text-[11px] resize-none bg-background',
                      hasRecognizedFields ? 'min-h-[96px]' : 'min-h-[150px]',
                      parseResult?.parseError &&
                        'border-destructive/60 focus-visible:ring-destructive/30'
                    )}
                  />

                  {parsedResultSection}
                </section>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-border/60 flex-1 min-h-0 overflow-y-auto md:overflow-hidden text-xs">
            {/* 左栏：当前引擎直出 */}
            <div className="p-4 flex flex-col gap-3 min-h-0 md:overflow-hidden bg-muted/10">
              <div className="flex flex-col gap-3">
                <div className="rounded-xl border border-border/50 bg-background/70 p-3.5 space-y-2">
                  <div className="font-medium text-foreground flex items-center gap-1.5">
                    <MaterialIcon icon="memory" className="text-sm text-primary" />
                    <span>{t('使用当前引擎直接生成')}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {t(
                      '直接调用已启用的本地或云端引擎，结合目录画像生成三合一整理规则并自动填入右侧预览。'
                    )}
                  </p>
                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      disabled={generating}
                      onClick={handleRunEngineChannel}
                      className="h-8 gap-1.5"
                    >
                      <MaterialIcon
                        icon={generating ? 'hourglass_empty' : 'auto_awesome'}
                        className="text-sm"
                      />
                      {generating
                        ? stopping
                          ? t('正在停止…')
                          : t('生成中 ({sec}秒)…', { sec: elapsedSec })
                        : t('开始生成规则')}
                    </Button>
                    {generating && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleCancelEngine}
                        className="h-8"
                      >
                        {t('停止')}
                      </Button>
                    )}
                  </div>
                </div>
                {engineError && (
                  <div
                    data-testid="policy-engine-error"
                    className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-700 dark:text-amber-300 space-y-2 text-[11px]"
                  >
                    <div className="leading-relaxed">{engineError.message}</div>
                    <div className="flex items-center gap-3">
                      {engineError.showSettings && (
                        <button
                          type="button"
                          onClick={() => {
                            onClose()
                            openSettings?.(SettingsCategory.AI_ENGINE_CONFIG)
                          }}
                          className="underline font-medium"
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
            </div>

            {/* 右栏：内部引擎直接预览 */}
            <div className="p-4 flex flex-col gap-3 min-h-0 md:overflow-y-auto">
              <div className="flex items-center justify-between gap-2 h-7 shrink-0">
                <span
                  className="font-medium text-foreground flex items-center gap-1.5 min-w-0"
                  title={t('生成结果与预览')}
                >
                  <MaterialIcon icon="fact_check" className="text-sm text-primary shrink-0" />
                  <span className="truncate">{t('生成结果与预览')}</span>
                </span>
                {recognizedBadge}
              </div>

              {!parseResult && (
                <div
                  data-testid="policy-engine-empty-preview"
                  className="flex-1 min-h-[220px] rounded-xl border border-dashed border-border/70 bg-muted/15 flex flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground"
                >
                  <MaterialIcon icon="auto_awesome" className="text-2xl text-primary/50" />
                  <div className="text-xs font-medium text-foreground/80">
                    {generating ? t('正在由当前引擎生成目录规则…') : t('等待生成目录规则')}
                  </div>
                  <div className="text-[11px] leading-relaxed max-w-[260px]">
                    {t(
                      '点击左侧「开始生成规则」后，系统将自动解析命名格式、附加属性模板与分析重点并在此展示。'
                    )}
                  </div>
                </div>
              )}

              {parsedResultSection}
            </div>
          </div>
        )}

        {/* 弹窗右下角统一操作栏（关闭统一由右上角 × 提供） */}
        <div
          data-testid="policy-modal-footer"
          className="px-5 py-3 border-t border-border/60 bg-muted/20 flex items-center justify-end gap-2 shrink-0"
        >
          {activeChannel === 'external' ? (
            <>
              {currentStep === 1 && (
                <Button
                  type="button"
                  size="sm"
                  onClick={handleCopyExternalGuide}
                  data-testid="policy-copy-prompt-btn"
                  className="gap-1.5"
                >
                  <MaterialIcon icon={copied ? 'check' : 'content_copy'} className="text-sm" />
                  {copied ? t('已复制，进入下一步') : t('复制提示词并下一步')}
                </Button>
              )}

              {currentStep === 2 && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentStep(1)}
                    data-testid="policy-prev-step-btn"
                  >
                    {t('上一步')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setCurrentStep(3)}
                    data-testid="policy-step2-skip-btn"
                  >
                    {t('已打开，下一步')}
                  </Button>
                </>
              )}

              {currentStep === 3 && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentStep(2)}
                    data-testid="policy-prev-step-btn"
                  >
                    {t('上一步')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setCurrentStep(4)}
                    data-testid="policy-got-reply-btn"
                    className="gap-1.5"
                  >
                    <MaterialIcon icon="check_circle" className="text-sm" />
                    {t('我已获得外部AI回复的结果')}
                  </Button>
                </>
              )}

              {currentStep === 4 && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentStep(3)}
                    data-testid="policy-prev-step-btn"
                  >
                    {t('上一步')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!selectedPack || saving}
                    onClick={handleConfirmApply}
                    data-testid="policy-import-apply-btn"
                  >
                    {saving ? t('正在保存…') : t('保存所选规则')}
                  </Button>
                </>
              )}
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={!selectedPack || saving}
              onClick={handleConfirmApply}
              data-testid="policy-import-apply-btn"
            >
              {saving ? t('正在保存…') : t('保存所选规则')}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
