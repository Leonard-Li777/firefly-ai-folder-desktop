import { useEffect, useMemo, useState } from 'react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import {
  extractNamingTemplateTagCodes,
  resolveNamingTemplateAliases
} from './localize-naming-template'

/**
 * 声明式订阅模板集合中所有 `{TAG:<code>}` 的当前语言 `tag_aliases` 展示名映射。
 * 随界面语言 `activeLanguage` 自动刷新，且底层共享模块级缓存。
 */
export function useLocalizedNamingTemplateAliases(
  templates: readonly (string | undefined | null)[]
): Record<string, string> {
  const { activeLanguage } = useVoerkaI18n(i18nScope)
  const codesKey = useMemo(() => {
    const codes = new Set<string>()
    for (const tpl of templates) {
      for (const code of extractNamingTemplateTagCodes(tpl)) {
        codes.add(code)
      }
    }
    return Array.from(codes).sort().join(',')
  }, [templates])

  const [aliasMap, setAliasMap] = useState<Record<string, string>>({})

  useEffect(() => {
    if (!codesKey) {
      setAliasMap({})
      return
    }
    let cancelled = false
    const pseudoTemplates = codesKey.split(',').map(c => `{TAG:${c}}`)
    void resolveNamingTemplateAliases(pseudoTemplates, activeLanguage).then(resolved => {
      if (!cancelled) {
        setAliasMap(resolved)
      }
    })
    return () => {
      cancelled = true
    }
  }, [codesKey, activeLanguage])

  return aliasMap
}
