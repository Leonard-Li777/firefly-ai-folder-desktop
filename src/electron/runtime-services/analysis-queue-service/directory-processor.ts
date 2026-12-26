import { AnalysisQueueItem, DirectoryContextAnalysis, LanguageCode } from '@firefly/types'
import { LogCategory, logger, isPathEqual, isSubPath, normalizeForCache } from '@firefly/shared'
import { ConfigOrchestrator } from '@app/electron/config/config-orchestrator'
import { resolveUnitRecognitionConfigForPath } from '../system/workspace-analysis-context'
import { databaseService } from '../database/database-service'
import { getJ13WorkspaceGeneration } from '../database/database-service/query-proxy'
import { quotaChecker } from '../user-tier/quota-checker-proxy'
import { createCoreEngineAdapters } from '../../adapters'
import {
  QualityScoringService,
  DimensionAnalyzer,
  UnitRecognitionService,
  FileProcessorService
} from '@firefly/core-engine'
import { DirectoryContextService } from '../filesystem/directory-context-service'
import { shouldIgnoreFile } from '../analysis/analysis-ignore-service'
import { workspaceAdmissionService } from '../workspace/workspace-admission-service'
import { EnqueueInput, IErrorRecoveryConfig } from './types'
import { t } from '@app/languages'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 目录处理类
 * 处理目录识别、展开和上下文分析
 */
export class DirectoryProcessor {
  private directoryContextCache: Map<string, DirectoryContextAnalysis> = new Map()
  private inflightContextPromises: Map<string, Promise<DirectoryContextAnalysis | null>> = new Map()

  constructor(
    private getDependencies: () => {
      unitRecognitionService: UnitRecognitionService | undefined
      directoryContextService: DirectoryContextService | undefined
      errorRecoveryConfig: IErrorRecoveryConfig
      ignoreRules: any[]
    },
    private updateItemStatus: (
      itemId: number,
      status: any,
      progress: number,
      error?: string
    ) => void,
    private pause: (options?: { byUser?: boolean; byQuota?: boolean }) => void,
    private addItems: (inputs: EnqueueInput[], forceReanalyze: boolean) => Promise<void>,
    private reinitAdapters: (adapters: any) => void,
    private onDirectoryCompleted?: (directoryPath: string) => void
  ) {}

  /**
   * 清除目录上下文缓存（同时清理该目录及所有子目录的缓存）
   */
  clearDirectoryContextCache(directoryPath?: string): void {
    if (directoryPath) {
      const targetKey = normalizeForCache(directoryPath)
      const keysToRemove: string[] = []
      for (const [cacheKey, cachedVal] of this.directoryContextCache.entries()) {
        const cachedRawPath = cachedVal?.directoryPath || cacheKey
        if (
          cacheKey === targetKey ||
          isPathEqual(cachedRawPath, directoryPath) ||
          isSubPath(directoryPath, cachedRawPath)
        ) {
          keysToRemove.push(cacheKey)
        }
      }
      keysToRemove.forEach(key => {
        this.directoryContextCache.delete(key)
        this.inflightContextPromises.delete(key)
      })
      for (const inflightKey of Array.from(this.inflightContextPromises.keys())) {
        if (inflightKey === targetKey || isSubPath(directoryPath, inflightKey)) {
          this.inflightContextPromises.delete(inflightKey)
        }
      }
      logger.info(LogCategory.ANALYSIS_QUEUE, `[分析队列] 已清除目录缓存: ${directoryPath}`)
    } else {
      this.directoryContextCache.clear()
      this.inflightContextPromises.clear()
      logger.info(LogCategory.ANALYSIS_QUEUE, '[分析队列] 已清除所有目录上下文缓存')
    }
  }

  /**
   * 获取缓存的目录上下文
   */
  getCachedContext(directoryPath: string): DirectoryContextAnalysis | undefined {
    return this.directoryContextCache.get(normalizeForCache(directoryPath))
  }

