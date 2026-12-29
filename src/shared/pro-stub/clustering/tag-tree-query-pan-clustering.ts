import type { DimensionGroup, GetDimensionGroupsOptions } from '@firefly/types'

/**
 * 开源构建最小降级存根（`@pro/clustering/tag-tree-query-pan-clustering`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export const tagTreeQueryPanClusteringMixin = {
  async clusterPanDimensionTags(
    _groups: DimensionGroup[],
    _pathCountMap?: Record<string, number>,
    _tagFilesMap?: Map<string, Set<string>>,
    _opts?: GetDimensionGroupsOptions
  ): Promise<void> {},

  async clusterSinglePanDimensionGroup(
    _g: DimensionGroup,
    _pathCountMap?: Record<string, number>,
    _tagFilesMap?: Map<string, Set<string>>,
    _opts?: GetDimensionGroupsOptions
  ): Promise<void> {}
}
