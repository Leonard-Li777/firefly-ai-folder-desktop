import idMap from './messages/idMap.json'
import zhCNMessages from './messages/zh-CN'

export const SUPPORTED_LOCALES = [
  'zh-CN',
  'en-US',
  'es-ES',
  'ar-EG',
  'pt-PT',
  'ru-RU',
  'ja-JP',
  'de-DE',
  'fr-FR',
  'ko-KR'
] as const

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

const CANONICAL_LOCALE_BY_LOWER = new Map<string, SupportedLocale>(
  SUPPORTED_LOCALES.map(locale => [locale.toLowerCase(), locale])
)

const LOCALE_BY_PRIMARY_SUBTAG: Record<string, SupportedLocale> = {
  zh: 'zh-CN',
  en: 'en-US',
  es: 'es-ES',
  ar: 'ar-EG',
  pt: 'pt-PT',
  ru: 'ru-RU',
  ja: 'ja-JP',
  de: 'de-DE',
  fr: 'fr-FR',
  ko: 'ko-KR'
}

type MessagePack = Record<string, string>

const messageLoaders: Record<SupportedLocale, () => Promise<MessagePack>> = {
  'zh-CN': async () => zhCNMessages as MessagePack,
  'en-US': async () => (await import('./messages/en-US')).default as MessagePack,
  'es-ES': async () => (await import('./messages/es-ES')).default as MessagePack,
  'ar-EG': async () => (await import('./messages/ar-EG')).default as MessagePack,
  'pt-PT': async () => (await import('./messages/pt-PT')).default as MessagePack,
  'ru-RU': async () => (await import('./messages/ru-RU')).default as MessagePack,
  'ja-JP': async () => (await import('./messages/ja-JP')).default as MessagePack,
  'de-DE': async () => (await import('./messages/de-DE')).default as MessagePack,
  'fr-FR': async () => (await import('./messages/fr-FR')).default as MessagePack,
  'ko-KR': async () => (await import('./messages/ko-KR')).default as MessagePack
}

const loadedMessageCache = new Map<SupportedLocale, MessagePack>([
  ['zh-CN', zhCNMessages as MessagePack]
])

/**
 * 将任意语言标签规范化为 10 语静态词典之一；空值或未知 locale 统一回退为 `en-US`。
 */
export function normalizeSupportedLocale(language?: string | null): SupportedLocale {
  if (!language || typeof language !== 'string') {
    return 'en-US'
  }
  const normalized = language.trim().replace(/_/g, '-').toLowerCase()
  if (!normalized) {
    return 'en-US'
  }
  const exact = CANONICAL_LOCALE_BY_LOWER.get(normalized)
  if (exact) {
    return exact
  }
  const primary = normalized.split('-')[0]
  return LOCALE_BY_PRIMARY_SUBTAG[primary] ?? 'en-US'
}

/**
 * 按指定语种惰性加载并缓存静态词典（无 VoerkaI18nScope/React 副作用，主进程与单测均可安全调用）。
 */
export async function loadStaticLocaleMessages(locale: SupportedLocale): Promise<MessagePack> {
  const cached = loadedMessageCache.get(locale)
  if (cached) {
    return cached
  }
  const loaded = await messageLoaders[locale]()
  loadedMessageCache.set(locale, loaded)
  return loaded
}

export interface StaticLocaleTranslator {
  readonly locale: SupportedLocale
  t: (sourceText: string, vars?: Record<string, string | number>) => string
}

/**
 * 创建绑定到指定 `language` 的 10 语静态翻译器（未知 locale 回退 `en-US`）。
 * 返回的 `translator.t('中文源串', vars)` 兼容 VoerkaI18n 静态提取与 `audit:i18n` 规则。
 */
export async function createStaticLocaleTranslator(
  language?: string | null
): Promise<StaticLocaleTranslator> {
  const locale = normalizeSupportedLocale(language)
  const [pack, fallbackPack] = await Promise.all([
    loadStaticLocaleMessages(locale),
    locale === 'en-US' ? loadStaticLocaleMessages('en-US') : loadStaticLocaleMessages('en-US')
  ])
  const idLookup = idMap as Record<string, number>

  return {
    locale,
    t(sourceText: string, vars?: Record<string, string | number>): string {
      const msgId = idLookup[sourceText]
      const key = msgId !== undefined ? String(msgId) : undefined
      const template = (key && pack[key]) || (key && fallbackPack[key]) || sourceText
      if (!vars) {
        return template
      }
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
      )
    }
  }
}
