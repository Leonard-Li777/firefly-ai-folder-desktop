/**
 * TagTreeQuery · 单媒体域泛维度子集聚类与 SWR 增量吸附混入
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更）。
 */
import type { DimensionGroup, DimensionTag } from '@firefly/types'
import { LogCategory, logger, type MediaDomain } from '@firefly/shared'
import type { GemmaTextState, OmniClusterDocument } from '../../system/omni-service'
import {
  applyUserClusterOverrides,
  buildStableClusterId,
  computeNormalizedCentroid,
  embedAndCacheMissingTags,
  loadPanClusterSnapshots,
  loadUserClusterOverrides,
  normalizeClusterPath,
  resolvePanClusterSnapshotProfileKey,
  savePanClusterSnapshots,
  shouldTriggerFullRecluster,
  tryIncrementalCentroidAbsorb
} from './pan-cluster-persistence'
import { MAX_CLUSTER_LEAF_CAPACITY, extractTagHypernymPaths } from './ontology-cluster-fusion'
import { omniService } from '../../system/omni-service'
import { ROOT_DIMENSION_CODES } from './tag-tree-query-shared'
import {
  MAX_TAG_COOCCURRENCE_FINGERPRINTS,
  OMNI_CLUSTER_FALLBACK_COOLDOWN_MS,
  PAN_CLUSTER_CACHE_TTL_MS,
  type PanClusterPlanCluster,
  acquireOmniClusterSlot,
  buildPanClusterQuintupleKey,
  dispatchFullDbTagBackfill,
  evaluatePanClusterCoverageTier,
  fallbackClusterTags,
  getGroupRootCode,
  getPanClusterGeneration,
  inFlightClusterDomainMap,
  isTagUnembeddableInSession,
  loadCachedTagEmbeddings,
  panDimensionClusterCache,
  partitionHacItemsWithConservation,
  recordTagEmbedFailure,
  releaseOmniClusterSlot,
  resolveActiveEmbeddingProfileAndDim,
  setPanClusterCacheEntry
} from './tag-tree-query-pan-helpers'
import { isPendingEmbeddingFingerprint } from '../../../utils/embedding-dim'
import { PAN_OPEN_TAG_FILTER_RULE_VERSION } from './dimension-tree-snapshot-helper'

import type { TagTreeQuery } from './TagTreeQuery'

