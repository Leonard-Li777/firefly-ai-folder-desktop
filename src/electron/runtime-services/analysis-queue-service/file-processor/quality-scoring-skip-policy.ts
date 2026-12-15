import path from 'node:path'
import type { MagikaFileCategory as MagikaCategory } from '@firefly/types'
import { cleanContentForAI } from '@firefly/core-engine'

/**
 * 明确不可进行内容质量评分的快捷方式/系统二进制扩展名（小写）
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
  '.bin',
  '.dat',
  '.so',
  '.dylib',
  '.cab',
  '.deb',
  '.rpm'
])

/**
 * 明确不可进行内容质量评分的 Magika group（小写）
 */
export const NON_SCORABLE_MAGIKA_GROUPS = new Set<string>([
  'executable',
  'archive',
  'inode',
  'font'
])

const BINARY_NUL_PLACEHOLDER_PREFIX = '[Binary File] NUL byte detected'

export interface QualityScoringSkipInput {
  filePath: string
  magikaCategory: MagikaCategory | null | undefined
  extractedContent: string | null | undefined
  /** isImage || isVideo || isAudio */
  isMedia: boolean
}

export interface QualityScoringSkipDecision {
  skip: boolean
  reason?: string
}

function isBinaryNulPlaceholder(content: string): boolean {
  return content.trimStart().startsWith(BINARY_NUL_PLACEHOLDER_PREFIX)
}

/**
 * 基于媒体护栏、显式二进制扩展名与 Magika 感知结果的组合安全谓词：
 * 判定当前文件是否应安全跳过 Stage 3 AI 质量评分。
 *
 * 规则按顺序短路，严格保守：
 * 1. 护栏 1（媒体保护）：isMedia === true 必不跳过（需产出 multimodalContent / lrc 及保持 GPS 找补门控）；
 * 2. 护栏 2（显式快捷方式/系统二进制扩展名）：命中 NON_SCORABLE_BINARY_EXTS 直接跳过；
 * 3. 规则 3（明确不可评分的 Magika group）：命中 executable / archive / inode / font 直接跳过；
 * 4. 规则 4（unknown / application 组合兜底）：显式 is_text === false 且无实质可读正文（含拦截 NUL 占位符与控制字符噪声）时跳过；
 * 5. 其余情况一律不跳过。
 */
export function shouldSkipQualityScoring(
  params: QualityScoringSkipInput
): QualityScoringSkipDecision {
  const { filePath, magikaCategory, extractedContent, isMedia } = params

  // 护栏 1：媒体类文件（图片/视频/音频）严禁跳过
  if (isMedia === true) {
    return { skip: false }
  }

  // 护栏 2：显式快捷方式与系统二进制扩展名
  const ext = path.extname(filePath || '').toLowerCase()
  if (ext && NON_SCORABLE_BINARY_EXTS.has(ext)) {
    return { skip: true, reason: `ext:${ext}` }
  }

  // 规则 3：明确不可评分的 Magika group
  const group = (magikaCategory?.group || '').toLowerCase()
  if (group && NON_SCORABLE_MAGIKA_GROUPS.has(group)) {
    return { skip: true, reason: `magika_group:${group}` }
  }

  // 规则 4：unknown / application 组合兜底（显式非文本 + 无实质可读正文）
  if ((group === 'unknown' || group === 'application') && magikaCategory?.is_text === false) {
    const hasNoReadableContent =
      !extractedContent ||
      isBinaryNulPlaceholder(extractedContent) ||
      cleanContentForAI(extractedContent).length === 0

    if (hasNoReadableContent) {
      const label = (magikaCategory.label || 'unknown').toLowerCase()
      return { skip: true, reason: `magika_binary_no_content:${group}:${label}` }
    }
  }

  return { skip: false }
}
