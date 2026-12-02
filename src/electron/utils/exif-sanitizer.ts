/**
 * 文件原生元数据（file_contents.exif）纯净化与分析感知状态（file_contents.meta.perception）隔离工具。
 *
 * 架构不变量：
 * 1. `file_contents.exif` 严格只存储 exiftool / 文件原生元数据（分辨率、音视频编码、时长、相机/文档/音频属性等），
 *    绝对禁止将 AI / Omni 感知分析产物（视觉标签、融合标签、NSFW 分级与敏感类别、打码/水印检测、语义向量等）写回 `exif`。
 * 2. 跨阶段（Stage 2 → GPU 阶段、视频后台切片聚合）需要持久化的感知状态统一存放于 `file_contents.meta.perception`。
 */

/** 绝对禁止写入 `file_contents.exif` 的 AI / Omni 分析产物键集合 */
export const ANALYSIS_RESULT_EXIF_KEYS: ReadonlySet<string> = new Set([
  // ADR-0054 零向量字段
  'embedding_dense',
  'embeddingDense',
  'embedding_wemm',
  'embeddingWemm',
  // 标签与视觉/融合感知产物
  'visual_tags',
  'visualTags',
  'fused_tags',
  'fusedTags',
  'text_tags',
  'textTags',
  'fact_tags',
  'factTags',
  'morphology_tags',
  'clip_tags',
  'ocr_forced_tag_names',
  'visual_tag_provenance',
  // NSFW / 内容分级 / 敏感审查产物
  'content_rating',
  'contentRating',
  'nsfw_tags',
  'nsfwTags',
  'nsfw_text_tags',
  'nsfwTextTags',
  'nsfw_perception',
  'nsfwPerception',
  'sensitive_types',
  'sensitiveTypes',
  'nsfw_completeness',
  'nsfwCompleteness',
  'security_level',
  'securityLevel',
  'is_all_ages',
  'isAllAges',
  // 视觉/音频/多模态检测与分析状态产物
  'has_mosaic',
  'mosaic_level',
  'mosaic_status',
  'has_watermark',
  'watermark_level',
  'watermark_status',
  'has_text',
  'aesthetic_score',
  'quality_score',
  'photo_type',
  'face_perception',
  'facePerception',
  'winning_hypothesis',
  'winningHypothesis',
  'candidate_hypotheses',
  'smart_name',
  'smartName',
  'content_description',
  'one_sentence_desc',
  'file_source',
  'workflow_state',
  'binary_info',
  'video_analysis_duration_sec',
  'video_truncated',
  'has_audio_stream',
  'audio_total_duration_sec',
  'audio_analyzed_duration_sec',
  'audio_truncated'
])

/** 需要持久化到 `file_contents.meta.perception` 以供 GPU 阶段与视频后台切片聚合消费的感知状态键 */
export const PERCEPTION_META_KEYS: readonly string[] = [
  'content_rating',
  'nsfw_tags',
  'nsfw_text_tags',
  'nsfw_perception',
  'sensitive_types',
  'nsfw_completeness',
  'security_level',
  'has_mosaic',
  'mosaic_level',
  'mosaic_status',
  'has_watermark',
  'watermark_level',
  'watermark_status',
  'has_text',
  'aesthetic_score',
  'photo_type',
  'face_perception',
  'winning_hypothesis',
  'smart_name',
  'binary_info',
  'author',
  'file_source',
  'workflow_state',
  'visual_tags',
  'fused_tags',
  'text_tags',
  'fact_tags',
  'visual_tag_provenance',
  'video_analysis_duration_sec',
  'video_truncated',
  'has_audio_stream',
  'audio_total_duration_sec',
  'audio_analyzed_duration_sec',
  'audio_truncated'
]

/**
 * 清洗并仅保留文件原生 / exiftool 元数据，彻底剔除所有 AI / Omni 分析产物字段。
 */
export function sanitizePureFileExif(
  metadata: Record<string, any> | null | undefined
): Record<string, any> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return null
  }
  const clean: Record<string, any> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (ANALYSIS_RESULT_EXIF_KEYS.has(key)) continue
    clean[key] = value
  }
  return clean
}

/**
 * 从 Stage 2 内存元数据中提取需要持久化到 `file_contents.meta.perception` 的分析感知状态快照。
 */
export function extractPerceptionSnapshot(
  metadata: Record<string, any> | null | undefined
): Record<string, any> {
  const snapshot: Record<string, any> = {}
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return snapshot
  }
  for (const key of PERCEPTION_META_KEYS) {
    const val = metadata[key]
    if (val !== undefined) {
      snapshot[key] = val
    }
  }
  return snapshot
}

/**
 * 安全解析 `file_contents.meta` JSON 字符串为普通对象。
 */
export function parseContentMetaObject(rawMeta: unknown): Record<string, any> {
  if (!rawMeta) return {}
  if (typeof rawMeta === 'string') {
    const trimmed = rawMeta.trim()
    if (!trimmed) return {}
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {}
    } catch {
      return {}
    }
  }
  if (typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    return { ...(rawMeta as Record<string, any>) }
  }
  return {}
}

/**
 * 从 `file_contents.meta` 读取 `perception` 感知状态对象。
 */
export function readPerceptionFromContentMeta(rawMeta: unknown): Record<string, any> {
  const meta = parseContentMetaObject(rawMeta)
  const p = meta.perception
  if (p && typeof p === 'object' && !Array.isArray(p)) {
    return { ...p }
  }
  return {}
}

/**
 * 将 `perception` 快照写入 `file_contents.meta.perception`，无损保留 `meta` 中的其他字段（如命名模板等）。
 * @param replace 为 true 时整块替换 `meta.perception`（重新分析时防旧字段残留）；为 false 时增量合并。
 */
export function mergePerceptionIntoContentMeta(
  rawMeta: unknown,
  perceptionData: Record<string, any>,
  replace = false
): string {
  const meta = parseContentMetaObject(rawMeta)
  const prev =
    !replace && meta.perception && typeof meta.perception === 'object' && !Array.isArray(meta.perception)
      ? meta.perception
      : {}
  meta.perception = {
    ...prev,
    ...perceptionData
  }
  return JSON.stringify(meta)
}
