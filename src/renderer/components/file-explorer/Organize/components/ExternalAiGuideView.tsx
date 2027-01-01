import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from 'react'
import type { VirtualDirectoryNode } from '@firefly/types'
import { MaterialIcon } from '../../../../lib/utils'
import { openExternalLink } from '../../../../lib/external-link'
import { getExternalAiProviders } from '../../../../lib/external-ai-providers'
import { useStepFocusHighlight } from '../../../../lib/external-ai-prompt-guard'
import { Textarea } from '../../../ui/textarea'
import { toast } from '../../../common/Toast'
import {
  ExternalAiWizardStepper,
  type ExternalAiWizardStep
} from '../../../common/ExternalAiWizardStepper'
import { ExternalAiPasteDemoSkeleton } from '../../../common/ExternalAiPasteDemoSkeleton'
import { CustomTreeView, type CustomTreeViewHandle } from './CustomTreeView'
import { t } from '@app/languages'

export interface ExternalAiGuideViewHandle {
  /** 第 1 步：复制提示词并自动进入第 2 步（供面包屑栏右侧按钮调用） */
  copyPromptAndNext: () => Promise<void>
  /** 第 4 步：提交已解析的目录树进入微调阶段（供面包屑栏右侧按钮调用） */
  submitTree: () => void
}

interface ExternalAiGuideViewProps {
  files: any[]
  highFrequencyTags?: string[] | Set<string>
  workspaceDirectoryPath?: string
  /** 受控步骤（未传入时组件内部自管理 1~4 步） */
  step?: ExternalAiWizardStep
  onStepChange?: (step: ExternalAiWizardStep) => void
  /** 提示词生成完成并更新时上报给父级 */
  onPromptChange?: (prompt: string) => void
  /** 上报提示词是否已就绪，用于控制面包屑栏按钮禁用态 */
  onPromptReadyChange?: (ready: boolean) => void
  /** 外部请求高亮聚焦第 2 步的递增序号 */
  highlightStep2Seq?: number
  onStep2HighlightComplete?: (completedSeq: number) => void
  /** 第 4 步内嵌 CustomTreeView 参数 */
  initialName?: string
  initialStrategy?: string
  onCanSubmitTreeChange?: (canSubmit: boolean) => void
  onSubmitTree?: (name: string, strategy: string, tree: VirtualDirectoryNode[]) => void
  onBack?: () => void
}

