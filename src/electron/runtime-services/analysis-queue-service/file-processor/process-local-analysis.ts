import { AnalysisQueueItem, MagikaFileCategory as MagikaCategory } from '@firefly/types'
import { LogCategory, logger, PerformanceTimer, FileCategory, isCategory } from '@firefly/shared'
import { t } from '@app/languages'
import {
  FileProcessorService,
  DimensionAnalyzer,
  type FileInfoInput,
  extractPureLyrics,
  isHollowDescription
} from '@firefly/core-engine'
import { ConfigDbManager } from '../../config/config-db-manager'
import { IErrorRecoveryConfig } from '../types'
import { databaseService } from '../../database/database-service'
import { compressTextAsync, decompressText, decompressJson } from '../../../utils/text-compressor'
import { queueBodyFtsSync } from '../fts-sync-hooks'
import {
  resolveAnalysisTimeoutBudget,
  resolveAiStageTimeoutMs
} from '../../system/analysis-timeout-policy'
import { shouldSkipQualityScoring } from './quality-scoring-skip-policy'
import { resolveThumbnailAbsolutePath } from './stage2-thumbnail-helper'
import { isThumbnailVisualAnalysisCapable } from '../../filesystem/renderer-thumbnail-extensions'

/**
 * 处理本地 AI 分析任务（质量评分 + 维度标签）
 */
