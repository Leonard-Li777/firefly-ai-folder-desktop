/**
 * Phase 3：泛维度聚类写路径快照持久化、O(K) 质心增量吸附与用户显式覆盖强约束引擎
 *
 * 架构红线：
 * - 所有向量列（centroid_blob）仅存本地 SQLite，严禁同步至云端 Supabase；
 * - 遵循「用户显式意图优先」铁律：user_cluster_overrides（rename / pin / split / move_member）
 *   永不被自动聚类覆写；
 * - 防御性兼容轻量测试内存库：若目标表不存在或字段不全，安全降级返回空结果，不阻塞读路径。
 */

import { LogCategory, logger } from '@firefly/shared'

export type UserClusterOverrideType = 'rename' | 'pin' | 'split' | 'move_member'

export interface PanClusterSnapshotRecord {
  workspaceId: string
  rootGroupCode: string
  mediaDomain: string
  clusterId: string
  conceptCode?: string
  displayName: string
  /** 多级聚类路径（长度 1..=2，缺省兼容回退 [displayName]） */
  path?: string[]
  namingTier: 'ontology' | 'sememe' | 'medoid' | 'consensus'
  centroidEmbedding?: number[]
  memberTagKeys: string[]
  embeddingProfile: string
  updatedAt: number
}

export interface UserClusterOverrideRecord {
  workspaceId: string
  rootGroupCode: string
  overrideId: string
  overrideType: UserClusterOverrideType
  targetClusterId: string
  payload: {
    newName?: string
    pinnedMemberKeys?: string[]
    pinnedDisplayName?: string
    pinnedMediaDomain?: string
    /** split 拆散时自包含快照的释放成员键，防二次重聚覆写 pan_cluster_snapshots 后锁失效 */
    releasedMemberKeys?: string[]
    memberKey?: string
    destinationClusterId?: string
    destinationDisplayName?: string
  }
  updatedAt: number
}

export interface PersistentClusterPlanItem {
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

/** 增量触发全量重聚阈值（Spec §2.4：新增孤立标签 >= 10 或占比 >= 20%） */
export const RECLUSTER_MIN_UNMATCHED_COUNT = 10
export const RECLUSTER_MAX_UNMATCHED_RATIO = 0.2
/** 原始未中心化向量空间同构质心增量吸附阈值（已校准为 0.64，修复中心化空间错位） */
export const DEFAULT_CENTROID_ABSORB_THRESHOLD = 0.64
/** 泛维度聚类快照算法版本盐（零 Schema 变更，自动淘汰历史中心化空间脏快照） */
export const PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX = '::raw_v2'

/**
 * 统一拼装泛维度聚类快照的 `embedding_profile` 存储/查询键（防重复追加后缀）
 */
export function resolvePanClusterSnapshotProfileKey(embeddingProfile: string): string {
  const base = String(embeddingProfile || '').trim()
  if (!base) return PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX
  return base.endsWith(PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX)
    ? base
    : `${base}${PAN_CLUSTER_SNAPSHOT_PROFILE_SUFFIX}`
}

/**
 * 计算受控本体父节点的原始空间 L2 归一化向量原型：
 * `L2Norm(0.5 * parentVec + 0.5 * mean(childVecs))`；
 * 父向量缺失时退化为子成员均值；子成员均缺失时退化为归一化父向量；全空返回 undefined。
 */
export function computeOntologyPrototypeEmbedding(
  parentVec: number[] | undefined,
  childVecs: number[][]
): number[] | undefined {
  const validParent = Array.isArray(parentVec) && parentVec.length > 0 ? parentVec : undefined
  const childMean = computeNormalizedCentroid(childVecs)
  if (!validParent && !childMean) return undefined
  if (!validParent) return childMean
  const normParent = computeNormalizedCentroid([validParent])
  if (!normParent) return childMean
  if (!childMean || childMean.length !== normParent.length) return normParent

  const dim = normParent.length
  const blended = new Array<number>(dim)
  let normSq = 0
  for (let i = 0; i < dim; i++) {
    const v = 0.5 * normParent[i] + 0.5 * childMean[i]
    blended[i] = v
    normSq += v * v
  }
  if (normSq <= 1e-12) return normParent
  const inv = 1 / Math.sqrt(normSq)
  for (let i = 0; i < dim; i++) {
    blended[i] *= inv
  }
  return blended
}

export function encodeFloat32Blob(vec?: number[]): Buffer | null {
  if (!Array.isArray(vec) || vec.length === 0) return null
  const f32 = new Float32Array(vec)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}

export function decodeFloat32Blob(blob: unknown): number[] | undefined {
  if (!blob) return undefined
  if (blob instanceof Uint8Array || Buffer.isBuffer(blob)) {
    if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return undefined
    const copy = new Uint8Array(blob.byteLength)
    copy.set(blob)
    return Array.from(new Float32Array(copy.buffer))
  }
  return undefined
}

export function cosineSimilarityDense(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return -1
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA <= 1e-12 || normB <= 1e-12) return -1
  return dot / Math.sqrt(normA * normB)
}

