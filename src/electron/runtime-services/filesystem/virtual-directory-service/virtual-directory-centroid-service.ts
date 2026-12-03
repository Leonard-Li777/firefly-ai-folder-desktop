/**
 * VirtualDirectoryCentroidService (V3 §5.3 / T9 / AC-9)
 *
 * 负责虚拟目录叶节点质心固化（`virtual_directory_centroids` 本地派生表）、
 * 新文件到达 `ready` / `visual_only` 终态时的增量自动归档路由（余弦相似度 ≥ 阈值入匹配目录，
 * 否则入 `SENTINEL_NAMES.UNCLASSIFIED`），以及子节点重命名/删除时的质心级联维护。
 */
import type Database from 'better-sqlite3'
import { LogCategory, logger, SENTINEL_NAMES } from '@firefly/shared'
import {
  resolveHardAxisBucket,
  type ClusterIntentAxis,
  type IntentFileRecord
} from './smart-cluster-intent-planner'

export const DEFAULT_CENTROID_SIMILARITY_THRESHOLD = 0.68

export interface LeafCentroidInput {
  relativePath: string
  embeddings: number[][]
}

export interface SaveCentroidsParams {
  workspaceId: number
  virtualDirectoryId: number
  leafClusters: LeafCentroidInput[]
  embeddingProfile: string
  embeddingDim: number
  intentConfig?: Record<string, unknown> | null
  similarityThreshold?: number
  autoRouteEnabled: boolean
}

export interface AutoRouteFileParams {
  workspaceId: number
  fileId: number
  fileFingerprint: string
  canonicalVectorState: 'ready' | 'visual_only' | string | null
  fileEmbedding: number[] | Float32Array | null
  embeddingProfile: string
  embeddingDim: number
  /** V3 §5.3：显式轴优先路由所需文件元数据（缺省时自动按 fileId 从本地 SQLite 回查基础列） */
  fileRecord?: Partial<IntentFileRecord> | null
}

export interface AutoRouteOutcome {
  virtualDirectoryId: number
  routedPath: string
  matchedBy: 'explicit_axis' | 'centroid' | 'unclassified'
  similarity: number
}

interface CentroidRow {
  id: number
  virtual_directory_id: number
  relative_path: string
  embedding_profile: string
  embedding_dim: number
  centroid_blob: Buffer
  intent_config_json: string | null
  similarity_threshold: number
}

export function l2NormalizeVector(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length)
  let normSq = 0
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0
    out[i] = v
    normSq += v * v
  }
  if (normSq > 1e-12) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < out.length; i++) {
      out[i] *= inv
    }
  }
  return out
}

export function computeNormalizedCentroid(
  embeddings: number[][],
  dim: number
): Float32Array | null {
  if (!embeddings.length || dim <= 0) return null
  const sum = new Float32Array(dim)
  let validCount = 0
  for (const emb of embeddings) {
    if (!emb || emb.length !== dim) continue
    for (let i = 0; i < dim; i++) {
      sum[i] += emb[i]
    }
    validCount++
  }
  if (validCount === 0) return null
  return l2NormalizeVector(sum)
}

export function encodeCentroidBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function decodeCentroidBlob(blob: Buffer | Uint8Array): Float32Array {
  const copy = Buffer.from(blob)
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4))
}

export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return -1
  let dot = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
  }
  return Math.max(-1, Math.min(1, dot))
}

function normalizeRelPath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
}

/**
 * 固化虚拟目录各叶节点的 L2 归一化质心向量至 `virtual_directory_centroids`
 */
