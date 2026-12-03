/**
 * TagTreeQuery · 维度组聚合查询器（partial-class 混入）
 *
 * 拆分自原 TagTreeQuery.ts（只搬不改，逐字节保真）。承载职责：
 * 1. 维度组导航树聚合（getDimensionGroups：SQLite Recursive CTE 下推 + Omni 受控树合并 +
 *    内容标签多级层级链推导 + 预置词表回填）——本方法为单一内聚职责块，内部闭包共享大量
 *    局部状态，强行再拆会改逻辑，故整方法保留；
 * 2. Omni 快速通道响应装配（buildResponseFromOmniTree）；
 * 3. 本地统一配置管理器（ConfigDbManager）受控维度权威表读取（resolveAuthorityDimensions*）。
 *
 * 运行时经 Object.assign(TagTreeQuery.prototype, tagTreeQueryDimensionTreeMixin) 挂回主类；
 * 类型通过 TagTreeQueryDimensionTree 接口并入 TagTreeQuery，外部导入路径与调用签名零变化。
 */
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
  normalizeForCache,
  getCanonicalConceptName,
  CANONICAL_NAMES,
  SENTINEL_NAMES,
  concept,
  resolveSubdimensionRoot,
  classifyDimensionMutexScope,
  getParentDimensionCodeOfTag,
  ROOT_DIMENSION_META,
  isControlledConcept,
  CONTROLLED_CODE_TO_CANONICAL_NAME,
  resolveMediaDomainFromFile,
  resolveMediaDomainFromCategory,
  type MediaDomain
} from '@firefly/shared'
import path from 'path'
import { DeterministicCodeGenerator } from '@firefly/core-engine'
import type { OmniClusterDocument } from '../../system/omni-service/types'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { ConfigDbManager } from '../../config/config-db-manager'
import { omniClient } from '../../../services/omni-client'
import type { OmniTaxonomyNode } from '../../../services/omni-client'
import {
  applyUserClusterOverrides,
  buildStableClusterId,
  computeNormalizedCentroid,
  computeOntologyPrototypeEmbedding,
  cosineSimilarityDense,
  loadPanClusterSnapshots,
  loadUserClusterOverrides,
  normalizeClusterPath,
  resolvePanClusterSnapshotProfileKey,
  savePanClusterSnapshots,
  saveTagEmbeddings,
  shouldTriggerFullRecluster,
  tryIncrementalCentroidAbsorb
} from './pan-cluster-persistence'
import { omniService } from '../../system/omni-service'
import {
  CONTENT_TAGS_CODE,
  CONTENT_TAGS_TAIL_ORDER,
  ROOT_DIMENSION_CODES,
  deriveTagMultiSelect
} from './tag-tree-query-shared'
import { escapeLikePrefixWindows, normalizeCodePath } from './tag-tree-query-path-utils'
import {
  applyPersistedPanSnapshotsReadOnly,
  broadcastDimensionGroupsPatch,
  buildDimensionTreeScopeKey,
  buildWorkspaceFilesScopeWhere,
  canUsePersistentSnapshot,
  computeBusinessDataBaseline,
  getCurrentDimensionTreeRev,
  queryAnalyzedFilesCountScoped,
  readDimensionTreeSnapshot,
  resolveActiveEmbeddingProfileKey,
  resolveEffectiveWorkspaceScope,
  resolveShowMissingFiles,
  writeDimensionTreeSnapshotAsync
} from './dimension-tree-snapshot-helper'
import type { TagTreeQuery } from './TagTreeQuery'

/** 后台单飞 Stage 2 泛维度聚类与 SWR 过期重建任务表（按 DB 实例 + scopeKey 去重） */
const inFlightBackgroundJobsByDb = new WeakMap<object, Set<string>>()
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

/**
 * 获取维度组的标准根代码（消除 dim.{id} 伪受控码构造）
 */
function getGroupRootCode(g: DimensionGroup): string {
  if (g.code && g.code.trim()) return g.code.trim()
  const id = Number(g.id)
  if (id === 4) return concept('作者')
  if (id === 16) return concept('地理位置')
  if (id === 28) return concept('内容标签')
  const entry = Object.entries(ROOT_DIMENSION_META).find(([_, meta]) => meta.id === id)
  if (entry) return entry[0]
  return `group_${g.id}`
}

/**
 * 判断指定维度组是否为泛维度轴（作者、地理位置、内容标签或带有 isPanDimension 标志）
 */
function isPanDimensionGroup(g: DimensionGroup): boolean {
  if (!g) return false
  const id = Number(g.id)
  const authorCode = concept('作者')
  const geoCode = concept('地理位置')
  const contentCode = concept('内容标签')

  // 1. 三个泛维度轴：作者 (id: 4), 地理位置 (id: 16), 内容标签 (id: 28)
  if (id === 4 || id === 16 || id === 28) return true

  const code = g.code || ''
  if (
    code === authorCode ||
    code === geoCode ||
    code === 'hownet.000000010078.n' ||
    code === CONTENT_TAGS_CODE ||
    code === contentCode
  ) {
    return true
  }

  const name = g.name || ''
  if (name === '作者' || name === '地理位置' || name === '内容标签') {
    return true
  }

  // 2. 任何 metadata/meta 带有 isPanDimension 标记的组（支持对象或 JSON 字符串）
  const parseMeta = (meta: any): any => {
    if (!meta) return null
    if (typeof meta === 'object') return meta
    if (typeof meta === 'string') {
      try {
        return JSON.parse(meta)
      } catch {
        return null
      }
    }
    return null
  }

  const metadataObj = parseMeta(g.metadata)
  const metaObj = parseMeta(g.meta)

  if (metadataObj?.flag?.isPanDimension === true || metadataObj?.isPanDimension === true) {
    return true
  }
  if (metaObj?.flag?.isPanDimension === true || metaObj?.isPanDimension === true) {
    return true
  }
  if ((g as any).isPanDimension === true) {
    return true
  }

  return false
}

/**
 * 判断指定的父级编码/名称是否指向泛维度根自身
 */