/**
 * 计算一组等维向量的 L2 归一化均值质心（用于 Phase 2 关联文件质心视图）
 */
export function computeNormalizedCentroid(vectors: number[][]): number[] | undefined {
  if (!Array.isArray(vectors) || vectors.length === 0) return undefined
  const dim = vectors[0]?.length ?? 0
  if (dim === 0) return undefined
  const acc = new Array<number>(dim).fill(0)
  let validCount = 0
  for (const vec of vectors) {
    if (!Array.isArray(vec) || vec.length !== dim) continue
    for (let i = 0; i < dim; i++) {
      acc[i] += vec[i]
    }
    validCount += 1
  }
  if (validCount === 0) return undefined
  let normSq = 0
  for (let i = 0; i < dim; i++) {
    normSq += acc[i] * acc[i]
  }
  if (normSq <= 1e-12) return undefined
  const inv = 1 / Math.sqrt(normSq)
  for (let i = 0; i < dim; i++) {
    acc[i] *= inv
  }
  return acc
}

export interface TagEmbeddingCandidate {
  tagKey: string
  text: string
}

export interface EmbedMissingTagsResult {
  saved: number
  vectors: Map<string, number[]>
  failedKeys: string[]
  skippedClosedDb: boolean
}

const DEFAULT_TAG_EMBED_CHUNK_SIZE = 64

function isDatabaseOpenForWrite(db: any): boolean {
  if (!db || typeof db.prepare !== 'function') return false
  if ('open' in db && db.open === false) return false
  return true
}

/**
 * 统一从 omniService.batchEmbedText 响应提取二维浮点向量矩阵，
 * 兼容数组直出、{ vectors } 及 { embeddings } 三种响应形态。
 */
export function extractBatchEmbedVectors(embedRes: unknown): number[][] | undefined {
  if (Array.isArray(embedRes)) return embedRes as number[][]
  if (embedRes && typeof embedRes === 'object') {
    const obj = embedRes as { vectors?: unknown; embeddings?: unknown }
    if (Array.isArray(obj.vectors)) return obj.vectors as number[][]
    if (Array.isArray(obj.embeddings)) return obj.embeddings as number[][]
  }
  return undefined
}

function resolveBatchTagEmbedTimeoutMs(profile: string, count: number): number {
  const scaled = Math.min(30000, Math.max(15000, count * 300))
  return profile.toLowerCase().includes('gemma') ? Math.max(45000, scaled) : scaled
}

/**
 * Phase 2：批量回写标签文本向量到本地主库 `tag_embeddings`（严禁上传云端）
 */