export async function processLocalAnalysis(
  item: AnalysisQueueItem,
  fileFingerprint: string,
  fileInfo: FileInfoInput,
  thumbnailRelativePath: string | undefined,
  rootWorkspaceDirPath: string,
  timer: PerformanceTimer,
  deps: {
    fileProcessor: FileProcessorService | undefined
    dimensionAnalyzer: DimensionAnalyzer | undefined
    errorRecoveryConfig: IErrorRecoveryConfig
  },
  options: {
    language: string
    directoryContext: any
    directoryContextAnchor?: import('@firefly/types').DirectoryContextAnchor | null
    supportsComplexContextExamples?: boolean
    magikaCategory: MagikaCategory | null
    isSpeedy: boolean
    initialStage?: number
    forceReanalyze?: boolean
    lrc?: string | null
    /** 并行流水线下 CPU 阶段已用时长（毫秒）：本次 timer 从 GPU 阶段起算，需补上这段 */
    elapsedBeforeAiMs?: number
    /** 工作区锁定的视频参数（SLICE-04），优先于全局配置用于 AI 阶段超时预算 */
    videoParams?: {
      videoFrameQuotaMax?: number
      videoSoftTokenBudget?: number
      videoAsrDurationSec?: number
    }
    /** 当前工作目录生效的质量评分自定义提示词 */
    qualityScorePrompt?: string
    /** 当前工作目录生效的标签与智能文件名自定义提示词 */
    tagGenerationPrompt?: string
    /** 队列取消信号（用于暂停/停止时同步中止在途 AI 推理） */
    signal?: AbortSignal
    /** 视频预检后的可用封面绝对路径（仅视频；未通过预检时为 undefined） */
    videoCoverPath?: string
    /** 标记 Runner 是否已完成视频封面前置预检（为 true 时严格采信 videoCoverPath） */
    videoCoverPrechecked?: boolean
    /** 视频时间轴线索文本（受控，仅透传至 Stage 4 PromptBuilder 独立块，绝不拼入正文） */
    videoTimelineContext?: string
  },
  updateItemStatus: (
    itemId: number,
    status: any,
    progress: number,
    error?: string,
    extra?: any
  ) => void
): Promise<any> {
  const { language, directoryContext, magikaCategory, isSpeedy } = options

  // AI 阶段超时 = 该类型总额 − 本文件已用时间，但不低于该类型的 AI 保底值。
  // 总额按「统一基数 120s + 类型增量（音频 +30s / 视频 +60s / 文档 0）」求解，
  // 两段共享同一份额度：CPU 提前结束（短片/小文档）省下的时间自动归 AI（此消彼涨）。
  // 保底值：文档 45s / 音频 50s / 视频 80s —— 视频要跑多帧视觉理解，所以增量最大。
  // timer 由 processFile 在本次分析入口创建；并行流水线的 GPU 阶段另起 timer，
  // 由调用方通过 elapsedBeforeAiMs 补上 CPU 阶段耗时。
  // magika 的 mime 只用于兜底无扩展名的媒体文件：否则这类文件在 AI 阶段按文档算总额，
  // 会比 perceive 侧实际给出的 CPU 上限少 60s，两段口径对不上。
  const budget = resolveAnalysisTimeoutBudget(
    fileInfo.path,
    undefined,
    false,
    options.magikaCategory?.mime_type,
    options.videoParams
  )
  const elapsedMs = timer.getTotalDuration() + (options.elapsedBeforeAiMs ?? 0)
  const aiStageTimeoutMs = resolveAiStageTimeoutMs(budget, elapsedMs)
  // 只在前面阶段确实吃掉可观额度时打点（≥10s，基本只有音视频会命中），避免每个文件都刷一行
  if (elapsedMs >= 10000) {
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] AI 阶段预算 ${aiStageTimeoutMs}ms（总 ${budget.totalMs}ms − 已用 ${elapsedMs}ms，` +
        `${budget.kind} 保底 ${budget.aiReserveMs}ms）: ${item.name}`
    )
  }

  // ========== 第三阶段：AI 文件质量分析 ==========
  const filePath = fileInfo.path
  const fileType = fileInfo.type
  const isImage = fileType === 'image' || isCategory(filePath || '', FileCategory.IMAGE)
  const isVideo = fileType === 'video' || isCategory(filePath || '', FileCategory.VIDEO)
  const isAudio = fileType === 'audio' || isCategory(filePath || '', FileCategory.AUDIO)
  const isMedia = isImage || isVideo || isAudio

  const resolvedThumbnailPath =
    isVideo && options.videoCoverPrechecked
      ? options.videoCoverPath
      : resolveThumbnailAbsolutePath(rootWorkspaceDirPath, thumbnailRelativePath)

  updateItemStatus(item.id, 'analyzing', 12, undefined, { analysisStage: 3 })
  timer.start('qualityScoring')
  let processResult: any
  // 强制判定顺序：跳过策略 ➔ Stage 3 复用 ➔ LLM 评分
  // 命中跳过策略时无视 existingQuality 历史假分，直接产出四字段全 null + qualitySkipped: true，
  // 确保存量旧版写入假分的 .lnk/二进制文件在 initialStage === 3 恢复或重分析时均能清空为 NULL。
  // 当处于 Stage 3 恢复且 fileInfo.content 为空时，预先查询一次 file_contents 以补全历史已提取正文，
  // 避免被 Magika 标为 archive/unknown 但 Stage 2 已提取正文的容器文档在恢复路径被误跳过。
  let existingQuality: any = null
  if (options.initialStage === 3 && !options.forceReanalyze) {
    const db = databaseService.db
    if (db) {
      existingQuality =
        db
          .prepare(
            `
        SELECT quality_score, quality_confidence, quality_reasoning, quality_criteria, content, exif, multimodal_content, lrc
        FROM file_contents
        WHERE file_fingerprint = ?
      `
          )
          .get(fileFingerprint) || {}
    } else {
      existingQuality = {}
    }
  }
  const effectiveExtractedContent =
    fileInfo.content ||
    (existingQuality?.content ? decompressText(existingQuality.content) || '' : '')

  const hasRendererThumbnail = Boolean(
    !isMedia && isThumbnailVisualAnalysisCapable(filePath) && resolvedThumbnailPath
  )

  const skipDecision = shouldSkipQualityScoring({
    filePath,
    magikaCategory,
    extractedContent: effectiveExtractedContent,
    isMedia,
    hasRendererThumbnail
  })
  if (skipDecision.skip) {
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[质量评分跳过] 非内容型文件跳过 AI 评分 (${skipDecision.reason}): ${item.name}`
    )
    processResult = {
      content: fileInfo.content,
      metadata: fileInfo.metadata,
      qualityScore: null,
      qualityConfidence: null,
      qualityReasoning: null,
      qualityCriteria: null,
      multimodalContent: undefined,
      lrc: options.lrc ?? undefined,
      qualitySkipped: true
    }
  } else if (options.initialStage === 3 && !options.forceReanalyze) {
    // AI 质量评分（stage3）与复用开关无关（复用开关只控制 stage1/2 的 CPU 提取数据）：
    // 仅当非跳过文件已处于 stage 3 且不是强制重新分析时，复用已有质量数据；否则重新运行 AI 质量评分
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[阶段复用] 已处于 stage 3 且非重新分析，复用已有质量数据，跳过 AI 质量评分: ${item.name}`
    )
    const cachedQuality = existingQuality || {}
    processResult = {
      content: effectiveExtractedContent,
      metadata: (() => {
        if (fileInfo.metadata && Object.keys(fileInfo.metadata).length > 0) return fileInfo.metadata
        if (!cachedQuality.exif) return {}
        // exif 列是 BLOB（compressText 压缩），需用 decompressJson 解压
        const parsedExif = decompressJson<Record<string, any>>(cachedQuality.exif)
        return parsedExif ?? {}
      })(),
      qualityScore: cachedQuality.quality_score ?? null,
      qualityConfidence: cachedQuality.quality_confidence ?? null,
      qualityReasoning: cachedQuality.quality_reasoning ?? undefined,
      qualityCriteria: (() => {
        if (!cachedQuality.quality_criteria) return undefined
        if (typeof cachedQuality.quality_criteria === 'string') {
          try {
            return JSON.parse(cachedQuality.quality_criteria)
          } catch {
            return undefined
          }
        }
        return cachedQuality.quality_criteria
      })(),
      multimodalContent: cachedQuality.multimodal_content
        ? decompressText(cachedQuality.multimodal_content) || undefined
        : undefined,
      lrc: cachedQuality.lrc ? decompressText(cachedQuality.lrc) || undefined : undefined
    }
  } else {
    processResult = deps.fileProcessor
      ? await deps.fileProcessor.processFileWithTimeout(
          fileFingerprint,
          fileInfo,
          resolvedThumbnailPath,
          aiStageTimeoutMs,
          isSpeedy,
          options.qualityScorePrompt,
          options.signal
        )
      : {
          content: fileInfo.content,
          metadata: fileInfo.metadata,
          qualityScore: 3,
          qualityConfidence: 0.5,
          multimodalContent: undefined,
          lrc: options.lrc ?? undefined,
          qualityReasoning: undefined,
          qualityCriteria: undefined
        }
  }
  if (!processResult.lrc && options.lrc) {
    processResult.lrc = options.lrc
  }
  timer.end('qualityScoring')

  // --- 歌词处理增强逻辑 ---
  if (isAudio) {
    const metadataLyrics = getFallbackLyrics(processResult.metadata)
    const aiLyrics = processResult.lrc || ''

    if (metadataLyrics) {
      if (!aiLyrics || aiLyrics.trim().length < metadataLyrics.trim().length) {
        processResult.lrc = metadataLyrics
      }
    }
  }

  // 实时更新并写入 Stage 3 状态与质量分数等结果
  try {
    await databaseService.updateAnalysisStageAndQuality(fileFingerprint, 3, {
      qualityScore: processResult.qualityScore,
      qualityConfidence: processResult.qualityConfidence,
      qualityReasoning: processResult.qualityReasoning,
      qualityCriteria: processResult.qualityCriteria
    })
  } catch (dbError) {
    logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 实时写入 Stage 3 状态失败:', dbError)
  }

  updateItemStatus(item.id, 'analyzing', 15, undefined, { analysisStage: 3 })

  if (!deps.dimensionAnalyzer) throw new Error(t('AI 服务未就绪'))

  // ========== 第四阶段：AI 目录分析与智能命名 ==========
  // 目录上下文已提前获取，此处直接复用
  updateItemStatus(item.id, 'analyzing', 55, undefined, { analysisStage: 4 })

  const existingDimensions = ConfigDbManager.getInstance().getFileDimensions()

  // 智能命名与维度标签分析（Stage 4）：
  // 增强分析（quick_name）与全面分析（full）共用同一套「快速命名」提示词（QuickNamingSystemPrompt）。
  // 全面分析相对增强分析只多出上方的「质量评分 + 多模态描述」一步：此处把该步产出的多模态描述
  // 并入临时命名正文再交给命名模型，绝不污染 fileInfo.content 或落库正文；
  // 视频若 Stage 3 已有效读图产出非空洞 multimodalContent，Stage 4 走纯文本省去二次 VLM 预填充。
  timer.start('dimensionAnalysis')
  const rawMultimodalContent = processResult.multimodalContent?.trim() || ''
  const hasValidStage3Visual = Boolean(
    (isVideo || hasRendererThumbnail) &&
    resolvedThumbnailPath &&
    rawMultimodalContent &&
    !isHollowDescription(rawMultimodalContent)
  )
  const usableMultimodalForNaming =
    rawMultimodalContent &&
    !((isVideo || hasRendererThumbnail) && isHollowDescription(rawMultimodalContent))
      ? rawMultimodalContent
      : ''
  const namingContent =
    (usableMultimodalForNaming ? `\n**${t('概要')}**：${usableMultimodalForNaming}\n` : '') +
    (processResult.content?.trim() ? `\n**${t('正文')}**：${processResult.content.trim()}\n` : '')

  const dimResult = await deps.dimensionAnalyzer.quickAnalyzeFile(
    filePath,
    item.name,
    fileType,
    fileInfo.size,
    namingContent,
    processResult.metadata,
    existingDimensions,
    directoryContext,
    magikaCategory,
    isSpeedy,
    // 全面分析额外携带质量评分：仅驱动「文件质量」维度的确定性映射。
    // 不可评分文件（如 .lnk / 二进制）跳过 Stage 3 后 qualityScore 为 null，此处透传 undefined
    // 以避免伪造 3 分质量标签；EXIF GPS 找补已由独立参数 enableGeoLocation（isImage || isVideo）门控，
    // 彻底与 qualityScore 解耦（照片/视频即便评分超时或双解码失败仍正常找补 GPS，音频/非媒体为 false）。
    processResult.qualityScore ?? undefined,
    options.tagGenerationPrompt,
    options.directoryContextAnchor,
    options.supportsComplexContextExamples,
    isVideo || hasRendererThumbnail
      ? {
          visualCoverPath: hasValidStage3Visual ? undefined : resolvedThumbnailPath,
          videoTimelineContext: isVideo ? options.videoTimelineContext : undefined,
          hasValidStage3Visual
        }
      : undefined,
    isImage || isVideo
  )

  if (dimResult) {
    if (isAudio) {
      const metadataLyrics = getFallbackLyrics(processResult.metadata)
      const aiLyrics = (dimResult.lrc || processResult.lrc || '').trim()

      if (metadataLyrics && (!aiLyrics || aiLyrics.length < metadataLyrics.trim().length)) {
        dimResult.lrc = metadataLyrics
        processResult.lrc = metadataLyrics
      } else if (aiLyrics) {
        processResult.lrc = aiLyrics
        dimResult.lrc = aiLyrics
      }

      if (processResult.lrc && databaseService.db) {
        try {
          const compressedLrc = await compressTextAsync(processResult.lrc)
          const db = databaseService.db
          if (db) {
            db.prepare(
              `
            INSERT INTO file_contents (file_fingerprint, lrc)
            VALUES (?, ?)
            ON CONFLICT(file_fingerprint) DO UPDATE SET
              lrc = excluded.lrc
            `
            ).run(fileFingerprint, compressedLrc)
            const dbEpoch =
              typeof (databaseService as any).getDbEpoch === 'function'
                ? (databaseService as any).getDbEpoch()
                : 0
            queueBodyFtsSync(fileFingerprint, dbEpoch)
          }
        } catch (lrcDbErr) {
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            '[分析队列] 更新歌词/台词至数据库失败:',
            lrcDbErr
          )
        }
      }
    }

    // 标签持久化统一由外层 executeProTagReconciliation / TagReconciliationArbiter 权威仲裁并单事务原子持久化
    // 杜绝此处双重写入及以 'fact' 组落库大模型语义标签的违规行为 (DEC-08 / Action-B)
  }

  timer.end('dimensionAnalysis')

  return { processResult, dimResult }
}

/**
 * 从元数据中提取候选歌词
 */
function getFallbackLyrics(metadata: any): string | null {
  if (!metadata) return null
  const lyricsData = metadata.common?.lyrics || metadata.lyrics
  if (!lyricsData) return null
  if (typeof lyricsData === 'string' && lyricsData.trim().length > 0) {
    return extractPureLyrics(lyricsData)
  }
  if (Array.isArray(lyricsData) && lyricsData.length > 0) {
    for (const item of lyricsData) {
      const text = typeof item === 'string' ? item : item?.text
      if (text) return extractPureLyrics(text)
    }
  }
  return null
}
