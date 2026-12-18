import path from 'node:path'
import type { MagikaFileCategory as MagikaCategory } from '@firefly/types'
import { cleanContentForAI } from '@firefly/core-engine'

/**
 * 明确不可进行内容质量评分的快捷方式/系统二进制扩展名（小写）。
 * `.dat` / `.bin` 属于通用容器扩展名，移出无条件集合，交由规则 4 结合 `is_text === false`
 * 与无实质正文判定，防止误杀文本型 `.dat` 日志。
 */
export const NON_SCORABLE_BINARY_EXTS = new Set<string>([
  '.lnk',
  '.url',
  '.exe',
  '.dll',
  '.sys',
  '.msi',
  '.iso',
  '.dmg',
  '.pkg',
  '.so',
  '.dylib',
  '.cab',
  '.deb',
  '.rpm'
])

/**
 * 明确不可进行内容质量评分的 Magika group（小写）。
 * `archive` 单独在规则 3 中结合 `!hasMeaningfulContent(extractedContent)` 判定，
 * 防止被 Magika 误标为 `archive` 但已提取正文的 `.docx`/`.epub` 等容器文档被误杀。
 */
export const NON_SCORABLE_MAGIKA_GROUPS = new Set<string>(['executable', 'inode', 'font'])

/**
 * 提取链路对含 NUL 字节的二进制文件产出的占位符前缀（单一事实源，与落库判定共享）。
 */
export const BINARY_NUL_PLACEHOLDER_PREFIX = '[Binary File] NUL byte detected'

export interface QualityScoringSkipInput {
  filePath: string
  magikaCategory: MagikaCategory | null | undefined
  extractedContent: string | null | undefined
  /** isImage || isVideo || isAudio */
  isMedia: boolean
  /** 非媒体但已通过前端渲染补图具备缩略图（如 3D/CAD/IDML/Lottie 等），允许走视觉评分 */
  hasRendererThumbnail?: boolean
}

export interface QualityScoringSkipDecision {
  skip: boolean
  reason?: string
}

/**
 * 判断文本是否为提取器产出的二进制 NUL 占位符（单一事实源谓词，供跳过策略与落库共用）。
 * 剔除前导控制字符、零宽字符与空白后做前缀匹配，既防前导噪声绕过，又避免正常文档正文提及该词串被误杀。
 */
export function isBinaryNulPlaceholder(content: string | null | undefined): boolean {
  if (!content) return false
  return content
    .replace(/^[\x00-\x1F\u200b-\u200d\ufeff\s]+/, '')
    .startsWith(BINARY_NUL_PLACEHOLDER_PREFIX)
}

/**
 * 判断提取出的文本是否包含实质可读正文：
 * 复用 `core-engine` `cleanContentForAI` 清洗控制字符/零宽字符，并拦截二进制 NUL 占位符；
 * 兼容 `<10` 字极短真实笔记防误杀。
 */
export function hasMeaningfulContent(extractedContent: string | null | undefined): boolean {
  if (!extractedContent) return false
  if (isBinaryNulPlaceholder(extractedContent)) return false
  return cleanContentForAI(extractedContent).length > 0
}

/**
 * 基于媒体护栏、显式二进制扩展名与 Magika 感知结果的组合安全谓词：
 * 判定当前文件是否应安全跳过 Stage 3 AI 质量评分。
 *
 * 规则按顺序短路，严格保守：
 * 1. 护栏 1（媒体保护）：isMedia === true 必不跳过（需产出 multimodalContent / lrc）；
 * 2. 护栏 2（显式快捷方式/系统二进制扩展名）：命中 NON_SCORABLE_BINARY_EXTS 直接跳过；
 * 3. 规则 3（明确不可评分的 Magika group）：命中 executable / inode / font 直接跳过；
 *    命中 archive 时仅在无实质可读正文（!hasMeaningfulContent）时跳过；
 * 4. 规则 4（unknown / application 组合兜底）：显式 is_text === false 且无实质可读正文时跳过；
 * 5. 其余情况一律不跳过。
 */
export function shouldSkipQualityScoring(
  params: QualityScoringSkipInput
): QualityScoringSkipDecision {
  const { filePath, magikaCategory, extractedContent, isMedia } = params

  // 护栏 1：媒体类文件（图片/视频/音频）或已补齐前端渲染缩略图的 3D/CAD/矢量等文件严禁跳过
  if (isMedia === true || params.hasRendererThumbnail === true) {
    return { skip: false }
  }

  // 护栏 2：显式快捷方式与系统二进制扩展名
  const ext = path.extname(filePath || '').toLowerCase()
  if (ext && NON_SCORABLE_BINARY_EXTS.has(ext)) {
    return { skip: true, reason: `ext:${ext}` }
  }

  // 规则 3：明确不可评分的 Magika group（archive 需额外校验无实质可读正文，防误杀容器文档）
  const group = (magikaCategory?.group || '').toLowerCase()
  if (group && NON_SCORABLE_MAGIKA_GROUPS.has(group)) {
    return { skip: true, reason: `magika_group:${group}` }
  }
  if (group === 'archive' && !hasMeaningfulContent(extractedContent)) {
    return { skip: true, reason: 'magika_group:archive' }
  }

  // 规则 4：unknown / application 组合兜底（显式非文本 + 无实质可读正文）
  if (
    (group === 'unknown' || group === 'application') &&
    magikaCategory?.is_text === false &&
    !hasMeaningfulContent(extractedContent)
  ) {
    const label = (magikaCategory.label || 'unknown').toLowerCase()
    return { skip: true, reason: `magika_binary_no_content:${group}:${label}` }
  }

  return { skip: false }
}