export const ExternalAiGuideView = forwardRef<ExternalAiGuideViewHandle, ExternalAiGuideViewProps>(
  (
    {
      files,
      highFrequencyTags = [],
      workspaceDirectoryPath,
      step,
      onStepChange,
      onPromptChange,
      onPromptReadyChange,
      highlightStep2Seq = 0,
      onStep2HighlightComplete,
      initialName,
      initialStrategy,
      onCanSubmitTreeChange,
      onSubmitTree,
      onBack
    },
    ref
  ) => {
    const [internalStep, setInternalStep] = useState<ExternalAiWizardStep>(1)
    const activeStep = step ?? internalStep
    const handleStepChange = useCallback(
      (nextStep: ExternalAiWizardStep) => {
        if (step === undefined) {
          setInternalStep(nextStep)
        }
        onStepChange?.(nextStep)
      },
      [step, onStepChange]
    )

    const [prompt, setPrompt] = useState<string>('')
    const [isGenerating, setIsGenerating] = useState<boolean>(true)
    const [anonymizePrompt, setAnonymizePrompt] = useState<boolean>(false)
    const [selectedProviderName, setSelectedProviderName] = useState<string>('')
    const [knownPrompts, setKnownPrompts] = useState<string[]>([])
    const [localStep2HighlightSeq, setLocalStep2HighlightSeq] = useState<number>(0)

    const step2Ref = useRef<HTMLElement | null>(null)
    const customTreeRef = useRef<CustomTreeViewHandle>(null)

    const externalProviders = useMemo(() => getExternalAiProviders(t), [])

    const effectiveHighlightSeq = highlightStep2Seq + localStep2HighlightSeq

    useStepFocusHighlight(step2Ref, effectiveHighlightSeq, () => {
      if (highlightStep2Seq > 0) {
        onStep2HighlightComplete?.(highlightStep2Seq)
      }
    })

    // 提取基础文件特征信息
    const fileStats = useMemo(() => {
      const extCounts: Record<string, number> = {}
      let hasPathStructure = false
      const dirSet = new Set<string>()
      const sampleFileNames: string[] = []

      files.forEach(file => {
        const name = file.name || file.fileName || ''
        const dotIdx = name.lastIndexOf('.')
        const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : t('无后缀')
        extCounts[ext] = (extCounts[ext] || 0) + 1

        if (name && sampleFileNames.length < 30) {
          sampleFileNames.push(name)
        }

        const p = file.originalPath || file.path || ''
        if (p) {
          const normalized = p.replace(/\\/g, '/')
          const parts = normalized.split('/')
          if (parts.length > 2) {
            hasPathStructure = true
            dirSet.add(parts[parts.length - 2])
          }
        }
      })

      const extensionsSummary = Object.entries(extCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([ext, count]) => `${ext} (${count})`)
        .join(', ')

      const sampleDirs = Array.from(dirSet).slice(0, 20).join(', ')
      const fileStructurePreview = [
        hasPathStructure ? `${t('主要子文件夹参考')}: ${sampleDirs}` : '',
        sampleFileNames.length > 0
          ? `${t('部分抽样文件名参考')}: ${sampleFileNames.join(' | ')}`
          : ''
      ]
        .filter(Boolean)
        .join('\n')

      return {
        totalFiles: files.length,
        extensionsSummary: extensionsSummary || t('各类常见文档与素材'),
        fileStructurePreview
      }
    }, [files])

    const normalizedHighFrequencyTags = useMemo(
      () => (highFrequencyTags ? Array.from(highFrequencyTags) : []),
      [highFrequencyTags]
    )

    const promptReady = !isGenerating && Boolean(prompt)

    useEffect(() => {
      onPromptReadyChange?.(promptReady)
    }, [promptReady, onPromptReadyChange])

    useEffect(() => {
      let mounted = true
      const fetchPrompt = async () => {
        setIsGenerating(true)
        try {
          const res = await (
            window as any
          ).electronAPI?.virtualDirectory?.generateExternalDirectoryPlanPrompt?.({
            totalFiles: fileStats.totalFiles,
            extensionsSummary: fileStats.extensionsSummary,
            highFrequencyTags: normalizedHighFrequencyTags,
            fileStructurePreview: anonymizePrompt ? '' : fileStats.fileStructurePreview,
            anonymize: anonymizePrompt
          })
          if (mounted && typeof res === 'string') {
            setPrompt(res)
            setKnownPrompts(prev => (prev.includes(res) ? prev : [...prev, res]))
            onPromptChange?.(res)
          }
        } catch (err) {
          console.error('[ExternalAiGuideView] Failed to generate prompt:', err)
          if (mounted) {
            toast.error(t('生成提示词失败，请重试'))
          }
        } finally {
          if (mounted) {
            setIsGenerating(false)
          }
        }
      }

      fetchPrompt()
      return () => {
        mounted = false
      }
    }, [fileStats, normalizedHighFrequencyTags, anonymizePrompt, onPromptChange])

    const handleCopyPromptAndNext = useCallback(async () => {
      if (!prompt) return
      try {
        await navigator.clipboard.writeText(prompt)
        toast.success(
          anonymizePrompt
            ? t('已复制脱敏后的提示词，请选择外部 AI 打开')
            : t('已复制提示词，请选择外部 AI 打开')
        )
        handleStepChange(2)
      } catch (err) {
        console.error('[ExternalAiGuideView] Copy failed:', err)
        toast.error(t('复制失败，请手动全选复制'))
      }
    }, [prompt, anonymizePrompt, handleStepChange])

    const handleSelectProvider = useCallback(
      (providerName: string, url: string) => {
        openExternalLink(url)
        setSelectedProviderName(providerName)
        handleStepChange(3)
      },
      [handleStepChange]
    )

    const handlePastedPromptInStep4 = useCallback(() => {
      handleStepChange(2)
      setLocalStep2HighlightSeq(seq => seq + 1)
    }, [handleStepChange])

    useImperativeHandle(
      ref,
      () => ({
        copyPromptAndNext: handleCopyPromptAndNext,
        submitTree: () => customTreeRef.current?.submit()
      }),
      [handleCopyPromptAndNext]
    )

    return (
      <div className="flex-1 flex flex-col h-full overflow-hidden p-5 md:p-6 bg-background gap-4">
        {/* 顶部标题 + 4 步 Stepper 指示器 */}
        <div className="shrink-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg md:text-xl font-black tracking-tight flex items-center gap-2.5 min-w-0">
              <span className="p-1.5 rounded-xl bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 shrink-0">
                <MaterialIcon icon="travel_explore" className="text-lg" />
              </span>
              <span className="truncate">{t('外部 AI 生成目录结构')}</span>
              <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/20 shrink-0">
                {t('零 API 额度消耗')}
              </span>
            </h2>
            <span className="text-xs text-muted-foreground shrink-0">
              {t('已汇总当前 {count} 个待整理文件特征', { count: files.length })}
            </span>
          </div>

          <ExternalAiWizardStepper currentStep={activeStep} onStepChange={handleStepChange} />
        </div>

        {/* 当前步骤内容舞台 */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          {activeStep === 1 && (
            <section
              data-testid="external-ai-step-1"
              className="flex-1 min-h-0 flex flex-col bg-card rounded-2xl border border-border/60 p-5 shadow-xs overflow-hidden gap-3"
            >
              <div className="space-y-1 shrink-0">
                <h3 className="text-sm font-bold text-foreground">
                  {t('第 1 步：复制目录特征提示词')}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    '系统已根据当前待整理文件的类型分布与标签自动生成专属提示词。点击右上角面包屑栏的「复制提示词并下一步」，即可自动进入第 2 步选择外部 AI。'
                  )}
                </p>
              </div>

              <label
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer select-none min-w-0 shrink-0"
                title={t('脱敏，移除文件名（会降低AI对工作目录的理解）')}
              >
                <input
                  type="checkbox"
                  data-testid="external-ai-anonymize-checkbox"
                  checked={anonymizePrompt}
                  onChange={e => setAnonymizePrompt(e.target.checked)}
                  className="rounded border-border accent-primary h-3.5 w-3.5 cursor-pointer shrink-0"
                />
                <span className="truncate">
                  {t('脱敏，移除文件名（会降低AI对工作目录的理解）')}
                </span>
              </label>

              <div className="flex-1 min-h-0 relative rounded-xl border border-border/60 bg-background/50 overflow-hidden flex flex-col">
                {isGenerating ? (
                  <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground p-6">
                    <MaterialIcon icon="sync" className="text-2xl animate-spin text-primary/60" />
                    <span className="text-xs">{t('正在根据当前文件特征动态生成提示词...')}</span>
                  </div>
                ) : (
                  <Textarea
                    value={prompt}
                    readOnly
                    data-testid="external-ai-prompt-textarea"
                    className="flex-1 w-full p-4 font-mono text-xs leading-relaxed text-foreground bg-transparent resize-none border-0 focus-visible:ring-0 focus-visible:border-0 custom-scrollbar"
                  />
                )}
              </div>
            </section>
          )}

          {activeStep === 2 && (
            <section
              ref={step2Ref}
              tabIndex={-1}
              data-testid="external-ai-step-2"
              className="flex-1 min-h-0 flex flex-col bg-card rounded-2xl border border-border/60 p-5 shadow-xs overflow-y-auto gap-4 scroll-mt-4 focus:outline-none"
            >
              <div className="space-y-1 shrink-0">
                <h3 className="text-sm font-bold text-foreground">
                  {t('第 2 步：选择一个外部 AI 网页打开')}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    '点击下方任意外部 AI 助手，将在浏览器中打开对话网页并自动进入第 3 步操作演示；若你已自行打开，可直接点击右上角「已打开，下一步」。'
                  )}
                </p>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                {externalProviders.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectProvider(p.name, p.url)}
                    className="group flex items-center justify-between gap-2.5 p-3.5 rounded-xl border border-border/60 bg-background/60 hover:bg-primary/5 hover:border-primary/40 transition-all text-left cursor-pointer min-w-0 overflow-hidden shadow-xs"
                    title={p.url}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <MaterialIcon icon={p.icon} className="text-base" />
                      </div>
                      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 flex-1">
                        <span className="text-xs font-bold text-foreground group-hover:text-primary transition-colors shrink-0 max-w-full truncate">
                          {p.name}
                        </span>
                        {p.noLogin && (
                          <span
                            title={t('免登录')}
                            className="text-[10px] leading-tight font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 max-w-full truncate"
                          >
                            {t('免登录')}
                          </span>
                        )}
                      </span>
                    </div>
                    <MaterialIcon
                      icon="open_in_new"
                      className="text-sm text-muted-foreground group-hover:text-primary transition-colors shrink-0"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}

          {activeStep === 3 && (
            <section
              data-testid="external-ai-step-3"
              className="flex-1 min-h-0 flex flex-col items-center justify-center bg-card rounded-2xl border border-border/60 p-6 shadow-xs overflow-y-auto gap-4"
            >
              <div className="w-full max-w-[640px] space-y-1">
                <h3 className="text-sm font-bold text-foreground">
                  {t('第 3 步：在外部 AI 网页中粘贴提示词并获取回复')}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    '请切到刚打开的外部 AI 网页，粘贴提示词并发送。等待 AI 生成完整目录结构后复制其回复，再点击右上角面包屑栏的「我已获得外部AI回复的结果」。'
                  )}
                </p>
              </div>

              <ExternalAiPasteDemoSkeleton
                scene="directory-tree"
                selectedProviderName={selectedProviderName || undefined}
              />
            </section>
          )}

          {activeStep === 4 && (
            <section
              data-testid="external-ai-step-4"
              className="flex-1 min-h-0 flex flex-col overflow-hidden gap-2.5"
            >
              <div className="shrink-0 space-y-0.5 px-1">
                <h3 className="text-sm font-bold text-foreground">
                  {t('第 4 步：粘贴外部 AI 回复的目录结构')}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t(
                    '将外部 AI 生成的 Markdown 目录树粘贴到下方输入框，右侧将实时解析预览；确认无误后点击右上角「下一步：微调目录结构」。'
                  )}
                </p>
              </div>

              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <CustomTreeView
                  ref={customTreeRef}
                  embedded
                  initialName={initialName}
                  initialStrategy={initialStrategy}
                  workspaceDirectoryPath={workspaceDirectoryPath}
                  isExternalAi={true}
                  knownExternalPrompts={knownPrompts}
                  onPastedPromptDetected={handlePastedPromptInStep4}
                  onBack={onBack || (() => handleStepChange(3))}
                  onCanSubmitChange={onCanSubmitTreeChange}
                  onSubmit={(name, strategy, tree) => {
                    onSubmitTree?.(name, strategy, tree)
                  }}
                />
              </div>
            </section>
          )}
        </div>
      </div>
    )
  }
)
ExternalAiGuideView.displayName = 'ExternalAiGuideView'
