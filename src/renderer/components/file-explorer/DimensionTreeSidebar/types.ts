/**
 * 维度标签树侧边栏类型定义、常量与默认折叠工具
 * 大文件模块化拆分：从 DimensionTreeSidebar.tsx 原样迁出
 */

import type { DimensionGroup,DimensionTag,SelectedTag,UnionMode } from '@firefly/types'
import type { DimensionTreeNode } from '../AnalyzedDirectory/types'
import { dimensionNodeKey,resolveTagsToUse } from '../dimension-tree-utils'

/**
 * 稳定空数组引用（模块级常量）：
 * 若作为默认参数每次渲染都新建 `[]`，会击穿 handleVisibleAndHiddenTags / visibleGroups 的
 * useMemo 依赖，导致每渲染（含滚动事件）全量重建树与穿透提升 DFS，威胁 60FPS 单帧 <1ms (AC-3)。
 */
export const EMPTY_PAN_DIMENSION_IDS: number[] = []

/**
 * 默认展开标签层级数：仅自动展开前 5 级标签，第 6 级及更深默认折叠，需用户手动点击展开。
 * 与 maxScaleDepth（默认 8）解耦：maxScaleDepth 决定树构建上限，此常量仅决定初始展开面。
 */
export const DEFAULT_EXPANDED_TAG_LEVELS = 5

/**
 * 收集默认需要折叠的标签 key（第 6 级及更深的父标签）。
 * 仅统计确实存在可见子级的节点，避免为叶子节点渲染无意义的展开箭头。
 */
export function collectDefaultCollapsedTagKeys(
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
export interface ClusterContextMenuState {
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
export interface DimensionTreeRowProps {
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