  /**
   * 处理目录项
   */
  async processDirectory(item: AnalysisQueueItem): Promise<void> {
    const deps = this.getDependencies()
    try {
      // 配额检查：只对私有目录文件进行限制
      const rootWorkspaceDir = await databaseService.findRootWorkspaceDirectory(item.path)
      const isPrivate = rootWorkspaceDir?.type === 'PRIVATE'

      if (isPrivate) {
        try {
          const result = await quotaChecker.check('analyze_file', 1)
          if (!result.allowed) {
            throw new Error(
              t(
                '配额已用尽：已分析 {count} 个私有目录文件，当前配额为 {quota} 个文件。可以通过邀请好友解锁更多额度。',
                { count: result.current, quota: result.limit }
              )
            )
          }
        } catch (error: any) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[配额限制] 目录无法分析：${item.path}`,
            error.message
          )
          this.updateItemStatus(item.id, 'failed', 0, error.message)
          this.pause({ byQuota: true }) // 配额超限，立即暂停队列并立 systemQuotaPaused 门禁
          return
        }
      }

      if (!deps.unitRecognitionService) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] UnitRecognitionService未初始化，尝试重新初始化适配器...'
        )
        try {
          const adapters = await createCoreEngineAdapters()
          if (adapters) {
            this.reinitAdapters(adapters)
          }
        } catch (reinitError) {
          logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 适配器重新初始化失败:', reinitError)
        }

        const newDeps = this.getDependencies()
        if (!newDeps.unitRecognitionService) {
          this.updateItemStatus(item.id, 'failed', 100, 'UnitRecognitionService未初始化 (重试失败)')
          return
        }
      }

      this.updateItemStatus(item.id, 'analyzing', 10)
      const unitRecognitionService = this.getDependencies().unitRecognitionService!

      // 按工作目录有效配置检查是否启用最小单元识别（目录覆盖 > 工作流默认 > 全局配置）
      const { enableUnitRecognition } = await resolveUnitRecognitionConfigForPath(
        item.path,
        rootWorkspaceDir?.id
      )

      // 始终运行内置识别器（系统目录/软件安装/缓存/虚拟环境/工程项目/游戏包/数据集）
      // 开关关闭时跳过可选识别器（音频专辑/系列文件）
      const unitResult = await unitRecognitionService.recognizeDirectory(
        item.path,
        !enableUnitRecognition
      )

      if (unitResult.isUnit) {
        item.isUnit = true
        item.unitType = unitResult.unitType
        item.unitReason = unitResult.reason
        item.unitConfidence = unitResult.confidence

        const parentPath = path.dirname(item.path)
        let workspaceId = await databaseService.getWorkspaceIdByPath(parentPath)
        // 后备：如果父路径查找失败，使用配额检查时已获取的工作区根目录 ID
        if (!workspaceId && rootWorkspaceDir?.id) {
          workspaceId = rootWorkspaceDir.id
        }
        if (!workspaceId) {
          throw new Error(`未找到路径 ${parentPath} 对应的工作区`)
        }
        // 从识别结果生成基础分析数据
        const baseTags: string[] = []
        if (unitResult.unitType) baseTags.push(unitResult.unitType)
        if (unitResult.unitType?.startsWith('project')) baseTags.push('project')
        const baseQuality = unitResult.confidence
          ? Math.round(Math.min(unitResult.confidence * 10, 10))
          : undefined

        const createdUnit = await databaseService.createUnit({
          name: path.basename(item.path),
          type: unitResult.unitType || 'unit',
          path: item.path,
          description: unitResult.reason,
          qualityScore: baseQuality,
          tags: baseTags,
          groupingReason: unitResult.reason,
          groupingConfidence: unitResult.confidence,
          workspaceId: workspaceId
        })

        // 对最小单元进行目录上下文 AI 分析，生成标签、描述等
        this.updateItemStatus(item.id, 'analyzing', 30)
        try {
          const contextAnalysis = await this.analyzeDirectoryContext(
            item.path,
            !!item.forceReanalyze
          )
          if (contextAnalysis && createdUnit) {
            const updateData: any = { updatedAt: new Date().toISOString() }
            // 合并 AI 推荐标签
            const aiTags = [...baseTags]
            if (contextAnalysis.recommendedTags) {
              const allRecommended = new Set<string>()
              for (const tagList of Object.values(contextAnalysis.recommendedTags)) {
                tagList.forEach(t => allRecommended.add(t))
              }
              if (allRecommended.size > 0) {
                aiTags.push(...Array.from(allRecommended))
              }
            }
            if (contextAnalysis.directoryType && !aiTags.includes(contextAnalysis.directoryType)) {
              aiTags.push(contextAnalysis.directoryType)
            }

            // 最小单元名称应保持实际目录名（绝不能将 namingPattern 规则模板串当作单元名称）
            const smartName = path.basename(item.path) || contextAnalysis.directoryType || item.path

            updateData.tags = aiTags
            updateData.name = smartName
            updateData.isAnalyzed = true
            updateData.analyzedAt = new Date().toISOString()

            // 如果 contextAnalysis 有 confidence，更新 qualityScore
            if (contextAnalysis.confidence && baseQuality !== undefined) {
              updateData.quality_score = Math.round(
                Math.min(Math.max(baseQuality, contextAnalysis.confidence * 10), 10)
              )
            }

            await databaseService.updateUnit(createdUnit.id, updateData)
            logger.info(
              LogCategory.ANALYSIS_QUEUE,
              `[单元分析] 最小单元 AI 分析完成: ${item.path}`,
              {
                unitType: unitResult.unitType,
                tagsCount: aiTags.length
              }
            )
          }
        } catch (ctxError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[单元分析] 最小单元上下文分析失败 (跳过): ${item.path}`,
            ctxError
          )
        }
        this.updateItemStatus(item.id, 'completed', 100)
      } else {
        // ADR-0086：普通非最小单元目录严禁在入队展开时触发同步 LLM 目录分析（目录级自动 LLM = 0）。
        // 若该目录存在历史残留的 file_units 记录（例如关闭最小单元识别，或已移除旧规则如 design_project 后重分析），
        // 统一清理，避免 read-directory 仍将其错误标记为最小单元。
        const prevUnit = databaseService.db
          ?.prepare('SELECT id, type FROM file_units WHERE path = ?')
          .get(item.path) as any
        if (prevUnit) {
          this.directoryContextCache.delete(normalizeForCache(item.path))
          databaseService.db?.prepare('DELETE FROM file_units WHERE id = ?').run(prevUnit.id)
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            enableUnitRecognition
              ? `[分析队列] 目录不再满足最小单元条件，已清除历史单元记录 (${prevUnit.type}): ${item.path}`
              : `[分析队列] 最小单元已关闭，已清除历史单元记录 (${prevUnit.type}): ${item.path}`
          )
        }