function isRootDimensionCodeOrName(g: DimensionGroup, viaParentCode?: string | null): boolean {
  if (!viaParentCode || !viaParentCode.trim()) return true
  const p = viaParentCode.trim()
  const rootCode = getGroupRootCode(g)
  if (p === g.code || p === rootCode || p === g.name) return true

  const id = Number(g.id)
  const authorCode = concept('作者')
  if (id === 4 || g.code === authorCode || g.name === '作者') {
    if (p === authorCode || p === '作者') {
      return true
    }
  }

  const geoCode = concept('地理位置')
  if (
    id === 16 ||
    g.code === geoCode ||
    g.code === 'hownet.000000010078.n' ||
    g.name === '地理位置'
  ) {
    if (p === geoCode || p === 'hownet.000000010078.n' || p === '地理位置') {
      return true
    }
  }

  const contentCode = concept('内容标签')
  if (
    id === 28 ||
    g.code === CONTENT_TAGS_CODE ||
    g.code === contentCode ||
    g.name === '内容标签'
  ) {
    if (
      p === CONTENT_TAGS_CODE ||
      p === contentCode ||
      p === '内容标签' ||
      p === CANONICAL_NAMES.CONTENT_TAGS
    ) {
      return true
    }
  }

  return false
}

/** 泛维度聚类纯不可变计划节点（严禁缓存任何可变 DimensionTag 对象引用，根治并发二次变异与重复渲染） */
interface PanClusterPlanCluster {
  clusterId?: string
  folderName: string
  /** 多级聚类路径（长度 1..=2，缺省兼容回退 [folderName]） */
  path?: string[]
  conceptCode?: string
  namingTier?: 'ontology' | 'sememe' | 'medoid' | 'consensus'
  isMedoidFallback?: boolean
  centroidEmbedding?: number[]
  isPinned?: boolean
  isUserRenamed?: boolean
  fingerprints: string[]
}

interface PanClusterCacheEntry {
  clusters: PanClusterPlanCluster[]
  timestamp: number
  /** 本次缓存是否已由 Omni 端侧引擎成功评估（即使合法返回 0 簇也置 true，阻断空簇缓存击穿死循环） */
  omniAttempted: boolean
  /** 是否由 Omni 产出有效簇 */
  isFromOmni?: boolean
  /** 最近一次 Omni 聚类超时/失败时间戳，冷却期内不再穿透缓存重打 Omni */
  omniAttemptFailedAt?: number
}

const GEMMA_MRL_DIMS = new Set([256, 512, 768])

/** Phase 2：单标签传入文件共现视图的最大采样指纹数 */
const MAX_TAG_COOCCURRENCE_FINGERPRINTS = 20

/**
 * Phase 2：从本地主库 `tag_embeddings` 防御性批量读取标签文本向量缓存
 * - 按 200 分块避免触发 SQLite 变量上限；
 * - 若表尚未创建（如轻量测试内存库）或格式不匹配，安全降级返回空 Map 不阻塞聚类链路。
 */
