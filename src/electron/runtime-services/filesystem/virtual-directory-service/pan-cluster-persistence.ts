/**
 * Phase 3：泛维度聚类写路径快照持久化、O(K) 质心增量吸附与用户显式覆盖强约束引擎
 *
 * 架构红线：
 * - 所有向量列（centroid_blob）仅存本地 SQLite，严禁同步至云端 Supabase；
 * - 遵循「用户显式意图优先」铁律：user_cluster_overrides（rename / pin / split / move_member）
 *   永不被自动聚类覆写；
 * - 防御性兼容轻量测试内存库：若目标表不存在或字段不全，安全降级返回空结果，不阻塞读路径。
 */

export type UserClusterOverrideType = 'rename' | 'pin' | 'split' | 'move_member'

export interface PanClusterSnapshotRecord {
  workspaceId: string
  rootGroupCode: string
  mediaDomain: string
  clusterId: string
  conceptCode?: string
  displayName: string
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
    memberKey?: string
    destinationClusterId?: string
    destinationDisplayName?: string
  }
  updatedAt: number
}

export interface PersistentClusterPlanItem {
  clusterId?: string
  folderName: string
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
export const DEFAULT_CENTROID_ABSORB_THRESHOLD = 0.72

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
 * 构建确定性 cluster_id（用于快照与用户覆盖跨重聚稳定锚定）
 */
export function buildStableClusterId(
  rootGroupCode: string,
  mediaDomain: string,
  folderName: string,
  conceptCode?: string
): string {
  const anchor = (conceptCode || folderName || '').trim().toLowerCase()
  return `${rootGroupCode}::${mediaDomain}::${anchor}`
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
    const rows = db
      .prepare(
        `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
                display_name, naming_tier, centroid_blob, member_tag_keys_json,
                embedding_profile, updated_at
         FROM pan_cluster_snapshots
         WHERE workspace_id = ? AND root_group_code = ? AND media_domain = ? AND embedding_profile = ?`
      )
      .all(workspaceId, rootGroupCode, mediaDomain, embeddingProfile) as Array<Record<string, any>>

    if (!Array.isArray(rows) || rows.length === 0) return []
    const result: PanClusterSnapshotRecord[] = []
    for (const row of rows) {
      let memberTagKeys: string[] = []
      try {
        const parsed = JSON.parse(String(row.member_tag_keys_json || '[]'))
        if (Array.isArray(parsed)) {
          memberTagKeys = parsed.map(String).filter(Boolean)
        }
      } catch {
        memberTagKeys = []
      }
      if (memberTagKeys.length === 0) continue
      result.push({
        workspaceId: String(row.workspace_id),
        rootGroupCode: String(row.root_group_code),
        mediaDomain: String(row.media_domain),
        clusterId: String(row.cluster_id),
        conceptCode: row.concept_code ? String(row.concept_code) : undefined,
        displayName: String(row.display_name),
        namingTier: (row.naming_tier || 'consensus') as PanClusterSnapshotRecord['namingTier'],
        centroidEmbedding: decodeFloat32Blob(row.centroid_blob),
        memberTagKeys,
        embeddingProfile: String(row.embedding_profile),
        updatedAt: Number(row.updated_at || 0)
      })
    }
    return result
  } catch {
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
    const delStmt = db.prepare(
      `DELETE FROM pan_cluster_snapshots
       WHERE workspace_id = ? AND root_group_code = ? AND media_domain = ?`
    )
    const insStmt = db.prepare(
      `INSERT OR REPLACE INTO pan_cluster_snapshots (
         workspace_id, root_group_code, media_domain, cluster_id, concept_code,
         display_name, naming_tier, centroid_blob, member_tag_keys_json,
         embedding_profile, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const runBatch = () => {
      delStmt.run(workspaceId, rootGroupCode, mediaDomain)
      for (const c of clusters) {
        if (!c.fingerprints || c.fingerprints.length < 2) continue
        const clusterId =
          c.clusterId ||
          buildStableClusterId(rootGroupCode, mediaDomain, c.folderName, c.conceptCode)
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
          embeddingProfile,
          now
        )
      }
    }
    if (typeof db.transaction === 'function') {
      db.transaction(runBatch)()
    } else {
      runBatch()
    }
  } catch {
    // 忽略轻量测试内存库未建表错误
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
      } catch {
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
  } catch {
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
      JSON.stringify(override.payload || {}),
      override.updatedAt ?? Date.now()
    )
    return true
  } catch {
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
  } catch {
    return false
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

  return {
    planClusters: working.filter(c => c.fingerprints.length >= 2),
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
  let working: PersistentClusterPlanItem[] = clusters.map(c => ({
    ...c,
    clusterId:
      c.clusterId || buildStableClusterId(rootGroupCode, mediaDomain, c.folderName, c.conceptCode),
    fingerprints: [...c.fingerprints]
  }))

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
    const rawMembers = Array.isArray(ov.payload.pinnedMemberKeys)
      ? ov.payload.pinnedMemberKeys
      : []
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
      }
    } else if (validMembers.length >= 2) {
      working.push({
        clusterId: ov.targetClusterId,
        folderName: ov.payload.pinnedDisplayName || ov.targetClusterId,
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

  // 4. rename：最后应用重命名（覆盖自动名或 pin 默认名）
  for (const ov of overrides) {
    if (ov.overrideType !== 'rename') continue
    const newName = ov.payload.newName?.trim()
    if (!newName) continue
    for (const c of working) {
      if (matchesTarget(c, ov.targetClusterId)) {
        c.folderName = newName
        c.isUserRenamed = true
      }
    }
  }

  return working.filter(c => c.fingerprints.length >= 2 || c.isPinned)
}
