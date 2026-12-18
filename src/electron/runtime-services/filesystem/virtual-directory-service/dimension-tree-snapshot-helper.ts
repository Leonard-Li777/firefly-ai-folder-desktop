/**
 * 维度树首屏加载极致提速与持久化 SWR 快照核心辅助模块
 *
 * 承载职责（对应 Spec v1.3 §2.1 / §2.2 / §2.3 / §3.1 / §3.2）：
 * 1. SHOW_MISSING_FILES 与工作区根路径/子目录作用域的单一事实源解析；
 * 2. 维度树与 analyzedFilesCount 同源 WHERE 作用域构建器（消除双轨计数漂移）；
 * 3. 8 维归一化 scope_key 生成与持久化快照硬绕过门禁（includeAllPresetTags / selectedTags）；
 * 4. system_config.dimension_tree_rev 读取与 dimension_tree_snapshots 异步 zlib 压缩读写（>4MB 守卫）；
 * 5. 主进程向渲染层推送 analyzed-directory/dimension-groups-patched 单向补丁事件。
 */
import path from 'path'
import zlib from 'zlib'
import { promisify } from 'util'
import type Database from 'better-sqlite3'
import type {
  DimensionGroup,
  DimensionGroupsPatchEvent,
  DimensionTag,
  GetDimensionGroupsOptions
} from '@firefly/types'
import {
  LogCategory,
  logger,
  isPathEqual,
  isSubPath,
  normalizeForCache,
  stripTrailingSlash
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { escapeLikePrefixWindows, normalizeCodePath } from './tag-tree-query-path-utils'
import {
  applyUserClusterOverrides,
  loadUserClusterOverrides,
  shouldTriggerFullRecluster,
  resolvePanClusterSnapshotProfileKey,
  type PanClusterSnapshotRecord,
  type PersistentClusterPlanItem
} from './pan-cluster-persistence'

const deflateAsync = promisify(zlib.deflate)
const inflateAsync = promisify(zlib.inflate)

/** 持久化快照契约版本：结构升级时递增即可自动淘汰旧快照（v4 透传 Omni 物理 codePaths 修复自愈/合并/裁剪节点筛选空列表） */
export const DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG = 'dim_tree_snap_v4'
/** 单条持久化快照压缩后体积上限（4MB，超限跳过落盘并记 warn） */
export const DIMENSION_TREE_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024

export interface EffectiveWorkspaceScope {
  /** 解析后的数字或字符串工作区 ID（尽量回填 workspaces.workspace_id） */
  workspaceId?: number
  /** 仅当请求路径是工作区的真子目录（isSubPath）时非空；工作区根路径时恒为 undefined */
  effectiveSubDirectoryPath?: string
  /** 原始归一化路径，用于生成 scope_key */
  normalizedDirPath: string
}

export interface SnapshotPayloadData {
  groups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  analyzedFilesCount?: number
  /** 随快照一体化持久化的泛维度聚类与本体原型吸附有向边（parentCode -> memberCodes），用于冷启动 SWR 秒开后原地水合 _panClusterChildrenMap */
  panClusterEdges?: Record<string, string[]>
}

/**
 * 将内存 _panClusterChildrenMap 序列化为可落盘 JSON 对象
 */
export function serializePanClusterEdges(
  map?: Map<string, Set<string>> | null
): Record<string, string[]> | undefined {
  if (!(map instanceof Map) || map.size === 0) return undefined
  const out: Record<string, string[]> = {}
  for (const [parentKey, children] of map.entries()) {
    if (!parentKey || !(children instanceof Set) || children.size === 0) continue
    out[parentKey] = Array.from(children)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 将持久化或重建的聚类有向边合并水合进目标 Map（_panClusterChildrenMap）
 */
export function mergePanClusterEdgesIntoMap(
  target: Map<string, Set<string>>,
  edges?: Record<string, string[]> | Map<string, Set<string>> | null
): void {
  if (!edges) return
  if (edges instanceof Map) {
    for (const [parentKey, children] of edges.entries()) {
      if (!parentKey || !(children instanceof Set) || children.size === 0) continue
      let set = target.get(parentKey)
      if (!set) {
        set = new Set<string>()
        target.set(parentKey, set)
      }
      for (const c of children) {
        if (c) set.add(c)
      }
    }
    return
  }
  for (const [parentKey, children] of Object.entries(edges)) {
    if (!parentKey || !Array.isArray(children) || children.length === 0) continue
    let set = target.get(parentKey)
    if (!set) {
      set = new Set<string>()
      target.set(parentKey, set)
    }
    for (const c of children) {
      if (c) set.add(c)
    }
  }
}

/**
 * 兼容旧版无 panClusterEdges 字段的持久化快照：
 * 线性扫描 groups 中带 isClusterNode / isPanCluster / clusterId / isClusterAbsorbed 或 .cluster_ 标记的节点与 viaParentCode 重建边表，
 * 并沿本体祖先 viaParentCode 向上回溯补齐本体原型吸附传递边（对齐 ontology-cluster-fusion.ts:760-791）。
 */
export function extractPanClusterEdgesFromGroups(
  groups: DimensionGroup[]
): Record<string, string[]> {
  const edgeMap = new Map<string, Set<string>>()
  const addEdge = (parentKey: string | undefined, childKey: string | undefined) => {
    if (!parentKey || !childKey || parentKey === childKey) return
    let set = edgeMap.get(parentKey)
    if (!set) {
      set = new Set<string>()
      edgeMap.set(parentKey, set)
    }
    set.add(childKey)
  }

  for (const g of groups || []) {
    if (!Array.isArray(g.tags) || g.tags.length === 0) continue
    const rootCode = g.code || ''
    const clusterParentCodes = new Set<string>()
    const tagByCode = new Map<string, DimensionTag>()

    for (const t of g.tags) {
      const meta = (t as any).meta
      const code = t.code || ''
      if (code) tagByCode.set(code, t)
      const isCluster =
        Boolean(meta?.isClusterNode || meta?.isPanCluster || meta?.clusterId) ||
        code.includes('.cluster_') ||
        Boolean(t.codePath && t.codePath.includes('.cluster_'))
      if (isCluster && code) {
        clusterParentCodes.add(code)
      }
    }

    const propagateAncestors = (startParentCode: string) => {
      let curCode = startParentCode
      const visited = new Set<string>([curCode])
      while (curCode && curCode !== rootCode) {
        const curNode = tagByCode.get(curCode)
        const upper = curNode?.viaParentCode
        if (!upper || upper === rootCode || visited.has(upper)) break
        visited.add(upper)
        addEdge(upper, curCode)
        curCode = upper
      }
    }

    for (const t of g.tags) {
      const meta = (t as any).meta
      const parentCode = t.viaParentCode
      if (!parentCode) continue
      const isAbsorbed = Boolean(meta?.isClusterAbsorbed)
      if (clusterParentCodes.has(parentCode) || parentCode.includes('.cluster_') || isAbsorbed) {
        if (t.code) addEdge(parentCode, t.code)
        if (t.tagValue && t.tagValue !== t.code) addEdge(parentCode, t.tagValue)
        // 沿 viaParentCode 向上补齐 L1/L2 多级簇及本体原型吸附祖先传递边
        propagateAncestors(parentCode)
      }
    }
  }

  return serializePanClusterEdges(edgeMap) || {}
}

/**
 * 冷路径纯 SQL 兜底（仅当进程重启后未拉取维度树即直接调用标签筛选且内存 _panClusterChildrenMap 未命中时触发）：
 * 从 pan_cluster_snapshots 加载快照并叠加 user_cluster_overrides（rename / move_member / split / pin），
 * 按 cluster_id / display_name / cluster_path_json 前缀还原最新有效成员 tag_code。
 */
export function resolvePanClusterMemberCodesFromDb(
  db: Database.Database,
  tag: {
    code?: string
    tagValue?: string
    codePath?: string
    meta?: { clusterId?: string; isClusterNode?: boolean; isPanCluster?: boolean }
  },
  workspaceId?: number | string,
  embeddingProfile?: string
): string[] {
  const targetClusterId = tag.meta?.clusterId || tag.code || ''
  const targetName = tag.tagValue || ''
  if (!targetClusterId && !targetName) return []

  const rawEmb = embeddingProfile || resolveActiveEmbeddingProfileKey()
  const snapshotEmb = resolvePanClusterSnapshotProfileKey(rawEmb)
  const exactIdMemberSet = new Set<string>()
  const fallbackMemberSet = new Set<string>()
  try {
    const wsStr =
      workspaceId !== undefined && workspaceId !== null && `${workspaceId}` !== ''
        ? String(workspaceId)
        : undefined
    const queryByProfile = (profile: string): Array<Record<string, any>> =>
      (wsStr
        ? db
            .prepare(
              `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
                      display_name, naming_tier, member_tag_keys_json, cluster_path_json
               FROM pan_cluster_snapshots
               WHERE workspace_id = ? AND embedding_profile = ?`
            )
            .all(wsStr, profile)
        : db
            .prepare(
              `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
                      display_name, naming_tier, member_tag_keys_json, cluster_path_json
               FROM pan_cluster_snapshots
               WHERE embedding_profile = ?`
            )
            .all(profile)) as Array<Record<string, any>>

    // 优先精准读取归一化后的 snapshotEmb 快照；仅当无记录时再回退历史 rawEmb，避免新旧两套 profile 混桶
    let rows = queryByProfile(snapshotEmb)
    if (rows.length === 0 && rawEmb !== snapshotEmb) {
      rows = queryByProfile(rawEmb)
    }

    // 按 (workspace_id, root_group_code, media_domain) 三元组分桶并叠加 user_cluster_overrides（避免多 media_domain 同桶混用丢 pin）
    const rowsByScope = new Map<string, Array<Record<string, any>>>()
    for (const r of rows) {
      const scopeBucketKey = `${String(r.workspace_id || '')}::${String(r.root_group_code || '')}::${String(r.media_domain || 'general')}`
      let list = rowsByScope.get(scopeBucketKey)
      if (!list) {
        list = []
        rowsByScope.set(scopeBucketKey, list)
      }
      list.push(r)
    }

    for (const scopedRows of rowsByScope.values()) {
      const rWsId = String(scopedRows[0].workspace_id || '')
      const rRootCode = String(scopedRows[0].root_group_code || '')
      const rDomain = String(scopedRows[0].media_domain || 'general')

      const planItems: PersistentClusterPlanItem[] = scopedRows.map(r => {
        const cid = String(r.cluster_id || '')
        let pathArr: string[] = []
        try {
          const parsedPath = JSON.parse(String(r.cluster_path_json || '[]'))
          if (Array.isArray(parsedPath)) pathArr = parsedPath.map(String)
        } catch (parseErr) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[DimensionTreeSnapshot] resolvePanClusterMemberCodesFromDb 解析 cluster_path_json 失败 (clusterId=${cid}):`,
            parseErr
          )
        }

        let members: string[] = []
        try {
          const parsedMembers = JSON.parse(String(r.member_tag_keys_json || '[]'))
          if (Array.isArray(parsedMembers)) {
            members = parsedMembers.filter((m): m is string => typeof m === 'string' && Boolean(m))
          }
        } catch (parseErr) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[DimensionTreeSnapshot] resolvePanClusterMemberCodesFromDb 解析 member_tag_keys_json 失败 (clusterId=${cid}):`,
            parseErr
          )
        }

        return {
          clusterId: cid,
          folderName: String(r.display_name || ''),
          path: pathArr.length > 0 ? pathArr : undefined,
          conceptCode: r.concept_code ? String(r.concept_code) : undefined,
          namingTier: (r.naming_tier || 'medoid') as PanClusterSnapshotRecord['namingTier'],
          fingerprints: members
        }
      })

      const overrides = rWsId && rRootCode ? loadUserClusterOverrides(db, rWsId, rRootCode) : []
      const effectivePlans =
        overrides.length > 0
          ? applyUserClusterOverrides(planItems, overrides, rRootCode, rDomain)
          : planItems

      for (const plan of effectivePlans) {
        const cid = plan.clusterId || ''
        // 严格基于覆盖后的 plan.path 匹配（rename 后旧名不再假阳性命中，pin/move_member 新建簇可正常命中）
        const pathArr = Array.isArray(plan.path) ? plan.path : []
        const isExactIdMatch = Boolean(targetClusterId && cid === targetClusterId)
        const isFallbackMatch =
          !isExactIdMatch &&
          Boolean(
            (targetName && plan.folderName === targetName) ||
            (targetName && pathArr.includes(targetName)) ||
            (targetClusterId && pathArr.includes(targetClusterId))
          )

        if (isExactIdMatch) {
          for (const m of plan.fingerprints || []) {
            if (m) exactIdMemberSet.add(m)
          }
        } else if (isFallbackMatch) {
          for (const m of plan.fingerprints || []) {
            if (m) fallbackMemberSet.add(m)
          }
        }
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] resolvePanClusterMemberCodesFromDb 查询失败:',
      err
    )
  }

  return Array.from(exactIdMemberSet.size > 0 ? exactIdMemberSet : fallbackMemberSet)
}

export interface LoadedDimensionTreeSnapshot {
  scopeKey: string
  treeRev: number
  schemaSig: string
  sourceQuality: 'omni_full'
  payload: SnapshotPayloadData
  updatedAt: number
}

/**
 * 读取 SHOW_MISSING_FILES 配置单一事实源（默认 true）
 */
export function resolveShowMissingFiles(): boolean {
  try {
    return ConfigOrchestrator.getInstance().getValue<boolean>('SHOW_MISSING_FILES') ?? true
  } catch (err) {
    logger.debug(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 读取 SHOW_MISSING_FILES 失败，按默认 true 处理:',
      err
    )
    return true
  }
}

/**
 * 解析当前生效的文本向量档位，用于 8 维 scope_key 的 emb 因子
 */
export function resolveActiveEmbeddingProfileKey(): string {
  try {
    const profile = ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE') || ''
    return profile.includes('gemma') ? 'gemma_unified' : 'classic_light'
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 读取 AI_EMBEDDING_PROFILE 失败，回退 classic_light:',
      err
    )
    return 'classic_light'
  }
}

