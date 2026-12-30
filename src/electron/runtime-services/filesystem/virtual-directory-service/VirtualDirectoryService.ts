import {
  VirtualDirectory,
  VirtualDirectoryFileInput,
  VirtualDirectoryFileRow,
  VirtualDirectoryNode,
  PhysicalExportResult,
  DirectoryReorganizeOptions,
  DirectoryReorganizeResult,
  AIDirectoryStructure
} from '@firefly/types'
import {
  LogCategory,
  logger,
  sanitizeDirectoryName,
  HAC_FEATURE_FLAGS,
  SENTINEL_NAMES,
  getCanonicalConceptName
} from '@firefly/shared'

const UNCLASSIFIED_NAME = SENTINEL_NAMES.UNCLASSIFIED
import { t } from '@app/languages'
import Database from 'better-sqlite3'
import { databaseService } from '../../database/database-service'
import fs from 'fs-extra'
import path from 'node:path'
import { TagTreeQuery } from './TagTreeQuery'
import { LinkManager } from './LinkManager'
import { PersistenceManager } from './PersistenceManager'
import { VIRTUAL_DIRECTORY_ROOT, copyReadmeFile } from './utils'
import { IconManager, FOLDER_ICONS, EXCLUDED_FOLDER_ICONS } from './IconManager'
import { TreeBuilder } from './TreeBuilder'
import { Exporter } from './Exporter'
import { AISchemeGenerator } from './AISchemeGenerator'
import {
  cascadeDeleteCentroidPath,
  cascadeRenameCentroidPath
} from '@pro/smart-clustering/virtual-directory-centroid-service'
import type { SmartClusteringSchemeOutcome } from '@pro/smart-clustering/smart-clustering-orchestrator'
import { ClusteringMode } from '../../system/omni-service'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import {
  mergeDecisionTraceRowInSqlite,
  recentDecisionTraceVault,
  type MergeTraceRowResult,
  type RecentDecisionTraceVault
} from './recent-decision-trace-vault'
import {
  isLegacyUnknownMeta,
  isUserAssignedBy,
  isUserAssignedMeta,
  parseVirtualDirectoryFileMeta,
  patchVirtualDirectoryFileMeta,
  type DecisionTrace,
  type SerializedDecisionTraceResult,
  type UserFeedbackStore,
  type VirtualDirectoryAssignedBy
} from '../../ai/decision-trace-and-feedback'

export type UpsertDirectoryBatchMode =
  | 'auto_rerun'
  | 'user_explicit_move'
  | 'user_explicit_reorganize'

export interface UpsertDirectoryFileItem {
  fileId: number
  relativePath: string
  meta?: string | null
  hasExplicitMeta?: boolean
  /** T13: 归属来源标记（单事务原子 JSON patch 写入 meta） */
  assignedBy?: VirtualDirectoryAssignedBy
  /** T13: 追加拒绝目录（与既有 rejectedFolderIds 合并并老化裁剪至 <= 20） */
  addRejectedFolderIds?: string[]
  /** T13: 剔除拒绝目录（如拖回原目录） */
  removeRejectedFolderIds?: string[]
  /** T13: 最小充分统计量决策溯源（单槽 <= 300B UTF-8；写入失败不回滚） */
  decisionTrace?: DecisionTrace | null
  /** T13: 显式时间戳（缺省取事务时间） */
  updatedAt?: string
}

export interface UpsertDirectoryFilesBatchOptions {
  replaceFileIds?: number[]
  /** T13: 区分自动重跑（保护 user_* 与 legacy_unknown 防删/防分裂）与用户显式移动/重新整理 */
  mode?: UpsertDirectoryBatchMode
  /** T13: 工作区 ID（用于纯移出目录负反馈写入 user-feedback.json） */
  workspaceId?: number | string
  /** T13: 独立用户意图负反馈存储（纯移出目录时持久化） */
  userFeedbackStore?: UserFeedbackStore
  /** T13: decisionTrace 写入失败时的监控/测试回调（绝不回滚用户文件操作） */
  onDecisionTraceError?: (err: unknown) => void
  /** T13: 测试注入自定义 trace 序列化器（用于模拟写入失败容错） */
  traceSerializer?: (trace: DecisionTrace) => SerializedDecisionTraceResult
}

export interface UpsertDirectoryFilesBatchResult {
  upsertedCount: number
  deletedCount: number
  migratedBackslashCount: number
  skippedGhostFileIds: number[]
  /** T13: auto_rerun 模式下受保护（user_* / legacy_unknown）而跳过删旧/插新的 fileId 列表 */
  protectedFileIds?: number[]
}

function extractParentFolderPath(relativePath: string): string {
  const normalized = (relativePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const idx = normalized.lastIndexOf('/')
  return idx > 0 ? normalized.slice(0, idx) : ''
}

const NON_KEEP_FILTER_SQL =
  'relative_path != ? AND relative_path NOT LIKE ? AND relative_path NOT LIKE ?'
const NON_KEEP_FILTER_PARAMS: readonly [string, string, string] = ['.keep', '%/.keep', '%\\.keep']

function isSqliteBusyError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null
  if (!e) return false
  if (e.code === 'SQLITE_BUSY' || e.code === 'SQLITE_LOCKED') return true
  const msg = String(e.message || '')
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked')
}

export class VirtualDirectoryService {
  private _db: Database.Database | null = null
  private _initialized = false
  private _tagTreeQuery: TagTreeQuery | null = null
  private _linkManager: LinkManager | null = null
  private _persistenceManager: PersistenceManager | null = null

  private _iconManager: IconManager | null = null
  private _treeBuilder: TreeBuilder | null = null
  private _exporter: Exporter | null = null
  private _aiSchemeGenerator: AISchemeGenerator | null = null

  private _customDb = false
  /** 同 vdirId 单飞写锁，串行化增量差量落库事务 */
  private readonly _vdirWriteLocks = new Map<number, Promise<void>>()

  constructor(db?: Database.Database) {
    if (db) {
      this._db = db
      this._customDb = true
      this.initDelegates()
      this._initialized = true
    }
  }

  private ensureInitialized() {
    if (this._customDb && this._db) return
    if (this._initialized && this._db === databaseService.db) return
    this._db = databaseService.db
    if (!this._db) throw new Error('[VirtualDirectoryService] Database not initialized')
    this.initDelegates()
    this._initialized = true
  }

  private initDelegates() {
    this._tagTreeQuery?.dispose()
    const db = this._db!
    this._tagTreeQuery = new TagTreeQuery(db)
    this._linkManager = new LinkManager(
      db,
      params => this._tagTreeQuery!.getFilteredFiles(params),
      virtualDirPath => copyReadmeFile(virtualDirPath)
    )
    this._persistenceManager = new PersistenceManager(db)

    this._iconManager = new IconManager(db)
    this._treeBuilder = new TreeBuilder(this)
    this._exporter = new Exporter(this)
    this._aiSchemeGenerator = new AISchemeGenerator(this)
  }

  public get db(): Database.Database {
    this.ensureInitialized()
    return this._db!
  }

  public get tagTreeQuery(): TagTreeQuery {
    this.ensureInitialized()
    return this._tagTreeQuery!
  }

  public get linkManager(): LinkManager {
    this.ensureInitialized()
    return this._linkManager!
  }

  public get persistenceManager(): PersistenceManager {
    this.ensureInitialized()
    return this._persistenceManager!
  }

  /**
   * 重置服务状态，在数据库重新初始化后调用（如语言切换）
   */
  reset(): void {
    this._tagTreeQuery?.invalidateDimensionGroupsCache()
    this._tagTreeQuery?.dispose()
    this._db = null
    this._tagTreeQuery = null
    this._linkManager = null
    this._persistenceManager = null
    this._iconManager = null
    this._treeBuilder = null
    this._exporter = null
    this._aiSchemeGenerator = null
    this._initialized = false
  }

