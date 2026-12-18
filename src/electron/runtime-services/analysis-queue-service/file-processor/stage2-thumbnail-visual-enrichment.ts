import fs from 'node:fs'
import path from 'node:path'
import { LogCategory, logger } from '@firefly/shared'
import { anydocService, type AnydocResult } from '../../system/anydoc-service'
import type {
  OmniPerceptionOptions,
  OmniPerceptionResponse,
  OmniTagChainItem
} from '../../system/omni-service/types'
import { isThumbnailVisualAnalysisCapable } from '../../filesystem/renderer-thumbnail-extensions'
import { processReaper } from '../../../main/process-reaper'

export interface ThumbnailVisualEnrichmentPredicateInput {
  filePath: string
  isImage: boolean
  isVideo: boolean
  resolvedThumbAbsPath?: string
  anydocResult?: AnydocResult | null
}

/**
 * 判断 Stage 2 是否需要将已生成的缩略图/封面图反送至 Omni `/api/perceive` 补做视觉感知（视觉标签/OCR/5W 描述/视觉向量）。
 * 适用范围：非标准图片/非视频的 3D/CAD/BIM/游戏动效/平面设计/字体等视觉资产，
 * 当主文件原生感知未产出 `visual_tags` 且本地缩略图文件已就绪时触发。
 */
export function shouldEnrichPerceptionFromThumbnail(
  input: ThumbnailVisualEnrichmentPredicateInput
): boolean {
  if (input.isImage || input.isVideo) return false
  if (!input.resolvedThumbAbsPath || !input.resolvedThumbAbsPath.trim()) return false
  if (!isThumbnailVisualAnalysisCapable(input.filePath)) return false
  const primaryVisualTags = input.anydocResult?.perception?.visual_tags
  if (Array.isArray(primaryVisualTags) && primaryVisualTags.length > 0) {
    return false
  }
  return true
}

