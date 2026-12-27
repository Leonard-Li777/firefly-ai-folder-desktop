/**
 * TagTreeQuery · 泛维度轴标签智能聚类与本体融合编排混入
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更）。
 */
import path from 'path'
import type { DimensionGroup, DimensionTag, GetDimensionGroupsOptions } from '@firefly/types'
import { LogCategory, logger, type MediaDomain } from '@firefly/shared'
import { DeterministicCodeGenerator } from '@firefly/core-engine'
import { normalizeClusterPath } from './pan-cluster-persistence'
import {
  buildOntologyParentPrototypes,
  buildOverrideLockSets,
  runPostClusterPrototypeCompetitionWithDecision,
  scheduleOntologyTagEmbeddingBackfill,
  syncAbsorbedOntologyAncestors,
  type ActiveLeafClusterTarget,
  type OntologyParentEntry
} from './ontology-cluster-fusion'
import { escapeLikePrefixWindows, normalizeCodePath } from './tag-tree-query-path-utils'
import { omniService } from '../../system/omni-service'
import {
  batchResolveTagsMediaDomain,
  getGroupRootCode,
  getMediaDomainCanonicalName,
  isPanDimensionGroup,
  isRootDimensionCodeOrName,
  loadCachedTagEmbeddings,
  resolveActiveEmbeddingProfileAndDim
} from './tag-tree-query-pan-helpers'

import type { TagTreeQuery } from './TagTreeQuery'

