/**
 * 队列管理模块
 * 负责分析队列的增删改查、状态管理和数据库同步
 */

import type {
  AnalysisQueueItem,
  AnalysisQueueSnapshot,
  AnalysisTaskType,
  IIgnoreRule,
  QueueActionScope,
  QueueUpdateHint
} from '@firefly/types'
import {
  LogCategory,
  logger,
  isPathEqual,
  isSubPath,
  compileWhitelistExtSet,
  shouldIngressFile,
  shouldDescendDirectory,
  COMPANION_EXTENSIONS,
  type EffectiveFilterPolicy
} from '@firefly/shared'
import { t } from '@app/languages'

import type { EnqueueInput } from './types'
import { databaseService } from '../database/database-service'
import { shouldIgnoreFile } from '../analysis/analysis-ignore-service'
import { workspaceAdmissionService } from '../workspace/workspace-admission-service'
import {
  isAnalyzedForMode,
  normalizeAnalysisMode,
  resolveAnalysisMode,
  type AnalysisMode
} from '../../config/analysis-mode'
import { resolveWorkspaceEffectiveConfig } from '../system/workspace-analysis-context'
import path from 'node:path'
import fs from 'node:fs'

export interface EnqueueResult {
  addedCount: number
  updatedCount: number
  blockedCount: number
  blockedWorkspaces: number[]
  /** 本次因工作区准入策略（含工作流白名单/黑名单）被过滤跳过的文件数 */
  filteredByAdmissionCount?: number
  /** 本次入队涉及的工作区 ID（包含新增、重置为 pending 或原本即处于 pending 状态的条目所属工作区） */
  enqueuedWorkspaceIds?: number[]
}

export type { QueueUpdateHint } from '@firefly/types'

type QueueItemWithPriority = AnalysisQueueItem & { priority?: number }

interface FileAnalyzedRow {
  id?: number
  is_analyzed?: number
  analysis_stats?: string | null
}

/**
 * 判定单个文件是否已满足目标分析模式（与 checkAlreadyAnalyzedFilesByPaths 同源口径）：
 * 仅当 is_analyzed === 1 且 analysis_stage / completed_mode 满足目标模式时视为已完成；
 * 仅完成低阶模式（如【标准分析】切到【全面分析】）时返回 satisfied=false，允许不带 forceReanalyze 入队补全。
 */
