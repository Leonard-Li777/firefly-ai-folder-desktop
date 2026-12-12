/**
 * 维度标签树虚拟列表单行渲染组件
 * 大文件模块化拆分：从 DimensionTreeSidebar.tsx 原样迁出
 */

import React from 'react'
import { MaterialIcon, cn } from '../../../lib/utils'
import { t } from '@app/languages'
import type { DimensionTreeRowProps } from './types'

export const DimensionTreeRow = React.memo<DimensionTreeRowProps>(
  ({
    row,
    virtualTop,
    isExportMode,
    isRowLoading = false,
    onTagRowInteract,
    toggleDimensionGroupCollapsed,
    toggleTagExpand,
    toggleTagSelection,
    handleTagClickInternal,
    onClusterContextMenu
  }) => {
    const virtualPosStyle: React.CSSProperties | undefined =
      virtualTop !== undefined
        ? {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            transform: `translate3d(0, ${virtualTop}px, 0)`,
            contain: 'layout style'
          }
        : undefined

    if (row.type === 'header' && row.node) {
      return (
        <div
          data-testid="dimension-group-header"
          data-group-code={row.node?.code || ''}
          className="dimension-group relative mb-2"
          style={virtualPosStyle}
        >
          {/* 维度名称向下贯穿到底部 Tag 节点的垂直竖线 (精确左移 8px，100% 绝对对齐维度名称前的箭头中心) */}
          {!row.isCollapsed && (
            <div
              className="absolute border-l border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
              style={{
                insetInlineStart: '8px',
                top: '26px',
                bottom: '-8px'
              }}
            />
          )}
          <div className="flex items-center justify-between mb-1 relative z-10">
            <h3
              className="text-sm font-semibold text-primary cursor-pointer transition-colors flex items-center flex-1 py-1"
              onClick={() => toggleDimensionGroupCollapsed(row.node!.id)}
            >
              <div className="w-4 h-4 flex items-center justify-center mr-1">
                <MaterialIcon
                  icon={row.isCollapsed ? 'chevron_right' : 'expand_more'}
                  className="text-base text-primary transition-colors"
                />
              </div>
              {row.node!.name}
            </h3>
          </div>
        </div>
      )
    }

    if (row.type === 'tag' && row.tag) {
      const tag = row.tag
      const depth = row.depth || 0
      const isOverflowBucket = Boolean(tag.meta?.isOverflowBucket === true)
      const isClusterNode = Boolean(
        !isOverflowBucket && (tag.meta?.isClusterNode === true || tag.code?.includes('.cluster_'))
      )
      const isClusterGroupOnly = Boolean(isClusterNode && tag.meta?.clusterRole === 'group')
      const isClusterMember = Boolean(
        !isOverflowBucket &&
        !isClusterNode &&
        !tag.isLifted &&
        typeof tag.viaParentCode === 'string' &&
        tag.viaParentCode.includes('.cluster_')
      )
      const isClusterPinned = Boolean(tag.meta?.isPinned === true)
      const isMedoidFallback = Boolean(
        isClusterNode && tag.meta?.isMedoidFallback === true && !tag.meta?.isUserRenamed
      )
      const displayNodeName = isOverflowBucket
        ? t('更多标签 ({{count}})', { count: Number(tag.meta?.overflowTagCount || 0) })
        : isMedoidFallback
          ? t('{{name}} 等相关', { name: tag.tagValue })
          : tag.tagValue
      const clusterMemberCount = Number(tag.meta?.clusterMemberCount || 0)
      const clusterTooltip = isClusterNode
        ? isClusterPinned
          ? t('已固定分组 · 包含 {{count}} 个标签', { count: clusterMemberCount })
          : t('自动归类 · 包含 {{count}} 个标签', { count: clusterMemberCount })
        : undefined
      return (
        <div
          data-testid="dimension-tree-node"
          data-node-id={tag.codePath || tag.code || row.tagKey || tag.tagValue}
          data-concept-code={tag.code || ''}
          data-lifted={tag.isLifted ? 'true' : 'false'}
          data-cluster-node={isClusterNode ? 'true' : 'false'}
          className="flex items-center group min-h-[25px] relative h-[26px]"
          style={
            virtualPosStyle
              ? { ...virtualPosStyle, paddingInlineStart: `${depth * 18}px` }
              : { paddingInlineStart: `${depth * 18}px` }
          }
        >
          {/* 贯穿每一个父级中轴线的垂直贯线 │ (8px 基准，绝对对齐父级箭头中心，末尾分支自然截断) */}
          {depth > 0 &&
            Array.from({ length: depth }).map((_, d) => {
              if (row.ancestorIsLast && row.ancestorIsLast[d]) return null
              return (
                <div
                  key={`ancestor-v-line-${d}`}
                  className="absolute border-l border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
                  style={{
                    insetInlineStart: `${d * 18 + 8}px`,
                    top: 0,
                    height: '100%'
                  }}
                />
              )
            })}

          {/* 本层级的 ├── 树分支与贯穿线 */}
          <div
            className="absolute border-l border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
            style={{
              insetInlineStart: `${depth * 18 + 8}px`,
              top: 0,
              height:
                row.isLastInGroup && (!row.hasChildDimensions || !row.isTagExpanded)
                  ? '13px'
                  : '100%'
            }}
          />
          {/* 分支横线 ─ */}
          <div
            className="absolute border-b border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
            style={{
              insetInlineStart: `${depth * 18 + 8}px`,
              top: 0,
              width: '10px',
              height: '13px'
            }}
          />

          {/* 展开节点向下连接到子级竖轴的拐角引导线 └─ (从当前节点中心 13px 引到行底，再横折到子级层级轴心，抗高分屏像素裂缝) */}
          {row.hasChildDimensions && row.isTagExpanded && (
            <>
              <div
                className="absolute border-l border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
                style={{
                  insetInlineStart: `${depth * 18 + 8}px`,
                  top: '13px',
                  bottom: 0
                }}
              />
              <div
                data-testid="corner-guide-h-line"
                className="absolute border-b border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
                style={{
                  insetInlineStart: `${depth * 18 + 8}px`,
                  bottom: 0,
                  width: '18px'
                }}
              />
            </>
          )}

          {/* 箭头与 Dot 节点的垂直统一 Icon 框 (-ml-0.5 稍微左移 2px，完美压在 8px 连线上) */}
          <div className="w-5 h-5 flex items-center justify-center shrink-0 mr-0.5 z-10 -ml-0.5">
            {row.hasChildDimensions ? (
              <button
                data-testid="node-expand-toggle"
                className="p-0.5 hover:bg-accent rounded-sm text-muted-foreground hover:text-foreground transition-colors shrink-0 flex items-center justify-center cursor-pointer w-4.5 h-4.5"
                onClick={e => {
                  e.stopPropagation()
                  toggleTagExpand(row.tagKey || tag.tagValue)
                }}
              >
                <MaterialIcon
                  icon="keyboard_arrow_right"
                  className={cn(
                    'text-sm text-foreground hover:text-primary transition-transform duration-200',
                    row.isTagExpanded && 'transform rotate-90'
                  )}
                />
              </button>
            ) : row.depth > 0 ? (
              <span className="w-1 h-1 rounded-full bg-muted-foreground/15 shrink-0" />
            ) : null}
          </div>

          {isExportMode && !isOverflowBucket && (
            <div
              className="p-0.5 cursor-pointer hover:bg-accent/40 rounded-sm flex-shrink-0 flex items-center mr-1"
              onClick={e => {
                e.stopPropagation()
                if (!row.isDisabled) {
                  onTagRowInteract(row.id)
                  toggleTagSelection(
                    tag.dimensionId,
                    tag.tagValue,
                    row.parentTagValue,
                    row.ancestorChain,
                    tag.viaParentCode || undefined,
                    tag.isLifted === true,
                    tag.codePath,
                    row.hostScopeCode
                  )
                }
              }}
            >
              <input
                data-testid="node-checkbox"
                type="checkbox"
                checked={row.isSelected}
                disabled={row.isDisabled}
                onChange={() => {
                  onTagRowInteract(row.id)
                  toggleTagSelection(
                    tag.dimensionId,
                    tag.tagValue,
                    row.parentTagValue,
                    row.ancestorChain,
                    tag.viaParentCode || undefined,
                    tag.isLifted === true,
                    tag.codePath,
                    row.hostScopeCode
                  )
                }}
                className="w-3.5 h-3.5 rounded border border-border/80 accent-primary cursor-pointer shrink-0"
                onClick={e => e.stopPropagation()}
              />
            </div>
          )}

          <button
            data-testid="node-button"
            data-code-path={tag.codePath || ''}
            data-selected={row.isSelected ? 'true' : 'false'}
            className={cn(
              'flex-1 text-xs px-1.5 py-0.5 flex items-center rounded-sm overflow-hidden border-l-2 gap-1 duration-0 select-none h-[24px]',
              row.depth > 0 && 'text-[11px]',
              row.isSelected
                ? 'bg-primary/10 text-primary font-medium border-primary'
                : 'text-foreground/80 hover:bg-accent hover:text-accent-foreground border-transparent',
              row.isDisabled
                ? 'text-muted-foreground/45 cursor-not-allowed hover:bg-transparent hover:text-muted-foreground/45'
                : 'cursor-pointer'
            )}
            onClick={() => {
              if (row.isDisabled) return
              if (isOverflowBucket) {
                toggleTagExpand(row.tagKey || tag.tagValue)
                return
              }
              onTagRowInteract(row.id)
              if (isExportMode) {
                toggleTagSelection(
                  tag.dimensionId,
                  tag.tagValue,
                  row.parentTagValue,
                  row.ancestorChain,
                  tag.viaParentCode || undefined,
                  tag.isLifted === true,
                  tag.codePath,
                  row.hostScopeCode
                )
              } else {
                handleTagClickInternal({
                  dimensionId: tag.dimensionId,
                  dimensionName: tag.dimensionName,
                  tagValue: tag.tagValue,
                  code: tag.code,
                  codePath: tag.codePath,
                  namePath: tag.namePath,
                  // 穿透提升跨分支聚合标签携带完整物化路径集合，保证 FileList 视野零丢失 (ADR-0034 §4 / M-4)
                  codePaths: tag.codePaths,
                  isLifted: tag.isLifted === true,
                  viaParentCode: tag.viaParentCode || undefined,
                  level: tag.level,
                  parentTagValue: row.parentTagValue,
                  ancestorChain: row.ancestorChain,
                  hostScopeCode: row.hostScopeCode || tag.hostScopeCode
                })
              }
            }}
            disabled={row.isDisabled}
            title={clusterTooltip}
            onContextMenu={e => {
              if (isOverflowBucket || isClusterGroupOnly) return
              if (!isClusterNode && !isClusterMember) return
              if (!onClusterContextMenu) return
              e.preventDefault()
              e.stopPropagation()
              const rootGroupCode = tag.dimensionCode || 'builtin.content_tags'
              if (isClusterNode) {
                onClusterContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  kind: 'cluster',
                  rootGroupCode,
                  targetClusterId: tag.meta?.clusterId || tag.tagValue,
                  clusterCode: tag.code,
                  displayName: tag.tagValue,
                  mediaDomain: tag.meta?.mediaDomain || 'general',
                  isPinned: isClusterPinned
                })
              } else if (isClusterMember) {
                onClusterContextMenu({
                  x: e.clientX,
                  y: e.clientY,
                  kind: 'member',
                  rootGroupCode,
                  targetClusterId: tag.viaParentCode || '',
                  displayName: tag.tagValue,
                  mediaDomain: tag.meta?.mediaDomain || 'general',
                  isPinned: false,
                  memberKey: tag.code || tag.tagValue
                })
              }
            }}
          >
            {isClusterNode && (
              <MaterialIcon
                icon={isClusterPinned ? 'push_pin' : 'auto_awesome'}
                data-testid="cluster-node-badge"
                className={cn(
                  'text-[12px] shrink-0 mr-0.5',
                  isClusterPinned ? 'text-primary/80' : 'text-muted-foreground/75'
                )}
              />
            )}
            <span data-testid="node-name" className="flex-1 text-left truncate text-current">
              {displayNodeName}
            </span>
            {isRowLoading ? (
              <span
                data-testid="node-loading-spinner"
                aria-label={t('加载中...')}
                className="ml-1 shrink-0 inline-block w-3 h-3 rounded-full border-2 border-primary/30 border-t-primary animate-spin"
              />
            ) : !isOverflowBucket ? (
              <span
                data-testid="node-count"
                className="text-[10px] ml-1 shrink-0 opacity-55 text-current"
              >
                ({tag.fileCount})
              </span>
            ) : null}
          </button>
        </div>
      )
    }
    return null
  }
)
DimensionTreeRow.displayName = 'DimensionTreeRow'
