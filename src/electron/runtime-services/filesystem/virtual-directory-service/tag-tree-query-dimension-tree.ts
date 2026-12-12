/**
 * TagTreeQuery · 维度组聚合查询器（partial-class 混入主入口）
 *
 * 模块化拆分（TODO #151）：
 * - tag-tree-query-pan-helpers.ts       泛维度缓存、媒体领域解析与公共辅助
 * - tag-tree-query-omni-fastpath.ts     Omni 快速通道响应装配与权威维度策略读取
 * - tag-tree-query-pan-clustering.ts    泛维度轴聚类与本体融合编排
 * - tag-tree-query-pan-domain-subset.ts 单媒体域子集聚类与 SWR 增量吸附
 * - ontology-cluster-fusion.ts          受控本体原型构建、竞争吸附与快照回写
 * - tag-tree-query-omni-merge.ts        Omni 受控分类树合并与内容标签多级拓扑汇聚
 * - tag-tree-query-preset-backfill.ts   全量受控预置维度与标签回填（includeAllPresetTags）
 * - 本文件：维度组主查询（getDimensionGroups / executeGetDimensionGroups）与对外统一导出。
 */
import { invalidateWorkspaceTermDfCache } from './search-term-df-cache'
import {
  DimensionFlags,
  DimensionGroup,
  DimensionGroupsResponse,
  DimensionMetadata,
  DimensionTag,
  GetDimensionGroupsOptions
} from '@firefly/types'
import {
  LogCategory,
  logger,
  isControlledTagCode,
  isControlledConcept,
  getCanonicalConceptName,
  concept,
  resolveSubdimensionRoot,
  getParentDimensionCodeOfTag,
  ROOT_DIMENSION_META,
  type MediaDomain
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { omniClient } from '../../../services/omni-client'
import type { OmniTaxonomyNode } from '../../../services/omni-client'
import { omniService } from '../../system/omni-service'
import { CONTENT_TAGS_CODE } from './tag-tree-query-shared'
import { normalizeCodePath } from './tag-tree-query-path-utils'
import {
  broadcastDimensionGroupsPatch,
  buildDimensionTreeScopeKey,
  buildWorkspaceFilesScopeWhere,
  canUsePersistentSnapshot,
  computeBusinessDataBaseline,
  extractPanClusterEdgesFromGroups,
  getCurrentDimensionTreeRev,
  mergePanClusterEdgesIntoMap,
  queryAnalyzedFilesCountScoped,
  readDimensionTreeSnapshot,
  resolveEffectiveWorkspaceScope,
  resolveShowMissingFiles,
  serializePanClusterEdges,
  writeDimensionTreeSnapshotAsync
} from './dimension-tree-snapshot-helper'
import {
  batchResolveTagsMediaDomain,
  clearPanDimensionClusterCache,
  getGroupRootCode,
  getMediaDomainCanonicalName,
  inFlightBackgroundJobsByDb
} from './tag-tree-query-pan-helpers'
import { tagTreeQueryOmniFastpathMixin } from './tag-tree-query-omni-fastpath'
import { tagTreeQueryPanClusteringMixin } from './tag-tree-query-pan-clustering'
import { tagTreeQueryPanDomainSubsetMixin } from './tag-tree-query-pan-domain-subset'
import { mergeOmniTaxonomyAndContentTags } from './tag-tree-query-omni-merge'
import { backfillAllPresetTags } from './tag-tree-query-preset-backfill'
import type { TagTreeQuery } from './TagTreeQuery'

export { clearPanDimensionClusterCache, getMediaDomainCanonicalName, batchResolveTagsMediaDomain }

/** 标记应用启动后是否已有前台主动触发过 getDimensionGroups（供 1500ms 空闲预热去重） */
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

/** 同 DB 实例下的 getDimensionGroups 并发单飞复用表 */
const inFlightDimensionGroupsByDb = new WeakMap<
  object,
  Map<string, Promise<DimensionGroupsResponse>>
>()

interface DimensionGroupsCacheEntry {
  response: DimensionGroupsResponse
  fingerprint: string
  omniReady: boolean
  cachedAt: number
}

/**
 * 同 DB 实例下的 getDimensionGroups 跨时序结果缓存（带 DB 内容指纹 + Omni 就绪态 + TTL 校验）。
 * 只要 files / file_tags_private / file_tag_relations / tag_paths 发生任意增删改，
 * 或 Omni 引擎从未就绪跃迁为就绪，缓存即自动失效重算。
 */
const dimensionGroupsCacheByDb = new WeakMap<object, Map<string, DimensionGroupsCacheEntry>>()
const DIMENSION_GROUPS_CACHE_TTL_MS = 5 * 60 * 1000
const DIMENSION_GROUPS_CACHE_MAX_ENTRIES = 32

function isOmniCurrentlyReady(): boolean {
  return typeof omniService?.isReady === 'function' && Boolean(omniService.isReady())
}

function computeDimensionTreeFingerprint(db: any, virtualDirectoryId?: number): string | null {
  if (!db || typeof db.prepare !== 'function') return null
  try {
    const f = db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS maxId, COALESCE(MAX(modified_at), '') AS maxMod FROM files"
      )
      .get() as { cnt: number; maxId: number; maxMod: string }
    const wf = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS maxId, COALESCE(SUM(CASE WHEN is_ignored = 1 THEN 1 ELSE 0 END), 0) AS ignCnt, COALESCE(SUM(CASE WHEN is_analyzed = 1 THEN 1 ELSE 0 END), 0) AS anaCnt FROM workspace_files'
      )
      .get() as { cnt: number; maxId: number; ignCnt: number; anaCnt: number }
    const ft = db.prepare('SELECT COUNT(*) AS cnt FROM file_tags_private').get() as { cnt: number }
    const ftr = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS maxUpd FROM file_tag_relations'
      )
      .get() as { cnt: number; maxUpd: number }
    const tp = db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(path_id), 0) AS maxId FROM tag_paths')
      .get() as { cnt: number; maxId: number }

    let vdPart = ''
    if (virtualDirectoryId !== undefined) {
      const vdf = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM virtual_directory_files WHERE virtual_directory_id = ?'
        )
        .get(virtualDirectoryId) as { cnt: number }
      vdPart = `|${vdf.cnt}`
    }

    return `${f.cnt}:${f.maxId}:${f.maxMod}|${wf.cnt}:${wf.maxId}:${wf.ignCnt}:${wf.anaCnt}|${ft.cnt}|${ftr.cnt}:${ftr.maxUpd}|${tp.cnt}:${tp.maxId}${vdPart}`
  } catch (err) {
    // 极简测试库可能缺少部分表，降级为跳过缓存而不影响正常查询
    logger.debug(
      LogCategory.VIRTUAL_DIRECTORY,
      '[TagTreeQuery] 计算维度树指纹失败，跳过结果缓存:',
      err
    )
    return null
  }
}