export function saveTagEmbeddings(
  db: any,
  entries: Array<{ tagKey: string; vector: number[] }>,
  embeddingProfile: string,
  embeddingDim: number
): number {
  if (!isDatabaseOpenForWrite(db) || entries.length === 0 || embeddingDim <= 0) {
    return 0
  }
  try {
    const now = Date.now()
    const stmt = db.prepare(
      `INSERT OR REPLACE INTO tag_embeddings (
         tag_key, embedding_profile, embedding_dim, vector_blob, updated_at
       ) VALUES (?, ?, ?, ?, ?)`
    )
    let saved = 0
    const runBatch = () => {
      for (const item of entries) {
        if (!item.tagKey || !Array.isArray(item.vector) || item.vector.length !== embeddingDim) {
          continue
        }
        const blob = encodeFloat32Blob(item.vector)
        if (!blob) continue
        stmt.run(item.tagKey, embeddingProfile, embeddingDim, blob, now)
        saved += 1
      }
    }
    if (typeof db.transaction === 'function') {
      db.transaction(runBatch)()
    } else {
      runBatch()
    }
    return saved
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 写入 tag_embeddings 失败 (profile=${embeddingProfile}, dim=${embeddingDim}):`,
      err
    )
    return 0
  }
}

/**
 * 批量对缺失缓存的标签调用文本嵌入并回写至本地 `tag_embeddings`（严禁上传云端）。
 * 供孤儿聚类编码与本体父节点后台补算共用，消除重复编码解析与写库逻辑。
 */
export async function embedAndCacheMissingTags(params: {
  db: any
  candidates: TagEmbeddingCandidate[]
  existingCache?: Map<string, number[]>
  embeddingProfile: string
  embeddingDim: number
  embedFn:
    | ((
        texts: string[],
        options: { profile: string; dim: number; timeoutMs: number; skipAutoStart?: boolean }
      ) => Promise<unknown>)
    | undefined
  logLabel?: string
  chunkSize?: number
  skipAutoStart?: boolean
}): Promise<EmbedMissingTagsResult> {
  const {
    db,
    candidates,
    existingCache,
    embeddingProfile,
    embeddingDim,
    embedFn,
    logLabel = 'TagTreeQuery',
    chunkSize = DEFAULT_TAG_EMBED_CHUNK_SIZE,
    skipAutoStart
  } = params

  const vectors = existingCache ?? new Map<string, number[]>()
  const result: EmbedMissingTagsResult = {
    saved: 0,
    vectors,
    failedKeys: [],
    skippedClosedDb: false
  }

  if (
    typeof embedFn !== 'function' ||
    candidates.length === 0 ||
    !embeddingProfile ||
    embeddingDim <= 0
  ) {
    return result
  }

  const deduped: TagEmbeddingCandidate[] = []
  const seenKeys = new Set<string>()
  for (const item of candidates) {
    const key = item.tagKey?.trim()
    const text = item.text?.trim()
    if (!key || !text || seenKeys.has(key) || vectors.has(key)) continue
    seenKeys.add(key)
    deduped.push({ tagKey: key, text })
  }
  if (deduped.length === 0) return result

  const safeChunkSize = Math.max(1, chunkSize)

  for (let start = 0; start < deduped.length; start += safeChunkSize) {
    if (db && !isDatabaseOpenForWrite(db)) {
      result.skippedClosedDb = true
      break
    }
    const chunk = deduped.slice(start, start + safeChunkSize)
    try {
      const embedRes = await embedFn(
        chunk.map(c => c.text),
        {
          profile: embeddingProfile,
          dim: embeddingDim,
          timeoutMs: resolveBatchTagEmbedTimeoutMs(embeddingProfile, chunk.length),
          ...(skipAutoStart !== undefined ? { skipAutoStart } : {})
        }
      )
      if (embedRes === undefined) {
        logger.debug(
          LogCategory.VIRTUAL_DIRECTORY,
          `[${logLabel}] batchEmbedText 返回空响应，本批暂缓缓存回写 (count=${chunk.length})`
        )
        for (const item of chunk) result.failedKeys.push(item.tagKey)
        continue
      }
      const parsedVectors = extractBatchEmbedVectors(embedRes)
      if (!parsedVectors || parsedVectors.length !== chunk.length) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[${logLabel}] batchEmbedText 返回向量数与请求不一致 (expected=${chunk.length}, actual=${parsedVectors?.length ?? 0})`
        )
        for (const item of chunk) result.failedKeys.push(item.tagKey)
        continue
      }

      const chunkToPersist: Array<{ tagKey: string; vector: number[] }> = []
      let invalidDimCount = 0
      for (let i = 0; i < chunk.length; i++) {
        const vec = parsedVectors[i]
        if (Array.isArray(vec) && vec.length === embeddingDim) {
          chunkToPersist.push({ tagKey: chunk[i].tagKey, vector: vec })
        } else {
          invalidDimCount += 1
          result.failedKeys.push(chunk[i].tagKey)
        }
      }
      if (invalidDimCount > 0) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[${logLabel}] batchEmbedText 返回存在 ${invalidDimCount} 条异常维度向量 (expectedDim=${embeddingDim})，已过滤并记入重试冷却`
        )
      }

      if (chunkToPersist.length > 0) {
        if (!db) {
          for (const item of chunkToPersist) {
            vectors.set(item.tagKey, item.vector)
          }
        } else if (!isDatabaseOpenForWrite(db)) {
          result.skippedClosedDb = true
          break
        } else {
          const chunkSaved = saveTagEmbeddings(db, chunkToPersist, embeddingProfile, embeddingDim)
          if (chunkSaved > 0) {
            result.saved += chunkSaved
            for (const item of chunkToPersist) {
              vectors.set(item.tagKey, item.vector)
            }
          } else {
            for (const item of chunkToPersist) {
              result.failedKeys.push(item.tagKey)
            }
          }
        }
      }
    } catch (err) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[${logLabel}] 批量生成并回写 tag_embeddings 失败:`,
        err
      )
      for (const item of chunk) result.failedKeys.push(item.tagKey)
    }
  }

  return result
}

/**
 * 规范化多级聚类路径（剔除空段并坍缩相邻重名段，长度封顶 2 级）
 */
export function normalizeClusterPath(path?: string[], fallbackName?: string): string[] {
  const raw = Array.isArray(path) ? path : []
  const cleaned: string[] = []
  for (const seg of raw) {
    const trimmed = String(seg || '').trim()
    if (!trimmed) continue
    if (cleaned.length > 0 && cleaned[cleaned.length - 1] === trimmed) continue
    cleaned.push(trimmed)
    if (cleaned.length >= 2) break
  }
  if (cleaned.length > 0) return cleaned
  const fb = String(fallbackName || '').trim()
  return fb ? [fb] : []
}

/**
 * 构建确定性 cluster_id（用于快照与用户覆盖跨重聚稳定锚定）：
 * - 单层路径保持 `${rootGroupCode}::${mediaDomain}::${anchor}` 向后兼容；
 * - 多级路径（path.length >= 2）纳入完整规范化 `path.join('/')`，杜绝跨 L1 同名 L2 主键碰撞覆盖。
 */
