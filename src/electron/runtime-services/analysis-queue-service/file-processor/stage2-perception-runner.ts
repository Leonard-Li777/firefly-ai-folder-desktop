import fs from 'node:fs'
import path from 'node:path'
import { MarkitdownBenchmark, Stage1Benchmark } from '@firefly/types'
import {
  LogCategory,
  logger,
  FileCategory,
  getFileCategory,
  isCategory,
  isDecodableImage,
  calculateFileFingerprint,
  isGibberishOcrText,
  safeTruncateUtf8Bytes
} from '@firefly/shared'
import { getMimeType, TextFileProcessor, type FileInfoInput } from '@firefly/core-engine'
import { executeProPreflightAsync } from '@pro'
import { databaseService } from '../../database/database-service'
import { ensureSmartNameExtension } from '../../database/dao/file-dao/smart-name-unique'
import { omniService } from '../../system/omni-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'
import { stripAnalysisFieldsInPlace } from '../../../utils/exif-sanitizer'
import type { AnydocAsset } from '../../system/anydoc-service'
import { resolveOmniMagikaCategory } from './omni-category'
import { persistOmniVectors } from './omni-vector-persistence'
import {
  type CpuPhaseOutcome,
  type FileProcessorHost,
  type Stage1Artifact,
  type Stage2Artifact,
  throwIfAborted,
  sanitizeMagikaCategory
} from './stage-shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { engineBridgeService } from '../../engine-bridge'
import { isThumbnailVisualAnalysisCapable } from '../../filesystem/renderer-thumbnail-extensions'
import {
  resolveStage2ThumbTask,
  resolveAnydocFallbackCover,
  resolveThumbnailAbsolutePath
} from './stage2-thumbnail-helper'
import { runStage2VideoAndPerceive, shouldSkip5wSynthesis } from './stage2-video-seg0-runner'
import { enrichPerceptionFromThumbnailIfNeeded } from './stage2-thumbnail-visual-enrichment'

export type { Stage2Artifact }

export type Stage2Outcome =
  | { readonly kind: 'terminal'; readonly cpuOutcome?: CpuPhaseOutcome }
  | { readonly kind: 'continue'; readonly artifact: Stage2Artifact }

