import { useEffect, useState } from 'react'
import { useVoerkaI18n } from '@voerkai18n/react'
import { getPromptParagraphSync, loadPromptParagraph } from '@firefly/shared'
import i18nScope from '@app/languages'

/**
 * 渲染进程读取 @firefly/i18n-content 长段文本的 React Hook。
 * - 命中内存缓存时零延迟同步返回；
 * - 语言切换或插值参数变化时自动重新加载并刷新视图。
 */
export function useI18nParagraph(
  id: string,
  vars?: Record<string, string>
): string {
  const { activeLanguage } = useVoerkaI18n(i18nScope)
  const lang = activeLanguage || 'zh-CN'
  const varsKey = vars ? JSON.stringify(vars) : ''

  const [text, setText] = useState<string>(
    () => getPromptParagraphSync(id, lang, vars) || ''
  )

  useEffect(() => {
    let cancelled = false
    const syncHit = getPromptParagraphSync(id, lang, vars)
    if (syncHit !== null) {
      setText(syncHit)
      return
    }
    void loadPromptParagraph(id, lang, vars).then(loaded => {
      if (!cancelled && loaded !== null) {
        setText(loaded)
      }
    })
    return () => {
      cancelled = true
    }
  }, [id, lang, varsKey])

  return text
}
