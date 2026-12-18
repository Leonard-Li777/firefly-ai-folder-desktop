/**
 * TagTreeQuery · Omni 快速通道响应装配与权威维度策略读取混入
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更）。
 */
import type {
  DimensionFlags,
  DimensionGroup,
  DimensionGroupsResponse,
  DimensionTag,
  GetDimensionGroupsOptions
} from '@firefly/types'
import {
  LogCategory,
  logger,
  concept,
  resolveSubdimensionRoot,
  ROOT_DIMENSION_META
} from '@firefly/shared'
import { ConfigDbManager } from '../../config/config-db-manager'
import type { OmniTaxonomyNode } from '../../../services/omni-client'
import { CONTENT_TAGS_CODE } from './tag-tree-query-shared'
import { normalizeCodePath } from './tag-tree-query-path-utils'
import {
  applyPersistedPanSnapshotsReadOnly,
  broadcastDimensionGroupsPatch,
  buildDimensionTreeScopeKey,
  buildWorkspaceFilesScopeWhere,
  canUsePersistentSnapshot,
  computeBusinessDataBaseline,
  extractPanClusterEdgesFromGroups,
  getCurrentDimensionTreeRev,
  mergePanClusterEdgesIntoMap,
  queryAnalyzedFilesCountScoped,
  resolveActiveEmbeddingProfileKey,
  resolveShowMissingFiles,
  serializePanClusterEdges,
  writeDimensionTreeSnapshotAsync
} from './dimension-tree-snapshot-helper'
import {
  getGroupRootCode,
  inFlightBackgroundJobsByDb,
  isPanDimensionGroup
} from './tag-tree-query-pan-helpers'

import type { TagTreeQuery } from './TagTreeQuery'

