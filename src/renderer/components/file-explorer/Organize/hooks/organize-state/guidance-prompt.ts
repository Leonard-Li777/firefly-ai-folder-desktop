import { decodeHtmlEntities, getPromptParagraphSync, loadPromptParagraph } from '@firefly/shared'
import defaultDesignerStrategyZh from '@firefly/i18n-content/languages/paragraphs/zh-CN/organize-designer-strategy'
import i18nScope from '@app/languages'

// 模块加载时预热默认设计师整理策略段落，保障同步调用即时命中缓存
void loadPromptParagraph('organize-designer-strategy', i18nScope.activeLanguage || 'zh-CN')

/**
 * 异步加载默认设计师视角 AI 指导提示词（统一走 @firefly/i18n-content）。
 */
export async function loadDefaultGuidancePrompt(lang?: string): Promise<string> {
  const targetLang = lang || i18nScope.activeLanguage || 'zh-CN'
  return (
    (await loadPromptParagraph('organize-designer-strategy', targetLang)) ||
    decodeHtmlEntities(defaultDesignerStrategyZh)
  )
}

/**
 * 同步读取默认设计师视角 AI 指导提示词（命中预热缓存时直接返回，未命中时回退 @firefly/i18n-content 静态默认段落并触发后台预热）。
 */
export const getDefaultGuidancePrompt = (): string => {
  const targetLang = i18nScope.activeLanguage || 'zh-CN'
  const cached = getPromptParagraphSync('organize-designer-strategy', targetLang)
  if (cached !== null) {
    return cached
  }
  void loadPromptParagraph('organize-designer-strategy', targetLang)
  return decodeHtmlEntities(defaultDesignerStrategyZh)
}
