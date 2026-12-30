import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { t } from '@app/languages'
import { Button } from '../../../ui/button'
import { toast } from '../../../common/Toast'
import { openExternalLink } from '../../../../lib/external-link'
import {
  DEFAULT_PAGE_VISIBLE_EXTERNAL_AI_COUNT,
  getExternalAiProviders
} from '../../../../lib/external-ai-providers'
import { useStepFocusHighlight } from '../../../../lib/external-ai-prompt-guard'
import { LogCategory, logger } from '@firefly/shared'

interface ExternalAiGuideViewProps {
  files: any[]
  highFrequencyTags?: any
  workspaceDirectoryPath?: string
  onNextStep?: () => void
  /** 当第 1 步提示词生成或更新时通知父组件缓存，供第 3 步防误贴校验 */
  onPromptChange?: (prompt: string) => void
  /** 递增序号 > 0 时自动滚动并高亮聚焦第 2 步外部 AI 链接区 */
  highlightStep2Seq?: number
  /** 第 2 步高亮聚焦淡出完成回调 */
  onStep2HighlightComplete?: (completedSeq: number) => void
}

export const ExternalAiGuideView: React.FC<ExternalAiGuideViewProps> = ({
  files = [],
  highFrequencyTags,
  onNextStep,
  onPromptChange,
  highlightStep2Seq = 0,
  onStep2HighlightComplete
}) => {
  const [promptText, setPromptText] = useState('')
  const [isLoadingPrompt, setIsLoadingPrompt] = useState(true)
  const [copied, setCopied] = useState(false)
  const [anonymizePrompt, setAnonymizePrompt] = useState(false)
  const [showAllProviders, setShowAllProviders] = useState(false)
  const step2Ref = useRef<HTMLElement | null>(null)
  const onPromptChangeRef = useRef(onPromptChange)
  onPromptChangeRef.current = onPromptChange

  useStepFocusHighlight(step2Ref, highlightStep2Seq, onStep2HighlightComplete)

  const aiPlatforms = useMemo(() => getExternalAiProviders(t), [])
  const visiblePlatforms = showAllProviders
    ? aiPlatforms
    : aiPlatforms.slice(0, DEFAULT_PAGE_VISIBLE_EXTERNAL_AI_COUNT)
  const hiddenProviderCount = Math.max(
    0,
    aiPlatforms.length - DEFAULT_PAGE_VISIBLE_EXTERNAL_AI_COUNT
  )

  const generatePrompt = useCallback(async () => {
    setIsLoadingPrompt(true)
    try {
      const sampleNames: string[] = []
      const extCounts: Record<string, number> = {}

      files.forEach(f => {
        const rawName = (f as any).smartName || (f as any).name || (f as any).originalPath || ''
        const name = rawName.split(/[\\/]/).pop() || rawName
        const ext = name.includes('.') ? '.' + name.split('.').pop()?.toLowerCase() : 'unknown'
        extCounts[ext] = (extCounts[ext] || 0) + 1
      })

      if (!anonymizePrompt) {
        const shuffled = [...files].sort(() => 0.5 - Math.random())
        shuffled.slice(0, 30).forEach(f => {
          const rawName = (f as any).smartName || (f as any).name || (f as any).originalPath || ''
          const n = rawName.split(/[\\/]/).pop() || rawName
          if (n) sampleNames.push(n)
        })
      }

      const extSummary = Object.entries(extCounts)
        .map(([ext, count]) => `${ext} (${count})`)
        .join(', ')

      const tagsArray =
        highFrequencyTags instanceof Set
          ? Array.from(highFrequencyTags)
          : Array.isArray(highFrequencyTags)
            ? highFrequencyTags
            : []
      const tagsList = tagsArray.slice(0, 20).join(', ')

      const totalFiles = files.length
      const totalDirCount = Math.min(30, Math.max(6, Math.round(Math.sqrt(totalFiles || 0))))

      const text =
        (await window.electronAPI?.virtualDirectory.generateExternalDirectoryPlanPrompt({
          fileCount: totalFiles,
          totalDirCount,
          fileTypeDistribution: extSummary,
          tagsSection: tagsList ? `\n${t('- 高频特征标签：')}${tagsList}` : '',
          fileStructurePreview: anonymizePrompt ? '' : sampleNames.join('\n'),
          anonymize: anonymizePrompt
        })) || ''

      setPromptText(text)
      if (text) onPromptChangeRef.current?.(text)
    } catch (err) {
      logger.warn(LogCategory.FILE_ORGANIZATION, '生成外部AI提示词失败:', err)
      toast.error(t('生成提示词失败，请重试'))
    } finally {
      setIsLoadingPrompt(false)
    }
  }, [files, highFrequencyTags, anonymizePrompt])

  useEffect(() => {
    generatePrompt()
  }, [generatePrompt])

  const handleCopy = async () => {
    if (!promptText) return
    try {
      await navigator.clipboard.writeText(promptText)
      onPromptChangeRef.current?.(promptText)
      setCopied(true)
      toast.success(t('提示词已复制到剪贴板，可直接粘贴到外部 AI'))
      setTimeout(() => setCopied(false), 2500)
    } catch {
      toast.error(t('复制失败，请手动全选复制'))
    }
  }

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden p-6 md:p-8 bg-background">
      {/* 头部标题 */}
      <div className="mb-4 shrink-0">
        <div className="min-w-0">
          <h2 className="text-xl md:text-2xl font-black tracking-tight flex items-center gap-2.5 flex-nowrap min-w-0 overflow-hidden">
            <span className="p-2 rounded-xl bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 shrink-0">
              <MaterialIcon icon="travel_explore" className="text-xl" />
            </span>
            <span className="truncate min-w-0 i18n-truncate" title={t('外部 AI 生成目录结构')}>
              {t('外部 AI 生成目录结构')}
            </span>
            <span
              className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border border-cyan-500/20 shrink-0 max-w-[40%] truncate i18n-truncate"
              title={t('借力外部大模型')}
            >
              {t('借力外部大模型')}
            </span>
          </h2>
          <p
            className="text-xs text-muted-foreground mt-1 truncate i18n-truncate"
            title={t(
              '无需消耗本地硬件算力，将当前文件特征提示词发送给外部大模型规划，生成后一键导入'
            )}
          >
            {t('无需消耗本地硬件算力，将当前文件特征提示词发送给外部大模型规划，生成后一键导入')}
          </p>
        </div>
      </div>

      {/* 主体左右双栏三步统一引导（左 1 -> 右上 2 -> 右下 3） */}
      <div className="flex-1 min-h-0 rounded-2xl border border-border/60 bg-card shadow-xs overflow-y-auto lg:overflow-hidden grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-border/60">
        {/* 左栏：第 1 步 复制提示词 */}
        <section
          data-testid="external-ai-step-1"
          className="lg:col-span-7 p-5 flex flex-col gap-3 min-h-0 lg:overflow-hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 min-h-8 shrink-0">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <h3 className="flex items-center gap-2 text-sm font-bold text-foreground min-w-0">
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                  1
                </span>
                <span className="truncate i18n-truncate">{t('复制目录整理提示词')}</span>
              </h3>
              <span className="text-[10px] text-muted-foreground font-mono bg-muted/60 px-2 py-0.5 rounded i18n-expand-fit">
                {files.length} {t('个待整理文件')}
              </span>
            </div>

            <Button
              type="button"
              size="sm"
              data-testid="external-ai-copy-btn"
              onClick={handleCopy}
              disabled={isLoadingPrompt || !promptText}
              className={cn(
                'rounded-xl text-xs gap-1.5 h-8 font-bold shadow-xs transition-all i18n-expand-fit',
                copied
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'bg-primary text-primary-foreground hover:bg-primary/95'
              )}
            >
              <MaterialIcon icon={copied ? 'done' : 'content_copy'} className="text-xs" />
              <span>{copied ? t('已复制') : t('一键复制提示词')}</span>
            </Button>
          </div>

          <label
            className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer select-none min-w-0 shrink-0"
            title={t('脱敏，移除文件名（会降低AI对工作目录的理解）')}
          >
            <input
              type="checkbox"
              data-testid="external-ai-anonymize-checkbox"
              checked={anonymizePrompt}
              onChange={e => setAnonymizePrompt(e.target.checked)}
              className="rounded border-border accent-primary h-3.5 w-3.5 cursor-pointer shrink-0"
            />
            <span className="truncate">{t('脱敏，移除文件名（会降低AI对工作目录的理解）')}</span>
          </label>

          <div className="flex-1 min-h-[220px] lg:min-h-0 relative rounded-xl border border-border/60 bg-background/90 overflow-hidden flex flex-col">
            {isLoadingPrompt ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground">
                <MaterialIcon icon="sync" className="text-2xl animate-spin text-primary" />
                <span className="text-xs">{t('正在分析文件特征并装配提示词...')}</span>
              </div>
            ) : (
              <textarea
                readOnly
                aria-label={t('当前文件画像提示词预览')}
                value={promptText}
                className="flex-1 w-full p-4 font-mono text-xs leading-relaxed text-foreground bg-transparent resize-none focus:outline-hidden custom-scrollbar"
                placeholder={t('提示词加载中...')}
              />
            )}
          </div>
          <p className="text-[11px] text-muted-foreground/80 px-0.5 shrink-0">
            {t('提示词中已明确约束外部 AI 首行输出【虚拟目录名称：xxxx】，导入时将自动识别。')}
          </p>
        </section>

        {/* 右栏：第 2 步 打开外部 AI + 第 3 步 进入下一步导入 */}
        <div className="lg:col-span-5 p-5 flex flex-col gap-5 min-h-0 lg:overflow-y-auto custom-scrollbar">
          {/* 第 2 步：打开外部 AI 助手 */}
          <section
            ref={step2Ref}
            tabIndex={-1}
            data-testid="external-ai-step-2"
            className="flex flex-col gap-3 pb-5 border-b border-border/60 shrink-0 scroll-mt-4 focus:outline-none"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 min-h-8">
              <h3 className="flex items-center gap-2 text-sm font-bold text-foreground min-w-0">
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                  2
                </span>
                <span className="truncate i18n-truncate">{t('打开外部 AI 助手')}</span>
              </h3>
              <span className="text-[11px] text-muted-foreground shrink-0">
                {t('点击在默认浏览器打开')}
              </span>
            </div>

            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('打开常用外部大模型对话窗口，粘贴提示词发送并等待生成目录结构方案：')}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {visiblePlatforms.map(p => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => openExternalLink(p.url)}
                  title={p.url}
                  className="group cursor-pointer rounded-xl p-3 border border-border/60 bg-muted/15 hover:bg-muted/40 hover:border-primary/40 transition-all flex items-center justify-between gap-2 text-left select-none min-w-0 overflow-hidden"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <div className="w-7 h-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 border border-primary/20 group-hover:scale-105 transition-transform">
                      <MaterialIcon icon={p.icon} className="text-sm" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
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
                      </div>
                      <p className="text-[10px] text-muted-foreground truncate mt-0.5">{p.desc}</p>
                    </div>
                  </div>
                  <MaterialIcon
                    icon="launch"
                    className="text-xs text-muted-foreground/60 group-hover:text-primary transition-colors shrink-0"
                  />
                </button>
              ))}
            </div>

            {hiddenProviderCount > 0 && (
              <button
                type="button"
                data-testid="external-ai-more-providers-btn"
                aria-expanded={showAllProviders}
                onClick={() => setShowAllProviders(prev => !prev)}
                className="self-start inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-primary transition-colors cursor-pointer"
              >
                <span>
                  {showAllProviders
                    ? t('收起更多')
                    : `${t('更多服务商')} (+${hiddenProviderCount})`}
                </span>
                <MaterialIcon
                  icon={showAllProviders ? 'expand_less' : 'expand_more'}
                  className="text-sm"
                />
              </button>
            )}
          </section>

          {/* 第 3 步：确认已生成并进入下一步导入 */}
          <section data-testid="external-ai-step-3" className="flex flex-col gap-3 shrink-0">
            <div className="flex items-center gap-2 min-h-8">
              <h3 className="flex items-center gap-2 text-sm font-bold text-foreground min-w-0">
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                  3
                </span>
                <span className="truncate i18n-truncate">{t('导入生成的目录结构')}</span>
              </h3>
            </div>

            <p className="text-xs text-muted-foreground leading-relaxed">
              {t('复制外部 AI 返回的满意目录结构后，点击下方按钮进入下一步导入并完成快速归类。')}
            </p>

            <Button
              type="button"
              data-testid="external-ai-next-step-btn"
              onClick={onNextStep}
              disabled={!onNextStep}
              title={t('外部 AI 已生成目录结构，下一步')}
              className="w-full min-h-10 h-auto py-2.5 px-4 rounded-xl text-xs font-bold gap-2 bg-primary text-primary-foreground hover:bg-primary/90 shadow-md shadow-primary/15 whitespace-normal text-center leading-snug"
            >
              <MaterialIcon icon="file_download" className="text-base shrink-0" />
              <span>{t('外部 AI 已生成目录结构，下一步')}</span>
              <MaterialIcon icon="arrow_forward" className="text-sm shrink-0" />
            </Button>
          </section>
        </div>
      </div>
    </div>
  )
}
