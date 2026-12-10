import { t } from '@app/languages'
import { isControlledTagCode, getCanonicalConceptName } from '@firefly/shared'

export interface LocalizeNamingTemplateOptions {
  /** 是否剥离末尾冗余的 `{EXT}` 或静态扩展名后缀（目录策略编辑器使用） */
  stripExtension?: boolean
}

/**
 * 将数据库或官方工作流 JSON 中以受控 code（如 `{TAG:builtin.file_type}`）落盘的 `{TAG:...}` 槽位
 * 通过受控概念表（`getCanonicalConceptName`）直接查表显示为规范中文名；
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