  // ---------- 元数据 ----------
  async list(
    workspaceIdOrPath?: number | string | null,
    options?: { includeDrafts?: boolean }
  ): Promise<VirtualDirectory[]> {
    this.ensureInitialized()

    const selectFields = `
      vd.id, 
      vd.workspace_id AS workspaceId, 
      vd.name, 
      vd.strategy, 
      vd.source, 
      vd.icon, 
      vd.perspective, 
      vd.rationale, 
      vd.source_analyzed_directory_id AS sourceAnalyzedDirectoryId, 
      vd.created_at AS createdAt, 
      vd.updated_at AS updatedAt,
      (SELECT COUNT(1) FROM virtual_directory_files vdf WHERE vdf.virtual_directory_id = vd.id AND vdf.relative_path NOT LIKE '%.keep') AS fileCount,
      (SELECT COUNT(1) FROM virtual_directory_files vdf WHERE vdf.virtual_directory_id = vd.id AND vdf.relative_path NOT LIKE '%.keep' AND (vdf.relative_path = '${UNCLASSIFIED_NAME}' OR vdf.relative_path LIKE '${UNCLASSIFIED_NAME}/%' OR vdf.relative_path LIKE '${UNCLASSIFIED_NAME}\\%')) AS unclassifiedCount
    `

    const draftFilter = options?.includeDrafts ? '' : "(vd.source IS NULL OR vd.source != 'draft')"
    const orderBy = `ORDER BY (CASE WHEN vd.source = 'draft' THEN 0 ELSE 1 END) ASC, vd.created_at ASC`

    if (workspaceIdOrPath === undefined || workspaceIdOrPath === null) {
      let query = `
        SELECT ${selectFields}
        FROM virtual_directories vd
      `
      if (draftFilter) {
        query += ` WHERE ${draftFilter}`
      }
      query += ` ${orderBy}`
      const rows = this.db.prepare(query).all() as any[]
      return this.enrichDirectoryCounts(rows)
    }

    if (
      (typeof workspaceIdOrPath === 'number' &&
        (!Number.isFinite(workspaceIdOrPath) || workspaceIdOrPath <= 0)) ||
      (typeof workspaceIdOrPath === 'string' && workspaceIdOrPath.trim() === '')
    ) {
      return []
    }

    const normalizeSqlPath = (p: string) => {
      const unified = p.replace(/\\/g, '/')
      const trimmed = unified.replace(/\/+$/, '')
      return trimmed === '' && unified.length > 0 ? '/' : trimmed
    }
    const sqlPathExpr =
      "COALESCE(NULLIF(RTRIM(REPLACE(path, '\\', '/'), '/'), ''), CASE WHEN LENGTH(path) > 0 THEN '/' ELSE '' END)"
    let wsId: number | null = typeof workspaceIdOrPath === 'number' ? workspaceIdOrPath : null
    const rawPath: string | null = typeof workspaceIdOrPath === 'string' ? workspaceIdOrPath : null
    let cleanPath: string | null = rawPath ? normalizeSqlPath(rawPath) : null
    let resolvedWorkspaceId: number | null = null

    // 先确定性解析唯一工作区的主键 (workspaces.workspace_id)：
    // 渲染层与主进程统一传入 currentWorkspaceDirectory.id（由 WorkspaceDao 映射自 workspaces.workspace_id），
    // virtual_directories.workspace_id 亦外键约束于 workspaces(workspace_id)。
    // 严禁按 workspace_directories.id（子目录表自增主键）反查，否则会与其他工作区的子目录 ID 碰撞导致查错工作区。
    if (wsId !== null && !cleanPath) {
      const wsRow = this.db
        .prepare('SELECT workspace_id FROM workspaces WHERE workspace_id = ? LIMIT 1')
        .get(wsId) as { workspace_id?: number } | undefined
      resolvedWorkspaceId = wsRow?.workspace_id ?? null
    }

    if (resolvedWorkspaceId === null && cleanPath) {
      const wsRow = this.db
        .prepare(
          `SELECT workspace_id FROM workspaces WHERE ${sqlPathExpr} = ? COLLATE NOCASE LIMIT 1`
        )
        .get(cleanPath) as { workspace_id?: number } | undefined
      if (wsRow?.workspace_id != null) {
        resolvedWorkspaceId = wsRow.workspace_id
      } else {
        const dirRow = this.db
          .prepare(
            `SELECT workspace_id FROM workspace_directories WHERE ${sqlPathExpr} = ? COLLATE NOCASE LIMIT 1`
          )
          .get(cleanPath) as { workspace_id?: number | null } | undefined
        if (dirRow?.workspace_id != null) {
          resolvedWorkspaceId = dirRow.workspace_id
        }
      }
    }

    const whereConditions: string[] = []
    const params: any[] = []

    if (draftFilter) {
      whereConditions.push(draftFilter)
    }

    if (resolvedWorkspaceId !== null) {
      whereConditions.push(`vd.workspace_id = ?`)
      params.push(resolvedWorkspaceId)
    } else {
      // 显式传入了工作区标识但在数据库中未找到任何对应工作区时，严格返回空列表
      return []
    }

    let query = `
      SELECT ${selectFields}
      FROM virtual_directories vd
    `
    if (whereConditions.length > 0) {
      query += ` WHERE ${whereConditions.join(' AND ')}`
    }
    query += ` ${orderBy}`

    const results = this.db.prepare(query).all(...params) as any[]
    return this.enrichDirectoryCounts(results)
  }

  private enrichDirectoryCounts(results: any[]): any[] {
    if (!results || results.length === 0) return results
    const dirStmt = this.db.prepare(
      'SELECT relative_path FROM virtual_directory_files WHERE virtual_directory_id = ?'
    )

    for (const row of results) {
      const fileRows = dirStmt.all(row.id) as { relative_path: string }[]
      const dirSet = new Set<string>()
      for (const f of fileRows) {
        const rel = f.relative_path || ''
        const parts = rel.split(/[/\\]/)
        const dirParts = parts.slice(0, -1)
        let currentPath = ''
        for (const part of dirParts) {
          if (!part || part === '.' || part === UNCLASSIFIED_NAME) continue
          currentPath = currentPath ? `${currentPath}/${part}` : part
          dirSet.add(currentPath)
        }
      }
      row.dirCount = dirSet.size
      row.directoryCount = dirSet.size
    }
    return results
  }

  async get(id: number): Promise<VirtualDirectory | null> {
    const selectFields = `
      vd.id, 
      vd.workspace_id AS workspaceId, 
      vd.name, 
      vd.strategy, 
      vd.source, 
      vd.icon, 
      vd.perspective, 
      vd.rationale, 
      vd.source_analyzed_directory_id AS sourceAnalyzedDirectoryId, 
      vd.created_at AS createdAt, 
      vd.updated_at AS updatedAt,
      (SELECT COUNT(1) FROM virtual_directory_files vdf WHERE vdf.virtual_directory_id = vd.id AND vdf.relative_path NOT LIKE '%.keep') AS fileCount,
      (SELECT COUNT(1) FROM virtual_directory_files vdf WHERE vdf.virtual_directory_id = vd.id AND vdf.relative_path NOT LIKE '%.keep' AND (vdf.relative_path = '${UNCLASSIFIED_NAME}' OR vdf.relative_path LIKE '${UNCLASSIFIED_NAME}/%' OR vdf.relative_path LIKE '${UNCLASSIFIED_NAME}\\%')) AS unclassifiedCount
    `
    return (
      (this.db
        .prepare(
          `
      SELECT ${selectFields}
      FROM virtual_directories vd WHERE vd.id = ?
    `
        )
        .get(id) as any) || null
    )
  }

  async createFromStrategy(
    workspaceId: number,
    name: string,
    strategy: string,
    source: string,
    icon?: string,
    perspective?: string,
    rationale?: string
  ): Promise<VirtualDirectory> {
    const now = new Date().toISOString()
    // 如果没有指定图标，自动分配一个未被使用的图标
    const resolvedIcon =
      icon ||
      this._iconManager!.pickUniqueIcon(FOLDER_ICONS.filter(i => !EXCLUDED_FOLDER_ICONS.has(i)))
    const insert = this.db.prepare(
      'INSERT INTO virtual_directories (workspace_id, name, strategy, source, icon, perspective, rationale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )

    // 同工作区内同名冲突时自动追加序号
    let finalName = name
    const match = name.match(/^(.*?)(?:\s*\(\d+\))?$/)
    const rootName = (match && match[1] ? match[1].trim() : name) || name

    let attempt = 0
    const maxAttempts = 100
    while (attempt < maxAttempts) {
      try {
        const result = insert.run(
          workspaceId,
          finalName,
          strategy,
          source,
          resolvedIcon,
          perspective || null,
          rationale || null,
          now,
          now
        )
        return this.get(Number(result.lastInsertRowid)) as any
      } catch (e: any) {
        if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || e?.message?.includes('UNIQUE constraint')) {
          attempt++
          finalName = `${rootName} (${attempt})`
        } else {
          throw e
        }
      }
    }

    throw new Error(t('无法创建虚拟目录：名称"{name}"及其所有衍生名称均已被占用', { name }))
  }

