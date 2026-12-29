import type {
  DimensionFlags,
  DimensionGroup,
  DimensionGroupsResponse,
  DimensionTag,
  GetDimensionGroupsOptions
} from '@firefly/types'
import type { MediaDomain } from '@firefly/shared'
import type { OmniTaxonomyNode } from '@/electron/services/omni-client'
import {
  batchResolveTagsMediaDomain,
  clearPanDimensionClusterCache,
  getMediaDomainCanonicalName
} from '@runtime/filesystem/virtual-directory-service/tag-tree-query-pan-helpers'
import { tagTreeQueryOmniFastpathMixin } from '@runtime/filesystem/virtual-directory-service/tag-tree-query-omni-fastpath'
import { tagTreeQueryPanDomainSubsetMixin } from '@runtime/filesystem/virtual-directory-service/tag-tree-query-pan-domain-subset'
import { tagTreeQueryPanClusteringMixin } from './tag-tree-query-pan-clustering'

/**
 * 开源构建最小降级存根（`@pro/clustering/tag-tree-query-dimension-tree`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export { clearPanDimensionClusterCache, getMediaDomainCanonicalName, batchResolveTagsMediaDomain }

let hasUserTriggeredDimensionGroups = false
export function markUserTriggeredDimensionGroups(): void {
  hasUserTriggeredDimensionGroups = true
}
export function hasDimensionGroupsBeenTriggered(): boolean {
  return hasUserTriggeredDimensionGroups
}

export interface TagTreeQueryDimensionTree {
  buildResponseFromOmniTree(
    rootNodes: OmniTaxonomyNode[],
    totalNodes: number,
    opts: GetDimensionGroupsOptions,
    locale: string,
    startTime: number
  ): Promise<DimensionGroupsResponse>

  getDimensionGroups(
    options?: GetDimensionGroupsOptions | string,
    language?: string
  ): Promise<DimensionGroupsResponse>

  invalidateDimensionGroupsCache(): void

  executeGetDimensionGroups(
    options?: GetDimensionGroupsOptions | string,
    language?: string
  ): Promise<DimensionGroupsResponse>

  clusterPanDimensionTags(
    groups: DimensionGroup[],
    pathCountMap?: Record<string, number>,
    tagFilesMap?: Map<string, Set<string>>,
    opts?: GetDimensionGroupsOptions
  ): Promise<void>

  clusterSinglePanDimensionGroup(
    g: DimensionGroup,
    pathCountMap?: Record<string, number>,
    tagFilesMap?: Map<string, Set<string>>,
    opts?: GetDimensionGroupsOptions
  ): Promise<void>

  clusterDomainTagSubset(
    g: DimensionGroup,
    domain: MediaDomain,
    domainTags: DimensionTag[],
    tagFilesMap?: Map<string, Set<string>>,
    workspaceId?: string | number
  ): Promise<{
    clusters: Array<{
      clusterId?: string
      folderName: string
      path?: string[]
      conceptCode?: string
      namingTier?: 'ontology' | 'sememe' | 'medoid' | 'consensus'
      isMedoidFallback?: boolean
      isPinned?: boolean
      isUserRenamed?: boolean
      centroidEmbedding?: number[]
      tags: DimensionTag[]
    }>
    unclusteredTags: DimensionTag[]
  }>

  resolveAuthorityDimensions(): {
    byCode: Map<
      string,
      { id?: number; flag?: DimensionFlags; tags?: string[]; name?: string; dim?: any }
    >
    byId: Map<
      number,
      { id?: number; flag?: DimensionFlags; tags?: string[]; name?: string; dim?: any }
    >
    all: any[]
  }

  resolveAuthorityDimensionsByCode(): Map<string, { id?: number; flag?: DimensionFlags }>
}

export const tagTreeQueryDimensionTreeMixin = {
  ...tagTreeQueryOmniFastpathMixin,
  ...tagTreeQueryPanClusteringMixin,
  ...tagTreeQueryPanDomainSubsetMixin,

  invalidateDimensionGroupsCache(): void {},

  async getDimensionGroups(
    _options?: GetDimensionGroupsOptions | string,
    _language?: string
  ): Promise<DimensionGroupsResponse> {
    return {
      groups: [],
      analyzedFilesCount: 0,
      pathCountMap: {}
    } as DimensionGroupsResponse
  },

  async executeGetDimensionGroups(
    _options?: GetDimensionGroupsOptions | string,
    _language?: string
  ): Promise<DimensionGroupsResponse> {
    return {
      groups: [],
      analyzedFilesCount: 0,
      pathCountMap: {}
    } as DimensionGroupsResponse
  }
}