export const tagTreeQueryOmniFastpathMixin = {
  async buildResponseFromOmniTree(
    rootNodes: OmniTaxonomyNode[],
    totalNodes: number,
    opts: GetDimensionGroupsOptions,
    locale: string,
    startTime: number
  ): Promise<DimensionGroupsResponse> {
    const pathCountMap: Record<string, number> = {}

    // 1. 递归提取全量物化路径的去重文件计数
    const extractPathCounts = (node: OmniTaxonomyNode) => {
      if (node.codePath) {
        const norm = normalizeCodePath(node.codePath)
        if (norm) {
          pathCountMap[norm] = node.fileCount ?? 0
        }
      }
      for (const child of node.children || []) {
        extractPathCounts(child)
      }
    }
    for (const root of rootNodes) {
      extractPathCounts(root)
    }

    // 2. 本地权威配置管理器（解析 flag，如 isPanDimension, isFileTypeDimension 等）
    const authorityDimsData = this.resolveAuthorityDimensions()
    const authorityDimByCode = authorityDimsData.byCode
    const authorityDimById = authorityDimsData.byId

    const usedNumericIds = new Set<number>()
    const groups: DimensionGroup[] = []

    for (let rootIdx = 0; rootIdx < rootNodes.length; rootIdx++) {
      const root = rootNodes[rootIdx]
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

      const collectTags = (
        node: OmniTaxonomyNode,
        parentCode: string,
        level: number,
        parentCodePath: string,
        parentNamePath: string
      ) => {
        for (const child of node.children || []) {
          const currentCodePath = child.codePath || `${parentCodePath}/${child.code}`
          const currentNamePath = child.namePath || `${parentNamePath}/${child.name}`
          const normOmniPath = normalizeCodePath(currentCodePath)
          const count =
            normOmniPath && pathCountMap[normOmniPath] !== undefined
              ? pathCountMap[normOmniPath]
              : (child.fileCount ?? 0)

          if (opts.removeEmptyTags && !opts.includeAllPresetTags && count === 0) {
            collectTags(child, child.code, level + 1, currentCodePath, currentNamePath)
            continue
          }

          const omniPhysicalPaths =
            Array.isArray(child.codePaths) && child.codePaths.length > 0
              ? child.codePaths
              : undefined

          tags.push({
            dimensionId: id,
            dimensionCode: root.code,
            dimensionName: root.name,
            tagValue: child.name,
            fileCount: count,
            level,
            code: child.code,
            codePath: currentCodePath,
            ...(omniPhysicalPaths ? { codePaths: omniPhysicalPaths } : {}),
            namePath: currentNamePath,
            viaParentCode: parentCode || root.code,
            parentCodes: child.parentCodes || (parentCode ? [parentCode] : []),
            isMultiSelect: false,
            order: child.sortOrder,
            meta: { sort_order: child.sortOrder, order: child.sortOrder, fromControlledTree: true }
          })

          collectTags(child, child.code, level + 1, currentCodePath, currentNamePath)
        }
      }

      collectTags(root, root.code, 1, `/${root.code}`, `/${root.name}`)

      const dimFlag = authority?.flag
      const isMulti = dimFlag?.isMultiSelect ?? false

      groups.push({
        id,
        name: root.name,
        level: 1,
        tags,
        code: root.code,
        order: root.sortOrder || rootIdx + 1,
        isMultiSelect: isMulti,
        metadata: {
          source: root.source || 'builtin',
          order: root.sortOrder || rootIdx + 1,
          isMultiSelect: isMulti,
          ...(dimFlag ? { flag: dimFlag } : {})
        },
        meta: {
          source: root.source || 'builtin',
          order: root.sortOrder || rootIdx + 1,
          isMultiSelect: isMulti,
          ...(dimFlag ? { flag: dimFlag } : {})
        }
      })
    }

    const CODE_SENSITIVE = concept('敏感内容')
    const CODE_EROTIC = concept('色情分级')
    const CODE_CONTENT_RATING = concept('内容分级')
    const isSensitiveDimension = (g: any): boolean => {
      const code = g.code || ''
      const id = Number(g.id)
      if (
        code === CODE_SENSITIVE ||
        code === CODE_EROTIC ||
        code === CODE_CONTENT_RATING ||
        (code &&
          (resolveSubdimensionRoot(code) === CODE_CONTENT_RATING ||
            resolveSubdimensionRoot(code) === CODE_SENSITIVE))
      ) {
        return true
      }
      if (id === 130 || id === 123 || id === 162) return true
      if (id >= 131 && id <= 134) return true
      if (id >= 150 && id <= 161) return true
      return false
    }

    // 对齐主路径 globalBannedNames 过滤守卫（组自身名逐组封禁；非受控树动态标签受全局根名/受控维度名封禁）
    const globalBannedNames = new Set<string>()
    for (const meta of Object.values(ROOT_DIMENSION_META)) {
      if (meta.name) globalBannedNames.add(meta.name.trim())
    }
    if (Array.isArray(authorityDimsData?.all)) {
      for (const ad of authorityDimsData.all) {
        if (ad?.name) globalBannedNames.add(String(ad.name).trim())
      }
    }
    for (const g of groups) {
      if (g.name) globalBannedNames.add(g.name.trim())
    }
    for (const g of groups) {
      if (Array.isArray(g.tags)) {
        const groupNameTrimmed = g.name.trim()
        g.tags = g.tags.filter(t => {
          const val = t.tagValue?.trim()
          if (!val) return false
          if (val === groupNameTrimmed) return false
          const fromControlledTree = (t as any)?.meta?.fromControlledTree === true
          if (!fromControlledTree && globalBannedNames.has(val)) return false
          return true
        })
      }
    }

    const validGroups = groups.filter(g => {
      if (isSensitiveDimension(g)) {
        const hasFileHit = Array.isArray(g.tags) && g.tags.some(t => (t.fileCount || 0) > 0)
        if (!hasFileHit) return false
      }
      if (g.tags && g.tags.length > 0) return true
      if (opts.includeAllPresetTags && isPanDimensionGroup(g)) return true
      return false
    })

    // 对齐主路径排序口径：builtin.content_tags 恒定垫底，其余按 order 升序
    validGroups.sort((a, b) => {
      const isTailA = a.code === CONTENT_TAGS_CODE
      const isTailB = b.code === CONTENT_TAGS_CODE
      if (isTailA !== isTailB) return isTailA ? 1 : -1
      const orderA = a.order !== undefined && a.order > 0 ? a.order : 999999
      const orderB = b.order !== undefined && b.order > 0 ? b.order : 999999
      return orderA - orderB
    })

    // 泛维度轴标签智能聚类层级化（作者、地理位置、内容标签等泛维度）
    // 提前提取当前工作区与筛选范围内各标签的底层文件指纹映射，杜绝多子标签命中同一文件时的虚高累加
    const panDimGroups = validGroups.filter(
      g => isPanDimensionGroup(g) && g.tags && g.tags.length > 0
    )

    const hasDb = Boolean(this.db && typeof this.db.prepare === 'function')
    const showMissing = resolveShowMissingFiles()
    const { scopeKey, scope } = hasDb
      ? buildDimensionTreeScopeKey(this.db, opts, showMissing, locale)
      : {
          scopeKey: '',
          scope: {
            workspaceId: undefined,
            effectiveSubDirectoryPath: undefined,
            normalizedDirPath: ''
          }
        }
    const beforeTreeRev = hasDb ? getCurrentDimensionTreeRev(this.db) : 1
    const analyzedFilesCount = hasDb
      ? queryAnalyzedFilesCountScoped(this.db, opts, showMissing)
      : undefined
    const deferPanClustering = opts.deferPanClustering !== false

    // 辅助函数：构建泛维度 tagFilesMap（统一使用同源 WHERE 作用域 + showMissing）
    const buildPanTagFilesMap = (): Map<string, Set<string>> => {
      const map = new Map<string, Set<string>>()
      if (panDimGroups.length === 0 || !hasDb) return map
      try {
        const panTagCodes = new Set<string>()
        for (const g of panDimGroups) {
          for (const t of g.tags || []) {
            if (t.code) panTagCodes.add(t.code)
            if (t.tagValue) panTagCodes.add(t.tagValue)
          }
        }
        if (panTagCodes.size > 0) {
          const allCodes = Array.from(panTagCodes)
          const CHUNK_SIZE = 200
          const scopeSql = buildWorkspaceFilesScopeWhere(this.db, opts, showMissing)
          for (let i = 0; i < allCodes.length; i += CHUNK_SIZE) {
            const codes = allCodes.slice(i, i + CHUNK_SIZE)
            const placeholders = codes.map(() => '?').join(',')
            const sql = `
              SELECT DISTINCT ftr.tag_code, ftr.file_fingerprint
              FROM file_tag_relations ftr
              JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
              ${scopeSql.joinSql}
              WHERE ftr.tag_code IN (${placeholders})
                AND ${scopeSql.whereSql}
            `
            const rows = this.db.prepare(sql).all(...codes, ...scopeSql.params) as Array<{
              tag_code: string
              file_fingerprint: string
            }>
            for (const r of rows) {
              if (!r.file_fingerprint) continue
              let set = map.get(r.tag_code)
              if (!set) {
                set = new Set<string>()
                map.set(r.tag_code, set)
              }
              set.add(r.file_fingerprint)
            }
          }
        }
      } catch (err) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] buildResponseFromOmniTree 构建 tagFilesMap 失败:',
          err
        )
      }
      return map
    }

    const wsKey = scope.workspaceId !== undefined ? String(scope.workspaceId) : undefined
    const embProfile = resolveActiveEmbeddingProfileKey()

    // 两段式渐进水合（Spec §2.2 / Ticket 04 / G4）：
    // - 开启 deferPanClustering 时：Stage 1 仅做纯 SQL 只读快照折叠 + 成簇精确去重计数（绝不在首屏同步执行
    //   全量 tagFilesMap、batchEmbedText 或 omniService.clusterDocuments）；
    //   * 若所有泛维度组均已命中持久化快照且无需重聚：直接返回已折叠且计数精确的完整树（0 跳动、0 补丁推流）；
    //   * 若任一组缺快照或命中重聚阈值：Stage 1 立即返回当前树（<50ms），Stage 2 后台单飞执行完整聚类并校验
    //     不含 pan_cluster_snapshots 的纯业务基线签名（beforeBusinessSig === afterBusinessSig）防并发外部写与自锁，
    //     随后取 finalTreeRev 落盘 dimension_tree_snapshots 并推送局部补丁。
    if (hasDb && deferPanClustering && panDimGroups.length > 0) {
      // 先保留一份未折叠副本供 Stage 2 后台完整聚类使用
      const rawGroupsForBg: DimensionGroup[] = JSON.parse(JSON.stringify(validGroups))
      const rawPathCountForBg: Record<string, number> = { ...pathCountMap }
      const readOnlyScopeSql = buildWorkspaceFilesScopeWhere(this.db, opts, showMissing)

      const { needsBackgroundRefresh, clusterChildrenEdges } = applyPersistedPanSnapshotsReadOnly(
        this.db,
        panDimGroups,
        pathCountMap,
        wsKey,
        embProfile,
        getGroupRootCode,
        readOnlyScopeSql
      )
      if (clusterChildrenEdges.size > 0) {
        if (!((this as any)._panClusterChildrenMap instanceof Map)) {
          ;(this as any)._panClusterChildrenMap = new Map<string, Set<string>>()
        }
        mergePanClusterEdgesIntoMap((this as any)._panClusterChildrenMap, clusterChildrenEdges)
      }

      if (!needsBackgroundRefresh) {
        return {
          groups: validGroups,
          pathCountMap,
          scopeKey,
          analyzedFilesCount,
          fromSnapshot: false,
          sourceQuality: 'omni_full',
          isRevalidating: false,
          treeRev: beforeTreeRev,
          performance: {
            dbQueryTime: 0,
            totalTime: Math.round((performance.now() - startTime) * 100) / 100
          }
        }
      }

      const beforeBusinessSig = computeBusinessDataBaseline(this.db)
      const dedupOwner = ((this as any).db as object) || (this as object)
      let bgSet = inFlightBackgroundJobsByDb.get(dedupOwner)
      if (!bgSet) {
        bgSet = new Set()
        inFlightBackgroundJobsByDb.set(dedupOwner, bgSet)
      }
      const bgJobKey = `stage2::${scopeKey}`
      if (!bgSet.has(bgJobKey)) {
        bgSet.add(bgJobKey)
        const optsForBg: GetDimensionGroupsOptions = {
          ...opts,
          workspaceId: scope.workspaceId ?? opts.workspaceId,
          deferPanClustering: false
        }
        setImmediate(async () => {
          try {
            const bgTagFilesMap = buildPanTagFilesMap()
            await this.clusterPanDimensionTags(
              rawGroupsForBg,
              rawPathCountForBg,
              bgTagFilesMap,
              optsForBg
            )
            // 聚类结束后校验纯业务基线（排除 pan_cluster_snapshots 自身写入，精准拦截外部并发业务写）
            const afterBusinessSig = computeBusinessDataBaseline(this.db)
            if (
              beforeBusinessSig !== null &&
              afterBusinessSig !== null &&
              beforeBusinessSig !== afterBusinessSig
            ) {
              return
            }
            const finalTreeRev = getCurrentDimensionTreeRev(this.db)
            if (canUsePersistentSnapshot(optsForBg)) {
              await writeDimensionTreeSnapshotAsync(this.db, {
                scopeKey,
                workspaceId: scope.workspaceId,
                treeRev: finalTreeRev,
                sourceQuality: 'omni_full',
                payload: {
                  groups: rawGroupsForBg,
                  pathCountMap: rawPathCountForBg,
                  analyzedFilesCount,
                  panClusterEdges: serializePanClusterEdges((this as any)._panClusterChildrenMap)
                }
              })
            }
            const panOnlyGroups = rawGroupsForBg.filter(g =>
              panDimGroups.some(pg => pg.id === g.id || (pg.code && pg.code === g.code))
            )
            broadcastDimensionGroupsPatch({
              scopeKey,
              treeRev: finalTreeRev,
              patchMode: 'pan_groups_only',
              sourceQuality: 'omni_full',
              groups: panOnlyGroups.length > 0 ? panOnlyGroups : rawGroupsForBg,
              pathCountMap: rawPathCountForBg,
              analyzedFilesCount
            })
          } catch (bgErr) {
            logger.warn(
              LogCategory.VIRTUAL_DIRECTORY,
              '[TagTreeQuery] Stage 2 后台泛维度聚类补丁失败:',
              bgErr
            )
          } finally {
            bgSet?.delete(bgJobKey)
          }
        })
      }

      return {
        groups: validGroups,
        pathCountMap,
        scopeKey,
        analyzedFilesCount,
        fromSnapshot: false,
        sourceQuality: 'omni_full',
        isRevalidating: true,
        treeRev: beforeTreeRev,
        performance: {
          dbQueryTime: 0,
          totalTime: Math.round((performance.now() - startTime) * 100) / 100
        }
      }
    }

    const syncTagFilesMap = buildPanTagFilesMap()
    await this.clusterPanDimensionTags(validGroups, pathCountMap, syncTagFilesMap, {
      ...opts,
      workspaceId: scope.workspaceId ?? opts.workspaceId
    })

    const afterTreeRev = hasDb ? getCurrentDimensionTreeRev(this.db) : 1
    return {
      groups: validGroups,
      pathCountMap,
      scopeKey,
      analyzedFilesCount,
      fromSnapshot: false,
      sourceQuality: 'omni_full',
      isRevalidating: false,
      treeRev: afterTreeRev,
      performance: {
        dbQueryTime: 0,
        totalTime: Math.round((performance.now() - startTime) * 100) / 100
      }
    }
  },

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
  } {
    const byCode = new Map<string, any>()
    const byId = new Map<number, any>()
    let all: any[] = []
    try {
      const dims = ConfigDbManager.getInstance().getFileDimensions()
      all = dims || []
      for (const dim of all) {
        const item = {
          id: typeof dim.id === 'number' ? dim.id : undefined,
          code: dim.code,
          name: dim.name,
          tags: dim.tags || [],
          flag: dim.metadata?.flag,
          metadata: dim.metadata,
          dim
        }
        if (dim?.code) {
          byCode.set(dim.code, item)
        }
        if (typeof dim?.id === 'number') {
          byId.set(dim.id, item)
        }
      }
    } catch (err) {
      logger.debug(
        LogCategory.VIRTUAL_DIRECTORY,
        '[TagTreeQuery] 读取本地维度策略（ConfigDbManager）失败，omni 组按无 flag 降级:',
        err
      )
    }
    return { byCode, byId, all }
  },

  resolveAuthorityDimensionsByCode(): Map<string, { id?: number; flag?: DimensionFlags }> {
    const { byCode } = this.resolveAuthorityDimensions()
    return byCode
  }
} as ThisType<TagTreeQuery>