  async updateMeta(id: number, meta: Partial<VirtualDirectory>): Promise<void> {
    const vd = await this.get(id)
    if (!vd) throw new Error(t('虚拟目录不存在'))

    const workspaceId = vd.workspaceId

    // 如果尝试更改名称且与旧名称不同，则进行冲突检测与处理
    if (meta.name && meta.name !== vd.name) {
      let finalName = meta.name
      const match = meta.name.match(/^(.*?)(?:\s*\(\d+\))?$/)
      const rootName = (match && match[1] ? match[1].trim() : meta.name) || meta.name

      let attempt = 0
      const maxAttempts = 100
      const insertCheck = this.db.prepare(
        'SELECT 1 FROM virtual_directories WHERE workspace_id = ? AND name = ? AND id != ?'
      )

      while (attempt < maxAttempts) {
        const conflict = insertCheck.get(workspaceId, finalName, id)
        if (conflict) {
          attempt++
          finalName = `${rootName} (${attempt})`
        } else {
          break
        }
      }

      if (attempt >= maxAttempts) {
        throw new Error(t('无法更新名称：名称"{name}"已被占用', { name: meta.name }))
      }

      // 重命名对应的物理目录
      const workspace = await databaseService.getWorkspaceDirectoryById(workspaceId)
      if (workspace) {
        const oldPath = path.join(workspace.path, VIRTUAL_DIRECTORY_ROOT, vd.name)
        const newPath = path.join(workspace.path, VIRTUAL_DIRECTORY_ROOT, finalName)
        if (await fs.pathExists(oldPath)) {
          try {
            await fs.rename(oldPath, newPath)
          } catch (renameErr) {
            logger.error(LogCategory.FILE_ORGANIZATION, '重命名物理目录失败:', renameErr)
          }
        }
      }

      meta.name = finalName
    }

    const columnMapping: Record<string, string> = {
      workspaceId: 'workspace_id',
      rationale: 'rationale',
      perspective: 'perspective',
      strategy: 'strategy',
      source: 'source',
      name: 'name',
      icon: 'icon'
    }

    const updateEntries: Array<{ col: string; val: any }> = []
    for (const key of Object.keys(meta)) {
      if (key === 'id') continue
      const col = columnMapping[key] || key
      updateEntries.push({ col, val: (meta as any)[key] })
    }

    if (updateEntries.length > 0) {
      const fields = updateEntries.map(e => `${e.col} = ?`).join(', ')
      const values = updateEntries.map(e => e.val)
      this.db
        .prepare(`UPDATE virtual_directories SET ${fields}, updated_at = ? WHERE id = ?`)
        .run(...values, new Date().toISOString(), id)
    }
  }

