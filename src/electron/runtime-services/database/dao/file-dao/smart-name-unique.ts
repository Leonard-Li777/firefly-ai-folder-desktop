import * as path from 'node:path'
import type { Database } from 'better-sqlite3'
import { cleanSmartName, normalizeFileExtension } from '@firefly/shared'

/**
 * 确保智能文件名携带与文件类型一致的扩展名，且不剥离主干中的正常点号（如 "报告 v1.2"）。
 * - 若 rawSmartName 已包含相同的目标扩展名（大小写不敏感，含重复尾缀如 `.jpg.jpg`），去重后保留单个规范扩展名。
 * - 若 fileType 无法归一化为有效扩展名，则直接返回清洗后的名称。
 */
export function ensureSmartNameExtension(
  rawSmartName: string,
  fileType: string,
  fallbackName: string
): string {
  const cleaned = cleanSmartName(
    (rawSmartName || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim(),
    fallbackName
  ).trim()
  if (!cleaned) return fallbackName

  const normalizedExt = normalizeFileExtension(fileType || '')
  if (!normalizedExt || normalizedExt === '.') {
    const stem = cleaned.replace(/\.+$/, '').trim()
    return stem || fallbackName
  }
  const targetExt = normalizedExt.startsWith('.') ? normalizedExt : `.${normalizedExt}`
  const targetExtLower = targetExt.toLowerCase()

  let stem = cleaned
  while (true) {
    stem = stem.replace(/\.+$/, '').trim()
    if (stem.length >= targetExt.length && stem.toLowerCase().endsWith(targetExtLower)) {
      stem = stem.slice(0, stem.length - targetExt.length).trim()
      continue
    }
    break
  }
  if (!stem) {
    return fallbackName
  }
  return `${stem}${targetExt}`
}

/**
 * 在指定 SQLite 连接与工作区内检查 smart_name 是否与已有文件重名；
 * 若已被占用，则在扩展名之前自动追加 " (1)"、" (2)" 等最小未占用编号后缀。
 *
 * 独立为纯函数以支持主进程 FileDao 与 WriteSetBatchDispatcher 事务内同步复用，不引入 Electron 依赖。
 * 可选传入 extraReservedNames（小写归一化集合）用于同批次事务内内存预占去重，彻底解耦 files/workspace_files 写入顺序。
 */
export function resolveUniqueSmartNameWithDb(
  db: Database,
  smartName: string,
  excludeFingerprint: string,
  workspaceId: number,
  extraReservedNames?: ReadonlySet<string> | ReadonlyMap<string, string>
): string {
  const cleaned = cleanSmartName(smartName || '')
  const trimmed = cleaned.trim()
  if (!trimmed) return smartName

  // 提取扩展名与基准名（若已携带 " (n)" 尾缀则剥离，避免编号叠加，如 "文档 (1).pdf" 再冲突时不再追加 " (1) (1)"）
  // 支持连续编号尾缀（如 "金地天府城 (1)(3).dwg" 剥离为根名 "金地天府城"）
  const ext = path.extname(trimmed)
  const baseName = path.basename(trimmed, ext)
  const baseMatch = baseName.match(/^(.*?)(?:\s*\(\d+\))+$/)
  const rootName = (baseMatch && baseMatch[1] ? baseMatch[1].trim() : baseName) || baseName

  // 单次查询同工作区内同根名（含已编号变体）的所有智能名，排除自身
  const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&')
  const pattern = `${escapeLike(rootName)}%${escapeLike(ext)}`
  const rows = db
    .prepare(
      `SELECT f.smart_name FROM files f
       JOIN workspace_files wf ON f.file_fingerprint = wf.file_fingerprint
       WHERE wf.workspace_id = ? AND f.smart_name IS NOT NULL AND f.smart_name != ''
         AND f.file_fingerprint != ? AND f.smart_name LIKE ? ESCAPE '\\'`
    )
    .all(workspaceId, excludeFingerprint, pattern) as Array<{ smart_name: string }>

  const existingSet = new Set(
    rows
      .map(r => r.smart_name?.trim()?.toLowerCase())
      .filter((n): n is string => typeof n === 'string' && n.length > 0)
  )
  if (extraReservedNames) {
    if (extraReservedNames instanceof Map) {
      for (const [reserved, ownerFp] of extraReservedNames) {
        if (ownerFp === excludeFingerprint) continue
        const norm = reserved.trim().toLowerCase()
        if (norm) existingSet.add(norm)
      }
    } else {
      for (const reserved of extraReservedNames) {
        const norm = reserved.trim().toLowerCase()
        if (norm) existingSet.add(norm)
      }
    }
  }
  // 无精确同名时直接返回原名
  if (!existingSet.has(trimmed.toLowerCase())) return trimmed

  // 收集已占用的编号，从 1 开始无界查找最小未占用的编号后缀
  const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const variantRe = new RegExp(`^${escapeRegExp(rootName)} \\((\\d+)\\)${escapeRegExp(ext)}$`, 'i')
  const usedNumbers = new Set<number>()
  for (const name of existingSet) {
    const m = name.match(variantRe)
    if (m) usedNumbers.add(Number(m[1]))
  }
  let counter = 1
  while (usedNumbers.has(counter)) {
    counter++
  }
  return `${rootName} (${counter})${ext}`
}
