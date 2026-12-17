import {
  AnalysisQueueItem,
  MagikaFileCategory as MagikaCategory,
  MarkitdownBenchmark,
  SmartNameSource,
  SmartNameTemplateSource,
  Stage1Benchmark
} from '@firefly/types'
import {
  LogCategory,
  logger,
  PerformanceTimer,
  isHumanReadable,
  applyMarkitdownBenchmark
} from '@firefly/shared'
import { t } from '@app/languages'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { isAnalyzedForMode, resolveEffectiveAnalysisMode } from '../../../config/analysis-mode'
import { engineBridgeService } from '../../engine-bridge'
import { databaseService } from '../../database/database-service'
import { StaleWriteError } from '../../database/dao/file-dao'
import fs from 'node:fs'
import path from 'node:path'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { isBinaryNulPlaceholder } from './quality-scoring-skip-policy'

export const STALE_WRITE_MAX_RETRIES = 3

export interface StaleWriteResolution {
  action: 'aborted_db_closed' | 'requeued' | 'retry_exhausted'
  reason: StaleWriteError['reason']
  retryCount: number
}

/**
 * Ticket 02 消费侧 StaleWriteError 统一契约：
 * - db_closed：静默正常中止（不置 is_analyzed=1、不计失败、不打 error），抛 AbortError 交由外层正常收口；
 * - fingerprint_drifted / cas_exhausted：受重试上限约束，未超限则归还队列 (pending, 0) 触发重分析，超限则抛回交由终态失败处理。
 */
export function handleStaleWriteError(
  err: StaleWriteError,
  item: Pick<AnalysisQueueItem, 'id' | 'name'> & { retryCount?: number },
  onUpdateItemStatus?: (
    itemId: number,
    status: 'pending' | 'failed',
    progress: number,
    error?: string
  ) => void
): never {
  if (err.reason === 'db_closed') {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[StaleWrite] 数据库已关闭，静默中止写入: item=${item.name || item.id}`
    )
    const abortErr = new Error(err.message)
    abortErr.name = 'AbortError'
    ;(abortErr as any).staleWriteReason = err.reason
    ;(abortErr as any).staleWriteResolution = {
      action: 'aborted_db_closed',
      reason: err.reason,
      retryCount: item.retryCount ?? 0
    } satisfies StaleWriteResolution
    throw abortErr
  }

  let nextRetryCount = (item.retryCount ?? 0) + 1
  try {
    if (typeof (databaseService as any).incrementQueueRetryCount === 'function') {
      const dbCount = (databaseService as any).incrementQueueRetryCount(item.id)
      if (typeof dbCount === 'number' && Number.isFinite(dbCount)) {
        nextRetryCount = dbCount
      }
    }
  } catch (retryErr) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[StaleWrite] 递增队列重试计数失败:', retryErr)
  }

  if (nextRetryCount <= STALE_WRITE_MAX_RETRIES) {
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[StaleWrite] ${err.reason}，归还队列等待重新分析 (${nextRetryCount}/${STALE_WRITE_MAX_RETRIES}): item=${item.name || item.id}`
    )
    onUpdateItemStatus?.(item.id, 'pending', 0)
    const requeueAbort = new Error(err.message)
    requeueAbort.name = 'AbortError'
    ;(requeueAbort as any).staleWriteReason = err.reason
    ;(requeueAbort as any).staleWriteResolution = {
      action: 'requeued',
      reason: err.reason,
      retryCount: nextRetryCount
    } satisfies StaleWriteResolution
    throw requeueAbort
  }

  logger.warn(
    LogCategory.ANALYSIS_QUEUE,
    `[StaleWrite] ${err.reason} 达到重试上限 (${nextRetryCount}/${STALE_WRITE_MAX_RETRIES})，转入失败终态: item=${item.name || item.id}`
  )
  onUpdateItemStatus?.(item.id, 'failed', 0, err.message)
  ;(err as any).staleWriteResolution = {
    action: 'retry_exhausted',
    reason: err.reason,
    retryCount: nextRetryCount
  } satisfies StaleWriteResolution
  throw err
}

/**
 * 将本地分析结果持久化到数据库
 */