function evaluateFileModeSatisfaction(
  row: FileAnalyzedRow | undefined,
  mode: AnalysisMode,
  filePath: string
): { satisfied: boolean; stageValue: number } {
  if (!row) return { satisfied: false, stageValue: 0 }
  let stageValue = 0
  let completedMode: AnalysisMode | undefined
  if (row.analysis_stats) {
    try {
      const parsed: unknown = JSON.parse(row.analysis_stats)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const stats = parsed as Record<string, unknown>
        stageValue = Number(stats.analysis_stage ?? 0) || 0
        completedMode = normalizeAnalysisMode(
          typeof stats.completed_mode === 'string' ? stats.completed_mode : undefined
        )
      }
    } catch (e) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 入队校验解析 analysis_stats 失败 (${filePath}):`,
        e
      )
    }
  }
  const satisfied =
    row.is_analyzed === 1 && isAnalyzedForMode({ stage: stageValue, completedMode, mode })
  return { satisfied, stageValue }
}

/**
 * 队列项统一排序比较器（与 QueueDao PREEMPTIVE_ORDER_BY 同源）：
 * 1. 文件排最前，目录排最后；
 * 2. 同类型按 priority 降序；
 * 3. 再按 id 升序。
 */
export function compareQueueItems(a: AnalysisQueueItem, b: AnalysisQueueItem): number {
  const aIsDir = a.itemType === 'directory' ? 1 : 0
  const bIsDir = b.itemType === 'directory' ? 1 : 0
  if (aIsDir !== bIsDir) return aIsDir - bIsDir
  const aPriority = Number((a as QueueItemWithPriority).priority ?? 0)
  const bPriority = Number((b as QueueItemWithPriority).priority ?? 0)
  if (aPriority !== bPriority) return bPriority - aPriority
  return a.id - b.id
}

export function pickNextPending(items: AnalysisQueueItem[]): AnalysisQueueItem | undefined {
  let best: AnalysisQueueItem | undefined
  for (const item of items) {
    if (item.status !== 'pending') continue
    if (!best || compareQueueItems(item, best) < 0) {
      best = item
    }
  }
  return best
}

/**
 * 等价性禁改红线（B1 / J-01）：
 * - 运行期严禁在任务完成后自动从 `this.queue` 剔除 `completed` / `failed` 终态项
 *   （确保快照兜底展示，副作用仅由 `terminalDeltas` 驱动；崩溃/重载兜底依赖
 *   queue-manager 持久化状态或上层幂等/重试）。
 */
export class QueueManager {
  private queue: AnalysisQueueItem[] = []
  /** O(1) 按队列项 ID 索引，与 this.queue 严格同步，消除高频查找/状态更新线性扫描 */
  private itemById = new Map<number, AnalysisQueueItem>()
  private isInitialized = false
  private ignoreRules: IIgnoreRule[] = []

  private rebuildItemIndex(): void {
    this.itemById.clear()
    for (const item of this.queue) {
      this.itemById.set(item.id, item)
    }
  }

  // 回调函数
  private onUpdate?: (hint?: QueueUpdateHint) => void

  constructor(
    ignoreRules: IIgnoreRule[] = [],
    callbacks?: {
      onUpdate?: (hint?: QueueUpdateHint) => void
    }
  ) {
    this.ignoreRules = ignoreRules
    this.onUpdate = callbacks?.onUpdate
  }

  /**
   * 设置忽略规则
   */
  setIgnoreRules(rules: IIgnoreRule[]): void {
    this.ignoreRules = rules
  }

  /**
   * 从数据库加载队列
   */
  async loadFromDB(): Promise<void> {
    try {
      logger.debug(LogCategory.ANALYSIS_QUEUE, '[分析队列] 从数据库加载队列状态...')
      const rows = databaseService.getAnalysisQueue()
      logger.debug(LogCategory.ANALYSIS_QUEUE, '[分析队列] 从数据库加载到', rows.length, '个项目')

      let skippedCount = 0

      // 将 DB 行恢复为队列项，只恢复非 completed 状态的项目
      this.queue = rows
        .filter(r => r.status !== 'completed')
        .map(r => {
          // 根据 item_type 决定从哪个字段获取路径和名称
          const isDir = r.item_type === 'directory'
          const itemType: 'file' | 'directory' = r.item_type || 'file'
          const filePath = isDir ? r.dir_path : r.file_path

          // 如果没有路径，跳过
          if (!filePath) {
            skippedCount++
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 跳过路径为空的队列项: ${r.id} (类型: ${r.item_type})`
            )
            return null
          }

          // 简化逻辑：使用原生路径，不进行归一化
          const fileExtension = isDir
            ? ''
            : r.file_type || path.extname(filePath).toLowerCase() || ''

          // 解析 analysis_stats，载入队列时即确定当前 analysisStage
          // stage 为空（analysis_stats 缺失）时保持 undefined，前端展示为 '-'
          let parsedStats: any = undefined
          if (r.analysis_stats) {
            try {
              const stats =
                typeof r.analysis_stats === 'string'
                  ? JSON.parse(r.analysis_stats)
                  : r.analysis_stats
              if (stats && typeof stats === 'object') {
                parsedStats = stats
              }
            } catch (e) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 解析 analysis_stats 失败 (id=${r.id}):`,
                e
              )
              parsedStats = undefined
            }
          }
          if (parsedStats) {
            if (parsedStats.analysis_stage === undefined) {
              parsedStats.analysis_stage = 0
            }
          }

          const taskType: AnalysisTaskType = 'analysis'
          const analysisStage = parsedStats ? Number(parsedStats.analysis_stage ?? 0) : undefined

          let parsedMeta: any = undefined
          if (r.meta) {
            try {
              parsedMeta = typeof r.meta === 'string' ? JSON.parse(r.meta) : r.meta
            } catch (e) {
              logger.warn(LogCategory.ANALYSIS_QUEUE, `[分析队列] 解析 meta 失败 (id=${r.id}):`, e)
            }
          }

          return {
            id: r.id,
            workspaceId: r.workspace_id,
            path: filePath,
            name: r.file_name || r.dir_name,
            smartName:
              typeof r.smartName === 'string' && r.smartName.trim() ? r.smartName.trim() : null,
            size: r.size ?? 0,
            priority: Number(r.priority ?? 0),
            type: fileExtension, // 文件扩展名，目录时为空
            itemType: itemType, // 'file' 或 'directory'
            taskType,
            stage: analysisStage,
            status: r.status as 'pending' | 'analyzing' | 'completed' | 'failed',
            error: r.error ?? undefined,
            addedAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
            updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
            progress: r.progress ?? 0,
            fromCache: !!r.is_hit,
            // 重新分析标记：内存队列项在 addItems 时设置，载入时从 DB 列或 meta 中恢复
            forceReanalyze:
              r.force_reanalyze === 1 ||
              r.force_reanalyze === true ||
              parsedMeta?.force_reanalyze === true ||
              undefined,
            analysisStats: parsedStats,
            analysisStage
          } as AnalysisQueueItem
        })
        .filter(item => item !== null) as AnalysisQueueItem[]

      if (skippedCount > 0) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 共跳过 ${skippedCount} 个路径为空的队列项`
        )
        // 从数据库中删除这些无效项（item_id 不在对应表中的记录）
        try {
          // 删除文件类型但 item_id 不在 workspace_files 中的记录
          databaseService.db
            ?.prepare(
              `DELETE FROM analysis_queue WHERE item_type = 'file' AND item_id NOT IN (SELECT id FROM workspace_files)`
            )
            .run()
          // 删除目录类型但 item_id 不在 workspace_directories 中的记录
          databaseService.db
            ?.prepare(
              `DELETE FROM analysis_queue WHERE item_type = 'directory' AND item_id NOT IN (SELECT id FROM workspace_directories)`
            )
            .run()
        } catch (e) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 清理无效队列项失败', e)
        }
      }

      // 重置所有 analyzing 状态的项目为 pending，并保持文件排最前、目录排最后
      this.queue.sort(compareQueueItems)
      this.rebuildItemIndex()
      this.resetAnalyzingToPending()

      this.isInitialized = true
      this.emitUpdate()
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 从数据库加载失败:', e)
      this.queue = []
      this.itemById.clear()
      this.isInitialized = true
      this.emitUpdate()
    }
  }

  /**
   * 添加项目到队列
   * 流程：先确保目录/文件记录存在于数据库，再插入队列表
   */
  /**
   * 批量将残留的 analyzing 状态队列项重置回 pending（可按工作区过滤）。
   * 供启动恢复与暂停收口复用，避免快照中残留伪 analyzing 状态。
   */
  public resetAnalyzingToPending(workspaceId?: number): number {
    const analyzingItems = this.queue.filter(
      item =>
        item.status === 'analyzing' &&
        (workspaceId === undefined || item.workspaceId === workspaceId)
    )
    if (analyzingItems.length === 0) return 0

    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 重置',
      analyzingItems.length,
      '个 analyzing 状态的项目为 pending'
    )

    const now = Date.now()
    const db = databaseService.db
    if (db) {
      const updateDb = () => {
        for (const item of analyzingItems) {
          databaseService.updateAnalysisQueue({
            id: item.id,
            status: 'pending',
            progress: 0,
            error: null
          })
        }
      }

      try {
        if (typeof db.transaction === 'function') {
          db.transaction(updateDb)()
        } else {
          updateDb()
        }
      } catch (e) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 批量重置状态失败:', e)
        return 0
      }
    }

    for (const item of analyzingItems) {
      item.status = 'pending'
      item.progress = 0
      item.error = undefined
      item.updatedAt = now
    }

    return analyzingItems.length
  }

  async addItems(inputs: EnqueueInput[], forceReanalyze = false): Promise<EnqueueResult> {
    if (!this.isInitialized) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 服务未初始化，无法添加项目')
      return { addedCount: 0, updatedCount: 0, blockedCount: 0, blockedWorkspaces: [] }
    }

    // 文件分析列表进入排序：文件排最前，目录排最后（同类型保持原相对顺序，不篡改调用方数组）
    const sortedInputs = [...inputs].sort((a, b) => {
      const aIsDir = a.type === 'folder' ? 1 : 0
      const bIsDir = b.type === 'folder' ? 1 : 0
      return aIsDir - bIsDir
    })

    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 添加项目到队列，输入数量:',
      inputs.length,
      'forceReanalyze:',
      forceReanalyze
    )
    const now = Date.now()
    // 使用 路径 + workspaceId 作为 Map 的键，确保唯一性，不进行归一化
    const existingByPathAndWorkspace = new Map(
      this.queue
        .filter(i => i.path && i.workspaceId)
        .map(i => [`${i.path}|${i.workspaceId}`, i as any])
    )
    let addedCount = 0
    let updatedCount = 0
    let blockedCount = 0
    let filteredByAdmissionCount = 0
    const filteredAdmissionSampleExts = new Set<string>()
    const blockedWorkspaces: number[] = []
    const enqueuedWorkspaceIds = new Set<number>()

    // 第一步：确保所有目录/文件记录存在于数据库中（异步）并确定 workspaceId
    const resolvedInputs: any[] = []
    const db = databaseService.db

    const selectDirWorkspaceStmt = db?.prepare(
      `SELECT id, workspace_id FROM workspace_directories WHERE path = ?`
    )
    const selectFileWorkspaceStmt = db?.prepare(
      `SELECT id, workspace_id FROM workspace_files WHERE path = ?`
    )
    const selectDirAnalyzedStmt = db?.prepare(
      `SELECT id, is_analyzed FROM workspace_directories WHERE path = ? AND workspace_id = ?`
    )
    const selectFileAnalyzedStmt = db?.prepare(
      `SELECT wf.id, wf.is_analyzed, fc.analysis_stats
       FROM workspace_files wf
       LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
       WHERE wf.path = ? AND wf.workspace_id = ?`
    )

    for (const file of sortedInputs) {
      if (!file.path) continue
      // 统一使用原生路径
      const nativePath = file.path
      const itemType = file.type === 'folder' ? 'directory' : 'file'

      let resolvedWorkspaceId: number | undefined = undefined

      if (itemType === 'directory') {
        // 尝试直接通过路径查找目录所属的工作区
        const dir = selectDirWorkspaceStmt?.get(nativePath) as any
        if (dir) {
          resolvedWorkspaceId = dir.workspace_id
        } else {
          // 查找所属根工作区
          const ws = await databaseService.findRootWorkspaceDirectory(nativePath)
          if (ws && ws.id) {
            resolvedWorkspaceId = ws.id
            await databaseService.addDirectory(nativePath, ws.id)
          }
        }
      } else {
        // 尝试直接通过路径查找文件所属的工作区
        const wf = selectFileWorkspaceStmt?.get(nativePath) as any
        if (wf) {
          resolvedWorkspaceId = wf.workspace_id
        } else {
          // 查找所属根工作区
          const dirPath = path.dirname(nativePath)
          const ws = await databaseService.findRootWorkspaceDirectory(dirPath)
          if (ws && ws.id) {
            resolvedWorkspaceId = ws.id
            await databaseService.addFileFromPath(nativePath, '', ws.id)
          }
        }
      }

      if (!resolvedWorkspaceId) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 项目 ${nativePath} 不属于任何已知工作区，跳过`
        )
        continue
      }

      // RV-01 调度门闩前置校验：工作区配置若未就绪 (status !== 'ready')，自适应就绪默认配置（未绑定工作流放行）
      let isReady = await databaseService.isWorkspaceConfigReady(resolvedWorkspaceId)
      if (!isReady) {
        await databaseService.ensureWorkspaceConfigReady(resolvedWorkspaceId)
        isReady = await databaseService.isWorkspaceConfigReady(resolvedWorkspaceId)
      }
      if (!isReady) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列门闩] 工作区 ${resolvedWorkspaceId} 配置尚未就绪 (status=pending)，拦截入队: ${nativePath}`
        )
        blockedCount++
        if (!blockedWorkspaces.includes(resolvedWorkspaceId)) {
          blockedWorkspaces.push(resolvedWorkspaceId)
        }
        continue
      }

      resolvedInputs.push({
        ...file,
        nativePath,
        workspaceId: resolvedWorkspaceId
      })
    }

    // 按工作区解析当前有效分析模式（批次内缓存，口径与 checkAlreadyAnalyzedFilesByPaths 对齐），
    // 确保「仅完成低阶模式（如标准分析）的文件」在切换到高阶模式（如全面分析）时允许非强制入队补全。
    const globalFallbackMode = resolveAnalysisMode()
    const workspaceModeMap = new Map<number, AnalysisMode>()
    for (const file of resolvedInputs) {
      const wsId = file.workspaceId as number
      if (workspaceModeMap.has(wsId)) continue
      try {
        const eff = await resolveWorkspaceEffectiveConfig(wsId)
        workspaceModeMap.set(wsId, eff.effectiveParams.analysisMode)
      } catch (modeErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 解析工作区 ${wsId} 有效分析模式失败，回退全局 (${globalFallbackMode}):`,
          modeErr
        )
        workspaceModeMap.set(wsId, globalFallbackMode)
      }
    }

    // 预先按目录聚合当前批次与队列中的同级文件名，供伴生文件准入判定使用
    const dirSiblingsMap = new Map<string, string[]>()
    for (const file of resolvedInputs) {
      if (file.type === 'folder') continue
      const dir = path.dirname(file.nativePath)
      if (!dirSiblingsMap.has(dir)) {
        const set = new Set<string>()
        for (const r of resolvedInputs) {
          if (r.type !== 'folder' && isPathEqual(path.dirname(r.nativePath), dir)) {
            set.add(r.name || path.basename(r.nativePath))
          }
        }
        for (const q of this.queue) {
          if (q.itemType !== 'directory' && q.path && isPathEqual(path.dirname(q.path), dir)) {
            set.add(q.name || path.basename(q.path))
          }
        }
        if (dir && dir !== '.' && fs.existsSync(dir)) {
          try {
            for (const entry of fs.readdirSync(dir)) set.add(entry)
          } catch (e) {
            logger.warn(LogCategory.ANALYSIS_QUEUE, `[分析队列] 扫描同级目录失败 (${dir}):`, e)
          }
        }
        dirSiblingsMap.set(dir, Array.from(set))
      }
    }

    // 第二步：在事务中插入队列记录
    const transaction = db?.transaction(() => {
      for (const file of resolvedInputs) {
        if (shouldIgnoreFile(file.nativePath, file.name, this.ignoreRules)) continue

        // 基于工作区统一准入策略（含黑名单、白名单与伴生文件保护）进行入队把关
        try {
          const isDir = file.type === 'folder'
          const siblings = isDir ? undefined : dirSiblingsMap.get(path.dirname(file.nativePath))
          if (
            !workspaceAdmissionService.shouldAdmitFile(
              file.workspaceId,
              file.nativePath,
              isDir,
              siblings
            )
          ) {
            filteredByAdmissionCount++
            if (filteredAdmissionSampleExts.size < 8) {
              const ext = isDir
                ? '<dir>'
                : path.extname(file.nativePath).toLowerCase() || '<no-ext>'
              filteredAdmissionSampleExts.add(ext)
            }
            continue
          }
        } catch (e) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 工作区准入校验失败，回退放行 (${file.nativePath}):`,
            e
          )
        }

        const key = `${file.nativePath}|${file.workspaceId}`
        const exists = existingByPathAndWorkspace.get(key)
        const workspaceMode = workspaceModeMap.get(file.workspaceId) ?? globalFallbackMode
        if (exists) {
          // 关键逻辑：以下四种场景需重置队列项为 pending：
          // 1) 用户显式强制重新分析；2) 失败重试；
          // 3) 已在队列中标记为 completed 的文件仅完成了低阶模式，尚未满足当前分析模式（如标准分析 → 全面分析）；
          // 4) 已 completed 的目录项再次以展开模式（expand !== false）入队，需要展开检查/分析其子项。
          const isExplicitForce = Boolean(forceReanalyze || file.forceReanalyze)
          const shouldRetryFailed = exists.status === 'failed'
          const shouldExpandCompletedDir =
            exists.status === 'completed' && file.type === 'folder' && file.expand !== false
          let shouldUpgradeMode = false
          let existingStageValue = 0
          if (
            !isExplicitForce &&
            !shouldRetryFailed &&
            exists.status === 'completed' &&
            file.type !== 'folder'
          ) {
            const wf = selectFileAnalyzedStmt?.get(file.nativePath, file.workspaceId) as
              | FileAnalyzedRow
              | undefined
            const evalRes = evaluateFileModeSatisfaction(wf, workspaceMode, file.nativePath)
            existingStageValue = evalRes.stageValue
            if (!evalRes.satisfied) {
              shouldUpgradeMode = true
            }
          }
          const shouldResetToPending =
            isExplicitForce || shouldRetryFailed || shouldUpgradeMode || shouldExpandCompletedDir

          if (shouldResetToPending) {
            const oldStatus = exists.status
            exists.status = 'pending'
            exists.taskType = 'analysis'
            exists.stage = shouldUpgradeMode && existingStageValue > 0 ? existingStageValue : 1
            exists.analysisStage =
              shouldUpgradeMode && existingStageValue > 0 ? existingStageValue : undefined
            exists.fromCache = undefined
            exists.analysisStats = undefined
            ;(exists as any).analysisStatus = undefined
            ;(exists as any).degradedMetadata = undefined
            exists.error = undefined
            exists.updatedAt = now
            exists.progress = 0
            exists.forceReanalyze = isExplicitForce
            if (file.type === 'folder') {
              exists.expand = file.expand
            }
            updatedCount++
            enqueuedWorkspaceIds.add(file.workspaceId)

            const reason = isExplicitForce
              ? '用户强制重新分析'
              : shouldExpandCompletedDir
                ? '目录展开分析子项'
                : shouldUpgradeMode
                  ? `模式升级补全(${workspaceMode})`
                  : '失败重试'
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 文件已在队列中 (原状态: ${oldStatus})，${reason}，重置为 pending: ${file.nativePath}`
            )

            const existingDbRow = db
              ?.prepare('SELECT id, meta FROM analysis_queue WHERE id = ?')
              .get(exists.id) as any
            if (existingDbRow) {
              let existingMeta: Record<string, any> = {}
              try {
                const rawMeta: unknown =
                  typeof existingDbRow.meta === 'string'
                    ? JSON.parse(existingDbRow.meta)
                    : existingDbRow.meta
                if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
                  existingMeta = rawMeta as Record<string, any>
                }
              } catch (e) {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 解析已有队列项 meta 失败 (id=${exists.id}):`,
                  e
                )
              }
              if (isExplicitForce) {
                existingMeta.force_reanalyze = true
              } else {
                delete existingMeta.force_reanalyze
              }
              databaseService.updateAnalysisQueue({
                id: exists.id,
                status: 'pending',
                progress: 0,
                error: null,
                taskType: 'analysis'
              })
              db?.prepare('UPDATE analysis_queue SET meta = ? WHERE id = ?').run(
                JSON.stringify(existingMeta),
                exists.id
              )
            } else {
              const itemType = file.type === 'folder' ? 'directory' : 'file'
              let itemId: number | null = null
              if (itemType === 'directory') {
                const dir = selectDirAnalyzedStmt?.get(file.nativePath, file.workspaceId) as any
                itemId = dir?.id
              } else {
                const wf = selectFileAnalyzedStmt?.get(file.nativePath, file.workspaceId) as any
                itemId = wf?.id
              }
              if (itemId) {
                const dbId = databaseService.enqueueAnalysisSync({
                  item_id: itemId,
                  item_type: itemType,
                  task_type: 'analysis',
                  status: 'pending',
                  force_reanalyze: isExplicitForce
                })
                if (dbId) {
                  exists.id = dbId
                }
              }
            }
          } else if (exists.status === 'pending') {
            enqueuedWorkspaceIds.add(file.workspaceId)
          }
          continue
        }

        // 根据类型查找对应的 ID（此时记录一定存在）
        const itemType = file.type === 'folder' ? 'directory' : 'file'
        let itemId: number | null = null
        let isAlreadyAnalyzed = false
        let isAlreadySatisfiedForMode = false

        if (itemType === 'directory') {
          const dir = selectDirAnalyzedStmt?.get(file.nativePath, file.workspaceId) as any
          itemId = dir?.id
          isAlreadyAnalyzed = dir?.is_analyzed === 1
          // 目录项在 expand !== false（默认展开子项）时，workspace_directories.is_analyzed=1 仅代表目录画像已完成，
          // 不代表目录内子文件均已分析，因此仅在 expand === false（纯目录画像任务）时按 isAlreadyAnalyzed 跳过
          isAlreadySatisfiedForMode = file.expand === false && isAlreadyAnalyzed
        } else {
          const wf = selectFileAnalyzedStmt?.get(file.nativePath, file.workspaceId) as
            | FileAnalyzedRow
            | undefined
          itemId = wf?.id ?? null
          isAlreadyAnalyzed = wf?.is_analyzed === 1
          isAlreadySatisfiedForMode = evaluateFileModeSatisfaction(
            wf,
            workspaceMode,
            file.nativePath
          ).satisfied
        }

        if (!itemId) {
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 无法在工作区 ${file.workspaceId} 中找到路径 ${file.nativePath} 的数据库记录，跳过`
          )
          continue
        }

        const isExplicitForce = Boolean(forceReanalyze || file.forceReanalyze)
        if (isAlreadySatisfiedForMode && !isExplicitForce) {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 文件已满足当前分析模式 (${workspaceMode}) 且未指定强制重新分析，跳过入队: ${file.nativePath}`
          )
          continue
        }

        const shouldForceReanalyze = isExplicitForce

        const fileExtension =
          itemType === 'file'
            ? file.type && file.type.startsWith('.')
              ? file.type
              : path.extname(file.nativePath).toLowerCase() || ''
            : ''

        const item: QueueItemWithPriority = {
          id: 0, // 占位，稍后用 dbId 填充
          workspaceId: file.workspaceId,
          path: file.nativePath,
          name: file.name,
          size: file.size,
          priority: 0,
          type: fileExtension,
          itemType: itemType,
          taskType: 'analysis',
          status: 'pending',
          addedAt: now,
          updatedAt: now,
          progress: 0,
          forceReanalyze: shouldForceReanalyze,
          isAnalyzed: isAlreadyAnalyzed,
          expand: file.expand
        }

        const dbId = databaseService.enqueueAnalysisSync({
          item_id: itemId,
          item_type: itemType,
          task_type: 'analysis',
          status: item.status,
          progress: 0,
          force_reanalyze: shouldForceReanalyze
        })

        item.id = Number(dbId)
        this.queue.push(item)
        this.itemById.set(item.id, item)
        addedCount++
        enqueuedWorkspaceIds.add(file.workspaceId)
      }
    })

    try {
      transaction?.()
      if (addedCount > 0 || updatedCount > 0) {
        this.queue.sort(compareQueueItems)
        if (updatedCount > 0) {
          this.rebuildItemIndex()
        }
      }
      if (filteredByAdmissionCount > 0) {
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 本次入队有 ${filteredByAdmissionCount} 个项目被工作区准入规则过滤跳过 (样本扩展名: ${Array.from(filteredAdmissionSampleExts).join(', ')})`
        )
      }
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        '[分析队列] 批量操作完成，新增:',
        addedCount,
        '更新:',
        updatedCount,
        '准入过滤:',
        filteredByAdmissionCount
      )
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 批量操作失败:', e)
      this.loadFromDB()
      return {
        addedCount: 0,
        updatedCount: 0,
        blockedCount,
        blockedWorkspaces,
        filteredByAdmissionCount: 0
      }
    }

    this.emitUpdate()

    return {
      addedCount,
      updatedCount,
      blockedCount,
      blockedWorkspaces,
      filteredByAdmissionCount,
      enqueuedWorkspaceIds: Array.from(enqueuedWorkspaceIds)
    }
  }

  async addItemsResolved(inputs: EnqueueInput[], forceReanalyze = false): Promise<EnqueueResult> {
    const flat: EnqueueInput[] = []
    for (const it of inputs) {
      if (it.type === 'folder') {
        flat.push({ ...it, type: 'folder', size: 0 })
      } else {
        flat.push(it)
      }
    }
    return this.addItems(flat as EnqueueInput[], forceReanalyze)
  }

  retryFailed(scope?: QueueActionScope): number[] {
    if (!this.isInitialized) return []
    const now = Date.now()
    const targetWsId =
      scope?.workspaceId != null && Number.isFinite(Number(scope.workspaceId))
        ? Number(scope.workspaceId)
        : undefined
    const failedItems = this.queue.filter(
      item =>
        item.status === 'failed' &&
        (targetWsId === undefined || Number(item.workspaceId) === targetWsId)
    )
    if (failedItems.length === 0) return []

    const retriedIds: number[] = []
    try {
      this.dbTransaction(() => {
        for (const item of failedItems) {
          item.status = 'pending'
          item.error = undefined
          item.updatedAt = now
          item.progress = 0
          databaseService.updateAnalysisQueue({
            id: item.id,
            status: 'pending',
            progress: 0,
            error: null
          })
          retriedIds.push(item.id)
        }
      })
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 重试失败:', e)
    }
    this.emitUpdate()
    return retriedIds
  }

  private dbTransaction(fn: () => void): void {
    if (!databaseService.db) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库未连接，无法执行事务')
      throw new Error(t('数据库未连接，无法清空待处理项目'))
    }
    try {
      const tx = databaseService.db.transaction(fn)
      tx()
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库事务执行失败:', e)
      throw e
    }
  }

  clearPending(scope?: QueueActionScope): number[] {
    if (!this.isInitialized) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 队列未初始化，无法清空待处理项目')
      return []
    }

    const targetWsId =
      scope?.workspaceId != null && Number.isFinite(Number(scope.workspaceId))
        ? Number(scope.workspaceId)
        : undefined
    const statusScope = scope?.statusScope

    const matchesItem = (item: AnalysisQueueItem): boolean => {
      if (targetWsId !== undefined && Number(item.workspaceId) !== targetWsId) return false
      if (!statusScope || statusScope === 'all') {
        return item.status !== 'completed'
      }
      return item.status === statusScope
    }

    const toRemove = this.queue.filter(matchesItem)
    const removedIds = toRemove.map(i => i.id)
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 清空待处理项目，命中数量: ${removedIds.length}, scope=${JSON.stringify(scope ?? {})}`
    )

    if (removedIds.length === 0 && (targetWsId !== undefined || statusScope !== undefined)) {
      return []
    }

    const removedIdSet = new Set(removedIds)
    // 先清空内存队列，确保 UI 立即更新
    this.queue = this.queue.filter(i => !removedIdSet.has(i.id))
    this.rebuildItemIndex()
    this.emitUpdate()

    // 清理数据库，不阻塞 UI
    try {
      if (targetWsId === undefined && (!statusScope || statusScope === 'all')) {
        databaseService.clearNonCompletedAnalysis()
      } else if (removedIds.length > 0) {
        this.dbTransaction(() => {
          for (const id of removedIds) {
            databaseService.deleteAnalysis(id)
          }
        })
      }
    } catch (e: any) {
      if (e.message?.includes('no such table')) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] analysis_queue 表不存在，跳过数据库清理'
        )
      } else {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库清空失败:', e)
      }
    }
    return removedIds
  }

  cancelUnmatchedTasks(
    workspaceId: number,
    policyOrAllowedExtensions: EffectiveFilterPolicy | string[] | null | undefined,
    directoryPrefix?: string
  ): { cancelledCount: number } {
    if ((!this.isInitialized && this.queue.length === 0) || !policyOrAllowedExtensions) {
      return { cancelledCount: 0 }
    }

    const isPolicyObject =
      typeof policyOrAllowedExtensions === 'object' &&
      !Array.isArray(policyOrAllowedExtensions) &&
      ('whitelistRules' in policyOrAllowedExtensions ||
        'systemDenyRules' in policyOrAllowedExtensions)

    // 预构建同目录文件名映射表，确保队列内与磁盘同级主文件能保护伴生文件
    const dirSiblingsMap = new Map<string, string[]>()
    for (const item of this.queue) {
      if (item.workspaceId !== workspaceId || item.itemType === 'directory' || !item.path) continue
      const dir = path.dirname(item.path)
      if (!dirSiblingsMap.has(dir)) {
        const set = new Set<string>()
        for (const q of this.queue) {
          if (
            q.workspaceId === workspaceId &&
            q.itemType !== 'directory' &&
            q.path &&
            isPathEqual(path.dirname(q.path), dir)
          ) {
            set.add(q.name || path.basename(q.path))
          }
        }
        if (dir && dir !== '.' && fs.existsSync(dir)) {
          try {
            for (const entry of fs.readdirSync(dir)) set.add(entry)
          } catch (e) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 取消过滤扫描同级目录失败 (${dir}):`,
              e
            )
          }
        }
        dirSiblingsMap.set(dir, Array.from(set))
      }
    }

    const idsToRemove: number[] = []

    if (isPolicyObject) {
      const policy = policyOrAllowedExtensions as EffectiveFilterPolicy
      this.queue = this.queue.filter(item => {
        if (item.status === 'pending' && item.workspaceId === workspaceId) {
          if (!directoryPrefix || isSubPath(directoryPrefix, item.path)) {
            const isDir = item.itemType === 'directory'
            const admitted = isDir
              ? shouldDescendDirectory(item.path, policy)
              : shouldIngressFile(
                  item.path,
                  false,
                  policy,
                  dirSiblingsMap.get(path.dirname(item.path))
                )
            if (!admitted) {
              idsToRemove.push(item.id)
              return false
            }
          }
        }
        return true
      })
    } else {
      const allowedExtensions = policyOrAllowedExtensions as string[]
      if (allowedExtensions.length === 0) {
        return { cancelledCount: 0 }
      }
      const allowedSet = compileWhitelistExtSet(allowedExtensions)
      if (!allowedSet || allowedSet.size === 0) {
        return { cancelledCount: 0 }
      }

      this.queue = this.queue.filter(item => {
        if (item.status === 'pending' && item.workspaceId === workspaceId) {
          if (!directoryPrefix || isSubPath(directoryPrefix, item.path)) {
            if (item.itemType === 'directory') return true
            const ext = path.extname(item.path).toLowerCase()
            if (allowedSet.has(ext)) {
              return true
            }
            // 伴生文件保护：若同目录存在合法主文件，则保留该伴生文件任务
            if (COMPANION_EXTENSIONS.has(ext)) {
              const baseName = path.parse(item.path).name.toLowerCase()
              const siblings = dirSiblingsMap.get(path.dirname(item.path)) || []
              const hasPrimary = siblings.some(entry => {
                const entryBase = path.parse(entry).name.toLowerCase()
                const entryExt = path.extname(entry).toLowerCase()
                return (
                  entryBase === baseName &&
                  !COMPANION_EXTENSIONS.has(entryExt) &&
                  allowedSet.has(entryExt)
                )
              })
              if (hasPrimary) {
                return true
              }
            }
            idsToRemove.push(item.id)
            return false
          }
        }
        return true
      })
    }

    if (idsToRemove.length > 0) {
      for (const removedId of idsToRemove) {
        this.itemById.delete(removedId)
      }
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 根据准入策略取消了 ${idsToRemove.length} 个不匹配的待分析任务 (工作区 ID: ${workspaceId})`
      )
      this.emitUpdate()
      try {
        databaseService.deleteAnalysisQueueItems(idsToRemove)
      } catch (e: any) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 从数据库删除已取消队列项失败:', e)
      }
    }

    return { cancelledCount: idsToRemove.length }
  }

  clearAll(scope?: QueueActionScope): number[] {
    if (!this.isInitialized) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 队列未初始化，无法清空所有项目')
      return []
    }

    const targetWsId =
      scope?.workspaceId != null && Number.isFinite(Number(scope.workspaceId))
        ? Number(scope.workspaceId)
        : undefined
    const statusScope = scope?.statusScope

    if (targetWsId === undefined && (!statusScope || statusScope === 'all')) {
      const removedIds = this.queue.map(i => i.id)
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 清空所有队列项目，当前总数量: ${removedIds.length}`
      )

      this.queue = []
      this.itemById.clear()
      this.emitUpdate()

      try {
        databaseService.clearNonCompletedAnalysis()
      } catch (e: any) {
        if (e.message?.includes('no such table')) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[分析队列] analysis_queue 表不存在，跳过数据库清理'
          )
        } else {
          logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库清空失败:', e)
        }
      }
      return removedIds
    }

    const matchesItem = (item: AnalysisQueueItem): boolean => {
      if (targetWsId !== undefined && Number(item.workspaceId) !== targetWsId) return false
      if (!statusScope || statusScope === 'all') return true
      return item.status === statusScope
    }

    const toRemove = this.queue.filter(matchesItem)
    const removedIds = toRemove.map(i => i.id)
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 按作用域清空队列项目，命中数量: ${removedIds.length}, scope=${JSON.stringify(scope ?? {})}`
    )

    if (removedIds.length === 0) return []

    const removedIdSet = new Set(removedIds)
    this.queue = this.queue.filter(i => !removedIdSet.has(i.id))
    this.rebuildItemIndex()
    this.emitUpdate()

    try {
      this.dbTransaction(() => {
        for (const id of removedIds) {
          databaseService.deleteAnalysis(id)
        }
      })
    } catch (e: any) {
      if (e.message?.includes('no such table')) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] analysis_queue 表不存在，跳过数据库清理'
        )
      } else {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库清空失败:', e)
      }
    }
    return removedIds
  }

  hasItem(id: number): boolean {
    return this.itemById.has(id)
  }

  getItemById(id: number): AnalysisQueueItem | undefined {
    return this.itemById.get(id)
  }

  getItemStatus(id: number): AnalysisQueueItem['status'] | undefined {
    return this.itemById.get(id)?.status
  }

  deleteItem(id: number): void {
    if (!this.isInitialized) return
    const itemIndex = this.queue.findIndex(i => i.id === id)
    if (itemIndex === -1) return
    const removedWsId = this.queue[itemIndex]?.workspaceId ?? null
    try {
      this.dbTransaction(() => {
        databaseService.deleteAnalysis(id)
        this.queue.splice(itemIndex, 1)
        this.itemById.delete(id)
      })
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 删除失败:', e)
    }
    this.emitUpdate({ wsId: removedWsId, frameType: 'delta', removedIds: [id] })
  }

  deleteItemByPath(filePath: string): void {
    if (!this.isInitialized) return
    const itemsToDelete = this.queue.filter(item => {
      if (!item.path) return false
      return isPathEqual(item.path, filePath)
    })

    if (itemsToDelete.length === 0) return
    const ids = itemsToDelete.map(i => i.id)
    const wsId = itemsToDelete[0]?.workspaceId ?? null

    try {
      this.dbTransaction(() => {
        for (const id of ids) databaseService.deleteAnalysis(id)
      })
      this.queue = this.queue.filter(item => !ids.includes(item.id))
      for (const id of ids) this.itemById.delete(id)
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 按路径删除失败 (${filePath}):`, e)
    }
    this.emitUpdate({ wsId, frameType: 'delta', removedIds: ids })
  }

  deleteItemsByDirectory(directoryPath: string): void {
    if (!this.isInitialized) return
    const itemsToDelete = this.queue.filter(item => {
      if (!item.path) return false
      return isPathEqual(item.path, directoryPath) || isSubPath(directoryPath, item.path)
    })

    if (itemsToDelete.length === 0) return
    const ids = itemsToDelete.map(i => i.id)

    try {
      this.dbTransaction(() => {
        for (const id of ids) databaseService.deleteAnalysis(id)
      })
      this.queue = this.queue.filter(item => !ids.includes(item.id))
      for (const id of ids) this.itemById.delete(id)
    } catch (e) {
      logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 按目录删除失败:', e)
    }
    this.emitUpdate()
  }

  markDirectoryCompleted(directoryPath: string): void {
    if (!this.isInitialized) return
    const dirItem = this.queue.find(
      item =>
        item.itemType === 'directory' &&
        isPathEqual(item.path, directoryPath) &&
        item.status !== 'completed'
    )
    if (dirItem) {
      dirItem.status = 'completed'
      dirItem.progress = 100
      dirItem.error = undefined
      dirItem.updatedAt = Date.now()

      try {
        databaseService.updateAnalysisQueue({
          id: dirItem.id,
          status: 'completed',
          progress: 100,
          error: null
        })
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 同步将已完成上下文分析的目录队列项标记为 completed: ${directoryPath}`
        )
      } catch (e) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 更新目录队列项状态失败:', e)
      }
      this.emitUpdate({
        wsId: dirItem.workspaceId ?? null,
        frameType: 'delta',
        itemDelta: {
          id: dirItem.id,
          workspaceId: dirItem.workspaceId ?? null,
          status: 'completed',
          progress: 100,
          error: null,
          updatedAt: dirItem.updatedAt
        },
        terminalDelta: {
          id: dirItem.id,
          path: dirItem.path,
          workspaceId: dirItem.workspaceId ?? null,
          status: 'completed',
          updatedAt: dirItem.updatedAt,
          isDirectory: true,
          itemType: 'directory'
        }
      })
    }
  }

  /**
   * 获取队列快照。
   * 等价性禁改红线（B1）：运行期不得自动剔除终态项，快照兜底全量展示。
   */
  getSnapshot(currentItemId?: number, workspaceId?: number): AnalysisQueueSnapshot {
    let items = this.queue.slice()
    if (workspaceId !== undefined && workspaceId !== null) {
      const targetWsIdStr = String(workspaceId)
      items = items.filter(item => !item.workspaceId || String(item.workspaceId) === targetWsIdStr)
    }
    return { items, running: false, currentItemId }
  }

  async validateQueueConsistency(): Promise<void> {
    try {
      const dbItems = databaseService.getAnalysisQueue()
      const dbItemsMap = new Map(dbItems.map(item => [item.id, item]))

      this.queue = this.queue.filter(memoryItem => {
        const dbItem = dbItemsMap.get(memoryItem.id)
        if (!dbItem) return false
        if (dbItem.status !== memoryItem.status) {
          memoryItem.status = dbItem.status as any
          memoryItem.progress = dbItem.progress || 0
        }
        ;(memoryItem as QueueItemWithPriority).priority = Number(dbItem.priority ?? 0)
        return true
      })

      const memoryIds = new Set(this.queue.map(i => i.id))
      for (const dbItem of dbItems) {
        if (!memoryIds.has(dbItem.id) && dbItem.status !== 'completed') {
          this.queue.push({
            id: dbItem.id,
            workspaceId: dbItem.workspace_id,
            path: dbItem.file_path || dbItem.dir_path,
            name: dbItem.file_name || dbItem.dir_name,
            size: dbItem.size ?? 0,
            priority: Number(dbItem.priority ?? 0),
            type: dbItem.file_type || '',
            itemType: dbItem.item_type as 'file' | 'directory',
            taskType: 'analysis',
            stage: undefined,
            status: dbItem.status as any,
            error: dbItem.error || undefined,
            addedAt: dbItem.created_at ? new Date(dbItem.created_at).getTime() : Date.now(),
            updatedAt: dbItem.updated_at ? new Date(dbItem.updated_at).getTime() : Date.now(),
            progress: dbItem.progress || 0,
            isAnalyzed: (dbItem as any).is_analyzed === 1
          } as AnalysisQueueItem)
        }
      }
      this.queue.sort(compareQueueItems)
      this.rebuildItemIndex()
    } catch (e) {
      logger.warn(LogCategory.MAIN, '[QueueManager] 从数据库同步队列项目失败:', e)
    }
  }

  getQueue(): AnalysisQueueItem[] {
    return this.queue
  }

  getIsInitialized(): boolean {
    return this.isInitialized
  }
  private emitUpdate(hint?: QueueUpdateHint): void {
    this.onUpdate?.(hint)
  }
}