export function buildStableClusterId(
  rootGroupCode: string,
  mediaDomain: string,
  folderName: string,
  conceptCode?: string,
  path?: string[]
): string {
  const normPath = normalizeClusterPath(path, folderName)
  if (normPath.length >= 2) {
    const normalizedSegments = normPath.map(s => s.toLowerCase())
    if (conceptCode && conceptCode.trim()) {
      normalizedSegments[normalizedSegments.length - 1] = conceptCode.trim().toLowerCase()
    }
    return `${rootGroupCode}::${mediaDomain}::${normalizedSegments.join('/')}`
  }
  const anchor = (conceptCode || normPath[0] || folderName || '').trim().toLowerCase()
  return `${rootGroupCode}::${mediaDomain}::${anchor}`
}

/** 探测指定表是否包含 cluster_path_json 列（防旧库或轻量内存测试库缺列静默失败） */
function hasClusterPathColumn(db: any): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(pan_cluster_snapshots)').all() as Array<{
      name?: string
    }>
    return Array.isArray(cols) && cols.some(c => c.name === 'cluster_path_json')
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[PanClusterPersistence] 探测 pan_cluster_snapshots.cluster_path_json 列失败，按缺列降级:',
      err
    )
    return false
  }
}

/**
 * 读取指定工作区、维度根与媒体领域下的持久化聚类快照（< 5ms 纯 SQL 读取）
 */
export function loadPanClusterSnapshots(
  db: any,
  workspaceId: string,
  rootGroupCode: string,
  mediaDomain: string,
  embeddingProfile: string
): PanClusterSnapshotRecord[] {
  if (!db || typeof db.prepare !== 'function') return []
  try {
    const withPathCol = hasClusterPathColumn(db)
    if (!withPathCol) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[PanClusterPersistence] pan_cluster_snapshots 缺少 cluster_path_json 列，降级按单层 [display_name] 读取 (ws=${workspaceId}, root=${rootGroupCode})`
      )
    }
    const sql = withPathCol
      ? `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
                display_name, cluster_path_json, naming_tier, centroid_blob, member_tag_keys_json,
                embedding_profile, updated_at
         FROM pan_cluster_snapshots
         WHERE workspace_id = ? AND root_group_code = ? AND media_domain = ? AND embedding_profile = ?`
      : `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
                display_name, naming_tier, centroid_blob, member_tag_keys_json,
                embedding_profile, updated_at
         FROM pan_cluster_snapshots
         WHERE workspace_id = ? AND root_group_code = ? AND media_domain = ? AND embedding_profile = ?`

    const profileKey = resolvePanClusterSnapshotProfileKey(embeddingProfile)
    const rows = db.prepare(sql).all(workspaceId, rootGroupCode, mediaDomain, profileKey) as Array<
      Record<string, any>
    >

    if (!Array.isArray(rows) || rows.length === 0) return []
    const result: PanClusterSnapshotRecord[] = []
    for (const row of rows) {
      let memberTagKeys: string[] = []
      try {
        const parsed = JSON.parse(String(row.member_tag_keys_json || '[]'))
        if (Array.isArray(parsed)) {
          memberTagKeys = parsed.map(String).filter(Boolean)
        }
      } catch (parseErr) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[PanClusterPersistence] 解析快照成员 JSON 失败 (clusterId=${row.cluster_id}):`,
          parseErr
        )
        memberTagKeys = []
      }
      if (memberTagKeys.length === 0) continue

      const displayName = String(row.display_name)
      let parsedPath: string[] | undefined
      if (withPathCol && row.cluster_path_json) {
        try {
          const rawPath = JSON.parse(String(row.cluster_path_json))
          if (Array.isArray(rawPath)) {
            const norm = normalizeClusterPath(rawPath.map(String), displayName)
            if (norm.length > 0) parsedPath = norm
          }
        } catch (pathErr) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[PanClusterPersistence] 解析 cluster_path_json 失败，回退 [display_name] (clusterId=${row.cluster_id}):`,
            pathErr
          )
        }
      }
      result.push({
        workspaceId: String(row.workspace_id),
        rootGroupCode: String(row.root_group_code),
        mediaDomain: String(row.media_domain),
        clusterId: String(row.cluster_id),
        conceptCode: row.concept_code ? String(row.concept_code) : undefined,
        displayName,
        path: parsedPath ?? [displayName],
        namingTier: (row.naming_tier || 'consensus') as PanClusterSnapshotRecord['namingTier'],
        centroidEmbedding: decodeFloat32Blob(row.centroid_blob),
        memberTagKeys,
        embeddingProfile: String(row.embedding_profile),
        updatedAt: Number(row.updated_at || 0)
      })
    }
    return result
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 读取 pan_cluster_snapshots 失败 (ws=${workspaceId}, root=${rootGroupCode}, domain=${mediaDomain}):`,
      err
    )
    return []
  }
}

/**
 * 原子覆盖写入指定工作区、维度根与媒体领域的最新聚类快照
 */
