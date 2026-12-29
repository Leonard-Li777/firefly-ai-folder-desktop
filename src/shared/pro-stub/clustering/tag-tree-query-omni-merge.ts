import type { DimensionGroup, GetDimensionGroupsOptions } from '@firefly/types'
import type { OmniTaxonomyNode } from '@/electron/services/omni-client'
import type { omniClient } from '@/electron/services/omni-client'

/**
 * 开源构建最小降级存根（`@pro/clustering/tag-tree-query-omni-merge`，真实实现位于 `apps/desktop/pro/src/clustering/`）
 */
export interface MergeOmniTaxonomyContext {
  db: any
  buildOmniEdgesFromTree: (rootNodes: OmniTaxonomyNode[]) => void
  opts: GetDimensionGroupsOptions
  locale: string
  workspaceDirectoryPath?: string
  effectiveWorkspaceId?: number | string
  effectiveDirectoryPrefix?: string
  showMissing?: boolean
  skipOmniTreeFetch?: boolean
  includeAllPresetTags: boolean
  removeEmptyTags: boolean
  excludeExtensionDimension: boolean
  tagRows: Array<any>
  tagCountMap: Map<string, number>
  tagParentCountMap: Map<string, number>
  tagFilesMap: Map<string, Set<string>>
  tagChainsMap: Map<string, Array<{ name_path: string; code_path: string }>>
  pathCountMap: Record<string, number>
  hasPathIndex: boolean
  groups: DimensionGroup[]
  seenDimCodes: Set<string>
  assignedCodes: Set<string>
  aliasMap: Record<string, string>
  aliasResolver: (code: string, fallbackName?: string) => string
  dynamicTagsByParent: Map<string, Array<any>>
  authorityDimByCode: Map<string, any>
  authorityDimById: Map<number, any>
  allAuthorityDims: Array<any>
}

export interface MergeOmniTaxonomyResult {
  finalGroups: DimensionGroup[]
  treeRes: Awaited<ReturnType<typeof omniClient.getTaxonomyTree>> | null
}

export async function mergeOmniTaxonomyAndContentTags(
  ctx: MergeOmniTaxonomyContext
): Promise<MergeOmniTaxonomyResult> {
  return {
    finalGroups: ctx.groups,
    treeRes: null
  }
}
