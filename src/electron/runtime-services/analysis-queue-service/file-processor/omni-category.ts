import path from 'node:path'
import type { MagikaFileCategory as MagikaCategory } from '@firefly/types'
import type { AnydocResult } from '../../system/anydoc-service'

export type MagikaDetectionSource = 'magika_onnx' | 'magic_header' | 'extension_policy'

export interface PersistedMagikaFileGroup extends MagikaCategory {
  /** 探测来源（可选，兼容存量记录） */
  source?: MagikaDetectionSource
  /** 用户在 ExtensionReconciliationDialog 中明确选择“不更名”的扩展名列表（小写无点），跨重分析保留 */
  user_ignored_extensions?: string[]
}

const VALID_MAGIKA_SOURCES = new Set<MagikaDetectionSource>([
  'magika_onnx',
  'magic_header',
  'extension_policy'
])

function normalizeExtensionList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const normalized = item.trim().replace(/^\.+/, '').toLowerCase()
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

function parsePlainJsonObject(
  raw: string | null | undefined,
  side: 'existing' | 'incoming',
  onMalformed?: (side: 'existing' | 'incoming', err: unknown) => void
):
  | { kind: 'empty' }
  | { kind: 'non_json_string' }
  | { kind: 'malformed' }
  | { kind: 'non_object_json' }
  | { kind: 'object'; obj: Record<string, unknown> } {
  if (typeof raw !== 'string') return { kind: 'empty' }
  const trimmed = raw.trimStart()
  if (trimmed.length === 0) return { kind: 'empty' }
  if (!trimmed.startsWith('{')) return { kind: 'non_json_string' }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'non_object_json' }
    }
    return { kind: 'object', obj: parsed as Record<string, unknown> }
  } catch (err) {
    onMalformed?.(side, err)
    return { kind: 'malformed' }
  }
}

function hasValidMagikaFields(obj: Record<string, unknown>): boolean {
  const hasGroup = typeof obj.group === 'string' && obj.group.trim().length > 0
  const hasExtensions = normalizeExtensionList(obj.extensions).length > 0
  const hasScore = typeof obj.score === 'number' && Number.isFinite(obj.score)
  return hasGroup || hasExtensions || hasScore
}

/**
 * 从原始 file_group 字符串（纯字符串或 Magika JSON）中提取大类名称，供 SQL 参数归一。
 */
export function extractFileGroupCategoryName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const group = (parsed as Record<string, unknown>).group
        if (typeof group === 'string' && group.trim().length > 0) {
          return group.trim()
        }
      }
    } catch {
      return trimmed
    }
  }
  return trimmed
}

/**
 * 从 Omni 感知结果中归一化提取 Magika 文件分类（规避跨版本字段漂移）
 *
 * 背景（2026-10-14 定性）：Omni `/api/perceive` 的分类结果在不同版本挂在三个不同位置：
 *   1. `metadata.category`（早期约定，FileProcessor 历史唯一读取点）；
 *   2. `metadata.magika`（Rust omni-extract / omni-server 现行实际输出键名）；
 *   3. `perception.category` / `perception.magika`（感知根层直接平铺的形态）。
 *
 * 归一化规则：按 1 → 2 → 3 顺序取第一个可用值；字符串按 JSON 解析；
 * 命中对象须至少含 label / group / mime_type 之一，否则视为无效并继续回退。
 *
 * @param anydocResult anydocService.perceive 或 Worker /api/perceive 的返回结果
 * @returns 归一化后的 Magika 分类对象；无可用分类时返回 null
 */