function getCachedDimensionGroups(
  dbOwner: object,
  cacheKey: string,
  fingerprint: string | null,
  omniReady: boolean
): DimensionGroupsResponse | null {
  if (!fingerprint) return null
  const cacheMap = dimensionGroupsCacheByDb.get(dbOwner)
  if (!cacheMap) return null
  const entry = cacheMap.get(cacheKey)
  if (!entry) return null

  const isExpired = Date.now() - entry.cachedAt >= DIMENSION_GROUPS_CACHE_TTL_MS
  if (isExpired || entry.fingerprint !== fingerprint || entry.omniReady !== omniReady) {
    cacheMap.delete(cacheKey)
    return null
  }

  // LRU：命中后移到队尾
  cacheMap.delete(cacheKey)
  cacheMap.set(cacheKey, entry)
  return entry.response
}

function setCachedDimensionGroups(
  dbOwner: object,
  cacheKey: string,
  entry: DimensionGroupsCacheEntry
): void {
  let cacheMap = dimensionGroupsCacheByDb.get(dbOwner)
  if (!cacheMap) {
    cacheMap = new Map()
    dimensionGroupsCacheByDb.set(dbOwner, cacheMap)
  }
  if (cacheMap.has(cacheKey)) {
    cacheMap.delete(cacheKey)
  } else if (cacheMap.size >= DIMENSION_GROUPS_CACHE_MAX_ENTRIES) {
    const oldestKey = cacheMap.keys().next().value
    if (oldestKey !== undefined) cacheMap.delete(oldestKey)
  }
  cacheMap.set(cacheKey, entry)
}