/**
 * 计算不含 pan_cluster_snapshots 的纯业务数据基线签名（Spec §2.2 / §2.3 R2-04）：
 * - 解决写 pan_cluster_snapshots 触发 Trigger 自增 dimension_tree_rev 引发的落盘/推补丁自锁；
 * - 同时精准拦截构建或 Stage 2 聚类期间发生的任意外部业务写入（file_tag_relations / workspace_files /
 *   file_tags_private / virtual_directory_files / user_cluster_overrides），杜绝旧树带新版本号落盘。
 */
export function computeBusinessDataBaseline(db: Database.Database): string | null {
  try {
    const ftr = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS maxUpd FROM file_tag_relations'
      )
      .get() as { cnt: number; maxUpd: number }
    const wf = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(CASE WHEN is_analyzed = 1 THEN 1 ELSE 0 END), 0) AS ana, COALESCE(SUM(CASE WHEN is_ignored = 1 THEN 1 ELSE 0 END), 0) AS ign, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS ok FROM workspace_files'
      )
      .get() as { cnt: number; ana: number; ign: number; ok: number }
    const ftp = db.prepare('SELECT COUNT(*) AS cnt FROM file_tags_private').get() as {
      cnt: number
    }
    const vdf = db.prepare('SELECT COUNT(*) AS cnt FROM virtual_directory_files').get() as {
      cnt: number
    }
    const uco = db
      .prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS maxUpd FROM user_cluster_overrides'
      )
      .get() as { cnt: number; maxUpd: number }
    return `${ftr.cnt}:${ftr.maxUpd}|${wf.cnt}:${wf.ana}:${wf.ign}:${wf.ok}|${ftp.cnt}|${vdf.cnt}|${uco.cnt}:${uco.maxUpd}`
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 计算业务数据基线签名失败:',
      err
    )
    return null
  }
}

