import { logger, LogCategory, type MediaDomain } from '@firefly/shared'
import type { DimensionGroup, DimensionTag } from '@firefly/types'
import { normalizeCodePath } from './tag-tree-query-path-utils'
import {
  computeOntologyPrototypeEmbedding,
  cosineSimilarityDense,
  loadPanClusterSnapshots,
  loadUserClusterOverrides,
  savePanClusterSnapshots
} from './pan-cluster-persistence'

/** 聚类末级簇容量上限（Omni `maxLeafSize` 与 Desktop Step 6 竞争吸附共享单一事实源） */
export const MAX_CLUSTER_LEAF_CAPACITY = 30

/**
 * 上位链提取剔除的高层抽象虚壳词集合（模块级常量，避免遍历时重复分配）。
 * 涵盖 Open Multilingual WordNet 顶层实体/抽象概念及内置抽象根码。
 */
export const ONTOLOGY_SHELL_NOUN_CODES: ReadonlySet<string> = new Set([
  'omw.00001740.n', // entity
  'omw.00001930.n', // physical_entity
  'omw.00002137.n', // abstraction
  'omw.00002684.n', // object
  'omw.00003553.n', // whole
  'omw.00021939.n', // artifact
  'builtin.category.abstract_entity'
])

/**
 * Slice 2：从受控标签的 `codePath` + `namePath` 提取近→远本地化上位链
 * （剔除根维度、叶自身、合成 `.cluster_` 节点、裸受控码与高层抽象虚壳词）。
 * 开放词（`_ext.*`）或无上位路径者返回 `undefined`（在 Omni 距离空间享受零惩罚平等聚拢）。
 */
export function extractTagHypernymPaths(
  tag: DimensionTag,
  rootGroupCode: string,
  rootDimensionCodes: ReadonlySet<string>
): string[][] | undefined {
  if (!tag.code || tag.code.startsWith('_ext.')) return undefined
  const cp = tag.codePath || ''
  const np = tag.namePath || ''
  if (!cp || !np) return undefined
  const codeSegs = cp.split('/').filter(Boolean)
  const nameSegs = np.split('/').filter(Boolean)
  if (codeSegs.length <= 2 || codeSegs.length !== nameSegs.length) return undefined

  const leafName = tag.tagValue?.trim()
  const chain: string[] = []
  for (let i = codeSegs.length - 2; i >= 0; i--) {
    const cSeg = codeSegs[i]
    const nSeg = nameSegs[i]?.trim()
    if (
      !cSeg ||
      !nSeg ||
      rootDimensionCodes.has(cSeg) ||
      cSeg === rootGroupCode ||
      cSeg.includes('.cluster_') ||
      ONTOLOGY_SHELL_NOUN_CODES.has(cSeg) ||
      /^(omw|hownet|builtin|_ext)\./.test(nSeg) ||
      nSeg === leafName
    ) {
      continue
    }
    if (!chain.includes(nSeg)) {
      chain.push(nSeg)
    }
  }
  return chain.length > 0 ? [chain] : undefined
}

export interface OntologyParentEntry {
  tag: DimensionTag
  domain: MediaDomain
  children: DimensionTag[]
  prototypeEmbedding?: number[]
}

export interface ActiveLeafClusterTarget {
  domain: MediaDomain
  clusterNode: DimensionTag
  clusterId?: string
  clusterCode: string
  clusterCodePath: string
  clusterNamePath: string
  memberLevel: number
  memberTags: DimensionTag[]
  centroidEmbedding?: number[]
  parentGroupNode?: DimensionTag
  parentGroupCode?: string
  parentIsOntology?: boolean
}

export interface OverrideLockSets {
  lockedMemberKeys: Set<string>
  lockedClusterIds: Set<string>
}

/**
 * Step 1：提取 `user_cluster_overrides` 全量锁定集（`pin` / `move_member` / `split` 拆散释放成员 + 锁定簇 ID）。
 *
 * 关键修复（Spec §2.3 Step 1 & NEVER #6）：
 * 业务侧写入 `split` 覆写时 `payload` 通常为空 `{}`（仅记录 `targetClusterId`）。
 * 因此对每条 `split` 覆写，主动从既有 `pan_cluster_snapshots` 反查该 `targetClusterId` 历史成员并全部锁入
 * `lockedMemberKeys`，防止 Step 6 自动原型吸附覆盖用户显式拆散意图。
 */
