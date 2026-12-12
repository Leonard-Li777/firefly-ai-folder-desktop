import { t } from '@app/languages'
import { isControlledTagCode, getCanonicalConceptName } from '@firefly/shared'

export interface LocalizeNamingTemplateOptions {
  /** 是否剥离末尾冗余的 `{EXT}` 或静态扩展名后缀（目录策略编辑器使用） */
  stripExtension?: boolean
  /** 从主进程 tag_aliases SSOT 反查得到的受控码 -> 当前语言展示名映射 */
  aliasMap?: Record<string, string>
}

const tagAliasCache = new Map<string, string>()

/**
 * 提取模板中所有 `{TAG:<controlled_code>}` 槽位内的受控维度 code（去重）
 */
export function extractNamingTemplateTagCodes(raw?: string | null): string[] {
  if (!raw) return []
  const codes = new Set<string>()
  const re = /\{TAG:([^}]+)\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(raw)) !== null) {
    const trimmed = match[1].trim()
    if (trimmed && isControlledTagCode(trimmed)) {
      codes.add(trimmed)
    }
  }
  return Array.from(codes)
}

/**
 * 批量经主进程 `tag_aliases` SSOT（`resolveTagDisplayNames`）反查模板中全部受控 `{TAG:code}` 的当前语言展示名，
 * 带按 `${locale}::${code}` 隔离的内存缓存，避免重复 IPC。
 */
export async function resolveNamingTemplateAliases(
  templates: readonly (string | undefined | null)[],
  locale?: string
): Promise<Record<string, string>> {
  const allCodes = new Set<string>()
  for (const tpl of templates) {
    for (const code of extractNamingTemplateTagCodes(tpl)) {
      allCodes.add(code)
    }
  }
  if (allCodes.size === 0) return {}

  const localeKey = (locale || 'default').trim() || 'default'
  const result: Record<string, string> = {}
  const missingCodes: string[] = []

  for (const code of allCodes) {
    const cached = tagAliasCache.get(`${localeKey}::${code}`)
    if (cached !== undefined) {
      result[code] = cached
    } else {
      missingCodes.push(code)
    }
  }

  if (missingCodes.length > 0 && typeof window !== 'undefined') {
    const api = (window as any).electronAPI
    if (typeof api?.resolveTagDisplayNames === 'function') {
      try {
        const fetched = (await api.resolveTagDisplayNames(missingCodes, locale)) as
          | Record<string, string>
          | undefined
        if (fetched && typeof fetched === 'object') {
          for (const code of missingCodes) {
            const val = fetched[code]
            if (typeof val === 'string' && val.trim() && val !== code) {
              tagAliasCache.set(`${localeKey}::${code}`, val)
              result[code] = val
            }
          }
        }
      } catch (err) {
        console.warn('[localize-naming-template] 反查 tag_aliases 展示名失败，回退默认名:', err)
      }
    }
  }

  return result
}

/**
 * 保存前将编辑器中本地化后的 `{TAG:<展示名>}` 按当前 `aliasMap` 逆向还原为受控 `{TAG:<code>}`，
 * 确保任意语言的 `tag_aliases` 译名都能无损回写受控 code。
 */
export function restoreNamingTemplateTagCodes(
  raw: string,
  aliasMap?: Record<string, string>
): string {
  if (!raw || !aliasMap) return raw
  const displayLowerToCode = new Map<string, string>()
  for (const [code, display] of Object.entries(aliasMap)) {
    if (!code || !display) continue
    const lower = display.trim().toLowerCase()
    if (lower && !displayLowerToCode.has(lower)) {
      displayLowerToCode.set(lower, code)
    }
  }
  if (displayLowerToCode.size === 0) return raw

  return raw.replace(/\{TAG:([^}]+)\}/g, (full, key: string) => {
    const trimmed = key.trim()
    if (!trimmed || isControlledTagCode(trimmed)) return full
    const matchedCode = displayLowerToCode.get(trimmed.toLowerCase())
    return matchedCode ? `{TAG:${matchedCode}}` : full
  })
}

/**
 * 将数据库或官方工作流 JSON 中以受控 code（如 `{TAG:builtin.file_type}`）落盘的 `{TAG:...}` 槽位
 * 优先按 `options.aliasMap`（主进程 `tag_aliases` 当前语言 SSOT）本地化显示，
 * 未命中时回退受控概念表（`getCanonicalConceptName`）；
 * `{META:...}` 元数据槽位按当前界面语言本地化显示。
 */
export function localizeNamingTemplateSlots(
  raw: string,
  options?: LocalizeNamingTemplateOptions
): string {
  if (!raw) return raw

  const metaMap: Record<string, string> = {
    版本: t('版本'),
    分辨率: t('分辨率'),
    时长: t('时长'),
    页数: t('页数'),
    编码: t('编码')
  }

  let result = raw
  if (options?.stripExtension) {
    result = result
      .replace(/[._\s-]*\{EXT\}\s*$/i, '')
      .replace(/(?:\.(?=[a-zA-Z0-9]*[a-zA-Z])[a-zA-Z0-9]{1,8})+\s*$/, '')
  }

  return result
    .replace(/\{TAG:([^}]+)\}/g, (full, key: string) => {
      const trimmed = key.trim()
      if (isControlledTagCode(trimmed)) {
        const aliasDisplay = options?.aliasMap?.[trimmed]
        if (aliasDisplay && aliasDisplay !== trimmed) {
          return `{TAG:${aliasDisplay}}`
        }
        const canonicalName = getCanonicalConceptName(trimmed)
        if (canonicalName) {
          return `{TAG:${canonicalName}}`
        }
      }
      return full
    })
    .replace(/\{META:([^}]+)\}/g, (full, key: string) =>
      metaMap[key] ? `{META:${metaMap[key]}}` : full
    )
}
