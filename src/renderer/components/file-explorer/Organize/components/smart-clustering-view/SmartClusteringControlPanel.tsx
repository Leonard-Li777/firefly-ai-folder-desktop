import React from 'react'
import { MaterialIcon, cn } from '../../../../../lib/utils'
import { Button } from '../../../../ui/button'
import { Slider } from '../../../../ui/slider'
import { PersistentTooltip } from '../../../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../../../constants/onboarding-badges'
import { Badge } from '../../../../ui/badge'
import { Textarea } from '../../../../ui/textarea'
import { t } from '@app/languages'
import {
  ClusteringMode,
  getMaxDepthLabel,
  getPresetExamplePrompts,
  getRootDirectoryLabel,
  getSimilarityLabel,
  getSubdirectoryLabel
} from './smart-clustering-helpers'

export interface SmartClusteringControlPanelProps {
  prompt: string
  onPromptChange: (value: string) => void
  onRequestClustering: (targetPrompt: string) => void
  isGenerating: boolean
  clusteringMode: ClusteringMode
  onModeChange: (mode: ClusteringMode) => void
  similarityThreshold: number
  onSimilarityChange: (value: number) => void
  maxDepth: number
  onMaxDepthChange: (value: number) => void
  maxRootDirectories: number
  onMaxRootDirectoriesChange: (value: number) => void
  maxSubdirectories: number
  onMaxSubdirectoriesChange: (value: number) => void
  autoRouteNewFiles: boolean
  onAutoRouteNewFilesChange: (checked: boolean) => void
  isTreeDirty: boolean
  onClearCustomizations: () => void
}

/**
 * 智能聚类左栏控制面板：意图输入、场景示例词、策略单选、四维滑块与自动归档开关
 */
