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
import { escapeLikePrefixWindows } from './tag-tree-query-path-utils'

const deflateAsync = promisify(zlib.deflate)
const inflateAsync = promisify(zlib.inflate)

/** 持久化快照契约版本：结构升级时递增即可自动淘汰旧快照（v2 纳入多级聚类 path 与 clusterRole） */
export const DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG = 'dim_tree_snap_v2'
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
  } catch {
    return 'classic_light'
  }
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
    db.prepare(
      `INSERT INTO dimension_tree_snapshots
       (scope_key, workspace_id, tree_rev, schema_sig, source_quality, payload_blob, updated_at)
       VALUES (?, ?, ?, ?, 'omni_full', ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         tree_rev = excluded.tree_rev,
         schema_sig = excluded.schema_sig,
         source_quality = excluded.source_quality,
         payload_blob = excluded.payload_blob,
         updated_at = excluded.updated_at`
    ).run(
      params.scopeKey,
      wsIdStr,
      params.treeRev,
      DIMENSION_TREE_SNAPSHOT_SCHEMA_SIG,
      compressed,
      Date.now()
    )
    return true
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
