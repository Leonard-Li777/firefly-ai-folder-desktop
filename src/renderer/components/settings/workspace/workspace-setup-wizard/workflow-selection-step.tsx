import { useMemo, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { WorkflowCategory } from '@firefly/types'
import type { PreviewNode } from '@firefly/shared'
import { Button } from '../../../ui/button'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { localizeNamingTemplateSlots } from '../../../../lib/localize-naming-template'
import { useLocalizedNamingTemplateAliases } from '../../../../lib/use-localized-naming-template'
import { t } from '@app/languages'
import {
  Sparkles,
  CheckCircle2,
  ArrowRight,
  Filter,
  Tag,
  FolderTree,
  ShieldCheck
} from 'lucide-react'
import {
  extractWorkflowIncludedExtensions,
  getPersonaLabels,
  getWorkflowCategories,
  getWorkflowIconComponent
} from './helpers'
import { PreviewTreeNodeView } from './preview-tree-node-view'
import type { ScoreMapEntry } from './types'

interface WorkflowSelectionStepProps {
  currentStep: 1 | 2
  top1Recommendation: any | null
  isTopRecommendationHighlighted: boolean
  workflows: any[]
  displayedWorkflows: any[]
  activeCategory: WorkflowCategory | 'all'
  setActiveCategory: Dispatch<SetStateAction<WorkflowCategory | 'all'>>
  selectedWorkflowId: string
  setSelectedWorkflowId: Dispatch<SetStateAction<string>>
  hasUserInteractedRef: MutableRefObject<boolean>
  scoreMap: Map<string, ScoreMapEntry>
  previewTreeNodes: PreviewNode[]
  selectedNamingTemplate: string
  selectedWorkflow: any
  isShowingAllWorkflows: boolean
  setIsShowingAllWorkflows: Dispatch<SetStateAction<boolean>>
  setCurrentStep: Dispatch<SetStateAction<1 | 2>>
}

export const WorkflowSelectionStep = ({
  currentStep,
  top1Recommendation,
  isTopRecommendationHighlighted,
  workflows,
  displayedWorkflows,
  activeCategory,
  setActiveCategory,
  selectedWorkflowId,
  setSelectedWorkflowId,
  hasUserInteractedRef,
  scoreMap,
  previewTreeNodes,
  selectedNamingTemplate,
  selectedWorkflow,
  isShowingAllWorkflows,
  setIsShowingAllWorkflows,
  setCurrentStep
}: WorkflowSelectionStepProps) => {
  const workflowTemplatesForAliases = useMemo(
    () => displayedWorkflows.map(wf => wf.naming_template || wf.naming_pattern),
    [displayedWorkflows]
  )
  const namingTemplateAliasMap = useLocalizedNamingTemplateAliases(workflowTemplatesForAliases)

  return (
    <>
      {/* ================= 步骤 1 专属：推荐首选通栏横幅 (在第 2 步隐藏) ================= */}
      {currentStep === 1 && top1Recommendation && (
        <div
          className={cn(
            'px-3 py-2 rounded-lg border flex items-center justify-between gap-3 shrink-0 shadow-2xs transition-colors',
            isTopRecommendationHighlighted
              ? 'border-primary/40 bg-gradient-to-r from-primary/15 via-primary/10 to-transparent ring-1 ring-primary/20'
              : 'border-border/50 bg-muted/30'
          )}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={cn(
                'w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold shrink-0 shadow-2xs',
                isTopRecommendationHighlighted
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground'
              )}
            >
              ★
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span
                  className={cn(
                    'text-[11px] font-bold px-2 py-0.2 rounded-full shadow-2xs',
                    isTopRecommendationHighlighted
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground'
                  )}
                >
                  {isTopRecommendationHighlighted
                    ? `🔥 ${t('推荐首选 · 实测 {score} 分', { score: top1Recommendation.score })}`
                    : top1Recommendation.score >= 70
                      ? `★ ${t('参考首选 · 实测 {score} 分', { score: top1Recommendation.score })}`
                      : `💡 ${t('建议方案 · 契合度较低 ({score}分)', { score: top1Recommendation.score })}`}
                </span>
                <h4 className="text-xs sm:text-sm font-bold text-foreground truncate">
                  {top1Recommendation.name}
                </h4>
                <span className="text-[11px] px-1.5 py-0.2 rounded bg-muted text-muted-foreground font-medium">
                  {getPersonaLabels()[top1Recommendation?.persona] || top1Recommendation?.persona}
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground truncate mt-0.5 leading-tight">
                {top1Recommendation.matchReason || top1Recommendation.summary}
              </p>
            </div>
          </div>

          <Button
            type="button"
            size="sm"
            variant="default"
            onClick={() => {
              hasUserInteractedRef.current = true
              setSelectedWorkflowId(top1Recommendation.id)
              setCurrentStep(2)
            }}
            className="h-7 px-3 text-xs font-bold bg-primary hover:bg-primary/90 text-primary-foreground shrink-0 shadow-xs"
          >
            <span>{t('采纳此推荐')}</span>
            <ArrowRight className="w-3 h-3 ml-1" />
          </Button>
        </div>
      )}

      {/* ========== 步骤 1 视图：选择工作流 (左右分栏；min-h-[240px] 兜底防小屏压扁) ========== */}
      <div className="flex-1 flex min-h-[240px] gap-3 overflow-hidden">
        {/* 左侧：工作流分类与卡片列表 */}
        <div className="flex-1 min-w-0 flex flex-col h-full min-h-0 overflow-y-auto p-0.5 space-y-2">
          {/* 分类 Tab（首位展示“全部”） */}
          <div className="flex items-center justify-between flex-wrap gap-1.5 shrink-0">
            <span className="text-xs font-bold text-foreground">{t('全场景官方工作流矩阵库')}</span>

            <div className="flex items-center flex-wrap p-0.5 bg-muted/60 rounded-lg border border-border/60 gap-0.5">
              {getWorkflowCategories(workflows).map(cat => {
                const isActive = activeCategory === cat.id
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setActiveCategory(cat.id)}
                    className={cn(
                      'px-2 py-0.5 rounded-md text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer select-none',
                      isActive
                        ? 'bg-card text-foreground shadow-2xs border border-border'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <MaterialIcon icon={cat.icon} className="text-[11px]" />
                    <span>{cat.name}</span>
                    <span
                      className={cn(
                        'text-[10px] px-1 py-0.2 rounded-full font-mono',
                        isActive ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
                      )}
                    >
                      {cat.count}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 工作流卡片列表 */}
          <div className="grid grid-cols-1 gap-2">
            {displayedWorkflows.map(wf => {
              const isSelected = selectedWorkflowId === wf.id
              const rec = scoreMap.get(wf.id)
              const IconComp = getWorkflowIconComponent(wf.id)

              return (
                <div
                  key={wf.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    hasUserInteractedRef.current = true
                    setSelectedWorkflowId(wf.id)
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      hasUserInteractedRef.current = true
                      setSelectedWorkflowId(wf.id)
                    }
                  }}
                  className={cn(
                    'relative flex flex-col p-2.5 rounded-lg border text-left cursor-pointer transition-all duration-200 select-none group',
                    isSelected
                      ? 'bg-primary/5 dark:bg-primary/10 border-primary shadow-xs ring-2 ring-primary/80'
                      : 'bg-card hover:bg-muted/40 border-border/80 hover:border-border'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div
                        className={cn(
                          'w-7 h-7 rounded-md flex items-center justify-center transition-colors shrink-0',
                          isSelected
                            ? 'bg-primary text-primary-foreground shadow-xs'
                            : 'bg-muted text-muted-foreground group-hover:text-foreground'
                        )}
                      >
                        <IconComp className="w-3.5 h-3.5" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h5 className="font-bold text-xs sm:text-[13px] leading-snug truncate text-foreground">
                            {wf.name}
                          </h5>
                          <span className="text-[10px] font-medium text-muted-foreground bg-muted px-1.5 py-0.2 rounded">
                            {getPersonaLabels()[wf?.persona] || wf?.persona}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {rec && rec.score >= 60 && (
                        <span className="flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                          <Sparkles className="w-2.5 h-2.5 fill-current" />
                          <span>{rec.score}%</span>
                        </span>
                      )}
                      {isSelected ? (
                        <span className="text-primary font-bold flex items-center gap-1 text-xs">
                          <CheckCircle2 className="w-3.5 h-3.5 fill-current" />
                          <span className="hidden sm:inline">{t('已选中')}</span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground/50 group-hover:text-foreground text-[11px] transition-colors">
                          {t('选择')}
                        </span>
                      )}
                    </div>
                  </div>

                  <p className="text-[11px] text-muted-foreground leading-snug mt-1 line-clamp-1">
                    {rec?.matchReason || wf.summary}
                  </p>

                  {(() => {
                    const includedExts = extractWorkflowIncludedExtensions(wf)
                    const rawWfNamingTemplate = wf.naming_template || wf.naming_pattern
                    const wfNamingTemplate = rawWfNamingTemplate
                      ? localizeNamingTemplateSlots(rawWfNamingTemplate, {
                          aliasMap: namingTemplateAliasMap
                        })
                      : ''
                    return (
                      <div className="mt-1.5 pt-1 border-t border-border/40 text-[11px] flex items-center justify-between text-muted-foreground gap-2">
                        <div className="min-w-0 flex items-center gap-1 flex-wrap">
                          <span className="font-semibold text-emerald-600 dark:text-emerald-400 shrink-0 flex items-center gap-1">
                            <Filter className="w-3 h-3 shrink-0" />
                            {t('包含扩展名:')}
                          </span>
                          {includedExts.length > 0 ? (
                            <div className="flex items-center gap-1 flex-wrap">
                              {includedExts.slice(0, 5).map(ext => (
                                <span
                                  key={ext}
                                  className="px-1 py-0.2 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 font-mono text-[10px]"
                                >
                                  {ext}
                                </span>
                              ))}
                              {includedExts.length > 5 && (
                                <span className="text-[10px] font-mono text-muted-foreground">
                                  +{includedExts.length - 5}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-[11px] text-muted-foreground">
                              {t('全部受管格式')}
                            </span>
                          )}
                        </div>
                        {wfNamingTemplate && (
                          <div
                            className="truncate max-w-[140px] flex items-center gap-1 font-mono text-[10px] text-muted-foreground/70 hidden sm:flex shrink-0"
                            title={wfNamingTemplate}
                          >
                            <Tag className="w-3 h-3 text-primary/70 shrink-0" />
                            <span className="truncate">{wfNamingTemplate}</span>
                          </div>
                        )}
                      </div>
                    )
                  })()}
                </div>
              )
            })}
          </div>

          {/* 列表底部：展开 70 套工作流切换按钮 (Ticket 04 AC-4.2) */}
          <div className="pt-1 text-center shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsShowingAllWorkflows(!isShowingAllWorkflows)}
              className="w-full h-8 py-1.5 rounded-lg border border-border hover:bg-muted/40 text-xs font-semibold text-foreground flex items-center justify-center gap-2 cursor-pointer shadow-2xs"
            >
              <span>{isShowingAllWorkflows ? '▲' : '▼'}</span>
              <span>
                {isShowingAllWorkflows
                  ? t('收起工作流列表 (仅展示推荐)')
                  : t('展示所有工作流 (共 {count} 套)', { count: workflows.length || 70 })}
              </span>
            </Button>
          </div>
        </div>

        {/* 右侧：纯函数单点原型目录树预览 (响应式宽度，小屏不挤占左侧列表) */}
        <div className="w-[260px] md:w-[300px] lg:w-[340px] xl:w-[370px] shrink-0 h-full min-h-0 flex flex-col rounded-lg border border-[var(--surface-band-border)] bg-[var(--surface-sidebar)] p-2.5 overflow-hidden shadow-2xs space-y-2">
          <div className="space-y-0.5 pb-1.5 border-b border-border/60 shrink-0">
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-foreground truncate">
                <FolderTree className="w-3.5 h-3.5 text-primary shrink-0" />
                <span>{t('预期整理目录结构')}</span>
              </div>
              <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded bg-primary/10 text-primary border border-primary/20 shrink-0">
                {getPersonaLabels()[selectedWorkflow?.persona] || selectedWorkflow?.persona}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground leading-tight line-clamp-1">
              {t('选用「{name}」将自动为您构建以下标准归档结构：', {
                name: selectedWorkflow.name
              })}
            </p>
          </div>

          {/* 树状目录预览 (带命名原型) */}
          <div className="flex-1 overflow-y-auto pr-1 min-h-0 bg-card rounded-md border border-[var(--surface-band-border)] p-2 shadow-2xs">
            {previewTreeNodes.length > 0 ? (
              <div className="space-y-0.5">
                {previewTreeNodes.map((rootNode, idx) => (
                  <PreviewTreeNodeView
                    key={`${rootNode.name}-${idx}`}
                    node={rootNode}
                    isRoot={true}
                    namingTemplate={selectedNamingTemplate}
                  />
                ))}
              </div>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
                {t('暂无目录结构预览')}
              </div>
            )}
          </div>

          {/* 安全无损提示 */}
          <div className="flex items-start gap-1.5 pt-0.5 text-[10px] text-muted-foreground shrink-0 leading-snug">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.2" />
            <span>
              {t('安全无损：通过虚拟标签树进行整理归档，绝不会物理移动或破坏您的原始磁盘文件。')}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