  async delete(id: number, options?: { deletePhysical: boolean }): Promise<void> {
    const vd = await this.get(id)
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM virtual_directory_files WHERE virtual_directory_id = ?').run(id)
      this.db.prepare('DELETE FROM virtual_directories WHERE id = ?').run(id)
    })()

    if (options?.deletePhysical && vd) {
      const workspace = await databaseService.getWorkspaceDirectoryById(vd.workspaceId)
      if (workspace) {
        const physicalPath = path.join(workspace.path, VIRTUAL_DIRECTORY_ROOT, vd.name)
        if (await fs.pathExists(physicalPath)) {
          await fs.remove(physicalPath)
        }
      }
    }
  }

  async rename(id: number, newName: string): Promise<void> {
    await this.updateMeta(id, { name: newName })
  }

  // ---------- 文件映射 ----------
  async replaceFiles(
    virtualDirectoryId: number,
    files: VirtualDirectoryFileInput[]
  ): Promise<void> {
    this.db.transaction(() => {
      // 1. 验证虚拟目录是否存在，如果不存在则直接抛出明确错误
      const vdExists = this.db
        .prepare('SELECT 1 FROM virtual_directories WHERE id = ?')
        .get(virtualDirectoryId)
      if (!vdExists) {
        throw new Error(`Virtual directory with id ${virtualDirectoryId} does not exist`)
      }

      // 1.5 V3 §7 (T9)：快照旧的文件→目录映射，用于识别子节点重命名 vs 删除
      const previousFileRows = this.db
        .prepare(
          'SELECT file_id, relative_path FROM virtual_directory_files WHERE virtual_directory_id = ?'
        )
        .all(virtualDirectoryId) as Array<{ file_id: number; relative_path: string }>

      // 2. 清理原有的映射关系
      this.db
        .prepare('DELETE FROM virtual_directory_files WHERE virtual_directory_id = ?')
        .run(virtualDirectoryId)

      // 3. 准备验证与插入操作的 SQL 语句
      const stmt = this.db.prepare(
        'INSERT INTO virtual_directory_files (virtual_directory_id, file_id, file_fingerprint, relative_path, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      const getFpStmt = this.db.prepare('SELECT file_fingerprint FROM workspace_files WHERE id = ?')

      const now = new Date().toISOString()
      const seen = new Set<string>()

      for (const file of files) {
        // 去除重复的 (file_id, relative_path) 条目，防止 UNIQUE 约束冲突
        const key = `${file.fileId}::${file.relativePath}`
        if (seen.has(key)) continue
        seen.add(key)

        // 安全校验：查询 fileId 对应的文件是否存在于数据库中以规避外键约束异常
        const dbFile = getFpStmt.get(file.fileId) as { file_fingerprint?: string } | undefined
        if (!dbFile) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `replaceFiles: fileId ${file.fileId} 不存在于 workspace_files 中，已被过滤并跳过插入`
          )
          continue
        }

        const fingerprint = dbFile.file_fingerprint || ''
        stmt.run(virtualDirectoryId, file.fileId, fingerprint, file.relativePath, now)
      }

      this.db
        .prepare('UPDATE virtual_directories SET updated_at = ? WHERE id = ?')
        .run(now, virtualDirectoryId)

      // 4. V3 §7 (T9)：级联同步子节点重命名与删除对应的质心路径，杜绝幽灵路径；
      // 严禁静默吞错：级联异常直接抛出以回滚外层 SQLite 事务。
      const hasCentroidTable = Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='virtual_directory_centroids'"
          )
          .get()
      )
      if (hasCentroidTable) {
        const extractDir = (rel: string): string => {
          const norm = (rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
          if (!norm) return ''
          return norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')) : norm
        }

        const oldDirToFileIds = new Map<string, Set<number>>()
        for (const r of previousFileRows) {
          const d = extractDir(r.relative_path)
          if (!d) continue
          const s = oldDirToFileIds.get(d) || new Set<number>()
          s.add(r.file_id)
          oldDirToFileIds.set(d, s)
        }

        const activeDirs = new Set<string>()
        const newFileIdToDir = new Map<number, string>()
        for (const file of files) {
          const d = extractDir(file.relativePath)
          if (!d) continue
          activeDirs.add(d)
          newFileIdToDir.set(file.fileId, d)
        }

        const existingCentroids = this.db
          .prepare(
            'SELECT relative_path FROM virtual_directory_centroids WHERE virtual_directory_id = ?'
          )
          .all(virtualDirectoryId) as Array<{ relative_path: string }>

        const existingCentroidSet = new Set(existingCentroids.map(r => r.relative_path))
        const claimedNewDirs = new Set<string>()

        for (const row of existingCentroids) {
          const oldPath = row.relative_path
          if (activeDirs.has(oldPath)) continue

          // 识别 1-to-1 子目录重命名：该旧目录原有文件若全部（或绝大多数且目标为全新目录）迁入同一新目录，则级联改名而非删除
          const prevIds = oldDirToFileIds.get(oldPath)
          let renamedTarget: string | null = null
          if (prevIds && prevIds.size > 0) {
            const targetCounts = new Map<string, number>()
            for (const fid of prevIds) {
              const nextDir = newFileIdToDir.get(fid)
              if (nextDir && !existingCentroidSet.has(nextDir) && !claimedNewDirs.has(nextDir)) {
                targetCounts.set(nextDir, (targetCounts.get(nextDir) || 0) + 1)
              }
            }
            if (targetCounts.size === 1) {
              const [[onlyTarget, movedCount]] = Array.from(targetCounts.entries())
              if (movedCount === prevIds.size) {
                renamedTarget = onlyTarget
              }
            }
          }

          try {
            if (renamedTarget) {
              claimedNewDirs.add(renamedTarget)
              cascadeRenameCentroidPath(this.db, virtualDirectoryId, oldPath, renamedTarget)
            } else {
              cascadeDeleteCentroidPath(this.db, virtualDirectoryId, oldPath)
            }
          } catch (cascadeErr: any) {
            logger.warn(
              LogCategory.VIRTUAL_DIRECTORY,
              `[VirtualDirectoryService] 级联同步质心失败，事务将回滚 (vdirId=${virtualDirectoryId}, path=${oldPath}): ${cascadeErr?.message ?? cascadeErr}`
            )
            throw cascadeErr
          }
        }
      }
    })()
  }

  /**
   * 虚拟目录真差量安全批落库：
   * - 同 vdirId 单飞写锁 + 依托全局 PRAGMA busy_timeout = 5000 + SQLITE_BUSY 有界退避重试；
   * - 单 BEGIN IMMEDIATE 事务内闭环：先迁移 replaceFileIds 下反斜杠旧行，再按单 (vdirId, file_id) 真差量删除失效行，
   *   最后 ON CONFLICT DO UPDATE 写入新行并保留既有 created_at 与未显式覆盖的 meta。
   */
  async upsertDirectoryFilesBatch(
    virtualDirectoryId: number,
    files: UpsertDirectoryFileItem[],
    options?: UpsertDirectoryFilesBatchOptions
  ): Promise<UpsertDirectoryFilesBatchResult> {
    // @pitfall: 增量批写入必须走单 BEGIN IMMEDIATE 真差量（过滤 .keep 含 / 与 \），仅删失效行并 ON CONFLICT DO UPDATE 保留 meta/created_at | 禁改后果：重复路径脏行、元数据丢失或空目录蒸发 | 详见 docs/specs/organize-unbounded-batch-pipeline-and-virtualization-spec.md
    // @pitfall: 逻辑单元必读 file_unit_relations 且用独立 isMixedUnit；自动重跑禁删/禁分裂 user_* 行，仅用户显式移动可删旧路径 | 禁改后果：用户手动归类丢失或双目录重复出现同一文件 | 详见 docs/specs/universal-decision-classification-and-clustering-spec.md §8 设计点 4
    const prevLock = this._vdirWriteLocks.get(virtualDirectoryId) ?? Promise.resolve()
    let releaseLock!: () => void
    const currentLock = new Promise<void>(resolve => {
      releaseLock = resolve
    })
    const tailLock = prevLock.then(() => currentLock)
    this._vdirWriteLocks.set(virtualDirectoryId, tailLock)

    await prevLock
    try {
      const backoffDelays = [25, 50, 100, 200]
      let attempt = 0
      let outcome: {
        result: UpsertDirectoryFilesBatchResult
        pureRemovals: Array<{ fileId: number; folders: string[] }>
        restoredFolders: Array<{ fileId: number; folders: string[] }>
      }
      while (true) {
        try {
          outcome = this.executeUpsertDirectoryFilesBatchImmediate(
            virtualDirectoryId,
            files,
            options
          )
          break
        } catch (err) {
          if (isSqliteBusyError(err) && attempt < backoffDelays.length) {
            const delay = backoffDelays[attempt]
            attempt += 1
            await new Promise(resolve => setTimeout(resolve, delay))
            continue
          }
          throw err
        }
      }

      // T13: 事务提交后持久化纯移出负反馈与拖回剔除至 user-feedback.json（仅按 workspaceId 键控）
      if (options?.userFeedbackStore && options.workspaceId !== undefined) {
        for (const rem of outcome.pureRemovals) {
          if (rem.folders.length > 0) {
            try {
              await options.userFeedbackStore.recordPureRemoval(
                options.workspaceId,
                rem.fileId,
                rem.folders
              )
            } catch (err) {
              logger.warn(
                LogCategory.VIRTUAL_DIRECTORY,
                `[VirtualDirectoryService] 写入 user-feedback.json 纯移出负反馈失败（不阻断用户操作）: ${err}`
              )
            }
          }
        }
        for (const restored of outcome.restoredFolders) {
          if (restored.folders.length > 0) {
            try {
              await options.userFeedbackStore.clearRejectedFolders(
                options.workspaceId,
                restored.fileId,
                restored.folders
              )
            } catch (err) {
              logger.warn(
                LogCategory.VIRTUAL_DIRECTORY,
                `[VirtualDirectoryService] 清理 user-feedback.json 拖回负反馈失败（不阻断用户操作）: ${err}`
              )
            }
          }
        }
      }

      return outcome.result
    } finally {
      releaseLock()
      if (this._vdirWriteLocks.get(virtualDirectoryId) === tailLock) {
        this._vdirWriteLocks.delete(virtualDirectoryId)
      }
    }
  }

  /**
   * T09 (W2.4): 仅组织提交路径使用的代次安全 trace 合流方法。
   * - 严格保持锁序：先取 `_vdirWriteLocks` -> 再进 `BEGIN IMMEDIATE`；
   * - 零 Pro 依赖，仅消费 `RecentDecisionTraceVault` 中的不透明 JSON 字符串；
   * - 事务提交成功后才从 Vault 消费逐出已处理键；
   * - 目录失配时写 `overridden: true` + `finalFolder`（不写 `assignedBy`）并记录负反馈回调。
   */
  public async mergeOrganizeDecisionTraces(params: {
    workspaceId: number | string
    virtualDirectoryId: number
    commitTaskId: string
    commitRunSeq: number
    rows: Array<{ fileId: number; relativePath: string; targetFolder: string }>
    vault?: RecentDecisionTraceVault
    onOverrideMismatch?: (info: {
      virtualDirectoryId: number
      fileId: number
      recommendedFolder: string
      finalFolder: string
      taskId: string
    }) => void
  }): Promise<Record<number, MergeTraceRowResult>> {
    const {
      workspaceId,
      virtualDirectoryId,
      commitTaskId,
      commitRunSeq,
      rows,
      vault = recentDecisionTraceVault,
      onOverrideMismatch
    } = params

    const prevLock = this._vdirWriteLocks.get(virtualDirectoryId) ?? Promise.resolve()
    let releaseLock!: () => void
    const currentLock = new Promise<void>(resolve => {
      releaseLock = resolve
    })
    const tailLock = prevLock.then(() => currentLock)
    this._vdirWriteLocks.set(virtualDirectoryId, tailLock)

    await prevLock
    try {
      const db = this.getDatabase()
      const results: Record<number, MergeTraceRowResult> = {}
      const keysToConsume: Array<{ workspaceId: number | string; vdirId: number; fileId: number }> =
        []
      const pendingOverrides: Array<{
        virtualDirectoryId: number
        fileId: number
        recommendedFolder: string
        finalFolder: string
        taskId: string
      }> = []

      const tx = db.transaction(() => {
        for (const row of rows) {
          if (vault.isTombstoned(workspaceId, row.fileId, commitTaskId, commitRunSeq)) {
            results[row.fileId] = { status: 'skipped_mismatch_entry', reason: 'tombstoned' }
            continue
          }
          const entry = vault.get({
            workspaceId,
            vdirId: virtualDirectoryId,
            fileId: row.fileId
          })
          if (!entry) {
            results[row.fileId] = { status: 'skipped_not_found' }
            continue
          }
          const res = mergeDecisionTraceRowInSqlite(db, {
            virtualDirectoryId,
            fileId: row.fileId,
            relativePath: row.relativePath,
            targetFolder: row.targetFolder,
            entry,
            commitTaskId,
            commitRunSeq,
            onOverrideMismatch: info => pendingOverrides.push(info)
          })
          results[row.fileId] = res
          if (res.status === 'merged' || res.status === 'overridden') {
            keysToConsume.push({
              workspaceId,
              vdirId: virtualDirectoryId,
              fileId: row.fileId
            })
          }
        }
      })

      tx.immediate()

      // 事务提交成功后才消费逐出对应 Vault 键
      for (const k of keysToConsume) {
        vault.delete(k)
      }
      if (onOverrideMismatch) {
        for (const info of pendingOverrides) {
          onOverrideMismatch(info)
        }
      }

      return results
    } finally {
      releaseLock()
      if (this._vdirWriteLocks.get(virtualDirectoryId) === tailLock) {
        this._vdirWriteLocks.delete(virtualDirectoryId)
      }
    }
  }

  private executeUpsertDirectoryFilesBatchImmediate(
    virtualDirectoryId: number,
    files: UpsertDirectoryFileItem[],
    options?: UpsertDirectoryFilesBatchOptions
  ): {
    result: UpsertDirectoryFilesBatchResult
    pureRemovals: Array<{ fileId: number; folders: string[] }>
    restoredFolders: Array<{ fileId: number; folders: string[] }>
  } {
    const db = this.db
    const tx = db.transaction(() => {
      const vdExists = db
        .prepare('SELECT 1 FROM virtual_directories WHERE id = ?')
        .get(virtualDirectoryId)
      if (!vdExists) {
        throw new Error(`Virtual directory with id ${virtualDirectoryId} does not exist`)
      }

      const now = new Date().toISOString()
      const mode = options?.mode
      const normalizePosixPath = (p: string): string =>
        (p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')

      // 1. 过滤幽灵 fileId 并批量补齐 file_fingerprint（单参数 json_each）
      const incomingIds = Array.from(
        new Set(files.map(f => f.fileId).filter(id => Number.isFinite(id)))
      )
      const fpByFileId = new Map<number, string>()
      const DB_CHUNK = 500
      if (incomingIds.length > 0) {
        const fpStmt = db.prepare(
          'SELECT id, file_fingerprint FROM workspace_files WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))'
        )
        for (let i = 0; i < incomingIds.length; i += DB_CHUNK) {
          const chunk = incomingIds.slice(i, i + DB_CHUNK)
          const rows = fpStmt.all(JSON.stringify(chunk)) as Array<{
            id: number
            file_fingerprint: string | null
          }>
          for (const row of rows) {
            fpByFileId.set(row.id, row.file_fingerprint || '')
          }
        }
      }

      const skippedGhostSet = new Set<number>()
      const dedupedValidItems: Array<{
        fileId: number
        relativePath: string
        fileFingerprint: string
        meta: string
        hasExplicitMeta: number
        assignedBy?: VirtualDirectoryAssignedBy
        addRejectedFolderIds?: string[]
        removeRejectedFolderIds?: string[]
        decisionTrace?: DecisionTrace | null
        updatedAt?: string
        hasStructuredPatch: boolean
      }> = []
      const seenPair = new Set<string>()
      const desiredPathsByFileId = new Map<number, Set<string>>()

      for (const item of files) {
        if (!fpByFileId.has(item.fileId)) {
          skippedGhostSet.add(item.fileId)
          continue
        }
        const normalizedPath = normalizePosixPath(item.relativePath)
        if (!normalizedPath) continue
        const pairKey = `${item.fileId}::${normalizedPath}`
        if (seenPair.has(pairKey)) continue
        seenPair.add(pairKey)

        const hasStructuredPatch =
          item.assignedBy !== undefined ||
          (item.addRejectedFolderIds !== undefined && item.addRejectedFolderIds.length > 0) ||
          (item.removeRejectedFolderIds !== undefined && item.removeRejectedFolderIds.length > 0) ||
          item.decisionTrace !== undefined ||
          item.updatedAt !== undefined

        const hasExplicit =
          item.hasExplicitMeta !== undefined
            ? Boolean(item.hasExplicitMeta)
            : item.meta !== undefined || hasStructuredPatch

        dedupedValidItems.push({
          fileId: item.fileId,
          relativePath: normalizedPath,
          fileFingerprint: fpByFileId.get(item.fileId) || '',
          meta: item.meta ?? '{}',
          hasExplicitMeta: hasExplicit ? 1 : 0,
          assignedBy: item.assignedBy,
          addRejectedFolderIds: item.addRejectedFolderIds,
          removeRejectedFolderIds: item.removeRejectedFolderIds,
          decisionTrace: item.decisionTrace,
          updatedAt: item.updatedAt,
          hasStructuredPatch
        })
        let set = desiredPathsByFileId.get(item.fileId)
        if (!set) {
          set = new Set<string>()
          desiredPathsByFileId.set(item.fileId, set)
        }
        set.add(normalizedPath)
      }

      if (skippedGhostSet.size > 0) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `upsertDirectoryFilesBatch: 过滤了 ${skippedGhostSet.size} 个不存在于 workspace_files 的幽灵 fileId`
        )
      }

      // 2. 目标受控 fileId 集合 = options.replaceFileIds ∪ 有效写入 fileId
      const targetReplaceSet = new Set<number>()
      if (options?.replaceFileIds) {
        for (const id of options.replaceFileIds) {
          if (Number.isFinite(id)) targetReplaceSet.add(id)
        }
      }
      for (const id of desiredPathsByFileId.keys()) {
        targetReplaceSet.add(id)
      }
      const targetReplaceIds = Array.from(targetReplaceSet)

      let migratedBackslashCount = 0
      let deletedCount = 0
      const protectedFileIds = new Set<number>()
      const protectedPathsByFileId = new Map<number, Set<string>>()
      const existingMetaByPair = new Map<string, string>()
      const deletedFoldersByFileId = new Map<number, string[]>()
      const carriedRejectedByFileId = new Map<number, string[]>()
      const carriedTraceByFileId = new Map<number, DecisionTrace>()
      const pureRemovals: Array<{ fileId: number; folders: string[] }> = []
      const restoredFolders: Array<{ fileId: number; folders: string[] }> = []

      // 3. 先迁后差：同一事务内先将含反斜杠的非 .keep 旧行迁移至 POSIX '/' 路径并删除原 '\' 行
      if (targetReplaceIds.length > 0) {
        const selectBackslashStmt = db.prepare(
          `SELECT file_id, file_fingerprint, relative_path, meta, created_at
           FROM virtual_directory_files
           WHERE virtual_directory_id = ?
             AND file_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             AND ${NON_KEEP_FILTER_SQL}
             AND INSTR(relative_path, ?) > 0`
        )
        const insertMigratedStmt = db.prepare(
          `INSERT INTO virtual_directory_files
             (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(virtual_directory_id, file_id, relative_path) DO NOTHING`
        )
        const deleteExactRowStmt = db.prepare(
          `DELETE FROM virtual_directory_files
           WHERE virtual_directory_id = ? AND file_id = ? AND relative_path = ?`
        )

        for (let i = 0; i < targetReplaceIds.length; i += DB_CHUNK) {
          const chunk = targetReplaceIds.slice(i, i + DB_CHUNK)
          const legacyRows = selectBackslashStmt.all(
            virtualDirectoryId,
            JSON.stringify(chunk),
            ...NON_KEEP_FILTER_PARAMS,
            '\\'
          ) as Array<{
            file_id: number
            file_fingerprint: string
            relative_path: string
            meta: string
            created_at: string
          }>
          for (const row of legacyRows) {
            const migratedPath = normalizePosixPath(row.relative_path)
            if (migratedPath && migratedPath !== row.relative_path) {
              insertMigratedStmt.run(
                virtualDirectoryId,
                row.file_id,
                row.file_fingerprint,
                migratedPath,
                row.meta ?? '{}',
                row.created_at ?? now
              )
              deleteExactRowStmt.run(virtualDirectoryId, row.file_id, row.relative_path)
              migratedBackslashCount += 1
            }
          }
        }

        // 4. 按单 (vdirId, file_id) 的 relative_path 真差集，仅删除已失效行（保护 .keep 锚点；auto_rerun 保护 user_* 与 legacy_unknown）
        const selectExistingStmt = db.prepare(
          `SELECT file_id, relative_path, meta
           FROM virtual_directory_files
           WHERE virtual_directory_id = ?
             AND file_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
             AND ${NON_KEEP_FILTER_SQL}`
        )
        for (let i = 0; i < targetReplaceIds.length; i += DB_CHUNK) {
          const chunk = targetReplaceIds.slice(i, i + DB_CHUNK)
          const existingRows = selectExistingStmt.all(
            virtualDirectoryId,
            JSON.stringify(chunk),
            ...NON_KEEP_FILTER_PARAMS
          ) as Array<{ file_id: number; relative_path: string; meta: string | null }>

          for (const row of existingRows) {
            existingMetaByPair.set(`${row.file_id}::${row.relative_path}`, row.meta ?? '{}')
            const parsedMeta = parseVirtualDirectoryFileMeta(row.meta)
            const isProtected = isUserAssignedMeta(parsedMeta) || isLegacyUnknownMeta(parsedMeta)

            if (mode === 'auto_rerun' && isProtected) {
              protectedFileIds.add(row.file_id)
              let pSet = protectedPathsByFileId.get(row.file_id)
              if (!pSet) {
                pSet = new Set<string>()
                protectedPathsByFileId.set(row.file_id, pSet)
              }
              pSet.add(row.relative_path)
              // 自动重跑跳过删除 user_* 与 legacy_unknown 行
              continue
            }

            const desired = desiredPathsByFileId.get(row.file_id)
            if (!desired || !desired.has(row.relative_path)) {
              const info = deleteExactRowStmt.run(
                virtualDirectoryId,
                row.file_id,
                row.relative_path
              )
              deletedCount += info.changes

              if (info.changes > 0 && mode === 'user_explicit_move') {
                const oldFolder = extractParentFolderPath(row.relative_path)
                if (oldFolder) {
                  const list = deletedFoldersByFileId.get(row.file_id) ?? []
                  if (!list.includes(oldFolder)) list.push(oldFolder)
                  deletedFoldersByFileId.set(row.file_id, list)
                }
                if (
                  Array.isArray(parsedMeta.rejectedFolderIds) &&
                  parsedMeta.rejectedFolderIds.length > 0
                ) {
                  const carried = carriedRejectedByFileId.get(row.file_id) ?? []
                  for (const rf of parsedMeta.rejectedFolderIds) {
                    if (!carried.includes(rf)) carried.push(rf)
                  }
                  carriedRejectedByFileId.set(row.file_id, carried)
                }
                // 同事务携带旧行被纠正前的 decisionTrace 至新行（单槽 <= 300B）
                if (parsedMeta.decisionTrace && !carriedTraceByFileId.has(row.file_id)) {
                  carriedTraceByFileId.set(row.file_id, parsedMeta.decisionTrace)
                }
              }
            }
          }
        }

        // 记录纯移出目录的负反馈（replaceFileIds 中被删旧行且无新路径的文件）
        if (mode === 'user_explicit_move') {
          for (const [fid, removedFolders] of deletedFoldersByFileId.entries()) {
            const desired = desiredPathsByFileId.get(fid)
            if ((!desired || desired.size === 0) && removedFolders.length > 0) {
              pureRemovals.push({ fileId: fid, folders: removedFolders })
            }
          }
        }
      }

      // 5. 批量 UPSERT（保留既有 created_at 与未显式覆盖的 meta；auto_rerun 跳冲突新行防双份分裂；单事务原子 JSON patch）
      let upsertedCount = 0
      if (dedupedValidItems.length > 0) {
        const upsertStmt = db.prepare(
          `INSERT INTO virtual_directory_files
             (virtual_directory_id, file_id, file_fingerprint, relative_path, meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(virtual_directory_id, file_id, relative_path) DO UPDATE SET
             file_fingerprint = excluded.file_fingerprint,
             meta = CASE WHEN ? = 1 THEN excluded.meta ELSE virtual_directory_files.meta END`
        )
        for (const item of dedupedValidItems) {
          const isIncomingUser = isUserAssignedBy(item.assignedBy)

          // T13: auto_rerun 模式下，对已受保护（user_* / legacy_unknown）的 fileId 跳过同路径与跨路径非用户写入（零双份分裂、零覆写）
          if (mode === 'auto_rerun' && protectedFileIds.has(item.fileId) && !isIncomingUser) {
            continue
          }

          const pairKey = `${item.fileId}::${item.relativePath}`
          const existingRawMeta = existingMetaByPair.get(pairKey)
          let finalMeta = item.meta
          let finalHasExplicitMeta = item.hasExplicitMeta

          if (mode === 'user_explicit_move' || item.hasStructuredPatch) {
            const targetFolder = extractParentFolderPath(item.relativePath)
            const deletedFolders =
              mode === 'user_explicit_move' ? (deletedFoldersByFileId.get(item.fileId) ?? []) : []
            const carriedRejected =
              mode === 'user_explicit_move' ? (carriedRejectedByFileId.get(item.fileId) ?? []) : []
            const carriedTrace =
              mode === 'user_explicit_move' ? carriedTraceByFileId.get(item.fileId) : undefined

            const addRejected = [
              ...carriedRejected,
              ...deletedFolders.filter(f => f !== targetFolder),
              ...(item.addRejectedFolderIds ?? [])
            ]
            const removeRejected = [
              ...(mode === 'user_explicit_move' && targetFolder ? [targetFolder] : []),
              ...(item.removeRejectedFolderIds ?? [])
            ]

            if (mode === 'user_explicit_move' && targetFolder) {
              restoredFolders.push({ fileId: item.fileId, folders: [targetFolder] })
            }

            // 显式移动时若旧行携带纠正前 decisionTrace 且新项未传新 trace，保留旧行纠正前 trace（不被 user_drag 覆写）
            const effectiveTrace =
              item.decisionTrace !== undefined ? item.decisionTrace : carriedTrace

            const baseRawMeta =
              existingRawMeta !== undefined
                ? existingRawMeta
                : item.meta && item.meta !== '{}'
                  ? item.meta
                  : '{}'

            finalMeta = patchVirtualDirectoryFileMeta(
              baseRawMeta,
              {
                assignedBy:
                  item.assignedBy ?? (mode === 'user_explicit_move' ? 'user_drag' : undefined),
                addRejectedFolderIds: addRejected,
                removeRejectedFolderIds: removeRejected,
                updatedAt: item.updatedAt ?? now,
                decisionTrace: effectiveTrace
              },
              {
                allowOverwriteProtected:
                  mode === 'user_explicit_move' || mode === 'user_explicit_reorganize',
                onDecisionTraceError: options?.onDecisionTraceError,
                traceSerializer: options?.traceSerializer
              }
            )
            finalHasExplicitMeta = 1
          }

          upsertStmt.run(
            virtualDirectoryId,
            item.fileId,
            item.fileFingerprint,
            item.relativePath,
            finalMeta,
            now,
            finalHasExplicitMeta
          )
          upsertedCount += 1
        }
      }

      db.prepare('UPDATE virtual_directories SET updated_at = ? WHERE id = ?').run(
        now,
        virtualDirectoryId
      )

      return {
        result: {
          upsertedCount,
          deletedCount,
          migratedBackslashCount,
          skippedGhostFileIds: Array.from(skippedGhostSet),
          ...(protectedFileIds.size > 0 ? { protectedFileIds: Array.from(protectedFileIds) } : {})
        },
        pureRemovals,
        restoredFolders
      }
    })

    return tx.immediate()
  }

  async getVirtualDirectoryFileCount(virtualDirectoryId: number | string): Promise<number> {
    try {
      const row = this.db
        .prepare(
          'SELECT COUNT(*) as count FROM virtual_directory_files WHERE virtual_directory_id = ?'
        )
        .get(virtualDirectoryId) as { count: number } | undefined
      return row?.count ?? 0
    } catch (error) {
      logger.error(
        LogCategory.VIRTUAL_DIRECTORY,
        'Failed to get virtual directory file count:',
        error
      )
      return 0
    }
  }

  async getVirtualDirectoryFiles(
    virtualDirectoryId: number | string,
    options?: { includeKeepFiles?: boolean }
  ): Promise<VirtualDirectoryFileRow[]> {
    let showMissing = true
    try {
      showMissing = ConfigOrchestrator.getInstance().getValue<boolean>('SHOW_MISSING_FILES') ?? true
    } catch {
      // default true if uninitialized
    }

    const vdIdStr = String(virtualDirectoryId)
    const vdIdNum = parseInt(vdIdStr, 10)

    let query = `
        SELECT
          vdf.file_id as fileId,
          vdf.file_fingerprint as fileFingerprint,
          vdf.relative_path as relativePath,
          vdf.virtual_directory_id as virtualDirectoryId,
          vdf.created_at as createdAt,
          f.smart_name as smartName,
          wf.name,
          wf.path as originalPath,
          wf.thumbnail_path as thumbnailPath,
          f.size,
          f.description,
          f.author,
          f.language,
          fc.quality_score as qualityScore,
          wf.status as status,
          wf.last_analyzed_at as analyzedAt,
          wf.modified_at as modifiedAt,
          (
            SELECT json_group_array(COALESCE(ft.name, ftr.tag_code))
            FROM file_tag_relations ftr
            LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
            WHERE ftr.file_fingerprint = f.file_fingerprint
          ) as tags
        FROM virtual_directory_files vdf
               JOIN workspace_files wf ON vdf.file_id = wf.id
               JOIN files f ON vdf.file_fingerprint = f.file_fingerprint
               LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
        WHERE vdf.virtual_directory_id = ? OR vdf.virtual_directory_id = ?
    `

    if (!showMissing) {
      query += ' AND wf.status = 1'
    }

    const rows = this.db
      .prepare(query)
      .all(virtualDirectoryId, isNaN(vdIdNum) ? -1 : vdIdNum) as any[]

    logger.info(
      LogCategory.VIRTUAL_DIRECTORY,
      `[后端] getVirtualDirectoryFiles 查出 rows 条数: ${rows.length}, virtualDirectoryId: ${virtualDirectoryId}`
    )

    return rows
      .map(row => {
        if (!options?.includeKeepFiles && row.relativePath) {
          const rel = row.relativePath.trim()
          if (rel.endsWith('.keep') || rel.endsWith('/.keep') || rel.endsWith('\\.keep')) {
            return null
          }
        }
        let currentStatus = row.status ?? 1
        if (currentStatus === 1 && row.originalPath && !fs.existsSync(row.originalPath)) {
          currentStatus = 0
          try {
            this.db.prepare('UPDATE workspace_files SET status = 0 WHERE id = ?').run(row.fileId)
          } catch {
            // ignore
          }
        } else if (currentStatus === 0 && row.originalPath && fs.existsSync(row.originalPath)) {
          currentStatus = 1
          try {
            this.db.prepare('UPDATE workspace_files SET status = 1 WHERE id = ?').run(row.fileId)
          } catch {
            // ignore
          }
        }
        if (!showMissing && currentStatus === 0) {
          return null
        }
        let normalizedTags = row.tags
        if (typeof row.tags === 'string' && row.tags.includes('.')) {
          try {
            const arr = JSON.parse(row.tags) as string[]
            if (Array.isArray(arr)) {
              normalizedTags = JSON.stringify(
                arr.map(item => {
                  if (item && item.includes('.')) {
                    return getCanonicalConceptName(item) || item.split('.').pop() || item
                  }
                  return item
                })
              )
            }
          } catch {
            // keep original
          }
        }
        const normalizedThumb =
          typeof row.thumbnailPath === 'string' && row.thumbnailPath.trim()
            ? row.thumbnailPath.trim()
            : undefined
        return {
          ...row,
          thumbnailPath: normalizedThumb,
          tags: normalizedTags,
          status: currentStatus
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
  }

  async listFiles(
    virtualDirectoryId: number | string,
    options?: { includeKeepFiles?: boolean }
  ): Promise<VirtualDirectoryFileRow[]> {
    return this.getVirtualDirectoryFiles(virtualDirectoryId, options)
  }

  /**
   * 增量整理模式下，提取并过滤待整理文件列表
   * 过滤掉已经在该虚拟目录非未归类子目录中整理完毕的文件
   */
  async getIncrementalFilesToOrganize<T extends { id: number | string }>(
    workspaceId: number,
    virtualDirectoryId: number,
    inputFiles: T[]
  ): Promise<T[]> {
    this.ensureInitialized()
    const safeInputFiles = Array.isArray(inputFiles) ? inputFiles : []
    if (!virtualDirectoryId || safeInputFiles.length === 0) {
      return safeInputFiles
    }

    try {
      // 1. 查询该虚拟目录中所有在非未归类目录中的 file_id
      const rows = this.db
        .prepare(
          `SELECT file_id, relative_path
           FROM virtual_directory_files
           WHERE virtual_directory_id = ?`
        )
        .all(virtualDirectoryId) as Array<{ file_id: number; relative_path: string }>

      const classifiedFileIds = new Set<string>()
      for (const row of rows) {
        const rel = (row.relative_path || '').trim()
        // 只要不是未归类开头、为空或占位符 .keep，均视为已归类完毕
        const isUnclassified =
          !rel ||
          rel === UNCLASSIFIED_NAME ||
          rel.startsWith(`${UNCLASSIFIED_NAME}/`) ||
          rel.startsWith(`${UNCLASSIFIED_NAME}\\`) ||
          rel.endsWith('.keep')
        if (!isUnclassified) {
          classifiedFileIds.add(String(row.file_id))
        }
      }

      // 2. 过滤掉处于已归类目录中的文件
      return safeInputFiles.filter(file => file && !classifiedFileIds.has(String(file.id)))
    } catch (error) {
      logger.error(
        LogCategory.VIRTUAL_DIRECTORY,
        'Failed to get incremental files to organize:',
        error
      )
      return safeInputFiles
    }
  }

  /**
   * 增量整理同步目录树：对比提交的新目录树与原有映射
   * 若原存在的目录节点被用户删除，将该节点原有的文件移至 "未归类" 路径
   */
  async syncIncrementalDirectoryTree(
    virtualDirectoryId: number,
    selectedTagsTree: any[]
  ): Promise<void> {
    this.ensureInitialized()
    if (!virtualDirectoryId || !Array.isArray(selectedTagsTree)) return

    // 0. 安全校验：确认该 ID 的虚拟目录在数据库中真实存在
    const vdExists = this.db
      .prepare('SELECT 1 FROM virtual_directories WHERE id = ?')
      .get(virtualDirectoryId)
    if (!vdExists) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[syncIncrementalDirectoryTree] 尝试同步不存在或已被删除的虚拟目录 ID: ${virtualDirectoryId}，跳过同步`
      )
      return
    }

    // 1. 递归提取 selectedTagsTree 中每个物理文件的最新 relative_path 映射
    const fileInputs: VirtualDirectoryFileInput[] = []
    const seenMap = new Set<string>()

    let anyFile: { fileId: number; fileFingerprint: string } | undefined
    const findAnchorFile = (nodes: any[]) => {
      for (const n of nodes || []) {
        if (!n) continue
        if (Array.isArray(n.files) && n.files.length > 0) {
          for (const f of n.files) {
            const fid = f.fileId ?? f.file_id ?? f.id
            if (fid != null && Number(fid) > 0) {
              anyFile = {
                fileId: Number(fid),
                fileFingerprint: String(f.fileFingerprint ?? f.file_fingerprint ?? '')
              }
              return
            }
          }
        }
        if (Array.isArray(n.subdirectories) && n.subdirectories.length > 0) {
          findAnchorFile(n.subdirectories)
          if (anyFile) return
        }
      }
    }
    findAnchorFile(selectedTagsTree)

    if (!anyFile) {
      const vd = this.db
        .prepare('SELECT workspace_id FROM virtual_directories WHERE id = ?')
        .get(virtualDirectoryId) as any
      if (vd?.workspace_id) {
        const row = this.db
          .prepare(
            'SELECT id as fileId, file_fingerprint as fileFingerprint FROM workspace_files WHERE workspace_id = ? LIMIT 1'
          )
          .get(vd.workspace_id) as any
        if (row?.fileId) {
          anyFile = {
            fileId: Number(row.fileId),
            fileFingerprint: String(row.fileFingerprint || '')
          }
        }
      }
    }

    const traverseForInputs = (nodes: any[], currentPath: string) => {
      for (const node of nodes) {
        if (!node) continue
        const rawName = node.name || node.id || ''
        const nodeName = sanitizeDirectoryName(rawName).trim()
        if (!nodeName) continue
        const dirPath = currentPath ? `${currentPath}/${nodeName}` : nodeName

        const hasFiles = Array.isArray(node.files) && node.files.length > 0
        const hasSubs = Array.isArray(node.subdirectories) && node.subdirectories.length > 0

        if (hasFiles) {
          for (const f of node.files) {
            if (!f) continue
            const fid = f.fileId ?? f.file_id ?? f.id
            const fileName = f.name || f.smartName || f.originalPath || ''
            if (fid != null && Number(fid) > 0 && fileName) {
              const relPath = `${dirPath}/${fileName}`
              const key = `${fid}::${relPath}`
              if (!seenMap.has(key)) {
                seenMap.add(key)
                fileInputs.push({
                  fileId: Number(fid),
                  fileFingerprint: String(f.fileFingerprint ?? f.file_fingerprint ?? ''),
                  relativePath: relPath
                })
              }
            }
          }
        }

        if (hasSubs) {
          traverseForInputs(node.subdirectories, dirPath)
        }

        const isUnclassNode =
          nodeName === UNCLASSIFIED_NAME || Boolean((node as any).isUnclassified)

        if (!hasFiles && !hasSubs && anyFile && !isUnclassNode) {
          const relPath = `${dirPath}/.keep`
          const key = `${anyFile.fileId}::${relPath}`
          if (!seenMap.has(key)) {
            seenMap.add(key)
            fileInputs.push({
              fileId: anyFile.fileId,
              fileFingerprint: anyFile.fileFingerprint,
              relativePath: relPath
            })
          }
        }
      }
    }

    traverseForInputs(selectedTagsTree, '')

    // 2.5 将本次提交树中不再包含的原有文件（即被删除节点上的文件）重分配至 "未归类" 路径，
    //     避免删除目录节点导致文件映射直接丢失
    const retainedFileIds = new Set<number>()
    for (const f of fileInputs) retainedFileIds.add(f.fileId)
    const existingRows = this.db
      .prepare(
        'SELECT file_id, file_fingerprint, relative_path FROM virtual_directory_files WHERE virtual_directory_id = ?'
      )
      .all(virtualDirectoryId) as any[]
    for (const row of existingRows || []) {
      const fid = Number(row.file_id)
      if (!fid || retainedFileIds.has(fid)) continue
      const fileName = row.relative_path ? path.basename(row.relative_path) : ''
      if (!fileName || fileName === '.keep') continue
      const relPath = `${UNCLASSIFIED_NAME}/${fileName}`
      const key = `${fid}::${relPath}`
      if (!seenMap.has(key)) {
        seenMap.add(key)
        fileInputs.push({
          fileId: fid,
          fileFingerprint: String(row.file_fingerprint || ''),
          relativePath: relPath
        })
      }
    }

    if (fileInputs.length > 0) {
      // 2. 调用原生的 replaceFiles 原子操作，将整棵树的全量相对路径写入 SQLite 数据库
      await this.replaceFiles(virtualDirectoryId, fileInputs)
      logger.info(
        LogCategory.VIRTUAL_DIRECTORY,
        `[增量/找补同步] 成功全量落库 ${fileInputs.length} 个文件映射到 SQLite, vdirId: ${virtualDirectoryId}`
      )
    }
  }

  /**
   * 物理硬链接差异化增量同步
   * 仅当对应的虚拟目录之前已经物理导出过时，才增量创建/移动硬链接
   */
  async syncPhysicalHardlinks(
    virtualDirectoryId: number,
    workspacePath: string
  ): Promise<{ skipped: boolean; syncedCount?: number }> {
    this.ensureInitialized()
    const vd = await this.get(virtualDirectoryId)
    if (!vd || !workspacePath) {
      return { skipped: true }
    }

    const physicalVdRoot = path.join(workspacePath, VIRTUAL_DIRECTORY_ROOT, vd.name)
    const exists = await fs.pathExists(physicalVdRoot)
    if (!exists) {
      // 若尚未导出，跳过磁盘硬链接更新
      return { skipped: true }
    }

    const files = await this.getVirtualDirectoryFiles(virtualDirectoryId)
    let syncedCount = 0

    for (const file of files) {
      if (!file.originalPath || !fs.existsSync(file.originalPath)) continue

      const fileName = file.smartName || file.name || path.basename(file.originalPath)
      const relPath = file.relativePath || ''
      if (!relPath) continue

      // 提取相对路径的目录部分
      const relDir = path.dirname(relPath)
      const targetDir =
        relDir === '.' || relDir === '' ? physicalVdRoot : path.join(physicalVdRoot, relDir)

      await fs.ensureDir(targetDir)
      const targetLinkPath = path.join(targetDir, fileName)

      // 如果目标硬链接路径尚不存在，创建硬链接
      if (!fs.existsSync(targetLinkPath)) {
        try {
          await fs.link(file.originalPath, targetLinkPath)
          syncedCount++
        } catch (linkErr) {
          // 降级为 fs.copy（兼容 Windows 跨盘符硬链接限制）
          try {
            await fs.copy(file.originalPath, targetLinkPath)
            syncedCount++
          } catch (copyErr: any) {
            logger.warn(
              LogCategory.VIRTUAL_DIRECTORY,
              `Failed to create hardlink (${file.originalPath} -> ${targetLinkPath}): linkErr=${(linkErr as any)?.message}, copyErr=${(copyErr as any)?.message}`
            )
          }
        }
      }
    }

    return { skipped: false, syncedCount }
  }

  async updateAllVirtualDirectories(workspacePath: string): Promise<void> {
    logger.info(
      LogCategory.VIRTUAL_DIRECTORY,
      `Updating all virtual directories for workspace: ${workspacePath}`
    )
    // This is a placeholder for actual logic that would refresh VD content
    // when files change, but for now we just log it to satisfy the caller.
  }

  /**
   * 从 AI 整理方案保存为虚拟目录
   */
  async saveFromPlan(
    workspaceId: number,
    name: string,
    structure: AIDirectoryStructure
  ): Promise<VirtualDirectory> {
    this.ensureInitialized()
    return this._aiSchemeGenerator!.saveFromPlan(workspaceId, name, structure)
  }

  // ---------- 树形结构查询 ----------
  async getTreeSnapshotAsTree(virtualDirectoryId: number | string): Promise<{
    tree: VirtualDirectoryNode[]
    fileMap: Map<string, VirtualDirectoryFileRow>
    rootNode: VirtualDirectoryNode
  }> {
    this.ensureInitialized()
    return this._treeBuilder!.getTreeSnapshotAsTree(virtualDirectoryId)
  }

  // ---------- 物理导出 ----------
  async exportToPhysical(
    virtualDirectoryId: number,
    options?: { onProgress?: (progress: number) => void }
  ): Promise<PhysicalExportResult> {
    this.ensureInitialized()
    return this._exporter!.exportToPhysical(virtualDirectoryId, options)
  }

  // ---------- AI 相关 ----------
  async generateNameAndStrategyCandidates(
    workspaceId: number,
    count = 3,
    userHint?: string,
    organizeMode?: 'fast-organize' | 'fine-organize',
    /** 可选：仅限这些文件ID的数据用于构建提示词 */
    selectedFileIds?: number[]
  ): Promise<{
    candidates: Array<{
      name: string
      strategy: string
      perspective: string
      rationale: string
    }>
  }> {
    this.ensureInitialized()
    return this._aiSchemeGenerator!.generateNameAndStrategyCandidates(
      workspaceId,
      count,
      userHint,
      organizeMode,
      selectedFileIds
    )
  }

  async checkIsLimitPredict(): Promise<boolean> {
    this.ensureInitialized()
    return this._aiSchemeGenerator!.checkIsLimitPredict()
  }

  /**
   * 基于端侧 384d 密集向量与 Omni 约束层次聚类 (HAC) 生成目录整理方案 (Issue #633)
   */
  async generateHACClusterScheme(
    workspaceId: number,
    selectedFileIds?: number[],
    userPrompt?: string,
    options?: {
      distanceThreshold?: number
      maxLeafSize?: number
      maxDepth?: number
      maxRootDirectories?: number
      maxSubdirectories?: number
      similarityThreshold?: number
      embeddingProfile?: string
      embeddingDim?: number
      clusteringMode?: ClusteringMode
      constraints?: {
        mustLink: Array<[string, string]>
        cannotLink: Array<[string, string]>
      }
    }
  ): Promise<AIDirectoryStructure | null> {
    this.ensureInitialized()
    // 功能开关降级：向量数据源迁移期间禁用，避免无向量时恒降级返回 null
    if (!HAC_FEATURE_FLAGS.ENABLE_HAC_CLUSTERING) return null
    return this._aiSchemeGenerator!.generateHACClusterScheme(
      workspaceId,
      selectedFileIds,
      userPrompt,
      options
    )
  }

  /**
   * 旁路结构化返回版本（Spec §3.4.4）：
   * 透传失败原因、断点续算标记与文档级进度，供 IPC 层向 UI 输出零黑话状态。
   */
  async generateHACClusterSchemeWithMeta(
    workspaceId: number,
    selectedFileIds?: number[],
    userPrompt?: string,
    options?: {
      distanceThreshold?: number
      maxLeafSize?: number
      maxDepth?: number
      maxRootDirectories?: number
      maxSubdirectories?: number
      similarityThreshold?: number
      embeddingProfile?: string
      embeddingDim?: number
      clusteringMode?: ClusteringMode
      constraints?: {
        mustLink: Array<[string, string]>
        cannotLink: Array<[string, string]>
      }
      signal?: AbortSignal
      onSessionCreated?: (sessionId: string) => void
      onProgress?: (progress: {
        phase: 'prewarm' | 'clustering'
        completed: number
        total: number
      }) => void
    }
  ): Promise<SmartClusteringSchemeOutcome> {
    this.ensureInitialized()
    if (!HAC_FEATURE_FLAGS.ENABLE_HAC_CLUSTERING) {
      return { ok: false, failureReason: 'engine_error', resumable: false }
    }
    return this._aiSchemeGenerator!.generateHACClusterSchemeWithMeta(
      workspaceId,
      selectedFileIds,
      userPrompt,
      options
    )
  }

  async reorganize(
    virtualDirectoryId: number,
    options: DirectoryReorganizeOptions
  ): Promise<DirectoryReorganizeResult> {
    this.ensureInitialized()
    return this._aiSchemeGenerator!.reorganize(virtualDirectoryId, options)
  }

  public async copyReadmeFile(virtualDirPath: string): Promise<void> {
    return copyReadmeFile(virtualDirPath)
  }

  // ─── 统一标签树与过滤查询接口 (TagTreeQuery) ──────────────────────────

  invalidateDimensionGroupsCache(): void {
    this._tagTreeQuery?.invalidateDimensionGroupsCache()
  }

  async getDimensionGroups(
    options?: import('@firefly/types').GetDimensionGroupsOptions | string,
    language?: string
  ): Promise<import('@firefly/types').DimensionGroupsResponse> {
    this.ensureInitialized()
    return this._tagTreeQuery!.getDimensionGroups(options, language)
  }

  async getFilteredFiles(params: any): Promise<import('@firefly/types').FileItem[]> {
    this.ensureInitialized()
    return this._tagTreeQuery!.getFilteredFiles(params)
  }

  async getFilteredFilesPaged(
    params: any
  ): Promise<import('@firefly/types').FilteredFilesResponse> {
    this.ensureInitialized()
    return this._tagTreeQuery!.getFilteredFilesPaged(params)
  }

  async getAnalyzedFilesCount(workspaceDirectoryPath?: string): Promise<number> {
    this.ensureInitialized()
    return this._tagTreeQuery!.getAnalyzedFilesCount(workspaceDirectoryPath)
  }

  // ─── 统一保存目录管理接口 (PersistenceManager) ──────────────────

  async getSavedDirectories(workspaceDirectoryPath?: string) {
    this.ensureInitialized()
    return this._persistenceManager!.getSavedDirectories(workspaceDirectoryPath)
  }

  async saveDirectory(directory: any, workspaceDirectoryPath?: string) {
    this.ensureInitialized()
    return this._persistenceManager!.saveDirectory(directory, workspaceDirectoryPath || '')
  }

  async batchSaveDirectories(directories: any[], workspaceDirectoryPath: string) {
    this.ensureInitialized()
    return this._persistenceManager!.batchSaveDirectories(directories, workspaceDirectoryPath, d =>
      this._persistenceManager!.saveDirectory(d, workspaceDirectoryPath)
    )
  }

  async deleteDirectory(id: string) {
    this.ensureInitialized()
    return this._persistenceManager!.deleteDirectory(id)
  }

  async renameDirectory(id: string, newName: string) {
    this.ensureInitialized()
    return this._persistenceManager!.renameDirectory(id, newName)
  }

  async isFirstVirtualDirectory(workspaceDirectoryPath?: string): Promise<boolean> {
    this.ensureInitialized()
    return this._persistenceManager!.isFirstVirtualDirectory(workspaceDirectoryPath)
  }

  async isFirst(workspaceDirectoryPath?: string): Promise<boolean> {
    return this.isFirstVirtualDirectory(workspaceDirectoryPath)
  }

  // ─── 统一硬链接与清理接口 (LinkManager) ──────────────────────────

  async cleanupVirtualDirectory(workspaceDirectoryPath: string): Promise<void> {
    this.ensureInitialized()
    return this._linkManager!.cleanupVirtualDirectory(workspaceDirectoryPath)
  }

  async cleanup(workspaceDirectoryPath: string): Promise<void> {
    return this.cleanupVirtualDirectory(workspaceDirectoryPath)
  }

  async getPrivateAnalyzedFilesCount(workspaceDirectoryPath?: string): Promise<number> {
    return this.getAnalyzedFilesCount(workspaceDirectoryPath)
  }

  async findFirstHardlink(filePath: string, workspacePath: string): Promise<string | null> {
    this.ensureInitialized()
    return this._linkManager!.findFirstHardlink(filePath, workspacePath)
  }
}

export const virtualDirectoryService = new VirtualDirectoryService()
export const analyzedDirectoryService = virtualDirectoryService
export const AnalyzedDirectoryService = VirtualDirectoryService
export type AnalyzedDirectoryService = VirtualDirectoryService
