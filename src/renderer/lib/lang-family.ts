// 哪些语言归入「西文扩张」分组：拉丁字母语系 + 俄语。
// 阿拉伯语（ar-EG）RTL 不在此分组，按方向性问题单独处理，不在本规则范围内。
const LATIN_EXPAND_LANGS = new Set(['es-ES', 'fr-FR', 'de-DE', 'pt-PT', 'ru-RU'])

// 俄语短文案需要比拉丁语系多一档安全边际（见 05 号调研），单独打一个更细的标记。
const CYRILLIC_LANGS = new Set(['ru-RU'])

export function applyLangFamilyAttribute(lang: string): void {
  const root = document.documentElement
  if (LATIN_EXPAND_LANGS.has(lang)) {
    root.dataset.langFamily = CYRILLIC_LANGS.has(lang) ? 'latin-expand-cyrillic' : 'latin-expand'
  } else {
    delete root.dataset.langFamily
  }
}