/**
 * 按同源 workspace_files 作用域与覆盖索引 idx_wf_tree_scope 计算泛维度聚簇父节点的精确去重文件数
 * （严格遵守 Spec G4 祖先节点去重文件数公理，避免 Math.max 估算在稳态快照中永久偏小）。
 */
function queryClusterDistinctFileCount(
  db: Database.Database,
  memberCodes: string[],
  scopeSql: { joinSql: string; whereSql: string; params: any[] }
): number | null {
  if (memberCodes.length === 0) return 0
  try {
    const CHUNK_SIZE = 200
    if (memberCodes.length <= CHUNK_SIZE) {
      const placeholders = memberCodes.map(() => '?').join(',')
      const sql = `
        SELECT COUNT(DISTINCT ftr.file_fingerprint) AS cnt
        FROM file_tag_relations ftr
        JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
        ${scopeSql.joinSql}
        WHERE ftr.tag_code IN (${placeholders})
          AND ftr.file_fingerprint != ''
          AND ${scopeSql.whereSql}
      `
      const row = db.prepare(sql).get(...memberCodes, ...scopeSql.params) as
        | { cnt?: number }
        | undefined
      return Number(row?.cnt ?? 0)
    }

    const fpSet = new Set<string>()
    for (let i = 0; i < memberCodes.length; i += CHUNK_SIZE) {
      const chunk = memberCodes.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const sql = `
        SELECT DISTINCT ftr.file_fingerprint
        FROM file_tag_relations ftr
        JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
        ${scopeSql.joinSql}
        WHERE ftr.tag_code IN (${placeholders})
          AND ftr.file_fingerprint != ''
          AND ${scopeSql.whereSql}
      `
      const rows = db.prepare(sql).all(...chunk, ...scopeSql.params) as Array<{
        file_fingerprint: string
      }>
      for (const r of rows) {
        if (r.file_fingerprint) fpSet.add(r.file_fingerprint)
      }
    }
    return fpSet.size
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 计算泛维度聚簇精确去重文件数失败，交由 Stage 2 兜底:',
      err
    )
    return null
  }
}

