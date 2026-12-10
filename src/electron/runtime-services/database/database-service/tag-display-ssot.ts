/**
 * 读侧全仓唯一展示名解析器（SSOT · 纯 Node 模块，零 Electron 依赖）
 *
 * 规格依据：docs/specs/code-first-tag-pipeline-and-ext-locale-self-consistency-spec.md §2.3 / §3.3
 *
 * 约束：
 * - 严禁在本文件导入 electron / electron-conf / ConfigOrchestrator；
 * - 缺省 locale 经同域纯缝 display-locale-seam.ts::readDisplayLocale() 读取并经 normalizeLocaleTag 归一；
 * - 严禁复用或篡改 canonical-dao.ts::readableCodeSegment。
 */

import type Database from 'better-sqlite3'
import {
  LogCategory,
  getCanonicalConceptName,
  isControlledTagCode,
  isPrivateTagCode,
  isSimplifiedChineseLocale,
  logger,
  normalizeLocaleTag
} from '@firefly/shared'
import { readDisplayLocale } from './display-locale-seam'

export const TAG_DISPLAY_SSOT_BATCH_SIZE = 500

/**
 * 私有/扩展标签孤儿记录（file_tags_private 缺失行）专用可读兜底：
 * - `_ext.<非空slug>.<8-10hex>` 三段式 → 提取 `parts[1]`（兼容 `_ext.deadbeef.12345678` 等类 hex slug）；
 * - `_ext.h_<8-10hex>`（既有日语哈希码）与纯哈希 `_ext.<hash>` 或其他非三段式 `_ext.*` → 返回 `''`
 *   （由 UI 渲染层过滤空展示名芯片：不渲染、不占位、不进 tooltip）；
 * - `user.<slug>` / `custom.<slug>` → 返回去前缀尾段，尾段为空则返回 `''`。
 */
export function readablePrivateTagFallback(code: string): string {
  if (!code) return ''
  if (code.startsWith('_ext.')) {
    const parts = code.split('.')
    if (
      parts.length === 3 &&
      parts[0] === '_ext' &&
      parts[1] !== '' &&
      /^[a-f0-9]{8,10}$/i.test(parts[2])
    ) {
      return parts[1]
    }
    return ''
  }
  if (code.startsWith('user.')) {
    return code.slice('user.'.length)
  }
  if (code.startsWith('custom.')) {
    return code.slice('custom.'.length)
  }
  return ''
}

/**
 * 读侧全仓唯一展示名解析器（SSOT）
 *
 * - `db === null` 或 `tagCodes.length === 0` 安全返回 `{}`（不抛错）；
 * - 内部自动去重并按 ≤ 500 码/批分片执行 `WHERE tag_code IN (...)`；
 * - 受控词（`omw.*` / `hownet.*` / `builtin.*`）：
 *   1. 全 10 语先查 `tag_aliases`（`ORDER BY is_canonical DESC, count DESC, length(lemma) ASC, lemma COLLATE NOCASE ASC`，应用层首行锁定）；
 *   2. 仅未命中且 `isSimplifiedChineseLocale(targetLocale)`（`zh-CN` / `zh-Hans` / `zh-Hans-CN`）时兜底简体 AOT `getCanonicalConceptName(code)`；
 *   3. 仍未命中时仅非哈希 `builtin.<slug>`（排除 `builtin.h_*` / `builtin.t_*`）提取尾段可读词，其余返回原 `code`；
 * - 私有/扩展词（`_ext.*` / `user.*` / `custom.*`）：
 *   1. 查 `file_tags_private.name` 原样展示；
 *   2. 孤儿记录走 `readablePrivateTagFallback(code)`。
 */
