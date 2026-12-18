import React from 'react'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { t } from '@app/languages'

export interface StickyGroupHeaderRowProps {
  groupId: string
  label: string
  itemCount: number
  isCollapsed: boolean
  isStickyPinned?: boolean
  isAllGroupSelected?: boolean
  selectionEnabled?: boolean
  style?: React.CSSProperties
  onToggleCollapse: (groupId: string) => void
  onToggleSelectGroup?: (groupId: string) => void
}

/**
 * 文件列表吸顶分组头（Phase 3 Sticky Group Header）
 * 支持点击展开/折叠、组内条目计数与一键全选/取消本组；
 * 拦截 mouseDown 避免触发父级框选（Marquee Drag-Select）。
 */
export const StickyGroupHeaderRow: React.FC<StickyGroupHeaderRowProps> = React.memo(
  ({
    groupId,
    label,
    itemCount,
    isCollapsed,
    isStickyPinned = false,
    isAllGroupSelected = false,
    selectionEnabled = true,
    style,
    onToggleCollapse,
    onToggleSelectGroup
  }) => {
    return (
      <div
        data-group-header="true"
        data-group-id={groupId}
        data-sticky-pinned={isStickyPinned ? 'true' : undefined}
        style={style}
        onMouseDown={e => e.stopPropagation()}
        className={cn(
          'w-full box-border px-3 flex items-center justify-between gap-2 select-none border-b border-border/50 transition-colors',
          isStickyPinned
            ? 'bg-background/95 dark:bg-card/95 backdrop-blur-sm shadow-xs'
            : 'bg-muted/55 dark:bg-muted/35 hover:bg-muted/80 dark:hover:bg-muted/55'
        )}
      >
        <button
          type="button"
          aria-expanded={!isCollapsed}
          onMouseDown={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation()
            onToggleCollapse(groupId)
          }}
          className="flex-1 min-w-0 h-full flex items-center gap-1.5 text-left cursor-pointer focus:outline-none"
        >
          <MaterialIcon
            icon={isCollapsed ? 'chevron_right' : 'expand_more'}
            className="text-base text-muted-foreground shrink-0"
          />
          <span className="text-xs font-semibold text-foreground truncate">{label}</span>
          <span className="text-[11px] font-mono text-muted-foreground shrink-0">
            ({itemCount})
          </span>
          {isStickyPinned && (
            <span className="ml-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px] leading-none font-medium shrink-0">
              <MaterialIcon icon="push_pin" className="text-[10px]" />
              {t('已吸顶')}
            </span>
          )}
        </button>

        <div className="flex items-center gap-2 shrink-0">
          {isCollapsed && (
            <span className="text-[11px] text-muted-foreground/75">{t('已折叠')}</span>
          )}
          {selectionEnabled && onToggleSelectGroup && itemCount > 0 && (
            <button
              type="button"
              data-testid={`group-select-all-${groupId}`}
              onMouseDown={e => e.stopPropagation()}
              onClick={e => {
                e.stopPropagation()
                onToggleSelectGroup(groupId)
              }}
              className={cn(
                'px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer',
                isAllGroupSelected
                  ? 'bg-primary/15 text-primary hover:bg-primary/25'
                  : 'text-muted-foreground hover:text-primary hover:bg-primary/10'
              )}
            >
              {isAllGroupSelected ? t('取消本组') : t('全选本组')}
            </button>
          )}
        </div>
      </div>
    )
  }
)

StickyGroupHeaderRow.displayName = 'StickyGroupHeaderRow'