/**
 * Stage 1 纯 SQL 只读折叠泛维度聚类快照（Spec §2.2 / Ticket 04 / G4）：
 * - 仅读取 pan_cluster_snapshots、user_cluster_overrides 及成簇成员的覆盖索引精确去重计数，
 *   绝不在首屏执行全量 tagFilesMap、batchEmbedText、zvec 读向量或 omniService.clusterDocuments；
 * - 要求全部泛维度组均有快照覆盖且未命中重聚阈值时才返回 needsBackgroundRefresh = false；
 *   否则先按已有快照折叠（最大限度消除闪烁）并标记 needsBackgroundRefresh = true 交由 Stage 2 异步补齐。
 */
export function applyPersistedPanSnapshotsReadOnly(
  db: Database.Database,
  panDimGroups: DimensionGroup[],
  pathCountMap: Record<string, number>,
  wsKey: string | undefined,
  embeddingProfile: string,
  getGroupRootCodeFn: (g: DimensionGroup) => string,
  scopeFilter?: { joinSql: string; whereSql: string; params: any[] }
): {
  needsBackgroundRefresh: boolean
  foldedGroupCount: number
  clusterChildrenEdges: Map<string, Set<string>>
} {
  const clusterChildrenEdges = new Map<string, Set<string>>()
  if (!wsKey || panDimGroups.length === 0) {
    return {
      needsBackgroundRefresh: panDimGroups.length > 0,
      foldedGroupCount: 0,
      clusterChildrenEdges
    }
  }

  let needsBackgroundRefresh = false
  let foldedGroupCount = 0

  const effectiveScopeSql =
    scopeFilter ??
    buildWorkspaceFilesScopeWhere(
      db,
      { workspaceId: Number.isFinite(Number(wsKey)) ? Number(wsKey) : undefined },
      resolveShowMissingFiles()
    )

  try {
    const loadAllDomainsStmt = db.prepare(
      `SELECT workspace_id, root_group_code, media_domain, cluster_id, concept_code,
              display_name, naming_tier, member_tag_keys_json, embedding_profile, updated_at
       FROM pan_cluster_snapshots
       WHERE workspace_id = ? AND root_group_code = ? AND embedding_profile = ?`
    )

    const snapshotProfileKey = resolvePanClusterSnapshotProfileKey(embeddingProfile)

    for (const g of panDimGroups) {
      const rootCode = getGroupRootCodeFn(g)
      if (!rootCode || !Array.isArray(g.tags) || g.tags.length === 0) continue

      const rows = loadAllDomainsStmt.all(wsKey, rootCode, snapshotProfileKey) as Array<
        Record<string, any>
      >
      if (rows.length === 0) {
        needsBackgroundRefresh = true
        continue
      }

      const snapshots: PanClusterSnapshotRecord[] = rows.map(r => {
        let memberTagKeys: string[] = []
        try {
          const parsed = JSON.parse(String(r.member_tag_keys_json || '[]'))
          if (Array.isArray(parsed)) memberTagKeys = parsed.map(String)
        } catch {
          memberTagKeys = []
        }
        return {
          workspaceId: String(r.workspace_id),
          rootGroupCode: String(r.root_group_code),
          mediaDomain: String(r.media_domain || 'general'),
          clusterId: String(r.cluster_id),
          conceptCode: r.concept_code ? String(r.concept_code) : undefined,
          displayName: String(r.display_name),
          namingTier: (r.naming_tier || 'medoid') as PanClusterSnapshotRecord['namingTier'],
          memberTagKeys,
          embeddingProfile: String(r.embedding_profile),
          updatedAt: Number(r.updated_at || 0)
        }
      })

      // 合并用户显式覆盖（rename / pin / split / move_member），用户意图优先
      const overrides = loadUserClusterOverrides(db, wsKey, rootCode)
      const domainByClusterId = new Map<string, string>()
      for (const s of snapshots) {
        if (s.clusterId) domainByClusterId.set(s.clusterId, s.mediaDomain || 'general')
      }
      const planItems: PersistentClusterPlanItem[] = snapshots.map(s => ({
        clusterId: s.clusterId,
        folderName: s.displayName,
        conceptCode: s.conceptCode,
        namingTier: s.namingTier,
        fingerprints: [...s.memberTagKeys]
      }))
      const effectivePlans =
        overrides.length > 0
          ? applyUserClusterOverrides(
              planItems,
              overrides,
              rootCode,
              snapshots[0]?.mediaDomain || 'general'
            )
          : planItems

      // 构建当前组平铺标签索引（按 code 与 tagValue 双键匹配）
      const tagByKey = new Map<string, DimensionTag>()
      const topLevelFlatTags: DimensionTag[] = []
      for (const t of g.tags) {
        const isTop =
          !t.viaParentCode ||
          t.viaParentCode === rootCode ||
          t.viaParentCode === g.code ||
          t.viaParentCode === g.name
        if (isTop) {
          topLevelFlatTags.push(t)
          if (t.code) tagByKey.set(t.code, t)
          if (t.tagValue) tagByKey.set(t.tagValue, t)
        }
      }

      const assignedTagSet = new Set<DimensionTag>()
      const newClusterNodes: DimensionTag[] = []
      const seenClusterNames = new Set<string>()
      const isSyntheticClusterPath = (p?: string): boolean =>
        Boolean(p && (p.includes('.cluster_') || p.includes('::')))

      for (const plan of effectivePlans) {
        const matchedTags: DimensionTag[] = []
        for (const memberKey of plan.fingerprints) {
          const found = tagByKey.get(memberKey)
          if (found && !assignedTagSet.has(found)) {
            matchedTags.push(found)
            assignedTagSet.add(found)
          }
        }
        if (matchedTags.length < 2 && !plan.isPinned) {
          // 还原未成簇的零散成员，使其保持平铺
          for (const mt of matchedTags) assignedTagSet.delete(mt)
          continue
        }
        const clusterCode = plan.clusterId || `${rootCode}.cluster_${plan.folderName}`
        const clusterCodePath = `/${rootCode}/${clusterCode}`
        const rawDisplayName = (plan.folderName || '').trim() || clusterCode
        let displayName = rawDisplayName
        if (seenClusterNames.has(displayName)) {
          let dupIdx = 2
          while (seenClusterNames.has(`${rawDisplayName} (${dupIdx})`)) {
            dupIdx++
          }
          displayName = `${rawDisplayName} (${dupIdx})`
        }
        seenClusterNames.add(displayName)
        const clusterNamePath = `/${g.name}/${displayName}`
        const planMediaDomain =
          (plan.clusterId ? domainByClusterId.get(plan.clusterId) : undefined) ||
          snapshots[0]?.mediaDomain ||
          'general'
        // 严格按 Spec G4 公理走同源覆盖索引计算聚簇成员并集的精确去重文件数
        const memberCodesSet = new Set<string>()
        for (const mt of matchedTags) {
          if (mt.code) memberCodesSet.add(mt.code)
          if (mt.tagValue) memberCodesSet.add(mt.tagValue)
        }
        const exactCount = queryClusterDistinctFileCount(
          db,
          Array.from(memberCodesSet),
          effectiveScopeSql
        )
        let clusterFileCount: number
        if (exactCount !== null) {
          clusterFileCount = exactCount
        } else {
          // 精确计数查询失败时回退下界估计并强制触发 Stage 2 后台校正（不以估算值落盘）
          clusterFileCount = matchedTags.reduce((max, t) => Math.max(max, t.fileCount || 0), 0)
          needsBackgroundRefresh = true
        }
        pathCountMap[clusterCodePath] = clusterFileCount

        // 仅当全部成员均持有有效真实物理路径时才写入父节点 codePaths（对齐 Stage 2 collectStrictMemberCodePaths，
        // 点击聚簇父节点可直接走 tag_paths 物理路径筛选，杜绝合成路径未命中 tag_paths 返回 1=0 空列表）
        const collectedMemberPaths: string[] = []
        let allMembersHavePhysicalPaths = matchedTags.length > 0
        for (const mt of matchedTags) {
          const validPaths =
            mt.codePaths && mt.codePaths.length > 0
              ? mt.codePaths.filter(p => p && !isSyntheticClusterPath(p))
              : mt.codePath && !isSyntheticClusterPath(mt.codePath)
                ? [mt.codePath]
                : []
          if (validPaths.length === 0) {
            allMembersHavePhysicalPaths = false
            break
          }
          collectedMemberPaths.push(...validPaths)
        }
        const validMemberCodePaths =
          allMembersHavePhysicalPaths && collectedMemberPaths.length > 0
            ? Array.from(new Set(collectedMemberPaths))
            : undefined

        newClusterNodes.push({
          dimensionId: g.id,
          dimensionCode: rootCode,
          dimensionName: g.name,
          tagValue: displayName,
          fileCount: clusterFileCount,
          level: 1,
          code: clusterCode,
          codePath: clusterCodePath,
          ...(validMemberCodePaths ? { codePaths: validMemberCodePaths } : {}),
          namePath: clusterNamePath,
          viaParentCode: rootCode,
          parentCodes: [rootCode],
          isMultiSelect: g.isMultiSelect ?? true,
          order: 9000,
          meta: {
            isClusterNode: true,
            isPanCluster: true,
            clusterRole: 'leaf',
            clusterDepth: 1,
            mediaDomain: planMediaDomain,
            clusterMemberCount: matchedTags.length,
            fromControlledTree: true,
            clusterId: clusterCode,
            namingTier: plan.namingTier,
            ...(plan.namingTier === 'medoid' && !plan.isUserRenamed
              ? { isMedoidFallback: true }
              : {}),
            isPinned: plan.isPinned,
            isUserRenamed: plan.isUserRenamed
          } as any
        })

        let edgeSet = clusterChildrenEdges.get(clusterCode)
        if (!edgeSet) {
          edgeSet = new Set<string>()
          clusterChildrenEdges.set(clusterCode, edgeSet)
        }
        for (const mt of matchedTags) {
          if (mt.code) edgeSet.add(mt.code)
          else if (mt.tagValue) edgeSet.add(mt.tagValue)
          const originalCodePath = mt.codePath
          // 保留成员标签的真实物理 codePaths，防止覆写为合成 codePath 后点击子标签筛选为空
          if (!mt.codePaths || mt.codePaths.length === 0) {
            mt.codePaths =
              originalCodePath && !isSyntheticClusterPath(originalCodePath)
                ? [originalCodePath]
                : []
          } else {
            mt.codePaths = mt.codePaths.filter(p => p && !isSyntheticClusterPath(p))
          }
          mt.viaParentCode = clusterCode
          mt.parentCodes = [clusterCode]
          mt.level = Math.max(2, (mt.level || 1) + 1)
          const memberClusterCodePath = `${clusterCodePath}/${mt.code || mt.tagValue}`
          mt.codePath = memberClusterCodePath
          mt.namePath = `${clusterNamePath}/${mt.tagValue}`
          mt.meta = { ...mt.meta, mediaDomain: planMediaDomain }
          // 同步写入合成子路径计数到 pathCountMap，防止前端 buildChildNode 按路径查表缺失而将全部子标签清零剪枝
          const normMemberPath = normalizeCodePath(memberClusterCodePath)
          if (normMemberPath) {
            pathCountMap[normMemberPath] = mt.fileCount || 0
          }
          if (originalCodePath) {
            const normOrig = normalizeCodePath(originalCodePath)
            if (normOrig && pathCountMap[normOrig] === undefined) {
              pathCountMap[normOrig] = mt.fileCount || 0
            }
          }
        }
      }

      if (newClusterNodes.length > 0) {
        g.tags = [...newClusterNodes, ...g.tags]
        foldedGroupCount++
      }

      const unmatchedCount = topLevelFlatTags.length - assignedTagSet.size
      if (
        newClusterNodes.length === 0 ||
        shouldTriggerFullRecluster(unmatchedCount, topLevelFlatTags.length)
      ) {
        needsBackgroundRefresh = true
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] Stage 1 只读折叠 pan_cluster_snapshots 失败，交由 Stage 2 异步重聚:',
      err
    )
    needsBackgroundRefresh = true
  }

  return { needsBackgroundRefresh, foldedGroupCount, clusterChildrenEdges }
}