export function resolveTagDisplayNamesSSOT(
  db: Database.Database | null,
  tagCodes: readonly string[],
  locale?: string
): Record<string, string> {
  if (!db || !Array.isArray(tagCodes) || tagCodes.length === 0) {
    return {}
  }

  const rawLocale = typeof locale === 'string' && locale.trim() ? locale : readDisplayLocale()
  const targetLocale = normalizeLocaleTag(rawLocale)
  const isZhHans = isSimplifiedChineseLocale(targetLocale)

  const controlledCodes: string[] = []
  const privateCodes: string[] = []
  const seen = new Set<string>()

  for (const raw of tagCodes) {
    if (typeof raw !== 'string' || raw.length === 0 || seen.has(raw)) continue
    seen.add(raw)
    if (isControlledTagCode(raw)) {
      controlledCodes.push(raw)
    } else {
      privateCodes.push(raw)
    }
  }

  if (seen.size === 0) {
    return {}
  }

  const result: Record<string, string> = {}

  // 1) 受控词：全 10 语统一先查 tag_aliases，同分按 length(lemma) ASC, lemma COLLATE NOCASE ASC 并首行锁定
  if (controlledCodes.length > 0) {
    let omitCountColumn = false
    for (let i = 0; i < controlledCodes.length; i += TAG_DISPLAY_SSOT_BATCH_SIZE) {
      const batch = controlledCodes.slice(i, i + TAG_DISPLAY_SSOT_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const queryAliases = (withoutCount: boolean) =>
        db
          .prepare(
            withoutCount
              ? `SELECT tag_code, lemma FROM tag_aliases
                 WHERE locale = ? AND tag_code IN (${placeholders})
                 ORDER BY is_canonical DESC, length(lemma) ASC, lemma COLLATE NOCASE ASC`
              : `SELECT tag_code, lemma FROM tag_aliases
                 WHERE locale = ? AND tag_code IN (${placeholders})
                 ORDER BY is_canonical DESC, count DESC, length(lemma) ASC, lemma COLLATE NOCASE ASC`
          )
          .all(targetLocale, ...batch) as Array<{ tag_code: string; lemma: string | null }>

      try {
        let rows: Array<{ tag_code: string; lemma: string | null }>
        try {
          rows = queryAliases(omitCountColumn)
        } catch (firstErr: any) {
          if (
            !omitCountColumn &&
            /no such column:\s*count/i.test(String(firstErr?.message || ''))
          ) {
            omitCountColumn = true
            rows = queryAliases(true)
          } else {
            throw firstErr
          }
        }
        for (const row of rows) {
          if (row.lemma && !(row.tag_code in result)) {
            result[row.tag_code] = row.lemma
          }
        }
      } catch (error) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[TagDisplaySSOT] 查询 tag_aliases 失败 (locale=${targetLocale}, batchSize=${batch.length}):`,
          error
        )
        break
      }
    }

    // 受控词未命中兜底：仅简体中文兜底 AOT，非哈希 builtin.<slug> 取尾段，其余保留原 code
    for (const code of controlledCodes) {
      if (code in result) continue
      if (isZhHans) {
        const canonical = getCanonicalConceptName(code)
        if (canonical) {
          result[code] = canonical
          continue
        }
      }
      if (code.startsWith('builtin.')) {
        const parts = code.split('.')
        const tail = parts[parts.length - 1]
        if (tail && !/^[ht]_[0-9a-f]{6,}$/i.test(tail)) {
          result[code] = tail
          continue
        }
      }
      result[code] = code
    }
  }

  // 2) 私有/扩展词：查 file_tags_private.name，孤儿走专用 readablePrivateTagFallback
  if (privateCodes.length > 0) {
    for (let i = 0; i < privateCodes.length; i += TAG_DISPLAY_SSOT_BATCH_SIZE) {
      const batch = privateCodes.slice(i, i + TAG_DISPLAY_SSOT_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      try {
        const rows = db
          .prepare(
            `SELECT code, name FROM file_tags_private
             WHERE code IN (${placeholders})`
          )
          .all(...batch) as Array<{ code: string; name: string | null }>
        for (const row of rows) {
          if (row.name && !(row.code in result)) {
            result[row.code] = row.name
          }
        }
      } catch (error) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[TagDisplaySSOT] 查询 file_tags_private 失败 (batchSize=${batch.length}):`,
          error
        )
        break
      }
    }

    for (const code of privateCodes) {
      if (code in result) continue
      if (isPrivateTagCode(code)) {
        result[code] = readablePrivateTagFallback(code)
      } else {
        result[code] = code
      }
    }
  }

  return result
}
