/**
 * TagTreeQuery · Omni 受控分类树合并与内容标签多级树化汇聚
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更，压降主文件至 <=1500 行红线内）。
 */
import type {
  DimensionFlags,
  DimensionGroup,
  DimensionTag,
  GetDimensionGroupsOptions
} from '@firefly/types'
import {
  LogCategory,
  logger,
  CANONICAL_NAMES,
  concept,
  resolveSubdimensionRoot,
  classifyDimensionMutexScope,
  getParentDimensionCodeOfTag,
  ROOT_DIMENSION_META
} from '@firefly/shared'
import { omniClient } from '../../../services/omni-client'
import type { OmniTaxonomyNode } from '../../../services/omni-client'
import {
  CONTENT_TAGS_CODE,
  CONTENT_TAGS_TAIL_ORDER,
  ROOT_DIMENSION_CODES,
  deriveTagMultiSelect
} from './tag-tree-query-shared'
import { normalizeCodePath } from './tag-tree-query-path-utils'

export interface MergeOmniTaxonomyContext {
  db: any
  buildOmniEdgesFromTree: (rootNodes: OmniTaxonomyNode[]) => void
  opts: GetDimensionGroupsOptions
  locale: string
  workspaceDirectoryPath?: string
  effectiveWorkspaceId?: number | string
  effectiveDirectoryPrefix?: string
  showMissing?: boolean
  /** 快速通道已尝试拉取 Omni 分类树并失败时置 true，避免同轮以不同参数重复撞超时 */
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

/**
 * 合并 Omni 受控分类树（builtin / omw）并执行内容标签多级拓扑汇聚与文件去重统计。
 */
export async function mergeOmniTaxonomyAndContentTags(
  ctx: MergeOmniTaxonomyContext
): Promise<MergeOmniTaxonomyResult> {
  const {
    db,
    buildOmniEdgesFromTree,
    opts,
    locale,
    workspaceDirectoryPath,
    effectiveWorkspaceId,
    effectiveDirectoryPrefix,
    showMissing,
    skipOmniTreeFetch = false,
    includeAllPresetTags,
    removeEmptyTags,
    excludeExtensionDimension,
    tagRows,
    tagCountMap,
    tagParentCountMap,
    tagFilesMap,
    tagChainsMap,
    pathCountMap,
    hasPathIndex,
    groups,
    seenDimCodes,
    assignedCodes,
    aliasMap,
    aliasResolver,
    dynamicTagsByParent,
    authorityDimByCode,
    authorityDimById,
    allAuthorityDims
  } = ctx

  // 6. 合并 Omni 受控分类树（builtin / omw 不再入库主库，走 HTTP API 拉取树结构）
  const dbPath = (db as any).name
  let treeRes: Awaited<ReturnType<typeof omniClient.getTaxonomyTree>> | null = null
  if (!skipOmniTreeFetch) {
    try {
      const targetWorkspaceId = effectiveWorkspaceId ?? opts.workspaceId
      const targetDirectoryPrefix =
        effectiveDirectoryPrefix !== undefined
          ? effectiveDirectoryPrefix
          : targetWorkspaceId !== undefined
            ? undefined
            : workspaceDirectoryPath
      treeRes = await omniClient.getTaxonomyTree(locale, undefined, dbPath, {
        workspaceId: targetWorkspaceId,
        directoryPrefix: targetDirectoryPrefix,
        ...(showMissing !== undefined ? { showMissing } : {})
      })
    } catch (omniErr) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[TagTreeQuery] omniClient.getTaxonomyTree 失败，降级使用本地预设维度:',
        omniErr
      )
    }
  }
  // 将 Omni 受控树父→子边注入邻接图（复用本次 HTTP 结果，无需再次请求）
  if (treeRes?.rootNodes) {
    buildOmniEdgesFromTree(treeRes.rootNodes)
  }

  // 构建全量 Omni 受控多级节点（含别名/名称）到顶层 Root Code 的映射，支持深层标签精准归位；
  // 同步将 Omni 按当前 locale 译好的受控节点名补入 aliasMap，确保下游 content_tags/孤儿节点在非中文环境下也沿用译名。
  const omniCodeToRootCodeMap = new Map<string, string>()
  if (treeRes?.rootNodes) {
    const mapOmniSubtree = (node: OmniTaxonomyNode, rootCode: string) => {
      if (node.code) omniCodeToRootCodeMap.set(node.code, rootCode)
      if (node.name) omniCodeToRootCodeMap.set(node.name, rootCode)
      if (
        node.code &&
        node.name &&
        node.name !== node.code &&
        (!aliasMap[node.code] || aliasMap[node.code] === node.code)
      ) {
        aliasMap[node.code] = node.name
      }
      for (const child of node.children || []) {
        mapOmniSubtree(child, rootCode)
      }
    }
    for (const root of treeRes.rootNodes) {
      mapOmniSubtree(root, root.code)
    }
  }

  // 已占用的数值 ID（本地维度组 canonicalId）集合，避免与受控根维度规范 ID 冲突
  const usedNumericIds = new Set<number>(groups.map(g => g.id))

  const omniGroups: Array<Omit<DimensionGroup, 'tags'> & { tags: DimensionTag[] }> =
    treeRes?.rootNodes
      ? treeRes.rootNodes.map((root, rootIdx) => {
          // 受控根维度采用本地权威规范 ID（builtin.file_type=1 / content_tags=28 / content_rating=162 …），
          // 使前端的 ID 兜底判定（如 isFileTypeDimension 的 `id === 1`）在 omni 组上同样成立；
          // 仅当权威表缺失或该 ID 已被本地维度组占用时，才退回 10000 + 序号 的隔离区间。
          const authority =
            authorityDimByCode.get(root.code) ||
            (ROOT_DIMENSION_META[root.code]?.id !== undefined
              ? authorityDimById.get(ROOT_DIMENSION_META[root.code].id)
              : undefined)
          const canonicalId = authority?.id ?? ROOT_DIMENSION_META[root.code]?.id
          const id =
            canonicalId !== undefined && !usedNumericIds.has(canonicalId)
              ? canonicalId
              : 10000 + rootIdx
          usedNumericIds.add(id)
          const tags: DimensionTag[] = []

          // 后序递归汇聚整棵子树的唯一下属文件集合（保证祖先节点包含全部子孙命中，避免父级 count=0 被误裁剪）
          const nodeFilesMap = new Map<string, Set<string>>()
          const computeNodeSubtreeFiles = (node: OmniTaxonomyNode): Set<string> => {
            const fileSet = new Set<string>()

            // 1. 本节点自身命中文件（基于当前工作区与目录作用域的 tagFilesMap，100% 遵从受控 Code）
            const directFiles = tagFilesMap.get(node.code)
            if (directFiles) {
              for (const f of directFiles) fileSet.add(f)
            }

            // 2. 本地数据库中归属于当前 node.code 的动态扩展标签（含多级递归）
            const collectDynFiles = (pCode: string) => {
              const dynList = dynamicTagsByParent.get(pCode) || []
              for (const dyn of dynList) {
                const dynFiles = tagFilesMap.get(dyn.code)
                if (dynFiles) {
                  for (const f of dynFiles) fileSet.add(f)
                }
                collectDynFiles(dyn.code)
              }
            }
            collectDynFiles(node.code)

            // 3. 递归汇聚全部子节点的下属文件集合
            for (const child of node.children || []) {
              const childSet = computeNodeSubtreeFiles(child)
              for (const f of childSet) fileSet.add(f)
            }

            nodeFilesMap.set(node.code, fileSet)
            return fileSet
          }

          computeNodeSubtreeFiles(root)

          const collect = (
            node: OmniTaxonomyNode,
            parentCode: string,
            level: number,
            parentCodePath = `/${node.code}`,
            parentNamePath = `/${node.name}`
          ) => {
            // A. Omni 受控树定义的子节点
            for (const child of node.children || []) {
              const code = child.code
              assignedCodes.add(code)
              const subtreeFiles = nodeFilesMap.get(code)
              let count =
                subtreeFiles !== undefined
                  ? subtreeFiles.size
                  : (child.fileCount ??
                    tagParentCountMap.get(`${code}::${parentCode}`) ??
                    tagCountMap.get(code) ??
                    0)

              // 直通透传：优先采用 Omni 已物化的 codePath / namePath（spec §3.4.1），
              // 仅在 Omni 未回填时按父链兜底拼接，杜绝「组装后打平再递归拼树」的双重损耗。
              const currentCodePath = child.codePath || `${parentCodePath}/${child.code}`
              const currentNamePath = child.namePath || `${parentNamePath}/${child.name}`
              const normOmniPath = normalizeCodePath(currentCodePath)
              const omniPhysicalPaths =
                Array.isArray(child.codePaths) && child.codePaths.length > 0
                  ? child.codePaths
                  : undefined
              if (omniPhysicalPaths) {
                // Omni 已通过 codePaths 显式指出该逻辑节点对应的真实物理路径集合（如副码归一/提权/同名合并/子树拒绝）：
                // 逻辑路径 normOmniPath 在物理 pathCountMap 中可能缺失或计数偏离，优先采用 Omni 精确去重计数，
                // 并同步回填 pathCountMap[normOmniPath]，防止渲染层 buildChildNode 查表缺失将徽标清零剪枝。
                if (typeof child.fileCount === 'number' && child.fileCount >= 0) {
                  count = child.fileCount
                } else if (normOmniPath && pathCountMap[normOmniPath] !== undefined) {
                  count = pathCountMap[normOmniPath]
                }
                if (normOmniPath) {
                  pathCountMap[normOmniPath] = count
                }
              } else if (normOmniPath) {
                if (pathCountMap[normOmniPath] !== undefined) {
                  count = pathCountMap[normOmniPath]
                } else if (hasPathIndex) {
                  // 路径前缀索引池已建立，未命中说明此物理路径下 0 文件命中 (杜绝跨分支/跨介质虚假计数继承)
                  count = 0
                }
              }
              tags.push({
                dimensionId: id,
                dimensionCode: root.code,
                dimensionName: aliasResolver(root.code, root.name),
                tagValue: aliasResolver(child.code, child.name),
                fileCount: count,
                level,
                code,
                codePath: currentCodePath,
                ...(omniPhysicalPaths ? { codePaths: omniPhysicalPaths } : {}),
                namePath: currentNamePath,
                viaParentCode: parentCode || root.code,
                parentCodes: child.parentCodes || (parentCode ? [parentCode] : []),
                isMultiSelect: false,
                order: child.sortOrder,
                // fromControlledTree：Omni 受控树节点来源标记（铁闸门禁跨域撞名豁免的判定锚，
                // 见下方铁闸注释；动态扩展/预设补全/本地孤儿标签不得携带）
                meta: {
                  sort_order: child.sortOrder,
                  order: child.sortOrder,
                  fromControlledTree: true
                }
              })
              collect(child, code, level + 1, currentCodePath, currentNamePath)
            }
            // B. 本地数据库中归属于当前 node.code 的动态扩展标签（支持深层多级后代递归）
            const collectDynamic = (
              parentCodeKey: string,
              curLevel: number,
              curCodePath: string,
              curNamePath: string
            ) => {
              const dynChildren = dynamicTagsByParent.get(parentCodeKey) || []
              for (const dyn of dynChildren) {
                if (tags.some(t => t.code === dyn.code || t.tagValue === dyn.name)) {
                  assignedCodes.add(dyn.code) // 同名已认领，避免落入孤儿池
                  continue
                }
                const branchPrefix = `${curCodePath}/${dyn.code}`
                const matchedChain = tagChainsMap
                  .get(dyn.code)
                  ?.find(c => c.code_path.startsWith(curCodePath))
                const dynCodePath = matchedChain?.code_path || branchPrefix
                const dynNamePath = matchedChain?.name_path || `${curNamePath}/${dyn.name}`

                let dynCount = dyn.count
                const normDynPath = normalizeCodePath(dynCodePath)
                if (normDynPath && pathCountMap[normDynPath] !== undefined) {
                  dynCount = pathCountMap[normDynPath]
                } else if (hasPathIndex) {
                  dynCount = 0
                }

                if (removeEmptyTags && !includeAllPresetTags && dynCount === 0) {
                  continue
                }

                assignedCodes.add(dyn.code)
                tags.push({
                  dimensionId: id,
                  dimensionCode: root.code,
                  dimensionName: aliasResolver(root.code, root.name),
                  tagValue: dyn.name,
                  fileCount: dynCount,
                  level: curLevel,
                  code: dyn.code,
                  codePath: dynCodePath,
                  namePath: dynNamePath,
                  viaParentCode: parentCodeKey,
                  parentCodes: (dyn as any).parentCodes || (parentCodeKey ? [parentCodeKey] : []),
                  isMultiSelect: dyn.meta?.isMultiSelect === true,
                  order: 9999,
                  meta: dyn.meta
                })
                collectDynamic(dyn.code, curLevel + 1, dynCodePath, dynNamePath)
              }
            }
            collectDynamic(node.code, level, parentCodePath, parentNamePath)
          }
          const resolvedRootName = aliasResolver(root.code, root.name)
          collect(
            root,
            root.code,
            1,
            root.codePath || `/${root.code}`,
            root.namePath || `/${resolvedRootName}`
          )
          return {
            id,
            name: resolvedRootName,
            level: 0,
            tags,
            code: root.code,
            order: root.sortOrder,
            sort_order: root.sortOrder,
            isMultiSelect: false,
            // metadata.flag 来自本地统一配置管理器（ConfigDbManager）按 code 的权威策略，
            // 缺失时保持原有无 flag 形态（前端退化为 ID 兜底判定）
            meta: {
              source: root.source || 'builtin',
              order: root.sortOrder,
              sort_order: root.sortOrder,
              ...(authority?.flag ? { flag: authority.flag } : {})
            },
            metadata: {
              source: root.source || 'builtin',
              order: root.sortOrder,
              sort_order: root.sortOrder,
              ...(authority?.flag ? { flag: authority.flag } : {})
            }
          }
        })
      : []
  const seenDimNames = new Set<string>()
  for (const g of groups) {
    if (g.name) seenDimNames.add(g.name)
  }

  for (const og of omniGroups) {
    const code = og.code
    if (!code || seenDimCodes.has(code)) continue
    // 根级名称去重：杜绝出现同名重复的根级维度（以先入的受控/主库主干为准）
    if (og.name && seenDimNames.has(og.name)) continue

    let tags = og.tags || []
    if (excludeExtensionDimension) {
      tags = tags.filter(
        t => !/扩展名|Extension/i.test(t.tagValue) && !/扩展名|Extension/i.test(t.code || '')
      )
    }
    if (removeEmptyTags && !includeAllPresetTags) {
      tags = tags.filter(t => t.fileCount > 0)
    }
    const isPan =
      (typeof og.metadata === 'object' && og.metadata !== null
        ? (og.metadata as any).flag?.isPanDimension
        : false) === true || (og.metadata as any)?.isPanDimension === true
    // 对于根级，如果其下没有子标签，且非批量预设模式下的泛维度，则根级数据不应输出，也不应展示
    if (tags.length === 0 && !(includeAllPresetTags && isPan)) continue

    seenDimCodes.add(code)
    if (og.name) seenDimNames.add(og.name)

    // 子标签按 order / sort_order 升序优先排序
    tags.sort((a, b) => {
      const orderA = a.order !== undefined && a.order > 0 ? a.order : 999999
      const orderB = b.order !== undefined && b.order > 0 ? b.order : 999999
      return orderA - orderB
    })

    groups.push({ ...og, tags })
  }

  // 顶层主干根节点按 sort_order 升序排序
  groups.sort((a, b) => {
    // builtin.content_tags 恒定垫底（无条件，优先于 order 档，与前端比较层口径统一）
    const isTailA = a.code === CONTENT_TAGS_CODE
    const isTailB = b.code === CONTENT_TAGS_CODE
    if (isTailA !== isTailB) return isTailA ? 1 : -1
    const orderA = a.order !== undefined && a.order > 0 ? a.order : 999999
    const orderB = b.order !== undefined && b.order > 0 ? b.order : 999999
    return orderA - orderB
  })

  // 彻底消除任何根级重复（按 code 与 name 去重，且严格剔除 tags 为空的非泛维度根级）
  const finalGroups: DimensionGroup[] = []
  const dedupeCodes = new Set<string>()
  const dedupeNames = new Set<string>()
  for (const g of groups) {
    if (g.code && dedupeCodes.has(g.code)) continue
    if (g.name && dedupeNames.has(g.name)) continue
    const isPan =
      (typeof g.metadata === 'object' && g.metadata !== null
        ? (g.metadata as any).flag?.isPanDimension
        : false) === true || (g.metadata as any)?.isPanDimension === true
    if ((!g.tags || g.tags.length === 0) && !(includeAllPresetTags && isPan)) continue
    if (g.code) dedupeCodes.add(g.code)
    if (g.name) dedupeNames.add(g.name)
    finalGroups.push(g)
  }

  // 注入与合并"内容标签"（builtin.content_tags）虚拟维度组及本地受控扩展标签：
  // 收纳未被受控/本地已知维度根节点覆盖的所有动态标签，并建立内部多级树形层级结构与穿透提升支持。
  const contentTagsDimId = 28 // 系统规范约定的 ID（ADR-0037）
  const contentTagDisplayName = aliasResolver(CONTENT_TAGS_CODE, '内容标签')
  const contentDimTags: DimensionTag[] = []

  // 建立已入组的 code -> DimensionGroup 映射，确保孤儿识别时优先回归所属原有维度
  const tagToGroupMap = new Map<string, DimensionGroup>()
  const tagLevelMap = new Map<string, number>()
  for (const g of finalGroups) {
    if (g.code) tagToGroupMap.set(g.code, g)
    for (const t of g.tags || []) {
      if (t.code) {
        tagToGroupMap.set(t.code, g)
        tagLevelMap.set(t.code, t.level)
      }
    }
  }

  const ensureRootDimensionGroup = (rootCode: string): DimensionGroup | undefined => {
    if (!ROOT_DIMENSION_CODES.has(rootCode)) return undefined
    let group = finalGroups.find(g => g.code === rootCode)
    if (!group) {
      const meta = ROOT_DIMENSION_META[rootCode]
      const displayName = aliasResolver(rootCode, meta?.name || rootCode)
      const authority =
        authorityDimByCode.get(rootCode) ||
        (meta?.id !== undefined ? authorityDimById.get(meta.id) : undefined)
      const flag = authority?.flag
      const newGroup: DimensionGroup = {
        id: meta?.id || 10000 + finalGroups.length,
        name: displayName,
        level: 0,
        tags: [],
        code: rootCode,
        order: meta?.id || 9999,
        isMultiSelect:
          flag?.isMultiSelect ??
          (rootCode === concept('文件用途') ||
            rootCode === concept('内容标签') ||
            rootCode === concept('地理位置')),
        meta: {
          source: 'builtin',
          order: meta?.id || 9999,
          sort_order: meta?.id || 9999,
          ...(flag ? { flag } : {})
        },
        metadata: {
          source: 'builtin',
          order: meta?.id || 9999,
          sort_order: meta?.id || 9999,
          ...(flag ? { flag } : {})
        }
      }
      finalGroups.push(newGroup)
      tagToGroupMap.set(rootCode, newGroup)
      dedupeCodes.add(rootCode)
      group = newGroup
    }
    return group
  }

  // 祖先追溯辅助：向上递归寻找第一个属于受控/本地已知维度的祖先与对应组
  const traceAncestorGroup = (
    parents: string[],
    visited = new Set<string>()
  ): { targetGroup: DimensionGroup; parentCode: string; level: number } | undefined => {
    for (const p of parents) {
      if (!p || visited.has(p)) continue
      visited.add(p)

      // 直接命中已有维度组或组内标签
      if (tagToGroupMap.has(p)) {
        const group = tagToGroupMap.get(p)!
        const isRootGroup = group.code === p
        const pLvl = isRootGroup ? 0 : (tagLevelMap.get(p) ?? 1)
        return { targetGroup: group, parentCode: p, level: pLvl + 1 }
      }

      // 命中受控根维度，按需动态唤醒根维度组
      if (ROOT_DIMENSION_CODES.has(p)) {
        const group = ensureRootDimensionGroup(p)
        if (group) {
          return { targetGroup: group, parentCode: p, level: 1 }
        }
      }

      // 命中泛维度（如地理位置），优先认领为独立卡片维度组，绝不向上回溯至文件类型
      const authDim = authorityDimByCode.get(p)
      const dimFlag = authDim?.flag || (authDim?.dim?.metadata?.flag as DimensionFlags | undefined)
      if (dimFlag?.isPanDimension === true) {
        let group = finalGroups.find(g => g.code === p)
        if (!group) {
          const displayName = aliasResolver(p, authDim?.name || p)
          const newGroup: DimensionGroup = {
            id: authDim?.id || 10000 + finalGroups.length,
            name: displayName,
            level: 0,
            tags: [],
            code: p,
            order: authDim?.id || 9999,
            sort_order: authDim?.id || 9999,
            isMultiSelect: dimFlag.isMultiSelect ?? true,
            meta: {
              source: 'builtin',
              order: authDim?.id || 9999,
              sort_order: authDim?.id || 9999,
              ...(dimFlag ? { flag: dimFlag } : {})
            },
            metadata: {
              source: 'builtin',
              order: authDim?.id || 9999,
              sort_order: authDim?.id || 9999,
              ...(dimFlag ? { flag: dimFlag } : {})
            }
          }
          finalGroups.push(newGroup)
          tagToGroupMap.set(p, newGroup)
          dedupeCodes.add(p)
          group = newGroup
        }
        return { targetGroup: group, parentCode: p, level: 1 }
      }

      // 命中已知受控细分映射
      const mappedRoot = resolveSubdimensionRoot(p)
      if (mappedRoot) {
        const group =
          finalGroups.find(g => g.code === mappedRoot) || ensureRootDimensionGroup(mappedRoot)
        if (group) {
          return { targetGroup: group, parentCode: p, level: 2 }
        }
      }

      // 命中 Omni 全量节点到根的映射
      if (omniCodeToRootCodeMap.has(p)) {
        const rootCode = omniCodeToRootCodeMap.get(p)!
        const group =
          finalGroups.find(g => g.code === rootCode) || ensureRootDimensionGroup(rootCode)
        if (group) {
          return { targetGroup: group, parentCode: p, level: 2 }
        }
      }

      // 递归在 tagRows 中查找 p 的父级链
      const pRow = tagRows.find(r => r.code === p)
      if (pRow) {
        let pParents: string[] = []
        try {
          pParents = JSON.parse(pRow.parent_codes || '[]')
        } catch {}
        const traced = traceAncestorGroup(pParents, visited)
        if (traced) {
          return { targetGroup: traced.targetGroup, parentCode: p, level: traced.level + 1 }
        }
      }
    }
    return undefined
  }

  // 收集受控维度内可被动态标签特化认领的代表性标签（如截图、照片、水印、摄影等）
  const controlledStemMap: Array<{
    stem: string
    targetGroup: DimensionGroup
    parentTag: DimensionTag
  }> = []
  for (const g of finalGroups) {
    if (g.code === CONTENT_TAGS_CODE) continue
    for (const t of g.tags || []) {
      if (t.tagValue && t.tagValue.length >= 2) {
        controlledStemMap.push({ stem: t.tagValue, targetGroup: g, parentTag: t })
      }
    }
  }
  // 按词长降序排列，优先长词匹配
  controlledStemMap.sort((a, b) => b.stem.length - a.stem.length)

  // ─── 阶段 1：受控维度优先认领（杜绝受控扩展深层标签误掉入内容标签）───
  for (const t of tagRows) {
    if (assignedCodes.has(t.code)) continue
    const resolvedName = aliasResolver(t.code, t.name)
    const selfFiles = tagFilesMap.get(t.code) || new Set<string>()
    const count = selfFiles.size > 0 ? selfFiles.size : tagCountMap.get(t.code) || 0
    if (removeEmptyTags && !includeAllPresetTags && count === 0) continue

    let parents: string[] = []
    try {
      parents = JSON.parse(t.parent_codes || '[]')
    } catch {
      parents = []
    }

    // 1. 同名直接认领合并
    let matchedSameName: { group: DimensionGroup; tag: DimensionTag } | null = null
    for (const g of finalGroups) {
      if (g.code === CONTENT_TAGS_CODE) continue
      const foundTag = g.tags.find(tg => tg.code === t.code || tg.tagValue === resolvedName)
      if (foundTag) {
        matchedSameName = { group: g, tag: foundTag }
        break
      }
    }
    if (matchedSameName) {
      const { group, tag } = matchedSameName
      assignedCodes.add(t.code)
      tagToGroupMap.set(t.code, group)
      if (tag.codePath && pathCountMap[tag.codePath] !== undefined) {
        tag.fileCount = pathCountMap[tag.codePath]
      } else if (hasPathIndex) {
        tag.fileCount = 0
      } else {
        tag.fileCount = Math.max(tag.fileCount, count)
      }
      continue
    }

    // 2. 祖先追溯认领
    let candidateParents = parents.filter(p => p && p !== CONTENT_TAGS_CODE)
    if (candidateParents.length === 0) {
      const directParentDim = getParentDimensionCodeOfTag(t.code)
      if (directParentDim && directParentDim !== CONTENT_TAGS_CODE) {
        candidateParents = [directParentDim]
      }
    }
    const traced = traceAncestorGroup(candidateParents)
    if (traced) {
      const { targetGroup, parentCode: effectiveParent, level: effectiveLevel } = traced

      // 路径判定：在 tagChainsMap 中查找真正以 targetGroup 与 effectiveParent 为前缀的匹配路径
      // 严禁盲借 [0]，杜绝将音频等异类物理路径借给其他维度分支
      const chains = tagChainsMap.get(t.code) || []
      const targetGroupPrefix = `/${targetGroup.code}/`
      const matchedChain = chains.find(c => {
        if (!c.code_path.startsWith(targetGroupPrefix)) return false
        if (effectiveParent !== targetGroup.code && !c.code_path.includes(`/${effectiveParent}/`))
          return false
        return true
      })

      const geoCode = concept('地理位置')
      const geoName = targetGroup.name
      let tCodePath = ''
      let tNamePath = ''

      if (matchedChain) {
        tCodePath =
          targetGroup.code === geoCode && matchedChain.code_path.includes(`/${geoCode}/`)
            ? matchedChain.code_path.substring(matchedChain.code_path.indexOf(`/${geoCode}/`))
            : matchedChain.code_path
        tNamePath =
          targetGroup.code === geoCode && matchedChain.name_path.includes(`/${geoName}/`)
            ? matchedChain.name_path.substring(matchedChain.name_path.indexOf(`/${geoName}/`))
            : matchedChain.name_path
      } else {
        tCodePath = `/${targetGroup.code}/${effectiveParent === targetGroup.code ? t.code : `${effectiveParent}/${t.code}`}`
        tNamePath = `/${targetGroup.name}/${effectiveParent === targetGroup.code ? resolvedName : `${aliasResolver(effectiveParent, effectiveParent)}/${resolvedName}`}`
      }

      const normTPath = normalizeCodePath(tCodePath)
      let branchCount = count
      if (normTPath && pathCountMap[normTPath] !== undefined) {
        branchCount = pathCountMap[normTPath]
      } else if (hasPathIndex) {
        branchCount =
          tagParentCountMap.get(`${t.code}::${effectiveParent}`) || tagCountMap.get(t.code) || 0
      }

      if (removeEmptyTags && !includeAllPresetTags && branchCount === 0) {
        continue
      }

      assignedCodes.add(t.code)
      tagToGroupMap.set(t.code, targetGroup)
      tagLevelMap.set(t.code, effectiveLevel)

      targetGroup.tags.push({
        dimensionId: targetGroup.id,
        dimensionCode: targetGroup.code || '',
        dimensionName: targetGroup.name,
        tagValue: resolvedName,
        fileCount: branchCount,
        level: effectiveLevel,
        code: t.code,
        codePath: tCodePath,
        namePath: tNamePath,
        viaParentCode: effectiveParent,
        isMultiSelect: deriveTagMultiSelect(targetGroup.code),
        order: 9999
      })
      continue
    }

    // 3. 受控词根认领：若标签以受控标签名结尾（如 macOS截图 以 截图 结尾），认领至该受控标签下
    let claimedByStem: { targetGroup: DimensionGroup; parentTag: DimensionTag } | null = null
    for (const item of controlledStemMap) {
      if (resolvedName.length > item.stem.length && resolvedName.endsWith(item.stem)) {
        claimedByStem = item
        break
      }
    }
    if (claimedByStem) {
      const { targetGroup, parentTag } = claimedByStem
      const nextLvl = (parentTag.level || 1) + 1

      const parentCodePath =
        parentTag.codePath || `/${targetGroup.code}/${parentTag.code || parentTag.tagValue}`
      const parentNamePath = parentTag.namePath || `/${targetGroup.name}/${parentTag.tagValue}`
      const branchPrefix = `${parentCodePath}/${t.code}`
      const matchedChain = tagChainsMap
        .get(t.code)
        ?.find(c => c.code_path.startsWith(parentCodePath))
      const tCodePath = matchedChain?.code_path || branchPrefix
      const tNamePath = matchedChain?.name_path || `${parentNamePath}/${resolvedName}`

      const normTPath = normalizeCodePath(tCodePath)
      let stemCount = count
      if (normTPath && pathCountMap[normTPath] !== undefined) {
        stemCount = pathCountMap[normTPath]
      } else if (hasPathIndex) {
        stemCount = 0
      }

      if (removeEmptyTags && !includeAllPresetTags && stemCount === 0) {
        continue
      }

      assignedCodes.add(t.code)
      tagToGroupMap.set(t.code, targetGroup)
      tagLevelMap.set(t.code, nextLvl)

      targetGroup.tags.push({
        dimensionId: targetGroup.id,
        dimensionCode: targetGroup.code || '',
        dimensionName: targetGroup.name,
        tagValue: resolvedName,
        fileCount: stemCount,
        level: nextLvl,
        code: t.code,
        codePath: tCodePath,
        namePath: tNamePath,
        viaParentCode: parentTag.code || parentTag.tagValue,
        isMultiSelect: deriveTagMultiSelect(targetGroup.code),
        order: 9999
      })
      continue
    }
  }

  // ─── 阶段 2：内容标签多级层级链推导与祖先树化（对齐内建标签级联逻辑）───
  interface ContentCandidate {
    code: string
    name: string
    files: Set<string>
    parents: string[]
    pathChains: Array<{ code_path: string; name_path: string }>
  }

  // 收集所有已知预置维度代码，严禁已知非内容标签维度的标签被误作为内容标签候选
  const knownPresetCodesSet = new Set<string>()
  if (allAuthorityDims) {
    for (const ad of allAuthorityDims) {
      if (ad.code === CONTENT_TAGS_CODE) continue
      if (ad.code) knownPresetCodesSet.add(ad.code)
    }
  }

  const contentCandidates: ContentCandidate[] = []
  for (const t of tagRows) {
    if (assignedCodes.has(t.code)) continue

    // 核心门禁 1：反查受控标签所属父维度，凡属于已知非内容标签受控维度的标签，严禁作为内容标签候选
    const directParentDim = getParentDimensionCodeOfTag(t.code)
    if (directParentDim && directParentDim !== CONTENT_TAGS_CODE) {
      continue
    }

    // 核心门禁 2：若 tag code 本身是已知受控维度或根维度（非内容标签），严禁作为内容标签候选
    if (
      (ROOT_DIMENSION_CODES.has(t.code) && t.code !== CONTENT_TAGS_CODE) ||
      knownPresetCodesSet.has(t.code) ||
      (Boolean(resolveSubdimensionRoot(t.code)) &&
        resolveSubdimensionRoot(t.code) !== CONTENT_TAGS_CODE)
    ) {
      continue
    }

    let parents: string[] = []
    try {
      parents = JSON.parse(t.parent_codes || '[]')
    } catch {}

    // 核心门禁 3：如果 parents 明确指向非内容标签的已知维度，严禁作为内容标签候选
    const hasKnownNonContentParent = parents.some(
      p =>
        p &&
        p !== CONTENT_TAGS_CODE &&
        (knownPresetCodesSet.has(p) ||
          ROOT_DIMENSION_CODES.has(p) ||
          Boolean(resolveSubdimensionRoot(p)))
    )
    if (hasKnownNonContentParent) {
      continue
    }

    const selfFiles = tagFilesMap.get(t.code) || new Set<string>()
    const count = selfFiles.size > 0 ? selfFiles.size : tagCountMap.get(t.code) || 0
    if (removeEmptyTags && !includeAllPresetTags && count === 0) continue

    const mPaths = [...(tagChainsMap.get(t.code) || [])]

    contentCandidates.push({
      code: t.code,
      name: aliasResolver(t.code, t.name),
      files: new Set(selfFiles),
      parents,
      pathChains: mPaths
    })
  }

  // 内部树节点网络
  interface ContentTreeNode {
    code: string
    name: string
    parentKey: string // 父节点标识 (code 或 name)，顶层为 CONTENT_TAGS_CODE
    level: number
    files: Set<string>
    childrenKeys: Set<string>
  }

  const contentNodeMap = new Map<string, ContentTreeNode>()
  const ensureContentNode = (
    code: string,
    name: string,
    parentKey: string,
    level: number
  ): ContentTreeNode => {
    const key = code || name
    if (contentNodeMap.has(key)) {
      const existing = contentNodeMap.get(key)!
      if (
        parentKey &&
        parentKey !== CONTENT_TAGS_CODE &&
        existing.parentKey === CONTENT_TAGS_CODE
      ) {
        existing.parentKey = parentKey
        existing.level = level
      }
      return existing
    }
    const node: ContentTreeNode = {
      code: code || `builtin.cat.${name}`,
      name,
      parentKey: parentKey || CONTENT_TAGS_CODE,
      level,
      files: new Set(),
      childrenKeys: new Set()
    }
    contentNodeMap.set(key, node)
    return node
  }

  // 挂载候选标签至树结构
  for (const cand of contentCandidates) {
    let assigned = false

    // 1. 优先：物化路径解析（支持 /建筑空间/文化场馆/博物馆 等明确层级链）
    if (cand.pathChains.length > 0) {
      for (const mp of cand.pathChains) {
        const rawPath = mp.name_path || mp.code_path
        if (rawPath) {
          const segments = rawPath
            .split('/')
            .map(s => s.trim())
            .filter(s => s && s !== CANONICAL_NAMES.CONTENT_TAGS && s !== CONTENT_TAGS_CODE)
          if (segments.length >= 2) {
            // 防击穿护栏：若路径首段命中受控根维度或受控子维度，严禁挂入内容标签！
            const firstSeg = segments[0]
            let matchedRootCode = Array.from(ROOT_DIMENSION_CODES).find(
              rc =>
                rc === firstSeg ||
                aliasResolver(rc, rc) === firstSeg ||
                ROOT_DIMENSION_META[rc]?.name === firstSeg
            )
            if (!matchedRootCode) {
              // 若首段为受控子维度（如摄影照片细分、图片细分、文字密度等），溯源其一级受控根维度
              const mappedRoot =
                resolveSubdimensionRoot(firstSeg) || omniCodeToRootCodeMap.get(firstSeg)
              if (mappedRoot && ROOT_DIMENSION_CODES.has(mappedRoot)) {
                matchedRootCode = mappedRoot
              }
            }
            if (matchedRootCode && matchedRootCode !== CONTENT_TAGS_CODE) {
              const rootGroup = ensureRootDimensionGroup(matchedRootCode)
              if (rootGroup) {
                let prevParent = matchedRootCode
                for (let i = 1; i < segments.length; i++) {
                  const seg = segments[i]
                  const isLast = i === segments.length - 1
                  const segCode = isLast ? cand.code : `builtin.cat.${seg}`
                  const segName = aliasResolver(segCode, seg)
                  let existingTag = rootGroup.tags.find(
                    t => t.code === segCode || t.tagValue === segName
                  )
                  if (!existingTag) {
                    existingTag = {
                      dimensionId: rootGroup.id,
                      dimensionCode: rootGroup.code || '',
                      dimensionName: rootGroup.name,
                      tagValue: segName,
                      fileCount: 0,
                      level: i,
                      code: segCode,
                      codePath: `/${rootGroup.code}/${segCode}`,
                      namePath: `/${rootGroup.name}/${segName}`,
                      viaParentCode: prevParent,
                      isMultiSelect: deriveTagMultiSelect(rootGroup.code),
                      order: 9999
                    }
                    rootGroup.tags.push(existingTag)
                  }
                  if (isLast) {
                    existingTag.fileCount = Math.max(existingTag.fileCount, cand.files.size)
                  }
                  prevParent = segCode
                }
                assigned = true
                break
              }
            }

            let prevParentKey = CONTENT_TAGS_CODE
            for (let i = 0; i < segments.length; i++) {
              const segName = segments[i]
              const isLast = i === segments.length - 1
              const segCode = isLast ? cand.code : `builtin.cat.${segName}`
              const node = ensureContentNode(segCode, segName, prevParentKey, i + 1)
              if (isLast) {
                for (const f of cand.files) node.files.add(f)
              }
              prevParentKey = node.code || node.name
            }
            assigned = true
            break
          }
        }
      }
    }

    // 2. 次优：存在父节点声明时，挂载在对应父维度下
    if (!assigned && cand.parents.length > 0) {
      const pCode = cand.parents[0]
      if (pCode && pCode !== cand.code) {
        const rootDimCode =
          resolveSubdimensionRoot(pCode) || (ROOT_DIMENSION_CODES.has(pCode) ? pCode : undefined)

        if (rootDimCode && rootDimCode !== CONTENT_TAGS_CODE) {
          const rootGroup = ensureRootDimensionGroup(rootDimCode)
          if (rootGroup) {
            let existingTag = rootGroup.tags.find(
              t => t.code === cand.code || t.tagValue === cand.name
            )
            const isDirectRootChild = pCode === rootDimCode
            if (!existingTag) {
              rootGroup.tags.push({
                dimensionId: rootGroup.id,
                dimensionCode: rootGroup.code || '',
                dimensionName: rootGroup.name,
                tagValue: cand.name,
                fileCount: cand.files.size,
                level: isDirectRootChild ? 1 : 2,
                code: cand.code,
                codePath: isDirectRootChild
                  ? `/${rootGroup.code}/${cand.code}`
                  : `/${rootGroup.code}/${pCode}/${cand.code}`,
                namePath: isDirectRootChild
                  ? `/${rootGroup.name}/${cand.name}`
                  : `/${rootGroup.name}/${aliasResolver(pCode, pCode)}/${cand.name}`,
                viaParentCode: pCode,
                isMultiSelect: deriveTagMultiSelect(rootGroup.code),
                order: 9999
              })
            } else {
              existingTag.fileCount = Math.max(existingTag.fileCount, cand.files.size)
            }
            assigned = true
          }
        } else {
          const pNode = ensureContentNode(pCode, aliasResolver(pCode, pCode), CONTENT_TAGS_CODE, 1)
          const leafNode = ensureContentNode(cand.code, cand.name, pNode.code, 2)
          for (const f of cand.files) leafNode.files.add(f)
          assigned = true
        }
      }
    }

    // 3. 兜底：未匹配到特定分类的独立标签，挂载在内容标签顶层
    if (!assigned) {
      const rootNode = ensureContentNode(cand.code, cand.name, CONTENT_TAGS_CODE, 1)
      for (const f of cand.files) rootNode.files.add(f)
    }
  }

  // 4. 复合词包含拓扑优化（短词自动作为长词的父级，如"海报" ➔ "海报设计" ➔ "海报设计大师"）
  const allNodesList = Array.from(contentNodeMap.values()).sort(
    (a, b) => a.name.length - b.name.length
  )
  for (let i = 0; i < allNodesList.length; i++) {
    const shortNode = allNodesList[i]
    if (shortNode.name.length < 2) continue
    for (let j = i + 1; j < allNodesList.length; j++) {
      const longNode = allNodesList[j]
      // 若长词以短词为词根且同属同级或待归属状态，建立直属父子链
      if (
        longNode.name.length > shortNode.name.length &&
        (longNode.name.startsWith(shortNode.name) || longNode.name.endsWith(shortNode.name)) &&
        longNode.parentKey === shortNode.parentKey
      ) {
        longNode.parentKey = shortNode.code || shortNode.name
        longNode.level = shortNode.level + 1
      }
    }
  }

  // 5. 建立双向父子关系
  for (const [key, node] of contentNodeMap.entries()) {
    if (node.parentKey && node.parentKey !== CONTENT_TAGS_CODE) {
      const parent = contentNodeMap.get(node.parentKey)
      if (parent && parent !== node) {
        parent.childrenKeys.add(key)
      }
    }
  }

  // 6. 后序遍历自底向上汇聚文件集合（保证祖先节点包含所有子孙命中，绝不因直接文件数为 0 被误剪）
  const aggregateContentSubtreeFiles = (key: string, visited = new Set<string>()): Set<string> => {
    const files = new Set<string>()
    if (visited.has(key)) return files
    visited.add(key)

    const node = contentNodeMap.get(key)
    if (!node) return files

    for (const f of node.files) files.add(f)
    for (const childKey of node.childrenKeys) {
      const childFiles = aggregateContentSubtreeFiles(childKey, visited)
      for (const f of childFiles) files.add(f)
    }

    for (const f of files) node.files.add(f)
    return files
  }

  for (const [key, node] of contentNodeMap.entries()) {
    if (node.parentKey === CONTENT_TAGS_CODE) {
      aggregateContentSubtreeFiles(key)
    }
  }

  // 7. 输出 DimensionTag 数组
  // S0-c（规格 §5.1）：内容标签维度属多选维度，单选策略不得硬编码。
  // 标签级 / 组级 / meta / metadata 四处统一由分类器派生（DEC-02 三处 metadata 同源）。
  // 未知/规则自有维度保守取单选（false），与 §5.2 的 unknown 保守分支对齐。
  const contentTagsIsMultiSelect = classifyDimensionMutexScope(CONTENT_TAGS_CODE) === 'multi'
  for (const [key, node] of contentNodeMap.entries()) {
    const count = node.files.size
    if (removeEmptyTags && !includeAllPresetTags && count === 0) continue

    const branchPrefix = `/builtin.content_tags/${node.code}`
    const allChains = tagChainsMap.get(node.code) || []
    const contentChains = allChains.filter(c => c.code_path.startsWith('/builtin.content_tags/'))
    const effectiveChains = contentChains.length > 0 ? contentChains : allChains
    const matchedChain = effectiveChains[0]
    const realCodePaths = Array.from(new Set(effectiveChains.map(c => c.code_path).filter(Boolean)))
    const cCodePath = matchedChain?.code_path || branchPrefix
    const cNamePath = matchedChain?.name_path || `/${contentTagDisplayName}/${node.name}`
    contentDimTags.push({
      dimensionId: contentTagsDimId,
      dimensionCode: CONTENT_TAGS_CODE,
      dimensionName: contentTagDisplayName,
      tagValue: node.name,
      fileCount: count,
      level: node.level,
      code: node.code,
      codePath: cCodePath,
      codePaths: realCodePaths.length > 0 ? realCodePaths : undefined,
      namePath: cNamePath,
      viaParentCode: node.parentKey,
      isMultiSelect: contentTagsIsMultiSelect,
      order: 9999
    })
  }

  const existingContentGroup = finalGroups.find(g => g.code === CONTENT_TAGS_CODE)
  if (existingContentGroup) {
    if (!existingContentGroup.tags) existingContentGroup.tags = []
    const existingTagCodes = new Set(existingContentGroup.tags.map(t => t.code || t.tagValue))
    for (const cTag of contentDimTags) {
      const codeKey = cTag.code || cTag.tagValue
      if (codeKey && !existingTagCodes.has(codeKey)) {
        existingContentGroup.tags.push(cTag)
        if (cTag.code) existingTagCodes.add(cTag.code)
        if (cTag.tagValue) existingTagCodes.add(cTag.tagValue)
      }
    }
    logger.debug(
      LogCategory.VIRTUAL_DIRECTORY,
      `[TagTreeQuery] 向既有内容标签维度组追加合并 ${contentDimTags.length} 个多级节点`
    )
  } else if (contentDimTags.length > 0 || (includeAllPresetTags && true)) {
    finalGroups.push({
      id: contentTagsDimId,
      name: contentTagDisplayName,
      level: 0,
      tags: contentDimTags,
      code: CONTENT_TAGS_CODE,
      // 恒定垫底：与 omni fast path / 回退路径的 9999 特例口径统一（缺省时前端 id 回退会得到 28 误排前排）
      order: CONTENT_TAGS_TAIL_ORDER,
      isMultiSelect: contentTagsIsMultiSelect,
      meta: {
        source: 'builtin',
        order: CONTENT_TAGS_TAIL_ORDER,
        isMultiSelect: contentTagsIsMultiSelect
      },
      metadata: {
        isPanDimension: true,
        source: 'builtin',
        order: CONTENT_TAGS_TAIL_ORDER,
        isMultiSelect: contentTagsIsMultiSelect
      }
    })
    dedupeCodes.add(CONTENT_TAGS_CODE)
    logger.debug(
      LogCategory.VIRTUAL_DIRECTORY,
      `[TagTreeQuery] 注入多级树化内容标签维度组，共 ${contentDimTags.length} 个多级节点`
    )
  }

  return { finalGroups, treeRes }
}