/**
 * 解析工作区根路径与真子目录判别（Spec §2.1）：
 * - 当 workspaceDirectoryPath 与对应工作区根路径 isPathEqual 时，清除 directoryPrefix，直走 wf.workspace_id = ?；
 * - 仅当 isSubPath 为真子目录时保留 effectiveSubDirectoryPath 叠加路径前缀。
 */
export function resolveEffectiveWorkspaceScope(
  db: Database.Database,
  opts?: Pick<GetDimensionGroupsOptions, 'workspaceId' | 'workspaceDirectoryPath'>
): EffectiveWorkspaceScope {
  const rawPath = opts?.workspaceDirectoryPath?.trim() || ''
  const normDir = rawPath ? normalizeForCache(rawPath) : ''
  let resolvedWsId: number | undefined
  if (
    opts?.workspaceId !== undefined &&
    opts?.workspaceId !== null &&
    `${opts.workspaceId}` !== ''
  ) {
    const n = Number(opts.workspaceId)
    if (Number.isFinite(n)) resolvedWsId = n
  }

  let wsRootPath: string | undefined
  try {
    if (resolvedWsId !== undefined) {
      const row = db
        .prepare('SELECT workspace_id, path FROM workspaces WHERE workspace_id = ?')
        .get(resolvedWsId) as { workspace_id: number; path: string } | undefined
      if (row) {
        wsRootPath = row.path
      }
    } else if (rawPath) {
      const rows = db.prepare('SELECT workspace_id, path FROM workspaces').all() as Array<{
        workspace_id: number
        path: string
      }>
      // 优先精确匹配根路径，其次匹配最长祖先工作区根路径
      let bestAncestor: { workspace_id: number; path: string } | undefined
      const cleanRawPath = stripTrailingSlash(rawPath)
      for (const r of rows) {
        if (!r.path) continue
        const cleanRoot = stripTrailingSlash(r.path)
        if (isPathEqual(cleanRawPath, cleanRoot)) {
          resolvedWsId = r.workspace_id
          wsRootPath = r.path
          bestAncestor = undefined
          break
        }
        if (isSubPath(cleanRoot, cleanRawPath)) {
          if (!bestAncestor || r.path.length > bestAncestor.path.length) {
            bestAncestor = r
          }
        }
      }
      if (bestAncestor && resolvedWsId === undefined) {
        resolvedWsId = bestAncestor.workspace_id
        wsRootPath = bestAncestor.path
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 解析工作区根路径失败，回退原始入参:',
      err
    )
  }

  // 根路径判定：若 rawPath 与工作区根路径等价（剥离尾斜杠后判等），不传 directoryPrefix、不拼 wf.path LIKE
  let effectiveSubDirectoryPath: string | undefined
  if (rawPath) {
    if (
      resolvedWsId !== undefined &&
      wsRootPath &&
      isPathEqual(stripTrailingSlash(rawPath), stripTrailingSlash(wsRootPath))
    ) {
      effectiveSubDirectoryPath = undefined
    } else {
      effectiveSubDirectoryPath = rawPath
    }
  }

  return {
    workspaceId: resolvedWsId,
    effectiveSubDirectoryPath,
    normalizedDirPath: normDir
  }
}

/**
 * 构建 workspace_files 统一 WHERE 子句与参数（供维度树、tagFilesMap、resolveTagMediaDomains、analyzedFilesCount 共用）
 */
export function buildWorkspaceFilesScopeWhere(
  db: Database.Database,
  opts: Pick<
    GetDimensionGroupsOptions,
    'workspaceId' | 'workspaceDirectoryPath' | 'virtualDirectoryId'
  >,
  showMissing: boolean
): { joinSql: string; whereSql: string; params: any[]; scope: EffectiveWorkspaceScope } {
  const scope = resolveEffectiveWorkspaceScope(db, opts)
  const clauses: string[] = ['wf.is_analyzed = 1', 'wf.is_ignored = 0']
  const params: any[] = []
  let joinSql = ''

  if (!showMissing) {
    clauses.push('wf.status = 1')
  }

  if (opts.virtualDirectoryId !== undefined && opts.virtualDirectoryId !== null) {
    joinSql = 'JOIN virtual_directory_files vdf ON vdf.file_id = wf.id'
    clauses.push('vdf.virtual_directory_id = ?')
    params.push(opts.virtualDirectoryId)
  } else {
    if (scope.workspaceId !== undefined) {
      clauses.push('wf.workspace_id = ?')
      params.push(scope.workspaceId)
    }
    if (scope.effectiveSubDirectoryPath) {
      const sep = path.sep
      const base = scope.effectiveSubDirectoryPath.endsWith(sep)
        ? scope.effectiveSubDirectoryPath.slice(0, -sep.length)
        : scope.effectiveSubDirectoryPath
      const prefix = base + sep
      const escapedPrefix = escapeLikePrefixWindows(prefix)
      clauses.push("(wf.path = ? COLLATE NOCASE OR wf.path LIKE ? || '%' ESCAPE '|')")
      params.push(base, escapedPrefix)
    }
  }

  return {
    joinSql,
    whereSql: clauses.join(' AND '),
    params,
    scope
  }
}

/**
 * 使用与维度树完全同源的 WHERE 作用域查询已分析文件数（消除 getAnalyzedFilesCount 双轨漂移）
 */
export function queryAnalyzedFilesCountScoped(
  db: Database.Database,
  opts: Pick<
    GetDimensionGroupsOptions,
    'workspaceId' | 'workspaceDirectoryPath' | 'virtualDirectoryId'
  >,
  showMissing: boolean
): number {
  try {
    const { joinSql, whereSql, params } = buildWorkspaceFilesScopeWhere(db, opts, showMissing)
    const sql = `SELECT COUNT(DISTINCT wf.id) AS count FROM workspace_files wf ${joinSql} WHERE ${whereSql}`
    const row = db.prepare(sql).get(...params) as { count?: number } | undefined
    return Number(row?.count ?? 0)
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 同源查询 analyzedFilesCount 失败:',
      err
    )
    return 0
  }
}