export function resolveOmniMagikaCategory(
  anydocResult:
    | Pick<AnydocResult, 'metadata' | 'perception'>
    | Record<string, any>
    | null
    | undefined
): PersistedMagikaFileGroup | null {
  const metadata = anydocResult?.metadata as Record<string, any> | undefined
  const perception = anydocResult?.perception as Record<string, any> | undefined

  const rawCandidates: unknown[] = [
    metadata?.category,
    metadata?.magika,
    perception?.category,
    perception?.magika
  ]

  for (const raw of rawCandidates) {
    if (!raw) continue

    let parsed: unknown = raw
    if (typeof raw === 'string') {
      const trimmed = raw.trimStart()
      if (!trimmed.startsWith('{')) continue
      try {
        parsed = JSON.parse(raw)
      } catch {
        continue
      }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const cat = parsed as Partial<PersistedMagikaFileGroup> & Record<string, any>
    const hasSignal = Boolean(cat.label || cat.group || cat.mime_type || cat.mimeType)
    if (!hasSignal) continue

    const rawExtensions = cat.extensions ?? cat.extension
    const normalizedExtensions = Array.isArray(rawExtensions)
      ? normalizeExtensionList(rawExtensions)
      : typeof rawExtensions === 'string' && rawExtensions
        ? normalizeExtensionList([rawExtensions])
        : []

    const result: PersistedMagikaFileGroup = {
      description: typeof cat.description === 'string' ? cat.description : '',
      extensions: normalizedExtensions,
      group: typeof cat.group === 'string' ? cat.group : '',
      is_text: cat.is_text === true,
      label: typeof cat.label === 'string' ? cat.label : '',
      mime_type:
        typeof cat.mime_type === 'string'
          ? cat.mime_type
          : typeof cat.mimeType === 'string'
            ? cat.mimeType
            : '',
      score: typeof cat.score === 'number' && Number.isFinite(cat.score) ? cat.score : 0
    }

    if (
      typeof cat.source === 'string' &&
      VALID_MAGIKA_SOURCES.has(cat.source as MagikaDetectionSource)
    ) {
      result.source = cat.source as MagikaDetectionSource
    }

    const ignored = normalizeExtensionList(cat.user_ignored_extensions)
    if (ignored.length > 0) {
      result.user_ignored_extensions = ignored
    }

    return result
  }

  return null
}

/**
 * 对 Magika 分类执行低置信度防误杀清洗：
 * score < 0.8 时，以磁盘扩展名覆写 extensions，避免低置信度误报进入扩展名纠偏弹窗。
 */
export function sanitizeMagikaCategory<T extends MagikaCategory>(
  magikaCategory: T | null,
  filePath: string
): T | null {
  if (!magikaCategory || typeof magikaCategory === 'string') return magikaCategory

  const score = magikaCategory.score ?? 0
  if (score >= 0.8) return magikaCategory

  const diskExt = path.extname(filePath).toLowerCase().replace(/^\./, '')
  if (!diskExt) {
    return { ...magikaCategory, extensions: [] }
  }
  return { ...magikaCategory, extensions: [diskExt] }
}

/**
 * 覆写 files.file_group 前的纯合并函数：
 * 1. 仅对 trimStart().startsWith('{') 且解析为非数组普通对象的字符串做 JSON.parse；
 * 2. 若 incoming 无效（null / 空串 / 纯字符串 / 非对象 JSON / {} / 畸形 JSON），只要 existing 含合法
 *    Magika 字段（group / extensions / score 之一）或非空 user_ignored_extensions，原样保留 existingFileGroupRaw；
 * 3. 若 incoming 为含合法 Magika 字段的有效 JSON 对象且 existing 含非空 user_ignored_extensions，
 *    去重合并双侧 user_ignored_extensions 后返回新 JSON；否则直接返回 incomingFileGroupJson。
 */
export function mergePreservedUserIgnoredExtensions(
  incomingFileGroupJson: string | null,
  existingFileGroupRaw: string | null | undefined,
  onMalformed?: (side: 'existing' | 'incoming', err: unknown) => void
): string | null {
  const existingParsed = parsePlainJsonObject(existingFileGroupRaw, 'existing', onMalformed)
  const existingIgnored =
    existingParsed.kind === 'object'
      ? normalizeExtensionList(existingParsed.obj.user_ignored_extensions)
      : []
  const existingIsValid =
    existingParsed.kind === 'object' &&
    (hasValidMagikaFields(existingParsed.obj) || existingIgnored.length > 0)

  const incomingParsed = parsePlainJsonObject(incomingFileGroupJson, 'incoming', onMalformed)
  const incomingIsValid =
    incomingParsed.kind === 'object' && hasValidMagikaFields(incomingParsed.obj)

  if (!incomingIsValid) {
    if (existingIsValid && typeof existingFileGroupRaw === 'string') {
      return existingFileGroupRaw
    }
    return incomingFileGroupJson && incomingFileGroupJson.trim() !== ''
      ? incomingFileGroupJson
      : null
  }

  if (existingIgnored.length > 0) {
    const incomingIgnored = normalizeExtensionList(incomingParsed.obj.user_ignored_extensions)
    const mergedIgnored = Array.from(new Set([...incomingIgnored, ...existingIgnored]))
    return JSON.stringify({
      ...incomingParsed.obj,
      user_ignored_extensions: mergedIgnored
    })
  }

  return incomingFileGroupJson
}
