import React, { useCallback, useMemo, useState, useEffect, useRef } from 'react'
import { DimensionGroup, DimensionTag, SelectedTag, UnionMode } from '@firefly/types'
import { MaterialIcon, cn } from '../../lib/utils'
import { DimensionTreeNode } from './AnalyzedDirectory/types'
import { Checkbox } from '../ui/checkbox'
import { t } from '@app/languages'
import { observeElementResize } from '../common/SplitPane/resize-state'
import {
  dimensionNodeKey,
  makeTagKey,
  parseTagKey,
  buildDimensionTree,
  getVisibleAndHiddenTags,
  getSelectedTagsFromSet,
  resolveTagsToUse,
  getAllKeys,
  migrateTagKeysAcrossScale
} from './dimension-tree-utils'
import { useDimensionTreeFlatRows } from './useDimensionTreeFlatRows'

/**
 * 稳定空数组引用（模块级常量）：
 * 若作为默认参数每次渲染都新建 `[]`，会击穿 handleVisibleAndHiddenTags / visibleGroups 的
 * useMemo 依赖，导致每渲染（含滚动事件）全量重建树与穿透提升 DFS，威胁 60FPS 单帧 <1ms (AC-3)。
 */
const EMPTY_PAN_DIMENSION_IDS: number[] = []

/**
 * 默认展开标签层级数：仅自动展开前 5 级标签，第 6 级及更深默认折叠，需用户手动点击展开。
 * 与 maxScaleDepth（默认 8）解耦：maxScaleDepth 决定树构建上限，此常量仅决定初始展开面。
 */
const DEFAULT_EXPANDED_TAG_LEVELS = 5

/**
 * 收集默认需要折叠的标签 key（第 6 级及更深的父标签）。
 * 仅统计确实存在可见子级的节点，避免为叶子节点渲染无意义的展开箭头。
 */
function collectDefaultCollapsedTagKeys(
  groups: DimensionTreeNode[],
  handleVisibleAndHiddenTags: (
    group: DimensionGroup,
    childTags?: Map<string, DimensionTreeNode[]>
  ) => { tagsToShow: DimensionTag[] }
): Set<string> {
  const collapsedKeys = new Set<string>()

  const walk = (node: DimensionTreeNode, parentTagValue: string | undefined, depth: number) => {
    const tagsToUse = resolveTagsToUse(node, parentTagValue)
    const { tagsToShow } = handleVisibleAndHiddenTags({ ...node, tags: tagsToUse }, node.childTags)

    tagsToShow.forEach(tag => {
      const tagNodeKey = dimensionNodeKey(node.code || node.name, tag)
      const childDimensions = node.childTags?.get(tagNodeKey)
      if (!childDimensions || childDimensions.length === 0) return

      const hasVisibleChild = childDimensions.some(childNode => {
        const childTagsToUse = resolveTagsToUse(childNode, tag.tagValue)
        const { tagsToShow: childTagsToShow } = handleVisibleAndHiddenTags(
          { ...childNode, tags: childTagsToUse },
          childNode.childTags
        )
        return childTagsToShow.length > 0
      })
      if (!hasVisibleChild) return

      // 原生虚拟折叠容器「更多标签 (N)」默认折叠；其余第 6 级及更深父标签默认折叠
      if (tag.meta?.isOverflowBucket === true || depth + 1 >= DEFAULT_EXPANDED_TAG_LEVELS) {
        collapsedKeys.add(tagNodeKey)
      } else {
        childDimensions.forEach(childNode => walk(childNode, tag.tagValue, depth + 1))
      }
    })
  }

  groups.forEach(group => walk(group, undefined, 0))
  return collapsedKeys
}

export interface DimensionTreeSidebarProps {
  dimensionGroups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  showEmptyTags?: boolean
  panDimensionIds?: number[]
  isExportMode?: boolean
  showSelectAll?: boolean
  storageKey?: string
  workspacePath?: string
  onSelectionChange?: (
    tags: Set<string>,
    reason: 'toggle' | 'selectAll' | 'invert' | 'clear',
    parentTagMap: Map<string, string[]>
  ) => void
  onModeChange?: (mode: UnionMode) => void
  onTagClick?: (tag: SelectedTag) => void
  className?: string
  initialUnionMode?: UnionMode
  /** 是否正在执行标签筛选查询（为 true 时，最后一次点击的标签行将用小转圈替代数量） */
  isFiltering?: boolean
  /** 当前工作区 ID（用于 Phase 3 聚类分组右键微调落库） */
  workspaceId?: string | number
  /** Phase 3 聚类分组右键微调完成后的刷新回调 */
  onClusterOverrideApplied?: () => void
}

/** Phase 3：自动分组右键微调菜单状态 */
interface ClusterContextMenuState {
  x: number
  y: number
  kind: 'cluster' | 'member'
  rootGroupCode: string
  targetClusterId: string
  clusterCode?: string
  displayName: string
  mediaDomain: string
  isPinned: boolean
  memberKey?: string
}

// 单独提取的树节点渲染行组件，使用 React.memo 进行细粒度隔离
interface DimensionTreeRowProps {
  row: any
  /** 虚拟滚动绝对定位顶部偏移（未虚拟化时为 undefined，走正常文档流） */
  virtualTop?: number
  isExportMode?: boolean
  /** 当前行是否正处于筛选加载中（替代右侧数量展示小转圈） */
  isRowLoading?: boolean
  /** 记录最后一次点击/勾选触发筛选的行 ID */
  onTagRowInteract: (rowId: string) => void
  toggleDimensionGroupCollapsed: (id: number) => void
  toggleTagExpand: (tagValue: string) => void
  toggleTagSelection: (
    dimensionId: number,
    tagValue: string,
    parentTagValue?: string,
    ancestorChain?: string[],
    viaParentCode?: string,
    /** 是否为穿透提升聚合行（key 打 liftCode 标记，ADR-0034 §4 / M-4） */
    isLifted?: boolean,
    /** 分支消歧锚：完整物化代码路径（多父维度同名叶子跨分支必传） */
    codePath?: string,
    hostScopeCode?: string
  ) => void
  handleTagClickInternal: (tag: any) => void
  /** Phase 3：自动分组或分组内成员右键微调菜单触发回调 */
  onClusterContextMenu?: (state: ClusterContextMenuState) => void
}