/**
 * 持久化快照准入门禁（Spec §2.3 R2-01）：
 * includeAllPresetTags === true（BatchTagView）或带 selectedTags 的筛选态请求直接绕过持久化快照读/写。
 */
export function canUsePersistentSnapshot(opts?: GetDimensionGroupsOptions): boolean {
  if (!opts) return true
  if (opts.includeAllPresetTags === true) return false
  if (Array.isArray(opts.selectedTags) && opts.selectedTags.length > 0) return false
  return true
}

/**
 * 生成 8 维全因子归一化 scope_key（经 normalizeForCache 归一化路径）
 */
export function buildDimensionTreeScopeKey(
  db: Database.Database,
  opts: GetDimensionGroupsOptions,
  showMissing: boolean,
  locale: string
): { scopeKey: string; scope: EffectiveWorkspaceScope } {
  const scope = resolveEffectiveWorkspaceScope(db, opts)
  const wid = scope.workspaceId !== undefined ? String(scope.workspaceId) : ''
  const dirPart = scope.effectiveSubDirectoryPath
    ? normalizeForCache(scope.effectiveSubDirectoryPath)
    : ''
  const vdPart =
    opts.virtualDirectoryId !== undefined && opts.virtualDirectoryId !== null
      ? String(opts.virtualDirectoryId)
      : ''
  const missPart = showMissing ? '1' : '0'
  const emptyPart = opts.removeEmptyTags ? '1' : '0'
  const extPart = opts.excludeExtensionDimension ? '1' : '0'
  const embPart = resolveActiveEmbeddingProfileKey()
  const scopeKey = `ws:${wid}|dir:${dirPart}|lang:${locale}|vd:${vdPart}|miss:${missPart}|empty:${emptyPart}|ext:${extPart}|emb:${embPart}`
  return { scopeKey, scope }
}