export const tagTreeQueryPanClusteringMixin = {
  /**
   * 泛维度轴标签智能聚类层级化（作者、地理位置、内容标签等泛维度）
   *
   * 契约规范与性能韧性治理：
   * 1. 泛维度判定：作者 (id=4, concept('作者') 即 hownet.000000043396.n)、
   *    地理位置 (id=16, concept('地理位置') 即 builtin.geographical_location / hownet.000000010078.n)、
   *    内容标签 (id=28, builtin.content_tags) 或 metadata.flag.isPanDimension: true；
   * 2. 标签树是通过 code_path 建立的，源头来自于 parentCodes：
   *    已经依靠 code_path / parentCodes 层级化的标签优先保持原有层级 100% 不变展示；
   * 3. 其余无法层级化的平铺标签参与聚类；
   * 4. 性能与韧性铁律：
   *    - 严禁冷启动阻塞：仅当 Omni 处于运行就绪态 (isReady: true) 时才尝试端侧 HAC，未就绪时立即走毫秒级本地词根聚类，杜绝触发 ensureRunning 导致的 40~80s 冷启动挂起引发前端 8s 超时（根治「分类维度树下显示：暂无数据」）；
   *    - 严格 600ms 硬超时保护 + skipEnsureRunning 杜绝引擎重启；
   *    - 内存指纹缓存：同组标签指纹未变时直接命中 O(1) 缓存直出 (0ms)；
   *    - 并发水合：多泛维度组通过 Promise.all 并发处理，消除串行累加延迟；
   * 5. 聚类簇构建为层级节点（clusterCode: `${rootGroupCode}.cluster_xxx`，level: 1，viaParentCode: group.code），
   *    簇内标签降为 level: 2 并绑定 viaParentCode: clusterCode；
   * 6. 同步维护 pathCountMap 与 _omniChildrenMap，确保前端树形展开与文件穿透筛选正常工作。
   */
  async clusterPanDimensionTags(
    groups: DimensionGroup[],
    pathCountMap?: Record<string, number>,
    tagFilesMap?: Map<string, Set<string>>,
    opts?: GetDimensionGroupsOptions
  ): Promise<void> {
    const panGroups = groups.filter(g => isPanDimensionGroup(g) && (g.tags || []).length >= 2)
    if (panGroups.length === 0) return

    await Promise.all(
      panGroups.map(async g => {
        try {
          await this.clusterSinglePanDimensionGroup(g, pathCountMap, tagFilesMap, opts)
        } catch (err) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[TagTreeQuery] 泛维度轴 ${g.name || g.code || g.id} 聚类异常，保持原样展示:`,
            err
          )
        }
      })
    )
  },

  async clusterSinglePanDimensionGroup(
    g: DimensionGroup,
    pathCountMap?: Record<string, number>,
    tagFilesMap?: Map<string, Set<string>>,
    opts?: GetDimensionGroupsOptions
  ): Promise<void> {
    const tags = g.tags || []
    if (tags.length < 2) return

    // 1. 识别并分离「在当前组内存在真实层级关系」的标签 vs 「展示层平铺/单传孤儿」标签
    // 放行判据严格对齐 dimension-build.ts 建树口径：
    // 当前组内无任何子孙（!isParentToOthers），且沿 codePath 中间段 segs[1..segs.length-2]、
    // viaParentCode 及 parentCodes 查找均无任何节点存在于当前组有效节点集合中，即属展示层平铺孤儿，放行入聚类池。
    const parentCodesInGroup = new Set<string>()
    const parentCodesByCodePath = new Set<string>()
    const existingNodeIdentities = new Set<string>()

    for (const t of tags) {
      if (t.code && !isRootDimensionCodeOrName(g, t.code)) {
        existingNodeIdentities.add(t.code)
      }
      if (t.tagValue && !isRootDimensionCodeOrName(g, t.tagValue)) {
        existingNodeIdentities.add(t.tagValue)
      }
      if (t.viaParentCode && !isRootDimensionCodeOrName(g, t.viaParentCode)) {
        parentCodesInGroup.add(t.viaParentCode)
      }
      if (Array.isArray(t.parentCodes)) {
        for (const pc of t.parentCodes) {
          if (pc && !isRootDimensionCodeOrName(g, pc)) {
            parentCodesInGroup.add(pc)
          }
        }
      }

      const segs = t.codePath ? t.codePath.split('/').filter(Boolean) : []
      if (segs.length > 2) {
        for (let i = 1; i < segs.length - 1; i++) {
          parentCodesByCodePath.add(segs[i])
        }
      }
      if (t.codePaths && t.codePaths.length > 0) {
        for (const cp of t.codePaths) {
          const cpSegs = cp ? cp.split('/').filter(Boolean) : []
          if (cpSegs.length > 2) {
            for (let i = 1; i < cpSegs.length - 1; i++) {
              parentCodesByCodePath.add(cpSegs[i])
            }
          }
        }
      }
    }

    const hierarchizedTags: DimensionTag[] = []
    const unhierarchizedTags: DimensionTag[] = []

    for (const t of tags) {
      const isParentToOthers =
        Boolean(t.code && (parentCodesInGroup.has(t.code) || parentCodesByCodePath.has(t.code))) ||
        Boolean(t.tagValue && parentCodesInGroup.has(t.tagValue))

      const hasExistingViaParent = Boolean(
        t.viaParentCode &&
        !isRootDimensionCodeOrName(g, t.viaParentCode) &&
        existingNodeIdentities.has(t.viaParentCode)
      )
      const hasExistingParentCode = Boolean(
        Array.isArray(t.parentCodes) &&
        t.parentCodes.some(
          pc => pc && !isRootDimensionCodeOrName(g, pc) && existingNodeIdentities.has(pc)
        )
      )
      const checkCodePathHasExistingAncestor = (cp?: string): boolean => {
        if (!cp) return false
        const segs = cp.split('/').filter(Boolean)
        if (segs.length <= 2) return false
        for (let i = 1; i < segs.length - 1; i++) {
          if (existingNodeIdentities.has(segs[i])) return true
        }
        return false
      }
      const hasExistingCodePathAncestor =
        checkCodePathHasExistingAncestor(t.codePath) ||
        Boolean(t.codePaths?.some(cp => checkCodePathHasExistingAncestor(cp)))

      const hasExistingAncestorInGroup =
        hasExistingViaParent || hasExistingParentCode || hasExistingCodePathAncestor

      if (isParentToOthers || hasExistingAncestorInGroup) {
        hierarchizedTags.push(t)
      } else {
        unhierarchizedTags.push(t)
      }
    }

    // 若未层级化的平铺标签为 0，无需聚类或本体吸附，清理该组旧聚类边后保持原状
    const rootGroupCodeForEdges = getGroupRootCode(g)
    const clearStalePanClusterEdges = () => {
      if ((this as any)._panClusterChildrenMap instanceof Map) {
        const panClusterMap: Map<string, Set<string>> = (this as any)._panClusterChildrenMap
        const prefix = `${rootGroupCodeForEdges}.cluster_`
        for (const key of Array.from(panClusterMap.keys())) {
          if (key.startsWith(prefix)) {
            panClusterMap.delete(key)
          }
        }
        const ownedMap: Map<string, Set<string>> | undefined = (this as any)
          ._panClusterOwnedKeysByRoot
        const ownedSet = ownedMap?.get(rootGroupCodeForEdges)
        if (ownedSet) {
          for (const ownedKey of ownedSet) {
            panClusterMap.delete(ownedKey)
          }
          ownedSet.clear()
        }
      }
    }

    if (unhierarchizedTags.length === 0) {
      clearStalePanClusterEdges()
      return
    }

    // Step 1 & Step 2：单次批量媒体域解析 + 提取 user_cluster_overrides 锁定集（含 split 历史快照成员反查）
    // + 构建纯单域（主域占比 >= 80%）既有本体父节点的只读缓存向量原型（零同步 batchEmbedText 推理增量）
    const allGroupTagsForDomain = [...hierarchizedTags, ...unhierarchizedTags]
    const tagDomainMap = batchResolveTagsMediaDomain(
      allGroupTagsForDomain,
      tagFilesMap,
      (this as any).db,
      opts
    )
    const { embeddingProfile: activeEmbProfile, embeddingDim: activeEmbDim } =
      resolveActiveEmbeddingProfileAndDim()
    const wsKeyForOverrides =
      opts?.workspaceId !== undefined && opts?.workspaceId !== null
        ? String(opts.workspaceId)
        : undefined
    const { lockedMemberKeys, lockedClusterIds } = buildOverrideLockSets(
      (this as any).db,
      wsKeyForOverrides,
      rootGroupCodeForEdges,
      activeEmbProfile,
      tagDomainMap.values()
    )
    const isTagOverrideLocked = (t: DimensionTag): boolean =>
      Boolean(
        (t.code && lockedMemberKeys.has(t.code)) || (t.tagValue && lockedMemberKeys.has(t.tagValue))
      )

    const {
      ontologyParentsByDomain,
      hierarchizedTagByCode,
      childrenByParentCode,
      missingVectorCandidates
    } = buildOntologyParentPrototypes({
      db: (this as any).db,
      group: g,
      hierarchizedTags,
      tagDomainMap,
      embeddingProfile: activeEmbProfile,
      embeddingDim: activeEmbDim,
      isRootDimensionCodeOrName,
      loadCachedTagEmbeddings
    })

    // 方案二闭环：异步不阻塞后台补算暂缺缓存的本体父/子节点向量（不 await，严格守住首屏 0ms 增量红线）
    if (
      missingVectorCandidates.length > 0 &&
      typeof omniService?.isReady === 'function' &&
      omniService.isReady() &&
      typeof (omniService as any)?.batchEmbedText === 'function'
    ) {
      void scheduleOntologyTagEmbeddingBackfill({
        db: (this as any).db,
        candidates: missingVectorCandidates,
        embeddingProfile: activeEmbProfile,
        embeddingDim: activeEmbDim,
        isOmniReady: true,
        embedFn: (texts, embedOpts) => (omniService as any).batchEmbedText(texts, embedOpts)
      })
    }

    // Step 3：直连受控血缘快速归并（仅血缘直连，不做贪心向量吸附）+ 按媒体域拆分待聚类池
    const assignedMemberTags = new Set<DimensionTag>()
    const absorbedIntoOntologyMap = new Map<DimensionTag, DimensionTag[]>()
    const tagsByDomain = new Map<MediaDomain, DimensionTag[]>()

    const recordAbsorbedUnderOntology = (
      parentTag: DimensionTag,
      member: DimensionTag,
      domain: MediaDomain
    ) => {
      assignedMemberTags.add(member)
      member.viaParentCode = parentTag.code || parentTag.tagValue
      member.level = (parentTag.level || 1) + 1
      member.meta = {
        ...member.meta,
        mediaDomain: domain,
        isClusterAbsorbed: true,
        absorbedIntoOntologyCode: parentTag.code || parentTag.tagValue
      }
      // 严禁覆盖 member.codePath / member.codePaths 中的真实物理路径！
      let list = absorbedIntoOntologyMap.get(parentTag)
      if (!list) {
        list = []
        absorbedIntoOntologyMap.set(parentTag, list)
      }
      list.push(member)
    }

    for (const t of unhierarchizedTags) {
      const domain = tagDomainMap.get(t.code || t.tagValue || '') || 'general'
      t.meta = { ...t.meta, mediaDomain: domain }

      let directHitEntry: OntologyParentEntry | undefined
      if (!isTagOverrideLocked(t)) {
        const domainOntos = ontologyParentsByDomain.get(domain)
        if (domainOntos && domainOntos.length > 0) {
          const domOntoCodeMap = new Map<string, OntologyParentEntry>()
          for (const e of domainOntos) {
            if (e.tag.code) domOntoCodeMap.set(e.tag.code, e)
          }
          if (Array.isArray(t.parentCodes)) {
            for (const pc of t.parentCodes) {
              if (pc && domOntoCodeMap.has(pc)) {
                directHitEntry = domOntoCodeMap.get(pc)
                break
              }
            }
          }
          if (!directHitEntry && t.codePath) {
            const segs = t.codePath.split('/').filter(Boolean)
            for (let i = segs.length - 2; i >= 1; i--) {
              if (domOntoCodeMap.has(segs[i])) {
                directHitEntry = domOntoCodeMap.get(segs[i])
                break
              }
            }
          }
        }
      }

      if (directHitEntry) {
        recordAbsorbedUnderOntology(directHitEntry.tag, t, domain)
        continue
      }

      if (!tagsByDomain.has(domain)) {
        tagsByDomain.set(domain, [])
      }
      tagsByDomain.get(domain)!.push(t)
    }

    // Step 4：并发按领域执行隔离聚类（消灭跨介质语义污染）
    const domainClusterEntries = Array.from(tagsByDomain.entries())
    const domainResults = await Promise.all(
      domainClusterEntries.map(async ([domain, domainTags]) => {
        if (domainTags.length < 2) {
          return { domain, clusters: [], unclusteredTags: domainTags }
        }
        const res = await this.clusterDomainTagSubset(
          g,
          domain,
          domainTags,
          tagFilesMap,
          opts?.workspaceId
        )
        return { domain, clusters: res.clusters, unclusteredTags: res.unclusteredTags }
      })
    )

    const totalClusters = domainResults.reduce((sum, r) => sum + r.clusters.length, 0)
    const hasOntologyPrototypes = ontologyParentsByDomain.size > 0
    if (totalClusters === 0 && absorbedIntoOntologyMap.size === 0 && !hasOntologyPrototypes) {
      clearStalePanClusterEdges()
      return
    }

    // 3. 构建聚类父节点并重塑标签层级（Phase 2：优先按 conceptCode 查 10 语本地化展示名）
    const conceptAliasMap: Record<string, string> = {}
    const clusterConceptCodes = Array.from(
      new Set(
        domainResults
          .flatMap(r => r.clusters)
          .map(c => c.conceptCode)
          .filter((code): code is string => Boolean(code))
      )
    )
    if (clusterConceptCodes.length > 0 && (this as any).db) {
      try {
        const { databaseService } = await import('@runtime/database/database-service')
        const targetLocale = (opts as any)?.language || 'zh-CN'
        Object.assign(
          conceptAliasMap,
          databaseService.resolveTagDisplayNames(
            clusterConceptCodes,
            targetLocale,
            (this as any).db
          )
        )
      } catch (err) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] 聚类 conceptCode 10 语本地化解析失败，回退默认簇名:',
          err
        )
      }
    }

    const clusterParentTags: DimensionTag[] = []
    const clusteredMemberTags: DimensionTag[] = []
    const seenRootClusterNames = new Set<string>()
    const existingTagValues = new Set(
      tags.map(t => t.tagValue?.trim()).filter((v): v is string => Boolean(v))
    )
    const groupNameTrimmed = g.name?.trim() || ''
    const rootGroupCode = rootGroupCodeForEdges
    const panClusterEdgesToWrite = new Map<string, Set<string>>()

    const addPanEdge = (parentCode: string, childKey: string) => {
      if (!parentCode || !childKey) return
      let set = panClusterEdgesToWrite.get(parentCode)
      if (!set) {
        set = new Set<string>()
        panClusterEdgesToWrite.set(parentCode, set)
      }
      set.add(childKey)
    }

    const resolveMemberFileSetAndCount = (
      memberTags: DimensionTag[]
    ): { fileSet: Set<string>; fileCount: number } => {
      let fileCount = 0
      const fileSet = new Set<string>()
      if (tagFilesMap && tagFilesMap.size > 0) {
        for (const m of memberTags) {
          if (m.code && tagFilesMap.has(m.code)) {
            for (const fp of tagFilesMap.get(m.code)!) {
              fileSet.add(fp)
            }
          }
          if (m.tagValue && tagFilesMap.has(m.tagValue)) {
            for (const fp of tagFilesMap.get(m.tagValue)!) {
              fileSet.add(fp)
            }
          }
        }
      }

      // 兼容 memberTags 自身携带 files 集合（如 contentCandidates 管道）
      for (const m of memberTags) {
        if ((m as any).files instanceof Set) {
          for (const fp of (m as any).files) {
            fileSet.add(fp)
          }
        } else if (Array.isArray((m as any).files)) {
          for (const fp of (m as any).files) {
            fileSet.add(fp)
          }
        }
      }

      if (fileSet.size > 0) {
        fileCount = fileSet.size
      } else {
        const db = (this as any).db
        const hasWorkspaceScope = Boolean(
          opts?.virtualDirectoryId !== undefined ||
          opts?.workspaceDirectoryPath ||
          opts?.workspaceId
        )
        const isRealOrCountDb = Boolean(
          (db as any)?.name || (db as any)?.filename || (db as any)?.supportsCountDistinct
        )
        if (db && typeof db.prepare === 'function' && (hasWorkspaceScope || isRealOrCountDb)) {
          try {
            const memberCodes = memberTags.map(m => m.code).filter(Boolean) as string[]
            if (memberCodes.length > 0) {
              const buildScopeSql = (placeholders: string, codesChunk: string[]) => {
                let sql = `
                  FROM file_tag_relations ftr
                `
                const params: any[] = [...codesChunk]
                if (opts?.virtualDirectoryId !== undefined) {
                  sql += `
                    JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
                    JOIN virtual_directory_files vdf ON vdf.file_id = wf.id
                    WHERE ftr.tag_code IN (${placeholders})
                      AND wf.is_analyzed = 1
                      AND wf.is_ignored = 0
                      AND vdf.virtual_directory_id = ?
                  `
                  params.push(opts.virtualDirectoryId)
                } else if (opts?.workspaceDirectoryPath) {
                  const sep = path.sep
                  const prefix = opts.workspaceDirectoryPath.endsWith(sep)
                    ? opts.workspaceDirectoryPath
                    : opts.workspaceDirectoryPath + sep
                  const escapedPrefix = escapeLikePrefixWindows(prefix)
                  sql += `
                    JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
                    WHERE ftr.tag_code IN (${placeholders})
                      AND wf.is_analyzed = 1
                      AND wf.is_ignored = 0
                      AND (wf.path = ? OR wf.path LIKE ? || '%' ESCAPE '|')
                  `
                  params.push(opts.workspaceDirectoryPath, escapedPrefix)
                } else if (opts?.workspaceId !== undefined && opts?.workspaceId !== null) {
                  sql += `
                    JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
                    WHERE ftr.tag_code IN (${placeholders})
                      AND wf.is_analyzed = 1
                      AND wf.is_ignored = 0
                      AND wf.workspace_id = ?
                  `
                  params.push(opts.workspaceId)
                } else {
                  sql += ` WHERE ftr.tag_code IN (${placeholders})`
                }
                return { sql, params }
              }

              const CHUNK_SIZE = 200
              if (memberCodes.length <= CHUNK_SIZE) {
                const placeholders = memberCodes.map(() => '?').join(',')
                const { sql: scopeSql, params } = buildScopeSql(placeholders, memberCodes)
                const stmt = db.prepare(
                  `SELECT COUNT(DISTINCT ftr.file_fingerprint) AS cnt ${scopeSql}`
                )
                const row = typeof stmt?.get === 'function' ? stmt.get(...params) : null
                if (row && typeof row.cnt === 'number') {
                  fileCount = row.cnt
                }
              } else {
                const distinctFps = new Set<string>()
                for (let i = 0; i < memberCodes.length; i += CHUNK_SIZE) {
                  const chunk = memberCodes.slice(i, i + CHUNK_SIZE)
                  const placeholders = chunk.map(() => '?').join(',')
                  const { sql: scopeSql, params } = buildScopeSql(placeholders, chunk)
                  const stmt = db.prepare(`SELECT DISTINCT ftr.file_fingerprint ${scopeSql}`)
                  const rows = (
                    typeof stmt?.all === 'function' ? stmt.all(...params) : []
                  ) as Array<{ file_fingerprint: string }>
                  for (const r of rows) {
                    if (r.file_fingerprint) distinctFps.add(r.file_fingerprint)
                  }
                }
                fileCount = distinctFps.size
              }
            }
          } catch (err) {
            logger.warn(
              LogCategory.VIRTUAL_DIRECTORY,
              '[TagTreeQuery] 数据库去重计算聚类文件数失败，降级累加:',
              err
            )
          }
        }

        if (fileCount === 0) {
          fileCount = memberTags.reduce((sum, m) => sum + (m.fileCount || 0), 0)
        }
      }
      return { fileSet, fileCount }
    }

    /** 仅当所有成员均持有有效非 .cluster_ 路径时才写入父节点 codePaths；否则留空交由 _panClusterChildrenMap BFS 展开防漏召回 */
    const collectStrictMemberCodePaths = (memberTags: DimensionTag[]): string[] | undefined => {
      if (memberTags.length === 0) return undefined
      const collected: string[] = []
      for (const m of memberTags) {
        const validPaths =
          m.codePaths && m.codePaths.length > 0
            ? m.codePaths.filter(p => p && !p.includes('.cluster_'))
            : m.codePath && !m.codePath.includes('.cluster_')
              ? [m.codePath]
              : []
        if (validPaths.length === 0) {
          return undefined
        }
        collected.push(...validPaths)
      }
      const unique = Array.from(new Set(collected))
      return unique.length > 0 ? unique : undefined
    }

    const disambiguateRootClusterName = (rawName: string, domain: MediaDomain): string => {
      let name = rawName.trim() || '分类'
      if (name === groupNameTrimmed) {
        name = `${name}分类`
      }
      if (existingTagValues.has(name)) {
        const baseCollisionName = `${name}分类`
        let candidate = baseCollisionName
        let suffixIdx = 2
        while (
          existingTagValues.has(candidate) ||
          candidate === groupNameTrimmed ||
          seenRootClusterNames.has(candidate)
        ) {
          candidate = `${baseCollisionName} (${suffixIdx})`
          suffixIdx++
        }
        name = candidate
      }
      if (seenRootClusterNames.has(name)) {
        const domainName = getMediaDomainCanonicalName(domain)
        const baseName = name
        const domainSuffix = domainName && domain !== 'general' ? ` (${domainName})` : ''
        let candidate = `${baseName}${domainSuffix}`
        let counter = 2
        while (
          seenRootClusterNames.has(candidate) ||
          existingTagValues.has(candidate) ||
          candidate === groupNameTrimmed
        ) {
          candidate = domainSuffix
            ? `${baseName} (${domainName} ${counter})`
            : `${baseName} (${counter})`
          counter++
        }
        name = candidate
      }
      seenRootClusterNames.add(name)
      return name
    }

    const attachMemberUnderCluster = (
      m: DimensionTag,
      parentCode: string,
      parentCodePath: string,
      parentNamePath: string,
      memberLevel: number,
      domain: MediaDomain
    ) => {
      const originalCodePath = m.codePath
      m.viaParentCode = parentCode
      m.parentCodes = [parentCode]
      m.level = memberLevel
      const memberCodeSeg = m.code || m.tagValue
      const memberClusterCodePath = `${parentCodePath}/${memberCodeSeg}`
      const memberClusterNamePath = `${parentNamePath}/${m.tagValue}`

      if (!m.codePaths || m.codePaths.length === 0) {
        m.codePaths =
          originalCodePath && !originalCodePath.includes('.cluster_') ? [originalCodePath] : []
      } else {
        m.codePaths = m.codePaths.filter(p => p && !p.includes('.cluster_'))
      }
      m.codePath = memberClusterCodePath
      m.namePath = memberClusterNamePath
      m.meta = { ...m.meta, mediaDomain: domain }
      if (pathCountMap) {
        pathCountMap[normalizeCodePath(memberClusterCodePath)] = m.fileCount || 0
        if (originalCodePath) {
          const normOrig = normalizeCodePath(originalCodePath)
          if (normOrig && pathCountMap[normOrig] === undefined) {
            pathCountMap[normOrig] = m.fileCount || 0
          }
        }
      }
      if (m.code) addPanEdge(parentCode, m.code)
      if (m.tagValue) addPanEdge(parentCode, m.tagValue)
      clusteredMemberTags.push(m)
    }

    // 收集本轮新产出的末级聚类簇（用于 Step 6 统一原型竞争吸附）
    const activeLeafClustersByDomain = new Map<MediaDomain, ActiveLeafClusterTarget[]>()
    const registerActiveLeafCluster = (target: ActiveLeafClusterTarget) => {
      let list = activeLeafClustersByDomain.get(target.domain)
      if (!list) {
        list = []
        activeLeafClustersByDomain.set(target.domain, list)
      }
      list.push(target)
    }

    // Step 5：同一 MediaDomain 内按 L1 名称归组，优先执行「同名 / 同 conceptCode 簇无损归并」至纯单域既有本体父节点
    for (const { domain, clusters } of domainResults) {
      const domainSlug = domain && domain !== 'general' ? `${domain}_` : ''
      const domainOntoEntries = ontologyParentsByDomain.get(domain) || []
      const findMatchingOntologyParent = (
        rawName: string,
        conceptCode?: string
      ): OntologyParentEntry | undefined => {
        if (domainOntoEntries.length === 0) return undefined
        if (conceptCode) {
          const byCode = domainOntoEntries.find(e => e.tag.code === conceptCode)
          if (byCode) return byCode
        }
        const trimmed = rawName.trim()
        if (!trimmed) return undefined
        return domainOntoEntries.find(e => e.tag.tagValue?.trim() === trimmed)
      }

      type PreparedCluster = {
        cluster: (typeof clusters)[number]
        memberTags: DimensionTag[]
        normPath: string[]
      }
      const l1Buckets = new Map<string, PreparedCluster[]>()

      for (let cIdx = 0; cIdx < clusters.length; cIdx++) {
        const cluster = clusters[cIdx]
        const memberTags = cluster.tags.filter(t => !assignedMemberTags.has(t))
        if (memberTags.length < 2 && !(cluster.isPinned && memberTags.length >= 1)) continue
        for (const m of memberTags) assignedMemberTags.add(m)

        const localizedConceptName =
          !cluster.isUserRenamed &&
          cluster.conceptCode &&
          conceptAliasMap[cluster.conceptCode] &&
          conceptAliasMap[cluster.conceptCode] !== cluster.conceptCode
            ? conceptAliasMap[cluster.conceptCode]
            : undefined
        const leafLabel = localizedConceptName || cluster.folderName?.trim() || `分类 ${cIdx + 1}`
        const rawPath =
          Array.isArray(cluster.path) && cluster.path.length > 0 ? [...cluster.path] : [leafLabel]
        if (rawPath.length > 0) {
          rawPath[rawPath.length - 1] = leafLabel
        }
        const normPath = normalizeClusterPath(rawPath, leafLabel)
        const l1Key = normPath[0] || leafLabel
        if (!l1Buckets.has(l1Key)) {
          l1Buckets.set(l1Key, [])
        }
        l1Buckets.get(l1Key)!.push({ cluster, memberTags, normPath })
      }

      for (const [rawL1Name, bucket] of l1Buckets.entries()) {
        const hasNestedL2 = bucket.some(item => item.normPath.length >= 2)
        const bucketHasOverrideLock = bucket.some(
          item =>
            item.cluster.isUserRenamed ||
            item.cluster.isPinned ||
            (item.cluster.clusterId ? lockedClusterIds.has(item.cluster.clusterId) : false)
        )
        const firstConceptCode = bucket.find(item => item.cluster.conceptCode)?.cluster.conceptCode
        const matchedOntoEntry = !bucketHasOverrideLock
          ? findMatchingOntologyParent(rawL1Name, firstConceptCode)
          : undefined

        // Step 5 无损归并分支：命中同域纯单域既有本体父节点 P，禁止改名为「xxx分类」双生节点
        if (matchedOntoEntry) {
          const ontoParent = matchedOntoEntry.tag
          const ontoParentCode = ontoParent.code || ontoParent.tagValue
          const ontoParentLevel = ontoParent.level || 1
          const ontoParentCodePath = ontoParent.codePath || `/${rootGroupCode}/${ontoParentCode}`
          const ontoParentNamePath = ontoParent.namePath || `/${g.name}/${ontoParent.tagValue}`

          if (!hasNestedL2 || ontoParentLevel >= 2) {
            // 单级簇或 P.level >= 2（3 级深度门禁）：直接将成员扁平化挂载至 P 下，杜绝 4 级嵌套
            for (const { memberTags } of bucket) {
              for (const m of memberTags) {
                recordAbsorbedUnderOntology(ontoParent, m, domain)
              }
            }
          } else {
            // P.level === 1 的两级簇（[L1, L2]）：跳过新建重复 L1 .cluster_，将 L2 .cluster_ 直接挂入 P 下（总深度 <= 3）
            const seenMergedL2Names = new Set<string>()
            for (const item of bucket) {
              if (item.normPath.length >= 2) {
                let l2Name = item.normPath[1].trim() || item.cluster.folderName || rawL1Name
                if (
                  l2Name === ontoParent.tagValue ||
                  existingTagValues.has(l2Name) ||
                  seenMergedL2Names.has(l2Name)
                ) {
                  const baseL2 = l2Name
                  let idx = 2
                  let cand = `${baseL2} (${idx})`
                  while (
                    seenMergedL2Names.has(cand) ||
                    existingTagValues.has(cand) ||
                    cand === ontoParent.tagValue
                  ) {
                    idx++
                    cand = `${baseL2} (${idx})`
                  }
                  l2Name = cand
                }
                seenMergedL2Names.add(l2Name)

                const l2Code = `${rootGroupCode}.cluster_${domainSlug}${DeterministicCodeGenerator.generate(`${ontoParent.tagValue}/${l2Name}`, 'zh-CN')}`
                const l2CodePath = `${ontoParentCodePath}/${l2Code}`
                const l2NamePath = `${ontoParentNamePath}/${l2Name}`
                const { fileSet: l2FileSet, fileCount: l2FileCount } = resolveMemberFileSetAndCount(
                  item.memberTags
                )
                const validL2CodePaths = collectStrictMemberCodePaths(item.memberTags)

                const l2Node: DimensionTag = {
                  dimensionId: g.id,
                  dimensionCode: rootGroupCode,
                  dimensionName: g.name,
                  tagValue: l2Name,
                  fileCount: l2FileCount,
                  level: 2,
                  code: l2Code,
                  codePath: l2CodePath,
                  codePaths: validL2CodePaths,
                  namePath: l2NamePath,
                  viaParentCode: ontoParentCode,
                  parentCodes: [ontoParentCode],
                  isMultiSelect: g.isMultiSelect ?? false,
                  order: 9999,
                  meta: {
                    isClusterNode: true,
                    clusterRole: 'leaf',
                    clusterDepth: 2,
                    mediaDomain: domain,
                    clusterMemberCount: item.memberTags.length,
                    absorbedIntoOntologyCode: ontoParentCode,
                    fromControlledTree: true,
                    order: 9999,
                    sort_order: 9999,
                    ...(item.cluster.clusterId ? { clusterId: item.cluster.clusterId } : {}),
                    ...(item.cluster.conceptCode ? { conceptCode: item.cluster.conceptCode } : {}),
                    ...(item.cluster.namingTier ? { namingTier: item.cluster.namingTier } : {}),
                    ...(item.cluster.isMedoidFallback ? { isMedoidFallback: true } : {}),
                    ...(item.cluster.isPinned ? { isPinned: true } : {}),
                    ...(item.cluster.isUserRenamed ? { isUserRenamed: true } : {})
                  }
                }
                clusterParentTags.push(l2Node)
                addPanEdge(ontoParentCode, l2Code)
                if (tagFilesMap && l2FileSet.size > 0) {
                  tagFilesMap.set(l2Code, l2FileSet)
                }
                if (pathCountMap) {
                  const normL2Path = normalizeCodePath(l2CodePath)
                  if (normL2Path) pathCountMap[normL2Path] = l2FileCount
                }
                let list = absorbedIntoOntologyMap.get(ontoParent)
                if (!list) {
                  list = []
                  absorbedIntoOntologyMap.set(ontoParent, list)
                }
                for (const m of item.memberTags) {
                  attachMemberUnderCluster(m, l2Code, l2CodePath, l2NamePath, 3, domain)
                  list.push(m)
                }
                registerActiveLeafCluster({
                  domain,
                  clusterNode: l2Node,
                  clusterId: item.cluster.clusterId,
                  clusterCode: l2Code,
                  clusterCodePath: l2CodePath,
                  clusterNamePath: l2NamePath,
                  memberLevel: 3,
                  memberTags: [...item.memberTags],
                  centroidEmbedding: item.cluster.centroidEmbedding,
                  parentGroupNode: ontoParent,
                  parentGroupCode: ontoParentCode,
                  parentIsOntology: true
                })
              } else {
                for (const m of item.memberTags) {
                  recordAbsorbedUnderOntology(ontoParent, m, domain)
                }
              }
            }
          }
          continue
        }

        if (!hasNestedL2) {
          // 单级末级簇（L1 leaf -> members at level 2）：同域同名单级簇逐个消歧，不合并为多级容器
          for (const { cluster, memberTags } of bucket) {
            const singleDisplayName = disambiguateRootClusterName(rawL1Name, domain)
            const singleCode = `${rootGroupCode}.cluster_${domainSlug}${DeterministicCodeGenerator.generate(singleDisplayName, 'zh-CN')}`
            const singleCodePath = `/${rootGroupCode}/${singleCode}`
            const singleNamePath = `/${g.name}/${singleDisplayName}`
            const { fileSet, fileCount } = resolveMemberFileSetAndCount(memberTags)
            const validMemberCodePaths = collectStrictMemberCodePaths(memberTags)

            const clusterParentTag: DimensionTag = {
              dimensionId: g.id,
              dimensionCode: rootGroupCode,
              dimensionName: g.name,
              tagValue: singleDisplayName,
              fileCount,
              level: 1,
              code: singleCode,
              codePath: singleCodePath,
              codePaths: validMemberCodePaths,
              namePath: singleNamePath,
              viaParentCode: rootGroupCode,
              parentCodes: [rootGroupCode],
              isMultiSelect: g.isMultiSelect ?? false,
              order: 9999,
              meta: {
                isClusterNode: true,
                clusterRole: 'leaf',
                clusterDepth: 1,
                mediaDomain: domain,
                clusterMemberCount: memberTags.length,
                fromControlledTree: true,
                order: 9999,
                sort_order: 9999,
                ...(cluster.clusterId ? { clusterId: cluster.clusterId } : {}),
                ...(cluster.conceptCode ? { conceptCode: cluster.conceptCode } : {}),
                ...(cluster.namingTier ? { namingTier: cluster.namingTier } : {}),
                ...(cluster.isMedoidFallback ? { isMedoidFallback: true } : {}),
                ...(cluster.isPinned ? { isPinned: true } : {}),
                ...(cluster.isUserRenamed ? { isUserRenamed: true } : {})
              }
            }
            clusterParentTags.push(clusterParentTag)

            if (tagFilesMap && fileSet.size > 0) {
              tagFilesMap.set(singleCode, fileSet)
              tagFilesMap.set(singleDisplayName, fileSet)
            }
            if (pathCountMap) {
              const normClusterPath = normalizeCodePath(singleCodePath)
              if (normClusterPath) pathCountMap[normClusterPath] = fileCount
            }

            for (const m of memberTags) {
              attachMemberUnderCluster(m, singleCode, singleCodePath, singleNamePath, 2, domain)
            }
            registerActiveLeafCluster({
              domain,
              clusterNode: clusterParentTag,
              clusterId: cluster.clusterId,
              clusterCode: singleCode,
              clusterCodePath: singleCodePath,
              clusterNamePath: singleNamePath,
              memberLevel: 2,
              memberTags: [...memberTags],
              centroidEmbedding: cluster.centroidEmbedding
            })
          }
          continue
        }

        const l1DisplayName = disambiguateRootClusterName(rawL1Name, domain)
        const l1Code = `${rootGroupCode}.cluster_${domainSlug}${DeterministicCodeGenerator.generate(l1DisplayName, 'zh-CN')}`
        const l1CodePath = `/${rootGroupCode}/${l1Code}`
        const l1NamePath = `/${g.name}/${l1DisplayName}`

        // 多级嵌套簇（L1 group container -> L2 leaf clusters / direct members -> leaf tags at level 3）
        const l1AllMembers: DimensionTag[] = []
        const l1FileSet = new Set<string>()
        const l2ClusterNodes: DimensionTag[] = []
        const pendingL2LeafRegistrations: Array<{
          l2Node: DimensionTag
          clusterId?: string
          l2Code: string
          l2CodePath: string
          l2NamePath: string
          memberTags: DimensionTag[]
          centroidEmbedding?: number[]
        }> = []
        const seenL2Names = new Set<string>()

        for (const item of bucket) {
          l1AllMembers.push(...item.memberTags)
          if (item.normPath.length >= 2) {
            let l2Name = item.normPath[1].trim() || item.cluster.folderName || l1DisplayName
            if (
              l2Name === l1DisplayName ||
              existingTagValues.has(l2Name) ||
              seenL2Names.has(l2Name)
            ) {
              const baseL2 = l2Name
              let idx = 2
              let cand = `${baseL2} (${idx})`
              while (
                seenL2Names.has(cand) ||
                existingTagValues.has(cand) ||
                cand === l1DisplayName
              ) {
                idx++
                cand = `${baseL2} (${idx})`
              }
              l2Name = cand
            }
            seenL2Names.add(l2Name)

            const l2Code = `${rootGroupCode}.cluster_${domainSlug}${DeterministicCodeGenerator.generate(`${l1DisplayName}/${l2Name}`, 'zh-CN')}`
            const l2CodePath = `${l1CodePath}/${l2Code}`
            const l2NamePath = `${l1NamePath}/${l2Name}`
            const { fileSet: l2FileSet, fileCount: l2FileCount } = resolveMemberFileSetAndCount(
              item.memberTags
            )
            for (const fp of l2FileSet) l1FileSet.add(fp)
            const validL2CodePaths = collectStrictMemberCodePaths(item.memberTags)

            const l2Node: DimensionTag = {
              dimensionId: g.id,
              dimensionCode: rootGroupCode,
              dimensionName: g.name,
              tagValue: l2Name,
              fileCount: l2FileCount,
              level: 2,
              code: l2Code,
              codePath: l2CodePath,
              codePaths: validL2CodePaths,
              namePath: l2NamePath,
              viaParentCode: l1Code,
              parentCodes: [l1Code],
              isMultiSelect: g.isMultiSelect ?? false,
              order: 9999,
              meta: {
                isClusterNode: true,
                clusterRole: 'leaf',
                clusterDepth: 2,
                mediaDomain: domain,
                clusterMemberCount: item.memberTags.length,
                fromControlledTree: true,
                order: 9999,
                sort_order: 9999,
                ...(item.cluster.clusterId ? { clusterId: item.cluster.clusterId } : {}),
                ...(item.cluster.conceptCode ? { conceptCode: item.cluster.conceptCode } : {}),
                ...(item.cluster.namingTier ? { namingTier: item.cluster.namingTier } : {}),
                ...(item.cluster.isMedoidFallback ? { isMedoidFallback: true } : {}),
                ...(item.cluster.isPinned ? { isPinned: true } : {}),
                ...(item.cluster.isUserRenamed ? { isUserRenamed: true } : {})
              }
            }
            l2ClusterNodes.push(l2Node)
            addPanEdge(l1Code, l2Code)

            if (tagFilesMap && l2FileSet.size > 0) {
              tagFilesMap.set(l2Code, l2FileSet)
            }
            if (pathCountMap) {
              const normL2Path = normalizeCodePath(l2CodePath)
              if (normL2Path) pathCountMap[normL2Path] = l2FileCount
            }

            for (const m of item.memberTags) {
              attachMemberUnderCluster(m, l2Code, l2CodePath, l2NamePath, 3, domain)
            }
            pendingL2LeafRegistrations.push({
              l2Node,
              clusterId: item.cluster.clusterId,
              l2Code,
              l2CodePath,
              l2NamePath,
              memberTags: [...item.memberTags],
              centroidEmbedding: item.cluster.centroidEmbedding
            })
          } else {
            // 直挂在 L1 下的残余成员（level: 2）
            const { fileSet: directSet } = resolveMemberFileSetAndCount(item.memberTags)
            for (const fp of directSet) l1FileSet.add(fp)
            for (const m of item.memberTags) {
              attachMemberUnderCluster(m, l1Code, l1CodePath, l1NamePath, 2, domain)
            }
          }
        }

        // 自底向上汇总 L1 唯一去重文件数
        let l1FileCount = l1FileSet.size
        if (l1FileCount === 0) {
          l1FileCount = resolveMemberFileSetAndCount(l1AllMembers).fileCount
        }
        const validL1CodePaths = collectStrictMemberCodePaths(l1AllMembers)
        const l1GroupNode: DimensionTag = {
          dimensionId: g.id,
          dimensionCode: rootGroupCode,
          dimensionName: g.name,
          tagValue: l1DisplayName,
          fileCount: l1FileCount,
          level: 1,
          code: l1Code,
          codePath: l1CodePath,
          codePaths: validL1CodePaths,
          namePath: l1NamePath,
          viaParentCode: rootGroupCode,
          parentCodes: [rootGroupCode],
          isMultiSelect: g.isMultiSelect ?? false,
          order: 9999,
          meta: {
            isClusterNode: true,
            clusterRole: 'group',
            clusterDepth: 1,
            mediaDomain: domain,
            clusterMemberCount: l1AllMembers.length,
            fromControlledTree: true,
            order: 9999,
            sort_order: 9999
          }
        }
        clusterParentTags.push(l1GroupNode, ...l2ClusterNodes)
        for (const reg of pendingL2LeafRegistrations) {
          registerActiveLeafCluster({
            domain,
            clusterNode: reg.l2Node,
            clusterId: reg.clusterId,
            clusterCode: reg.l2Code,
            clusterCodePath: reg.l2CodePath,
            clusterNamePath: reg.l2NamePath,
            memberLevel: 3,
            memberTags: reg.memberTags,
            centroidEmbedding: reg.centroidEmbedding,
            parentGroupNode: l1GroupNode,
            parentGroupCode: l1Code,
            parentIsOntology: false
          })
        }

        if (tagFilesMap && l1FileSet.size > 0) {
          tagFilesMap.set(l1Code, l1FileSet)
          tagFilesMap.set(l1DisplayName, l1FileSet)
        }
        if (pathCountMap) {
          const normL1Path = normalizeCodePath(l1CodePath)
          if (normL1Path) pathCountMap[normL1Path] = l1FileCount
        }
      }
    }

    // Step 6：聚类后统一原型竞争吸附（同域本体原型 +0.03 权威偏置 vs 本轮活跃末级簇原始质心，并回写快照）
    const remainingForCompetition = unhierarchizedTags.filter(
      t => !assignedMemberTags.has(t) && !isTagOverrideLocked(t)
    )
    await runPostClusterPrototypeCompetitionWithDecision({
      db: (this as any).db,
      wsKey: wsKeyForOverrides,
      rootGroupCode,
      embeddingProfile: activeEmbProfile,
      embeddingDim: activeEmbDim,
      remainingForCompetition,
      tagDomainMap,
      ontologyParentsByDomain,
      activeLeafClustersByDomain,
      assignedMemberTags,
      absorbedIntoOntologyMap,
      tagFilesMap,
      pathCountMap,
      recordAbsorbedUnderOntology,
      attachMemberUnderCluster,
      resolveMemberFileSetAndCount,
      loadCachedTagEmbeddings
    })

    // 同步吸纳/归并目标本体父节点及其组内祖先链的 _panClusterChildrenMap 穿透边、物理去重 fileCount 与 pathCountMap
    const absorbedOntologyMemberTags = syncAbsorbedOntologyAncestors({
      group: g,
      absorbedIntoOntologyMap,
      hierarchizedTagByCode,
      childrenByParentCode,
      clusteredMemberTags,
      tagFilesMap,
      pathCountMap,
      isRootDimensionCodeOrName,
      addPanEdge,
      resolveMemberFileSetAndCount
    })

    // 未被聚类的独立标签（包含单标签在所属领域无法成簇且未命中原型者）仍平铺在第一层
    const unassignedFlatTags = unhierarchizedTags.filter(t => !assignedMemberTags.has(t))

    // 更新维度组标签列表：已经依靠 code_path / parentCodes 层级化的标签优先展示
    g.tags = [
      ...hierarchizedTags,
      ...absorbedOntologyMemberTags,
      ...clusterParentTags,
      ...clusteredMemberTags,
      ...unassignedFlatTags
    ]

    // 4. 同步更新独立 _panClusterChildrenMap 邻接边与 _panClusterOwnedKeysByRoot 清理索引
    if (!((this as any)._panClusterChildrenMap instanceof Map)) {
      ;(this as any)._panClusterChildrenMap = new Map<string, Set<string>>()
    }
    if (!((this as any)._panClusterOwnedKeysByRoot instanceof Map)) {
      ;(this as any)._panClusterOwnedKeysByRoot = new Map<string, Set<string>>()
    }
    const panClusterMap: Map<string, Set<string>> = (this as any)._panClusterChildrenMap
    const ownedKeysByRoot: Map<string, Set<string>> = (this as any)._panClusterOwnedKeysByRoot
    clearStalePanClusterEdges()
    let ownedKeys = ownedKeysByRoot.get(rootGroupCode)
    if (!ownedKeys) {
      ownedKeys = new Set<string>()
      ownedKeysByRoot.set(rootGroupCode, ownedKeys)
    }
    for (const [parentCode, childSet] of panClusterEdgesToWrite.entries()) {
      panClusterMap.set(parentCode, childSet)
      ownedKeys.add(parentCode)
    }
  }
} as ThisType<TagTreeQuery>