export function buildOverrideLockSets(
  db: any,
  wsKey: string | undefined,
  rootGroupCode: string,
  embeddingProfile: string,
  candidateDomains: Iterable<MediaDomain>
): OverrideLockSets {
  const lockedMemberKeys = new Set<string>()
  const lockedClusterIds = new Set<string>()
  if (!wsKey || !db) {
    return { lockedMemberKeys, lockedClusterIds }
  }

  const groupOverrides = loadUserClusterOverrides(db, wsKey, rootGroupCode)
  const splitClusterIds = new Set<string>()
  for (const ov of groupOverrides) {
    if (ov.targetClusterId) {
      lockedClusterIds.add(ov.targetClusterId)
    }
    if (ov.payload?.memberKey) {
      lockedMemberKeys.add(ov.payload.memberKey)
    }
    if (Array.isArray(ov.payload?.pinnedMemberKeys)) {
      for (const mk of ov.payload.pinnedMemberKeys) {
        if (mk) lockedMemberKeys.add(mk)
      }
    }
    if (Array.isArray(ov.payload?.releasedMemberKeys) && ov.payload.releasedMemberKeys.length > 0) {
      for (const mk of ov.payload.releasedMemberKeys) {
        if (mk) lockedMemberKeys.add(mk)
      }
    } else if (ov.overrideType === 'split' && ov.targetClusterId) {
      // 兼容历史无 releasedMemberKeys 的旧 split 覆写记录：回退查 pan_cluster_snapshots
      splitClusterIds.add(ov.targetClusterId)
    }
  }

  if (splitClusterIds.size > 0) {
    const domainsToCheck = new Set<MediaDomain>(candidateDomains)
    domainsToCheck.add('general')
    for (const dom of domainsToCheck) {
      const snaps = loadPanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile)
      for (const snap of snaps) {
        if (splitClusterIds.has(snap.clusterId)) {
          for (const mk of snap.memberTagKeys) {
            if (mk) lockedMemberKeys.add(mk)
          }
        }
      }
    }
  }

  return { lockedMemberKeys, lockedClusterIds }
}

/**
 * Step 2：识别纯单媒体域（主域占比 >= 80%，遵循 ADR-0072）的既有本体父节点，
 * 仅从 `tag_embeddings` 本地只读缓存组装原型向量（零同步 `batchEmbedText` 推理增量）。
 */