export const SmartClusteringControlPanel: React.FC<SmartClusteringControlPanelProps> = ({
  prompt,
  onPromptChange,
  onRequestClustering,
  isGenerating,
  clusteringMode,
  onModeChange,
  similarityThreshold,
  onSimilarityChange,
  maxDepth,
  onMaxDepthChange,
  maxRootDirectories,
  onMaxRootDirectoriesChange,
  maxSubdirectories,
  onMaxSubdirectoriesChange,
  autoRouteNewFiles,
  onAutoRouteNewFilesChange,
  isTreeDirty,
  onClearCustomizations
}) => {
  const presetExamplePrompts = getPresetExamplePrompts()

  return (
    <div className="w-full md:w-88 lg:w-96 border-b md:border-b-0 md:border-r border-border/60 bg-muted/20 flex flex-col shrink-0 p-5 space-y-5 overflow-y-auto">
      <div className="space-y-2">
        <h3 className="text-lg font-bold text-foreground tracking-tight">{t('智能聚类')}</h3>
      </div>

      {/* 提示词输入区域 */}
      <div className="space-y-3">
        <label className="text-xs font-semibold text-foreground/90 flex items-center justify-between">
          <span>{t('整理意图或主题 (可选)')}</span>
          {prompt && (
            <button
              type="button"
              onClick={() => {
                onPromptChange('')
                onRequestClustering('')
              }}
              className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
            >
              {t('清空')}
            </button>
          )}
        </label>
        <Textarea
          value={prompt}
          onChange={e => onPromptChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              onRequestClustering(prompt)
            }
          }}
          placeholder={t('如：按年份和财务归类、项目文档归档... ')}
          className="min-h-[40px] text-xs resize-none bg-card dark:bg-card text-foreground border-border/90 dark:border-white/15 hover:border-primary/50 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:ring-offset-0 shadow-sm transition-colors"
        />
        <Button
          onClick={() => onRequestClustering(prompt)}
          disabled={isGenerating}
          size="sm"
          className="w-full h-8 text-xs font-semibold bg-primary hover:bg-primary/90 text-primary-foreground flex items-center justify-center gap-1.5 shadow-xs"
        >
          <MaterialIcon
            icon={isGenerating ? 'sync' : 'auto_fix_high'}
            className={cn('text-sm', isGenerating && 'animate-spin')}
          />
          <span>{isGenerating ? t('正在聚类分析...') : t('重新生成聚类')}</span>
        </Button>
      </div>

      {/* 6 组精选场景示例词 */}
      <div className="space-y-2.5 pt-2 border-t border-border/40">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground/80">
            {t('精选示例 (点击一键填入)')}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {presetExamplePrompts.map((ex, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => onRequestClustering(ex)}
              className="text-[11px] px-2.5 py-1 rounded-lg border border-border/70 bg-card hover:border-blue-500/50 hover:bg-blue-500/5 hover:text-blue-600 dark:hover:text-blue-400 transition-all text-left flex items-center gap-1 shadow-2xs"
            >
              <MaterialIcon icon="lightbulb" className="text-xs text-amber-500 shrink-0" />
              <span>{ex}</span>
            </button>
          ))}
        </div>
      </div>

      {/* 四维聚类调节滑块面板 */}
      <div className="space-y-3.5 pt-3 pb-1 border-t border-border/40">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground/85 flex items-center gap-1">
            <MaterialIcon icon="tune" className="text-xs text-primary" />
            {t('结构与聚类参数微调')}
          </span>
        </div>

        {/* 聚类策略模式三选一胶囊单选控件 (Segmented Control) */}
        <div className="space-y-1.5">
          <div className="flex items-start justify-between gap-2 text-xs">
            <span className="text-muted-foreground shrink-0 whitespace-nowrap">
              {t('聚类策略')}
            </span>
            <span className="text-[11px] text-muted-foreground/70 text-right leading-snug min-w-0">
              {clusteringMode === 'precise' && t('单轮单阈值，不降级')}
              {clusteringMode === 'balanced' && t('降级车门焊死，仅抱团')}
              {clusteringMode === 'complete' && t('降级吸收+抱团，全收纳')}
            </span>
          </div>
          <div
            role="radiogroup"
            aria-label={t('聚类策略')}
            className="grid grid-cols-3 gap-1 p-1 bg-muted/60 rounded-xl border border-border/50 text-xs"
          >
            <button
              type="button"
              disabled={isGenerating}
              role="radio"
              aria-checked={clusteringMode === 'precise'}
              onClick={() => onModeChange('precise')}
              className={cn(
                'min-w-0 overflow-hidden py-1.5 px-1.5 rounded-lg text-center transition-all flex items-center justify-center gap-1 text-xs leading-tight select-none',
                clusteringMode === 'precise'
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              title={t(
                '🎯 精准严谨：单轮严格按相似度基准聚类，不触发任何降级，未达到阈值的文件全量归入「未归类」'
              )}
            >
              <span className="shrink-0">🎯</span>
              <span className="truncate">{t('精准严谨')}</span>
            </button>
            <button
              type="button"
              disabled={isGenerating}
              role="radio"
              aria-checked={clusteringMode === 'balanced'}
              onClick={() => onModeChange('balanced')}
              className={cn(
                'min-w-0 overflow-hidden py-1.5 px-1.5 rounded-lg text-center transition-all flex items-center justify-center gap-1 text-xs leading-tight select-none',
                clusteringMode === 'balanced'
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              title={t(
                '⭐ 平衡推荐：多轮阶梯降级且车门焊死，降级文件绝不掺入已有目录，仅自行抱团；同名同路径自然汇入'
              )}
            >
              <span className="shrink-0">⭐</span>
              <span className="truncate">{t('平衡推荐')}</span>
            </button>
            <button
              type="button"
              disabled={isGenerating}
              role="radio"
              aria-checked={clusteringMode === 'complete'}
              onClick={() => onModeChange('complete')}
              className={cn(
                'min-w-0 overflow-hidden py-1.5 px-1.5 rounded-lg text-center transition-all flex items-center justify-center gap-1 text-xs leading-tight select-none',
                clusteringMode === 'complete'
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
              title={t(
                '📦 全量收纳：阶梯降级双引擎（种子内向吸收 + 剩余抱团），最大化收敛消灭未归类文件'
              )}
            >
              <span className="shrink-0">📦</span>
              <span className="truncate">{t('全量收纳')}</span>
            </button>
          </div>
        </div>

        {/* 1. 相似度基准 (0%..=100%) */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{t('相似度基准')}</span>
            <Badge variant="outline" className="text-[11px] h-5 px-1.5 font-mono">
              {getSimilarityLabel(similarityThreshold)}
            </Badge>
          </div>
          <PersistentTooltip
            mode="badge"
            id={ONBOARDING_BADGES.SMART_CLUSTER_SIMILARITY.id}
            step={ONBOARDING_BADGES.SMART_CLUSTER_SIMILARITY.step}
            position={ONBOARDING_BADGES.SMART_CLUSTER_SIMILARITY.position}
            triggerClassName="w-full"
          >
            <Slider
              min={0}
              max={100}
              step={5}
              value={similarityThreshold}
              disabled={isGenerating}
              onChange={onSimilarityChange}
            />
          </PersistentTooltip>
          <div className="flex justify-between text-[10px] text-muted-foreground/60 px-0.5">
            <span>0% ({t('松散')})</span>
            <span>60% ({t('标准')})</span>
            <span>100% ({t('精细')})</span>
          </div>
        </div>

        {/* 2. 目录层级深度 (1..=10) */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{t('目录层级深度')}</span>
            <Badge variant="outline" className="text-[11px] h-5 px-1.5 font-mono">
              {getMaxDepthLabel(maxDepth)}
            </Badge>
          </div>
          <Slider
            min={1}
            max={10}
            step={1}
            value={maxDepth}
            disabled={isGenerating}
            onChange={onMaxDepthChange}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground/60 px-0.5">
            <span>1</span>
            <span>3 ({t('默认')})</span>
            <span>10</span>
          </div>
        </div>

        {/* 3. 根目录数上限 (1..=100) */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{t('根目录数上限')}</span>
            <Badge variant="outline" className="text-[11px] h-5 px-1.5 font-mono">
              {getRootDirectoryLabel(maxRootDirectories)}
            </Badge>
          </div>
          <Slider
            min={1}
            max={100}
            step={1}
            value={maxRootDirectories}
            disabled={isGenerating}
            onChange={onMaxRootDirectoriesChange}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground/60 px-0.5">
            <span>1</span>
            <span>5 ({t('默认')})</span>
            <span>100</span>
          </div>
        </div>

        {/* 4. 子目录数上限 (0..=100) */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{t('子目录数上限')}</span>
            <Badge variant="outline" className="text-[11px] h-5 px-1.5 font-mono">
              {getSubdirectoryLabel(maxSubdirectories)}
            </Badge>
          </div>
          <Slider
            min={0}
            max={100}
            step={1}
            value={maxSubdirectories}
            disabled={isGenerating}
            onChange={onMaxSubdirectoriesChange}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground/60 px-0.5">
            <span>{t('仅一级')}</span>
            <span>5 ({t('默认')})</span>
            <span>100</span>
          </div>
        </div>

        {/* V3 §5.3 (T9)：新文件自动按此结构归类可选开关（默认关闭） */}
        <label className="flex items-center gap-2 pt-2 border-t border-border/40 text-xs text-foreground/85 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={autoRouteNewFiles}
            onChange={e => onAutoRouteNewFilesChange(e.target.checked)}
            className="rounded border-border text-primary focus:ring-primary"
          />
          <span>{t('新文件自动按此结构归类')}</span>
        </label>
      </div>

      {/* 脏状态与手动微调保留提示栏 */}
      {isTreeDirty && (
        <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <MaterialIcon icon="edit_note" className="text-sm shrink-0" />
            <span className="truncate">
              {t('已手动微调目录树，重新聚类将自动融合保留修改。')}
            </span>
          </div>
          <button
            onClick={onClearCustomizations}
            className="text-[11px] underline hover:text-amber-700 dark:hover:text-amber-300 shrink-0 cursor-pointer"
          >
            {t('清空微调')}
          </button>
        </div>
      )}
    </div>
  )
}