function mergeTagChainItems(
  primary?: OmniTagChainItem[],
  secondary?: OmniTagChainItem[]
): OmniTagChainItem[] | undefined {
  const first = Array.isArray(primary) ? primary : []
  const second = Array.isArray(secondary) ? secondary : []
  if (first.length === 0 && second.length === 0) return undefined
  if (first.length === 0) return [...second]
  if (second.length === 0) return [...first]
  const seen = new Set(first.map(t => `${t.tag}|${t.tag_code ?? ''}`))
  const merged = [...first]
  for (const item of second) {
    const key = `${item.tag}|${item.tag_code ?? ''}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
}

export interface MergeThumbnailPerceptionInput {
  anydocResult: AnydocResult
  thumbResult: AnydocResult
  contentResult: { content: string; metadata: Record<string, any> }
  nsfwEffectivelyEnabled: boolean
}

export interface MergeThumbnailPerceptionOutput {
  anydocResult: AnydocResult
  contentResult: { content: string; metadata: Record<string, any> }
  enriched: boolean
}

/**
 * 将缩略图/封面图的 Omni 视觉感知结果无损合并回主文件的 Stage 2 产物。
 * 保留主文件的物理身份、元数据（EXIF/binary_info/author）、正文、fact_tags/text_tags，
 * 仅补齐视觉标签、融合标签、封面 OCR、NSFW/人脸/画质特征、视觉 5W 智能名与描述以及缺失的主向量。
 */
export function mergeThumbnailPerceptionResult(
  input: MergeThumbnailPerceptionInput
): MergeThumbnailPerceptionOutput {
  const { anydocResult, thumbResult, contentResult, nsfwEffectivelyEnabled } = input
  const thumbPerception = thumbResult?.perception
  const thumbOcr = (thumbResult?.ocrText || thumbPerception?.ocr_text || '').trim()

  const hasVisualTags =
    Array.isArray(thumbPerception?.visual_tags) && thumbPerception.visual_tags.length > 0
  const hasFusedTags =
    Array.isArray(thumbPerception?.fused_tags) && thumbPerception.fused_tags.length > 0
  const hasOcr = thumbOcr.length > 0
  const hasSmartName = Boolean(thumbPerception?.smart_name?.trim())
  const hasDescription = Boolean(thumbPerception?.content_description?.trim())
  const hasEmbedding =
    Array.isArray(thumbPerception?.embedding_dense) && thumbPerception.embedding_dense.length > 0

  if (!thumbPerception && !hasOcr) {
    return { anydocResult, contentResult, enriched: false }
  }

  const basePerception: OmniPerceptionResponse = anydocResult.perception
    ? { ...anydocResult.perception }
    : {
        file_path: thumbPerception?.file_path || '',
        mime_type: thumbPerception?.mime_type || 'application/octet-stream',
        file_size: thumbPerception?.file_size || 0,
        markdown_content: anydocResult.content || '',
        metadata: anydocResult.metadata || {},
        visual_tags: [],
        audio_events: []
      }

  const mergedMetadata: Record<string, any> = { ...(contentResult.metadata || {}) }
  let mergedContent = contentResult.content || ''
  let mergedOcrText = anydocResult.ocrText

  if (thumbPerception) {
    if (hasVisualTags) {
      basePerception.visual_tags = [...thumbPerception.visual_tags]
    }
    const mergedFused = mergeTagChainItems(basePerception.fused_tags, thumbPerception.fused_tags)
    if (mergedFused) {
      basePerception.fused_tags = mergedFused
    }
    if (Array.isArray(thumbPerception.clip_tags) && thumbPerception.clip_tags.length > 0) {
      basePerception.clip_tags = [...thumbPerception.clip_tags]
    }
    if (
      Array.isArray(thumbPerception.morphology_tags) &&
      thumbPerception.morphology_tags.length > 0
    ) {
      basePerception.morphology_tags = [...thumbPerception.morphology_tags]
    }
    if (
      Array.isArray(thumbPerception.clip_high_confidence_tags) &&
      thumbPerception.clip_high_confidence_tags.length > 0
    ) {
      basePerception.clip_high_confidence_tags = [...thumbPerception.clip_high_confidence_tags]
    }
    if (
      Array.isArray(thumbPerception.morphology_high_confidence_tags) &&
      thumbPerception.morphology_high_confidence_tags.length > 0
    ) {
      basePerception.morphology_high_confidence_tags = [
        ...thumbPerception.morphology_high_confidence_tags
      ]
    }
    const mergedDimTags = mergeTagChainItems(
      basePerception.activated_dimension_tags,
      thumbPerception.activated_dimension_tags
    )
    if (mergedDimTags) {
      basePerception.activated_dimension_tags = mergedDimTags
    }

    if (thumbPerception.has_text !== undefined) basePerception.has_text = thumbPerception.has_text
    if (thumbPerception.has_watermark !== undefined) {
      basePerception.has_watermark = thumbPerception.has_watermark
    }
    if (thumbPerception.watermark_level !== undefined) {
      basePerception.watermark_level = thumbPerception.watermark_level
    }
    if (thumbPerception.watermark_status !== undefined) {
      basePerception.watermark_status = thumbPerception.watermark_status
    }
    if (thumbPerception.has_mosaic !== undefined) {
      basePerception.has_mosaic = thumbPerception.has_mosaic
    }
    if (thumbPerception.mosaic_level !== undefined) {
      basePerception.mosaic_level = thumbPerception.mosaic_level
    }
    if (thumbPerception.mosaic_status !== undefined) {
      basePerception.mosaic_status = thumbPerception.mosaic_status
    }
    if (thumbPerception.aesthetic_score !== undefined) {
      basePerception.aesthetic_score = thumbPerception.aesthetic_score
    }
    if (thumbPerception.photo_type !== undefined) {
      basePerception.photo_type = thumbPerception.photo_type
    }
    if (Array.isArray(thumbPerception.quality_issues)) {
      basePerception.quality_issues = [...thumbPerception.quality_issues]
    }
    if (thumbPerception.face_perception) {
      basePerception.face_perception = thumbPerception.face_perception
      mergedMetadata.face_perception = thumbPerception.face_perception
    }

    if (nsfwEffectivelyEnabled) {
      if (thumbPerception.content_rating) {
        basePerception.content_rating = thumbPerception.content_rating
        mergedMetadata.content_rating = thumbPerception.content_rating
      }
      if (Array.isArray(thumbPerception.nsfw_tags)) {
        basePerception.nsfw_tags = [...thumbPerception.nsfw_tags]
        mergedMetadata.nsfw_tags = [...thumbPerception.nsfw_tags]
      }
      if (Array.isArray(thumbPerception.nsfw_high_confidence_tags)) {
        basePerception.nsfw_high_confidence_tags = [...thumbPerception.nsfw_high_confidence_tags]
      }
      if (thumbPerception.nsfw_perception) {
        basePerception.nsfw_perception = thumbPerception.nsfw_perception
        mergedMetadata.nsfw_perception = thumbPerception.nsfw_perception
      }
      if (Array.isArray(thumbPerception.sensitive_types)) {
        basePerception.sensitive_types = [...thumbPerception.sensitive_types]
        mergedMetadata.sensitive_types = [...thumbPerception.sensitive_types]
      }
      if (thumbPerception.security_level && !basePerception.security_level) {
        basePerception.security_level = thumbPerception.security_level
        mergedMetadata.security_level = thumbPerception.security_level
      }
      if (thumbPerception.nsfw_completeness !== undefined) {
        basePerception.nsfw_completeness = thumbPerception.nsfw_completeness
        mergedMetadata.nsfw_completeness = thumbPerception.nsfw_completeness
      }
    }

    // 主文件原本无视觉标签时（如 3D/CAD/设计/字体），优先采用缩略图视觉感知产出的 5W 命名与描述，
    // 替代原始 STEP/IGES 语法乱码或无意义的文件名直译。
    if (hasSmartName && thumbPerception.smart_name) {
      basePerception.smart_name = thumbPerception.smart_name
      mergedMetadata.smart_name = thumbPerception.smart_name
    }
    if (hasDescription && thumbPerception.content_description) {
      basePerception.content_description = thumbPerception.content_description
      delete mergedMetadata.one_sentence_desc
      delete mergedMetadata.description
    }
    if (thumbPerception.winning_hypothesis) {
      basePerception.winning_hypothesis = thumbPerception.winning_hypothesis
      mergedMetadata.winning_hypothesis = thumbPerception.winning_hypothesis
    }
    if (Array.isArray(thumbPerception.candidate_hypotheses)) {
      basePerception.candidate_hypotheses = thumbPerception.candidate_hypotheses
    }

    // 若主文件未产出密集向量（如纯二进制 .blend/.glb/.3mf/.moc3/.ktx2/.ttf），继承封面视觉向量用于语义检索
    const primaryHasVector =
      basePerception.vector_saved === true ||
      (Array.isArray(basePerception.embedding_dense) && basePerception.embedding_dense.length > 0)
    if (!primaryHasVector && hasEmbedding && thumbPerception.embedding_dense) {
      basePerception.embedding_dense = thumbPerception.embedding_dense
      if (thumbPerception.embedding_encoder_id) {
        basePerception.embedding_encoder_id = thumbPerception.embedding_encoder_id
      }
    }
  }

  if (hasOcr) {
    if (!mergedOcrText || !mergedOcrText.trim()) {
      mergedOcrText = thumbOcr
    }
    if (!basePerception.ocr_text || !basePerception.ocr_text.trim()) {
      basePerception.ocr_text = thumbOcr
    }
    if (!mergedContent.trim()) {
      mergedContent = thumbOcr
    }
  }

  const enriched =
    hasVisualTags || hasFusedTags || hasOcr || hasSmartName || hasDescription || hasEmbedding

  return {
    anydocResult: {
      ...anydocResult,
      ocrText: mergedOcrText,
      perception: basePerception
    },
    contentResult: {
      content: mergedContent,
      metadata: mergedMetadata
    },
    enriched
  }
}

export interface EnrichPerceptionFromThumbnailParams {
  filePath: string
  itemName: string
  isImage: boolean
  isVideo: boolean
  resolvedThumbAbsPath?: string
  anydocResult: AnydocResult
  contentResult: { content: string; metadata: Record<string, any> }
  language: string
  enableImageOcr: boolean
  ocrModelSize: 'tiny' | 'small'
  nsfwEffectivelyEnabled: boolean
  faceEffectivelyEnabled: boolean
  skip5wSynthesis: boolean
  signal?: AbortSignal
  perceiveFn?: (filePath: string, options?: OmniPerceptionOptions) => Promise<AnydocResult>
}

/**
 * 若主文件为非标准图片/非视频的视觉设计/3D/CAD/字体资产，且已有本地缩略图但主感知无视觉标签，
 * 将缩略图反送 Omni `/api/perceive` 提取视觉标签、OCR、5W 描述与视觉向量并合并回 Stage 2 产物。
 * 任何缩略图感知异常均安全吞吐并降级，不阻断主文件分析。
 */
export async function enrichPerceptionFromThumbnailIfNeeded(
  params: EnrichPerceptionFromThumbnailParams
): Promise<MergeThumbnailPerceptionOutput> {
  const {
    filePath,
    itemName,
    isImage,
    isVideo,
    resolvedThumbAbsPath,
    anydocResult,
    contentResult,
    language,
    enableImageOcr,
    ocrModelSize,
    nsfwEffectivelyEnabled,
    faceEffectivelyEnabled,
    skip5wSynthesis,
    signal,
    perceiveFn
  } = params

  if (
    signal?.aborted ||
    processReaper.isQuittingState() ||
    !shouldEnrichPerceptionFromThumbnail({
      filePath,
      isImage,
      isVideo,
      resolvedThumbAbsPath,
      anydocResult
    })
  ) {
    return { anydocResult, contentResult, enriched: false }
  }

  const thumbPath = resolvedThumbAbsPath!
  if (!fs.existsSync(thumbPath)) {
    return { anydocResult, contentResult, enriched: false }
  }

  try {
    const perceive = perceiveFn ?? ((p, opts) => anydocService.perceive(p, opts))
    const thumbResult = await perceive(thumbPath, {
      language,
      enableAudioTranscript: false,
      videoAsrDurationSec: 0,
      audioAnalysisDuration: 0,
      enableImageOcr,
      ocrModelSize,
      enableVisualTags: true,
      enableVideoVisualAnalysis: false,
      enableNsfwPerception: nsfwEffectivelyEnabled,
      enableFacePerception: faceEffectivelyEnabled,
      enableTextAnalysis: false,
      generateThumbnail: false,
      // 不传 fileFingerprint，避免 Omni 内部就地写入覆盖主文件已有向量；
      // 主文件无向量时由 mergeThumbnailPerceptionResult 继承 embedding_dense 走 persistOmniVectors 统一落盘。
      skip5wSynthesis,
      signal
    })

    if (signal?.aborted || processReaper.isQuittingState()) {
      return { anydocResult, contentResult, enriched: false }
    }

    const merged = mergeThumbnailPerceptionResult({
      anydocResult,
      thumbResult,
      contentResult,
      nsfwEffectivelyEnabled
    })

    if (merged.enriched) {
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 缩略图反送 Omni 视觉感知补全完成: ${itemName} (thumb=${path.basename(thumbPath)}, visualTags=${merged.anydocResult.perception?.visual_tags?.length ?? 0}, fusedTags=${merged.anydocResult.perception?.fused_tags?.length ?? 0}, ocrLen=${merged.anydocResult.ocrText?.length ?? 0})`
      )
    }
    return merged
  } catch (err: any) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err
    }
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[FileProcessor] 缩略图反送 Omni 视觉感知失败（已降级不影响主流程）: ${itemName}`,
      err?.message || err
    )
    return { anydocResult, contentResult, enriched: false }
  }
}

/**
 * 判断非标准图片/非视频的视觉设计/3D/CAD/字体资产在 Stage 2 是否已产出有效视觉结果，
 * 用于驱动 `appliedCapabilities.visualTagsApplied`（阻止 `.fig/.sketch/.step/.blend` 等在 simple 模式下无限误报 `missing_visual_analysis`）。
 */
export function hasStage2ThumbnailVisualOutput(params: {
  filePath: string
  isImage: boolean
  isVideo: boolean
  hasThumbnail: boolean
  anydocResult?: AnydocResult | null
}): boolean {
  if (params.isImage || params.isVideo || !params.hasThumbnail) return false
  if (!isThumbnailVisualAnalysisCapable(params.filePath)) return false
  const p = params.anydocResult?.perception
  return Boolean(
    (Array.isArray(p?.visual_tags) && p.visual_tags.length > 0) ||
    (Array.isArray(p?.fused_tags) && p.fused_tags.length > 0) ||
    (typeof params.anydocResult?.ocrText === 'string' &&
      params.anydocResult.ocrText.trim().length > 0)
  )
}