const DimensionTreeRow = React.memo<DimensionTreeRowProps>(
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
                left: '8px',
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
              ? { ...virtualPosStyle, paddingLeft: `${depth * 18}px` }
              : { paddingLeft: `${depth * 18}px` }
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
                    left: `${d * 18 + 8}px`,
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
              left: `${depth * 18 + 8}px`,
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
              left: `${depth * 18 + 8}px`,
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
                  left: `${depth * 18 + 8}px`,
                  top: '13px',
                  bottom: 0
                }}
              />
              <div
                data-testid="corner-guide-h-line"
                className="absolute border-b border-muted-foreground/45 dark:border-muted-foreground/35 pointer-events-none z-0"
                style={{
                  left: `${depth * 18 + 8}px`,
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

const DimensionTreeSidebarInner: React.FC<DimensionTreeSidebarProps> = ({
  dimensionGroups,
  pathCountMap,
  showEmptyTags = false,
  panDimensionIds = EMPTY_PAN_DIMENSION_IDS,
  isExportMode = false,
  showSelectAll = false,
  storageKey,
  workspacePath,
  onSelectionChange,
  onModeChange,
  onTagClick,
  className,
  initialUnionMode = 'union',
  isFiltering = false,
  workspaceId,
  onClusterOverrideApplied
}) => {
  // 1. Internal states
  const [lastInteractedRowId, setLastInteractedRowId] = useState<string | null>(null)
  const [clusterContextMenu, setClusterContextMenu] = useState<ClusterContextMenuState | null>(null)
  const [isRenamingCluster, setIsRenamingCluster] = useState(false)
  const [renameClusterInput, setRenameClusterInput] = useState('')
  const prevIsFilteringRef = useRef(isFiltering)

  // 关闭自动分组右键菜单（点击外部或按下 Esc）
  useEffect(() => {
    if (!clusterContextMenu) return
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
      }
    }
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null
      if (target?.closest('[data-testid="pan-cluster-context-menu"]')) return
      setClusterContextMenu(null)
      setIsRenamingCluster(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('mousedown', handlePointerDown)
    }
  }, [clusterContextMenu])

  const handleOpenClusterContextMenu = useCallback((state: ClusterContextMenuState) => {
    setIsRenamingCluster(false)
    setRenameClusterInput(state.displayName)
    setClusterContextMenu(state)
  }, [])

  const applyClusterOverrideAction = useCallback(
    async (
      overrideType: 'rename' | 'pin' | 'split' | 'move_member',
      payload: Record<string, any>
    ) => {
      if (!clusterContextMenu) return
      const api = (window as any)?.electronAPI?.analyzedDirectory?.applyPanClusterOverride
      if (typeof api !== 'function') {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
        return
      }
      const effectiveWsId =
        workspaceId !== undefined && workspaceId !== null
          ? String(workspaceId)
          : workspacePath || 'default'
      try {
        await api({
          workspaceId: effectiveWsId,
          rootGroupCode: clusterContextMenu.rootGroupCode,
          overrideType,
          targetClusterId: clusterContextMenu.targetClusterId,
          payload
        })
        onClusterOverrideApplied?.()
      } catch (err) {
        console.warn('[DimensionTreeSidebar] 应用分组微调操作失败:', err)
      } finally {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
      }
    },
    [clusterContextMenu, workspaceId, workspacePath, onClusterOverrideApplied]
  )

  // 计算当前右键所在维度组的全部自动分组列表及其成员键（用于固定与移动标签）
  const clusterGroupsInActiveRoot = useMemo(() => {
    if (!clusterContextMenu) return []
    const group = dimensionGroups.find(g => (g.code || '') === clusterContextMenu.rootGroupCode)
    if (!group || !Array.isArray(group.tags)) return []
    const clusters: Array<{
      clusterId: string
      code: string
      displayName: string
      memberKeys: string[]
    }> = []
    for (const tag of group.tags) {
      if (
        (tag.meta?.isClusterNode === true || tag.code?.includes('.cluster_')) &&
        tag.meta?.clusterRole !== 'group'
      ) {
        const cCode = tag.code || ''
        const memberKeys = group.tags
          .filter(
            m =>
              m.viaParentCode === cCode &&
              !(m.meta?.isClusterNode === true || m.code?.includes('.cluster_'))
          )
          .map(m => m.code || m.tagValue)
          .filter(Boolean)
        clusters.push({
          clusterId: (tag.meta?.clusterId as string) || tag.tagValue,
          code: cCode,
          displayName: tag.tagValue,
          memberKeys
        })
      }
    }
    return clusters
  }, [clusterContextMenu, dimensionGroups])

  // 仅在筛选加载由 true 回到 false 时清空目标行，避免点击瞬间（isFiltering 尚未变 true 前）误清
  useEffect(() => {
    if (prevIsFilteringRef.current && !isFiltering) {
      setLastInteractedRowId(null)
    }
    prevIsFilteringRef.current = isFiltering
  }, [isFiltering])

  const renderRevRef = useRef(0)
  renderRevRef.current += 1

  const [selectedTags, setSelectedTags] = useState<Set<string>>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_selectedTags`)
        if (saved) return new Set<string>(JSON.parse(saved))
      } catch (error) {
        console.error('Failed to load selected tags from localStorage:', error)
      }
    }
    return new Set<string>()
  })

  const [selectionStack, setSelectionStack] = useState<string[]>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_selectionStack`)
        if (saved) return JSON.parse(saved)
      } catch (error) {
        console.error('Failed to load selection stack from localStorage:', error)
      }
    }
    return []
  })

  const [parentTagMap, setParentTagMap] = useState<Map<string, string[]>>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_parentTagMap`)
        if (saved) return new Map<string, string[]>(JSON.parse(saved))
      } catch (error) {
        console.error('Failed to load parent tag map from localStorage:', error)
      }
    }
    return new Map<string, string[]>()
  })

  const [unionMode, setUnionMode] = useState<UnionMode>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_unionMode`)
        if (saved === 'union' || saved === 'intersection') return saved
      } catch {}
    }
    return initialUnionMode
  })

  const [collapsedDimensionGroups, setCollapsedDimensionGroups] = useState<Set<number>>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_collapsedDimensionGroups`)
        if (saved) return new Set<number>(JSON.parse(saved))
      } catch {}
    }
    return new Set<number>()
  })

  const [currentTag, setCurrentTag] = useState<SelectedTag | null>(null)

  // 记录是否已完成初次挂载与外部持久化注入 (B-2 修复)
  const isInitializedRef = useRef(false)

  // 标签树层级深度刻度状态 (2~10 刻度，ADR-0034 §4 推荐默认 8 级，最小 2 级)
  const [maxScaleDepth, setMaxScaleDepth] = useState<number>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_maxScaleDepth`)
        if (saved) {
          const val = Number(saved)
          if (val >= 2 && val <= 10) return val
        }
      } catch {}
    }
    return 8
  })

  useEffect(() => {
    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_maxScaleDepth`, String(maxScaleDepth))
      } catch {}
    }
  }, [storageKey, maxScaleDepth])

  const onSelectionChangeRef = useRef(onSelectionChange)
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange
  }, [onSelectionChange])

  const onTagClickRef = useRef(onTagClick)
  useEffect(() => {
    onTagClickRef.current = onTagClick
  }, [onTagClick])

  const onModeChangeRef = useRef(onModeChange)
  useEffect(() => {
    onModeChangeRef.current = onModeChange
  }, [onModeChange])

  // 保存/恢复 export 模式的多选标签
  const savedExportTagsRef = useRef<{
    selectedTags: Set<string>
    selectionStack: string[]
    parentTagMap: Map<string, string[]>
  }>({
    selectedTags: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_selectedTags`)
            return s ? new Set<string>(JSON.parse(s)) : new Set<string>()
          } catch {
            return new Set<string>()
          }
        })()
      : new Set<string>(),
    selectionStack: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_selectionStack`)
            return s ? (JSON.parse(s) as string[]) : []
          } catch {
            return []
          }
        })()
      : [],
    parentTagMap: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_parentTagMap`)
            return s ? new Map<string, string[]>(JSON.parse(s)) : new Map<string, string[]>()
          } catch {
            return new Map<string, string[]>()
          }
        })()
      : new Map<string, string[]>()
  })

  const selectedTagsRef = useRef(selectedTags)
  selectedTagsRef.current = selectedTags
  const selectionStackRef = useRef(selectionStack)
  selectionStackRef.current = selectionStack
  const parentTagMapRef = useRef(parentTagMap)
  parentTagMapRef.current = parentTagMap

  const prevIsExportModeRef = useRef(isExportMode)
  useEffect(() => {
    if (prevIsExportModeRef.current && !isExportMode) {
      // export → browse：保存多选标签，清空当前状态让单选模式独立运行
      savedExportTagsRef.current = {
        selectedTags: new Set(selectedTagsRef.current),
        selectionStack: [...selectionStackRef.current],
        parentTagMap: new Map(parentTagMapRef.current)
      }
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
    } else if (!prevIsExportModeRef.current && isExportMode) {
      // browse → export：恢复之前保存的多选标签
      const saved = savedExportTagsRef.current
      if (saved.selectedTags.size > 0) {
        setSelectedTags(saved.selectedTags)
        setSelectionStack(saved.selectionStack)
        setParentTagMap(saved.parentTagMap)

        if (storageKey) {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(saved.selectedTags))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(saved.selectionStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(saved.parentTagMap.entries()))
          )
        }

        if (onSelectionChangeRef.current) {
          onSelectionChangeRef.current(saved.selectedTags, 'toggle', saved.parentTagMap)
        }
      }
    }
    prevIsExportModeRef.current = isExportMode
  }, [isExportMode, storageKey])

  // 2. Reset states if workspacePath changes
  const lastWorkspacePathRef = useRef(workspacePath)
  useEffect(() => {
    if (workspacePath !== lastWorkspacePathRef.current) {
      isInitializedRef.current = false
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)
      setLastInteractedRowId(null)
      savedExportTagsRef.current = {
        selectedTags: new Set(),
        selectionStack: [],
        parentTagMap: new Map()
      }

      if (storageKey) {
        localStorage.removeItem(`${storageKey}_selectedTags`)
        localStorage.removeItem(`${storageKey}_selectionStack`)
        localStorage.removeItem(`${storageKey}_parentTagMap`)
        localStorage.removeItem(`${storageKey}_unionMode`)
        localStorage.removeItem(`${storageKey}_collapsedDimensionGroups`)
      }

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
      lastWorkspacePathRef.current = workspacePath
    }
  }, [workspacePath, storageKey])

  // Listen for workspace reset events
  useEffect(() => {
    const handleWorkspaceReset = () => {
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)
      setLastInteractedRowId(null)
      savedExportTagsRef.current = {
        selectedTags: new Set(),
        selectionStack: [],
        parentTagMap: new Map()
      }

      if (storageKey) {
        localStorage.removeItem(`${storageKey}_selectedTags`)
        localStorage.removeItem(`${storageKey}_selectionStack`)
        localStorage.removeItem(`${storageKey}_parentTagMap`)
        localStorage.removeItem(`${storageKey}_unionMode`)
        localStorage.removeItem(`${storageKey}_collapsedDimensionGroups`)
      }

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
    }

    window.addEventListener('workspace-reset', handleWorkspaceReset)
    return () => {
      window.removeEventListener('workspace-reset', handleWorkspaceReset)
    }
  }, [storageKey])

  // Notify parent on mount if there is any restored tag or unionMode
  useEffect(() => {
    if (onSelectionChangeRef.current && isExportMode && selectedTags.size > 0) {
      onSelectionChangeRef.current(selectedTags, 'toggle', parentTagMap)
    }
    if (onModeChangeRef.current) {
      onModeChangeRef.current(unionMode)
    }
  }, [])

  const toggleDimensionGroupCollapsed = useCallback(
    (id: number) => {
      setCollapsedDimensionGroups(prev => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        if (storageKey) {
          try {
            localStorage.setItem(
              `${storageKey}_collapsedDimensionGroups`,
              JSON.stringify(Array.from(next))
            )
          } catch {}
        }
        return next
      })
    },
    [storageKey]
  )

  const handleModeChangeInternal = useCallback(
    (mode: UnionMode) => {
      if (unionMode === mode) return
      setUnionMode(mode)
      if (storageKey) {
        try {
          localStorage.setItem(`${storageKey}_unionMode`, mode)
        } catch {}
      }
      onModeChangeRef.current?.(mode)
    },
    [unionMode, storageKey]
  )

  const isTagSelected = useCallback(
    (
      dimensionId: number,
      tagValue: string,
      parentTagValue?: string,
      viaParentCode?: string,
      isLifted?: boolean,
      codePath?: string,
      hostScopeCode?: string
    ): boolean => {
      if (isExportMode) {
        // 聚合行与直系实例行可能同父 code，key 必须带 liftCode 标记区分 (ADR-0034 §4 / M-4)；
        // 多父维度同名叶子跨分支优先带受控 hostScopeCode / codePath 消歧，杜绝跨语言/跨分支串选
        const key = makeTagKey(
          dimensionId,
          tagValue,
          parentTagValue,
          viaParentCode,
          isLifted,
          codePath,
          hostScopeCode
        )
        return selectedTags.has(key)
      } else {
        if (!currentTag) return false
        if (currentTag.dimensionId !== dimensionId || currentTag.tagValue !== tagValue) return false
        if (isLifted !== undefined && (currentTag.isLifted === true) !== isLifted) return false
        // 宿主严格比对（同空或同值，杜绝空值宽容短路）
        if ((currentTag.hostScopeCode ?? '') !== (hostScopeCode ?? '')) return false
        // 若双方均有 codePath，以 codePath 严格等值作为绝对准绳
        if (codePath && currentTag.codePath) {
          return currentTag.codePath === codePath
        }
        const curParent = currentTag.viaParentCode
        return (
          currentTag.parentTagValue === parentTagValue &&
          (!viaParentCode || !curParent || curParent === viaParentCode)
        )
      }
    },
    [isExportMode, selectedTags, currentTag]
  )

  const toggleTagSelection = useCallback(
    (
      dimensionId: number,
      tagValue: string,
      parentTagValue?: string,
      ancestorChain?: string[],
      viaParentCode?: string,
      isLifted?: boolean,
      codePath?: string,
      hostScopeCode?: string
    ) => {
      // 受控 hostScopeCode / codePath 分支消歧：多父受控维度同名叶子隔离，杜绝跨父类联动
      const key = makeTagKey(
        dimensionId,
        tagValue,
        parentTagValue,
        viaParentCode,
        isLifted,
        codePath,
        hostScopeCode
      )

      const isRemoving = selectedTags.has(key)
      const nextSelected = new Set(selectedTags)
      if (isRemoving) {
        nextSelected.delete(key)
      } else {
        nextSelected.add(key)
      }

      const nextStack = isRemoving
        ? selectionStack.filter(k => k !== key)
        : [...selectionStack, key]

      const nextParentMap = new Map(parentTagMap)
      if (isRemoving) {
        nextParentMap.delete(key)
      } else if (ancestorChain) {
        nextParentMap.set(key, ancestorChain)
      } else if (parentTagValue) {
        nextParentMap.set(key, [parentTagValue])
      }

      setSelectedTags(nextSelected)
      setSelectionStack(nextStack)
      setParentTagMap(nextParentMap)

      if (storageKey) {
        try {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(nextSelected))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(nextStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(nextParentMap.entries()))
          )
        } catch {}
      }

      if (onSelectionChangeRef.current) {
        const visibleKeys =
          !showEmptyTags && visibleGroups.length > 0
            ? new Set(getAllKeys(visibleGroups).map(i => i.key))
            : null
        const safeSelected = visibleKeys
          ? new Set(Array.from(nextSelected).filter(k => visibleKeys.has(k)))
          : nextSelected
        onSelectionChangeRef.current(safeSelected, 'toggle', nextParentMap)
      }
    },
    [selectedTags, selectionStack, parentTagMap, storageKey]
  )

  const handleTagClickInternal = useCallback(
    (tag: {
      dimensionId: number
      dimensionName: string
      tagValue: string
      code?: string
      /** 完整物化代码路径 (M-2 修复：单选模式必须透传，FileList 才能执行排他性前缀穿透筛选) */
      codePath?: string
      /** 完整物化展示名路径 (M-2 修复) */
      namePath?: string
      /** 穿透提升跨分支聚合后的全部物化路径集合 (ADR-0034 §4 / M-4) */
      codePaths?: string[]
      isLifted?: boolean
      viaParentCode?: string
      level: number
      parentTagValue?: string
      ancestorChain?: string[]
      hostScopeCode?: string
    }) => {
      const effectiveViaParent = tag.viaParentCode
      if (isExportMode) {
        toggleTagSelection(
          tag.dimensionId,
          tag.tagValue,
          tag.parentTagValue,
          tag.ancestorChain,
          effectiveViaParent,
          tag.isLifted === true,
          tag.codePath,
          tag.hostScopeCode
        )
      } else {
        const newTag: SelectedTag = {
          dimensionId: tag.dimensionId,
          dimensionName: tag.dimensionName,
          tagValue: tag.tagValue,
          code: tag.code,
          codePath: tag.codePath,
          namePath: tag.namePath,
          codePaths: tag.codePaths,
          isLifted: tag.isLifted === true,
          viaParentCode: effectiveViaParent,
          level: tag.level,
          parentTagValue: tag.parentTagValue,
          ancestorChain: tag.ancestorChain,
          hostScopeCode: tag.hostScopeCode
        }

        setCurrentTag(prev => {
          const prevViaParent = prev ? prev.viaParentCode : undefined
          const isSame =
            prev !== null &&
            prev.dimensionId === tag.dimensionId &&
            prev.tagValue === tag.tagValue &&
            prev.parentTagValue === tag.parentTagValue &&
            prevViaParent === effectiveViaParent &&
            (prev.codePath ?? '') === (tag.codePath ?? '') &&
            (prev.hostScopeCode ?? '') === (tag.hostScopeCode ?? '') &&
            (prev.isLifted === true) === (tag.isLifted === true)

          return isSame ? null : newTag
        })

        if (onTagClickRef.current) {
          onTagClickRef.current(newTag)
        }
      }
    },
    [isExportMode, toggleTagSelection]
  )

  const handleVisibleAndHiddenTags = useCallback(
    (group: DimensionGroup, childTags?: Map<string, DimensionTreeNode[]>) => {
      return getVisibleAndHiddenTags(group, showEmptyTags, panDimensionIds, childTags)
    },
    [showEmptyTags, panDimensionIds]
  )

  // 3. 递归构建维度树（严格过滤在当前 showEmptyTags 模式下无有效子标签的根级组，且响应 maxScaleDepth 刻度穿透提升）
  const visibleGroups = useMemo(() => {
    const rawTree = buildDimensionTree(
      dimensionGroups,
      null,
      null,
      0,
      maxScaleDepth,
      pathCountMap,
      !showEmptyTags
    )
    return rawTree.filter(group => {
      const { tagsToShow } = handleVisibleAndHiddenTags(group, group.childTags)
      return tagsToShow && tagsToShow.length > 0
    })
  }, [dimensionGroups, handleVisibleAndHiddenTags, maxScaleDepth, pathCountMap, showEmptyTags])

  // 4. 单一收口的自愈与合法性同步管道（响应 maxScaleDepth 投影伸缩，遵循全覆盖不变式与物理死标签自愈）
  useEffect(() => {
    // 初次挂载守卫：跳过空树自愈，防止 localStorage 恢复的选中态被空树清除 (B-2 修复)
    if (!isInitializedRef.current) {
      if (visibleGroups.length === 0) {
        return
      }
      isInitializedRef.current = true
    }

    if (selectedTags.size === 0) return

    const result = migrateTagKeysAcrossScale({
      prevSelected: selectedTags,
      prevStack: selectionStack,
      prevParentMap: parentTagMap,
      currentVisibleGroups: visibleGroups,
      masterDimensionGroups: dimensionGroups
    })

    let finalSelected = result.migratedSelected
    let finalStack = result.migratedStack
    let finalParentMap = result.migratedParentMap
    let hasChanged = result.hasChanged

    // 幽灵标签拦截：当 showEmptyTags 为 false 时，剔除在当前可见树中完全不可见的空标签
    // 严防历史 localStorage 残留（如当前无文件的 "英文" 节点）污染交集查询与导出预览；
    // 传入 includeOverflowBucketChildren = true 以保留「更多标签 (N)」折叠桶内真实长尾标签的选中态
    if (!showEmptyTags && visibleGroups.length > 0) {
      const visibleKeys = new Set(
        getAllKeys(visibleGroups, undefined, [], undefined, true).map(i => i.key)
      )
      const prunedSelected = new Set<string>()
      const prunedStack: string[] = []
      const prunedParentMap = new Map<string, string[]>()

      for (const k of finalSelected) {
        if (visibleKeys.has(k)) {
          prunedSelected.add(k)
        } else {
          hasChanged = true
        }
      }
      for (const k of finalStack) {
        if (visibleKeys.has(k)) {
          prunedStack.push(k)
        }
      }
      for (const [k, v] of finalParentMap) {
        if (visibleKeys.has(k)) {
          prunedParentMap.set(k, v)
        }
      }

      finalSelected = prunedSelected
      finalStack = prunedStack
      finalParentMap = prunedParentMap
    }

    if (hasChanged) {
      setSelectedTags(finalSelected)
      setSelectionStack(finalStack)
      setParentTagMap(finalParentMap)

      if (storageKey) {
        try {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(finalSelected))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(finalStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(finalParentMap.entries()))
          )
        } catch {}
      }

      if (onSelectionChangeRef.current && isExportMode) {
        onSelectionChangeRef.current(finalSelected, 'toggle', finalParentMap)
      }
    }
  }, [visibleGroups, dimensionGroups, maxScaleDepth, isExportMode, storageKey, showEmptyTags])

  const handleSelectAll = useCallback(() => {
    const allItems = getAllKeys(visibleGroups, undefined, [], collapsedDimensionGroups)
    const newSelected = new Set<string>()
    const newStack: string[] = []
    const newParentTagMap = new Map<string, string[]>()

    allItems.forEach(item => {
      newSelected.add(item.key)
      newStack.push(item.key)
      if (item.ancestorChain) {
        newParentTagMap.set(item.key, item.ancestorChain)
      }
    })

    setSelectedTags(newSelected)
    setSelectionStack(newStack)
    setParentTagMap(newParentTagMap)
    setLastInteractedRowId(null)

    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_selectedTags`, JSON.stringify(Array.from(newSelected)))
        localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(newStack))
        localStorage.setItem(
          `${storageKey}_parentTagMap`,
          JSON.stringify(Array.from(newParentTagMap.entries()))
        )
      } catch {}
    }

    if (onSelectionChangeRef.current) {
      onSelectionChangeRef.current(newSelected, 'selectAll', newParentTagMap)
    }
  }, [visibleGroups, storageKey, collapsedDimensionGroups])

  const handleInvertSelection = useCallback(() => {
    const allItems = getAllKeys(visibleGroups, undefined, [], collapsedDimensionGroups)
    const newSelected = new Set<string>()
    const newStack: string[] = []
    const newParentTagMap = new Map<string, string[]>()

    allItems.forEach(item => {
      if (!selectedTags.has(item.key)) {
        newSelected.add(item.key)
        newStack.push(item.key)
        if (item.ancestorChain) {
          newParentTagMap.set(item.key, item.ancestorChain)
        }
      }
    })

    setSelectedTags(newSelected)
    setSelectionStack(newStack)
    setParentTagMap(newParentTagMap)
    setLastInteractedRowId(null)

    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_selectedTags`, JSON.stringify(Array.from(newSelected)))
        localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(newStack))
        localStorage.setItem(
          `${storageKey}_parentTagMap`,
          JSON.stringify(Array.from(newParentTagMap.entries()))
        )
      } catch {}
    }

    if (onSelectionChangeRef.current) {
      onSelectionChangeRef.current(newSelected, 'invert', newParentTagMap)
    }
  }, [visibleGroups, selectedTags, storageKey, collapsedDimensionGroups])

  // 默认展开 5 级：预计算第 6 级及更深的父标签 key
  const defaultCollapsedTagKeys = useMemo(
    () => collectDefaultCollapsedTagKeys(visibleGroups, handleVisibleAndHiddenTags),
    [visibleGroups, handleVisibleAndHiddenTags]
  )
  // 记录用户手动展开过的节点，避免树/刻度重投影时被默认折叠策略再次收回
  const userExpandedTagKeysRef = useRef<Set<string>>(new Set())
  const [collapsedTags, setCollapsedTags] = useState<Set<string>>(
    () => new Set(defaultCollapsedTagKeys)
  )

  // 树数据或 maxScaleDepth 变化时补齐默认折叠项；用户已手动展开的节点保持展开
  useEffect(() => {
    setCollapsedTags(prev => {
      let changed = false
      const next = new Set(prev)
      defaultCollapsedTagKeys.forEach(key => {
        if (userExpandedTagKeysRef.current.has(key)) {
          if (next.delete(key)) changed = true
        } else if (!next.has(key)) {
          next.add(key)
          changed = true
        }
      })
      return changed ? next : prev
    })
  }, [defaultCollapsedTagKeys])

  // 工作区切换时重置用户展开覆盖记录
  const lastExpansionWorkspaceRef = useRef(workspacePath)
  useEffect(() => {
    if (lastExpansionWorkspaceRef.current !== workspacePath) {
      lastExpansionWorkspaceRef.current = workspacePath
      userExpandedTagKeysRef.current = new Set()
      setCollapsedTags(new Set())
    }
  }, [workspacePath])

  const toggleTagExpand = useCallback((tagValue: string) => {
    setCollapsedTags(prev => {
      const next = new Set(prev)
      if (next.has(tagValue)) {
        next.delete(tagValue)
        userExpandedTagKeysRef.current.add(tagValue)
      } else {
        next.add(tagValue)
        userExpandedTagKeysRef.current.delete(tagValue)
      }
      return next
    })
  }, [])

  const [containerHeight, setContainerHeight] = useState(600)
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(0)
  const scrollRafRef = useRef<number | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const updateHeight = () => {
      const nextHeight = container.clientHeight || 600
      setContainerHeight(prev => (prev === nextHeight ? prev : nextHeight))
    }

    updateHeight()

    // 监听容器尺寸变化（窗口 resize、侧边栏折叠、SplitPane 拖动等）时重新计算虚拟列表高度
    // SplitPane 拖拽期间自动挂起，松手后立即同步，避免横向调宽时反复触发 clientHeight 重排
    return observeElementResize(container, updateHeight)
  }, [])

  const flatRows = useDimensionTreeFlatRows({
    visibleGroups,
    collapsedDimensionGroups,
    collapsedTags,
    isTagSelected,
    handleVisibleAndHiddenTags,
    maxScaleDepth
  })

  // 精准虚拟滚动计算：Header 40px (32px + mb-2 8px), Tag 26px
  const HEADER_HEIGHT = 40
  const TAG_HEIGHT = 26
  const VIRTUAL_THRESHOLD = 150
  // 滞后缓冲策略：上下各过扫 24 行，安全边距 8 行；仅当视口逼近已渲染窗口边缘时才批切换窗口，
  // 避免每滚动 1px 就 setState 重渲染或每滚 1 行就增删 DOM 引发卡顿与 Reflow
  const OVERSCAN_BEFORE = 24
  const OVERSCAN_AFTER = 24
  const SAFE_MARGIN = 8

  const { rowOffsets, totalContentHeight } = useMemo(() => {
    const offsets: number[] = new Array(flatRows.length + 1)
    let currentOffset = 0
    offsets[0] = 0
    for (let i = 0; i < flatRows.length; i++) {
      const h = flatRows[i].type === 'header' ? HEADER_HEIGHT : TAG_HEIGHT
      currentOffset += h
      offsets[i + 1] = currentOffset
    }
    return { rowOffsets: offsets, totalContentHeight: currentOffset }
  }, [flatRows])

  const computeVirtualWindow = useCallback(
    (curScrollTop: number, viewHeight: number, offsets: number[], count: number) => {
      if (count === 0) {
        return { startIndex: 0, endIndex: 0 }
      }
      // 当列表总行数较少 (<= 150 行) 时，全量渲染，零虚拟切片，确保滚动平滑且 100% 杜绝任何白屏或子标签丢损
      if (count <= VIRTUAL_THRESHOLD) {
        return { startIndex: 0, endIndex: count }
      }
      // 关键保护：回滚到顶部（scrollTop <= 5）时绝对强制重置到索引 0
      if (curScrollTop <= 5) {
        const end = Math.min(count, Math.ceil(viewHeight / TAG_HEIGHT) + OVERSCAN_AFTER)
        return { startIndex: 0, endIndex: end }
      }

      // 二分查找第一个 offset + itemHeight > scrollTop 的位置
      let low = 0
      let high = count - 1
      let target = 0
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (offsets[mid + 1] > curScrollTop) {
          target = mid
          high = mid - 1
        } else {
          low = mid + 1
        }
      }

      const start = Math.max(0, target - OVERSCAN_BEFORE)

      // 二分查找视口底部对应索引，加上向下充分过扫缓冲
      const viewBottom = curScrollTop + viewHeight
      let endTarget = count
      low = start
      high = count - 1
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (offsets[mid] >= viewBottom) {
          endTarget = mid
          high = mid - 1
        } else {
          low = mid + 1
        }
      }
      const end = Math.min(count, endTarget + OVERSCAN_AFTER)
      return { startIndex: start, endIndex: end }
    },
    []
  )

  const [windowRange, setWindowRange] = useState<{ startIndex: number; endIndex: number }>(() =>
    computeVirtualWindow(0, containerHeight, rowOffsets, flatRows.length)
  )
  const windowRangeRef = useRef(windowRange)
  windowRangeRef.current = windowRange

  const virtualMetricsRef = useRef({
    rowOffsets,
    count: flatRows.length,
    containerHeight
  })
  virtualMetricsRef.current = {
    rowOffsets,
    count: flatRows.length,
    containerHeight
  }

  // 当数据行数或容器高度变化时，同步对齐虚拟窗口
  useEffect(() => {
    const next = computeVirtualWindow(
      scrollTopRef.current,
      containerHeight,
      rowOffsets,
      flatRows.length
    )
    setWindowRange(prev =>
      prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
    )
  }, [flatRows.length, rowOffsets, containerHeight, computeVirtualWindow])

  // 卸载时清理挂起的 rAF，防内存泄漏与卸载后 setState
  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      scrollTopRef.current = e.currentTarget.scrollTop
      if (virtualMetricsRef.current.count <= VIRTUAL_THRESHOLD) return
      if (scrollRafRef.current !== null) return

      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null
        const {
          rowOffsets: offsets,
          count,
          containerHeight: viewHeight
        } = virtualMetricsRef.current
        if (count <= VIRTUAL_THRESHOLD) return

        const curScrollTop = scrollTopRef.current
        const cur = windowRangeRef.current

        // 安全区判定：视口仍处于已渲染过扫窗口的内部安全边距中时，零 setState / 零 DOM 变更
        const topSafe =
          curScrollTop <= 5
            ? cur.startIndex === 0
            : cur.startIndex === 0 ||
              curScrollTop >= offsets[Math.min(count, cur.startIndex + SAFE_MARGIN)]
        const bottomSafe =
          cur.endIndex >= count ||
          curScrollTop + viewHeight <= offsets[Math.max(0, cur.endIndex - SAFE_MARGIN)]

        if (topSafe && bottomSafe) return

        const next = computeVirtualWindow(curScrollTop, viewHeight, offsets, count)
        setWindowRange(prev =>
          prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
        )
      })
    },
    [computeVirtualWindow]
  )

  const isVirtualized = flatRows.length > VIRTUAL_THRESHOLD
  const startIndex = isVirtualized ? Math.min(windowRange.startIndex, flatRows.length) : 0
  const endIndex = isVirtualized
    ? Math.min(Math.max(windowRange.endIndex, startIndex), flatRows.length)
    : flatRows.length
  // 固定槽位复用池容量（恒大于单次可见窗口行数）：保证窗口滑动时留在视口内的行 key 与 DOM 纹丝不动，
  // 离开视口的旧槽位原地复用给新进入的行，实现滚动过程 0 次 DOM 节点销毁/新建
  const slotPoolSize = Math.max(
    endIndex - startIndex + 4,
    Math.ceil(containerHeight / TAG_HEIGHT) + OVERSCAN_BEFORE + OVERSCAN_AFTER + 8
  )

  const visibleRows = useMemo(() => {
    return flatRows.slice(startIndex, endIndex)
  }, [flatRows, startIndex, endIndex])

  return (
    <div
      data-testid="dimension-tree-sidebar"
      data-render-rev={renderRevRef.current}
      className={cn('flex flex-col h-full bg-[var(--surface-sidebar)]', className)}
    >
      {/* 标签树层级深度刻度滑块 (2~10 刻度与穿透提升，ADR-0034 §4) */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] shrink-0 text-xs text-muted-foreground select-none">
        <div className="flex items-center gap-1 min-w-0">
          <MaterialIcon icon="tune" className="text-xs text-primary" />
          <span className="text-[11px] font-medium text-foreground/80">{t('层级深度')}</span>
          <span
            data-testid="depth-display"
            className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-primary/10 text-primary font-bold"
          >
            {maxScaleDepth}
          </span>
        </div>
        <div className="flex items-center gap-2 flex-1 max-w-[100px] ml-2">
          <input
            data-testid="depth-slider"
            type="range"
            min={2}
            max={10}
            step={1}
            value={maxScaleDepth}
            onChange={e => setMaxScaleDepth(Number(e.target.value))}
            className="w-full h-1 bg-muted-foreground/25 rounded-lg appearance-none cursor-pointer accent-primary"
            title={t('拖动调整标签树显示深度 (2~10 级)')}
          />
        </div>
      </div>

      {showSelectAll && (
        <div className="flex flex-nowrap items-center justify-between gap-1.5 px-3 py-2 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] shrink-0 min-w-0">
          <div className="flex flex-nowrap items-center gap-1 min-w-0 flex-1">
            <button
              type="button"
              title={t('全选')}
              onClick={() => {
                requestAnimationFrame(() => {
                  handleSelectAll()
                })
              }}
              className="text-[10px] font-bold px-2 py-1 rounded-md bg-primary/10 text-primary hover:bg-primary/20 transition-all duration-200 cursor-pointer active:scale-95 flex items-center gap-0.5 min-w-0 overflow-hidden whitespace-nowrap"
            >
              <MaterialIcon icon="select_all" className="text-xs shrink-0" />
              <span className="truncate">{t('全选')}</span>
            </button>
            <button
              type="button"
              title={t('反选')}
              onClick={() => {
                requestAnimationFrame(() => {
                  handleInvertSelection()
                })
              }}
              className="text-[10px] font-bold px-2 py-1 rounded-md bg-muted-foreground/10 text-muted-foreground hover:bg-muted-foreground/20 transition-all duration-200 cursor-pointer active:scale-95 flex items-center gap-0.5 min-w-0 overflow-hidden whitespace-nowrap"
            >
              <MaterialIcon icon="swap_horiz" className="text-xs shrink-0" />
              <span className="truncate">{t('反选')}</span>
            </button>
          </div>
          <div className="flex flex-nowrap items-center border border-border/50 rounded-md overflow-hidden shrink min-w-0 max-w-[48%]">
            <button
              type="button"
              title={t('并集')}
              onClick={() => handleModeChangeInternal('union')}
              className={cn(
                'text-[9px] font-bold px-1.5 py-1 transition-all duration-200 cursor-pointer min-w-0 truncate whitespace-nowrap',
                unionMode === 'union'
                  ? 'bg-primary/20 text-primary'
                  : 'bg-transparent text-muted-foreground hover:bg-muted/50'
              )}
            >
              {t('并集')}
            </button>
            <button
              type="button"
              title={t('交集')}
              onClick={() => handleModeChangeInternal('intersection')}
              className={cn(
                'text-[9px] font-bold px-1.5 py-1 transition-all duration-200 cursor-pointer min-w-0 truncate whitespace-nowrap',
                unionMode === 'intersection'
                  ? 'bg-primary/20 text-primary'
                  : 'bg-transparent text-muted-foreground hover:bg-muted/50'
              )}
            >
              {t('交集')}
            </button>
          </div>
        </div>
      )}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        style={{ overflowAnchor: 'none' }}
        className="flex-1 overflow-y-auto p-4 custom-scrollbar relative mr-1.5"
      >
        {isVirtualized ? (
          <div style={{ height: `${totalContentHeight}px`, position: 'relative' }}>
            {visibleRows.map((row, idx) => {
              const absIndex = startIndex + idx
              const slotKey = `slot-${absIndex % slotPoolSize}`
              return (
                <DimensionTreeRow
                  key={slotKey}
                  row={row}
                  virtualTop={rowOffsets[absIndex] ?? 0}
                  isExportMode={isExportMode}
                  isRowLoading={Boolean(isFiltering && lastInteractedRowId === row.id)}
                  onTagRowInteract={setLastInteractedRowId}
                  toggleDimensionGroupCollapsed={toggleDimensionGroupCollapsed}
                  toggleTagExpand={toggleTagExpand}
                  toggleTagSelection={toggleTagSelection}
                  handleTagClickInternal={handleTagClickInternal}
                  onClusterContextMenu={handleOpenClusterContextMenu}
                />
              )
            })}
          </div>
        ) : (
          <div>
            {visibleRows.map(row => (
              <DimensionTreeRow
                key={row.id}
                row={row}
                isExportMode={isExportMode}
                isRowLoading={Boolean(isFiltering && lastInteractedRowId === row.id)}
                onTagRowInteract={setLastInteractedRowId}
                toggleDimensionGroupCollapsed={toggleDimensionGroupCollapsed}
                toggleTagExpand={toggleTagExpand}
                toggleTagSelection={toggleTagSelection}
                handleTagClickInternal={handleTagClickInternal}
                onClusterContextMenu={handleOpenClusterContextMenu}
              />
            ))}
          </div>
        )}
      </div>

      {/* Phase 3：自动分组与成员标签右键微调菜单（重命名 / 固定 / 拆分 / 移动标签） */}
      {clusterContextMenu && (
        <div
          data-testid="pan-cluster-context-menu"
          className="fixed z-50 min-w-[180px] rounded-md border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-lg"
          style={{
            left: Math.min(clusterContextMenu.x, Math.max(8, window.innerWidth - 220)),
            top: Math.min(clusterContextMenu.y, Math.max(8, window.innerHeight - 220))
          }}
        >
          {clusterContextMenu.kind === 'cluster' ? (
            isRenamingCluster ? (
              <form
                className="flex flex-col gap-1.5 p-1"
                onSubmit={e => {
                  e.preventDefault()
                  const trimmed = renameClusterInput.trim()
                  if (!trimmed) return
                  void applyClusterOverrideAction('rename', { newName: trimmed })
                }}
              >
                <input
                  data-testid="pan-cluster-rename-input"
                  type="text"
                  autoFocus
                  value={renameClusterInput}
                  onChange={e => setRenameClusterInput(e.target.value)}
                  placeholder={t('输入新分组名称')}
                  className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
                />
                <div className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setIsRenamingCluster(false)
                      setClusterContextMenu(null)
                    }}
                    className="rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="submit"
                    data-testid="pan-cluster-rename-confirm"
                    className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground hover:bg-primary/90"
                  >
                    {t('确定')}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  data-testid="pan-cluster-action-rename"
                  onClick={() => {
                    setRenameClusterInput(clusterContextMenu.displayName)
                    setIsRenamingCluster(true)
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                >
                  <MaterialIcon icon="edit" className="text-sm text-muted-foreground" />
                  <span>{t('重命名分组')}</span>
                </button>
                <button
                  type="button"
                  data-testid="pan-cluster-action-pin"
                  onClick={() => {
                    const matched = clusterGroupsInActiveRoot.find(
                      c =>
                        c.code === clusterContextMenu.clusterCode ||
                        c.clusterId === clusterContextMenu.targetClusterId
                    )
                    void applyClusterOverrideAction('pin', {
                      pinnedMemberKeys: matched?.memberKeys || [],
                      pinnedDisplayName: clusterContextMenu.displayName,
                      pinnedMediaDomain: clusterContextMenu.mediaDomain
                    })
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                >
                  <MaterialIcon icon="push_pin" className="text-sm text-muted-foreground" />
                  <span>{t('固定此分组')}</span>
                </button>
                <button
                  type="button"
                  data-testid="pan-cluster-action-split"
                  onClick={() => {
                    const matched = clusterGroupsInActiveRoot.find(
                      c =>
                        c.code === clusterContextMenu.targetClusterId ||
                        c.clusterId === clusterContextMenu.targetClusterId
                    )
                    void applyClusterOverrideAction('split', {
                      releasedMemberKeys: matched?.memberKeys || []
                    })
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-destructive hover:bg-accent"
                >
                  <MaterialIcon icon="call_split" className="text-sm" />
                  <span>{t('拆分此分组')}</span>
                </button>
              </div>
            )
          ) : (
            <div className="flex flex-col gap-0.5">
              <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                {t('移动到分组')}
              </div>
              {clusterGroupsInActiveRoot
                .filter(c => c.code !== clusterContextMenu.targetClusterId)
                .map(dest => (
                  <button
                    key={dest.clusterId}
                    type="button"
                    data-testid="pan-cluster-action-move"
                    onClick={() => {
                      void applyClusterOverrideAction('move_member', {
                        memberKey: clusterContextMenu.memberKey,
                        destinationClusterId: dest.clusterId,
                        destinationDisplayName: dest.displayName
                      })
                    }}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                  >
                    <MaterialIcon
                      icon="drive_file_move"
                      className="text-sm text-muted-foreground"
                    />
                    <span className="truncate">{dest.displayName}</span>
                  </button>
                ))}
              {clusterGroupsInActiveRoot.filter(c => c.code !== clusterContextMenu.targetClusterId)
                .length === 0 && (
                <div className="px-2 py-1 text-[11px] text-muted-foreground/70">
                  {t('暂无其他可移入分组')}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export const DimensionTreeSidebar = React.memo(DimensionTreeSidebarInner)
DimensionTreeSidebar.displayName = 'DimensionTreeSidebar'