/**
 * 读取本地主库 system_config 中由 SQLite 内核 Trigger 维护的 dimension_tree_rev
 */
export function getCurrentDimensionTreeRev(db: Database.Database): number {
  try {
    const row = db
      .prepare("SELECT value FROM system_config WHERE key = 'dimension_tree_rev'")
      .get() as { value?: string } | undefined
    const parsed = Number(row?.value ?? 1)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 读取 dimension_tree_rev 失败，回退 1:',
      err
    )
    return 1
  }
}

/**
 * 从 dimension_tree_snapshots 主键点查并异步解压持久化快照（损坏或 schema_sig 不匹配时记录 warn 并返回 null）
 */
export async function readDimensionTreeSnapshot(
  db: Database.Database,
  scopeKey: string
): Promise<LoadedDimensionTreeSnapshot | null> {
  try {
    const row = db
      .prepare(
        `SELECT scope_key, tree_rev, schema_sig, source_quality, payload_blob, updated_at
         FROM dimension_tree_snapshots
         WHERE scope_key = ?`
      )
      .get(scopeKey) as
      | {
          scope_key: string
          tree_rev: number
          schema_sig: string
          source_quality: string
          payload_blob: Buffer
          updated_at: number
        }
      | undefined
    if (!row) return null
    if (row.schema_sig !== DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DimensionTreeSnapshot] 快照 schema_sig 不匹配 (${row.schema_sig} !== ${DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG})，跳过并等待重建`
      )
      return null
    }
    if (row.source_quality !== 'omni_full') {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DimensionTreeSnapshot] 拦截非法快照质量来源 (${row.source_quality})，跳过`
      )
      return null
    }
    const rawBuf = await inflateAsync(row.payload_blob)
    const parsed = JSON.parse(rawBuf.toString('utf8')) as SnapshotPayloadData
    if (!parsed || !Array.isArray(parsed.groups)) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DimensionTreeSnapshot] 快照 JSON 结构损坏 (scopeKey=${scopeKey})，回退实时查询`
      )
      return null
    }
    return {
      scopeKey: row.scope_key,
      treeRev: Number(row.tree_rev),
      schemaSig: row.schema_sig,
      sourceQuality: 'omni_full',
      payload: parsed,
      updatedAt: Number(row.updated_at)
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[DimensionTreeSnapshot] 读取或解压快照失败 (scopeKey=${scopeKey})，透明回退实时查询:`,
      err
    )
    return null
  }
}

