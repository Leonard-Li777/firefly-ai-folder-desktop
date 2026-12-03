/**
 * Ticket 11 / ADR-0081：存量旧模板机器生成结果特征检测与惰性重算判定
 *
 * 契约约束：
 * 1. 仅对 `smart_name_source === 'machine'` 且命中历史八股/伪英语/硬编码占位特征的记录触发惰性重算；
 * 2. 严格豁免 `smart_name_source === 'user'`（用户手工命名）与 `smart_name_source === 'ai'`（LLM 高级引擎命名）；
 * 3. 重算回写时保持 `smart_name_source = 'machine'`，绝不篡改来源属性。
 */

export interface LegacyRecomputeCandidate {
  smart_name?: string | null
  smart_name_source?: string | null
  description?: string | null
}

/**
 * 历史退役模板与跨语占位词特征（命中任意一条即表明属于 ADR-0081 之前的旧版机器合成产物）
 */
const LEGACY_TEMPLATE_PATTERNS: readonly RegExp[] = [
  /业务要点/,
  /层次鲜明/,
  /层次分明/,
  /结构完整/,
  /整体排版清晰/,
  /画面细节清晰/,
  /清晰记录了核心要点/,
  /围绕.{1,30}开展.{1,30}的动态场景/,
  /系统整理了相关主题内容/,
  /的画面材料/,
  /\bThe system processed\b/i,
  /\brealistic image presenting\b/i,
  /\bwith realistic aesthetics\b/i,
  /을\(를\)/
]

/**
 * 判断文本是否包含 ADR-0081 之前的旧版八股模板或硬编码占位特征
 */
export function hasLegacyTemplateSignature(text: string | null | undefined): boolean {
  if (!text || !text.trim()) return false
  return LEGACY_TEMPLATE_PATTERNS.some((re) => re.test(text))
}

/**
 * 判断某条文件分析结果在打开详情面板时是否应触发惰性重算。
 *
 * 严格遵循：
 * - 仅 `smart_name_source === 'machine'` 允许惰性重算；
 * - `smart_name_source === 'user'` 或 `'ai'` 或 `null` 一律豁免（返回 `false`）。
 */
export function shouldLazyRecomputeLegacyMachineResult(
  record: LegacyRecomputeCandidate | null | undefined
): boolean {
  if (!record) return false
  if (record.smart_name_source !== 'machine') {
    return false
  }
  return (
    hasLegacyTemplateSignature(record.description) ||
    hasLegacyTemplateSignature(record.smart_name)
  )
}
