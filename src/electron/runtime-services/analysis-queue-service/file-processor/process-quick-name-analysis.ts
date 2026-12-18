import { AnalysisQueueItem, MagikaFileCategory as MagikaCategory } from '@firefly/types'
import { LogCategory, logger, PerformanceTimer, FileCategory, isCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { DimensionAnalyzer, type FileInfoInput } from '@firefly/core-engine'
import { ConfigDbManager } from '../../config/config-db-manager'
import { IErrorRecoveryConfig } from '../types'
import { resolveThumbnailAbsolutePath } from './stage2-thumbnail-helper'
import { isThumbnailVisualAnalysisCapable } from '../../filesystem/renderer-thumbnail-extensions'

/**
 * 处理快速命名模式下的本地 AI 分析任务
 * 单步生成智能文件名与维度标签，跳过 Stage 3 质量评分与 Stage 4 复杂描述分析
 */
export async function processQuickNameAnalysis(
  item: AnalysisQueueItem,
  fileFingerprint: string,
  fileInfo: FileInfoInput,
  thumbnailRelativePath: string | undefined,
  rootWorkspaceDirPath: string,
  timer: PerformanceTimer,
  deps: {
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
    /** 当前工作目录生效的标签与智能文件名自定义提示词 */
    tagGenerationPrompt?: string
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
  const { directoryContext, magikaCategory, isSpeedy } = options

  // ========== 快速命名阶段：跳过 Stage 3 质量评分，直接执行 Stage 4 智能命名与维度分析 ==========
  updateItemStatus(item.id, 'analyzing', 25, undefined, { analysisStage: 4 })

  if (!deps.dimensionAnalyzer) {
    throw new Error(t('AI 服务未就绪'))
  }

  const existingDimensions = ConfigDbManager.getInstance().getFileDimensions()

  const filePath = fileInfo.path
  const fileType = fileInfo.type
  const isVideo = fileType === 'video' || isCategory(filePath || '', FileCategory.VIDEO)
  const isRendererThumbCapable = !isVideo && isThumbnailVisualAnalysisCapable(filePath || '')
  const resolvedVideoCoverPath = isVideo
    ? options.videoCoverPrechecked
      ? options.videoCoverPath
      : resolveThumbnailAbsolutePath(rootWorkspaceDirPath, thumbnailRelativePath)
    : isRendererThumbCapable
      ? resolveThumbnailAbsolutePath(rootWorkspaceDirPath, thumbnailRelativePath)
      : undefined

  const processResult = {
    content: fileInfo.content || '',
    metadata: fileInfo.metadata || {},
    qualityScore: undefined,
    qualityConfidence: undefined,
    qualityReasoning: undefined,
    qualityCriteria: undefined,
    multimodalContent: undefined,
    lrc: options.lrc ?? undefined
  }

  timer.start('dimensionAnalysis')
  logger.info(LogCategory.ANALYSIS_QUEUE, `[快速命名] 执行快速AI分析分支: ${item.name}`)

  const dimResult = await deps.dimensionAnalyzer.quickAnalyzeFile(
    filePath,
    item.name,
    fileType,
    fileInfo.size,
    processResult.content,
    processResult.metadata,
    existingDimensions,
    directoryContext,
    magikaCategory,
    isSpeedy,
    undefined,
    options.tagGenerationPrompt,
    options.directoryContextAnchor,
    options.supportsComplexContextExamples,
    isVideo || (isRendererThumbCapable && Boolean(resolvedVideoCoverPath))
      ? {
          visualCoverPath: resolvedVideoCoverPath,
          videoTimelineContext: isVideo ? options.videoTimelineContext : undefined,
          hasValidStage3Visual: false
        }
      : undefined
  )

  // 标签持久化统一由外层 executeProTagReconciliation / TagReconciliationArbiter 权威仲裁并单事务原子持久化
  // 杜绝此处双重写入及以 'fact' 组落库大模型语义标签的违规行为 (DEC-08 / Action-B)
  timer.end('dimensionAnalysis')

  return { processResult, dimResult }
}
