import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceDirectory } from '@firefly/types'
import { t } from '@app/languages'
import { cn } from '../../../lib/utils'
import {
  ChevronDown,
  ExternalLink,
  FileCheck2,
  Folder,
  Minus,
  PanelBottom,
  Square,
  X
} from 'lucide-react'
import type { QueueTabId } from '../../../stores/analysis-queue-store'
import { getWorkspaceSwapPref } from './queue-display-helpers'
import { PersistentTooltip } from '../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../constants/onboarding-badges'
import { getEditionPolicy } from '../../../../shared/edition/index'

export interface QueueTabBadgeState {
  count: number
  running: boolean
  hasFailed?: boolean
}

export interface QueueTopBarProps {
  mode: 'split' | 'window' | 'modal'
  viewMode: 'split' | 'window'
  isSplitMinimized: boolean
  activeTab: QueueTabId
  onSelectTab: (tab: QueueTabId) => void
  workspaces: WorkspaceDirectory[]
  effectiveWorkspace: WorkspaceDirectory | null
  activeRunningWorkspaceId?: number | string | null
  tabBadges: Record<QueueTabId, QueueTabBadgeState>
  onSelectWorkspace: (workspaceId: number) => void
  onOpenEngineSettings: () => void
  onToggleViewMode: () => void
  onToggleMinimize: () => void
  onClose: () => void
  onHeaderMouseDown?: (e: React.MouseEvent) => void
  /** 是否在关闭按钮旁展示已分析页面的队列关闭引导徽标 */
  showCloseOnboardingBadge?: boolean
  /** 当前工作区待校准扩展名的文件数量（仅 > 0 时显示轻量计数角标） */
  reconciliationCount?: number
  /** 手动复检扩展名校准入口回调（由父容器注入，保持纯 Props 展示定位） */
  onCheckReconciliation?: () => void
}

function summarizePath(p?: string): string {
  if (!p) return ''
  if (p.length <= 36) return p
  return `…${p.slice(-34)}`
}

/**
 * 第一层：沉降轨道顶栏（严格对齐 Demo HTML）
 * 仅包含：标题 + 独立工作目录下拉切换器 + 4 个嵌入式 `.deck-tab` + 右侧纯全局窗口控制。
 * 绝不放置队列操作按钮（开始/暂停/清空/重试均内聚于第三层各页签命令栏）。
 */