function loadCachedTagEmbeddings(
  db: any,
  tagKeys: string[],
  embeddingProfile: string,
  embeddingDim: number
): Map<string, number[]> {
  const result = new Map<string, number[]>()
  if (!db || typeof db.prepare !== 'function' || tagKeys.length === 0 || embeddingDim <= 0) {
    return result
  }
  const uniqueKeys = Array.from(new Set(tagKeys.filter(k => Boolean(k && k.trim()))))
  if (uniqueKeys.length === 0) return result

  const CHUNK_SIZE = 200
  try {
    for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT tag_key, vector_blob FROM tag_embeddings WHERE embedding_profile = ? AND embedding_dim = ? AND tag_key IN (${placeholders})`
        )
        .all(embeddingProfile, embeddingDim, ...chunk) as Array<{
        tag_key: string
        vector_blob: Buffer | Uint8Array | null
      }>
      for (const row of rows) {
        const blob = row.vector_blob
        if (!blob || blob.byteLength !== embeddingDim * 4) continue
        const view = new Float32Array(blob.buffer, blob.byteOffset, embeddingDim)
        const vec = new Array<number>(embeddingDim)
        let valid = true
        for (let d = 0; d < embeddingDim; d++) {
          const val = view[d]
          if (!Number.isFinite(val)) {
            valid = false
            break
          }
          vec[d] = val
        }
        if (valid) {
          result.set(row.tag_key, vec)
        }
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[TagTreeQuery] 读取 tag_embeddings 本地缓存失败（降级跳过缓存）:',
      err
    )
  }
  return result
}

/** 复用 ConfigOrchestrator 解析当前激活的向量档位与目标维度 */
function resolveActiveEmbeddingProfileAndDim(): {
  embeddingProfile: 'classic_light' | 'gemma_unified'
  embeddingDim: number
} {
  try {
    const config = ConfigOrchestrator.getInstance()
    const configuredProfile = config.getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
    const isGemma = configuredProfile.includes('gemma')
    const embeddingProfile = isGemma ? 'gemma_unified' : 'classic_light'
    const configuredDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
    const embeddingDim = isGemma ? (GEMMA_MRL_DIMS.has(configuredDim) ? configuredDim : 512) : 384
    return { embeddingProfile, embeddingDim }
  } catch {
    return { embeddingProfile: 'classic_light', embeddingDim: 384 }
  }
}

/**
 * 泛维度标签聚类内存缓存（以维度根代码、媒体领域、向量档位与平铺标签身份集为键，剥离 fileCount 防单文件抖动重聚）
 */
const panDimensionClusterCache = new Map<string, PanClusterCacheEntry>()
const PAN_CLUSTER_CACHE_TTL_MS = 60_000
const PAN_CLUSTER_CACHE_MAX_ENTRIES = 200
const OMNI_CLUSTER_FALLBACK_COOLDOWN_MS = 120_000
const OMNI_CLUSTER_MAX_CONCURRENCY = 2

let omniClusterInFlightCount = 0
const omniClusterWaitQueue: Array<() => void> = []

/** 相同缓存键的在途聚类请求单飞复用表（仅共享纯不可变计划，各并发调用方独立装配自身 DimensionTag） */
const inFlightClusterDomainMap = new Map<string, Promise<PanClusterPlanCluster[]>>()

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

/** 真 LRU 写入泛维度聚类缓存（强制上限 PAN_CLUSTER_CACHE_MAX_ENTRIES，供主链路与 SWR 复用） */
function setPanClusterCacheEntry(cacheKey: string, entry: PanClusterCacheEntry): void {
  if (panDimensionClusterCache.has(cacheKey)) {
    panDimensionClusterCache.delete(cacheKey)
  } else if (panDimensionClusterCache.size >= PAN_CLUSTER_CACHE_MAX_ENTRIES) {
    const oldestKey = panDimensionClusterCache.keys().next().value
    if (oldestKey !== undefined) {
      panDimensionClusterCache.delete(oldestKey)
    }
  }
  panDimensionClusterCache.set(cacheKey, entry)
}

async function acquireOmniClusterSlot(): Promise<void> {
  if (omniClusterInFlightCount < OMNI_CLUSTER_MAX_CONCURRENCY) {
    omniClusterInFlightCount++
    return
  }
  await new Promise<void>(resolve => {
    omniClusterWaitQueue.push(resolve)
  })
  omniClusterInFlightCount++
}

function releaseOmniClusterSlot(): void {
  omniClusterInFlightCount = Math.max(0, omniClusterInFlightCount - 1)
  const next = omniClusterWaitQueue.shift()
  if (next) next()
}

/**
 * 确定性本地标签词根/频次聚类兜底算法
 * 当 Omni 端侧微服务未就绪、离线或单测沙箱环境下，按共享词根与主题词频聚类为层级分类：
 * - 中文/日韩连续片段沿用 2~6 字 N-gram 词根提取；
 * - 英文按完整词边界切分并采用 >=3 字符结构启发式过滤短词，严禁硬编码多语言停用词表。
 */
function fallbackClusterTags(
  tags: DimensionTag[],
  groupName: string
): Array<{ folderName: string; tags: DimensionTag[] }> {
  if (tags.length < 2) {
    return []
  }

  const substringCounts = new Map<string, number>()
  const tagsBySubstring = new Map<string, DimensionTag[]>()
  const displayNameByKey = new Map<string, string>()

  const recordToken = (key: string, display: string, tag: DimensionTag, seenInTag: Set<string>) => {
    if (seenInTag.has(key)) return
    seenInTag.add(key)
    substringCounts.set(key, (substringCounts.get(key) || 0) + 1)
    if (!tagsBySubstring.has(key)) tagsBySubstring.set(key, [])
    tagsBySubstring.get(key)!.push(tag)
    if (!displayNameByKey.has(key)) displayNameByKey.set(key, display)
  }

  for (const t of tags) {
    const val = t.tagValue?.trim()
    if (!val || val.length < 2) continue

    const seenGramsInTag = new Set<string>()

    // 1. 提取连续 CJK（中/日/韩）片段做 2~6 字 N-gram 词根提取
    const cjkSegments = val.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
    )
    if (cjkSegments) {
      for (const seg of cjkSegments) {
        if (seg.length < 2) continue
        for (let len = 2; len <= Math.min(seg.length, 6); len++) {
          for (let i = 0; i <= seg.length - len; i++) {
            const sub = seg.substring(i, i + len)
            if (sub.length < 2) continue
            recordToken(sub, sub, t, seenGramsInTag)
          }
        }
      }
    }

    // 2. 提取完整英文词边界 token（严禁在英文单词内部切片，结构启发式要求长度 >= 3）
    const latinWords = val.match(/[A-Za-z][A-Za-z0-9]*/g)
    if (latinWords) {
      for (const word of latinWords) {
        if (word.length < 3) continue
        const lower = word.toLowerCase()
        recordToken(`en:${lower}`, word, t, seenGramsInTag)
      }
    }
  }

  const groupNameTrimmed = groupName?.trim() || ''
  const groupNameLower = groupNameTrimmed.toLowerCase()
  const sentinelDisplayValues = new Set<string>(Object.values(SENTINEL_NAMES))
  const candidates: Array<{ key: string; display: string; count: number; score: number }> = []

  for (const [key, count] of substringCounts.entries()) {
    if (count >= 2) {
      const display = displayNameByKey.get(key) || key
      const displayLower = display.toLowerCase()
      if (
        groupNameTrimmed &&
        (display === groupNameTrimmed ||
          display.includes(groupNameTrimmed) ||
          groupNameTrimmed.includes(display) ||
          displayLower === groupNameLower)
      ) {
        continue
      }
      if (sentinelDisplayValues.has(display)) continue
      // 加权分数：出现频次 * 长度权重（长词根更具语义特定性）
      const score = count * (display.length >= 4 ? 2.0 : display.length >= 3 ? 1.5 : 1.0)
      candidates.push({ key, display, count, score })
    }
  }

  candidates.sort(
    (a, b) => b.score - a.score || b.count - a.count || b.display.length - a.display.length
  )

  const assigned = new Set<DimensionTag>()
  const clusters: Array<{ folderName: string; tags: DimensionTag[] }> = []

  for (const cand of candidates) {
    const matchingTags = (tagsBySubstring.get(cand.key) || []).filter(t => !assigned.has(t))
    if (matchingTags.length >= 2) {
      clusters.push({
        folderName: cand.display,
        tags: matchingTags
      })
      for (const t of matchingTags) {
        assigned.add(t)
      }
    }
  }

  return clusters
}

/**
 * 清理泛维度标签聚类缓存（供单元测试或工作区重载时重置状态）
 */
export function clearPanDimensionClusterCache(): void {
  panDimensionClusterCache.clear()
  inFlightClusterDomainMap.clear()
}

/**
 * 获取媒体领域的规范展示名（PRD-0058 不变量，使用单一事实源 CANONICAL_NAMES）
 */
export function getMediaDomainCanonicalName(domain: MediaDomain): string {
  switch (domain) {
    case 'audio':
      return CANONICAL_NAMES.MEDIA_AUDIO
    case 'document':
      return CANONICAL_NAMES.MEDIA_DOCUMENT
    case 'text':
      return CANONICAL_NAMES.MEDIA_TEXT
    case 'code':
      return CANONICAL_NAMES.MEDIA_CODE
    case 'image':
      return CANONICAL_NAMES.MEDIA_IMAGE
    case 'video':
      return CANONICAL_NAMES.MEDIA_VIDEO
    case 'ebook':
      return CANONICAL_NAMES.MEDIA_EBOOK
    case 'archive':
      return CANONICAL_NAMES.MEDIA_ARCHIVE
    case 'manga':
      return getCanonicalConceptName(concept('漫画')) || '漫画'
    case 'general':
    default:
      return ''
  }
}

/**
 * 批量解析标签关联的媒体领域（MediaDomain）
 *
 * 契约规范与优先级：
 * 1. 标签显式元数据 (tag.meta.mediaDomain / tag.meta.fileGroup / tag.meta.category) 优先；
 * 2. tagFilesMap 提供的关联文件集合：支持完整物理路径（带后缀名/跨端格式判定）、
 *    相对路径、文件名、无点扩展名或直接媒体分类名；执行多文件多数票裁决（Majority Vote），平局回退 general；
 * 3. SQLite 持久化数据库自动回填：若 tagFilesMap 为空且 db 可用，批量分块按领域聚合查询 file_tag_relations
 *    关联的 files.file_group / files.extension / workspace_files.path，执行多数票裁决，杜绝单标签海量文件饿死后续标签；
 * 4. 无法判定媒体领域时安全兜底为 'general'。
 */
export function batchResolveTagsMediaDomain(
  tags: DimensionTag[],
  tagFilesMap?: Map<string, Set<string>>,
  db?: any,
  opts?: GetDimensionGroupsOptions
): Map<string, MediaDomain> {
  const result = new Map<string, MediaDomain>()
  const tagsNeedingDb: DimensionTag[] = []

  for (const tag of tags) {
    const key = tag.code || tag.tagValue || ''
    if (!key) continue

    // 1. 显式 metadata 优先级最高（支持对象或 JSON 字符串）
    let meta = tag.meta as any
    if (typeof meta === 'string') {
      try {
        meta = JSON.parse(meta)
      } catch {
        meta = undefined
      }
    }
    let metadata = (tag as any).metadata
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata)
      } catch {
        metadata = undefined
      }
    }

    const explicitDomain = meta?.mediaDomain || metadata?.mediaDomain
    if (explicitDomain) {
      result.set(key, explicitDomain as MediaDomain)
      continue
    }

    const metaCategory =
      meta?.fileGroup || meta?.category || metadata?.fileGroup || metadata?.category
    if (metaCategory) {
      const d = resolveMediaDomainFromCategory(metaCategory)
      if (d !== 'general') {
        result.set(key, d)
        continue
      }
    }

    // 2. tagFilesMap 提供的关联文件多数票统计（同时支持 code 与 tagValue 键，支持路径与裸扩展名）
    const files = new Set<string>()
    if (tag.code && tagFilesMap?.has(tag.code)) {
      for (const f of tagFilesMap.get(tag.code)!) {
        if (f) files.add(f)
      }
    }
    if (tag.tagValue && tagFilesMap?.has(tag.tagValue)) {
      for (const f of tagFilesMap.get(tag.tagValue)!) {
        if (f) files.add(f)
      }
    }

    if (files.size > 0) {
      const counts = new Map<MediaDomain, number>()
      for (const f of files) {
        // 跳过十六进制内容指纹哈希，避免无意义的扩展名路径解析空跑，使其透传到 DB 作用域聚合查询
        if (/^[a-f0-9]{16,}$/i.test(f)) continue
        let d: MediaDomain = 'general'
        if (f.includes('/') || f.includes('\\') || f.includes('.')) {
          d = resolveMediaDomainFromFile(undefined, f)
        } else {
          d = resolveMediaDomainFromCategory(f)
          if (d === 'general') {
            d = resolveMediaDomainFromFile(undefined, `dummy.${f}`)
          }
        }
        if (d !== 'general') {
          counts.set(d, (counts.get(d) || 0) + 1)
        }
      }
      if (counts.size > 0) {
        let bestDomain: MediaDomain = 'general'
        let maxCount = 0
        let isTie = false
        for (const [dom, cnt] of counts.entries()) {
          if (cnt > maxCount) {
            maxCount = cnt
            bestDomain = dom
            isTie = false
          } else if (cnt === maxCount) {
            isTie = true
          }
        }
        result.set(key, !isTie && bestDomain !== 'general' ? bestDomain : 'general')
        continue
      }
    }

    // 3. 待查数据库回填（若无 code 且 tagValue 为受控概念，尝试补全 code 寻路）
    let tagCode = tag.code
    if (!tagCode && tag.tagValue && isControlledConcept(tag.tagValue)) {
      tagCode = concept(tag.tagValue)
    }

    if (tagCode && db && typeof db.prepare === 'function') {
      tagsNeedingDb.push({ ...tag, code: tagCode })
    } else {
      result.set(key, 'general')
    }
  }

  // 4. 批量分块聚合查询 SQLite 数据库（GROUP BY 消除笛卡尔积与单标签饿死，分块防 variables 超限）
  if (tagsNeedingDb.length > 0 && db && typeof db.prepare === 'function') {
    try {
      const CHUNK_SIZE = 200
      const countsByTag = new Map<string, Map<MediaDomain, number>>()

      for (let i = 0; i < tagsNeedingDb.length; i += CHUNK_SIZE) {
        const chunk = tagsNeedingDb.slice(i, i + CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(',')
        const codes = chunk.map(t => t.code!)
        let sql = `
          SELECT ftr.tag_code, f.file_group, f.extension, COUNT(DISTINCT ftr.file_fingerprint) AS cnt
          FROM file_tag_relations ftr
          JOIN files f ON f.file_fingerprint = ftr.file_fingerprint
        `
        const params: any[] = [...codes]
        // 当提供作用域约束时，联表 workspace_files（及 virtual_directory_files）严格收敛在当前作用域且统一过滤 is_analyzed/is_ignored/showMissing
        if (
          opts?.virtualDirectoryId !== undefined ||
          opts?.workspaceDirectoryPath ||
          (opts?.workspaceId !== undefined && opts?.workspaceId !== null)
        ) {
          const showMissing = resolveShowMissingFiles()
          const scopeSql = buildWorkspaceFilesScopeWhere(db, opts, showMissing)
          sql += `
            JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
            ${scopeSql.joinSql}
            WHERE ftr.tag_code IN (${placeholders})
              AND ${scopeSql.whereSql}
          `
          params.push(...scopeSql.params)
        } else {
          sql += `
            WHERE ftr.tag_code IN (${placeholders})
          `
        }
        sql += ` GROUP BY ftr.tag_code, f.file_group, f.extension`

        const rows = db.prepare(sql).all(...params) as Array<{
          tag_code: string
          file_group: string | null
          extension: string | null
          path?: string | null
          cnt?: number
        }>

        for (const row of rows) {
          if (!countsByTag.has(row.tag_code)) {
            countsByTag.set(row.tag_code, new Map())
          }
          const counts = countsByTag.get(row.tag_code)!
          let d: MediaDomain = 'general'
          if (row.path) {
            d = resolveMediaDomainFromFile(row.file_group, row.path)
          } else if (row.file_group) {
            d = resolveMediaDomainFromCategory(row.file_group)
            if (d === 'general' && row.extension) {
              d = resolveMediaDomainFromFile(
                undefined,
                `dummy${row.extension.startsWith('.') ? '' : '.'}${row.extension}`
              )
            }
          } else if (row.extension) {
            d = resolveMediaDomainFromFile(
              undefined,
              `dummy${row.extension.startsWith('.') ? '' : '.'}${row.extension}`
            )
          }
          if (d !== 'general') {
            const weight = typeof row.cnt === 'number' ? row.cnt : 1
            counts.set(d, (counts.get(d) || 0) + weight)
          }
        }
      }

      for (const tag of tagsNeedingDb) {
        const key = tag.code || tag.tagValue || ''
        const counts = countsByTag.get(tag.code!)
        if (counts && counts.size > 0) {
          let bestDomain: MediaDomain = 'general'
          let maxCount = 0
          let isTie = false
          for (const [dom, cnt] of counts.entries()) {
            if (cnt > maxCount) {
              maxCount = cnt
              bestDomain = dom
              isTie = false
            } else if (cnt === maxCount) {
              isTie = true
            }
          }
          result.set(key, !isTie && bestDomain !== 'general' ? bestDomain : 'general')
        } else {
          result.set(key, 'general')
        }
      }
    } catch (err) {
      logger.debug(
        LogCategory.VIRTUAL_DIRECTORY,
        '[TagTreeQuery] 批量解析标签媒体领域失败，兜底 general:',
        err
      )
      for (const tag of tagsNeedingDb) {
        const key = tag.code || tag.tagValue || ''
        if (!result.has(key)) result.set(key, 'general')
      }
    }
  }

  return result
}

export const tagTreeQueryDimensionTreeMixin = {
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

          tags.push({
            dimensionId: id,
            dimensionCode: root.code,
            dimensionName: root.name,
            tagValue: child.name,
            fileCount: count,
            level,
            code: child.code,
            codePath: currentCodePath,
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

      const { needsBackgroundRefresh } = applyPersistedPanSnapshotsReadOnly(
        this.db,
        panDimGroups,
        pathCountMap,
        wsKey,
        embProfile,
        getGroupRootCode,
        readOnlyScopeSql
      )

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
                  analyzedFilesCount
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

  invalidateDimensionGroupsCache(): void {
    const dedupOwner = ((this as any).db as object) || (this as object)
    dimensionGroupsCacheByDb.get(dedupOwner)?.clear()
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
                  if (
                    freshRes.sourceQuality === 'omni_full' &&
                    bizUnchanged &&
                    Array.isArray(freshRes.groups)
                  ) {
                    await writeDimensionTreeSnapshotAsync(db, {
                      scopeKey,
                      workspaceId: scope.workspaceId,
                      treeRev: finalTreeRev,
                      sourceQuality: 'omni_full',
                      payload: {
                        groups: freshRes.groups,
                        pathCountMap: freshRes.pathCountMap,
                        analyzedFilesCount: freshRes.analyzedFilesCount
                      }
                    })
                    broadcastDimensionGroupsPatch({
                      scopeKey,
                      treeRev: finalTreeRev,
                      patchMode: 'full',
                      groups: freshRes.groups,
                      pathCountMap: freshRes.pathCountMap,
                      analyzedFilesCount: freshRes.analyzedFilesCount
                    })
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
      // 仅当请求执行期间 DB 指纹与 Omni 就绪态均未变化时才写入内存缓存，防止并发写污染
      if (
        afterFingerprint &&
        beforeFingerprint === afterFingerprint &&
        beforeOmniReady === afterOmniReady &&
        Array.isArray(res?.groups)
      ) {
        setCachedDimensionGroups(dedupOwner, dedupKey, {
          response: res,
          fingerprint: afterFingerprint,
          omniReady: afterOmniReady,
          cachedAt: Date.now()
        })
      }
      // 持久化 SWR 快照落盘门禁：仅 omni_full + 非延迟 Stage 2 + 纯业务基线未变（排除 pan_cluster_snapshots 自锁）允许异步落盘
      const afterBusinessSig = computeBusinessDataBaseline(db)
      const bizUnchanged =
        beforeBusinessSig === null ||
        afterBusinessSig === null ||
        beforeBusinessSig === afterBusinessSig
      if (
        allowSnapshot &&
        res.sourceQuality === 'omni_full' &&
        !res.isRevalidating &&
        bizUnchanged &&
        Array.isArray(res?.groups)
      ) {
        void writeDimensionTreeSnapshotAsync(db, {
          scopeKey,
          workspaceId: scope.workspaceId,
          treeRev: afterTreeRev,
          sourceQuality: 'omni_full',
          payload: {
            groups: res.groups,
            pathCountMap: res.pathCountMap,
            analyzedFilesCount: res.analyzedFilesCount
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
          return await this.buildResponseFromOmniTree(
            treeRes.rootNodes,
            treeRes.totalNodes,
            {
              ...opts,
              workspaceId: effectiveScope.workspaceId ?? opts.workspaceId
            },
            opts.language || language || 'zh-CN',
            startTime
          )
        }
      } catch (err) {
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

      if ((opts as any).forceRefresh || (opts as any).refresh) {
        omniClient.clearTaxonomyTreeCache()
      }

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
      // 别名解析（Fix-06）：收集本次请求全部标签 code 后一次性批量解析展示名，
      // 消除逐节点 await 的 N+1；locale 在本请求作用域只读一次（与本方法开头的 locale 同源）。
      // 解析失败属可容忍降级（回退 file_tags.name / code），记 warn 暴露缺陷。
      const aliasMap: Record<string, string> = {}
      const aliasCodes = new Set<string>()
      for (const root of dimensionRoots) aliasCodes.add(root.code)
      for (const t of tagRows) aliasCodes.add(t.code)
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
      const aliasResolver = (code: string, fallbackName?: string): string => {
        const resolved = aliasMap[code]
        if (resolved && resolved !== code) return resolved
        if (code.startsWith('builtin.') || code.startsWith('omw.') || code.startsWith('hownet.')) {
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

      // 本地统一配置管理器权威维度表（code/id -> 规范 id + metadata.flag）：
      // omni 树自身不带策略元数据，前端的 flag 判定（isPanDimension / isFileTypeDimension …）
      // 必须由本地配置管理器按 code/id 补齐，严禁改向 Omni 索取。
      const authorityDimsData = this.resolveAuthorityDimensions()
      const authorityDimByCode = authorityDimsData.byCode
      const authorityDimById = authorityDimsData.byId
      const allAuthorityDims = authorityDimsData.all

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

      // 6. 合并 Omni 受控分类树（builtin / omw 不再入库主库，走 HTTP API 拉取树结构）
      const dbPath = (this.db as any).name
      let treeRes: Awaited<ReturnType<typeof omniClient.getTaxonomyTree>> | null = null
      try {
        treeRes = await omniClient.getTaxonomyTree(locale, undefined, dbPath, {
          workspaceId: opts.workspaceId,
          directoryPrefix: workspaceDirectoryPath
        })
      } catch (omniErr) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] omniClient.getTaxonomyTree 失败，降级使用本地预设维度:',
          omniErr
        )
      }
      // 将 Omni 受控树父→子边注入邻接图（复用本次 HTTP 结果，无需再次请求）
      if (treeRes?.rootNodes) {
        this.buildOmniEdgesFromTree(treeRes.rootNodes)
      }

      // 构建全量 Omni 受控多级节点（含别名/名称）到顶层 Root Code 的映射，支持深层标签精准归位
      const omniCodeToRootCodeMap = new Map<string, string>()
      if (treeRes?.rootNodes) {
        const mapOmniSubtree = (node: OmniTaxonomyNode, rootCode: string) => {
          if (node.code) omniCodeToRootCodeMap.set(node.code, rootCode)
          if (node.name) omniCodeToRootCodeMap.set(node.name, rootCode)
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
                  if (normOmniPath) {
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
                      parentCodes:
                        (dyn as any).parentCodes || (parentCodeKey ? [parentCodeKey] : []),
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
          const dimFlag =
            authDim?.flag || (authDim?.dim?.metadata?.flag as DimensionFlags | undefined)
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
            if (
              effectiveParent !== targetGroup.code &&
              !c.code_path.includes(`/${effectiveParent}/`)
            )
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
              resolveSubdimensionRoot(pCode) ||
              (ROOT_DIMENSION_CODES.has(pCode) ? pCode : undefined)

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
              const pNode = ensureContentNode(
                pCode,
                aliasResolver(pCode, pCode),
                CONTENT_TAGS_CODE,
                1
              )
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
      const aggregateContentSubtreeFiles = (
        key: string,
        visited = new Set<string>()
      ): Set<string> => {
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
        const contentChains = allChains.filter(c =>
          c.code_path.startsWith('/builtin.content_tags/')
        )
        const effectiveChains = contentChains.length > 0 ? contentChains : allChains
        const matchedChain = effectiveChains[0]
        const realCodePaths = Array.from(
          new Set(effectiveChains.map(c => c.code_path).filter(Boolean))
        )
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

      // 8. 当 includeAllPresetTags 为 true 时（批量标签、维度管理等视图），
      // 从本地权威配置管理器（ConfigDbManager）回填全部受控预置维度与标签（未命中文件时记为 0）
      if (includeAllPresetTags && allAuthorityDims && allAuthorityDims.length > 0) {
        const groupById = new Map<number, DimensionGroup>()
        const groupByCode = new Map<string, DimensionGroup>()

        for (const g of finalGroups) {
          if (typeof g.id === 'number') groupById.set(g.id, g)
          if (g.code) groupByCode.set(g.code, g)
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
            (dimCode
              ? (groupByCode.get(dimCode) as ExtendedDimensionGroup | undefined)
              : undefined) ||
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
              level:
                authDim.depth || authDim.level || (rootDimCode && rootDimCode !== dimCode ? 2 : 1),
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
            for (const t of targetGroup.tags) {
              if (t.tagValue) existingValues.add(t.tagValue.toLowerCase())
              if ((t as any).name) existingValues.add(String((t as any).name).toLowerCase())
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
                for (const [c, canon] of Object.entries(CONTROLLED_CODE_TO_CANONICAL_NAME)) {
                  if (canon.toLowerCase() === trimmed.toLowerCase()) {
                    tagCode = c
                    break
                  }
                }
                if (!tagCode) {
                  for (const [c, disp] of Object.entries(aliasMap)) {
                    if (disp.toLowerCase() === trimmed.toLowerCase()) {
                      tagCode = c
                      break
                    }
                  }
                }
                if (!tagCode) {
                  tagCode = DeterministicCodeGenerator.generate(trimmed, locale || 'zh-CN')
                }
              }
              const resolvedTagName = aliasResolver(tagCode, trimmed)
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
              existingValues.add(trimmed.toLowerCase())
            }

            // 2. 注意：受控子维度的预置标签仅保留在子维度自身，严禁平铺 push 到所属一级受控根维度中（避免文件用途等卡片混入处理状态、安全等级等子标签）
          }
        }
      }

      // 泛维度轴标签智能聚类层级化（作者、地理位置、内容标签等泛维度）
      await this.clusterPanDimensionTags(finalGroups, pathCountMap, tagFilesMap, opts)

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
        isRevalidating: false,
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
  },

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

    // Step 1：提取 user_cluster_overrides 全量锁定集（pin / move_member / split 释放成员 + rename / pin / split 命中簇）
    const wsKeyForOverrides =
      opts?.workspaceId !== undefined && opts?.workspaceId !== null
        ? String(opts.workspaceId)
        : undefined
    const groupOverrides = wsKeyForOverrides
      ? loadUserClusterOverrides((this as any).db, wsKeyForOverrides, rootGroupCodeForEdges)
      : []
    const lockedMemberKeys = new Set<string>()
    const lockedClusterIds = new Set<string>()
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
    }
    const isTagOverrideLocked = (t: DimensionTag): boolean =>
      Boolean((t.code && lockedMemberKeys.has(t.code)) || (t.tagValue && lockedMemberKeys.has(t.tagValue)))

    // Step 2：单次批量媒体域解析（合并 hierarchizedTags 与 unhierarchizedTags，杜绝 N+1 SQL）
    // + 构建纯单域（主域占比 >= 80%）既有本体父节点的只读缓存向量原型（零同步 batchEmbedText 推理增量）
    const allGroupTagsForDomain = [...hierarchizedTags, ...unhierarchizedTags]
    const tagDomainMap = batchResolveTagsMediaDomain(
      allGroupTagsForDomain,
      tagFilesMap,
      (this as any).db,
      opts
    )

    interface OntologyParentEntry {
      tag: DimensionTag
      domain: MediaDomain
      children: DimensionTag[]
      prototypeEmbedding?: number[]
    }
    const ontologyParentsByDomain = new Map<MediaDomain, OntologyParentEntry[]>()
    const ontologyParentByCode = new Map<string, OntologyParentEntry>()
    const hierarchizedTagByCode = new Map<string, DimensionTag>()
    for (const ht of hierarchizedTags) {
      if (ht.code) hierarchizedTagByCode.set(ht.code, ht)
    }

    const childrenByParentCode = new Map<string, DimensionTag[]>()
    for (const ht of hierarchizedTags) {
      const pCode = ht.viaParentCode
      if (pCode && !isRootDimensionCodeOrName(g, pCode) && pCode !== ht.code) {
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
      if (!ht.code || ht.code.includes('.cluster_') || isRootDimensionCodeOrName(g, ht.code)) {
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

    const { embeddingProfile: activeEmbProfile, embeddingDim: activeEmbDim } =
      resolveActiveEmbeddingProfileAndDim()
    if (candidateOntologyEntries.length > 0 && (this as any).db) {
      const ontoKeys: string[] = []
      for (const entry of candidateOntologyEntries) {
        if (entry.tag.code) ontoKeys.push(entry.tag.code)
        if (entry.tag.tagValue) ontoKeys.push(entry.tag.tagValue)
        for (const ch of entry.children) {
          if (ch.code) ontoKeys.push(ch.code)
          if (ch.tagValue) ontoKeys.push(ch.tagValue)
        }
      }
      const ontoEmbCache = loadCachedTagEmbeddings(
        (this as any).db,
        ontoKeys,
        activeEmbProfile,
        activeEmbDim
      )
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

    // Step 3：直连受控血缘快速归并（仅血缘直连，不做贪心向量吸附）+ 按媒体域拆分待聚类池
    const assignedMemberTags = new Set<DimensionTag>()
    const absorbedIntoOntologyMap = new Map<DimensionTag, DimensionTag[]>()
    const tagsByDomain = new Map<MediaDomain, DimensionTag[]>()

    const recordAbsorbedUnderOntology = (parentTag: DimensionTag, member: DimensionTag, domain: MediaDomain) => {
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
    const hasOntologyPrototypes = candidateOntologyEntries.length > 0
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
    interface ActiveLeafClusterTarget {
      domain: MediaDomain
      clusterNode: DimensionTag
      clusterCode: string
      clusterCodePath: string
      clusterNamePath: string
      memberLevel: number
      memberTags: DimensionTag[]
      centroidEmbedding?: number[]
      parentGroupNode?: DimensionTag
      parentGroupCode?: string
    }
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
                const { fileSet: l2FileSet, fileCount: l2FileCount } =
                  resolveMemberFileSetAndCount(item.memberTags)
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
                  clusterCode: l2Code,
                  clusterCodePath: l2CodePath,
                  clusterNamePath: l2NamePath,
                  memberLevel: 3,
                  memberTags: [...item.memberTags],
                  centroidEmbedding: item.cluster.centroidEmbedding,
                  parentGroupNode: ontoParent,
                  parentGroupCode: ontoParentCode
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
        const seenL2Names = new Set<string>()

        for (const item of bucket) {
          l1AllMembers.push(...item.memberTags)
          if (item.normPath.length >= 2) {
            let l2Name = item.normPath[1].trim() || item.cluster.folderName || l1DisplayName
            if (l2Name === l1DisplayName || existingTagValues.has(l2Name) || seenL2Names.has(l2Name)) {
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

    // Step 6：聚类后统一原型竞争吸附（同域本体原型 +0.03 权威偏置 vs 本轮新簇原始质心）
    const remainingForCompetition = unhierarchizedTags.filter(
      t => !assignedMemberTags.has(t) && !isTagOverrideLocked(t)
    )
    if (remainingForCompetition.length > 0 && (this as any).db) {
      const remKeys: string[] = []
      for (const u of remainingForCompetition) {
        if (u.code) remKeys.push(u.code)
        if (u.tagValue) remKeys.push(u.tagValue)
      }
      const remEmbCache = loadCachedTagEmbeddings(
        (this as any).db,
        remKeys,
        activeEmbProfile,
        activeEmbDim
      )
      const COMPETITION_MIN_SIM = 0.64
      const COMPETITION_HIGH_CONF = 0.74
      const COMPETITION_MARGIN = 0.03
      const ONTOLOGY_AUTHORITY_BIAS = 0.03

      for (const u of remainingForCompetition) {
        const uVec =
          (u.code ? remEmbCache.get(u.code) : undefined) ||
          (u.tagValue ? remEmbCache.get(u.tagValue) : undefined)
        if (!uVec || uVec.length === 0) continue

        const domain = (u.meta?.mediaDomain as MediaDomain) || tagDomainMap.get(u.code || u.tagValue || '') || 'general'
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
          if (target.memberTags.length >= 30) continue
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
              let list = absorbedIntoOntologyMap.get(target.parentGroupNode)
              if (!list) {
                list = []
                absorbedIntoOntologyMap.set(target.parentGroupNode, list)
              }
              list.push(u)
            }
          }
        }
      }
    }

    // 同步吸纳/归并目标本体父节点及其组内祖先链的 _panClusterChildrenMap 穿透边、物理去重 fileCount 与 pathCountMap
    const absorbedOntologyMemberTags: DimensionTag[] = []
    if (absorbedIntoOntologyMap.size > 0) {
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
        // 沿组内祖先链向上同步穿透边与受影响集合，保障点击 P 的上级祖先同样不漏召回、不虚算计数
        let cur: DimensionTag | undefined = ontoParent
        const walkVisited = new Set<string>()
        while (cur) {
          affectedOntologyAncestors.add(cur)
          const curCode = cur.code || cur.tagValue
          if (walkVisited.has(curCode)) break
          walkVisited.add(curCode)
          const upperCode = cur.viaParentCode
          if (upperCode && !isRootDimensionCodeOrName(g, upperCode) && hierarchizedTagByCode.has(upperCode)) {
            addPanEdge(upperCode, curCode)
            cur = hierarchizedTagByCode.get(upperCode)
          } else {
            break
          }
        }
      }

      // 自底向上（按 level 降序）重算每个受影响本体父节点及祖先的物理去重 fileCount 并同步覆写 pathCountMap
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
        // 若存在经由 _panClusterChildrenMap 穿透的更深层子孙（如 L2 归并成员或子本体吸纳成员），一并汇入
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
    }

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
  },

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

    const { embeddingProfile, embeddingDim } = resolveActiveEmbeddingProfileAndDim()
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

    // 0 路：内存指纹缓存（剥离 fileCount，仅依赖工作区、维度根代码、媒体领域、激活向量档位/维度与排序后的标签身份集合）
    // 当 Omni 已成功评估（omniAttempted: true）即使返回 0 簇也命中负缓存，不再穿透打 Omni；
    // 仅当之前处于离线/超时降级（!cached.omniAttempted）且 Omni 就绪且不在失败冷却期时才升级聚类质量
    const snapshotProfileKey = resolvePanClusterSnapshotProfileKey(embeddingProfile)
    const cacheKey = `${wsKey ?? 'default'}::${rootGroupCode}::domain_${domain}::${snapshotProfileKey}:${embeddingDim}::${domainTags.length}::${domainTags
      .map(t => `${t.code || t.tagValue || ''}`)
      .sort()
      .join(';')}`
    const now = Date.now()
    const cached = panDimensionClusterCache.get(cacheKey)
    const inFailureCooldown = Boolean(
      cached?.omniAttemptFailedAt &&
      now - cached.omniAttemptFailedAt < OMNI_CLUSTER_FALLBACK_COOLDOWN_MS
    )
    const shouldUpgradeFromFallback = Boolean(
      cached && !cached.omniAttempted && isOmniReady && !inFailureCooldown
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
        try {
          const dynamicTimeoutMs = Math.min(30000, Math.max(15000, missingTags.length * 300))
          const embedRes = await (omniService as any).batchEmbedText(
            missingTags.map(m => m.text),
            {
              profile: embeddingProfile,
              dim: embeddingDim,
              timeoutMs: dynamicTimeoutMs
            }
          )
          const vectors: number[][] | undefined = Array.isArray(embedRes)
            ? embedRes
            : Array.isArray(embedRes?.vectors)
              ? embedRes.vectors
              : Array.isArray(embedRes?.embeddings)
                ? embedRes.embeddings
                : undefined
          if (vectors && vectors.length === missingTags.length) {
            const toPersist: Array<{ tagKey: string; vector: number[] }> = []
            for (let i = 0; i < missingTags.length; i++) {
              const vec = vectors[i]
              if (Array.isArray(vec) && vec.length === embeddingDim) {
                cachedTagEmbeddings.set(missingTags[i].tagKey, vec)
                toPersist.push({ tagKey: missingTags[i].tagKey, vector: vec })
              }
            }
            if (toPersist.length > 0) {
              saveTagEmbeddings(this.db, toPersist, embeddingProfile, embeddingDim)
            }
          }
        } catch (err) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[TagTreeQuery] 批量生成并回写 tag_embeddings 失败 (${domain})，交由 Omni JIT 兜底:`,
            err
          )
        }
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

      return domainTags.map((tag, idx) => {
        const fp =
          tagToFingerprint.get(tag) ||
          tag.code ||
          `${g.code || g.id}__${domain}__${tag.tagValue || idx}`
        const cachedVec =
          (tag.code ? cachedTagEmbeddings.get(tag.code) : undefined) ||
          (tag.tagValue ? cachedTagEmbeddings.get(tag.tagValue) : undefined)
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
        // Slice 2：从受控标签 codePath + namePath 提取近→远本地化上位链（剔除根维度、叶自身与虚壳词），
        // 开放词（_ext.*）或无上位路径者保持 undefined（在 Omni 距离空间享受零惩罚平等聚拢）。
        const extractTagHypernymPaths = (t: DimensionTag): string[][] | undefined => {
          if (!t.code || t.code.startsWith('_ext.')) return undefined
          const cp = t.codePath || ''
          const np = t.namePath || ''
          if (!cp || !np) return undefined
          const codeSegs = cp.split('/').filter(Boolean)
          const nameSegs = np.split('/').filter(Boolean)
          if (codeSegs.length <= 2 || codeSegs.length !== nameSegs.length) return undefined
          const SHELL_NOUN_SET = new Set([
            'omw.00001740.n', // entity
            'omw.00001930.n', // physical_entity
            'omw.00002137.n', // abstraction
            'omw.00002684.n', // object
            'omw.00003553.n', // whole
            'omw.00021939.n', // artifact
            'builtin.category.abstract_entity'
          ])
          const chain: string[] = []
          for (let i = codeSegs.length - 2; i >= 0; i--) {
            const cSeg = codeSegs[i]
            const nSeg = nameSegs[i]?.trim()
            if (
              !cSeg ||
              !nSeg ||
              ROOT_DIMENSION_CODES.has(cSeg) ||
              cSeg === rootGroupCode ||
              cSeg.includes('.cluster_') ||
              SHELL_NOUN_SET.has(cSeg) ||
              /^(omw|hownet|builtin|_ext)\./.test(nSeg) ||
              nSeg === t.tagValue?.trim()
            ) {
              continue
            }
            if (!chain.includes(nSeg)) {
              chain.push(nSeg)
            }
          }
          return chain.length > 0 ? [chain] : undefined
        }
        const hypernymPaths = extractTagHypernymPaths(tag)
        return {
          fingerprint: fp,
          embedding: cachedVec ?? [],
          keywords: [tag.tagValue],
          embeddingText: tag.tagValue,
          preferEmbeddingText: !cachedVec,
          fileCategory: domain,
          ...(hypernymPaths ? { hypernymPaths } : {}),
          ...(sampledFps ? { fileFingerprints: sampledFps } : {}),
          ...(fileCentroidEmbedding ? { fileCentroidEmbedding } : {})
        }
      })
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

        // Stale-While-Revalidate：仅当未归类新增达到阈值且 Omni 就绪时异步后台重聚，不阻塞当前读路径
        if (
          isOmniReady &&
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
                    maxLeafSize: 30,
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
                  1200,
                  true
                )
                if (bgRes?.success && bgRes.result?.clusters) {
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
                  savePanClusterSnapshots(
                    this.db,
                    wsKey,
                    rootGroupCode,
                    domain,
                    embeddingProfile,
                    mergedWithOverrides
                  )
                  setPanClusterCacheEntry(cacheKey, {
                    clusters: mergedWithOverrides,
                    isFromOmni: true,
                    omniAttempted: true,
                    timestamp: Date.now()
                  })
                  resolvedPlan = mergedWithOverrides
                }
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
      if (isOmniReady && typeof omniService?.clusterDocuments === 'function') {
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
              maxLeafSize: 30,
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
            600,
            true // skipEnsureRunning: 严禁触发冷启动阻塞或重启守护进程
          )
          if (res && res.success) {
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
            // clusterDocuments 超时 abort 时返回 null（不抛错），记录冷却避免再次穿透打 Omni
            omniAttemptFailed = true
          }
        } catch (err) {
          omniAttemptFailed = true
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

      // Phase 3：当存在工作区上下文且为 Omni 有效聚类时，持久化簇快照与质心供后续 <5ms SWR 读路径使用
      if (wsKey && isOmniClustered && planClusters.length > 0) {
        savePanClusterSnapshots(
          this.db,
          wsKey,
          rootGroupCode,
          domain,
          embeddingProfile,
          planClusters
        )
      }

      // 真 LRU 写入聚类缓存（满 200 条淘汰最旧条目，严禁整表 .clear()）
      setPanClusterCacheEntry(cacheKey, {
        clusters: planClusters,
        timestamp: Date.now(),
        omniAttempted,
        isFromOmni: isOmniClustered,
        omniAttemptFailedAt: omniAttemptFailed ? Date.now() : undefined
      })

      return planClusters
    })().finally(() => {
      inFlightClusterDomainMap.delete(cacheKey)
    })

    inFlightClusterDomainMap.set(cacheKey, runClusterPromise)
    const finalPlan = await runClusterPromise
    return materializePlan(finalPlan)
  }
} satisfies ThisType<TagTreeQuery> & TagTreeQueryDimensionTree