export function buildOntologyParentPrototypes(params: {
  db: any
  group: DimensionGroup
  hierarchizedTags: DimensionTag[]
  tagDomainMap: Map<string, MediaDomain>
  embeddingProfile: string
  embeddingDim: number
  isRootDimensionCodeOrName: (g: DimensionGroup, code?: string) => boolean
  loadCachedTagEmbeddings: (
    db: any,
    keys: string[],
    profile: string,
    dim: number
  ) => Map<string, number[]>
}): {
  ontologyParentsByDomain: Map<MediaDomain, OntologyParentEntry[]>
  ontologyParentByCode: Map<string, OntologyParentEntry>
  hierarchizedTagByCode: Map<string, DimensionTag>
  childrenByParentCode: Map<string, DimensionTag[]>
} {
  const {
    db,
    group,
    hierarchizedTags,
    tagDomainMap,
    embeddingProfile,
    embeddingDim,
    isRootDimensionCodeOrName,
    loadCachedTagEmbeddings
  } = params

  const ontologyParentsByDomain = new Map<MediaDomain, OntologyParentEntry[]>()
  const ontologyParentByCode = new Map<string, OntologyParentEntry>()
  const hierarchizedTagByCode = new Map<string, DimensionTag>()
  for (const ht of hierarchizedTags) {
    if (ht.code) hierarchizedTagByCode.set(ht.code, ht)
  }

  const childrenByParentCode = new Map<string, DimensionTag[]>()
  for (const ht of hierarchizedTags) {
    const pCode = ht.viaParentCode
    if (pCode && !isRootDimensionCodeOrName(group, pCode) && pCode !== ht.code) {
      let list = childrenByParentCode.get(pCode)
      if (!list) {
        list = []
        childrenByParentCode.set(pCode, list)
      }
      list.push(ht)
    }
  }

  const candidateOntologyEntries: OntologyParentEntry[] = []
  for (const ht of hierarchizedTags) {
    if (!ht.code || ht.code.includes('.cluster_') || isRootDimensionCodeOrName(group, ht.code)) {
      continue
    }
    const directChildren = childrenByParentCode.get(ht.code)
    if (!directChildren || directChildren.length === 0) continue

    const domainCounts = new Map<MediaDomain, number>()
    let nonGeneralTotal = 0
    for (const ch of directChildren) {
      const d = tagDomainMap.get(ch.code || ch.tagValue || '') || 'general'
      if (d !== 'general') {
        domainCounts.set(d, (domainCounts.get(d) || 0) + 1)
        nonGeneralTotal += 1
      }
    }
    let primaryDomain: MediaDomain = tagDomainMap.get(ht.code || ht.tagValue || '') || 'general'
    if (nonGeneralTotal > 0) {
      let bestDom: MediaDomain = 'general'
      let bestCnt = 0
      for (const [dom, cnt] of domainCounts.entries()) {
        if (cnt > bestCnt) {
          bestCnt = cnt
          bestDom = dom
        }
      }
      // 纯单域门禁（ADR-0072）：主域占比 < 80% 的混合多域本体父节点不参与原型吸附与同名归并
      if (bestCnt / nonGeneralTotal < 0.8) {
        continue
      }
      primaryDomain = bestDom
    }
    const entry: OntologyParentEntry = {
      tag: ht,
      domain: primaryDomain,
      children: directChildren
    }
    candidateOntologyEntries.push(entry)
    ontologyParentByCode.set(ht.code, entry)
    let domList = ontologyParentsByDomain.get(primaryDomain)
    if (!domList) {
      domList = []
      ontologyParentsByDomain.set(primaryDomain, domList)
    }
    domList.push(entry)
  }

  if (candidateOntologyEntries.length > 0 && db) {
    const ontoKeys: string[] = []
    for (const entry of candidateOntologyEntries) {
      if (entry.tag.code) ontoKeys.push(entry.tag.code)
      if (entry.tag.tagValue) ontoKeys.push(entry.tag.tagValue)
      for (const ch of entry.children) {
        if (ch.code) ontoKeys.push(ch.code)
        if (ch.tagValue) ontoKeys.push(ch.tagValue)
      }
    }
    const ontoEmbCache = loadCachedTagEmbeddings(db, ontoKeys, embeddingProfile, embeddingDim)
    for (const entry of candidateOntologyEntries) {
      const parentVec =
        (entry.tag.code ? ontoEmbCache.get(entry.tag.code) : undefined) ||
        (entry.tag.tagValue ? ontoEmbCache.get(entry.tag.tagValue) : undefined)
      const childVecs: number[][] = []
      for (const ch of entry.children) {
        const cv =
          (ch.code ? ontoEmbCache.get(ch.code) : undefined) ||
          (ch.tagValue ? ontoEmbCache.get(ch.tagValue) : undefined)
        if (cv && cv.length > 0) childVecs.push(cv)
      }
      entry.prototypeEmbedding = computeOntologyPrototypeEmbedding(parentVec, childVecs)
      if (!entry.prototypeEmbedding) {
        logger.debug(
          LogCategory.VIRTUAL_DIRECTORY,
          `[TagTreeQuery] 本体父节点 ${entry.tag.tagValue}(${entry.tag.code}) 暂缺缓存向量，本次仅参与血缘与同名归并`
        )
      }
    }
  }

  return {
    ontologyParentsByDomain,
    ontologyParentByCode,
    hierarchizedTagByCode,
    childrenByParentCode
  }
}

/**
 * Step 6：聚类后统一原型竞争吸附（同域本体原型 +0.03 权威偏置 vs 本轮活跃末级簇原始质心）。
 * 当残余孤儿竞争胜出聚类簇 C 并归入时，同步更新内存计数与 `pan_cluster_snapshots` 持久化快照，
 * 确保下次 SWR 冷加载不丢失被吸附成员。
 */