export async function runStage2Perception(
  stage1: Stage1Artifact,
  host: FileProcessorHost
): Promise<Stage2Outcome> {
  const {
    item,
    signal,
    filePath,
    workspaceCtx,
    timer,
    currentStats,
    rootWorkspaceDir,
    existingWorkspaceFile,
    existingBasicData,
    enhancedFileType,
    effectiveExt,
    effectiveVirtualPath,
    isImage,
    isNativeImage,
    language,
    stage1FingerprintMs,
    stage1LocalReuseMs,
    stage1CloudReuseMs
  } = stage1
  let fileFingerprint = stage1.fileFingerprint
  let magikaCategory = stage1.magikaCategory
  let enhancedSmartName = stage1.enhancedSmartName
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities
  const { maxContentSizeKb, enableOfficeCover } = effectiveParams
  let contentResult: { content: string; metadata: any } = { content: '', metadata: {} }
  let thumbnailRelativePath: string | undefined = undefined
  let markitdownBenchmark: MarkitdownBenchmark | undefined = undefined
  const initialMetadata: any = {}

  // ========== 第二阶段：内容提取与文本转换 ==========
  host.updateItemStatus(item.id, 'analyzing', 10, undefined, { analysisStage: 2 })

  let reportedPct = 10
  const pushVideoProgress = (pct: number, slices?: { done: number; total: number }): void => {
    if (signal?.aborted || item.status === 'completed' || item.status === 'failed') return
    const next = Math.max(reportedPct, Math.min(100, Math.round(pct)))
    if (next === reportedPct) return
    reportedPct = next
    host.updateItemStatus(item.id, 'analyzing', next, undefined, {
      analysisStage: 2,
      analysisStats: {
        analysis_stage: 2,
        ...(slices
          ? {
              video_completed_slices: slices.done,
              video_total_slices: slices.total
            }
          : {})
      }
    })
  }

  const magikaGroup = typeof magikaCategory === 'string' ? magikaCategory : magikaCategory?.group

  timer.start('markitdownServerExtraction')

  const extractFileCategory = getFileCategory(effectiveVirtualPath)
  const isAudioOrVideo =
    extractFileCategory === FileCategory.AUDIO || extractFileCategory === FileCategory.VIDEO
  const isVideo = extractFileCategory === FileCategory.VIDEO
  const isFreeUser = await host.getCachedIsFreeUser()

  throwIfAborted(signal)

  const existingThumbCheck = fileFingerprint
    ? await thumbnailService.hasThumbnail(rootWorkspaceDir?.path, fileFingerprint)
    : { exists: false, relativePath: '', absolutePath: '' }

  const videoOutcome = await runStage2VideoAndPerceive({
    stage1,
    host,
    isAudioOrVideo,
    isVideo,
    isFreeUser,
    existingThumbCheck,
    pushVideoProgress
  })
  if (videoOutcome.kind === 'terminal') {
    return videoOutcome
  }
  const { anydocDurationMs, seg0ChunksReplaced, canSkipContentExtraction } = videoOutcome
  let anydocResult = videoOutcome.anydocResult

  let directoryContext: any = null
  const anydocTextBytes = Buffer.byteLength(
    anydocResult.content || existingBasicData?.content || '',
    'utf8'
  )

  let generatedThumbnailOutPath: string | undefined = undefined

  // 1. 缩略图与目录上下文并行决策
  // 注意：此处 directoryContext 恒为 null —— 目录上下文已按架构约束推迟到 CPU 阶段
  // （stage1/stage2）结束之后获取，不在内容提取（stage2）内触发，故此处仅作槽位占位。
  const [, dirContext, thumbPath] = await Promise.all([
    Promise.resolve(null),
    Promise.resolve(directoryContext),
    resolveStage2ThumbTask({
      itemName: item.name,
      filePath,
      fileFingerprint,
      enhancedSmartName,
      effectiveVirtualPath,
      isImage,
      isNativeImage,
      enableOfficeCover,
      existingThumbnailPath: existingBasicData.thumbnailPath,
      existingThumbCheck,
      rootWorkspaceDir,
      existingWorkspaceFile,
      forceReanalyze: item.forceReanalyze === true
    })
  ])

  directoryContext = dirContext

  // 提取完成，更新 Magika 分类 (优先使用 Omni 提取返回的 Magika)
  // 归一化读取 metadata.category / metadata.magika / perception.category / perception.magika，
  // 规避 Omni 跨版本字段漂移导致分类恒为 undefined（详见 resolveOmniMagikaCategory 注释）
  const omniCat = resolveOmniMagikaCategory(anydocResult)
  if (omniCat) {
    magikaCategory = omniCat
  }

  // 净化低置信度 Magika 结果，防止误判扩展名（如将 txt 识别为 ps1）
  magikaCategory = sanitizeMagikaCategory(magikaCategory, filePath)

  if (magikaCategory) {
    const magikaLabel =
      typeof magikaCategory === 'string'
        ? magikaCategory
        : magikaCategory.label || magikaCategory.group
    // 分类对象存在却既无 label 也无 group：属 Omni 契约缺失的明确信号，必须显式告警，
    // 严禁再以 "(undefined)" 静默打印 —— 该形态曾长期掩盖分类字段漂移。
    if (!magikaLabel) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] Magika 分类对象缺少 label/group，媒体分组事实将不可用: ${item.name} (${JSON.stringify(magikaCategory).slice(0, 200)})`
      )
    } else {
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] Magika 分类识别完成: ${item.name} (${magikaLabel})`
      )
    }
  }

  // 组装内容：完全统一使用 Omni 提取的内容 (已在 Rust 原生端内完成文本层与 PP-OCRv6 融合)
  let combinedContent = anydocResult?.content?.trim() || ''

  // OCR 视觉噪点与幻觉乱码清洗拦截（特别是图片 OCR 或无意义字符流）
  if (isImage && combinedContent) {
    if (isGibberishOcrText(combinedContent)) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] OCR 识别文本判定为视觉噪点/乱码，已自动丢弃: ${item.name}`
      )
      combinedContent = ''
    }
  }

  // 感知内容兜底：Rust 端未融合到 markdown_content 时，
  // 将 perceive 返回的 OCR（图片）或音频转录（音视频）文本合并进 content，
  // 确保详情面板 OCR / 音频文本 Tab 有可展示的数据
  const isAudioVideoContent =
    isCategory(enhancedFileType, FileCategory.AUDIO) ||
    isCategory(enhancedFileType, FileCategory.VIDEO)
  if (!combinedContent.trim()) {
    if ((isImage || isThumbnailVisualAnalysisCapable(filePath)) && anydocResult?.ocrText?.trim()) {
      combinedContent = anydocResult.ocrText.trim()
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 感知 OCR 兜底合并进 content: ${item.name}, 长度: ${combinedContent.length}`
      )
    } else if (isAudioVideoContent && anydocResult?.audioTranscript?.trim()) {
      combinedContent = anydocResult.audioTranscript.trim()
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 感知音频转录兜底合并进 content: ${item.name}, 长度: ${combinedContent.length}`
      )
    }
  }

  // 复用数据：Omni 未返回内容时（完全跳过或仅按需请求了缺失指标），回退到已有内容
  if (!combinedContent.trim() && existingBasicData.content && !isImage) {
    combinedContent = existingBasicData.content
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[复用数据] 复用已有文本内容: ${item.name}, 长度: ${combinedContent.length}`
    )
  }

  // 文本文件降级：如果 Omni 未返回任何内容（例如不支持的纯文本编码），使用 TextFileProcessor 作为兜底
  if (!combinedContent.trim() && !isImage) {
    try {
      const textProcessor = new TextFileProcessor()
      if (textProcessor.canProcess(path.basename(filePath), enhancedFileType)) {
        timer.start('文本提取')
        const textContent = await textProcessor.extractContentSafe(filePath)
        timer.end('文本提取')
        if (textContent) {
          combinedContent = textContent
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] TextFileProcessor 降级提取文本内容成功: ${item.name}, 长度: ${textContent.length}`
          )
        }
      }
    } catch (fallbackError) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] TextFileProcessor 降级提取失败: ${item.name}`,
        fallbackError
      )
    }
  }

  // ========== 阶段 1 细分耗时整合 ==========
  const stage1TotalMs =
    (typeof timer?.getPhases === 'function'
      ? timer.getPhases()['hashAndTypeIdentification']
      : undefined) ?? stage1FingerprintMs + stage1LocalReuseMs + stage1CloudReuseMs
  const stage1Benchmark: Stage1Benchmark = {
    totalMs: stage1TotalMs > 0 ? stage1TotalMs : stage1FingerprintMs,
    fingerprintMs: stage1FingerprintMs > 0 ? stage1FingerprintMs : undefined,
    localReuseMs: stage1LocalReuseMs > 0 ? stage1LocalReuseMs : undefined,
    cloudReuseMs: stage1CloudReuseMs > 0 ? stage1CloudReuseMs : undefined
  }

  // ========== 阶段 2 细分耗时整合 (Omni 端到端并行提取) ==========
  const omniBm = anydocResult?.benchmark
  const localTextMs =
    typeof timer?.getPhases === 'function'
      ? timer.getPhases()['contentExtraction'] || timer.getPhases()['文本提取']
      : 0

  const stage2MagikaMs = omniBm?.magika_ms
  const stage2MetadataMs = omniBm?.metadata_ms
  const stage2TagMs = omniBm?.tag_ms
  const stage2TextMs = anydocResult?.content?.trim()
    ? (omniBm?.text_ms ?? (localTextMs || undefined))
    : undefined
  const stage2OcrMs = omniBm?.ocr_ms
  // 先行消费即焚，防止 ?? 短路时 coverDurationMap 条目残留堆积
  const coverDurationMs = omniService.getLastCoverDurationMs?.(filePath)
  const stage2ThumbMs = omniBm?.thumbnail_ms ?? coverDurationMs

  // 阶段 2 耗时为各项并行任务的最大耗时 (含标签多模态最大耗时)
  const calculatedMaxParallelTotalMs = Math.max(
    stage2MagikaMs || 0,
    stage2MetadataMs || 0,
    stage2TagMs || 0,
    stage2TextMs || 0,
    stage2OcrMs || 0,
    stage2ThumbMs || 0
  )

  markitdownBenchmark = {
    ...(omniBm || {}),
    totalMs:
      omniBm?.total_ms ??
      (calculatedMaxParallelTotalMs > 0 ? calculatedMaxParallelTotalMs : anydocDurationMs),
    officePrePdfMs: undefined,
    magikaMs: stage2MagikaMs,
    metadataMs: stage2MetadataMs,
    tagMs: stage2TagMs,
    textMs: stage2TextMs,
    documentMs: undefined, // 彻底移除冗余正文
    ocrMs: stage2OcrMs,
    htmlMs: omniBm?.html_ms,
    thumbnailMs: stage2ThumbMs && stage2ThumbMs > 0 ? stage2ThumbMs : undefined,

    // 细分算子耗时（基础内容组）
    docParseMs: omniBm?.doc_parse_ms ?? (omniBm as any)?.docParseMs,

    // 细分算子耗时（标签生成组）
    clipMs: omniBm?.clip_ms ?? (omniBm as any)?.clipMs,
    clipEmbedMs: omniBm?.clip_embed_ms ?? (omniBm as any)?.clipEmbedMs,
    clipMutualMs: omniBm?.clip_mutual_ms ?? (omniBm as any)?.clipMutualMs,
    ramMs: omniBm?.ram_ms ?? (omniBm as any)?.ramMs,
    nsfwMs: omniBm?.nsfw_ms ?? (omniBm as any)?.nsfwMs,

    // 细分算子耗时（语义与多模态融合组）
    bekkoEmbedMs: omniBm?.bekko_embed_ms ?? (omniBm as any)?.bekkoEmbedMs,
    keybertMs: omniBm?.keybert_ms ?? (omniBm as any)?.keybertMs,
    slotSummaryMs: omniBm?.slot_summary_ms ?? (omniBm as any)?.slotSummaryMs,
    fusionMs: omniBm?.fusion_ms ?? (omniBm as any)?.fusionMs,

    // 细分算子耗时（画质与物理形态组）
    textDetectMs: omniBm?.text_detect_ms ?? (omniBm as any)?.textDetectMs,
    watermarkMs: omniBm?.watermark_ms ?? (omniBm as any)?.watermarkMs,
    mosaicMs: omniBm?.mosaic_ms ?? (omniBm as any)?.mosaicMs,
    aestheticMs: omniBm?.aesthetic_ms ?? (omniBm as any)?.aestheticMs,
    bwMs: omniBm?.bw_ms ?? (omniBm as any)?.bwMs
  }

  // [OBS-02] 统一消费入口锁定快照的 maxContentSizeKb，杜绝全局 ConfigOrchestrator 旁路串扰
  const finalMaxKb = maxContentSizeKb
  if (finalMaxKb > 0) {
    const maxBytes = finalMaxKb * 1024
    const currentContentBytes = Buffer.byteLength(combinedContent, 'utf8')

    if (currentContentBytes > maxBytes) {
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 组合后文本总字节数(${currentContentBytes} B)超出配置上限，统一按 MAX_CONTENT_SIZE_KB (${finalMaxKb}KB = ${maxBytes} B) 进行 UTF-8 字符边界防乱码安全截断`
      )
      combinedContent = safeTruncateUtf8Bytes(combinedContent, maxBytes)
    }
  }

  // 提取 Omni 元数据与 Magika 分类
  const omniMetadata = anydocResult?.metadata || {}
  if (!magikaCategory) {
    magikaCategory = resolveOmniMagikaCategory(anydocResult)
  }

  contentResult = {
    content: combinedContent,
    metadata: {
      ...(existingBasicData.metadata || {}),
      ...(initialMetadata || {}),
      ...omniMetadata
    }
  }
  if (anydocResult?.perception) {
    const p = anydocResult.perception
    // 复用单一事实源清理从历史快照继承的感知分析产物，防止重新分析时旧标签回流
    stripAnalysisFieldsInPlace(contentResult.metadata)
    if (p.binary_info) contentResult.metadata.binary_info = p.binary_info
    if (p.author) contentResult.metadata.author = p.author
    // 敏感内容字段仅在 perception_nsfw 启用时落库：插件关闭时下游既不检测也不沿用旧结论，
    // 否则「关插件」会退化成「继续沿用历史误标结论」。未完备留空时同样主动清除旧 content_rating。
    if (capabilities.nsfwEffectivelyEnabled) {
      if (p.content_rating) {
        contentResult.metadata.content_rating = p.content_rating
      } else {
        delete contentResult.metadata.content_rating
      }
      if (Array.isArray(p.nsfw_tags)) contentResult.metadata.nsfw_tags = p.nsfw_tags
      if (Array.isArray(p.nsfw_text_tags)) contentResult.metadata.nsfw_text_tags = p.nsfw_text_tags
      if (p.nsfw_perception) contentResult.metadata.nsfw_perception = p.nsfw_perception
      if (Array.isArray(p.sensitive_types))
        contentResult.metadata.sensitive_types = p.sensitive_types
      if (p.security_level) contentResult.metadata.security_level = p.security_level
      if (p.nsfw_completeness !== undefined) {
        contentResult.metadata.nsfw_completeness = p.nsfw_completeness
      }
    } else {
      delete contentResult.metadata.content_rating
      delete contentResult.metadata.nsfw_tags
      delete contentResult.metadata.nsfw_text_tags
      delete contentResult.metadata.nsfw_perception
      delete contentResult.metadata.sensitive_types
      contentResult.metadata.nsfw_completeness = 'disabled'
    }
    if (p.has_audio_stream !== undefined) {
      contentResult.metadata.has_audio_stream = p.has_audio_stream
    }
    if (p.audio_total_duration_sec !== undefined) {
      contentResult.metadata.audio_total_duration_sec = p.audio_total_duration_sec
    }
    if (p.audio_analyzed_duration_sec !== undefined) {
      contentResult.metadata.audio_analyzed_duration_sec = p.audio_analyzed_duration_sec
    }
    if (p.audio_truncated !== undefined) {
      contentResult.metadata.audio_truncated = p.audio_truncated
    }
    if (p.face_perception) contentResult.metadata.face_perception = p.face_perception
    if (p.winning_hypothesis) contentResult.metadata.winning_hypothesis = p.winning_hypothesis
    if (p.smart_name) contentResult.metadata.smart_name = p.smart_name
    if (p.video_analysis_duration_sec !== undefined) {
      contentResult.metadata.video_analysis_duration_sec = p.video_analysis_duration_sec
    }
    if (p.video_truncated !== undefined) {
      contentResult.metadata.video_truncated = p.video_truncated
    }
  }

  logger.debug(
    LogCategory.ANALYSIS_QUEUE,
    `[FileProcessor] 阶段2内容与元数据提取完成: file=${item.name} combinedContentLen=${combinedContent.length} (metadataKeys=${Object.keys(contentResult.metadata || {}).length})`
  )

  // Omni 原生代表帧封面直出 (Ticket 05)：当存在 cover_webp_base64 时，直接原子落盘至全局 CAS 目录并作为权威封面
  if (anydocResult?.perception?.cover_webp_base64 && fileFingerprint) {
    try {
      const webpPath = await thumbnailService.ensureThumbnailPathForFingerprint(fileFingerprint)
      const buf = Buffer.from(anydocResult.perception.cover_webp_base64, 'base64')
      await fs.promises.writeFile(webpPath, buf)
      thumbnailRelativePath = webpPath
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] Omni 原生代表帧封面已落盘至全局 CAS: ${thumbnailRelativePath}`
      )
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[FileProcessor] Omni 代表帧封面落盘失败:', err)
    }
  }

  // 处理缩略图路径 (若无 Omni 直出封面则走兜底)
  if (!thumbnailRelativePath) {
    if (thumbPath) {
      thumbnailRelativePath = thumbPath
    } else if (
      generatedThumbnailOutPath &&
      rootWorkspaceDir &&
      (await fs.promises
        .access(generatedThumbnailOutPath)
        .then(() => true)
        .catch(() => false))
    ) {
      thumbnailRelativePath = path.relative(rootWorkspaceDir.path, generatedThumbnailOutPath)
    }
  }

  // 封面降级：当无 markitdownserver 封面时正确降级为 anydoc 最大图片（根据 width * height 选出尺寸最大者）
  if (!thumbnailRelativePath && rootWorkspaceDir) {
    thumbnailRelativePath = await resolveAnydocFallbackCover({
      assets: anydocResult?.assets,
      filePath,
      rootWorkspacePath: rootWorkspaceDir.path
    })
  }

  // 缩略图/封面图反送 Omni 视觉感知补全：
  // 针对非标准图片/非视频的 3D/CAD/BIM/游戏动效/平面设计/字体等视觉资产，当主文件原生感知未产出视觉标签
  // 且本地缩略图（前端渲染补图、Sharp 矢量图或 Omni 提图）已落盘时，将缩略图反送 Omni 补齐 visual_tags /
  // fused_tags / OCR / 5W 视觉命名与描述 / 视觉向量，使 simple 与 full 模式均形成视觉分析闭环。
  const resolvedThumbAbsPath = resolveThumbnailAbsolutePath(
    rootWorkspaceDir?.path,
    thumbnailRelativePath
  )
  const thumbEnriched = await enrichPerceptionFromThumbnailIfNeeded({
    filePath,
    itemName: item.name,
    isImage,
    isVideo,
    resolvedThumbAbsPath,
    anydocResult,
    contentResult,
    language,
    enableImageOcr: effectiveParams.enableImageOcr,
    ocrModelSize: effectiveParams.ocrModelSize,
    nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled,
    faceEffectivelyEnabled: capabilities.faceEffectivelyEnabled,
    skip5wSynthesis: shouldSkip5wSynthesis({
      analysisMode: effectiveParams.analysisMode,
      aiServiceMode: ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE'),
      hasInstalledEngines: engineBridgeService?.hasInstalledEngines,
      isCrashHealExhausted: Boolean(engineBridgeService?.isCrashHealExhaustedAndOffline?.())
    }),
    signal
  })
  anydocResult = thumbEnriched.anydocResult
  contentResult = thumbEnriched.contentResult

  timer.end('markitdownServerExtraction')
  // 记录标准 contentExtraction 阶段耗时 (取 Omni 并行最大耗时或实际耗时)
  timer.record('contentExtraction', markitdownBenchmark?.totalMs || anydocDurationMs)

  const stats = currentStats || (await fs.promises.stat(filePath))

  const effectiveMimeType = magikaCategory?.mime_type || getMimeType(enhancedFileType)

  // 运行 CPU 阶段预计算特征流水线 (PreflightFeaturePipeline, ADR 0030)
  // 异步版先批量回源受控候选，避免同步算子查不到未落镜像的词而铸出 `_ext.*`
  const preflightContext = await executeProPreflightAsync(
    {
      filePath,
      fileName: item.name,
      fileSize: stats.size,
      fileCategory: enhancedFileType,
      mimeType: effectiveMimeType,
      contentPreview: contentResult.content ? contentResult.content.slice(0, 1000) : undefined,
      metadata: contentResult.metadata,
      stats,
      omniPerception: anydocResult?.perception,
      // perception_nsfw 未启用时，预检必须整段跳过敏感内容判定（含 AC 字典树文本兜底）
      nsfwPerceptionEnabled: capabilities.nsfwEffectivelyEnabled
    },
    { signal }
  )

  // 优先采用 Omni 原生多模态感知 / 级联仲裁给出的建议智能命名与内容描述 (Issue #631)
  const omniSmartName =
    anydocResult?.perception?.smart_name || preflightContext.flattenedMetadata?.smart_name
  const omniDescription =
    anydocResult?.perception?.content_description ||
    preflightContext.flattenedMetadata?.one_sentence_desc ||
    preflightContext.flattenedMetadata?.description
  // CPU 阶段核心名是否来自 Omni 5W SlotEngine 造句：
  // - 命中 → smart_name_source='machine'
  // - 未命中（enhancedSmartName 仅为清洗后的原始文件名）→ NULL（占位/原名，无核心名来源）
  // quick_name/full 模式下，后续 AI 阶段会以 'ai' 覆盖此值；simple 模式下此即终态。
  const cpuNameIsMachine = !!(omniSmartName && omniSmartName.trim().length > 0)
  if (omniSmartName && omniSmartName.trim().length > 0) {
    enhancedSmartName = ensureSmartNameExtension(
      omniSmartName,
      effectiveExt || enhancedFileType,
      item.name || path.basename(filePath)
    )
  }

  // 平铺注入 metadata（更新 contentResult.metadata 与 fileInfo.metadata，供后续所有模式使用）
  contentResult.metadata = preflightContext.flattenedMetadata
  if (anydocResult?.perception?.binary_info && !contentResult.metadata.binary_info) {
    contentResult.metadata.binary_info = anydocResult.perception.binary_info
  }
  if (anydocResult?.perception?.author && !contentResult.metadata.author) {
    contentResult.metadata.author = anydocResult.perception.author
  }
  if (anydocResult?.perception?.video_analysis_duration_sec !== undefined) {
    contentResult.metadata.video_analysis_duration_sec =
      anydocResult.perception.video_analysis_duration_sec
  }
  if (anydocResult?.perception?.video_truncated !== undefined) {
    contentResult.metadata.video_truncated = anydocResult.perception.video_truncated
  }
  if (anydocResult?.perception?.has_audio_stream !== undefined) {
    contentResult.metadata.has_audio_stream = anydocResult.perception.has_audio_stream
  }
  if (anydocResult?.perception?.audio_truncated !== undefined) {
    contentResult.metadata.audio_truncated = anydocResult.perception.audio_truncated
  }
  if (!capabilities.nsfwEffectivelyEnabled) {
    delete contentResult.metadata.content_rating
    delete contentResult.metadata.nsfw_tags
    delete contentResult.metadata.nsfw_text_tags
    delete contentResult.metadata.nsfw_perception
    delete contentResult.metadata.sensitive_types
    contentResult.metadata.nsfw_completeness = 'disabled'
  } else if (anydocResult?.perception?.nsfw_completeness !== undefined) {
    contentResult.metadata.nsfw_completeness = anydocResult.perception.nsfw_completeness
  }

  if (!fileFingerprint || fileFingerprint.startsWith('temp_')) {
    fileFingerprint = await calculateFileFingerprint(filePath)
  }

  // Ticket 04: Omni 内部就地持久化状态机三态判定与落库 (委托给 persistOmniVectors)
  const vectorSaved = anydocResult?.perception?.vector_saved
  const denseEmbedding =
    (contentResult.metadata?.embedding_dense as number[] | undefined) ||
    (contentResult.metadata?.embeddingDense as number[] | undefined) ||
    anydocResult?.perception?.embedding_dense
  const videoChunks = anydocResult?.perception?.video_chunks
  // 主向量编码器出处：仅取 perceive 响应原值，缺失即由 persistOmniVectors 跳过回传并 warn
  const denseEmbeddingEncoderId = anydocResult?.perception?.embedding_encoder_id
  // 生效采样间隔必须取引擎回传值（抽帧间隔已不由用户配置）；缺失时退回 1.0
  const effectiveInterval = anydocResult?.perception?.video_sampling_interval_seconds ?? 1.0

  const hasTextBody = Boolean(
    (typeof contentResult.content === 'string' && contentResult.content.trim().length > 0) ||
    (typeof (contentResult as any).ocr === 'string' &&
      (contentResult as any).ocr.trim().length > 0) ||
    (typeof (contentResult as any).asr === 'string' &&
      (contentResult as any).asr.trim().length > 0) ||
    anydocResult?.perception?.text_tags?.length
  )

  await persistOmniVectors({
    vectorSaved,
    fileFingerprint,
    denseEmbedding,
    denseEmbeddingEncoderId,
    hasTextBody,
    videoChunks,
    databaseService,
    samplingIntervalSeconds: effectiveInterval,
    skipVideoChunkMetaInsert: seg0ChunksReplaced
  })

  // ADR-0054：本地 SQLite 零向量原则，写入 zvec 后立即从 metadata 剥离向量字段，杜绝污染 file_contents.exif
  if (contentResult.metadata && typeof contentResult.metadata === 'object') {
    delete (contentResult.metadata as Record<string, any>).embedding_dense
    delete (contentResult.metadata as Record<string, any>).embeddingDense
    delete (contentResult.metadata as Record<string, any>).embedding_wemm
    delete (contentResult.metadata as Record<string, any>).embeddingWemm
  }

  const fileInfo: FileInfoInput = {
    path: filePath,
    name: enhancedSmartName,
    type: enhancedFileType,
    size:
      contentResult.metadata?.fileSize !== undefined && contentResult.metadata?.fileSize > 0
        ? contentResult.metadata.fileSize
        : item.size || 0,
    content: contentResult.content,
    metadata: contentResult.metadata
  }

  logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 并行提取阶段处理完成: ${item.name}`, {
    hasContent: !!contentResult.content && contentResult.content.length > 0,
    contentLength: contentResult.content?.length || 0,
    fileSize: fileInfo.size,
    mimeType: contentResult.metadata?.mimeType
  })

  const resolvedAuthor = anydocResult?.perception?.author || contentResult.metadata?.author || null

  void directoryContext
  const artifact: Stage2Artifact = Object.freeze({
    fileFingerprint,
    anydocResult,
    magikaCategory,
    magikaGroup,
    enhancedFileType,
    enhancedSmartName,
    effectiveExt,
    isImage,
    isAudioOrVideo,
    isVideo,
    canSkipContentExtraction,
    contentResult,
    thumbnailRelativePath,
    stage1Benchmark,
    markitdownBenchmark: markitdownBenchmark ?? {},
    stats,
    preflightContext,
    omniDescription,
    cpuNameIsMachine,
    fileInfo,
    resolvedAuthor,
    seg0ChunksReplaced
  })

  return { kind: 'continue', artifact }
}