        // 确保普通目录自身在 workspace_directories 表中已落行（幂等），随后直接展开子项入队
        try {
          if (rootWorkspaceDir?.id) {
            await databaseService.addDirectory(item.path, rootWorkspaceDir.id)
          }
        } catch (dirRowErr) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 确保目录记录存在失败 (跳过并继续展开): ${item.path}`,
            dirRowErr
          )
        }

        // 展开当前目录的直接子内容（一层）加入队列（当 expand 不为 false 时才展开）
        if (item.expand !== false) {
          this.updateItemStatus(item.id, 'analyzing', 50)
          await this.expandDirectoryToQueue(item.path, !!item.forceReanalyze)
        }
        this.updateItemStatus(item.id, 'completed', 100)
      }
    } catch (error: any) {
      let errorMsg = error instanceof Error ? error.message : String(error)
      // 处理超时建议
      if (errorMsg.includes('timeout') || errorMsg.includes('超时')) {
        errorMsg += ` ${t('建议切换低显存需求的AI模型')}`
      }
      this.updateItemStatus(item.id, 'failed', 100, errorMsg)
    }
  }

  /**
   * 分析目录上下文
   * @param cacheOnly 为 true 时仅读取内存缓存，不触发 AI 分析（适用于 simple 模式）
   */
  async analyzeDirectoryContext(
    directoryPath: string,
    force = false,
    cacheOnly = false
  ): Promise<DirectoryContextAnalysis | null> {
    const deps = this.getDependencies()
    const cacheKey = normalizeForCache(directoryPath)
    if (!force && this.directoryContextCache.has(cacheKey))
      return this.directoryContextCache.get(cacheKey)!
    // cacheOnly 模式：仅读内存缓存，不触发 directoryContextService 分析
    if (cacheOnly) return null
    if (!deps.directoryContextService) return null

    // 防并发：若该目录已有正在执行的分析任务，复用该 Promise，避免并发重复调用
    if (!force && this.inflightContextPromises.has(cacheKey)) {
      return this.inflightContextPromises.get(cacheKey)!
    }

    const task = (async () => {
      try {
        const userLanguage =
          ConfigOrchestrator.getInstance().getValue<LanguageCode>('DEFAULT_LANGUAGE') || 'zh-CN'
        const contextAnalysis = await deps.directoryContextService!.analyzeDirectoryContext(
          directoryPath,
          userLanguage as LanguageCode,
          force
        )
        this.directoryContextCache.set(cacheKey, contextAnalysis)
        if (contextAnalysis && this.onDirectoryCompleted) {
          this.onDirectoryCompleted(directoryPath)
        }
        return contextAnalysis
      } finally {
        this.inflightContextPromises.delete(cacheKey)
      }
    })()

    this.inflightContextPromises.set(cacheKey, task)
    return await task
  }

  /**
   * 展开目录内容到队列（DB-03 批量收敛）。
   *
   * W4/DB-03：① 循环外只查一次 `findRootWorkspaceDirectory`（原每文件重复查）；
   * ② 按原生 BINARY 路径键分块 `SELECT path, id ... WHERE path IN (...)` 预取到 Map，
   *    严禁转小写/分隔符归一化（列级 BINARY collation，键必须逐字节精确）；
   * ③ 缺失文件交 J-13 `upsertPreparedFilesBatch` 批量幂等写入（DO UPDATE ... COALESCE RETURNING id）。
   * 保持原「遇错即停」语义：不吞单行异常，整批失败向上抛。
   */
  private async expandDirectoryToQueue(
    directoryPath: string,
    forceReanalyze: boolean
  ): Promise<void> {
    const deps = this.getDependencies()
    const entries = fs.readdirSync(directoryPath, { withFileTypes: true })
    const newItems: EnqueueInput[] = []
    const db = databaseService.db

    // ① 工作区查询只做一次（配额检查时已取 rootWorkspaceDir，此处兜底再取一次副本）
    const rootWorkspace = await databaseService.findRootWorkspaceDirectory(directoryPath)
    const workspaceId = rootWorkspace?.id

    // 同级文件名列表（供伴生文件准入校验使用）
    const siblingNames = entries.filter(entry => !entry.isDirectory()).map(entry => entry.name)
    const isAdmittedByWorkspace = (fullPath: string, isDir: boolean): boolean => {
      if (!workspaceId) return true
      try {
        return workspaceAdmissionService.shouldAdmitFile(
          workspaceId,
          fullPath,
          isDir,
          isDir ? undefined : siblingNames
        )
      } catch (e) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 展开目录准入校验失败，回退放行 (${fullPath}):`,
          e
        )
        return true
      }
    }

    // ② 分块预取既有 workspace_files id：BINARY 原生路径键，逐字节精确匹配（仅对准入文件落库，防非纳管文件污染 workspace_files 引发 IdleBackfill 空转）
    const fileEntries = entries.filter(entry => {
      if (entry.isDirectory()) return false
      const fullPath = path.join(directoryPath, entry.name)
      if (shouldIgnoreFile(fullPath, entry.name, deps.ignoreRules)) return false
      return isAdmittedByWorkspace(fullPath, false)
    })
    const existingIds = new Map<string, number>()
    const CHUNK = 200
    if (db && workspaceId) {
      for (let i = 0; i < fileEntries.length; i += CHUNK) {
        const chunk = fileEntries.slice(i, i + CHUNK)
        const paths = chunk.map(entry => path.join(directoryPath, entry.name))
        const placeholders = paths.map(() => '?').join(',')
        const rows = db
          .prepare(
            `SELECT path, id FROM workspace_files WHERE workspace_id = ? AND path IN (${placeholders})`
          )
          .all(workspaceId, ...paths) as Array<{ path: string; id: number }>
        for (const row of rows) existingIds.set(row.path, row.id)
      }
    }

    // 第一步：确保所有准入的子目录/文件记录存在于数据库中
    const missingFiles: Array<{ filePath: string; stats: fs.Stats }> = []
    let skippedByAdmissionCount = 0
    for (const entry of entries) {
      const fullPath = path.join(directoryPath, entry.name)
      if (shouldIgnoreFile(fullPath, entry.name, deps.ignoreRules)) continue
      if (!isAdmittedByWorkspace(fullPath, entry.isDirectory())) {
        skippedByAdmissionCount++
        continue
      }

      if (entry.isDirectory()) {
        const dir = databaseService.db
          ?.prepare(`SELECT id FROM workspace_directories WHERE path = ?`)
          .get(fullPath) as any
        if (!dir) {
          const ws = rootWorkspace ?? (await databaseService.findRootWorkspaceDirectory(fullPath))
          if (ws && ws.id) {
            await databaseService.addDirectory(fullPath, ws.id)
          }
        }
        newItems.push({ path: fullPath, name: entry.name, size: 0, type: 'folder' })
      } else {
        const stat = await fs.promises.stat(fullPath)
        if (!existingIds.has(fullPath)) {
          missingFiles.push({ filePath: fullPath, stats: stat })
        }
        newItems.push({
          path: fullPath,
          name: entry.name,
          size: stat.size,
          type: path.extname(entry.name).toLowerCase() || 'file'
        })
      }
    }

    // ③ 缺失项批量幂等落库（遇错即停，保持原语义）
    if (missingFiles.length > 0 && workspaceId) {
      await databaseService.upsertPreparedFilesBatch(
        missingFiles.map(({ filePath }) => ({ filePath })),
        {
          workspaceId,
          stopOnError: true,
          // 批间复检工作区代际：展开期间目录/工作区被删除则丢弃剩余批次（防幽灵行）
          getWorkspaceGeneration: () => getJ13WorkspaceGeneration(workspaceId)
        }
      )
    }

    if (skippedByAdmissionCount > 0) {
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 展开目录 ${directoryPath} 时按工作区准入规则跳过 ${skippedByAdmissionCount} 个非纳管项目`
      )
    }

    if (newItems.length > 0) await this.addItems(newItems, forceReanalyze)
  }
}