export async function saveLocalAnalysisResult(
  item: AnalysisQueueItem,
  fileFingerprint: string,
  processResult: any,
  magikaCategory: MagikaCategory | null,
  enhancedSmartName: string,
  enhancedFileType: string,
  thumbnailRelativePath: string | undefined,
  currentWorkspaceId: number,
  timer: PerformanceTimer,
  collectAnalysisStats: (timer: PerformanceTimer) => Promise<any>,
  isBasic: boolean = false,
  groupingReason?: string | null,
  groupingConfidence?: number | null,
  markitdownBenchmark?: MarkitdownBenchmark | null,
  analysisStage?: number,
  cpuSkipped?: boolean,
  stage1Benchmark?: Stage1Benchmark | null,
  smartNameSource?: SmartNameSource | null,
  smartNameTemplateSource?: SmartNameTemplateSource | null,
  onUpdateItemStatus?: (
    itemId: number,
    status: 'pending' | 'failed',
    progress: number,
    error?: string
  ) => void
): Promise<any> {
  const db = databaseService.db
  if (!db) throw new Error(t('数据库未初始化'))

  const filePath = (item as any).file_path || item.path
  const fileType = enhancedFileType || path.extname(filePath).toLowerCase() || ''
  const extractedContent = processResult.content ?? null

  // 清理内容中的不可打印控制字符（0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F）
  // 避免 isHumanReadable 因 OCR 残留控制字符返回 false
  const cleanedContent = extractedContent
    ? extractedContent.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    : extractedContent

  const isBinaryNulSkip = isBinaryNulPlaceholder(cleanedContent)
  const isReadable = !isBinaryNulSkip && isHumanReadable(cleanedContent)

  const shouldSaveContent = isReadable

  logger.debug(
    LogCategory.ANALYSIS_QUEUE,
    `[saveLocal] content保存决策: item.name=${item.name} fileType=${fileType} magikaGroup=${magikaCategory ? (typeof magikaCategory === 'string' ? magikaCategory : magikaCategory.group) : 'none'} isReadable=${isReadable} contentLen=${extractedContent?.length ?? 0} cleanedLen=${cleanedContent?.length ?? 0} willSave=${shouldSaveContent}`
  )
  const stats = await fs.promises.stat(filePath)

  // 收集分析统计信息
  const initialStats = await collectAnalysisStats(timer)
  const initialStatsWithBenchmark = applyMarkitdownBenchmark(
    initialStats,
    markitdownBenchmark,
    stage1Benchmark
  )
  if (initialStatsWithBenchmark.performance?.fresh && markitdownBenchmark) {
    initialStatsWithBenchmark.performance.fresh.contentExtractionBreakdown = markitdownBenchmark
  }
  if (initialStatsWithBenchmark.performance?.fresh && stage1Benchmark) {
    initialStatsWithBenchmark.performance.fresh.stage1Breakdown = stage1Benchmark
  }
  // 本次分析跳过 CPU 提取（复用历史数据）：标记 fresh 为全新批次，供 merge 时重建
  if (initialStatsWithBenchmark.performance?.fresh && cpuSkipped) {
    initialStatsWithBenchmark.performance.fresh.cpuSkipped = true
  }

  // 基础分析（简单分类）的完成阶段是 2（CPU 内容提取完成），非 1；
  // 非基础分析（AI 阶段落库）的默认完成阶段是 4。
  const finalStage = analysisStage !== undefined ? analysisStage : isBasic ? 2 : 4
  initialStatsWithBenchmark.analysis_stage = finalStage

  // 记录「本次分析实际采用的模式」。
  //
  // 存在的必要性：quick_name 与 full 的终态 stage 都是 4，
  // 但 quick_name 跳过了质量评分（stage 3），二者能力不同。
  // 仅凭 stage 无法区分，故额外落库 completed_mode，
  // 使后续判定能识别「用 quick_name 分析过的文件在 full 模式下尚未完成」。
  //
  // 注意：isBasic 表示走的是简单分类分支，此时模式可能是 simple。
  const aiServiceMode =
    ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE') ?? 'local'
  const setupState = engineBridgeService?.getSnapshot?.()?.setupState
  const hasInstalledAiEngine =
    aiServiceMode === 'local'
      ? engineBridgeService.hasInstalledEngines !== false &&
        setupState !== 'needs_binary' &&
        setupState !== 'needs_backend' &&
        setupState !== 'needs_model'
      : true
  const prAny = processResult as any
  const effectiveMode =
    prAny?.effectiveAnalysisMode || resolveEffectiveAnalysisMode(hasInstalledAiEngine)
  initialStatsWithBenchmark.completed_mode = effectiveMode
  // [SLICE-06] 增量完整性能力履历与空尝试记录随同一次写入落库（保留由 file-crud 白名单保证）
  if (prAny?.attemptedEmpty)
    (initialStatsWithBenchmark as any).attempted_empty = prAny.attemptedEmpty
  if (prAny?.appliedCapabilities)
    (initialStatsWithBenchmark as any).appliedCapabilities = prAny.appliedCapabilities

  // 统一通过「分析模式单一事实来源」判定是否完成。
  // 此处 completedMode 即本次刚写入的模式，等级覆盖判定天然成立：
  // 本次分析已达成当前模式要求，故只需校验 stage 是否达标。
  const isAnalyzed = isAnalyzedForMode({
    stage: finalStage,
    completedMode: effectiveMode,
    mode: effectiveMode
  })

  // 获取或创建 workspace_files 记录
  const dirPath = path.dirname(filePath)
  const directoryId = await databaseService.addDirectory(dirPath, currentWorkspaceId)

  // Ticket 02：此处预插入仅建立路径占位行，严禁提前置 is_analyzed = 1；
  // 真实完成态由下方 updateFileAnalysisResult 事务提交原子落盘，确保 StaleWriteError 绝不遗留伪已完成态。
  db.prepare(
    `
    INSERT INTO workspace_files (
      file_fingerprint, workspace_id, directory_id, path, name,
      created_at, modified_at, accessed_at, is_analyzed,
      file_size, mtime_ms, is_ignored
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, path) DO UPDATE SET
      file_fingerprint = excluded.file_fingerprint,
      modified_at = excluded.modified_at,
      accessed_at = ?,
      file_size = CASE WHEN excluded.file_size = 0 THEN workspace_files.file_size ELSE excluded.file_size END,
      mtime_ms = CASE WHEN excluded.mtime_ms = 0 THEN workspace_files.mtime_ms ELSE excluded.mtime_ms END
  `
  ).run(
    fileFingerprint,
    currentWorkspaceId,
    directoryId,
    filePath,
    path.basename(filePath),
    new Date(stats.birthtime).toISOString(),
    new Date(stats.mtime).toISOString(),
    new Date(stats.atime).toISOString(),
    0,
    stats?.size ?? 0,
    Math.trunc(stats?.mtimeMs ?? Date.now()),
    shouldIgnoreFile(filePath, path.basename(filePath), loadIgnoreRules()) ? 1 : 0,
    new Date().toISOString()
  )

  const workspaceFile = db
    .prepare(`SELECT id FROM workspace_files WHERE workspace_id = ? AND path = ?`)
    .get(currentWorkspaceId, filePath) as any

  if (!workspaceFile) {
    throw new Error(t('无法获取文件路径记录'))
  }

  try {
    await databaseService.updateFileAnalysisResult(workspaceFile.id, {
      contentHash: fileFingerprint,
      size: stats.size,
      smartName: enhancedSmartName,
      smartNameSource: smartNameSource ?? null,
      smartNameTemplateSource: smartNameTemplateSource ?? null,
      type: fileType,
      author: processResult.author ?? null,
      modifiedAt: stats.mtime.toISOString(),
      accessedAt: stats.atime.toISOString(),
      category: magikaCategory,
      content: isReadable ? cleanedContent : null,
      description: processResult.description || null,
      multimodalContent: processResult.multimodalContent || null,
      lrc: processResult.lrc || null,
      qualityScore: processResult.qualityScore ?? null,
      qualityConfidence: processResult.qualityConfidence ?? null,
      qualityReasoning: processResult.qualityReasoning ?? null,
      qualityCriteria: processResult.qualityCriteria ?? null,
      clearQuality: processResult?.qualitySkipped === true,
      groupingReason: groupingReason ?? null,
      groupingConfidence: groupingConfidence ?? null,
      thumbnailPath: thumbnailRelativePath || null,
      metadata: processResult.metadata,
      rawSmartName: (processResult as any).rawSmartName || null,
      analysisStats: initialStatsWithBenchmark,
      // [SLICE-04] 显式传入本次实际生效分析模式，供 isAnalyzedForMode 精确判定，杜绝跨区误标
      analysisMode: effectiveMode,
      isHit: false,
      syncStatus: isBasic ? 4 : 0
    })
  } catch (err) {
    if (err instanceof StaleWriteError) {
      handleStaleWriteError(err, item, onUpdateItemStatus)
    }
    throw err
  }

  // 若 isAnalyzed 为真且 updateFileAnalysisResult 成功提交，确保最终一致（兼容非标模式）
  if (isAnalyzed) {
    // updateFileAnalysisResult 事务内已同步维护 is_analyzed，此处仅保留变量语义清晰
  }

  return { workspaceFile, initialStats }
}
