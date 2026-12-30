/**
 * 萤核智能文件夹（完整版）按时区官网跳转公共工具（薄转发层）
 *
 * 统一路由口径（与 apps/firefly-alight/src/utils/timezone-routing.ts 及 @firefly/shared::SITE_DOMAINS 100% 一致）：
 * - 中国大陆 5 个标准 IANA 时区白名单 → https://aifolder.iocn.cn
 * - 港澳台（Asia/Hong_Kong、Asia/Macau、Asia/Taipei）及海外任意时区 → https://www.aifolder.net
 */

import { EDITION_MANIFEST, type FullEditionUtmMedium } from './edition/index'

export type { FullEditionUtmMedium }

export const MAINLAND_CHINA_TIMEZONES = new Set<string>([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar'
])

export const FULL_EDITION_CN_ORIGIN = 'https://aifolder.iocn.cn'
export const FULL_EDITION_INTL_ORIGIN = EDITION_MANIFEST.editions.full.identity.websiteOrigin

export interface ResolveFullEditionUrlOptions {
  /** 优先使用的全端统一区域口径（来自主进程仲裁 / getAppRegion()）；缺省时退回本地时区判定 */
  region?: 'cn' | 'intl'
  timeZone?: string
  pathname?: string
  utmMedium?: FullEditionUtmMedium
  locale?: string
}

export function isMainlandChinaTimezone(timeZone?: string): boolean {
  let tz = timeZone
  if (!tz) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    } catch {
      tz = ''
    }
  }
  return Boolean(tz && MAINLAND_CHINA_TIMEZONES.has(tz))
}

export function resolveFullEditionWebsiteUrl(options: ResolveFullEditionUrlOptions = {}): string {
  const isCn = options.region ? options.region === 'cn' : isMainlandChinaTimezone(options.timeZone)
  const origin = isCn ? FULL_EDITION_CN_ORIGIN : FULL_EDITION_INTL_ORIGIN

  let rawPath = options.pathname?.trim() || ''
  if (!rawPath && options.locale && options.locale.trim()) {
    const safeLang = options.locale.trim().replace(/^\/+|\/+$/g, '')
    rawPath = `/${safeLang}/`
  }
  if (!rawPath) {
    rawPath = '/'
  }
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`

  const url = new URL(normalizedPath, origin)
  if (options.utmMedium) {
    url.searchParams.set('utm_source', 'firefly_alight')
    url.searchParams.set('utm_medium', options.utmMedium)
  }
  return url.toString()
}

export function normalizePrimaryLanguage(lang?: string | null): string {
  if (!lang || typeof lang !== 'string') return ''
  const cleaned = lang.trim().toLowerCase().replace(/_/g, '-')
  if (!cleaned) return ''
  return cleaned.split('-')[0] || ''
}

export function shouldShowBilingualSubtitleHint(
  videoLanguage?: string | null,
  uiOrSystemLanguage?: string | null
): boolean {
  const videoPrimary = normalizePrimaryLanguage(videoLanguage)
  const uiPrimary = normalizePrimaryLanguage(uiOrSystemLanguage)
  if (!videoPrimary || !uiPrimary) return false
  return videoPrimary !== uiPrimary
}