export const tagTreeQueryDimensionTreeMixin = {
  ...tagTreeQueryOmniFastpathMixin,
  ...tagTreeQueryPanClusteringMixin,
  ...tagTreeQueryPanDomainSubsetMixin,

  invalidateDimensionGroupsCache(): void {
    const dedupOwner = ((this as any).db as object) || (this as object)
    dimensionGroupsCacheByDb.get(dedupOwner)?.clear()
    invalidateWorkspaceTermDfCache(dedupOwner)
    if ((this as any)._panClusterChildrenMap instanceof Map) {
      ;(this as any)._panClusterChildrenMap.clear()
    }
    if ((this as any)._panClusterOwnedKeysByRoot instanceof Map) {
      ;(this as any)._panClusterOwnedKeysByRoot.clear()
    }
    omniClient.clearTaxonomyTreeCache()
  },

  async getDimensionGroups(
    options?: GetDimensionGroupsOptions | string,
    language?: string
  ): Promise<DimensionGroupsResponse> {
    const startTime = performance.now()
    const opts: GetDimensionGroupsOptions =
      typeof options === 'string' ? { workspaceDirectoryPath: options, language } : options || {}

    const dedupOwner = ((this as any).db as object) || (this as object)
    const db = (this as any).db
    const forceRefresh = Boolean((opts as any).forceRefresh || (opts as any).refresh)
    const locale = opts.language || language || 'zh-CN'
    const showMissing = resolveShowMissingFiles()
    const { scopeKey, scope } = buildDimensionTreeScopeKey(db, opts, showMissing, locale)
    const allowSnapshot = opts.allowStaleSnapshot !== false && canUsePersistentSnapshot(opts)

    if (!(opts as any)._isIdleWarmup) {
      markUserTriggeredDimensionGroups()
    }

    const dedupKey = JSON.stringify({
      w: opts.workspaceDirectoryPath || '',
      wid: scope.workspaceId ?? opts.workspaceId ?? null,
      vid: opts.virtualDirectoryId ?? null,
      lang: locale,
      miss: showMissing,
      ext: Boolean(opts.excludeExtensionDimension),
      empty: Boolean(opts.removeEmptyTags),
      preset: Boolean(opts.includeAllPresetTags),
      um: opts.unionMode || 'intersection',
      st: (opts.selectedTags || []).map(t => `${t.dimensionId ?? ''}:${t.tagValue || ''}`).sort()
    })

    const beforeFingerprint = computeDimensionTreeFingerprint(db, opts.virtualDirectoryId)
    const beforeOmniReady = opts.includeAllPresetTags ? false : isOmniCurrentlyReady()
    const beforeTreeRev = getCurrentDimensionTreeRev(db)

    if (forceRefresh) {
      this.invalidateDimensionGroupsCache()
    } else {
      const cached = getCachedDimensionGroups(
        dedupOwner,
        dedupKey,
        beforeFingerprint,
        beforeOmniReady
      )
      if (cached) {
        return {
          ...cached,
          performance: {
            dbQueryTime: 0,
            totalTime: Math.round((performance.now() - startTime) * 100) / 100
          }
        }
      }

      // Slice 3（P2 持久化 SWR 快照冷启动 < 16ms 秒开，0ms 等 Omni）
      if (allowSnapshot) {
        const snapshot = await readDimensionTreeSnapshot(db, scopeKey)
        if (snapshot) {
          // Unified Topology Hydration：冷启动命中持久化 SWR 快照时，原地将聚簇/本体吸附有向边水合进 _panClusterChildrenMap
          if ((this as any)._panClusterChildrenMap instanceof Map) {
            const edges =
              snapshot.payload.panClusterEdges ??
              extractPanClusterEdgesFromGroups(snapshot.payload.groups)
            mergePanClusterEdgesIntoMap((this as any)._panClusterChildrenMap, edges)
          }
          const isStale = snapshot.treeRev < beforeTreeRev
          const snapResponse: DimensionGroupsResponse = {
            groups: snapshot.payload.groups,
            pathCountMap: snapshot.payload.pathCountMap,
            analyzedFilesCount: snapshot.payload.analyzedFilesCount,
            scopeKey,
            fromSnapshot: true,
            sourceQuality: 'omni_full',
            isRevalidating: isStale,
            treeRev: snapshot.treeRev,
            performance: {
              dbQueryTime: 0,
              totalTime: Math.round((performance.now() - startTime) * 100) / 100
            }
          }
          if (isStale) {
            let bgSet = inFlightBackgroundJobsByDb.get(dedupOwner)
            if (!bgSet) {
              bgSet = new Set()
              inFlightBackgroundJobsByDb.set(dedupOwner, bgSet)
            }
            const revalidateKey = `revalidate::${scopeKey}`
            if (!bgSet.has(revalidateKey)) {
              bgSet.add(revalidateKey)
              setImmediate(async () => {
                try {
                  // 使用不含 pan_cluster_snapshots 的纯业务基线签名防自锁，同时拦截并发外部业务写
                  const revBeforeReval = getCurrentDimensionTreeRev(db)
                  const freshBizBefore = computeBusinessDataBaseline(db)
                  const freshRes = await this.executeGetDimensionGroups(
                    { ...opts, allowStaleSnapshot: false, deferPanClustering: false },
                    locale
                  )
                  const freshBizAfter = computeBusinessDataBaseline(db)
                  const finalTreeRev = getCurrentDimensionTreeRev(db)
                  const bizUnchanged =
                    freshBizBefore === null ||
                    freshBizAfter === null ||
                    freshBizBefore === freshBizAfter
                  if (Array.isArray(freshRes.groups)) {
                    const effectiveRev = bizUnchanged ? finalTreeRev : revBeforeReval
                    if (freshRes.sourceQuality === 'omni_full' && !freshRes.isRevalidating) {
                      // 仅新鲜 omni_full 允许落盘快照与全量 UI 广播：
                      // - 业务基线未变时写入 finalTreeRev 收敛为稳态快照；
                      // - 批量分析进行中（bizUnchanged=false）以 revBeforeReval 推进快照，既刷新最新已分析文件又不误标未来版本号为最新
                      const wroteSnapshot = await writeDimensionTreeSnapshotAsync(db, {
                        scopeKey,
                        workspaceId: scope.workspaceId,
                        treeRev: effectiveRev,
                        sourceQuality: 'omni_full',
                        payload: {
                          groups: freshRes.groups,
                          pathCountMap: freshRes.pathCountMap,
                          analyzedFilesCount: freshRes.analyzedFilesCount,
                          panClusterEdges: serializePanClusterEdges(
                            (this as any)._panClusterChildrenMap
                          )
                        }
                      })
                      if (wroteSnapshot) {
                        broadcastDimensionGroupsPatch({
                          scopeKey,
                          treeRev: effectiveRev,
                          patchMode: 'full',
                          sourceQuality: 'omni_full',
                          groups: freshRes.groups,
                          pathCountMap: freshRes.pathCountMap,
                          analyzedFilesCount: freshRes.analyzedFilesCount
                        })
                      }
                    } else if (freshRes.sourceQuality === 'omni_full' && freshRes.isRevalidating) {
                      // 命中过期缓存降级（_fromStaleCache）时跳过落盘，严禁用旧树推进快照版本号导致新分析文件被吞掉
                      logger.warn(
                        LogCategory.VIRTUAL_DIRECTORY,
                        `[TagTreeQuery] SWR 后台重建命中过期缓存降级，跳过快照落盘以待下次追平 (scopeKey=${scopeKey})`
                      )
                    } else {
                      // 严禁将 sqlite_fallback 扁平降级树广播覆盖前端已展示的 omni_full 完整快照树
                      logger.warn(
                        LogCategory.VIRTUAL_DIRECTORY,
                        `[TagTreeQuery] SWR 后台重建退化为 ${freshRes.sourceQuality ?? 'sqlite_fallback'}，保留前端当前 omni_full 树不覆盖 (scopeKey=${scopeKey})`
                      )
                    }
                  }
                } catch (revalErr) {
                  logger.warn(
                    LogCategory.VIRTUAL_DIRECTORY,
                    '[TagTreeQuery] 持久化快照后台静默重建失败:',
                    revalErr
                  )
                } finally {
                  bgSet?.delete(revalidateKey)
                }
              })
            }
          }
          return snapResponse
        }
      }
    }

    let inFlightMap = inFlightDimensionGroupsByDb.get(dedupOwner)
    if (!inFlightMap) {
      inFlightMap = new Map()
      inFlightDimensionGroupsByDb.set(dedupOwner, inFlightMap)
    }

    if (!forceRefresh) {
      const existing = inFlightMap.get(dedupKey)
      if (existing) {
        return await existing
      }
    }

    const promise = (async () => {
      // 仅在内存缓存与持久化 SWR 快照均未命中、进入实时构建路径时才采集业务数据基线（保障热路径 0 次全表聚合）
      const beforeBusinessSig = computeBusinessDataBaseline(db)
      const res = await this.executeGetDimensionGroups(opts, language)
      const afterFingerprint = computeDimensionTreeFingerprint(db, opts.virtualDirectoryId)
      const afterOmniReady = opts.includeAllPresetTags ? false : isOmniCurrentlyReady()
      const afterTreeRev = getCurrentDimensionTreeRev(db)
      // 仅当请求执行期间 DB 指纹与 Omni 就绪态均未变化且非待追平降级态时才写入内存缓存，防止并发写或过期降级树污染
      if (
        afterFingerprint &&
        beforeFingerprint === afterFingerprint &&
        beforeOmniReady === afterOmniReady &&
        !res.isRevalidating &&
        Array.isArray(res?.groups)
      ) {
        setCachedDimensionGroups(dedupOwner, dedupKey, {
          response: res,
          fingerprint: afterFingerprint,
          omniReady: afterOmniReady,
          cachedAt: Date.now()
        })
      }
      // 持久化 SWR 快照落盘门禁：仅 omni_full + 非延迟 Stage 2 允许异步落盘；
      // 若批量分析期间业务基线推进（bizUnchanged=false），以保守版本号 beforeTreeRev 落盘，
      // 既让新分析文件立即进入持久化快照，又保留下次打开时的 isStale=true 后台追平能力。
      const afterBusinessSig = computeBusinessDataBaseline(db)
      const bizUnchanged =
        beforeBusinessSig === null ||
        afterBusinessSig === null ||
        beforeBusinessSig === afterBusinessSig
      if (
        allowSnapshot &&
        res.sourceQuality === 'omni_full' &&
        !res.isRevalidating &&
        Array.isArray(res?.groups)
      ) {
        void writeDimensionTreeSnapshotAsync(db, {
          scopeKey,
          workspaceId: scope.workspaceId,
          treeRev: bizUnchanged ? afterTreeRev : beforeTreeRev,
          sourceQuality: 'omni_full',
          payload: {
            groups: res.groups,
            pathCountMap: res.pathCountMap,
            analyzedFilesCount: res.analyzedFilesCount,
            panClusterEdges: serializePanClusterEdges((this as any)._panClusterChildrenMap)
          }
        })
      }
      return res
    })().finally(() => {
      // 若已被 forceRefresh 覆盖为更新的 Promise，不得误删新 Promise
      if (inFlightMap?.get(dedupKey) === promise) {
        inFlightMap.delete(dedupKey)
      }
    })
    inFlightMap.set(dedupKey, promise)
    return await promise
  },

  async executeGetDimensionGroups(
    options?: GetDimensionGroupsOptions | string,
    language?: string
  ): Promise<DimensionGroupsResponse> {
    const startTime = performance.now()
    let dbQueryTime = 0

    const opts: GetDimensionGroupsOptions =
      typeof options === 'string' ? { workspaceDirectoryPath: options, language } : options || {}

    const {
      workspaceDirectoryPath,
      excludeExtensionDimension = false,
      removeEmptyTags = false,
      selectedTags = [],
      unionMode = 'intersection',
      includeAllPresetTags = false
    } = opts

    // includeAllPresetTags 的契约是「回填全部受控预置维度与标签，含文件计数为 0 的标签」，
    // 目前仅由下方 SQLite CTE 主路径的第 8 步（本地权威配置词表回填）实现。
    // Omni 快速通道的 buildResponseFromOmniTree 只回传当前作用域内已命中的树节点，
    // 不带预置词表，若在此提前返回，批量标签 / 维度管理页的 0 计数标签会整体消失。
    // 故此类请求统一落回主路径，严禁为了性能绕过全量预置标签补全。
    const useOmniFastPath =
      !includeAllPresetTags &&
      opts.virtualDirectoryId === undefined &&
      (!selectedTags || selectedTags.length === 0) &&
      typeof omniService?.isReady === 'function' &&
      omniService.isReady()

    const showMissingForFastPath = resolveShowMissingFiles()
    const effectiveScope = resolveEffectiveWorkspaceScope(this.db, opts)

    let omniFastPathAttemptedAndFailed = false
    if (useOmniFastPath) {
      try {
        const dbPath = (this.db as any).name || (this.db as any).filename
        const treeRes = await omniClient.getTaxonomyTree(
          opts.language || language || 'zh-CN',
          undefined,
          dbPath,
          {
            workspaceId: effectiveScope.workspaceId ?? opts.workspaceId,
            directoryPrefix: effectiveScope.effectiveSubDirectoryPath,
            showMissing: showMissingForFastPath
          }
        )
        if (treeRes?.rootNodes && treeRes.rootNodes.length > 0) {
          const isStaleFallback = Boolean(treeRes._fromStaleCache)
          const fastRes = await this.buildResponseFromOmniTree(
            treeRes.rootNodes,
            treeRes.totalNodes,
            {
              ...opts,
              workspaceId: effectiveScope.workspaceId ?? opts.workspaceId,
              // 过期缓存降级时关闭 Stage 2 后台聚类落盘，防止旧树借 Stage 2 写入持久化快照
              ...(isStaleFallback ? { deferPanClustering: false } : {})
            },
            opts.language || language || 'zh-CN',
            startTime
          )
          if (isStaleFallback) {
            return { ...fastRes, isRevalidating: true }
          }
          return fastRes
        }
        omniFastPathAttemptedAndFailed = true
      } catch (err) {
        omniFastPathAttemptedAndFailed = true
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] Omni 快速通道失败，平滑降级至 SQLite CTE:',
          err
        )
      }
    }

    try {
      const locale = opts.language || language || 'zh-CN'
      // 多语言别名已落库分表，展示名直接查 DB，无需内存总线 TaxonomyAliasCache
      // 如需确保当前语言分表存在，可在此调用 normalizeSupportedLocale(locale)

      // 构建本地父→子邻接图（同步，无 HTTP；Omni 边在获取 treeRes 后追加）
      this.ensureLocalChildrenMap()

      let showMissing = true
      try {
        showMissing =
          ConfigOrchestrator.getInstance().getValue<boolean>('SHOW_MISSING_FILES') ?? true
      } catch (err) {
        // 配置中心未就绪属可容忍降级：按默认值显示缺失文件
        logger.debug(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] 读取 SHOW_MISSING_FILES 失败，按默认 true 处理:',
          err
        )
      }

      // 1. 获取所有维度根节点（本地动态标签：expanded/user；受控根节点来自 Omni 树）
      // PRD-0060 v2.2/v2.3：原 `json_extract(meta,'$.isDimension')=1` 与 `source='dimension'`
      // 两个条件已废除 ——「用户自定义维度」功能在代码中不存在（无创建入口 / 无写入者），
      // 且 `file_tags_private.source` CHECK 已收紧为 ('expanded','user')。维度根判据只剩「无父」。
      const dbStart = performance.now()
      let dimensionRoots = this.db
        .prepare(
          `
          SELECT code, name, file_groups, meta
          FROM file_tags_private
          WHERE parent_codes = '[]' OR parent_codes IS NULL
          ORDER BY code ASC
        `
        )
        .all() as Array<{
        code: string
        name: string
        file_groups: string | null
        meta: string
      }>
      dbQueryTime += performance.now() - dbStart

      // 方案 A 让渡点 1：维度根节点查询后，让事件循环处理 IPC，防连续重查询堵死 API
      await this.yieldToEventLoop()

      if (excludeExtensionDimension) {
        dimensionRoots = dimensionRoots.filter(d => {
          return !/扩展名|Extension/i.test(d.name) && !/扩展名|Extension/i.test(d.code)
        })
      }

      // 2. 获取所有标签节点（#625：透出 code/parent_codes/meta 供前端纯树形状态机消费）
      // 原 `isDimension IS NULL OR = 0` 过滤条件已废除（该标志位无写入者，条件恒真）。
      const tagRows = this.db
        .prepare(
          `
          SELECT code, name, parent_codes, file_groups, meta
          FROM file_tags_private
          ORDER BY code ASC
        `
        )
        .all() as Array<{
        code: string
        name: string
        parent_codes: string
        file_groups: string | null
        meta: string
      }>

      // 方案 A 让渡点 2：标签全量查询（最重之一）后让渡
      await this.yieldToEventLoop()

      // 3. 构建当前工作区/选区内的有效文件指纹集（与 tag-tree-query-filter 及 analyzedFilesCount 100% 同源口径）
      const scopeWhereObj = buildWorkspaceFilesScopeWhere(this.db, opts, showMissing)
      const baseWhere = `WHERE ${scopeWhereObj.whereSql}`
      const baseParams: any[] = [...scopeWhereObj.params]
      const joinVirtualDir = scopeWhereObj.joinSql

      // 如果有 selectedTags，筛选出在当前标签过滤下仍有效的文件指纹
      let filteredFingerprintsSql = `
        SELECT DISTINCT wf.file_fingerprint
        FROM workspace_files wf
        ${joinVirtualDir}
        ${baseWhere}
      `
      const filteredFingerprintsParams = [...baseParams]

      if (selectedTags.length > 0) {
        // 与 buildFilterQuery 共用同一排他性穿透子句构造器（单一事实源，保障 AC-4 徽标/列表口径一致）
        if (unionMode === 'union') {
          const clauses: string[] = []
          for (const st of selectedTags) {
            const clause = this.buildTagFilterSubClause(st, filteredFingerprintsParams)
            if (clause) clauses.push(clause)
          }
          if (clauses.length > 0) {
            filteredFingerprintsSql += `
              AND ${this.buildUnionFingerprintsCondition(clauses)}
            `
          }
        } else {
          // intersection
          for (const st of selectedTags) {
            const clause = this.buildTagFilterSubClause(st, filteredFingerprintsParams)
            if (clause) {
              filteredFingerprintsSql += `
                AND wf.file_fingerprint IN (
                  SELECT ftr.file_fingerprint
                  FROM file_tag_relations ftr
                  WHERE ${clause}
                )
              `
            }
          }
        }
      }

      // 4. 高性能单向流递归 CTE (Spec §3.1.3: 有界深度熔断与内存聚合，占位符严格同源)
      try {
        this.db.pragma('temp_store = MEMORY')
        this.db.pragma('cache_size = -65536')
      } catch {}

      const countStartTime = performance.now()

      // A. 聚合前缀路径计数 (直出 pathCountMap，中间行永不入 Node.js 内存)
      const prefixCountSql = `
        WITH RECURSIVE
        target_pairs AS (
          SELECT DISTINCT wf.id AS file_id, tp.code_path
          FROM workspace_files wf
          JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
          JOIN tag_paths tp ON tp.path_id = ftr.path_id
          WHERE wf.file_fingerprint IN (${filteredFingerprintsSql})
            AND tp.code_path IS NOT NULL
            AND tp.code_path LIKE '/%'
        ),
        split_prefixes(file_id, prefix_code_path, rest_path, curr_depth) AS (
          SELECT
            file_id,
            '/' || substr(code_path, 2, instr(substr(code_path, 2) || '/', '/') - 1) AS prefix_code_path,
            CASE
              WHEN instr(substr(code_path, 2), '/') > 0
              THEN substr(code_path, instr(substr(code_path, 2), '/') + 2)
              ELSE ''
            END AS rest_path,
            1 AS curr_depth
          FROM target_pairs

          UNION ALL

          SELECT
            file_id,
            prefix_code_path || '/' || substr(rest_path, 1, instr(rest_path || '/', '/') - 1),
            CASE
              WHEN instr(rest_path, '/') > 0
              THEN substr(rest_path, instr(rest_path, '/') + 1)
              ELSE ''
            END,
            curr_depth + 1
          FROM split_prefixes
          WHERE rest_path != ''
            AND rest_path IS NOT NULL
            AND curr_depth < 12
        )
        SELECT prefix_code_path, COUNT(DISTINCT file_id) AS file_count
        FROM split_prefixes
        GROUP BY prefix_code_path
      `
      const prefixRows = this.db
        .prepare(prefixCountSql)
        .all(...filteredFingerprintsParams) as Array<{
        prefix_code_path: string
        file_count: number
      }>

      // 方案 A 让渡点 3：递归 CTE 前缀计数（最重的树聚合查询）后让渡
      await this.yieldToEventLoop()

      // B. 聚合标签本身命中计数
      const tagCountSql = `
        SELECT ftr.tag_code, COUNT(DISTINCT wf.id) AS file_count
        FROM file_tag_relations ftr
        JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
        WHERE ftr.file_fingerprint IN (${filteredFingerprintsSql})
        GROUP BY ftr.tag_code
      `
      const tagCountRows = this.db
        .prepare(tagCountSql)
        .all(...filteredFingerprintsParams) as Array<{
        tag_code: string
        file_count: number
      }>

      // 方案 A 让渡点 4：标签命中计数查询后让渡
      await this.yieldToEventLoop()

      // C. 聚合 tag::via_parent 命中计数
      const tagParentCountSql = `
        SELECT ftr.tag_code, ftr.via_parent_code, COUNT(DISTINCT wf.id) AS file_count
        FROM file_tag_relations ftr
        JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
        WHERE ftr.file_fingerprint IN (${filteredFingerprintsSql})
          AND ftr.via_parent_code IS NOT NULL
        GROUP BY ftr.tag_code, ftr.via_parent_code
      `
      const tagParentRows = this.db
        .prepare(tagParentCountSql)
        .all(...filteredFingerprintsParams) as Array<{
        tag_code: string
        via_parent_code: string
        file_count: number
      }>

      // 方案 A 让渡点 5：tag::via_parent 计数查询后让渡
      await this.yieldToEventLoop()

      // D. 提取去重后的标签物化路径对照 (几十到几百行，轻量传输)
      const tagChainsSql = `
        SELECT DISTINCT ftr.tag_code, tp.code_path
        FROM file_tag_relations ftr
        JOIN tag_paths tp ON tp.path_id = ftr.path_id
        WHERE ftr.file_fingerprint IN (${filteredFingerprintsSql})
          AND tp.code_path IS NOT NULL
          AND tp.code_path != ''
      `
      const chainRows = this.db.prepare(tagChainsSql).all(...filteredFingerprintsParams) as Array<{
        tag_code: string
        code_path: string
      }>

      // E. 提取标签与文件指纹多对多映射（供给聚类父节点唯一文件去重计算及媒体领域裁决）
      const tagFilesSql = `
        SELECT DISTINCT ftr.tag_code, ftr.file_fingerprint
        FROM file_tag_relations ftr
        JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
        WHERE ftr.file_fingerprint IN (${filteredFingerprintsSql})
      `
      const tagFileRows = this.db.prepare(tagFilesSql).all(...filteredFingerprintsParams) as Array<{
        tag_code: string
        file_fingerprint: string
      }>

      dbQueryTime += performance.now() - countStartTime

      const tagCountMap = new Map<string, number>()
      const tagParentCountMap = new Map<string, number>()
      const tagFilesMap = new Map<string, Set<string>>()
      const tagChainsMap = new Map<string, Array<{ name_path: string; code_path: string }>>()
      const pathCountMap: Record<string, number> = {}

      for (const r of tagFileRows) {
        let set = tagFilesMap.get(r.tag_code)
        if (!set) {
          set = new Set<string>()
          tagFilesMap.set(r.tag_code, set)
        }
        set.add(r.file_fingerprint)
      }

      for (const r of prefixRows) {
        const norm = normalizeCodePath(r.prefix_code_path)
        if (norm) {
          pathCountMap[norm] = r.file_count
        }
      }

      for (const r of tagCountRows) {
        tagCountMap.set(r.tag_code, r.file_count)
      }

      for (const r of tagParentRows) {
        tagParentCountMap.set(`${r.tag_code}::${r.via_parent_code}`, r.file_count)
      }

      for (const r of chainRows) {
        if (!tagChainsMap.has(r.tag_code)) {
          tagChainsMap.set(r.tag_code, [])
        }
        tagChainsMap.get(r.tag_code)!.push({
          // name_path 由下方 aliasResolver 按 code_path 拆段实时译名回填（模型 B 无物化列）
          name_path: '',
          code_path: r.code_path || ''
        })
      }
      const hasPathIndex = Object.keys(pathCountMap).length > 0

      // 5. 按照维度归类本地动态标签并组织树形结构
      const groups: DimensionGroup[] = []
      const seenDimCodes = new Set<string>()
      const assignedCodes = new Set<string>()
      // 本地统一配置管理器权威维度表（code/id -> 规范 id + metadata.flag）：
      // 前置到批量别名解析之前，确保所有根维度、权威维度（如「作者」「文件用途」）以及
      // includeAllPresetTags 下的受控预置标签均纳入 tag_aliases 统一反查，严禁回退中文名。
      const authorityDimsData = this.resolveAuthorityDimensions()
      const authorityDimByCode = authorityDimsData.byCode
      const authorityDimById = authorityDimsData.byId
      const allAuthorityDims = authorityDimsData.all

      // 别名解析（Fix-06）：收集本次请求全部标签与权威维度 code 后一次性批量解析展示名，
      // 消除逐节点 await 的 N+1；locale 在本请求作用域只读一次（与本方法开头的 locale 同源）。
      // 解析失败属可容忍降级（回退 file_tags.name / code），记 warn 暴露缺陷。
      const aliasMap: Record<string, string> = {}
      const aliasCodes = new Set<string>()
      for (const root of dimensionRoots) aliasCodes.add(root.code)
      for (const t of tagRows) aliasCodes.add(t.code)
      aliasCodes.add(CONTENT_TAGS_CODE)
      for (const rootCode of Object.keys(ROOT_DIMENSION_META)) aliasCodes.add(rootCode)
      if (allAuthorityDims) {
        for (const ad of allAuthorityDims) {
          if (ad?.code) aliasCodes.add(ad.code)
          if (includeAllPresetTags && Array.isArray(ad?.tags)) {
            for (const presetTag of ad.tags) {
              if (typeof presetTag !== 'string') continue
              const trimmed = presetTag.trim()
              if (trimmed && isControlledConcept(trimmed)) {
                aliasCodes.add(concept(trimmed))
              }
            }
          }
        }
      }
      if (aliasCodes.size > 0) {
        try {
          const { databaseService } = await import('@runtime/database/database-service')
          Object.assign(
            aliasMap,
            databaseService.resolveTagDisplayNames(Array.from(aliasCodes), locale, this.db)
          )
        } catch (err) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[TagTreeQuery] 批量标签展示名解析失败，回退 file_tags.name:',
            err
          )
        }
      }
      const isZhLocale = (locale || 'zh-CN').toLowerCase().startsWith('zh')
      const aliasResolver = (code: string, fallbackName?: string): string => {
        const resolved = aliasMap[code]
        if (resolved && resolved !== code) return resolved
        // 非中文环境下，Omni 受控树已按目标 locale 反查好译名并通过 fallbackName 传入；
        // 仅在中文环境或无可用 fallbackName 时才回退到中文规范名，严禁在非中文环境下用中文覆盖外文译名。
        if (!isZhLocale && fallbackName && fallbackName !== code) {
          return fallbackName
        }
        if (isControlledTagCode(code)) {
          const canonical = getCanonicalConceptName(code)
          if (canonical) return canonical
        }
        return fallbackName || code
      }

      // 【模型 B】name_path 物化列已删除：按 code_path 段序经既有 aliasResolver 实时译名回填，
      // 保持 tagChainsMap 下游消费接口（L778/820/1058/1431-1453/1511/1669/1880 的 name_path 字段）零变化。
      for (const chains of tagChainsMap.values()) {
        for (const chain of chains) {
          if (!chain.name_path && chain.code_path) {
            const segments = chain.code_path.split('/').filter(Boolean)
            chain.name_path =
              segments.length > 0
                ? '/' + segments.map(segment => aliasResolver(segment)).join('/')
                : ''
          }
        }
      }

      // 建立动态子标签映射：parentCode -> Array<{ code, name, meta, count }>
      const dynamicTagsByParent = new Map<
        string,
        Array<{
          code: string
          name: string
          meta: any
          parentCodes?: string[]
          count: number
        }>
      >()

      for (const t of tagRows) {
        const count = tagCountMap.get(t.code) || 0
        const resolvedName = aliasResolver(t.code, t.name)
        const fps = tagFilesMap.get(t.code)
        if (fps) {
          if (t.name && !tagFilesMap.has(t.name)) {
            tagFilesMap.set(t.name, fps)
          }
          if (resolvedName && !tagFilesMap.has(resolvedName)) {
            tagFilesMap.set(resolvedName, fps)
          }
        }
        let parents: string[] = []
        try {
          parents = JSON.parse(t.parent_codes || '[]')
        } catch {
          parents = []
        }
        // parent_codes 为空数组或仅含 CONTENT_TAGS_CODE 的标签，若本身为受控标签，自愈为真实受控父维度
        let effectiveParents = parents.filter(p => p && p !== CONTENT_TAGS_CODE)
        if (effectiveParents.length === 0) {
          const directParentDim = getParentDimensionCodeOfTag(t.code)
          if (directParentDim && directParentDim !== CONTENT_TAGS_CODE) {
            effectiveParents = [directParentDim]
          } else {
            effectiveParents = [CONTENT_TAGS_CODE]
          }
        }
        for (const p of effectiveParents) {
          if (!dynamicTagsByParent.has(p)) {
            dynamicTagsByParent.set(p, [])
          }
          let parsedMeta = {}
          try {
            parsedMeta = JSON.parse(t.meta || '{}')
          } catch {}
          dynamicTagsByParent.get(p)!.push({
            code: t.code,
            name: resolvedName,
            meta: parsedMeta,
            parentCodes: effectiveParents,
            count
          })
        }
      }

      for (const root of dimensionRoots) {
        const dimCode = root.code
        seenDimCodes.add(dimCode)
        let dimMeta: DimensionMetadata = {}
        try {
          dimMeta = JSON.parse(root.meta || '{}')
        } catch (err) {
          // meta 脏数据属可容忍降级：按空元数据处理
          logger.debug(
            LogCategory.VIRTUAL_DIRECTORY,
            `[TagTreeQuery] 解析维度根节点 meta 失败（${root.code}），按空对象处理:`,
            err
          )
        }

        // 匹配该维度下的直属子标签
        const directChildren = tagRows.filter(t => {
          let parentCodes: string[] = []
          try {
            parentCodes = JSON.parse(t.parent_codes || '[]')
          } catch (err) {
            // parent_codes 脏数据属可容忍降级：视为无父，仅按 code 前缀匹配归属
            logger.debug(
              LogCategory.VIRTUAL_DIRECTORY,
              `[TagTreeQuery] 解析 parent_codes 失败（${t.code}），按空数组处理:`,
              err
            )
          }
          return parentCodes.includes(dimCode) || t.code.startsWith(`${dimCode}.`)
        })

        const dimensionTags: DimensionTag[] = []

        // 提取数值型 ID 用于向前兼容并优先采用受控权威规范 ID（如作者为 4，内容标签为 28）
        const numIdMatch = dimCode.match(/^dim\.(\d+)$/)
        const authority =
          authorityDimByCode.get(dimCode) ||
          (ROOT_DIMENSION_META[dimCode]?.id !== undefined
            ? authorityDimById.get(ROOT_DIMENSION_META[dimCode].id)
            : undefined)
        const canonicalId =
          authority?.id ??
          ROOT_DIMENSION_META[dimCode]?.id ??
          (numIdMatch ? parseInt(numIdMatch[1], 10) : groups.length + 1)
        const dimFlag = authority?.flag

        for (const child of directChildren) {
          // #625：解析子标签的 meta 与 parent_codes，透出给前端纯树形状态机
          let childMeta: DimensionMetadata = {}
          try {
            childMeta = JSON.parse(child.meta || '{}')
          } catch (err) {
            // meta 脏数据属可容忍降级：按空元数据处理
            logger.debug(
              LogCategory.VIRTUAL_DIRECTORY,
              `[TagTreeQuery] 解析子标签 meta 失败（${child.code}），按空对象处理:`,
              err
            )
          }
          let childParentCodes: string[] = []
          try {
            childParentCodes = JSON.parse(child.parent_codes || '[]')
          } catch (err) {
            // parent_codes 脏数据属可容忍降级：回退当前维度根作为父级
            logger.debug(
              LogCategory.VIRTUAL_DIRECTORY,
              `[TagTreeQuery] 解析子标签 parent_codes 失败（${child.code}），回退当前维度根:`,
              err
            )
          }
          const immediateParentCode = childParentCodes[0] || dimCode

          // 汇总该标签自身及后代标签的代码（优先匹配当前父级上下文）
          const familyCodes = this.getDescendantTagCodes(child.code)
          let aggregatedCount = 0
          for (const fc of familyCodes) {
            // 优先检查精确父级绑定的计数
            const parentSpecific = tagParentCountMap.get(`${fc}::${immediateParentCode}`)
            if (parentSpecific !== undefined) {
              aggregatedCount += parentSpecific
            } else {
              aggregatedCount += tagCountMap.get(fc) || 0
            }
          }

          if (removeEmptyTags && !includeAllPresetTags && aggregatedCount === 0) {
            continue
          }

          const branchPrefix = `/${dimCode}/${child.code}`
          const matchedChain = tagChainsMap
            .get(child.code)
            ?.find(c => c.code_path.startsWith(`/${dimCode}/`))
          const childCodePath = matchedChain?.code_path || branchPrefix
          const childNamePath =
            matchedChain?.name_path ||
            `/${aliasResolver(root.code, root.name)}/${aliasResolver(child.code, child.name)}`

          let childCount = aggregatedCount
          const normChildPath = normalizeCodePath(childCodePath)
          if (normChildPath && pathCountMap[normChildPath] !== undefined) {
            childCount = pathCountMap[normChildPath]
          } else if (hasPathIndex) {
            childCount = 0
          }

          if (removeEmptyTags && !includeAllPresetTags && childCount === 0) {
            continue
          }

          assignedCodes.add(child.code)
          dimensionTags.push({
            dimensionId: canonicalId,
            dimensionCode: dimCode,
            dimensionName: aliasResolver(root.code, root.name),
            tagValue: aliasResolver(child.code, child.name),
            fileCount: childCount,
            level: 1,
            code: child.code,
            codePath: childCodePath,
            namePath: childNamePath,
            viaParentCode: childParentCodes[0] || dimCode,
            parentCodes: childParentCodes,
            isMultiSelect: childMeta?.isMultiSelect === true
          })
        }

        // 递归收集该维度下直属子标签的深层动态后代
        const collectDynInDim = (parentCodeKey: string, curLevel: number) => {
          const children = dynamicTagsByParent.get(parentCodeKey) || []
          for (const sub of children) {
            if (dimensionTags.some(t => t.code === sub.code || t.tagValue === sub.name)) continue
            const branchPrefix = `/${dimCode}/${parentCodeKey}/${sub.code}`
            const matchedChain = tagChainsMap
              .get(sub.code)
              ?.find(c => c.code_path.startsWith(`/${dimCode}/`))
            const subCodePath = matchedChain?.code_path || branchPrefix
            const subNamePath =
              matchedChain?.name_path || `/${aliasResolver(root.code, root.name)}/${sub.name}`

            let subCount = sub.count
            const normSubPath = normalizeCodePath(subCodePath)
            if (normSubPath && pathCountMap[normSubPath] !== undefined) {
              subCount = pathCountMap[normSubPath]
            } else if (hasPathIndex) {
              subCount = 0
            }

            if (removeEmptyTags && !includeAllPresetTags && subCount === 0) {
              continue
            }

            assignedCodes.add(sub.code)
            dimensionTags.push({
              dimensionId: canonicalId,
              dimensionCode: dimCode,
              dimensionName: aliasResolver(root.code, root.name),
              tagValue: sub.name,
              fileCount: subCount,
              level: curLevel,
              code: sub.code,
              codePath: subCodePath,
              namePath: subNamePath,
              viaParentCode: parentCodeKey,
              parentCodes: (sub as any).parentCodes || (parentCodeKey ? [parentCodeKey] : []),
              isMultiSelect: sub.meta?.isMultiSelect === true
            })
            collectDynInDim(sub.code, curLevel + 1)
          }
        }
        for (const child of directChildren) {
          collectDynInDim(child.code, 2)
        }

        // 对于根级，如果其下没有子标签，则根级数据不应输出，也不应展示
        if (dimensionTags.length === 0) {
          continue
        }

        // 多选策略唯一权威源 = 本地配置管理器（dimFlag，来自 dimension-policies.json）；
        // DB 维度根 meta 仅在无权威策略时兜底，严禁用 || 合并。
        // 历史事故：database-adapter 写根 meta 时硬编码 isMultiSelect:true，旧逻辑 `dimMeta || dimFlag`
        // 会让硬编码恒短路权威策略 ⇒ 全部维度在前端恒多选、单选互斥永不生效。
        const flagMultiSelect = dimFlag?.isMultiSelect
        const metaMultiSelect = dimMeta?.isMultiSelect
        const resolvedMultiSelect =
          typeof flagMultiSelect === 'boolean'
            ? flagMultiSelect
            : typeof metaMultiSelect === 'boolean'
              ? metaMultiSelect
              : false
        const mergedDimMeta = {
          ...(dimMeta || {}),
          isMultiSelect: resolvedMultiSelect,
          ...(dimFlag ? { flag: dimFlag } : {})
        }

        groups.push({
          id: canonicalId,
          name: aliasResolver(root.code, root.name),
          level: 1,
          tags: dimensionTags,
          code: dimCode,
          isMultiSelect: resolvedMultiSelect,
          metadata: { ...mergedDimMeta },
          meta: { ...mergedDimMeta }
        })
      }

      // 6~7. 合并 Omni 受控分类树（builtin / omw）并执行内容标签多级拓扑汇聚
      const { finalGroups, treeRes } = await mergeOmniTaxonomyAndContentTags({
        db: this.db,
        buildOmniEdgesFromTree: nodes => this.buildOmniEdgesFromTree(nodes),
        opts,
        locale,
        workspaceDirectoryPath,
        effectiveWorkspaceId: effectiveScope.workspaceId ?? opts.workspaceId,
        effectiveDirectoryPrefix: effectiveScope.effectiveSubDirectoryPath,
        showMissing: showMissingForFastPath,
        skipOmniTreeFetch: omniFastPathAttemptedAndFailed,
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
      })

      // 8. 当 includeAllPresetTags 为 true 时，回填全部受控预置维度与标签
      backfillAllPresetTags({
        finalGroups,
        allAuthorityDims,
        locale,
        includeAllPresetTags,
        excludeExtensionDimension,
        aliasMap,
        aliasResolver
      })

      // 泛维度轴标签智能聚类层级化（作者、地理位置、内容标签等泛维度）：
      // includeAllPresetTags === true 为批量标签/维度管理等平铺展示场景，不消费虚拟聚类父节点，
      // 跳过聚类可避免主进程大规模同步计算与 Omni 请求超时。
      if (!includeAllPresetTags) {
        await this.clusterPanDimensionTags(finalGroups, pathCountMap, tagFilesMap, opts)
      }

      // 同步将所有维度组（含受控树、动态扩展标签与内容标签组）内的多级父子关系注入邻接图，
      // 确保点击任意父标签时右侧 FileList 均能递归穿透展开
      if (this._omniChildrenMap) {
        const codeToName = new Map<string, string>()
        for (const g of finalGroups) {
          for (const t of g.tags || []) {
            if (t.code && t.tagValue) codeToName.set(t.code, t.tagValue)
          }
        }
        for (const g of finalGroups) {
          const rootGroupCode = getGroupRootCode(g)
          for (const t of g.tags || []) {
            if (!t.code) continue
            const parentKeysSet = new Set<string>()

            if (
              t.viaParentCode &&
              t.viaParentCode !== t.code &&
              t.viaParentCode !== rootGroupCode
            ) {
              parentKeysSet.add(t.viaParentCode)
              const pName = codeToName.get(t.viaParentCode)
              if (pName) parentKeysSet.add(pName)
            }

            if (Array.isArray(t.parentCodes)) {
              for (const pc of t.parentCodes) {
                if (pc && pc !== t.code && pc !== rootGroupCode) {
                  parentKeysSet.add(pc)
                  const pName = codeToName.get(pc)
                  if (pName) parentKeysSet.add(pName)
                }
              }
            }

            const segs = t.codePath ? t.codePath.split('/').filter(Boolean) : []
            if (segs.length > 2) {
              const pSeg = segs[segs.length - 2]
              if (pSeg && pSeg !== t.code && pSeg !== rootGroupCode) {
                parentKeysSet.add(pSeg)
                const pName = codeToName.get(pSeg)
                if (pName) parentKeysSet.add(pName)
              }
            }

            for (const pk of parentKeysSet) {
              // 泛维度聚类虚拟节点（.cluster_）边由独立 _panClusterChildrenMap 维护，不污染 60s TTL 的 _omniChildrenMap
              if (pk.includes('.cluster_')) continue
              if (!this._omniChildrenMap.has(pk)) {
                this._omniChildrenMap.set(pk, new Set())
              }
              this._omniChildrenMap.get(pk)!.add(t.code)
              if (t.tagValue) this._omniChildrenMap.get(pk)!.add(t.tagValue)
            }
          }
        }
      }

      // 铁闸门禁：严格执行「维度名不能作为标签，维度名只用于区块名，只有其下的标签才能作为用户的可选择标签」铁律
      // 1. 维度名本身绝对不能作为其自身区块下的标签（如作者卡片不能有作者标签、安全等级卡片不能有安全等级标签）
      // 2. 顶层元分类根名（如文件类型、文件用途）与受控子维度名不能混入「内容标签」动态池（动态标签与维度名撞名属污染）
      //
      // 【跨域撞名豁免（2026-10-18 修复 depth=6 只显示 2 层回归）】
      // 受控分类树（file_type 等 Omni 组）的中间层节点名与其它域的受控维度名合法撞名
      // （如 file_type 树的「语言细分」「图片细分」「水印程度」「背景」「画幅」既是树上节点又是受控子维度名，
      //  code 完全不同）。历史实现把全部维度名收进单一 bannedDimensionNames 后跨组全局过滤，
      //  误杀树上 32 个中间层节点 ⇒ viaParentCode 链断裂 ⇒ 前端 nestGroupTags 重建塌缩 ⇒ 树只剩 2 层。
      //  修复：组自身名维持逐组封禁（铁律 1）；全局名单仅对「内容标签」动态池生效（铁律 2 的真实靶子），
      //  受控树组（source=omni/builtin 的树形组）豁免跨域名单，保住 viaParentCode 链完整性。
      const globalBannedNames = new Set<string>()
      for (const [code, meta] of Object.entries(ROOT_DIMENSION_META)) {
        if (meta.name) globalBannedNames.add(meta.name.trim())
        globalBannedNames.add(aliasResolver(code, meta.name).trim())
      }
      if (allAuthorityDims) {
        for (const ad of allAuthorityDims) {
          if (ad.name) globalBannedNames.add(ad.name.trim())
          if (ad.code) globalBannedNames.add(aliasResolver(ad.code, ad.name || ad.code).trim())
        }
      }
      for (const g of finalGroups) {
        if (g.name) globalBannedNames.add(g.name.trim())
      }

      for (const g of finalGroups) {
        if (Array.isArray(g.tags)) {
          const groupNameTrimmed = g.name.trim()
          g.tags = g.tags.filter(t => {
            const val = t.tagValue?.trim()
            if (!val) return false
            // 维度名本身不能作为其下的标签（铁律 1：组自身名逐组封禁，对所有来源生效）
            if (val === groupNameTrimmed) return false
            // 顶层根名/受控维度名不得混入动态标签池（铁律 2）。
            // 豁免仅限 Omni 受控树来源节点（meta.fromControlledTree）：受控树中间层节点名
            // 与其它域受控维度名合法撞名（code 完全不同），跨组封禁会误杀树节点断链。
            // 动态扩展/预设补全/本地孤儿标签一律不豁免，维持全局封禁（防脏数据污染）。
            const fromControlledTree = (t as any)?.meta?.fromControlledTree === true
            if (!fromControlledTree && globalBannedNames.has(val)) return false
            return true
          })
        }
      }

      // 保证 6 大根维度按官方标准顺序优先排列，并过滤 tags 为空的组
      finalGroups.sort((a, b) => {
        // builtin.content_tags 恒定垫底（无条件，优先于 order 档，与前端比较层口径统一）
        const isTailA = a.code === CONTENT_TAGS_CODE
        const isTailB = b.code === CONTENT_TAGS_CODE
        if (isTailA !== isTailB) return isTailA ? 1 : -1
        const orderA = a.order !== undefined && a.order > 0 ? a.order : 999999
        const orderB = b.order !== undefined && b.order > 0 ? b.order : 999999
        return orderA - orderB
      })
      // 判断是否属于敏感内容层级（敏感内容及下属所有细分、色情分级、内容分级等）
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

      const validGroups = finalGroups.filter(g => {
        // 敏感内容维度的所有层级及标签隐蔽门禁：除非同维度的标签有一个及以上文件计数，否则全量隐藏不展示
        if (isSensitiveDimension(g)) {
          const hasFileHit = Array.isArray(g.tags) && g.tags.some(t => (t.fileCount || 0) > 0)
          if (!hasFileHit) return false
        }

        if (g.tags && g.tags.length > 0) return true
        // 当 includeAllPresetTags 为 true 时，泛维度即使 tags 为空也必须输出
        const isPan =
          (typeof g.metadata === 'object' && g.metadata !== null
            ? (g.metadata as any).flag?.isPanDimension
            : false) === true || (g.metadata as any)?.isPanDimension === true
        if (includeAllPresetTags && isPan) return true
        return false
      })

      const { scopeKey } = buildDimensionTreeScopeKey(this.db, opts, showMissing, locale)
      const analyzedFilesCount = queryAnalyzedFilesCountScoped(this.db, opts, showMissing)
      const omniMerged = Boolean(
        typeof omniService?.isReady === 'function' &&
        omniService.isReady() &&
        treeRes?.rootNodes &&
        treeRes.rootNodes.length > 0
      )
      return {
        groups: validGroups,
        pathCountMap,
        scopeKey,
        analyzedFilesCount,
        fromSnapshot: false,
        sourceQuality: omniMerged ? 'omni_full' : 'sqlite_fallback',
        isRevalidating: Boolean(treeRes?._fromStaleCache),
        treeRev: getCurrentDimensionTreeRev(this.db),
        performance: {
          dbQueryTime: Math.round(dbQueryTime * 100) / 100,
          totalTime: Math.round((performance.now() - startTime) * 100) / 100
        }
      }
    } catch (error) {
      logger.error(LogCategory.VIRTUAL_DIRECTORY, '[TagTreeQuery] 获取维度组失败:', error)
      return { groups: [] }
    }
  }
} as ThisType<TagTreeQuery>