export function saveCentroidsForVirtualDirectory(
  db: Database.Database,
  params: SaveCentroidsParams
): number {
  const {
    workspaceId,
    virtualDirectoryId,
    leafClusters,
    embeddingProfile,
    embeddingDim,
    intentConfig = null,
    similarityThreshold = DEFAULT_CENTROID_SIMILARITY_THRESHOLD,
    autoRouteEnabled
  } = params

  const intentJson = intentConfig ? JSON.stringify(intentConfig) : null
  const autoFlag = autoRouteEnabled ? 1 : 0
  const threshold = Number.isFinite(similarityThreshold)
    ? Math.max(0.1, Math.min(0.99, similarityThreshold))
    : DEFAULT_CENTROID_SIMILARITY_THRESHOLD

  const runTx = db.transaction(() => {
    db.prepare('DELETE FROM virtual_directory_centroids WHERE virtual_directory_id = ?').run(
      virtualDirectoryId
    )
    const insertStmt = db.prepare(
      `INSERT INTO virtual_directory_centroids (
        workspace_id,
        virtual_directory_id,
        relative_path,
        embedding_profile,
        embedding_dim,
        centroid_blob,
        intent_config_json,
        similarity_threshold,
        auto_route_enabled,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
    )

    let saved = 0
    for (const leaf of leafClusters) {
      const rel = normalizeRelPath(leaf.relativePath)
      if (!rel || rel === SENTINEL_NAMES.UNCLASSIFIED) continue
      const centroid = computeNormalizedCentroid(leaf.embeddings, embeddingDim)
      if (!centroid) continue
      insertStmt.run(
        workspaceId,
        virtualDirectoryId,
        rel,
        embeddingProfile,
        embeddingDim,
        encodeCentroidBlob(centroid),
        intentJson,
        threshold,
        autoFlag
      )
      saved++
    }
    return saved
  })

  return runTx()
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

type HardClusterIntentAxis = Exclude<ClusterIntentAxis, 'project'>

function parseExplicitAxesFromIntentJson(intentJson: string | null): HardClusterIntentAxis[] {
  if (!intentJson) return []
  try {
    const parsed = JSON.parse(intentJson) as { axes?: unknown }
    if (!parsed || !Array.isArray(parsed.axes)) return []
    const validAxes = new Set<string>([
      'file_type',
      'year',
      'year_month',
      'author',
      'location',
      'color',
      'language'
    ])
    return parsed.axes.filter(
      (a): a is HardClusterIntentAxis => typeof a === 'string' && validAxes.has(a)
    )
  } catch {
    return []
  }
}

function resolveIntentFileRecordFromDb(
  db: Database.Database,
  fileId: number,
  fileFingerprint: string,
  provided?: Partial<IntentFileRecord> | null
): IntentFileRecord | null {
  if (provided && (provided.name || provided.path || provided.createdAt || provided.language)) {
    return {
      id: provided.id ?? fileId,
      fileFingerprint: provided.fileFingerprint ?? fileFingerprint,
      name: provided.name ?? provided.rawName ?? '',
      rawName: provided.rawName ?? provided.name ?? '',
      path: provided.path ?? '',
      createdAt: provided.createdAt ?? null,
      modifiedAt: provided.modifiedAt ?? null,
      author: provided.author ?? null,
      fileGroup: provided.fileGroup ?? null,
      language: provided.language ?? null,
      location: provided.location ?? null,
      color: provided.color ?? null
    }
  }
  try {
    const row = db
      .prepare(
        `SELECT wf.id, wf.path, wf.name, wf.modified_at,
                f.smart_name, f.author, f.file_group, f.created_at, f.language
         FROM workspace_files wf
         LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
         WHERE wf.id = ?
         LIMIT 1`
      )
      .get(fileId) as
      | {
          id: number
          path: string
          name: string
          modified_at?: string | number | null
          smart_name?: string | null
          author?: string | null
          file_group?: string | null
          created_at?: string | number | null
          language?: string | null
        }
      | undefined
    if (!row) return null
    return {
      id: row.id,
      fileFingerprint,
      name: row.smart_name || row.name || '',
      rawName: row.name || '',
      path: row.path || '',
      createdAt: row.created_at ?? null,
      modifiedAt: row.modified_at ?? null,
      author: row.author ?? null,
      fileGroup: row.file_group ?? null,
      language: row.language ?? null,
      location: provided?.location ?? null,
      color: provided?.color ?? null
    }
  } catch {
    return null
  }
}

/**
 * 增量自动归档路由（AC-9）：
 * - 仅响应 `ready` 与 `visual_only` 终态，确保无字图片不被遗漏；
 * - V3 §5.3：优先按固化的 `intent_config_json` 显式组织轴路由，未命中时再走余弦质心兜底；
 * - 嵌入档位或维度不匹配时安全跳过并记录 `logger.warn`，严禁跨空间混算或崩溃；
 * - 同一 SQLite 事务内先删旧映射再写新路径，彻底杜绝文件重分析后双写。
 */
export function routeFileToAutoVirtualDirectories(
  db: Database.Database,
  params: AutoRouteFileParams
): AutoRouteOutcome[] {
  const {
    workspaceId,
    fileId,
    fileFingerprint,
    canonicalVectorState,
    fileEmbedding,
    embeddingProfile,
    embeddingDim,
    fileRecord
  } = params

  if (canonicalVectorState !== 'ready' && canonicalVectorState !== 'visual_only') {
    return []
  }

  const rows = db
    .prepare(
      `SELECT id, virtual_directory_id, relative_path, embedding_profile, embedding_dim,
              centroid_blob, intent_config_json, similarity_threshold
       FROM virtual_directory_centroids
       WHERE workspace_id = ? AND auto_route_enabled = 1
       ORDER BY virtual_directory_id ASC, relative_path ASC`
    )
    .all(workspaceId) as CentroidRow[]

  if (rows.length === 0) return []

  const hasValidVec =
    fileEmbedding !== null &&
    fileEmbedding !== undefined &&
    fileEmbedding.length === embeddingDim &&
    embeddingDim > 0
  const normFileVec = hasValidVec ? l2NormalizeVector(fileEmbedding!) : null

  let lazyIntentRecord: IntentFileRecord | null | undefined

  const byVdir = new Map<number, CentroidRow[]>()
  for (const r of rows) {
    const list = byVdir.get(r.virtual_directory_id) || []
    list.push(r)
    byVdir.set(r.virtual_directory_id, list)
  }

  const outcomes: AutoRouteOutcome[] = []
  const deleteOldStmt = db.prepare(
    'DELETE FROM virtual_directory_files WHERE virtual_directory_id = ? AND file_id = ?'
  )
  const insertNewStmt = db.prepare(
    `INSERT INTO virtual_directory_files (
      virtual_directory_id, file_id, file_fingerprint, relative_path, meta
    ) VALUES (?, ?, ?, ?, '{}')`
  )

  const writeMappingTx = db.transaction((vdirId: number, targetRelPath: string) => {
    deleteOldStmt.run(vdirId, fileId)
    insertNewStmt.run(vdirId, fileId, fileFingerprint, targetRelPath)
  })

  for (const [vdirId, centroids] of byVdir.entries()) {
    // 1. V3 §5.3：优先按固化的显式轴配置路由
    const explicitAxes = parseExplicitAxesFromIntentJson(
      centroids.find(c => Boolean(c.intent_config_json))?.intent_config_json ?? null
    )
    let candidateCentroids = centroids
    let exactAxisPath: string | null = null
    if (explicitAxes.length > 0) {
      if (lazyIntentRecord === undefined) {
        lazyIntentRecord = resolveIntentFileRecordFromDb(db, fileId, fileFingerprint, fileRecord)
      }
      if (lazyIntentRecord) {
        const axisSegments = explicitAxes
          .map(axis => resolveHardAxisBucket(axis, lazyIntentRecord!))
          .filter(Boolean)
        if (axisSegments.length > 0) {
          const axisPrefix = normalizeRelPath(axisSegments.join('/'))
          const underAxis = centroids.filter(
            c => c.relative_path === axisPrefix || c.relative_path.startsWith(`${axisPrefix}/`)
          )
          const hasExactCentroid = centroids.some(c => c.relative_path === axisPrefix)
          // 纯显式轴（精确命中或尚无二级子簇时）：直接归入显式轴目标路径
          if (hasExactCentroid && underAxis.length === 1) {
            writeMappingTx(vdirId, axisPrefix)
            outcomes.push({
              virtualDirectoryId: vdirId,
              routedPath: axisPrefix,
              matchedBy: 'explicit_axis',
              similarity: 1
            })
            continue
          }
          if (underAxis.length > 0) {
            candidateCentroids = underAxis
            exactAxisPath = hasExactCentroid ? axisPrefix : null
          } else {
            // 新文件的显式轴桶尚未存在于历史质心中（如新年份 2026）：直接按显式轴路径归档
            writeMappingTx(vdirId, axisPrefix)
            outcomes.push({
              virtualDirectoryId: vdirId,
              routedPath: axisPrefix,
              matchedBy: 'explicit_axis',
              similarity: 1
            })
            continue
          }
        }
      }
    }

    let bestPath: string | null = null
    let bestSim = -1
    let threshold = DEFAULT_CENTROID_SIMILARITY_THRESHOLD
    let mismatchSkipped = 0
    let compatibleCount = 0

    for (const c of candidateCentroids) {
      if (c.embedding_profile !== embeddingProfile || c.embedding_dim !== embeddingDim) {
        mismatchSkipped++
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[AutoRoute] 质心维度/档位不匹配，已安全跳过 (vdirId=${vdirId}, path=${c.relative_path}, expected=${c.embedding_profile}:${c.embedding_dim}, actual=${embeddingProfile}:${embeddingDim})`
        )
        continue
      }
      threshold = Number.isFinite(c.similarity_threshold)
        ? c.similarity_threshold
        : DEFAULT_CENTROID_SIMILARITY_THRESHOLD

      if (!normFileVec) {
        compatibleCount++
        continue
      }
      const centroidVec = decodeCentroidBlob(c.centroid_blob)
      if (centroidVec.length !== normFileVec.length) {
        mismatchSkipped++
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[AutoRoute] 质心二进制长度异常，已安全跳过 (vdirId=${vdirId}, expected_dim=${normFileVec.length}, actual_dim=${centroidVec.length})`
        )
        continue
      }
      compatibleCount++
      const sim = cosineSimilarityNormalized(normFileVec, centroidVec)
      if (sim > bestSim) {
        bestSim = sim
        bestPath = c.relative_path
      }
    }

    // 全部质心均与当前档位/维度不匹配（如刚切换嵌入模型待重建或 BLOB 异常）时跳过自动写入
    if (compatibleCount === 0 && mismatchSkipped > 0) {
      continue
    }

    const matched = bestPath !== null && bestSim >= threshold
    const routedPath = matched
      ? bestPath!
      : exactAxisPath ?? SENTINEL_NAMES.UNCLASSIFIED
    const matchedBy: AutoRouteOutcome['matchedBy'] = matched
      ? 'centroid'
      : exactAxisPath
        ? 'explicit_axis'
        : 'unclassified'

    writeMappingTx(vdirId, routedPath)
    outcomes.push({
      virtualDirectoryId: vdirId,
      routedPath,
      matchedBy,
      similarity: matched
        ? Math.round(bestSim * 1000) / 1000
        : matchedBy === 'explicit_axis'
          ? 1
          : 0
    })
  }

  return outcomes
}

/**
 * 虚拟目录子节点重命名时级联更新质心路径，防止路由到幽灵旧路径（V3 §7）
 */
export function cascadeRenameCentroidPath(
  db: Database.Database,
  virtualDirectoryId: number,
  oldRelativePath: string,
  newRelativePath: string
): number {
  const oldNorm = normalizeRelPath(oldRelativePath)
  const newNorm = normalizeRelPath(newRelativePath)
  if (!oldNorm || !newNorm || oldNorm === newNorm) return 0

  try {
    const escapedOldPrefix = `${escapeSqlLikePattern(oldNorm)}/%`
    const tx = db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT id, relative_path FROM virtual_directory_centroids
           WHERE virtual_directory_id = ?
             AND (relative_path = ? OR relative_path LIKE ? ESCAPE '\\')`
        )
        .all(virtualDirectoryId, oldNorm, escapedOldPrefix) as Array<{
        id: number
        relative_path: string
      }>

      const updateStmt = db.prepare(
        'UPDATE virtual_directory_centroids SET relative_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
      )
      for (const row of rows) {
        const updated =
          row.relative_path === oldNorm
            ? newNorm
            : `${newNorm}${row.relative_path.slice(oldNorm.length)}`
        updateStmt.run(updated, row.id)
      }
      return rows.length
    })
    return tx()
  } catch (err: any) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      `[AutoRoute] 级联重命名质心路径失败 (vdirId=${virtualDirectoryId}, ${oldNorm} -> ${newNorm}): ${err?.message ?? err}`
    )
    throw err
  }
}

/**
 * 虚拟目录子节点删除时级联清理质心记录，防止新文件路由到已删除幽灵路径（AC-9）
 */
export function cascadeDeleteCentroidPath(
  db: Database.Database,
  virtualDirectoryId: number,
  deletedRelativePath: string
): number {
  const delNorm = normalizeRelPath(deletedRelativePath)
  if (!delNorm) return 0

  try {
    const escapedDelPrefix = `${escapeSqlLikePattern(delNorm)}/%`
    const tx = db.transaction(() => {
      const info = db
        .prepare(
          `DELETE FROM virtual_directory_centroids
           WHERE virtual_directory_id = ?
             AND (relative_path = ? OR relative_path LIKE ? ESCAPE '\\')`
        )
        .run(virtualDirectoryId, delNorm, escapedDelPrefix)
      return info.changes
    })
    return tx()
  } catch (err: any) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      `[AutoRoute] 级联删除质心路径失败 (vdirId=${virtualDirectoryId}, ${delNorm}): ${err?.message ?? err}`
    )
    throw err
  }
}