export function runPostClusterPrototypeCompetition(params: {
  db: any
  wsKey: string | undefined
  rootGroupCode: string
  embeddingProfile: string
  embeddingDim: number
  remainingForCompetition: DimensionTag[]
  tagDomainMap: Map<string, MediaDomain>
  ontologyParentsByDomain: Map<MediaDomain, OntologyParentEntry[]>
  activeLeafClustersByDomain: Map<MediaDomain, ActiveLeafClusterTarget[]>
  assignedMemberTags: Set<DimensionTag>
  absorbedIntoOntologyMap: Map<DimensionTag, DimensionTag[]>
  tagFilesMap?: Map<string, Set<string>>
  pathCountMap?: Record<string, number>
  recordAbsorbedUnderOntology: (
    parentTag: DimensionTag,
    member: DimensionTag,
    domain: MediaDomain
  ) => void
  attachMemberUnderCluster: (
    member: DimensionTag,
    clusterCode: string,
    clusterCodePath: string,
    clusterNamePath: string,
    memberLevel: number,
    domain: MediaDomain
  ) => void
  resolveMemberFileSetAndCount: (members: DimensionTag[]) => {
    fileSet: Set<string>
    fileCount: number
  }
  loadCachedTagEmbeddings: (
    db: any,
    keys: string[],
    profile: string,
    dim: number
  ) => Map<string, number[]>
}): void {
  const {
    db,
    wsKey,
    rootGroupCode,
    embeddingProfile,
    embeddingDim,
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
  } = params

  if (remainingForCompetition.length === 0 || !db) return

  const remKeys: string[] = []
  for (const u of remainingForCompetition) {
    if (u.code) remKeys.push(u.code)
    if (u.tagValue) remKeys.push(u.tagValue)
  }
  const remEmbCache = loadCachedTagEmbeddings(db, remKeys, embeddingProfile, embeddingDim)
  const COMPETITION_MIN_SIM = 0.64
  const COMPETITION_HIGH_CONF = 0.74
  const COMPETITION_MARGIN = 0.03
  const ONTOLOGY_AUTHORITY_BIAS = 0.03

  // 记录命中持久化聚类簇的增量成员，结束后按域回写 pan_cluster_snapshots
  const dirtyClusterMembersByDomain = new Map<MediaDomain, Map<string, string[]>>()

  for (const u of remainingForCompetition) {
    const uVec =
      (u.code ? remEmbCache.get(u.code) : undefined) ||
      (u.tagValue ? remEmbCache.get(u.tagValue) : undefined)
    if (!uVec || uVec.length === 0) continue

    const domain =
      (u.meta?.mediaDomain as MediaDomain) ||
      tagDomainMap.get(u.code || u.tagValue || '') ||
      'general'
    const domainOntos = ontologyParentsByDomain.get(domain) || []
    const domainLeafClusters = activeLeafClustersByDomain.get(domain) || []
    if (domainOntos.length === 0 && domainLeafClusters.length === 0) continue

    type Competitor =
      | { kind: 'ontology'; entry: OntologyParentEntry; rawSim: number; score: number }
      | { kind: 'cluster'; target: ActiveLeafClusterTarget; rawSim: number; score: number }
    let best: Competitor | undefined
    let secondScore = Number.NEGATIVE_INFINITY

    for (const entry of domainOntos) {
      const proto = entry.prototypeEmbedding
      if (!proto || proto.length !== uVec.length) continue
      const rawSim = cosineSimilarityDense(uVec, proto)
      if (!Number.isFinite(rawSim)) continue
      const score = rawSim + ONTOLOGY_AUTHORITY_BIAS
      if (!best || score > best.score) {
        if (best) secondScore = Math.max(secondScore, best.score)
        best = { kind: 'ontology', entry, rawSim, score }
      } else {
        secondScore = Math.max(secondScore, score)
      }
    }
    for (const target of domainLeafClusters) {
      if (target.memberTags.length >= MAX_CLUSTER_LEAF_CAPACITY) continue
      const cent = target.centroidEmbedding
      if (!cent || cent.length !== uVec.length) continue
      const rawSim = cosineSimilarityDense(uVec, cent)
      if (!Number.isFinite(rawSim)) continue
      const score = rawSim
      if (!best || score > best.score) {
        if (best) secondScore = Math.max(secondScore, best.score)
        best = { kind: 'cluster', target, rawSim, score }
      } else {
        secondScore = Math.max(secondScore, score)
      }
    }

    if (
      best &&
      best.rawSim >= COMPETITION_MIN_SIM &&
      (!Number.isFinite(secondScore) ||
        best.score - secondScore >= COMPETITION_MARGIN ||
        best.rawSim >= COMPETITION_HIGH_CONF)
    ) {
      if (best.kind === 'ontology') {
        recordAbsorbedUnderOntology(best.entry.tag, u, domain)
      } else {
        assignedMemberTags.add(u)
        const target = best.target
        target.memberTags.push(u)
        attachMemberUnderCluster(
          u,
          target.clusterCode,
          target.clusterCodePath,
          target.clusterNamePath,
          target.memberLevel,
          domain
        )
        const { fileSet: updSet, fileCount: updCount } = resolveMemberFileSetAndCount(
          target.memberTags
        )
        target.clusterNode.fileCount = updCount
        if (target.clusterNode.meta) {
          target.clusterNode.meta.clusterMemberCount = target.memberTags.length
        }
        if (tagFilesMap && updSet.size > 0) {
          tagFilesMap.set(target.clusterCode, updSet)
        }
        if (pathCountMap) {
          const normC = normalizeCodePath(target.clusterCodePath)
          if (normC) pathCountMap[normC] = updCount
        }
        if (target.parentGroupNode && target.parentGroupCode) {
          if (target.parentIsOntology) {
            let list = absorbedIntoOntologyMap.get(target.parentGroupNode)
            if (!list) {
              list = []
              absorbedIntoOntologyMap.set(target.parentGroupNode, list)
            }
            list.push(u)
          } else {
            // 普通多级 L1 容器同步增量文件集与计数
            const parentSet = new Set<string>(tagFilesMap?.get(target.parentGroupCode) || [])
            for (const fp of updSet) parentSet.add(fp)
            if (parentSet.size > 0) {
              target.parentGroupNode.fileCount = parentSet.size
              if (tagFilesMap) {
                tagFilesMap.set(target.parentGroupCode, parentSet)
              }
              if (pathCountMap && target.parentGroupNode.codePath) {
                const normP = normalizeCodePath(target.parentGroupNode.codePath)
                if (normP) pathCountMap[normP] = parentSet.size
              }
            }
            if (target.parentGroupNode.meta) {
              target.parentGroupNode.meta.clusterMemberCount =
                (Number(target.parentGroupNode.meta.clusterMemberCount) || 0) + 1
            }
          }
        }

        const winClusterId =
          target.clusterId || (target.clusterNode.meta?.clusterId as string | undefined)
        const memberKey = u.code || u.tagValue
        if (wsKey && winClusterId && memberKey) {
          let domMap = dirtyClusterMembersByDomain.get(domain)
          if (!domMap) {
            domMap = new Map<string, string[]>()
            dirtyClusterMembersByDomain.set(domain, domMap)
          }
          let mList = domMap.get(winClusterId)
          if (!mList) {
            mList = []
            domMap.set(winClusterId, mList)
          }
          mList.push(memberKey)
        }
      }
    }
  }

  // 回写受影响域的 pan_cluster_snapshots（确保下次 SWR 冷加载不丢失 Step 6 吸附成员）
  if (wsKey && dirtyClusterMembersByDomain.size > 0) {
    for (const [dom, clusterAdditions] of dirtyClusterMembersByDomain.entries()) {
      const existingSnaps = loadPanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile)
      if (existingSnaps.length === 0) continue
      let changed = false
      const updatedSnaps = existingSnaps.map(snap => {
        const added = clusterAdditions.get(snap.clusterId)
        const mergedKeys =
          added && added.length > 0
            ? Array.from(new Set([...snap.memberTagKeys, ...added]))
            : snap.memberTagKeys
        if (mergedKeys.length !== snap.memberTagKeys.length) {
          changed = true
        }
        return {
          clusterId: snap.clusterId,
          folderName: snap.displayName,
          path: snap.path,
          conceptCode: snap.conceptCode,
          namingTier: snap.namingTier,
          centroidEmbedding: snap.centroidEmbedding,
          fingerprints: mergedKeys
        }
      })
      if (changed) {
        savePanClusterSnapshots(db, wsKey, rootGroupCode, dom, embeddingProfile, updatedSnaps)
      }
    }
  }
}

