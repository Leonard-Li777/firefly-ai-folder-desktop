import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { Button } from '../ui/button'
import { Switch } from '../ui/switch'
import { MaterialIcon, cn } from '../../lib/utils'
import { t } from '@app/languages'
import { createPortal } from 'react-dom'
import { useSettingsStore, useConfigValue } from '../../stores/settings-store'
import { useFileExplorerStore } from '../../stores/app-store'
import { useVirtualDirectoryStore } from '../../stores/virtual-directory-store'
import { resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { submitWorkspacePolicyMutation } from '../../lib/workspace-policy/workspace-ai-client'
import { Check, Sparkles, FileText } from 'lucide-react'
import type { FileListViewMode, StickyGroupMode } from '../file-explorer/FileList/types'
import { PersistentTooltip } from './PersistentTooltip'
import { ONBOARDING_BADGES } from '../../constants/onboarding-badges'

/** 可展示的视图模式：含搜索临时态 search-list（弹窗内仍只提供 4 种常驻模式） */
type ViewMode = FileListViewMode

interface MiniViewDisplaySettingsPopoverProps {
  viewMode: ViewMode
  onViewModeChange: (mode: any) => void
  gridCardWidth: number
  onGridCardWidthChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  defaultValue?: number
  className?: string
  enableOnboardingBadges?: boolean
}

export const MiniViewDisplaySettingsPopover: React.FC<MiniViewDisplaySettingsPopoverProps> =
  React.memo(
    ({
      viewMode,
      onViewModeChange,
      gridCardWidth,
      onGridCardWidthChange,
      min = 50,
      max = 400,
      step = 1,
      defaultValue = 120,
      className = '',
      enableOnboardingBadges = false
    }) => {
      const [isOpen, setIsOpen] = useState(false)
      const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
      const buttonRef = useRef<HTMLButtonElement>(null)
      const popoverRef = useRef<HTMLDivElement>(null)

      // R-20/C4：整店订阅改稳定 selector；render 期配置读取改 useConfigValue 细粒度订阅
      const updateConfigValue = useSettingsStore(s => s.updateConfigValue)
      const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
      const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
      const setCurrentWorkspaceDirectory = useVirtualDirectoryStore(
        s => s.setCurrentWorkspaceDirectory
      )
      const setWorkspaceDirectories = useVirtualDirectoryStore(s => s.setWorkspaceDirectories)
      const activeWorkspace = useMemo(() => {
        if (!currentWorkspaceDirectory) return null
        if (currentWorkspaceDirectory.id) {
          return (
            workspaceDirectories.find(w => w.id === currentWorkspaceDirectory.id) ??
            currentWorkspaceDirectory
          )
        }
        return currentWorkspaceDirectory
      }, [currentWorkspaceDirectory, workspaceDirectories])
      const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(
        activeWorkspace?.workspace_config
      )
      const handleSwapFileNameDisplayChange = useCallback(
        async (nextValue: boolean) => {
          const workspaceId = activeWorkspace?.id
          if (!workspaceId) return
          const result = await submitWorkspacePolicyMutation(workspaceId, {
            swapFileNameDisplay: nextValue
          })
          if (!result.success) return
          const rawConfig = activeWorkspace.workspace_config
          let baseConfig: Record<string, unknown> = {}
          if (typeof rawConfig === 'string') {
            try {
              const parsed = JSON.parse(rawConfig)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                baseConfig = parsed as Record<string, unknown>
              }
            } catch {
              baseConfig = {}
            }
          } else if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
            baseConfig = rawConfig as unknown as Record<string, unknown>
          }
          const nextConfig = { ...baseConfig, swapFileNameDisplay: nextValue }
          const updatedWorkspace = {
            ...activeWorkspace,
            workspace_config: nextConfig as any
          }
          if (currentWorkspaceDirectory?.id === workspaceId) {
            setCurrentWorkspaceDirectory(updatedWorkspace)
          }
          if (workspaceDirectories.some(w => w.id === workspaceId)) {
            setWorkspaceDirectories(
              workspaceDirectories.map(w => (w.id === workspaceId ? updatedWorkspace : w))
            )
          }
          window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
        },
        [
          activeWorkspace,
          currentWorkspaceDirectory,
          setCurrentWorkspaceDirectory,
          setWorkspaceDirectories,
          workspaceDirectories
        ]
      )
      const gridShowFullFileName = useConfigValue<boolean>('GRID_SHOW_FULL_FILE_NAME') ?? false
      const showMissingFiles = useConfigValue<boolean>('SHOW_MISSING_FILES') ?? true
      const groupBy = useFileExplorerStore(s => s.groupBy)
      const setGroupBy = useFileExplorerStore(s => s.setGroupBy)

      // 计算 Popover 定位
      const updatePosition = useCallback(() => {
        if (buttonRef.current) {
          const rect = buttonRef.current.getBoundingClientRect()
          const popoverWidth = 256
          setCoords({
            top: rect.bottom + 6,
            left: Math.min(
              window.innerWidth - popoverWidth - 16,
              Math.max(16, rect.right - popoverWidth)
            )
          })
        }
      }, [])

      const togglePopover = useCallback(
        (e: React.MouseEvent) => {
          e.stopPropagation()
          setIsOpen(prev => {
            if (!prev) {
              updatePosition()
            }
            return !prev
          })
        },
        [updatePosition]
      )

      useEffect(() => {
        if (!isOpen) return

        const handleClickOutside = (e: MouseEvent) => {
          const target = e.target as Node | null
          if (!target) return
          if (
            popoverRef.current &&
            !popoverRef.current.contains(target) &&
            buttonRef.current &&
            !buttonRef.current.contains(target)
          ) {
            setIsOpen(false)
          }
        }

        const handleKeyDown = (e: KeyboardEvent) => {
          if (e.key === 'Escape') {
            setIsOpen(false)
          }
        }

        const handleResize = () => {
          updatePosition()
        }

        document.addEventListener('mousedown', handleClickOutside)
        document.addEventListener('keydown', handleKeyDown)
        window.addEventListener('resize', handleResize)

        return () => {
          document.removeEventListener('mousedown', handleClickOutside)
          document.removeEventListener('keydown', handleKeyDown)
          window.removeEventListener('resize', handleResize)
        }
      }, [isOpen, updatePosition])

      // 视图模式定义（直观视觉微缩示意图）
      const viewModeOptions = [
        {
          value: 'list' as const,
          label: t('列表视图'),
          renderPreview: (selected: boolean) => (
            <div className="flex flex-col gap-1 w-7 h-6 justify-center">
              {/* 第 1 行 */}
              <div className="flex items-center gap-1.5 w-full">
                <div
                  className={cn(
                    'w-1.5 h-[3.2px] rounded-[1px] shrink-0 transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/50 group-hover:bg-muted-foreground/80'
                  )}
                />
                <div
                  className={cn(
                    'h-[3.2px] flex-1 rounded-[1px] transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/40 group-hover:bg-muted-foreground/70'
                  )}
                />
              </div>
              {/* 第 2 行 */}
              <div className="flex items-center gap-1.5 w-full">
                <div
                  className={cn(
                    'w-1.5 h-[3.2px] rounded-[1px] shrink-0 transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/50 group-hover:bg-muted-foreground/80'
                  )}
                />
                <div
                  className={cn(
                    'h-[3.2px] flex-1 rounded-[1px] transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/40 group-hover:bg-muted-foreground/70'
                  )}
                />
              </div>
              {/* 第 3 行 */}
              <div className="flex items-center gap-1.5 w-full">
                <div
                  className={cn(
                    'w-1.5 h-[3.2px] rounded-[1px] shrink-0 transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/50 group-hover:bg-muted-foreground/80'
                  )}
                />
                <div
                  className={cn(
                    'h-[3.2px] flex-1 rounded-[1px] transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/40 group-hover:bg-muted-foreground/70'
                  )}
                />
              </div>
            </div>
          )
        },
        {
          value: 'grid' as const,
          label: t('网格视图'),
          renderPreview: (selected: boolean) => (
            <div className="grid grid-cols-2 gap-1 w-7 h-6 items-center justify-center">
              <div
                className={cn(
                  'w-3 h-2.5 rounded-[2px] transition-colors',
                  selected
                    ? 'bg-primary'
                    : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                )}
              />
              <div
                className={cn(
                  'w-3 h-2.5 rounded-[2px] transition-colors',
                  selected
                    ? 'bg-primary'
                    : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                )}
              />
              <div
                className={cn(
                  'w-3 h-2.5 rounded-[2px] transition-colors',
                  selected
                    ? 'bg-primary'
                    : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                )}
              />
              <div
                className={cn(
                  'w-3 h-2.5 rounded-[2px] transition-colors',
                  selected
                    ? 'bg-primary'
                    : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                )}
              />
            </div>
          )
        },
        {
          value: 'waterfall' as const,
          label: t('瀑布流视图'),
          renderPreview: (selected: boolean) => (
            <div className="grid grid-cols-2 gap-1 w-7 h-6 items-start">
              <div className="flex flex-col gap-1 w-full">
                <div
                  className={cn(
                    'w-full h-3 rounded-[2px] transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                  )}
                />
                <div
                  className={cn(
                    'w-full h-1.5 rounded-[2px] transition-colors',
                    selected
                      ? 'bg-primary/70'
                      : 'bg-muted-foreground/35 group-hover:bg-muted-foreground/55'
                  )}
                />
              </div>
              <div className="flex flex-col gap-1 w-full">
                <div
                  className={cn(
                    'w-full h-2 rounded-[2px] transition-colors',
                    selected
                      ? 'bg-primary/70'
                      : 'bg-muted-foreground/35 group-hover:bg-muted-foreground/55'
                  )}
                />
                <div
                  className={cn(
                    'w-full h-2.5 rounded-[2px] transition-colors',
                    selected
                      ? 'bg-primary'
                      : 'bg-muted-foreground/45 group-hover:bg-muted-foreground/75'
                  )}
                />
              </div>
            </div>
          )
        }
      ]

      const isSearchListMode = viewMode === 'search-list'
      const effectiveMin = isSearchListMode ? 88 : min
      const effectiveMax = isSearchListMode ? 220 : max
      const effectiveDefault = isSearchListMode ? 104 : defaultValue

      // 计算当前进度百分比
      const sliderPercentage = useMemo(() => {
        const clamped = Math.min(effectiveMax, Math.max(effectiveMin, gridCardWidth))
        return ((clamped - effectiveMin) / (effectiveMax - effectiveMin)) * 100
      }, [gridCardWidth, effectiveMin, effectiveMax])

      // 动态尺寸标题
      const sizeTitle = isSearchListMode ? t('列表行高大小') : t('卡片缩放大小')

      return (
        <div className={`relative inline-flex items-center ${className}`}>
          <PersistentTooltip
            mode="badge"
            id={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.id}
            step={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.step}
            position={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_TRIGGER.position}
            triggerClassName="shrink-0"
            visible={enableOnboardingBadges && !isOpen}
          >
            <Button
              ref={buttonRef}
              variant="ghost"
              size="sm"
              className={`h-8 w-8 p-0 text-foreground dark:text-foreground hover:bg-accent dark:hover:bg-accent ${
                isOpen ? 'bg-accent text-accent-foreground' : ''
              }`}
              onClick={togglePopover}
              title={t('视图与显示设置')}
            >
              <MaterialIcon
                icon={
                  viewMode === 'list' || viewMode === 'search-list'
                    ? 'view_list'
                    : viewMode === 'grid'
                      ? 'grid_view'
                      : 'dashboard'
                }
                className="text-lg"
              />
            </Button>
          </PersistentTooltip>

          {isOpen &&
            createPortal(
              <div
                ref={popoverRef}
                onMouseDown={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
                style={{
                  position: 'fixed',
                  top: `${coords.top}px`,
                  left: `${coords.left}px`,
                  zIndex: 9999
                }}
                className="w-64 max-h-[calc(100vh-32px)] overflow-y-auto p-3 bg-popover/98 backdrop-blur-md text-popover-foreground border border-border/80 rounded-2xl shadow-2xl animate-in fade-in-50 zoom-in-95 duration-150 select-none space-y-3"
              >
                {/* 1. 视图模式三选一 (大卡片直观微缩图展示，不显示文字名称) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                      {t('视图模式')}
                    </span>
                    <span className="text-[11px] font-medium text-foreground/80">
                      {
                        viewModeOptions.find(
                          o =>
                            o.value === viewMode ||
                            (o.value === 'list' && viewMode === 'search-list')
                        )?.label
                      }
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 bg-muted/40 p-1 rounded-xl border border-border/40">
                    {viewModeOptions.map(option => {
                      const isSelected =
                        viewMode === option.value ||
                        (option.value === 'list' && viewMode === 'search-list')
                      return (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => onViewModeChange(option.value)}
                          title={option.label}
                          className={cn(
                            'group flex flex-col items-center justify-center h-10.5 min-w-0 rounded-lg transition-all cursor-pointer relative',
                            isSelected
                              ? 'bg-background text-primary shadow-xs border border-border/60 ring-2 ring-primary/25'
                              : 'hover:bg-background/60 text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {option.renderPreview(isSelected)}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* 2. 缩放尺寸滑条 (生动的刻度视觉表现与通俗文案) */}
                <PersistentTooltip
                  mode="badge"
                  id={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.id}
                  step={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.step}
                  position={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.position}
                  zIndexClassName={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_SCALE.zIndexClassName}
                  triggerClassName="flex w-full"
                  visible={enableOnboardingBadges && isOpen}
                >
                  <div className="w-full space-y-1.5 pt-1 border-t border-border/50">
                    <div className="flex items-center justify-between px-0.5">
                      <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                        {sizeTitle}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="text-[10px] font-mono font-semibold px-1 py-0.5 rounded bg-muted text-foreground/80 border border-border/40 i18n-expand-fit">
                          {gridCardWidth}px
                        </span>
                        <button
                          type="button"
                          onClick={() => onGridCardWidthChange(effectiveDefault)}
                          className="text-[11px] text-primary hover:underline cursor-pointer disabled:opacity-40 min-w-0 i18n-expand-fit"
                          disabled={gridCardWidth === effectiveDefault}
                        >
                          {t('重置')}
                        </button>
                      </div>
                    </div>

                    {/* 刻度滑块控制条 */}
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        {/* 缩小按钮与小图示 */}
                        <button
                          type="button"
                          className="p-0.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer disabled:opacity-30 transition-colors shrink-0"
                          disabled={gridCardWidth <= effectiveMin}
                          onClick={() =>
                            onGridCardWidthChange(Math.max(effectiveMin, gridCardWidth - 10))
                          }
                          title={t('缩小')}
                        >
                          <div className="w-2.5 h-2.5 rounded-[2px] border-2 border-current" />
                        </button>

                        {/* 自定义带进度高亮的滑条轨道 */}
                        <div className="relative flex-1 flex items-center h-4">
                          <input
                            type="range"
                            min={effectiveMin}
                            max={effectiveMax}
                            step={step}
                            value={gridCardWidth}
                            onChange={e => onGridCardWidthChange(Number(e.target.value))}
                            style={{
                              background: `linear-gradient(to right, var(--primary) 0%, var(--primary) ${sliderPercentage}%, var(--secondary) ${sliderPercentage}%, var(--secondary) 100%)`
                            }}
                            className="w-full h-1.5 rounded-full appearance-none cursor-pointer accent-primary focus:outline-none transition-all"
                          />
                        </div>

                        {/* 放大按钮与大图示 */}
                        <button
                          type="button"
                          className="p-0.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer disabled:opacity-30 transition-colors shrink-0"
                          disabled={gridCardWidth >= effectiveMax}
                          onClick={() =>
                            onGridCardWidthChange(Math.min(effectiveMax, gridCardWidth + 10))
                          }
                          title={t('放大')}
                        >
                          <div className="w-3.5 h-3.5 rounded-[2px] border-2 border-current" />
                        </button>
                      </div>

                      {/* 辅助刻度线与文字标签 */}
                      <div className="flex justify-between px-5 text-[10px] text-muted-foreground/70 font-medium">
                        <span>{t('更小')}</span>
                        <span
                          className={cn(
                            'cursor-pointer hover:text-primary transition-colors',
                            Math.abs(gridCardWidth - effectiveDefault) <= 5 &&
                              'text-primary font-semibold'
                          )}
                          onClick={() => onGridCardWidthChange(effectiveDefault)}
                        >
                          {t('默认')}
                        </span>
                        <span>{t('更大')}</span>
                      </div>
                    </div>
                  </div>
                </PersistentTooltip>

                {/* 3. 主要文件名显示 (智能文件名 vs 真实文件名 主副互换) */}
                <div className="space-y-1.5 pt-1 border-t border-border/50">
                  <div className="flex flex-wrap items-center justify-between gap-1 px-0.5">
                    <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider i18n-wrap-text">
                      {t('主副文件名显示')}
                    </span>
                    <span className="text-[10px] text-muted-foreground/70 i18n-wrap-text">
                      {t('互换主次位置')}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      {
                        value: false,
                        label: t('智能名为主'),
                        icon: Sparkles,
                        hint: t('真实名为辅')
                      },
                      {
                        value: true,
                        label: t('真实名为主'),
                        icon: FileText,
                        hint: t('智能名为辅')
                      }
                    ].map(opt => {
                      const Icon = opt.icon
                      const isSelected = swapFileNameDisplay === opt.value
                      return (
                        <button
                          key={String(opt.value)}
                          type="button"
                          onClick={() => void handleSwapFileNameDisplayChange(opt.value)}
                          title={`${opt.label}，${opt.hint}`}
                          className={cn(
                            'flex flex-col items-start px-2 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition-all relative text-left min-w-0 overflow-hidden',
                            isSelected
                              ? 'border-primary/60 bg-primary/10 text-primary font-semibold shadow-2xs'
                              : 'border-border/60 bg-background/50 hover:bg-accent/40 text-muted-foreground'
                          )}
                        >
                          <div className="flex items-center justify-between gap-1 w-full min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0 flex-1">
                              <Icon className="w-3.5 h-3.5 shrink-0 opacity-80" />
                              <span className="truncate i18n-truncate">{opt.label}</span>
                            </div>
                            {isSelected && (
                              <Check className="w-3 h-3 text-primary stroke-[3] shrink-0" />
                            )}
                          </div>
                          <span
                            className={cn(
                              'text-[10px] mt-0.5 font-normal pl-5 w-full leading-tight i18n-wrap-text',
                              isSelected ? 'text-primary/70' : 'text-muted-foreground/60'
                            )}
                          >
                            {opt.hint}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* 3.5 列表吸顶分组 (Phase 3 Sticky Groups，瀑布流不适用) */}
                {viewMode !== 'waterfall' && (
                  <PersistentTooltip
                    mode="badge"
                    id={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.id}
                    step={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.step}
                    position={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.position}
                    zIndexClassName={ONBOARDING_BADGES.ANALYZED_VIEW_SETTINGS_GROUP.zIndexClassName}
                    triggerClassName="flex w-full"
                    visible={enableOnboardingBadges && isOpen}
                  >
                    <div className="w-full space-y-1.5 pt-1 border-t border-border/50">
                      <div className="flex items-center justify-between gap-1 px-0.5">
                        <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider i18n-wrap-text">
                          {t('列表分组')}
                        </span>
                        <span className="text-[10px] text-muted-foreground/70 i18n-wrap-text">
                          {t('吸顶折叠')}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {(
                          [
                            { value: 'none', label: t('不分组') },
                            { value: 'date', label: t('修改时间') },
                            { value: 'analyzed-date', label: t('分析时间') },
                            { value: 'file-type', label: t('文件类型') },
                            { value: 'analysis-status', label: t('分析状态') },
                            { value: 'ai-topic', label: t('AI 主题') },
                            { value: 'smart-cluster', label: t('聚类分组') }
                          ] as Array<{ value: StickyGroupMode; label: string }>
                        ).map(opt => {
                          const isSelected = groupBy === opt.value
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              data-testid={`group-mode-option-${opt.value}`}
                              onClick={() => setGroupBy(opt.value)}
                              className={cn(
                                'px-2 py-1 rounded-md border text-[11px] font-medium cursor-pointer transition-all',
                                isSelected
                                  ? 'border-primary/60 bg-primary/10 text-primary font-semibold'
                                  : 'border-border/60 bg-background/50 hover:bg-accent/40 text-muted-foreground'
                              )}
                            >
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  </PersistentTooltip>
                )}

                {/* 4. 开关设置项 */}
                <div className="space-y-1.5 pt-1 border-t border-border/50">
                  {/* 网格/瀑布流显示完整文件名 */}
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-xs text-foreground font-medium">
                      {t('显示完整文件名')}
                    </span>
                    <Switch
                      checked={gridShowFullFileName}
                      onCheckedChange={checked =>
                        updateConfigValue('GRID_SHOW_FULL_FILE_NAME', checked)
                      }
                    />
                  </div>

                  {/* 显示丢失文件 */}
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-xs text-foreground font-medium">{t('显示丢失文件')}</span>
                    <Switch
                      checked={showMissingFiles}
                      onCheckedChange={checked => updateConfigValue('SHOW_MISSING_FILES', checked)}
                    />
                  </div>
                </div>
              </div>,
              document.body
            )}
        </div>
      )
    }
  )