export function savePanClusterSnapshots(
  db: any,
  workspaceId: string,
  rootGroupCode: string,
  mediaDomain: string,
  embeddingProfile: string,
  clusters: PersistentClusterPlanItem[]
): void {
  if (!db || typeof db.prepare !== 'function') return
  try {
    const now = Date.now()
    const withPathCol = hasClusterPathColumn(db)
    if (!withPathCol) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[PanClusterPersistence] pan_cluster_snapshots 缺少 cluster_path_json 列，降级写入单层快照 (ws=${workspaceId}, root=${rootGroupCode}, domain=${mediaDomain})`
      )
    }
    const delStmt = db.prepare(
      `DELETE FROM pan_cluster_snapshots
       WHERE workspace_id = ? AND root_group_code = ? AND media_domain = ?`
    )
    const insStmt = withPathCol
      ? db.prepare(
          `INSERT OR REPLACE INTO pan_cluster_snapshots (
             workspace_id, root_group_code, media_domain, cluster_id, concept_code,
             display_name, cluster_path_json, naming_tier, centroid_blob, member_tag_keys_json,
             embedding_profile, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
      : db.prepare(
          `INSERT OR REPLACE INTO pan_cluster_snapshots (
             workspace_id, root_group_code, media_domain, cluster_id, concept_code,
             display_name, naming_tier, centroid_blob, member_tag_keys_json,
             embedding_profile, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
    const profileKey = resolvePanClusterSnapshotProfileKey(embeddingProfile)
    const runBatch = () => {
      delStmt.run(workspaceId, rootGroupCode, mediaDomain)
      for (const c of clusters) {
        if (!c.fingerprints || c.fingerprints.length < 2) continue
        const normPath = normalizeClusterPath(c.path, c.folderName)
        const clusterId =
          c.clusterId ||
          buildStableClusterId(rootGroupCode, mediaDomain, c.folderName, c.conceptCode, normPath)
        if (withPathCol) {
          insStmt.run(
            workspaceId,
            rootGroupCode,
            mediaDomain,
            clusterId,
            c.conceptCode ?? null,
            c.folderName,
            JSON.stringify(normPath),
            c.namingTier ?? 'consensus',
            encodeFloat32Blob(c.centroidEmbedding),
            JSON.stringify(c.fingerprints),
            profileKey,
            now
          )
        } else {
          insStmt.run(
            workspaceId,
            rootGroupCode,
            mediaDomain,
            clusterId,
            c.conceptCode ?? null,
            c.folderName,
            c.namingTier ?? 'consensus',
            encodeFloat32Blob(c.centroidEmbedding),
            JSON.stringify(c.fingerprints),
            profileKey,
            now
          )
        }
      }
    }
    if (typeof db.transaction === 'function') {
      db.transaction(runBatch)()
    } else {
      runBatch()
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 写入 pan_cluster_snapshots 失败 (ws=${workspaceId}, root=${rootGroupCode}, domain=${mediaDomain}):`,
      err
    )
  }
}

/**
 * 读取指定工作区与维度根下的全部用户显式聚类覆盖规则
 */
export function loadUserClusterOverrides(
  db: any,
  workspaceId: string,
  rootGroupCode: string
): UserClusterOverrideRecord[] {
  if (!db || typeof db.prepare !== 'function') return []
  try {
    const rows = db
      .prepare(
        `SELECT workspace_id, root_group_code, override_id, override_type,
                target_cluster_id, payload_json, updated_at
         FROM user_cluster_overrides
         WHERE workspace_id = ? AND root_group_code = ?
         ORDER BY updated_at ASC`
      )
      .all(workspaceId, rootGroupCode) as Array<Record<string, any>>
    if (!Array.isArray(rows) || rows.length === 0) return []
    const overrides: UserClusterOverrideRecord[] = []
    for (const row of rows) {
      let payload: UserClusterOverrideRecord['payload'] = {}
      try {
        payload = JSON.parse(String(row.payload_json || '{}')) || {}
      } catch (parseErr) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[PanClusterPersistence] 解析用户覆盖 payload_json 失败 (overrideId=${row.override_id}):`,
          parseErr
        )
        payload = {}
      }
      overrides.push({
        workspaceId: String(row.workspace_id),
        rootGroupCode: String(row.root_group_code),
        overrideId: String(row.override_id),
        overrideType: String(row.override_type) as UserClusterOverrideType,
        targetClusterId: String(row.target_cluster_id),
        payload,
        updatedAt: Number(row.updated_at || 0)
      })
    }
    return overrides
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 读取 user_cluster_overrides 失败 (ws=${workspaceId}, root=${rootGroupCode}):`,
      err
    )
    return []
  }
}

/**
 * 持久化一条用户显式聚类微调覆盖规则（rename / pin / split / move_member）
 */
export function upsertUserClusterOverride(
  db: any,
  override: Omit<UserClusterOverrideRecord, 'updatedAt'> & { updatedAt?: number }
): boolean {
  if (!db || typeof db.prepare !== 'function') return false
  try {
    let payloadToSave = { ...(override.payload || {}) }
    // Spec §2.3 Step 1 & NEVER #6：split 覆写写入时将目标簇成员键自包含持久化至 payload.releasedMemberKeys，
    // 避免首次重聚执行 savePanClusterSnapshots (DELETE+INSERT) 后二次重聚反查快照失效。
    if (
      override.overrideType === 'split' &&
      (!Array.isArray(payloadToSave.releasedMemberKeys) ||
        payloadToSave.releasedMemberKeys.length === 0) &&
      override.targetClusterId
    ) {
      try {
        const snapRows = db
          .prepare(
            `SELECT member_tag_keys_json FROM pan_cluster_snapshots
             WHERE workspace_id = ? AND root_group_code = ? AND cluster_id = ?`
          )
          .all(override.workspaceId, override.rootGroupCode, override.targetClusterId) as Array<{
          member_tag_keys_json: string
        }>
        const collected = new Set<string>()
        for (const r of snapRows) {
          try {
            const parsed = JSON.parse(r.member_tag_keys_json || '[]')
            if (Array.isArray(parsed)) {
              for (const k of parsed) {
                if (typeof k === 'string' && k.trim()) collected.add(k.trim())
              }
            }
          } catch (parseErr) {
            logger.warn(
              LogCategory.VIRTUAL_DIRECTORY,
              `[PanClusterPersistence] 解析 split 目标簇快照 member_tag_keys_json 失败 (clusterId=${override.targetClusterId}):`,
              parseErr
            )
          }
        }
        if (collected.size > 0) {
          payloadToSave = {
            ...payloadToSave,
            releasedMemberKeys: Array.from(collected)
          }
        }
      } catch (snapErr) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[PanClusterPersistence] split 回填 releasedMemberKeys 失败 (clusterId=${override.targetClusterId}):`,
          snapErr
        )
      }
    }

    db.prepare(
      `INSERT OR REPLACE INTO user_cluster_overrides (
         workspace_id, root_group_code, override_id, override_type,
         target_cluster_id, payload_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      override.workspaceId,
      override.rootGroupCode,
      override.overrideId,
      override.overrideType,
      override.targetClusterId,
      JSON.stringify(payloadToSave),
      override.updatedAt ?? Date.now()
    )
    return true
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 写入 user_cluster_overrides 失败 (overrideId=${override.overrideId}, type=${override.overrideType}):`,
      err
    )
    return false
  }
}

/**
 * 删除一条用户显式聚类覆盖规则
 */
export function deleteUserClusterOverride(
  db: any,
  workspaceId: string,
  rootGroupCode: string,
  overrideId: string
): boolean {
  if (!db || typeof db.prepare !== 'function') return false
  try {
    db.prepare(
      `DELETE FROM user_cluster_overrides
       WHERE workspace_id = ? AND root_group_code = ? AND override_id = ?`
    ).run(workspaceId, rootGroupCode, overrideId)
    return true
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 删除 user_cluster_overrides 失败 (overrideId=${overrideId}):`,
      err
    )
    return false
  }
}

/**
 * Phase 3 写路径增量维护入口：
 * 文件分析产生新标签后，按 O(K) 质心余弦相似度尝试将新标签直接吸附入既有持久化快照簇，
 * 避免读路径高频全量重聚；若未命中或异常仅记录 warn，绝不阻断文件分析写路径。
 */
export function incrementalAbsorbNewTagsOnWritePath(
  db: any,
  workspaceId: string,
  rootGroupCode: string,
  mediaDomain: string,
  newTagKeys: string[],
  embeddingProfile: string,
  embeddingDim: number,
  threshold: number = DEFAULT_CENTROID_ABSORB_THRESHOLD
): { absorbedCount: number; unmatchedCount: number; needsRecluster: boolean } {
  if (!db || typeof db.prepare !== 'function' || newTagKeys.length === 0) {
    return { absorbedCount: 0, unmatchedCount: 0, needsRecluster: false }
  }
  const snapshots = loadPanClusterSnapshots(
    db,
    workspaceId,
    rootGroupCode,
    mediaDomain,
    embeddingProfile
  )
  if (snapshots.length === 0) {
    return { absorbedCount: 0, unmatchedCount: newTagKeys.length, needsRecluster: false }
  }

  const tagEmbeddings = new Map<string, number[]>()
  const uniqueKeys = Array.from(new Set(newTagKeys.filter(Boolean)))
  try {
    const CHUNK_SIZE = 200
    for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT tag_key, vector_blob FROM tag_embeddings
           WHERE embedding_profile = ? AND embedding_dim = ? AND tag_key IN (${placeholders})`
        )
        .all(embeddingProfile, embeddingDim, ...chunk) as Array<{
        tag_key: string
        vector_blob: Buffer | Uint8Array | null
      }>
      for (const row of rows) {
        const vec = decodeFloat32Blob(row.vector_blob)
        if (vec && vec.length === embeddingDim) {
          tagEmbeddings.set(row.tag_key, vec)
        }
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[PanClusterPersistence] 写路径增量吸附读取 tag_embeddings 失败:`,
      err
    )
    return { absorbedCount: 0, unmatchedCount: uniqueKeys.length, needsRecluster: false }
  }

  const allActiveKeys = new Set<string>()
  for (const snap of snapshots) {
    for (const k of snap.memberTagKeys) allActiveKeys.add(k)
  }
  for (const k of uniqueKeys) allActiveKeys.add(k)

  const { planClusters, absorbedCount, unmatchedNewKeys } = tryIncrementalCentroidAbsorb(
    snapshots,
    Array.from(allActiveKeys),
    tagEmbeddings,
    threshold
  )
  if (absorbedCount > 0) {
    savePanClusterSnapshots(
      db,
      workspaceId,
      rootGroupCode,
      mediaDomain,
      embeddingProfile,
      planClusters
    )
  }
  return {
    absorbedCount,
    unmatchedCount: unmatchedNewKeys.length,
    needsRecluster: shouldTriggerFullRecluster(unmatchedNewKeys.length, allActiveKeys.size)
  }
}

