// 哪些语言归入「西文扩张」分组：拉丁字母语系 + 俄语。
const LATIN_EXPAND_LANGS = new Set(['es-ES', 'fr-FR', 'de-DE', 'pt-PT', 'ru-RU'])

// 俄语短文案需要比拉丁语系多一档安全边际（见 05 号调研），单独打一个更细的标记。
const CYRILLIC_LANGS = new Set(['ru-RU'])

// 从右到左（RTL）书写方向语言集合（如阿拉伯语 ar-EG；扩展其他 RTL 语种仅需追加此处）。
const RTL_LANGS = new Set(['ar-EG'])

export function isRtlLanguage(lang: string): boolean {
  if (!lang) return false
  const normalized = lang.trim()
  return RTL_LANGS.has(normalized) || /^ar(?:[-_]|$)/i.test(normalized)
}

export function applyLangFamilyAttribute(lang: string): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return
  }
  const normalized = lang ? lang.trim() : ''
  const root = document.documentElement
  const isRtl = isRtlLanguage(normalized)
  if (normalized) {
    root.lang = normalized
  }
  root.dir = isRtl ? 'rtl' : 'ltr'

  if (LATIN_EXPAND_LANGS.has(normalized)) {
    root.dataset.langFamily = CYRILLIC_LANGS.has(normalized)
      ? 'latin-expand-cyrillic'
      : 'latin-expand'
  } else if (isRtl) {
    root.dataset.langFamily = 'rtl'
  } else {
    delete root.dataset.langFamily
  }
}