export const QueueTopBar: React.FC<QueueTopBarProps> = ({
  mode,
  viewMode,
  isSplitMinimized,
  activeTab,
  onSelectTab,
  workspaces,
  effectiveWorkspace,
  activeRunningWorkspaceId,
  tabBadges,
  onSelectWorkspace,
  onOpenEngineSettings,
  onToggleViewMode,
  onToggleMinimize,
  onClose,
  onHeaderMouseDown,
  showCloseOnboardingBadge = false,
  reconciliationCount = 0,
  onCheckReconciliation
}) => {
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const updateMenuPosition = useCallback(() => {
    const triggerEl = dropdownRef.current
    if (!triggerEl) return
    const rect = triggerEl.getBoundingClientRect()
    const menuWidth = 288 // w-72
    const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8)
    setMenuPos({
      top: Math.round(rect.bottom + 4),
      left: Math.round(Math.max(8, Math.min(rect.left, maxLeft)))
    })
  }, [])

  useEffect(() => {
    if (!dropdownOpen) return
    updateMenuPosition()
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setDropdownOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDropdownOpen(false)
    }
    const handleResize = () => updateMenuPosition()
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleResize)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleResize)
    }
  }, [dropdownOpen, updateMenuPosition])

  const effectiveWsRunning =
    effectiveWorkspace?.id !== undefined &&
    activeRunningWorkspaceId !== undefined &&
    activeRunningWorkspaceId !== null &&
    String(effectiveWorkspace.id) === String(activeRunningWorkspaceId)

  const totalUnfinished =
    tabBadges.main.count + tabBadges.videos.count + tabBadges.env.count + tabBadges.av.count

  const renderTab = (tab: QueueTabId, label: string, extraBadge?: React.ReactNode) => {
    const isActive = activeTab === tab
    const state = tabBadges[tab]
    const dotCls = state.running
      ? 'bg-primary pulse-dot'
      : state.hasFailed
        ? 'bg-rose-500'
        : state.count > 0
          ? 'bg-amber-500/80'
          : 'bg-muted-foreground/35'

    const badgeCls = isActive
      ? 'bg-primary/12 text-primary'
      : state.hasFailed
        ? 'bg-rose-500/12 text-rose-600 dark:text-rose-400'
        : 'bg-muted text-muted-foreground'

    return (
      <button
        key={tab}
        type="button"
        role="tab"
        data-testid={`queue-tab-${tab}`}
        aria-selected={isActive}
        onClick={() => onSelectTab(tab)}
        className="deck-tab"
      >
        <span className={cn('w-2 h-2 rounded-full shrink-0', dotCls)} />
        <span>{label}</span>
        {extraBadge}
        <span
          className={cn(
            'px-1.5 py-0.5 rounded-full text-xs font-mono leading-none tabular-nums',
            badgeCls
          )}
        >
          {state.count}
        </span>
      </button>
    )
  }

  return (
    <div
      className="flex flex-nowrap items-end justify-between gap-2 px-3 pt-1.5 bg-[var(--surface-rail)] border-b border-border select-none shrink-0 min-w-0"
      style={mode === 'window' ? ({ WebkitAppRegion: 'drag' } as React.CSSProperties) : undefined}
      onMouseDown={onHeaderMouseDown}
    >
      {/* 左侧：标题 + 独立工作目录下拉 + 4 个嵌入式文件夹主 Tab（空白区与标题区保持可拖动，仅交互控件设为 no-drag） */}
      <div className="flex flex-nowrap items-end gap-3 min-w-0 flex-1">
        <div className="flex flex-nowrap items-center gap-2 pb-1.5 shrink-0">
          <h2 className="text-sm font-semibold text-foreground whitespace-nowrap">
            {t('文件分析队列')}
          </h2>

          {/* 独立工作目录下拉选择器（萤核千寻单目录模式隐藏） */}
          {getEditionPolicy().hasCapability('multi_workspace') && (
            <div
              className="relative"
              ref={dropdownRef}
              style={
                mode === 'window'
                  ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties)
                  : undefined
              }
            >
              <button
                type="button"
                data-testid="queue-workspace-dropdown-btn"
                onMouseDown={e => e.stopPropagation()}
                onClick={() => {
                  setDropdownOpen(prev => {
                    const next = !prev
                    if (next) updateMenuPosition()
                    return next
                  })
                }}
                className="h-7 px-2.5 rounded-lg bg-card border border-border hover:border-primary/50 text-xs font-semibold text-foreground flex items-center gap-2 cursor-pointer shadow-2xs transition-colors whitespace-nowrap"
                title={t('切换分析队列查看的工作目录（不影响主窗口当前浏览目录）')}
              >
                <Folder className="w-3.5 h-3.5 text-primary shrink-0" />
                <span className="max-w-[140px] truncate">
                  {effectiveWorkspace?.name || t('未选择目录')}
                </span>
                {effectiveWsRunning && (
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 pulse-dot shrink-0" />
                )}
                <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              </button>

              {dropdownOpen &&
                typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={menuRef}
                    data-testid="queue-workspace-dropdown-menu"
                    onMouseDown={e => e.stopPropagation()}
                    style={{
                      position: 'fixed',
                      top: menuPos?.top ?? 44,
                      left: menuPos?.left ?? 12,
                      zIndex: 9999
                    }}
                    className="w-72 rounded-xl bg-card border border-border shadow-xl p-1.5 flex flex-col gap-0.5 max-h-72 overflow-y-auto"
                  >
                    {workspaces.length === 0 ? (
                      <div className="px-2.5 py-2 text-xs text-muted-foreground">
                        {t('暂无工作目录')}
                      </div>
                    ) : (
                      workspaces.map(ws => {
                        const isSelected =
                          effectiveWorkspace?.id !== undefined &&
                          String(ws.id) === String(effectiveWorkspace.id)
                        const isWsRunning =
                          activeRunningWorkspaceId !== undefined &&
                          activeRunningWorkspaceId !== null &&
                          String(ws.id) === String(activeRunningWorkspaceId)
                        const swapPref = getWorkspaceSwapPref(ws.workspace_config)
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            data-testid={`queue-ws-option-${ws.id}`}
                            onClick={() => {
                              if (ws.id != null) {
                                onSelectWorkspace(ws.id)
                              }
                              setDropdownOpen(false)
                            }}
                            className={cn(
                              'w-full text-left px-2.5 py-1.5 rounded-lg flex flex-col gap-0.5 transition-colors cursor-pointer',
                              isSelected
                                ? 'bg-primary/10 text-foreground'
                                : 'hover:bg-muted/70 text-foreground'
                            )}
                          >
                            <div className="flex items-center justify-between gap-2 min-w-0">
                              <span className="flex items-center gap-1.5 min-w-0 font-semibold text-xs">
                                {isWsRunning && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 pulse-dot shrink-0" />
                                )}
                                <span className="truncate">{ws.name}</span>
                              </span>
                              <span className="flex items-center gap-1 shrink-0">
                                <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-medium text-muted-foreground">
                                  {swapPref ? t('原名优先') : t('智能名优先')}
                                </span>
                                {isSelected && totalUnfinished > 0 && (
                                  <span className="px-1.5 py-0.5 rounded-full bg-primary/15 text-primary text-[10px] font-mono font-semibold tabular-nums">
                                    {totalUnfinished}
                                  </span>
                                )}
                              </span>
                            </div>
                            <div
                              className="text-[11px] text-muted-foreground truncate"
                              title={ws.path}
                            >
                              {summarizePath(ws.path)}
                            </div>
                          </button>
                        )
                      })
                    )}
                  </div>,
                  document.body
                )}
            </div>
          )}
        </div>

        {/* 文件夹主 Tab：萤核千寻仅保留「新文件分析」，隐藏「长视频补全」「其它待补」「影音增强」 */}
        <div
          role="tablist"
          className="flex flex-nowrap items-end gap-1 shrink-0"
          style={
            mode === 'window' ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties) : undefined
          }
        >
          {renderTab('main', t('新文件分析'))}
          {getEditionPolicy().hasCapability('pending_backfill') && (
            <>
              {renderTab('videos', t('长视频补全'))}
              {renderTab('env', t('其它待补'))}
              {renderTab(
                'av',
                t('影音增强'),
                <span className="px-1 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-400 leading-none">
                  PRO
                </span>
              )}
            </>
          )}
        </div>

        {/* 扩展名校准手动回看轻量入口（位于标题/Tab 工具区，不侵占右侧纯窗口控制区） */}
        {onCheckReconciliation && (
          <div
            className="flex items-center pb-1.5 shrink-0"
            style={
              mode === 'window'
                ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties)
                : undefined
            }
          >
            <button
              type="button"
              data-testid="queue-reconciliation-check-btn"
              onMouseDown={e => e.stopPropagation()}
              onClick={onCheckReconciliation}
              className={cn(
                'h-7 px-2 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap',
                reconciliationCount > 0
                  ? 'bg-amber-500/12 text-amber-700 dark:text-amber-400 hover:bg-amber-500/20'
                  : 'text-muted-foreground hover:text-foreground hover:bg-card'
              )}
              title={t('检查当前工作区已分析文件的扩展名是否与真实内容一致')}
            >
              <FileCheck2 className="w-3.5 h-3.5 shrink-0" />
              <span>{t('扩展名校准')}</span>
              {reconciliationCount > 0 && (
                <span
                  data-testid="queue-reconciliation-badge"
                  className="px-1.5 py-0.5 rounded-full text-[10px] font-mono font-semibold leading-none tabular-nums bg-amber-500/20 text-amber-700 dark:text-amber-300"
                >
                  {reconciliationCount}
                </span>
              )}
            </button>
          </div>
        )}
      </div>

      {/* 右侧：纯全局窗口级控制（绝无队列操作按钮） */}
      <div
        className="flex flex-nowrap items-center gap-1 pb-1.5 shrink-0"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        {getEditionPolicy().hasCapability('basic_ai_engine_settings') && (
          <>
            <button
              type="button"
              onClick={onOpenEngineSettings}
              className="px-2 py-1 rounded-md text-xs font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer whitespace-nowrap hidden md:inline-flex"
            >
              {t('分析太慢？切换引擎设置')}
            </button>
            <span className="w-px h-3.5 bg-border mx-0.5 hidden md:inline-block" />
          </>
        )}
        <button
          type="button"
          onClick={onToggleViewMode}
          className="h-7 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-card transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1"
          title={viewMode === 'split' ? t('切为独立窗口') : t('切为底部分栏')}
        >
          {viewMode === 'split' ? (
            <>
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">{t('独立窗口')}</span>
            </>
          ) : (
            <>
              <PanelBottom className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">{t('底部分栏')}</span>
            </>
          )}
        </button>
        {mode === 'window' && (
          <>
            <button
              type="button"
              className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-card cursor-pointer"
              onClick={() => window.electronAPI?.queueWindowControl?.('minimize')}
              title={t('最小化')}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-card cursor-pointer"
              onClick={() => window.electronAPI?.queueWindowControl?.('maximize')}
              title={t('最大化')}
            >
              <Square className="w-3.5 h-3.5" />
            </button>
          </>
        )}
        {mode === 'split' && (
          <button
            type="button"
            className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-card cursor-pointer"
            onClick={onToggleMinimize}
            title={isSplitMinimized ? t('展开') : t('最小化')}
          >
            {isSplitMinimized ? (
              <Square className="w-3.5 h-3.5" />
            ) : (
              <Minus className="w-3.5 h-3.5" />
            )}
          </button>
        )}
        <PersistentTooltip
          mode="badge"
          id={ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.id}
          step={ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.step}
          position={ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.position}
          zIndexClassName={ONBOARDING_BADGES.ANALYZED_QUEUE_CLOSE.zIndexClassName}
          visible={showCloseOnboardingBadge}
        >
          <button
            type="button"
            className="h-7 w-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-rose-600 hover:bg-rose-500/10 transition-colors cursor-pointer"
            onClick={onClose}
            title={t('关闭')}
          >
            <X className="w-4 h-4" />
          </button>
        </PersistentTooltip>
      </div>
    </div>
  )
}