/**
 * Phase 3：O(K) 质心余弦相似度增量吸附
 * 将新出现的孤立标签与持久化快照簇质心比对，若余弦相似度 >= threshold 则直接吸附至最佳簇。
 */
export function tryIncrementalCentroidAbsorb(
  snapshots: PanClusterSnapshotRecord[],
  activeTagKeys: string[],
  tagEmbeddings: Map<string, number[]>,
  threshold: number = DEFAULT_CENTROID_ABSORB_THRESHOLD
): {
  planClusters: PersistentClusterPlanItem[]
  absorbedCount: number
  unmatchedNewKeys: string[]
} {
  const activeSet = new Set(activeTagKeys)
  const coveredSet = new Set<string>()

  const working: PersistentClusterPlanItem[] = snapshots.map(snap => {
    const keptMembers = snap.memberTagKeys.filter(k => activeSet.has(k))
    for (const k of keptMembers) coveredSet.add(k)
    return {
      clusterId: snap.clusterId,
      folderName: snap.displayName,
      path: normalizeClusterPath(snap.path, snap.displayName),
      conceptCode: snap.conceptCode,
      namingTier: snap.namingTier,
      centroidEmbedding: snap.centroidEmbedding,
      fingerprints: keptMembers
    }
  })

  let absorbedCount = 0
  const unmatchedNewKeys: string[] = []

  for (const key of activeTagKeys) {
    if (coveredSet.has(key)) continue
    const vec = tagEmbeddings.get(key)
    if (!vec || vec.length === 0) {
      unmatchedNewKeys.push(key)
      continue
    }
    let bestIdx = -1
    let bestSim = threshold
    for (let i = 0; i < working.length; i++) {
      const cent = working[i].centroidEmbedding
      if (!cent || cent.length !== vec.length) continue
      const sim = cosineSimilarityDense(vec, cent)
      if (sim >= bestSim) {
        bestSim = sim
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      working[bestIdx].fingerprints.push(key)
      coveredSet.add(key)
      absorbedCount += 1
    } else {
      unmatchedNewKeys.push(key)
    }
  }

  // 若旧快照簇因成员退出（如 OMW 孤儿新增兄弟恢复本体层级）退化至 < 2，
  // 剩余单成员不再保留在成簇集合中，必须计入 unmatchedNewKeys 以触发后台 SWR 重聚
  const planClusters: PersistentClusterPlanItem[] = []
  const unmatchedSet = new Set(unmatchedNewKeys)
  for (const c of working) {
    if (c.fingerprints.length >= 2) {
      planClusters.push(c)
    } else {
      for (const orphanKey of c.fingerprints) {
        if (!unmatchedSet.has(orphanKey)) {
          unmatchedSet.add(orphanKey)
          unmatchedNewKeys.push(orphanKey)
        }
      }
    }
  }

  return {
    planClusters,
    absorbedCount,
    unmatchedNewKeys
  }
}

/**
 * 判断是否达到后台异步全量重聚阈值（Spec §2.4：未归类新增 >= 10 或占比 >= 20%）
 */
export function shouldTriggerFullRecluster(
  unmatchedNewCount: number,
  totalActiveCount: number
): boolean {
  if (unmatchedNewCount <= 0 || totalActiveCount <= 0) return false
  if (unmatchedNewCount >= RECLUSTER_MIN_UNMATCHED_COUNT) return true
  return unmatchedNewCount / totalActiveCount >= RECLUSTER_MAX_UNMATCHED_RATIO
}

/**
 * 强约束执行用户显式覆盖（用户意图永不被自动聚类覆写）：
 * 1. split：拆散目标自动簇，释放成员平铺；
 * 2. pin：确保被锁定的分组及其成员 100% 保留，不受自动聚类重划影响；
 * 3. move_member：将指定成员强制迁出原簇并归入目标簇；
 * 4. rename：强制覆写目标簇展示名称并标记 isUserRenamed。
 */
export function applyUserClusterOverrides(
  clusters: PersistentClusterPlanItem[],
  overrides: UserClusterOverrideRecord[],
  rootGroupCode: string,
  mediaDomain: string,
  activeTagKeySet?: Set<string>
): PersistentClusterPlanItem[] {
  if (!overrides || overrides.length === 0) {
    return clusters
  }

  // 深拷贝避免污染缓存对象
  let working: PersistentClusterPlanItem[] = clusters.map(c => {
    const normPath = normalizeClusterPath(c.path, c.folderName)
    return {
      ...c,
      path: normPath,
      clusterId:
        c.clusterId ||
        buildStableClusterId(rootGroupCode, mediaDomain, c.folderName, c.conceptCode, normPath),
      fingerprints: [...c.fingerprints]
    }
  })

  const matchesTarget = (c: PersistentClusterPlanItem, targetId: string): boolean => {
    if (!targetId) return false
    if (c.clusterId === targetId) return true
    if (c.folderName === targetId) return true
    if (c.conceptCode && c.conceptCode === targetId) return true
    return false
  }

  // 1. split：移除被用户拆分的自动簇
  const splitTargets = new Set(
    overrides.filter(o => o.overrideType === 'split').map(o => o.targetClusterId)
  )
  if (splitTargets.size > 0) {
    working = working.filter(c => !Array.from(splitTargets).some(t => matchesTarget(c, t)))
  }

  // 2. pin：锁定指定簇及成员（若自动聚类已重划或拆散，强行恢复并剥离其他簇中的重复成员）
  for (const ov of overrides) {
    if (ov.overrideType !== 'pin') continue
    if (ov.payload.pinnedMediaDomain && ov.payload.pinnedMediaDomain !== mediaDomain) continue
    const rawMembers = Array.isArray(ov.payload.pinnedMemberKeys) ? ov.payload.pinnedMemberKeys : []
    const validMembers = activeTagKeySet
      ? rawMembers.filter(k => activeTagKeySet.has(k))
      : rawMembers
    if (validMembers.length === 0) continue

    const memberSet = new Set(validMembers)
    // 从其他非目标簇中移出被锁定的成员，避免重复归属
    for (const c of working) {
      if (!matchesTarget(c, ov.targetClusterId)) {
        c.fingerprints = c.fingerprints.filter(fp => !memberSet.has(fp))
      }
    }
    const existing = working.find(c => matchesTarget(c, ov.targetClusterId))
    if (existing) {
      const merged = Array.from(new Set([...validMembers, ...existing.fingerprints]))
      existing.fingerprints = merged
      existing.isPinned = true
      if (ov.payload.pinnedDisplayName) {
        existing.folderName = ov.payload.pinnedDisplayName
        if (Array.isArray(existing.path) && existing.path.length > 0) {
          existing.path = normalizeClusterPath(
            [...existing.path.slice(0, -1), ov.payload.pinnedDisplayName],
            ov.payload.pinnedDisplayName
          )
        } else {
          existing.path = [ov.payload.pinnedDisplayName]
        }
      }
    } else if (validMembers.length >= 2) {
      const pinnedName = ov.payload.pinnedDisplayName || ov.targetClusterId
      working.push({
        clusterId: ov.targetClusterId,
        folderName: pinnedName,
        path: [pinnedName],
        namingTier: 'consensus',
        isPinned: true,
        fingerprints: validMembers
      })
    }
  }

  // 3. move_member：强制迁移单个标签成员到目标簇
  for (const ov of overrides) {
    if (ov.overrideType !== 'move_member') continue
    const memberKey = ov.payload.memberKey
    const destId = ov.payload.destinationClusterId || ov.targetClusterId
    if (!memberKey || !destId) continue
    if (activeTagKeySet && !activeTagKeySet.has(memberKey)) continue

    for (const c of working) {
      c.fingerprints = c.fingerprints.filter(fp => fp !== memberKey)
    }
    const dest = working.find(c => matchesTarget(c, destId))
    if (dest) {
      dest.fingerprints.push(memberKey)
    } else {
      working.push({
        clusterId: destId,
        folderName: ov.payload.destinationDisplayName || destId,
        namingTier: 'consensus',
        fingerprints: [memberKey]
      })
    }
  }

  // 4. rename：最后应用重命名（覆盖自动名或 pin 默认名，并同步覆写 path 末段防止名实分裂）
  for (const ov of overrides) {
    if (ov.overrideType !== 'rename') continue
    const newName = ov.payload.newName?.trim()
    if (!newName) continue
    for (const c of working) {
      if (matchesTarget(c, ov.targetClusterId)) {
        c.folderName = newName
        if (Array.isArray(c.path) && c.path.length > 0) {
          c.path = normalizeClusterPath([...c.path.slice(0, -1), newName], newName)
        } else {
          c.path = [newName]
        }
        c.isUserRenamed = true
      }
    }
  }

  return working.filter(c => c.fingerprints.length >= 2 || c.isPinned)
}
