import React, { useState } from 'react'
import { OrganizeMode } from '../types'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { t } from '@app/languages'
import { useSettingsStore } from '../../../../stores/settings-store'
import { toast } from '../../../common/Toast'
import { HintBanner } from '../../../ui/hint-banner'
import { Button } from '../../../ui/button'
import { DEFAULT_ORGANIZE_CAPACITY_LIMIT } from '@firefly/shared'

export function ModeSelectView({
  onSelectMode,
  hasVirtualDirectories = false,
  virtualDirectories = [],
  boundWorkflow = null,
  onSelectIncrementalVd,
  onSelectDraftVDir,
  onDeleteDraftVDir,
  totalFileCount = 0,
  hintThreshold = DEFAULT_ORGANIZE_CAPACITY_LIMIT,
  onGoToFilterFiles
}: {
  organizeMode?: OrganizeMode
  onSelectMode: (mode: OrganizeMode) => void
  hasVirtualDirectories?: boolean
  virtualDirectories?: Array<{
    id: number
    name: string
    source?: string
    fileCount?: number
    unclassifiedCount?: number
    dirCount?: number
    directoryCount?: number
  }>
  boundWorkflow?: {
    id: string
    name: string
    presetDirectoryTree?: any[]
    preset_directory_tree?: any
  } | null
  onSelectIncrementalVd?: (vdId: number) => void
  onSelectDraftVDir?: (vdId: number) => void
  onDeleteDraftVDir?: (vdId: number) => void
  totalFileCount?: number
  hintThreshold?: number
  onGoToFilterFiles?: () => void
}) {
  const aiServiceMode = useSettingsStore(s => s.config?.aiServiceMode) ?? 'local'
  const isAdvancedAiEnabled = aiServiceMode !== 'disabled'
  const [isLargeHintDismissed, setIsLargeHintDismissed] = useState(false)
  const showLargeScaleHint = totalFileCount > hintThreshold && !isLargeHintDismissed

  const handleCardKeyDown = (action: () => void) => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      action()
    }
  }

  return (
    <div className="flex-1 overflow-y-auto w-full h-full">
      <div className="w-full max-w-5xl mx-auto px-6 py-6 md:py-8 space-y-6">
        {/* 超大规模温和非阻断提示条（> 10,000 时展示，可随时关闭，不阻断任何操作） */}
        {showLargeScaleHint && (
          <div data-testid="large-scale-organize-hint-banner">
            <HintBanner
              icon={<MaterialIcon icon="info" className="text-base text-primary" />}
              className="rounded-xl border border-primary/20 bg-primary/5 py-2.5 text-foreground/90"
              onClose={() => setIsLargeHintDismissed(true)}
              actions={
                onGoToFilterFiles ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={onGoToFilterFiles}
                    className="h-6 text-[11px] px-2.5 border-primary/30 hover:bg-primary/10 text-primary shrink-0"
                  >
                    <MaterialIcon icon="checklist" className="mr-1 text-xs" />
                    {t('前往筛选部分文件')}
                  </Button>
                ) : undefined
              }
            >
              {t('当前共 {count} 个文件，系统将自动分批整理，过程中可随时停止', {
                count: totalFileCount.toLocaleString()
              })}
            </HintBanner>
          </div>
        )}

        {/* 标题区域 */}
        <div className="text-center space-y-1.5">
          <h2 className="text-xl md:text-2xl font-extrabold tracking-tight bg-gradient-to-r from-foreground via-foreground/90 to-foreground/70 bg-clip-text text-transparent">
            {t('选择整理模式')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('根据文件特征与整理诉求选择适合的路径，高效构建清晰有序的目录体系')}
          </p>
        </div>

        {/* 模式选择网格 */}
        <div className="space-y-6">
          {/* ==================== 分组 1：新建整理方案（3 大醒目主推 + 2~3 项次选方式） ==================== */}
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 px-0.5 min-w-0">
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20 flex items-center gap-1 shrink-0 max-w-full">
                <MaterialIcon icon="auto_awesome" className="text-xs shrink-0" />
                <span className="truncate">{t('推荐方案')}</span>
              </span>
              <h3
                className="text-xs font-bold text-foreground/80 truncate min-w-0"
                title={t('三种主流整理方式，按使用习惯随心选，开箱即用')}
              >
                {t('三种主流整理方式，按使用习惯随心选，开箱即用')}
              </h3>
            </div>

            {/* 核心三主推网格：外部AI生成目录结构 + 身份蓝图 + 智能聚类 */}
            <div
              data-testid="recommended-modes-grid"
              className="grid grid-cols-1 md:grid-cols-3 gap-4"
            >
              {/* 1. 外部AI生成目录结构 (醒目主推 · 青色) */}
              <div
                data-testid="mode-card-external-ai"
                role="button"
                tabIndex={0}
                onClick={() => onSelectMode('external-ai')}
                onKeyDown={handleCardKeyDown(() => onSelectMode('external-ai'))}
                className="group relative cursor-pointer rounded-2xl p-5 border-2 bg-card/95 backdrop-blur-xs border-cyan-500/45 hover:border-cyan-500 hover:-translate-y-0.5 hover:shadow-xl hover:shadow-cyan-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 transition-all duration-200 flex flex-col justify-between select-none overflow-hidden shadow-sm"
              >
                <div className="absolute inset-0 bg-gradient-to-br from-cyan-500/12 via-teal-500/5 to-transparent opacity-75 group-hover:opacity-100 transition-opacity pointer-events-none" />

                <div className="relative space-y-3 min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center border transition-all duration-200 bg-gradient-to-br from-cyan-500/20 to-teal-500/15 border-cyan-500/35 text-cyan-600 dark:text-cyan-400 group-hover:from-cyan-500 group-hover:to-teal-600 group-hover:text-white group-hover:shadow-md group-hover:scale-105 shrink-0">
                      <MaterialIcon icon="travel_explore" className="text-2xl" />
                    </div>
                    <span
                      title={t('推荐 · 零硬件门槛')}
                      className="text-[11px] font-bold text-white bg-gradient-to-r from-cyan-500 to-teal-500 px-2.5 py-0.5 rounded-full shadow-xs flex items-center gap-1 min-w-0 max-w-full"
                    >
                      <MaterialIcon icon="open_in_browser" className="text-xs shrink-0" />
                      <span className="truncate">{t('推荐 · 零硬件门槛')}</span>
                    </span>
                  </div>

                  <div className="min-w-0">
                    <h4 className="block text-base font-extrabold text-foreground group-hover:text-cyan-600 dark:group-hover:text-cyan-400 transition-colors min-w-0 break-words">
                      {t('外部AI生成目录结构')}
                    </h4>
                    <p className="text-xs text-muted-foreground mt-1.5 line-clamp-3 leading-relaxed">
                      {t(
                        '一键复制文件清单交给豆包、ChatGPT 或 Kimi 规划目录，复制结果回来秒速导入归类。'
                      )}
                    </p>
                  </div>
                </div>

                <div className="relative pt-3.5 mt-4 border-t border-cyan-500/15 flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="devices" className="text-xs shrink-0" />
                      <span className="truncate">{t('不挑电脑配置')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="smart_toy" className="text-xs shrink-0" />
                      <span className="truncate">{t('支持主流 AI')}</span>
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-0.5 text-xs font-bold text-cyan-600 dark:text-cyan-400 shrink-0">
                    <span>{t('立即开始')}</span>
                    <MaterialIcon
                      icon="arrow_forward"
                      className="text-sm group-hover:translate-x-0.5 transition-transform shrink-0"
                    />
                  </span>
                </div>
              </div>

              {/* 2. 身份蓝图 (醒目主推 · 琥珀金) */}
              <div
                data-testid="mode-card-identity-blueprint"
                role="button"
                tabIndex={0}
                onClick={() => onSelectMode('identity-blueprint')}
                onKeyDown={handleCardKeyDown(() => onSelectMode('identity-blueprint'))}
                className="group relative cursor-pointer rounded-2xl p-5 border-2 bg-card/95 backdrop-blur-xs border-amber-500/45 hover:border-amber-500 hover:-translate-y-0.5 hover:shadow-xl hover:shadow-amber-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/70 transition-all duration-200 flex flex-col justify-between select-none overflow-hidden shadow-sm"
              >
                <div className="absolute inset-0 bg-gradient-to-br from-amber-500/12 via-orange-500/5 to-transparent opacity-75 group-hover:opacity-100 transition-opacity pointer-events-none" />

                <div className="relative space-y-3 min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center border transition-all duration-200 bg-gradient-to-br from-amber-500/20 to-orange-500/15 border-amber-500/35 text-amber-600 dark:text-amber-400 group-hover:from-amber-500 group-hover:to-orange-600 group-hover:text-white group-hover:shadow-md group-hover:scale-105 shrink-0">
                      <MaterialIcon icon="psychology" className="text-2xl" />
                    </div>
                    <span
                      title={t('推荐 · 角色模板')}
                      className="text-[11px] font-bold text-white bg-gradient-to-r from-amber-500 to-orange-500 px-2.5 py-0.5 rounded-full shadow-xs flex items-center gap-1 min-w-0 max-w-full"
                    >
                      <MaterialIcon icon="star" className="text-xs shrink-0" />
                      <span className="truncate">{t('推荐 · 角色模板')}</span>
                    </span>
                  </div>

                  <div className="min-w-0">
                    <h4 className="block text-base font-extrabold text-foreground group-hover:text-amber-600 dark:group-hover:text-amber-400 transition-colors min-w-0 break-words">
                      {t('身份蓝图')}
                    </h4>
                    <p className="text-xs text-muted-foreground mt-1.5 line-clamp-3 leading-relaxed">
                      {t(
                        '按职业与生活角色挑选成熟目录模板，一键套用清晰规范的文件夹结构，省心好用。'
                      )}
                    </p>
                  </div>
                </div>

                <div className="relative pt-3.5 mt-4 border-t border-amber-500/15 flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="badge" className="text-xs shrink-0" />
                      <span className="truncate">{t('内置行业模板')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="check_circle" className="text-xs shrink-0" />
                      <span className="truncate">{t('结构规范省心')}</span>
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-0.5 text-xs font-bold text-amber-600 dark:text-amber-400 shrink-0">
                    <span>{t('立即开始')}</span>
                    <MaterialIcon
                      icon="arrow_forward"
                      className="text-sm group-hover:translate-x-0.5 transition-transform shrink-0"
                    />
                  </span>
                </div>
              </div>

              {/* 3. 智能聚类 (醒目主推 · 科技蓝) */}
              <div
                data-testid="mode-card-smart-clustering"
                role="button"
                tabIndex={0}
                onClick={() => onSelectMode('smart-clustering')}
                onKeyDown={handleCardKeyDown(() => onSelectMode('smart-clustering'))}
                className="group relative cursor-pointer rounded-2xl p-5 border-2 bg-card/95 backdrop-blur-xs border-blue-500/45 hover:border-blue-500 hover:-translate-y-0.5 hover:shadow-xl hover:shadow-blue-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/70 transition-all duration-200 flex flex-col justify-between select-none overflow-hidden shadow-sm"
              >
                <div className="absolute inset-0 bg-gradient-to-br from-blue-500/12 via-cyan-500/5 to-transparent opacity-75 group-hover:opacity-100 transition-opacity pointer-events-none" />

                <div className="relative space-y-3 min-w-0">
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center border transition-all duration-200 bg-gradient-to-br from-blue-500/20 to-cyan-500/15 border-blue-500/35 text-blue-600 dark:text-blue-400 group-hover:from-blue-500 group-hover:to-cyan-600 group-hover:text-white group-hover:shadow-md group-hover:scale-105 shrink-0">
                      <MaterialIcon icon="hub" className="text-2xl" />
                    </div>
                    <span
                      title={t('推荐 · 秒级归类')}
                      className="text-[11px] font-bold text-white bg-gradient-to-r from-blue-500 to-cyan-500 px-2.5 py-0.5 rounded-full shadow-xs flex items-center gap-1 min-w-0 max-w-full"
                    >
                      <MaterialIcon icon="bolt" className="text-xs shrink-0" />
                      <span className="truncate">{t('推荐 · 秒级归类')}</span>
                    </span>
                  </div>

                  <div className="min-w-0">
                    <h4 className="block text-base font-extrabold text-foreground group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors min-w-0 break-words">
                      {t('智能聚类')}
                    </h4>
                    <p className="text-xs text-muted-foreground mt-1.5 line-clamp-3 leading-relaxed">
                      {t(
                        '自动发现文件之间的相似主题，几秒钟理出清晰文件夹，还支持一句话指定方向并随时微调。'
                      )}
                    </p>
                  </div>
                </div>

                <div className="relative pt-3.5 mt-4 border-t border-blue-500/15 flex flex-wrap items-center justify-between gap-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 text-blue-700 dark:text-blue-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="speed" className="text-xs shrink-0" />
                      <span className="truncate">{t('秒级自动归类')}</span>
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-500/10 text-blue-700 dark:text-blue-300 text-[11px] font-medium min-w-0 max-w-full">
                      <MaterialIcon icon="chat" className="text-xs shrink-0" />
                      <span className="truncate">{t('支持一句话引导')}</span>
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-0.5 text-xs font-bold text-blue-600 dark:text-blue-400 shrink-0">
                    <span>{t('立即开始')}</span>
                    <MaterialIcon
                      icon="arrow_forward"
                      className="text-sm group-hover:translate-x-0.5 transition-transform shrink-0"
                    />
                  </span>
                </div>
              </div>
            </div>

            {/* 次级整理方式：由文件推导目录树 + 自定义目录树 + 工作流预置目录树（条件） */}
            <div className="space-y-2.5 pt-1">
              <div className="flex flex-wrap items-center gap-2 px-0.5 min-w-0">
                <span className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1 shrink-0 max-w-full">
                  <MaterialIcon icon="tune" className="text-xs shrink-0" />
                  <span className="truncate">{t('更多整理方式')}</span>
                </span>
                <span
                  className="text-[11px] text-muted-foreground/75 truncate min-w-0"
                  title={t('需要自动对比多套方案、套用工作流或手写目录时可选用')}
                >
                  {t('需要自动对比多套方案、套用工作流或手写目录时可选用')}
                </span>
              </div>

              <div
                data-testid="other-modes-grid"
                className={cn(
                  'grid grid-cols-1 gap-3.5',
                  boundWorkflow ? 'md:grid-cols-3' : 'md:grid-cols-2'
                )}
              >
                {/* 4. 由文件推导目录树 (高级 AI · 紫色) */}
                <div
                  data-testid="mode-card-fine-organize"
                  role="button"
                  tabIndex={isAdvancedAiEnabled ? 0 : -1}
                  aria-disabled={!isAdvancedAiEnabled}
                  onClick={() => {
                    if (!isAdvancedAiEnabled) {
                      toast.info(
                        t('由文件推导目录树需要生成式引擎支持，请前往“设置 -> 生成式引擎”开启')
                      )
                      return
                    }
                    onSelectMode('fine-organize')
                  }}
                  onKeyDown={handleCardKeyDown(() => {
                    if (!isAdvancedAiEnabled) {
                      toast.info(
                        t('由文件推导目录树需要生成式引擎支持，请前往“设置 -> 生成式引擎”开启')
                      )
                      return
                    }
                    onSelectMode('fine-organize')
                  })}
                  className={cn(
                    'group relative rounded-xl p-4 border transition-all duration-200 flex flex-col justify-between select-none overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/60',
                    isAdvancedAiEnabled
                      ? 'cursor-pointer bg-card/80 backdrop-blur-xs border-border/60 hover:border-purple-500/60 hover:bg-purple-500/[0.02] hover:-translate-y-0.5 hover:shadow-lg hover:shadow-purple-500/5'
                      : 'cursor-not-allowed opacity-60 bg-muted/20 border-border/40'
                  )}
                >
                  <div className="space-y-2.5 min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div
                        className={cn(
                          'w-9 h-9 rounded-lg flex items-center justify-center border transition-all duration-200 shrink-0',
                          isAdvancedAiEnabled
                            ? 'bg-purple-500/10 border-purple-500/20 text-purple-600 dark:text-purple-400 group-hover:bg-gradient-to-br group-hover:from-purple-500 group-hover:to-indigo-600 group-hover:text-white group-hover:shadow-sm group-hover:scale-105'
                            : 'bg-muted border-border/40 text-muted-foreground'
                        )}
                      >
                        <MaterialIcon icon="auto_stories" className="text-lg" />
                      </div>
                      {isAdvancedAiEnabled ? (
                        <span
                          title={t('需生成式引擎')}
                          className="text-[10px] font-bold text-purple-600 dark:text-purple-400 bg-purple-500/10 px-2 py-0.5 rounded-full border border-purple-500/20 flex items-center gap-1 min-w-0 max-w-full"
                        >
                          <MaterialIcon icon="bolt" className="text-[11px] shrink-0" />
                          <span className="truncate">{t('需生成式引擎')}</span>
                        </span>
                      ) : (
                        <span
                          title={t('需开启生成式引擎')}
                          className="text-[10px] font-bold text-muted-foreground bg-muted/60 px-2 py-0.5 rounded-full border border-border/60 flex items-center gap-1 min-w-0 max-w-full"
                        >
                          <MaterialIcon icon="lock" className="text-[11px] shrink-0" />
                          <span className="truncate">{t('需开启生成式引擎')}</span>
                        </span>
                      )}
                    </div>

                    <div>
                      <h4
                        className={cn(
                          'text-sm font-bold transition-colors flex items-center gap-1.5',
                          isAdvancedAiEnabled
                            ? 'text-foreground group-hover:text-purple-600 dark:group-hover:text-purple-400'
                            : 'text-muted-foreground'
                        )}
                      >
                        {t('由文件推导目录树')}
                      </h4>
                      <p className="text-xs text-muted-foreground mt-1 line-clamp-2 leading-relaxed">
                        {t(
                          '由本地或云端大模型分析文件内容，一次生成 3 套完整文件夹方案，对比后直接选用。'
                        )}
                      </p>
                      {isAdvancedAiEnabled && (
                        <p
                          title={t('建议使用“高中生”级别以上的模型才能获取较好效果')}
                          className="text-[10px] text-purple-600 dark:text-purple-400 mt-1 flex items-center gap-1 font-medium min-w-0"
                        >
                          <MaterialIcon icon="info" className="text-[11px] shrink-0" />
                          <span className="truncate">
                            {t('建议使用“高中生”级别以上的模型才能获取较好效果')}
                          </span>
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                {/* 5. 自定义目录树 (灵活自由 · 翡翠绿) */}
                <div
                  data-testid="mode-card-custom-tree"
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectMode('custom-tree')}
                  onKeyDown={handleCardKeyDown(() => onSelectMode('custom-tree'))}
                  className="group relative cursor-pointer rounded-xl p-4 border bg-card/80 backdrop-blur-xs border-border/60 hover:border-emerald-500/60 hover:bg-emerald-500/[0.02] hover:-translate-y-0.5 hover:shadow-lg hover:shadow-emerald-500/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 transition-all duration-200 flex flex-col justify-between select-none overflow-hidden"
                >
                  <div className="space-y-2.5 min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="w-9 h-9 rounded-lg flex items-center justify-center border transition-all duration-200 bg-emerald-500/10 border-emerald-500/20 text-emerald-600 dark:text-emerald-400 group-hover:bg-gradient-to-br group-hover:from-emerald-500 group-hover:to-teal-600 group-hover:text-white group-hover:shadow-sm group-hover:scale-105 shrink-0">
                        <MaterialIcon icon="account_tree" className="text-lg" />
                      </div>
                      <span
                        title={t('灵活自由')}
                        className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20 flex items-center gap-1 min-w-0 max-w-full"
                      >
                        <MaterialIcon icon="bolt" className="text-[11px] shrink-0" />
                        <span className="truncate">{t('灵活自由')}</span>
                      </span>
                    </div>

                    <div>
                      <h4 className="text-sm font-bold text-foreground group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors flex items-center gap-1.5">
                        {t('自定义目录树')}
                      </h4>
                      <p className="text-xs text-muted-foreground mt-1 line-clamp-2 leading-relaxed">
                        {t(
                          '直接手写或粘贴你想要的文件夹大纲，右侧实时预览，快速把文件归入对应目录。'
                        )}
                      </p>
                    </div>
                  </div>
                </div>

                {/* 6. 工作流预置目录树 (当前工作目录绑定工作流时展示 · 翡翠绿) */}
                {Boolean(boundWorkflow) && (
                  <div
                    data-testid="mode-card-workflow-preset"
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectMode('workflow-preset')}
                    onKeyDown={handleCardKeyDown(() => onSelectMode('workflow-preset'))}
                    className="group relative cursor-pointer rounded-xl p-4 border bg-card/80 backdrop-blur-xs border-emerald-500/40 hover:border-emerald-500/70 hover:bg-emerald-500/[0.03] hover:-translate-y-0.5 hover:shadow-lg hover:shadow-emerald-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 transition-all duration-200 flex flex-col justify-between select-none overflow-hidden"
                  >
                    <div className="space-y-2.5 min-w-0">
                      <div className="flex items-center justify-between gap-2 min-w-0">
                        <div className="w-9 h-9 rounded-lg flex items-center justify-center border transition-all duration-200 bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400 group-hover:bg-gradient-to-br group-hover:from-emerald-500 group-hover:to-teal-600 group-hover:text-white group-hover:shadow-sm group-hover:scale-105 shrink-0">
                          <MaterialIcon icon="account_tree" className="text-lg" />
                        </div>
                        <span
                          title={boundWorkflow?.name || t('已绑定工作流')}
                          className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/15 px-2 py-0.5 rounded-full border border-emerald-500/30 flex items-center gap-1 shadow-2xs min-w-0 max-w-full"
                        >
                          <MaterialIcon
                            icon="link"
                            className="text-[11px] text-emerald-500 shrink-0"
                          />
                          <span className="truncate">
                            {boundWorkflow?.name || t('已绑定工作流')}
                          </span>
                        </span>
                      </div>

                      <div>
                        <h4 className="text-sm font-bold text-foreground group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors flex items-center gap-1.5">
                          {t('工作流预置目录树')}
                        </h4>
                        <p className="text-xs text-muted-foreground mt-1 line-clamp-2 leading-relaxed">
                          {t(
                            '直接套用当前绑定工作流的预置文件夹结构，跳过规划步骤，快速进入微调与归类。'
                          )}
                        </p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* ==================== 分组 2：修改已有目录 (编辑/更新组，轻量紧凑) ==================== */}
          <div className="pt-4 border-t border-border/50 space-y-3">
            <div className="flex items-center justify-between px-0.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 flex items-center gap-1 shrink-0 max-w-full">
                  <MaterialIcon icon="edit_document" className="text-xs shrink-0" />
                  <span className="truncate">{t('修改/更新')}</span>
                </span>
                <h3
                  className="text-xs font-bold text-foreground/80 truncate min-w-0"
                  title={t('修改与追加已有草稿和虚拟目录')}
                >
                  {t('修改与追加已有草稿和虚拟目录')}
                </h3>
              </div>
            </div>

            {hasVirtualDirectories && virtualDirectories.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                {virtualDirectories.map(vd => {
                  const isDraft = vd.source === 'draft'
                  return (
                    <div
                      key={vd.id}
                      onClick={() => {
                        if (isDraft) {
                          onSelectDraftVDir?.(vd.id)
                        } else {
                          onSelectMode('incremental-organize')
                          onSelectIncrementalVd?.(vd.id)
                        }
                      }}
                      className={cn(
                        'group relative cursor-pointer rounded-xl p-3.5 transition-all duration-200 flex items-center justify-between select-none',
                        isDraft
                          ? 'border border-dashed border-amber-500/30 hover:border-amber-500/60 bg-amber-500/[0.04] hover:bg-amber-500/[0.08] hover:-translate-y-0.5'
                          : 'border bg-card/80 backdrop-blur-xs border-border/60 hover:border-emerald-500/60 hover:bg-emerald-500/[0.03] hover:-translate-y-0.5 hover:shadow-sm'
                      )}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 flex-1 pr-2">
                        <div
                          className={cn(
                            'w-8 h-8 rounded-lg flex items-center justify-center border shrink-0 transition-colors',
                            isDraft
                              ? 'bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400 group-hover:bg-amber-500 group-hover:text-white'
                              : 'bg-emerald-500/10 border-emerald-500/20 text-emerald-600 dark:text-emerald-400 group-hover:bg-emerald-500 group-hover:text-white'
                          )}
                        >
                          <MaterialIcon
                            icon={isDraft ? 'edit_note' : 'folder'}
                            className="text-base"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p
                            className={cn(
                              'text-xs font-bold text-foreground truncate',
                              isDraft
                                ? 'group-hover:text-amber-600 dark:group-hover:text-amber-400'
                                : 'group-hover:text-emerald-600 dark:group-hover:text-emerald-400'
                            )}
                          >
                            {vd.name}
                          </p>
                          {isDraft ? (
                            <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                              <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                                {t('草稿')}
                              </span>
                              <p className="text-[10px] text-muted-foreground truncate">
                                {t('未保存草稿 · 点击恢复')}
                              </p>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5 min-w-0 mt-0.5 text-[10px] text-muted-foreground truncate">
                              <span>
                                <span className="font-semibold text-foreground">
                                  {vd.dirCount ?? vd.directoryCount ?? 0}
                                </span>{' '}
                                {t('个目录')}
                              </span>
                              <span className="opacity-30">•</span>
                              <span>
                                {t('未归类')}{' '}
                                <span className="font-semibold text-amber-600 dark:text-amber-400">
                                  {vd.unclassifiedCount ?? 0}
                                </span>{' '}
                                {t('个')}
                              </span>
                              <span className="opacity-30">•</span>
                              <span>
                                {t('共')}{' '}
                                <span className="font-semibold text-foreground">
                                  {vd.fileCount ?? 0}
                                </span>{' '}
                                {t('个文件')}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      {isDraft && (
                        <button
                          type="button"
                          title={t('删除草稿')}
                          onClick={e => {
                            e.stopPropagation()
                            onDeleteDraftVDir?.(vd.id)
                          }}
                          className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-background dark:bg-card border border-amber-500/50 text-muted-foreground/70 hover:text-red-500 hover:border-red-500 hover:bg-red-500/10 opacity-0 group-hover:opacity-100 transition-all duration-200 shadow-md flex items-center justify-center z-20"
                        >
                          <MaterialIcon icon="close" className="text-[11px]" />
                        </button>
                      )}

                      <MaterialIcon
                        icon="arrow_forward_ios"
                        className={cn(
                          'text-[10px] text-muted-foreground/40 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity duration-200',
                          isDraft ? 'group-hover:text-amber-500' : 'group-hover:text-emerald-500'
                        )}
                      />
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="bg-card/80 backdrop-blur-xs border border-border/60 rounded-xl p-5 text-center space-y-1.5">
                <div className="w-8 h-8 rounded-full bg-muted/40 flex items-center justify-center mx-auto text-muted-foreground">
                  <MaterialIcon icon="folder_off" className="text-base" />
                </div>
                <h4 className="text-xs font-bold text-foreground">{t('暂无已保存的虚拟目录')}</h4>
                <p className="text-[11px] text-muted-foreground max-w-md mx-auto leading-relaxed">
                  {t(
                    '增量整理用于在已有虚拟目录的基础上追加新文件。您当前工作区尚未保存任何虚拟目录，请先从上方选择适合的整理模式完成并保存虚拟目录。'
                  )}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