export const tagTreeQueryPanDomainSubsetMixin = {
  async clusterDomainTagSubset(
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
  }> {
    if (domainTags.length < 2) {
      return { clusters: [], unclusteredTags: domainTags }
    }

    const { embeddingProfile, embeddingDim, embeddingModelFingerprint } =
      resolveActiveEmbeddingProfileAndDim()
    const isPendingModelFingerprint = isPendingEmbeddingFingerprint(embeddingModelFingerprint)
    const callGeneration = getPanClusterGeneration()
    const rootGroupCode = getGroupRootCode(g)
    const wsKey =
      workspaceId !== undefined && workspaceId !== null ? String(workspaceId) : undefined
    const tagToFingerprint = new Map<DimensionTag, string>()
    const tagByFingerprint = new Map<string, DimensionTag>()
    const activeFingerprints: string[] = []
    domainTags.forEach((tag, idx) => {
      const fp = tag.code || `${g.code || g.id}__${domain}__${tag.tagValue || idx}`
      tagByFingerprint.set(fp, tag)
      tagToFingerprint.set(tag, fp)
      activeFingerprints.push(fp)
    })
    const activeFpSet = new Set(activeFingerprints)

    // 将纯不可变聚类计划映射为当前调用方独立的 DimensionTag 视图，根治并发二次变异与重复渲染
    const materializePlan = (
      planClusters: PanClusterPlanCluster[]
    ): {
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
    } => {
      const materialized: Array<{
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
      }> = []
      const assigned = new Set<DimensionTag>()
      for (const cc of planClusters) {
        const matchedTags: DimensionTag[] = []
        for (const fp of cc.fingerprints) {
          const member = tagByFingerprint.get(fp)
          if (member && !matchedTags.includes(member) && !assigned.has(member)) {
            matchedTags.push(member)
          }
        }
        if (matchedTags.length >= 2 || (cc.isPinned && matchedTags.length >= 1)) {
          for (const m of matchedTags) assigned.add(m)
          const normPath = normalizeClusterPath(cc.path, cc.folderName)
          materialized.push({
            clusterId:
              cc.clusterId ||
              buildStableClusterId(rootGroupCode, domain, cc.folderName, cc.conceptCode, normPath),
            folderName: cc.folderName,
            path: normPath,
            conceptCode: cc.conceptCode,
            namingTier: cc.namingTier,
            isMedoidFallback: cc.isMedoidFallback,
            isPinned: cc.isPinned,
            isUserRenamed: cc.isUserRenamed,
            centroidEmbedding: cc.centroidEmbedding,
            tags: matchedTags
          })
        }
      }
      return {
        clusters: materialized,
        unclusteredTags: domainTags.filter(t => !assigned.has(t))
      }
    }

    const isOmniReady = typeof omniService?.isReady === 'function' && omniService.isReady()
    const gemmaTextState: GemmaTextState =
      typeof (omniService as any)?.getGemmaTextState === 'function'
        ? (omniService as any).getGemmaTextState()
        : 'loaded'

    // 0 路：内存指纹缓存（剥离 fileCount，仅依赖工作区、维度根代码、媒体领域、激活向量档位/维度与排序后的标签身份集合）
    // 当 Omni 已成功评估（omniAttempted: true）即使返回 0 簇也命中负缓存，不再穿透打 Omni；
    // 仅当之前处于离线/超时降级（!cached.omniAttempted）且 Omni 就绪且文本塔非冷未初始化且不在失败冷却期时才升级聚类质量
    const snapshotProfileKey = resolvePanClusterSnapshotProfileKey(embeddingProfile)
    const tagSetHash = domainTags
      .map(t => `${t.code || t.tagValue || ''}`)
      .sort()
      .join(';')
    const quintupleKey = buildPanClusterQuintupleKey({
      embeddingProfile: snapshotProfileKey,
      embeddingDim,
      embeddingModelFingerprint,
      tagSetHash: `${domainTags.length}::${tagSetHash}`,
      filterRuleVersion: PAN_OPEN_TAG_FILTER_RULE_VERSION
    })
    const cacheKey = `${wsKey ?? 'default'}::${rootGroupCode}::domain_${domain}::${quintupleKey}`
    const now = Date.now()
    const cached = panDimensionClusterCache.get(cacheKey)
    const inFailureCooldown = Boolean(
      cached?.omniAttemptFailedAt &&
      now - cached.omniAttemptFailedAt < OMNI_CLUSTER_FALLBACK_COOLDOWN_MS
    )
    const shouldUpgradeFromFallback = Boolean(
      cached &&
      !cached.omniAttempted &&
      isOmniReady &&
      gemmaTextState !== 'cold_uninitialized' &&
      !inFailureCooldown
    )

    if (cached && !shouldUpgradeFromFallback && now - cached.timestamp < PAN_CLUSTER_CACHE_TTL_MS) {
      // 真 LRU：命中后刷新位置至队尾
      panDimensionClusterCache.delete(cacheKey)
      panDimensionClusterCache.set(cacheKey, cached)
      const materialized = materializePlan(cached.clusters)
      if (materialized.clusters.length > 0 || cached.clusters.length === 0) {
        return materialized
      }
    }

    /**
     * 统一构建 Omni 三视图聚类输入文档（主链路与 SWR 后台刷新共用，消除重复逻辑）：
     * 1. 标签文本向量：优先命中本地 tag_embeddings，缺失项经 omniService.batchEmbedText 批量编码并回写；
     * 2. 文件质心向量：采样关联文件指纹集，经 FileSemanticRepresentationService.resolveCanonicalVectors 计算均值质心；
     * 3. 文件共现集合：传递至多 20 个 fileFingerprints。
     */
    const buildOmniClusterDocuments = async (): Promise<OmniClusterDocument[]> => {
      const tagKeysForCache = domainTags.map(t => t.code || t.tagValue || '').filter(Boolean)
      const cachedTagEmbeddings = loadCachedTagEmbeddings(
        this.db,
        tagKeysForCache,
        embeddingProfile,
        embeddingDim
      )

      // Phase 2 闭环：对缓存未命中的标签调用 batchEmbedText 并持久化回写至本地 tag_embeddings
      const missingTags: Array<{ tagKey: string; text: string }> = []
      const seenMissing = new Set<string>()
      for (const tag of domainTags) {
        const tagKey = tag.code || tag.tagValue || ''
        if (!tagKey || seenMissing.has(tagKey)) continue
        const hit =
          (tag.code ? cachedTagEmbeddings.get(tag.code) : undefined) ||
          (tag.tagValue ? cachedTagEmbeddings.get(tag.tagValue) : undefined)
        if (!hit && tag.tagValue?.trim()) {
          seenMissing.add(tagKey)
          missingTags.push({ tagKey, text: tag.tagValue.trim() })
        }
      }
      if (missingTags.length > 0 && typeof (omniService as any)?.batchEmbedText === 'function') {
        // W5.1 / T11: 无论 80%–99% 还是 < 80%，missingTags.length > 0 即触发后台全库差集单飞回填
        dispatchFullDbTagBackfill({
          workspaceId: wsKey ?? 'default',
          embeddingProfile,
          embeddingDim,
          embeddingModelFingerprint,
          loadAllMissingTagCandidates: async () => {
            const byKey = new Map<string, { tagKey: string; text: string }>()
            for (const m of missingTags) {
              if (m.tagKey && !isTagUnembeddableInSession(embeddingModelFingerprint, m.tagKey)) {
                byKey.set(m.tagKey, m)
              }
            }
            if (this.db && typeof this.db.prepare === 'function') {
              try {
                const wsNum = wsKey !== undefined ? Number(wsKey) : NaN
                const sql =
                  wsKey !== undefined && Number.isFinite(wsNum)
                    ? `SELECT DISTINCT ftr.tag_code AS tag_key, COALESCE(NULLIF(TRIM(ft.name), ''), ftr.tag_code) AS tag_text
                       FROM file_tag_relations ftr
                       JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
                       LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
                       LEFT JOIN tag_embeddings te
                         ON te.tag_key = ftr.tag_code
                        AND te.embedding_profile = ?
                        AND te.embedding_dim = ?
                       WHERE wf.workspace_id = ?
                         AND te.tag_key IS NULL
                         AND ftr.tag_code IS NOT NULL
                         AND TRIM(ftr.tag_code) != ''`
                    : `SELECT DISTINCT ftr.tag_code AS tag_key, COALESCE(NULLIF(TRIM(ft.name), ''), ftr.tag_code) AS tag_text
                       FROM file_tag_relations ftr
                       LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
                       LEFT JOIN tag_embeddings te
                         ON te.tag_key = ftr.tag_code
                        AND te.embedding_profile = ?
                        AND te.embedding_dim = ?
                       WHERE te.tag_key IS NULL
                         AND ftr.tag_code IS NOT NULL
                         AND TRIM(ftr.tag_code) != ''`
                const rows = (
                  wsKey !== undefined && Number.isFinite(wsNum)
                    ? this.db.prepare(sql).all(embeddingProfile, embeddingDim, wsNum)
                    : this.db.prepare(sql).all(embeddingProfile, embeddingDim)
                ) as Array<{ tag_key?: string; tag_text?: string }>
                for (const row of rows ?? []) {
                  const tagKey = (row.tag_key ?? '').trim()
                  const text = (row.tag_text ?? tagKey).trim()
                  if (
                    !tagKey ||
                    !text ||
                    byKey.has(tagKey) ||
                    isTagUnembeddableInSession(embeddingModelFingerprint, tagKey)
                  ) {
                    continue
                  }
                  byKey.set(tagKey, { tagKey, text })
                }
              } catch (err) {
                logger.warn(
                  LogCategory.VIRTUAL_DIRECTORY,
                  `[TagTreeQuery] 查询全库缺失标签差集失败 (${domain})，回退当前域 missingTags:`,
                  err
                )
              }
            }
            return Array.from(byKey.values())
          },
          runBackfill: async candidates => {
            let hadTransientEmbedFailure = false
            const res = await embedAndCacheMissingTags({
              db: this.db,
              candidates,
              existingCache: cachedTagEmbeddings,
              embeddingProfile,
              embeddingDim,
              embedFn: async (texts, embedOpts) => {
                try {
                  const out = await (omniService as any).batchEmbedText(texts, embedOpts)
                  if (out === undefined) hadTransientEmbedFailure = true
                  return out
                } catch (err) {
                  hadTransientEmbedFailure = true
                  throw err
                }
              },
              logLabel: `TagTreeQuery:${domain}`
            })
            if (res.failedKeys.length > 0 && !res.skippedClosedDb) {
              const failureKind: 'transient' | 'deterministic' = hadTransientEmbedFailure
                ? 'transient'
                : 'deterministic'
              for (const failedKey of res.failedKeys) {
                recordTagEmbedFailure(embeddingModelFingerprint, failedKey, failureKind)
              }
            }
            return { saved: res.saved }
          }
        })
      }

      // 采样每个标签的关联文件指纹集（至多 20 个）并批量采集 zvec 文件质心向量
      const sampledFpsByTag = new Map<DimensionTag, string[]>()
      const allSampledFps = new Set<string>()
      if (tagFilesMap && tagFilesMap.size > 0) {
        for (const tag of domainTags) {
          const filesSet =
            (tag.code ? tagFilesMap.get(tag.code) : undefined) ||
            (tag.tagValue ? tagFilesMap.get(tag.tagValue) : undefined)
          if (filesSet && filesSet.size > 0) {
            const sampled = Array.from(filesSet).slice(0, MAX_TAG_COOCCURRENCE_FINGERPRINTS)
            sampledFpsByTag.set(tag, sampled)
            for (const fp of sampled) allSampledFps.add(fp)
          }
        }
      }

      let fileVecMap = new Map<string, number[]>()
      if (allSampledFps.size > 0) {
        try {
          const { fileSemanticRepresentationService } =
            await import('../file-semantic-representation-service')
          if (typeof fileSemanticRepresentationService?.resolveCanonicalVectors === 'function') {
            fileVecMap = await fileSemanticRepresentationService.resolveCanonicalVectors(
              Array.from(allSampledFps),
              embeddingDim
            )
          }
        } catch (err) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[TagTreeQuery] 读取 zvec 文件向量以计算标签质心失败 (${domain})，降级二视图:`,
            err
          )
        }
      }

      // W5.1 / W5.2 / T11: 复用 partitionHacItemsWithConservation 严禁向 clusterDocuments 传入 embedding: []（阻断同步 JIT）
      const partitionedTags = partitionHacItemsWithConservation(
        domainTags.map((tag, idx) => ({
          fingerprint:
            (tag.code && cachedTagEmbeddings.has(tag.code) ? tag.code : undefined) ||
            (tag.tagValue && cachedTagEmbeddings.has(tag.tagValue) ? tag.tagValue : undefined) ||
            tag.code ||
            tag.tagValue ||
            `${g.code || g.id}__${domain}__${idx}`,
          tag,
          idx
        })),
        cachedTagEmbeddings
      )
      const docs: OmniClusterDocument[] = []
      for (const item of partitionedTags.ready) {
        const { tag, idx, embedding: cachedVec } = item
        const fp =
          tagToFingerprint.get(tag) ||
          tag.code ||
          `${g.code || g.id}__${domain}__${tag.tagValue || idx}`
        const sampledFps = sampledFpsByTag.get(tag)
        let fileCentroidEmbedding: number[] | undefined
        if (sampledFps && fileVecMap.size > 0) {
          const fileVecs: number[][] = []
          for (const fileFp of sampledFps) {
            const v = fileVecMap.get(fileFp)
            if (v && v.length > 0) fileVecs.push(v)
          }
          if (fileVecs.length > 0) {
            fileCentroidEmbedding = computeNormalizedCentroid(fileVecs)
          }
        }
        const hypernymPaths = extractTagHypernymPaths(tag, rootGroupCode, ROOT_DIMENSION_CODES)
        docs.push({
          fingerprint: fp,
          embedding: cachedVec,
          keywords: [tag.tagValue],
          embeddingText: tag.tagValue,
          preferEmbeddingText: false,
          fileCategory: domain,
          ...(hypernymPaths ? { hypernymPaths } : {}),
          ...(sampledFps ? { fileFingerprints: sampledFps } : {}),
          ...(fileCentroidEmbedding ? { fileCentroidEmbedding } : {})
        })
      }
      return docs
    }

    // 0.5 路（Phase 3 SWR 读路径 + O(K) 质心增量吸附）：
    // 若本地主库存在该工作区/媒体域的持久化快照，直接 <5ms 纯 SQL 读取并执行 O(K) 质心增量吸附 + 用户覆盖强约束；
    // 若未归类新增标签达到重聚阈值（>=10 或 >=20%）且 Omni 就绪，则异步触发后台无感重聚并更新快照。
    const userOverrides = wsKey ? loadUserClusterOverrides(this.db, wsKey, rootGroupCode) : []
    if (wsKey) {
      const persistedSnapshots = loadPanClusterSnapshots(
        this.db,
        wsKey,
        rootGroupCode,
        domain,
        embeddingProfile
      )
      if (persistedSnapshots.length > 0) {
        const coveredBySnap = new Set<string>()
        for (const snap of persistedSnapshots) {
          for (const k of snap.memberTagKeys) coveredBySnap.add(k)
        }
        const newKeys = activeFingerprints.filter(k => !coveredBySnap.has(k))
        const newKeyEmbeddings =
          newKeys.length > 0
            ? loadCachedTagEmbeddings(this.db, newKeys, embeddingProfile, embeddingDim)
            : new Map<string, number[]>()
        const { planClusters: absorbedPlan, unmatchedNewKeys } = tryIncrementalCentroidAbsorb(
          persistedSnapshots,
          activeFingerprints,
          newKeyEmbeddings
        )
        const finalSwrPlan = applyUserClusterOverrides(
          absorbedPlan,
          userOverrides,
          rootGroupCode,
          domain,
          activeFpSet
        )
        setPanClusterCacheEntry(cacheKey, {
          clusters: finalSwrPlan,
          isFromOmni: true,
          omniAttempted: true,
          timestamp: Date.now()
        })

        // Stale-While-Revalidate：仅当未归类新增达到阈值且 Omni 就绪且文本塔处于 loaded 态时异步后台重聚，不阻塞当前读路径
        if (
          isOmniReady &&
          gemmaTextState === 'loaded' &&
          typeof omniService?.clusterDocuments === 'function' &&
          shouldTriggerFullRecluster(unmatchedNewKeys.length, activeFingerprints.length) &&
          !inFlightClusterDomainMap.has(cacheKey)
        ) {
          const bgRevalidate = (async () => {
            let resolvedPlan = finalSwrPlan
            try {
              const docs = await buildOmniClusterDocuments()
              await acquireOmniClusterSlot()
              try {
                const bgRes = await omniService.clusterDocuments(
                  {
                    documents: docs,
                    embeddingProfile,
                    embeddingDim,
                    coarseDistanceThreshold: 0.55,
                    distanceThreshold: 0.38,
                    maxLeafSize: MAX_CLUSTER_LEAF_CAPACITY,
                    maxDepth: 3,
                    maxRootDirectories: 10,
                    maxSubdirectories: 10,
                    clusteringMode: 'balanced',
                    minClusterSize: 2,
                    disableKeywordJaccard: true,
                    allowSingleFallbackCluster: false,
                    enableMeanCentering: true,
                    namingStrategy: 'ontology_medoid',
                    enableGuardedAbsorption: true,
                    guardedAbsorptionMinSimilarity: 0.6,
                    skipIfEvicted: true
                  },
                  5000,
                  true
                )
                // 显式早退守卫：skipped: true 响应严禁触碰 savePanClusterSnapshots / setPanClusterCacheEntry
                if (!bgRes?.success || bgRes.skipped || !bgRes.result?.clusters) {
                  return resolvedPlan
                }
                const freshClusters: PanClusterPlanCluster[] = bgRes.result.clusters
                  .filter(c => (c.fingerprints?.length ?? 0) >= 2)
                  .map(c => {
                    const normPath = normalizeClusterPath(c.path, c.folderName)
                    const name = c.folderName || normPath[normPath.length - 1] || ''
                    return {
                      clusterId: buildStableClusterId(
                        rootGroupCode,
                        domain,
                        name,
                        c.conceptCode,
                        normPath
                      ),
                      folderName: name,
                      path: normPath,
                      conceptCode: c.conceptCode,
                      namingTier: c.namingTier,
                      isMedoidFallback: c.isMedoidFallback,
                      centroidEmbedding: c.centroidEmbedding,
                      fingerprints: c.fingerprints || []
                    }
                  })
                const mergedWithOverrides = applyUserClusterOverrides(
                  freshClusters,
                  loadUserClusterOverrides(this.db, wsKey, rootGroupCode),
                  rootGroupCode,
                  domain,
                  activeFpSet
                )
                // W5.1 / T11: 'pending' 哨兵或代次变更时严禁写入 pan_cluster_snapshots 与内存缓存
                if (getPanClusterGeneration() === callGeneration) {
                  if (!isPendingModelFingerprint) {
                    savePanClusterSnapshots(
                      this.db,
                      wsKey,
                      rootGroupCode,
                      domain,
                      embeddingProfile,
                      mergedWithOverrides
                    )
                  }
                  setPanClusterCacheEntry(cacheKey, {
                    clusters: mergedWithOverrides,
                    isFromOmni: true,
                    omniAttempted: true,
                    timestamp: Date.now()
                  })
                }
                resolvedPlan = mergedWithOverrides
              } finally {
                releaseOmniClusterSlot()
              }
            } catch (err) {
              logger.warn(
                LogCategory.VIRTUAL_DIRECTORY,
                `[TagTreeQuery] 后台 SWR 聚类刷新失败 (${domain})，继续沿用已有快照:`,
                err
              )
            } finally {
              inFlightClusterDomainMap.delete(cacheKey)
            }
            return resolvedPlan
          })()
          inFlightClusterDomainMap.set(cacheKey, bgRevalidate)
        }

        return materializePlan(finalSwrPlan)
      }
    }

    // 并发单飞去重：相同 cacheKey 仅共享纯不可变计划（PanClusterPlanCluster[]），各调用方独立装配自身对象
    const existingInFlight = inFlightClusterDomainMap.get(cacheKey)
    if (existingInFlight) {
      const sharedPlan = await existingInFlight
      return materializePlan(sharedPlan)
    }

    const runClusterPromise: Promise<PanClusterPlanCluster[]> = (async () => {
      let planClusters: PanClusterPlanCluster[] = []
      let isOmniClustered = false
      let omniAttempted = false
      let omniAttemptFailed = false

      // A 路：Omni 端侧 HAC 聚类引擎（受并发信号量 <=2 与单键失败冷却保护，严禁打爆 Omni 线程池）
      // 仅当文本塔处于 cold_uninitialized 时跳过 HTTP 走 <5ms 本地确定性降级；
      // loaded / idle_evicted 正常发起请求（不带 skipIfEvicted），实测 20~50 条未缓存标签 CPU JIT 嵌入需 1.4~1.9s，
      // 因此 loaded 预算设为 3000ms，idle_evicted（叠加 ~1.7s 冷重载）放宽至 6000ms
      if (
        isOmniReady &&
        gemmaTextState !== 'cold_uninitialized' &&
        typeof omniService?.clusterDocuments === 'function'
      ) {
        const fgTimeoutMs = gemmaTextState === 'idle_evicted' ? 6000 : 3000
        const clusterDocs = await buildOmniClusterDocuments()
        await acquireOmniClusterSlot()
        try {
          const res = await omniService.clusterDocuments(
            {
              documents: clusterDocs,
              embeddingProfile,
              embeddingDim,
              coarseDistanceThreshold: 0.55,
              distanceThreshold: 0.38,
              maxLeafSize: MAX_CLUSTER_LEAF_CAPACITY,
              maxDepth: 3,
              maxRootDirectories: 10,
              maxSubdirectories: 10,
              clusteringMode: 'balanced',
              minClusterSize: 2,
              disableKeywordJaccard: true,
              allowSingleFallbackCluster: false,
              enableMeanCentering: true,
              namingStrategy: 'ontology_medoid',
              enableGuardedAbsorption: true,
              guardedAbsorptionMinSimilarity: 0.6
            },
            fgTimeoutMs,
            true // skipEnsureRunning: 严禁触发冷启动阻塞或重启守护进程
          )
          if (res && res.success && !res.skipped) {
            // Omni 成功返回结果即标记 omniAttempted = true（含合法 0 簇负缓存，阻断穿透死循环）
            omniAttempted = true
            if (res.result?.clusters && res.result.clusters.length > 0) {
              for (const c of res.result.clusters) {
                const matchedFps: string[] = []
                for (const fp of c.fingerprints || []) {
                  if (tagByFingerprint.has(fp) && !matchedFps.includes(fp)) {
                    matchedFps.push(fp)
                  }
                }
                if (matchedFps.length >= 2) {
                  const normPath = normalizeClusterPath(c.path, c.folderName)
                  const name = c.folderName || normPath[normPath.length - 1] || ''
                  planClusters.push({
                    clusterId: buildStableClusterId(
                      rootGroupCode,
                      domain,
                      name,
                      c.conceptCode,
                      normPath
                    ),
                    folderName: name,
                    path: normPath,
                    conceptCode: c.conceptCode,
                    namingTier: c.namingTier,
                    isMedoidFallback: c.isMedoidFallback,
                    centroidEmbedding: c.centroidEmbedding,
                    fingerprints: matchedFps
                  })
                }
              }
              if (planClusters.length > 0) {
                isOmniClustered = true
              }
            }
          } else {
            // clusterDocuments 超时 abort 时返回 null（不抛错），记录冷却并触发 fire-and-forget /health 校正本地三态
            omniAttemptFailed = true
            if (typeof (omniService as any)?.checkHealth === 'function') {
              void Promise.resolve((omniService as any).checkHealth()).catch(() => {})
            }
          }
        } catch (err) {
          omniAttemptFailed = true
          if (typeof (omniService as any)?.checkHealth === 'function') {
            void Promise.resolve((omniService as any).checkHealth()).catch(() => {})
          }
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[TagTreeQuery] omniService.clusterDocuments 异常或超时 (${domain})，将使用确定性本地聚类:`,
            err
          )
        } finally {
          releaseOmniClusterSlot()
        }
      }

      // B 路：确定性本地词根/频次聚类兜底（仅当 Omni 未成功评估时触发；若 Omni 已合法评估为 0 簇则尊重其结果）
      if (!omniAttempted && planClusters.length === 0) {
        const fallbackClusters = fallbackClusterTags(domainTags, g.name || g.code || '')
        planClusters = fallbackClusters.map(c => ({
          clusterId: buildStableClusterId(rootGroupCode, domain, c.folderName),
          folderName: c.folderName,
          fingerprints: c.tags
            .map(
              t =>
                tagToFingerprint.get(t) || t.code || `${g.code || g.id}__${domain}__${t.tagValue}`
            )
            .filter(Boolean)
        }))
        isOmniClustered = false
      }

      // Phase 3：强约束应用用户显式覆盖（rename / pin / split / move_member），用户意图永不被自动聚类覆写
      if (userOverrides.length > 0) {
        planClusters = applyUserClusterOverrides(
          planClusters,
          userOverrides,
          rootGroupCode,
          domain,
          activeFpSet
        )
      }

      // Phase 3 + W5.1: 仅当指纹非 'pending'、generation 未变化且为 Omni 有效聚类时才持久化簇快照
      if (
        wsKey &&
        isOmniClustered &&
        planClusters.length > 0 &&
        !isPendingModelFingerprint &&
        getPanClusterGeneration() === callGeneration
      ) {
        savePanClusterSnapshots(
          this.db,
          wsKey,
          rootGroupCode,
          domain,
          embeddingProfile,
          planClusters
        )
      }

      // 真 LRU 写入聚类缓存（满 200 条淘汰最旧条目，严禁整表 .clear()；旧代次严禁污染内存缓存）
      if (getPanClusterGeneration() === callGeneration) {
        setPanClusterCacheEntry(cacheKey, {
          clusters: planClusters,
          timestamp: Date.now(),
          omniAttempted,
          isFromOmni: isOmniClustered,
          omniAttemptFailedAt: omniAttemptFailed ? Date.now() : undefined
        })
      }

      return planClusters
    })().finally(() => {
      inFlightClusterDomainMap.delete(cacheKey)
    })

    inFlightClusterDomainMap.set(cacheKey, runClusterPromise)
    const finalPlan = await runClusterPromise
    return materializePlan(finalPlan)
  }
} as ThisType<TagTreeQuery>