/**
 * 异步 zlib.deflate 压缩并落盘 dimension_tree_snapshots（严禁 sync 压缩；严禁写入非 omni_full；超 4MB 跳过并记 warn）
 */
export async function writeDimensionTreeSnapshotAsync(
  db: Database.Database,
  params: {
    scopeKey: string
    workspaceId?: number | string
    treeRev: number
    sourceQuality: 'omni_full' | 'sqlite_fallback'
    payload: SnapshotPayloadData
  }
): Promise<boolean> {
  if (params.sourceQuality !== 'omni_full') {
    return false
  }
  try {
    const jsonStr = JSON.stringify(params.payload)
    const compressed = await deflateAsync(Buffer.from(jsonStr, 'utf8'))
    if (compressed.byteLength > DIMENSION_TREE_SNAPSHOT_MAX_BYTES) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[DimensionTreeSnapshot] 快照压缩后体积超限 (${compressed.byteLength}B > ${DIMENSION_TREE_SNAPSHOT_MAX_BYTES}B)，跳过落盘 (scopeKey=${params.scopeKey})`
      )
      return false
    }
    const wsIdStr =
      params.workspaceId !== undefined && params.workspaceId !== null
        ? String(params.workspaceId)
        : null
    const info = db
      .prepare(
        `INSERT INTO dimension_tree_snapshots
         (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
         VALUES (?, ?, ?, ?, 'omni_full', ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           tree_rev = excluded.tree_rev,
           schema_sig = excluded.schema_sig,
           source_quality = excluded.source_quality,
           payload_blob = excluded.payload_blob,
           updated_at = excluded.updated_at
         WHERE excluded.tree_rev >= dimension_tree_snapshots.tree_rev`
      )
      .run(
        params.scopeKey,
        wsIdStr,
        params.treeRev,
        DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG,
        compressed,
        Date.now()
      )
    return info.changes > 0
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[DimensionTreeSnapshot] 写入持久化快照失败 (scopeKey=${params.scopeKey}):`,
      err
    )
    return false
  }
}

/**
 * 向所有存活的 Electron BrowserWindow 广播维度树异步补丁事件
 */
export function broadcastDimensionGroupsPatch(event: DimensionGroupsPatchEvent): void {
  try {
    // 延迟动态加载 electron，确保纯 Node/Vitest 单元测试环境不因缺失 BrowserWindow 崩溃
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    const BrowserWindow = electron?.BrowserWindow
    if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') return
    for (const win of BrowserWindow.getAllWindows()) {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('analyzed-directory/dimension-groups-patched', event)
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[DimensionTreeSnapshot] 广播维度树异步补丁失败:',
      err
    )
  }
}