/**
 * 同步吸纳/归并目标本体父节点及其组内祖先链的 `_panClusterChildrenMap` 穿透边、
 * 物理去重 `fileCount` 与 `pathCountMap`。
 */
export function syncAbsorbedOntologyAncestors(params: {
  group: DimensionGroup
  absorbedIntoOntologyMap: Map<DimensionTag, DimensionTag[]>
  hierarchizedTagByCode: Map<string, DimensionTag>
  childrenByParentCode: Map<string, DimensionTag[]>
  clusteredMemberTags: DimensionTag[]
  tagFilesMap?: Map<string, Set<string>>
  pathCountMap?: Record<string, number>
  isRootDimensionCodeOrName: (g: DimensionGroup, code?: string) => boolean
  addPanEdge: (parentCode: string, childCode: string) => void
  resolveMemberFileSetAndCount: (members: DimensionTag[]) => {
    fileSet: Set<string>
    fileCount: number
  }
}): DimensionTag[] {
  const {
    group,
    absorbedIntoOntologyMap,
    hierarchizedTagByCode,
    childrenByParentCode,
    clusteredMemberTags,
    tagFilesMap,
    pathCountMap,
    isRootDimensionCodeOrName,
    addPanEdge,
    resolveMemberFileSetAndCount
  } = params

  const absorbedOntologyMemberTags: DimensionTag[] = []
  if (absorbedIntoOntologyMap.size === 0) return absorbedOntologyMemberTags

  const affectedOntologyAncestors = new Set<DimensionTag>()
  for (const [ontoParent, addedMembers] of absorbedIntoOntologyMap.entries()) {
    const pCode = ontoParent.code || ontoParent.tagValue
    for (const m of addedMembers) {
      if (m.meta?.isClusterAbsorbed === true) {
        if (m.code) addPanEdge(pCode, m.code)
        if (m.tagValue) addPanEdge(pCode, m.tagValue)
        if (!clusteredMemberTags.includes(m)) {
          absorbedOntologyMemberTags.push(m)
        }
      }
    }
    let cur: DimensionTag | undefined = ontoParent
    const walkVisited = new Set<string>()
    while (cur) {
      affectedOntologyAncestors.add(cur)
      const curCode = cur.code || cur.tagValue
      if (walkVisited.has(curCode)) break
      walkVisited.add(curCode)
      const upperCode = cur.viaParentCode
      if (
        upperCode &&
        !isRootDimensionCodeOrName(group, upperCode) &&
        hierarchizedTagByCode.has(upperCode)
      ) {
        addPanEdge(upperCode, curCode)
        cur = hierarchizedTagByCode.get(upperCode)
      } else {
        break
      }
    }
  }

  const sortedAffected = Array.from(affectedOntologyAncestors).sort(
    (a, b) => (b.level || 1) - (a.level || 1)
  )
  for (const anc of sortedAffected) {
    const ancCode = anc.code || anc.tagValue
    const allSubMembers: DimensionTag[] = [anc]
    const directOntoChildren = childrenByParentCode.get(ancCode) || []
    allSubMembers.push(...directOntoChildren)
    const directAdded = absorbedIntoOntologyMap.get(anc) || []
    allSubMembers.push(...directAdded)
    const mergedFileSet = new Set<string>()
    const { fileSet: directSet } = resolveMemberFileSetAndCount(allSubMembers)
    for (const fp of directSet) mergedFileSet.add(fp)
    for (const ch of directOntoChildren) {
      const chFiles =
        (ch.code ? tagFilesMap?.get(ch.code) : undefined) ||
        (ch.tagValue ? tagFilesMap?.get(ch.tagValue) : undefined)
      if (chFiles) {
        for (const fp of chFiles) mergedFileSet.add(fp)
      }
    }
    if (mergedFileSet.size > 0) {
      anc.fileCount = mergedFileSet.size
      if (tagFilesMap) {
        if (anc.code) tagFilesMap.set(anc.code, mergedFileSet)
        if (anc.tagValue) tagFilesMap.set(anc.tagValue, mergedFileSet)
      }
      if (pathCountMap && anc.codePath) {
        const normAncPath = normalizeCodePath(anc.codePath)
        if (normAncPath) pathCountMap[normAncPath] = mergedFileSet.size
      }
    }
  }

  return absorbedOntologyMemberTags
}
