/**
 * TagTreeQuery · 泛维度聚类公共辅助、媒体领域解析与缓存池
 * 拆分自 tag-tree-query-dimension-tree.ts（零行为变更，保持 100% 导出兼容）。
 */
import type { DimensionGroup, DimensionTag, GetDimensionGroupsOptions } from '@firefly/types'
import {
  LogCategory,
  logger,
  getCanonicalConceptName,
  CANONICAL_NAMES,
  SENTINEL_NAMES,
  concept,
  ROOT_DIMENSION_META,
  isControlledConcept,
  resolveMediaDomainFromFile,
  resolveMediaDomainFromCategory,
  type MediaDomain
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import {
  PENDING_EMBEDDING_MODEL_FINGERPRINT,
  type EmbeddingProfileTriple,
  isPendingEmbeddingFingerprint,
  resolveEffectiveEmbeddingProfileAndDim
} from '../../../utils/embedding-dim'
import { clearOntologyTagBackfillState } from './ontology-cluster-fusion'
import { CONTENT_TAGS_CODE } from './tag-tree-query-shared'
import {
  buildWorkspaceFilesScopeWhere,
  resolveShowMissingFiles
} from './dimension-tree-snapshot-helper'

/** 后台单飞 Stage 2 泛维度聚类与 SWR 过期重建任务表（按 DB 实例 + scopeKey 去重） */
export const inFlightBackgroundJobsByDb = new WeakMap<object, Set<string>>()

/**
 * 获取维度组的标准根代码（消除 dim.{id} 伪受控码构造）
 */
export function getGroupRootCode(g: DimensionGroup): string {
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
export function isPanDimensionGroup(g: DimensionGroup): boolean {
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
export function isRootDimensionCodeOrName(
  g: DimensionGroup,
  viaParentCode?: string | null
): boolean {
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
export interface PanClusterPlanCluster {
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

export interface PanClusterCacheEntry {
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
export const MAX_TAG_COOCCURRENCE_FINGERPRINTS = 20

/**
 * Phase 2：从本地主库 `tag_embeddings` 防御性批量读取标签文本向量缓存
 * - 按 200 分块避免触发 SQLite 变量上限；
 * - 若表尚未创建（如轻量测试内存库）或格式不匹配，安全降级返回空 Map 不阻塞聚类链路。
 */
export function loadCachedTagEmbeddings(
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

/** W5.1 / T11: 内存态活跃文本塔模型指纹（冷启动为 `'pending'`，由 Omni text tower ready 事件一次性刷新） */
let currentTextTowerFingerprint: string = PENDING_EMBEDDING_MODEL_FINGERPRINT
let currentTextTowerReady = false

/** W5.1 / T11: 泛维度聚类 generation 代次守卫（防止陈旧异步回填覆盖新指纹/新规则快照） */
let panClusterGeneration = 1

export function getPanClusterGeneration(): number {
  return panClusterGeneration
}

export function bumpPanClusterGeneration(): number {
  panClusterGeneration += 1
  return panClusterGeneration
}

/**
 * W5.1 / T11: 由 Omni 活跃文本塔 ready 事件或就绪检查刷新稳定模型指纹。
 * 指纹变更时自动清零旧指纹对应的 session 级 unembeddable 计数并递增 generation。
 */
export function refreshActiveTextTowerFingerprint(fingerprint: string | null | undefined): void {
  const next = (fingerprint ?? '').trim()
  if (!next || isPendingEmbeddingFingerprint(next)) {
    currentTextTowerFingerprint = PENDING_EMBEDDING_MODEL_FINGERPRINT
    currentTextTowerReady = false
    return
  }
  if (next !== currentTextTowerFingerprint) {
    currentTextTowerFingerprint = next
    currentTextTowerReady = true
    bumpPanClusterGeneration()
    // 清理其他旧指纹的 session 级 unembeddable 状态
    for (const key of Array.from(unembeddableFailuresByFingerprint.keys())) {
      if (key !== next) unembeddableFailuresByFingerprint.delete(key)
    }
    for (const key of Array.from(unembeddableTagIdsByFingerprint.keys())) {
      if (key !== next) unembeddableTagIdsByFingerprint.delete(key)
    }
  } else {
    currentTextTowerReady = true
  }
}

/** 复用 ConfigOrchestrator 解析当前激活的向量档位、目标维度与模型指纹三元组 */
export function resolveActiveEmbeddingProfileAndDim(options?: {
  activeTextTowerFingerprint?: string | null
  isTextTowerReady?: boolean
}): EmbeddingProfileTriple {
  const effectiveTowerFp =
    options?.activeTextTowerFingerprint !== undefined
      ? options.activeTextTowerFingerprint
      : currentTextTowerFingerprint
  const effectiveReady =
    options?.isTextTowerReady !== undefined ? options.isTextTowerReady : currentTextTowerReady
  try {
    const config = ConfigOrchestrator.getInstance()
    return resolveEffectiveEmbeddingProfileAndDim({
      config,
      activeTextTowerFingerprint: effectiveTowerFp,
      isTextTowerReady: effectiveReady
    })
  } catch {
    return resolveEffectiveEmbeddingProfileAndDim({
      config: null,
      activeTextTowerFingerprint: effectiveTowerFp,
      isTextTowerReady: effectiveReady
    })
  }
}

/** W5.1 / T11: 五元组缓存/快照键（缺失 filterRuleVersion 的存量快照默认视为 0 触发重建） */
export interface PanClusterQuintupleKeyParams {
  embeddingProfile: string
  embeddingDim: number
  embeddingModelFingerprint: string
  tagSetHash: string
  filterRuleVersion?: number | null
}

export function buildPanClusterQuintupleKey(params: PanClusterQuintupleKeyParams): string {
  const profile = String(params.embeddingProfile || 'classic_light').trim()
  const dim =
    Number.isFinite(params.embeddingDim) && params.embeddingDim > 0 ? params.embeddingDim : 384
  const fp = (params.embeddingModelFingerprint || PENDING_EMBEDDING_MODEL_FINGERPRINT).trim()
  const tagSetHash = String(params.tagSetHash || '').trim()
  const filterRuleVersion =
    typeof params.filterRuleVersion === 'number' && Number.isFinite(params.filterRuleVersion)
      ? params.filterRuleVersion
      : 0
  return `${profile}|${dim}|${fp}|${tagSetHash}|frv${filterRuleVersion}`
}

/** W5.1 / T11: 三档覆盖率分流判定（防止 80%–99% 覆盖率档覆盖完整快照） */
export type PanClusterCoverageTier = 'complete' | 'partial_high' | 'low'

export function evaluatePanClusterCoverageTier(
  totalCount: number,
  cachedCount: number
): PanClusterCoverageTier {
  if (totalCount <= 0 || cachedCount >= totalCount) return 'complete'
  const ratio = cachedCount / totalCount
  if (ratio >= 0.8) return 'partial_high'
  return 'low'
}

/** W5.1 / T11: Session 级 unembeddable 确定性错误计数阈值（仅针对单条输入的确定性错误） */
export const UNEMBEDDABLE_DETERMINISTIC_THRESHOLD = 3

const unembeddableFailuresByFingerprint = new Map<string, Map<string, number>>()
const unembeddableTagIdsByFingerprint = new Map<string, Set<string>>()

export interface RecordTagEmbedFailureResult {
  count: number
  markedUnembeddable: boolean
}

/**
 * 仅对单条输入的确定性错误递增计数，达 `N = 3` 标记为 session 级 `unembeddable`；
 * 引擎未就绪 / 超时等瞬态错误严禁调用此函数（传 `errorKind: 'transient'` 会直接跳过计数）。
 */
export function recordTagEmbedFailure(
  embeddingModelFingerprint: string,
  tagKey: string,
  errorKind: 'deterministic' | 'transient' = 'deterministic'
): RecordTagEmbedFailureResult {
  if (errorKind !== 'deterministic' || !tagKey) {
    return { count: 0, markedUnembeddable: false }
  }
  const fp = (embeddingModelFingerprint || PENDING_EMBEDDING_MODEL_FINGERPRINT).trim()
  let counts = unembeddableFailuresByFingerprint.get(fp)
  if (!counts) {
    counts = new Map<string, number>()
    unembeddableFailuresByFingerprint.set(fp, counts)
  }
  const next = (counts.get(tagKey) ?? 0) + 1
  counts.set(tagKey, next)
  if (next >= UNEMBEDDABLE_DETERMINISTIC_THRESHOLD) {
    let blocked = unembeddableTagIdsByFingerprint.get(fp)
    if (!blocked) {
      blocked = new Set<string>()
      unembeddableTagIdsByFingerprint.set(fp, blocked)
    }
    blocked.add(tagKey)
    return { count: next, markedUnembeddable: true }
  }
  return { count: next, markedUnembeddable: false }
}

export function isTagUnembeddableInSession(
  embeddingModelFingerprint: string,
  tagKey: string
): boolean {
  const fp = (embeddingModelFingerprint || PENDING_EMBEDDING_MODEL_FINGERPRINT).trim()
  return Boolean(unembeddableTagIdsByFingerprint.get(fp)?.has(tagKey))
}

export function getSessionUnembeddableTagIds(embeddingModelFingerprint: string): string[] {
  const fp = (embeddingModelFingerprint || PENDING_EMBEDDING_MODEL_FINGERPRINT).trim()
  return Array.from(unembeddableTagIdsByFingerprint.get(fp) ?? [])
}

export function clearSessionUnembeddableForFingerprint(embeddingModelFingerprint?: string): void {
  if (!embeddingModelFingerprint) {
    unembeddableFailuresByFingerprint.clear()
    unembeddableTagIdsByFingerprint.clear()
    return
  }
  const fp = embeddingModelFingerprint.trim()
  unembeddableFailuresByFingerprint.delete(fp)
  unembeddableTagIdsByFingerprint.delete(fp)
}

/** W5.1 / T11: 全库缺失差集单飞回填去重表（key = workspaceId|profile|dim|fingerprint） */
export const inFlightFullDbTagBackfillMap = new Map<
  string,
  Promise<{ attempted: number; saved: number }>
>()

export function buildFullDbTagBackfillKey(params: {
  workspaceId: string | number
  embeddingProfile: string
  embeddingDim: number
  embeddingModelFingerprint: string
}): string {
  return `${params.workspaceId}|${params.embeddingProfile}|${params.embeddingDim}|${params.embeddingModelFingerprint}`
}

/**
 * W5.1 / T11: 派发全库缺失标签差集后台单飞回填。
 * 前台 `missingTags` 仅作触发信号，实际由 `loadAllMissingTagCandidates()` 拉取全库差集，
 * 避免不同 `tagSetHash` 并发互相饿死。
 */
export function dispatchFullDbTagBackfill(params: {
  workspaceId: string | number
  embeddingProfile: string
  embeddingDim: number
  embeddingModelFingerprint: string
  loadAllMissingTagCandidates: () => Promise<Array<{ tagKey: string; text: string }>>
  runBackfill: (candidates: Array<{ tagKey: string; text: string }>) => Promise<{ saved: number }>
}): { dispatched: boolean; key: string; promise: Promise<{ attempted: number; saved: number }> } {
  const key = buildFullDbTagBackfillKey(params)
  const existing = inFlightFullDbTagBackfillMap.get(key)
  if (existing) {
    return { dispatched: false, key, promise: existing }
  }
  const expectedGen = getPanClusterGeneration()
  const promise = (async () => {
    // Yield one microtask so `inFlightFullDbTagBackfillMap.set(key, promise)` always runs
    // before `finally` can delete `key`, preventing sync throws from poisoning the singleflight map.
    await Promise.resolve()
    try {
      const allMissing = await params.loadAllMissingTagCandidates()
      const filtered = allMissing.filter(
        c => c.tagKey && !isTagUnembeddableInSession(params.embeddingModelFingerprint, c.tagKey)
      )
      if (filtered.length === 0 || getPanClusterGeneration() !== expectedGen) {
        return { attempted: 0, saved: 0 }
      }
      const res = await params.runBackfill(filtered)
      return { attempted: filtered.length, saved: res?.saved ?? 0 }
    } finally {
      if (inFlightFullDbTagBackfillMap.get(key) === promise) {
        inFlightFullDbTagBackfillMap.delete(key)
      }
    }
  })()
  inFlightFullDbTagBackfillMap.set(key, promise)
  return { dispatched: true, key, promise }
}

/**
 * W5.2 / T11: HAC 禁同步 JIT 与文件守恒分流纯函数。
 * 严格将输入划分为 `{ ready, pending }`，确保 `input.length === ready.length + pending.length`，
 * 且 `ready` 项均持有非空有效缓存向量（绝不传 `embedding: []`）。
 */
export function partitionHacItemsWithConservation<T extends { fingerprint: string }>(
  items: readonly T[],
  cachedVectors: Map<string, number[]>
): {
  ready: Array<T & { embedding: number[] }>
  pending: T[]
} {
  const ready: Array<T & { embedding: number[] }> = []
  const pending: T[] = []
  for (const item of items) {
    const vec = cachedVectors.get(item.fingerprint)
    if (Array.isArray(vec) && vec.length > 0) {
      ready.push({ ...item, embedding: vec })
    } else {
      pending.push(item)
    }
  }
  return { ready, pending }
}

/**
 * 泛维度标签聚类内存缓存（以维度根代码、媒体领域、向量档位与平铺标签身份集为键，剥离 fileCount 防单文件抖动重聚）
 */
export const panDimensionClusterCache = new Map<string, PanClusterCacheEntry>()
export const PAN_CLUSTER_CACHE_TTL_MS = 60_000
const PAN_CLUSTER_CACHE_MAX_ENTRIES = 200
export const OMNI_CLUSTER_FALLBACK_COOLDOWN_MS = 120_000
const OMNI_CLUSTER_MAX_CONCURRENCY = 2

let omniClusterInFlightCount = 0
const omniClusterWaitQueue: Array<() => void> = []

/** 相同缓存键的在途聚类请求单飞复用表（仅共享纯不可变计划，各并发调用方独立装配自身 DimensionTag） */
export const inFlightClusterDomainMap = new Map<string, Promise<PanClusterPlanCluster[]>>()

/** 真 LRU 写入泛维度聚类缓存（强制上限 PAN_CLUSTER_CACHE_MAX_ENTRIES，供主链路与 SWR 复用） */
export function setPanClusterCacheEntry(cacheKey: string, entry: PanClusterCacheEntry): void {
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

export async function acquireOmniClusterSlot(): Promise<void> {
  if (omniClusterInFlightCount < OMNI_CLUSTER_MAX_CONCURRENCY) {
    omniClusterInFlightCount++
    return
  }
  await new Promise<void>(resolve => {
    omniClusterWaitQueue.push(resolve)
  })
  omniClusterInFlightCount++
}

export function releaseOmniClusterSlot(): void {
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
const FALLBACK_YIELD_ITEM_STRIDE = 64
const FALLBACK_YIELD_BUDGET_MS = 16

/**
 * 主动让渡 Node/Electron 主进程事件循环一个时间片，避免大批量同步循环造成秒级卡顿
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve))
}

function extractFallbackTokensForTag(
  t: DimensionTag,
  recordToken: (key: string, display: string, tag: DimensionTag, seenInTag: Set<string>) => void
): void {
  const val = t.tagValue?.trim()
  if (!val || val.length < 2) return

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

export function fallbackClusterTags(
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
    extractFallbackTokensForTag(t, recordToken)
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
 * 异步时间片让渡版确定性本地聚类：与 `fallbackClusterTags` 结果 100% 等价，
 * 但每处理 64 项或耗时达到 16ms 主动 `setImmediate` 让渡事件循环，杜绝大批量标签主线程卡死。
 */
export async function fallbackClusterTagsAsync(
  tags: DimensionTag[],
  groupName: string
): Promise<Array<{ folderName: string; tags: DimensionTag[] }>> {
  if (tags.length < 2) {
    return []
  }

  const tagsSnapshot = tags.slice()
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

  let lastYieldMs = Date.now()
  for (let i = 0; i < tagsSnapshot.length; i++) {
    extractFallbackTokensForTag(tagsSnapshot[i], recordToken)
    if (
      (i + 1) % FALLBACK_YIELD_ITEM_STRIDE === 0 &&
      Date.now() - lastYieldMs >= FALLBACK_YIELD_BUDGET_MS
    ) {
      await yieldToEventLoop()
      lastYieldMs = Date.now()
    }
  }

  const groupNameTrimmed = groupName?.trim() || ''
  const groupNameLower = groupNameTrimmed.toLowerCase()
  const sentinelDisplayValues = new Set<string>(Object.values(SENTINEL_NAMES))
  const candidates: Array<{ key: string; display: string; count: number; score: number }> = []

  let entryIdx = 0
  for (const [key, count] of substringCounts.entries()) {
    if (count >= 2) {
      const display = displayNameByKey.get(key) || key
      const displayLower = display.toLowerCase()
      const skipGroup =
        groupNameTrimmed &&
        (display === groupNameTrimmed ||
          display.includes(groupNameTrimmed) ||
          groupNameTrimmed.includes(display) ||
          displayLower === groupNameLower)
      if (!skipGroup && !sentinelDisplayValues.has(display)) {
        const score = count * (display.length >= 4 ? 2.0 : display.length >= 3 ? 1.5 : 1.0)
        candidates.push({ key, display, count, score })
      }
    }
    if (
      (entryIdx + 1) % FALLBACK_YIELD_ITEM_STRIDE === 0 &&
      Date.now() - lastYieldMs >= FALLBACK_YIELD_BUDGET_MS
    ) {
      await yieldToEventLoop()
      lastYieldMs = Date.now()
    }
    entryIdx++
  }

  candidates.sort(
    (a, b) => b.score - a.score || b.count - a.count || b.display.length - a.display.length
  )

  const assigned = new Set<DimensionTag>()
  const clusters: Array<{ folderName: string; tags: DimensionTag[] }> = []

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]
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
    if (
      (i + 1) % FALLBACK_YIELD_ITEM_STRIDE === 0 &&
      Date.now() - lastYieldMs >= FALLBACK_YIELD_BUDGET_MS
    ) {
      await yieldToEventLoop()
      lastYieldMs = Date.now()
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
  clearOntologyTagBackfillState()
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
