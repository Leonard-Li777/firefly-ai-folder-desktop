/**
 * TagTreeQuery · 全量受控预置维度与标签回填（includeAllPresetTags 路径）
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更，压降主文件至 <=1500 行红线内）。
 */
import type { DimensionGroup } from '@firefly/types'
import {
  concept,
  resolveSubdimensionRoot,
  ROOT_DIMENSION_META,
  isControlledConcept,
  CONTROLLED_CODE_TO_CANONICAL_NAME
} from '@firefly/shared'
import { DeterministicCodeGenerator } from '@firefly/core-engine'
import { getGroupRootCode } from './tag-tree-query-pan-helpers'

export interface BackfillPresetTagsContext {
  finalGroups: DimensionGroup[]
  allAuthorityDims: Array<any>
  locale: string
  includeAllPresetTags: boolean
  excludeExtensionDimension: boolean
  aliasMap: Record<string, string>
  aliasResolver: (code: string, fallbackName?: string) => string
}

/**
 * 当 includeAllPresetTags 为 true 时，从本地权威配置管理器回填全部受控预置维度与标签（未命中文件时记为 0）。
 */
export function backfillAllPresetTags(ctx: BackfillPresetTagsContext): void {
  const {
    finalGroups,
    allAuthorityDims,
    locale,
    includeAllPresetTags,
    excludeExtensionDimension,
    aliasMap,
    aliasResolver
  } = ctx

  // 8. 当 includeAllPresetTags 为 true 时（批量标签、维度管理等视图），
  // 从本地权威配置管理器（ConfigDbManager）回填全部受控预置维度与标签（未命中文件时记为 0）
  if (includeAllPresetTags && allAuthorityDims && allAuthorityDims.length > 0) {
    const groupById = new Map<number, DimensionGroup>()
    const groupByCode = new Map<string, DimensionGroup>()

    for (const g of finalGroups) {
      if (typeof g.id === 'number') groupById.set(g.id, g)
      if (g.code) groupByCode.set(g.code, g)
    }

    // 性能优化：预建 O(1) 反向索引表，替代内层每个预置标签反复 Object.entries 全表线性扫描
    const canonicalLowerToCode = new Map<string, string>()
    for (const [c, canon] of Object.entries(CONTROLLED_CODE_TO_CANONICAL_NAME)) {
      const lower = canon.toLowerCase()
      if (!canonicalLowerToCode.has(lower)) {
        canonicalLowerToCode.set(lower, c)
      }
    }
    const aliasLowerToCode = new Map<string, string>()
    for (const [c, disp] of Object.entries(aliasMap)) {
      const lower = disp.toLowerCase()
      if (!aliasLowerToCode.has(lower)) {
        aliasLowerToCode.set(lower, c)
      }
    }

    for (const authDim of allAuthorityDims) {
      const dimCode = authDim.code
      const dimId = authDim.id
      const dimName = authDim.name
      const dimFlag = authDim.metadata?.flag || authDim.flag

      // 排除扩展名维度
      if (
        excludeExtensionDimension &&
        (dimFlag?.isExtensionDimension ||
          /扩展名|Extension/i.test(dimCode || '') ||
          /扩展名|Extension/i.test(dimName || ''))
      ) {
        continue
      }

      // 寻找对应已存在的维度组（严格按 code 或 id 精准匹配，杜绝按 name 模糊匹配避免同名子维度与根维度串扰）
      type ExtendedDimensionGroup = DimensionGroup & {
        parentCodes?: string[]
        rootCode?: string
      }

      let targetGroup: ExtendedDimensionGroup | undefined =
        (dimCode ? (groupByCode.get(dimCode) as ExtendedDimensionGroup | undefined) : undefined) ||
        (dimId !== undefined
          ? (groupById.get(dimId) as ExtendedDimensionGroup | undefined)
          : undefined)

      if (!targetGroup) {
        // 如果该维度尚未在 finalGroups 中，则创建该维度组
        const resolvedName = aliasResolver(dimCode, dimName || dimCode)
        const canonicalId =
          dimId ?? (dimCode && ROOT_DIMENSION_META[dimCode]?.id) ?? 10000 + finalGroups.length
        const rootDimCode = dimCode ? resolveSubdimensionRoot(dimCode) : undefined
        const newGroup: ExtendedDimensionGroup = {
          id: canonicalId,
          name: resolvedName,
          level: authDim.depth || authDim.level || (rootDimCode && rootDimCode !== dimCode ? 2 : 1),
          tags: [],
          code: dimCode,
          order: canonicalId || 9999,
          sort_order: canonicalId || 9999,
          isMultiSelect: dimFlag?.isMultiSelect ?? false,
          parentCodes: authDim.parentCodes || [],
          rootCode: rootDimCode || dimCode,
          triggerConditions: authDim.triggerConditions || [],
          meta: {
            source: 'builtin',
            order: canonicalId || 9999,
            sort_order: canonicalId || 9999,
            parentCodes: authDim.parentCodes || [],
            rootCode: rootDimCode || dimCode,
            triggerConditions: authDim.triggerConditions || [],
            ...(dimFlag ? { flag: dimFlag } : {})
          },
          metadata: {
            source: 'builtin',
            order: canonicalId || 9999,
            sort_order: canonicalId || 9999,
            parentCodes: authDim.parentCodes || [],
            rootCode: rootDimCode || dimCode,
            triggerConditions: authDim.triggerConditions || [],
            ...(dimFlag ? { flag: dimFlag } : {})
          }
        }
        targetGroup = newGroup
        finalGroups.push(newGroup)
        if (newGroup.code) groupByCode.set(newGroup.code, newGroup)
        if (typeof newGroup.id === 'number') groupById.set(newGroup.id, newGroup)
      } else {
        // 确保既有维度组上的 metadata.flag 包含权威配置中的 flag（如 isPanDimension）以及父级关联
        const rootDimCode = dimCode ? resolveSubdimensionRoot(dimCode) : undefined
        if (
          authDim.parentCodes &&
          (!targetGroup.parentCodes || targetGroup.parentCodes.length === 0)
        ) {
          targetGroup.parentCodes = authDim.parentCodes
        }
        if (authDim.triggerConditions && !(targetGroup as any).triggerConditions) {
          ;(targetGroup as any).triggerConditions = authDim.triggerConditions
        }
        if (rootDimCode && !targetGroup.rootCode) {
          targetGroup.rootCode = rootDimCode
        }
        if (dimFlag) {
          // 权威策略覆盖既有维度组：多选策略同样以 flag 为准（修复根 meta 硬编码 true 的历史短路）
          if (dimFlag.isMultiSelect !== undefined) {
            targetGroup.isMultiSelect = dimFlag.isMultiSelect === true
          }
          const prevMeta =
            typeof targetGroup.metadata === 'object' && targetGroup.metadata !== null
              ? targetGroup.metadata
              : {}
          const prevMetaFlag =
            typeof targetGroup.metadata === 'object' && targetGroup.metadata !== null
              ? (targetGroup.metadata as any).flag
              : undefined
          targetGroup.metadata = {
            ...prevMeta,
            ...(dimFlag.isMultiSelect !== undefined
              ? { isMultiSelect: dimFlag.isMultiSelect === true }
              : {}),
            flag: {
              ...prevMetaFlag,
              ...dimFlag
            }
          }
          const prevMetaObj =
            typeof targetGroup.meta === 'object' && targetGroup.meta !== null
              ? targetGroup.meta
              : {}
          const prevMetaObjFlag =
            typeof targetGroup.meta === 'object' && targetGroup.meta !== null
              ? (targetGroup.meta as any).flag
              : undefined
          targetGroup.meta = {
            ...prevMetaObj,
            ...(dimFlag.isMultiSelect !== undefined
              ? { isMultiSelect: dimFlag.isMultiSelect === true }
              : {}),
            flag: {
              ...prevMetaObjFlag,
              ...dimFlag
            }
          }
        }
      }

      if (!targetGroup) continue

      // 如果该预置维度含有预置标签词表（dim.tags），补全未命中的预设标签（fileCount: 0）
      if (Array.isArray(authDim.tags) && authDim.tags.length > 0) {
        // 1. 补全子维度自身独立卡片维度组中的预置标签
        if (!targetGroup.tags) targetGroup.tags = []
        const existingValues = new Set<string>()
        const existingCodes = new Set<string>()
        for (const t of targetGroup.tags) {
          if (t.tagValue) existingValues.add(t.tagValue.toLowerCase())
          if ((t as any).name) existingValues.add(String((t as any).name).toLowerCase())
          if (t.code) existingCodes.add(t.code)
        }

        for (let tagIdx = 0; tagIdx < authDim.tags.length; tagIdx++) {
          const presetTagName = authDim.tags[tagIdx]
          if (!presetTagName || typeof presetTagName !== 'string') continue
          const trimmed = presetTagName.trim()
          if (!trimmed || existingValues.has(trimmed.toLowerCase())) continue
          if (trimmed === targetGroup.name.trim()) continue

          // 权威受控码优先：若预置标签收录于受控词典，直接使用权威受控码；若未收录，走标准扩展派生码，严禁私造伪代码
          let tagCode: string | undefined
          if (isControlledConcept(trimmed)) {
            tagCode = concept(trimmed)
          } else {
            const lowerTrimmed = trimmed.toLowerCase()
            tagCode = canonicalLowerToCode.get(lowerTrimmed) || aliasLowerToCode.get(lowerTrimmed)
            if (!tagCode) {
              tagCode = DeterministicCodeGenerator.generate(trimmed, locale || 'zh-CN')
            }
          }
          if (existingCodes.has(tagCode)) continue
          const resolvedTagName = aliasResolver(tagCode, trimmed)
          if (
            !resolvedTagName ||
            resolvedTagName.trim() === targetGroup.name.trim() ||
            existingValues.has(resolvedTagName.toLowerCase())
          ) {
            continue
          }
          const groupRootCode = getGroupRootCode(targetGroup)
          targetGroup.tags.push({
            dimensionId: targetGroup.id,
            dimensionCode: groupRootCode,
            dimensionName: targetGroup.name,
            tagValue: resolvedTagName,
            fileCount: 0,
            level: 1,
            code: tagCode,
            codePath: `/${groupRootCode}/${tagCode}`,
            namePath: `/${targetGroup.name}/${resolvedTagName}`,
            viaParentCode: groupRootCode,
            parentCodes: [groupRootCode],
            isMultiSelect: targetGroup.isMultiSelect ?? false,
            order: tagIdx + 1,
            meta: { order: tagIdx + 1, sort_order: tagIdx + 1 }
          })
          existingCodes.add(tagCode)
          existingValues.add(trimmed.toLowerCase())
          existingValues.add(resolvedTagName.toLowerCase())
        }

        // 2. 注意：受控子维度的预置标签仅保留在子维度自身，严禁平铺 push 到所属一级受控根维度中（避免文件用途等卡片混入处理状态、安全等级等子标签）
      }
    }
  }
}
