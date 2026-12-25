import {
  encodeMachineIdToRef,
  encodeMachineIdToBase64,
  getSiteDomain,
  getSiteHosts,
  logger,
  LogCategory
} from '@firefly/shared'
import { openExternalLink } from './external-link'
import i18nScope, { t } from '@src/languages'
import { useConfigStore } from '../stores/config-store'
import { getAppRegion, getAppRegionStateSnapshot, type AppRegion } from './app-region'
import { toast } from '../components/common/Toast'
import { getEditionPolicy } from '../../shared/edition/index'

export const ALIGHT_SITE_ORIGIN = 'https://fireflyalight.com' as const
export const ALIGHT_GITHUB_REPO_URL = 'https://github.com/Leonard-Li777/firefly-alight' as const

export type MarketingAction = 'upgrade_pro' | 'buy_firecores' | 'enterprise'

/**
 * 读取渲染进程真实生效的支付配置
 *
 * ⚠️ 注意：desktop 渲染层并不存在 `window.__APP_CONFIG__`（该全局从未被 preload 注入，
 * 历史实现读它恒为 undefined）。配置的唯一可靠来源是 `useConfigStore`，其数据由
 * 主进程 ConfigOrchestrator 经 IPC 下发（`app-config.cn.json` / `app-config.intl.json`）。
 */
function getPaymentInfo(): Record<string, any> {
  try {
    const config = useConfigStore.getState().config
    return (config as any)?.PAYMENT_INFO || {}
  } catch (err) {
    // 配置尚未就绪属正常时序（启动早期），但必须留痕，避免静默降级掩盖配置缺口
    console.warn('[MarketingLink] 读取 PAYMENT_INFO 失败，回退区域域名推导:', err)
    return {}
  }
}

/**
 * 判断当前是否处于开发环境营销站重定向模式
 * Electron 运行时以 isPackaged 为最高事实源；未注入 electronAPI 时回退 import.meta.env.DEV
 */
export function isDevMarketingMode(): boolean {
  if (typeof window !== 'undefined' && window.electronAPI?.isPackaged !== undefined) {
    return !window.electronAPI.isPackaged
  }
  const metaEnv = (import.meta as any)?.env
  return Boolean(metaEnv?.DEV)
}

/**
 * 将生产官网 URL 拦截替换为本地开发营销站 URL (仅在开发环境下生效)
 */
export function resolveDevMarketingUrl(targetUrl: URL): URL {
  const isDev = isDevMarketingMode()
  if (!isDev) {
    return targetUrl
  }

  // dev 拦截白名单与区域域名同源（@firefly/shared 的 SITE_DOMAINS），不含任何本地字面量
  const productionHosts = getSiteHosts()
  if (!productionHosts.includes(targetUrl.hostname)) {
    return targetUrl
  }

  const metaEnv = (import.meta as any)?.env
  const devPort = metaEnv?.VITE_MARKETING_PORT || '38800'
  const devHost = metaEnv?.VITE_MARKETING_HOST || '192.168.3.123'
  const devUrl = new URL(`http://${devHost}:${devPort}`)

  // 保证路径包含当前活跃语言，例如 /zh-CN/pricing
  const activeLang = i18nScope?.activeLanguage || 'zh-CN'
  let pathname = targetUrl.pathname

  const firstSegment = pathname.split('/')[1] || ''
  const isLangPrefix =
    /^[a-zA-Z]{2}$/.test(firstSegment) || /^[a-zA-Z]{2}-[a-zA-Z]{2,4}$/.test(firstSegment)
  if (!pathname || pathname === '/' || pathname === '') {
    pathname = `/${activeLang}/pricing`
  } else if (!isLangPrefix) {
    // 若原路径未携带语言前缀，自动补充语言前缀
    pathname = `/${activeLang}${pathname.startsWith('/') ? pathname : '/' + pathname}`
  }

  devUrl.pathname = pathname
  // 保留所有已有的 query 参数
  targetUrl.searchParams.forEach((val, key) => {
    devUrl.searchParams.set(key, val)
  })
  // 保留 hash 锚点
  if (targetUrl.hash) {
    devUrl.hash = targetUrl.hash
  }

  console.info(
    `[MarketingLink] 🛠️ 开发环境已拦截官网生产链接:\n   线上: ${targetUrl.toString()}\n   本地: ${devUrl.toString()}`
  )
  return devUrl
}

/**
 * 将 Creem 生产/结算链接在开发模式下自动拦截切换为测试环境链接
 * 例如: https://creem.io/payment/... -> https://test-api.creem.io/payment/...
 * 或 https://www.creem.io/portal -> https://test.creem.io/portal
 */
export function resolveDevCreemUrl(urlStr: string): string {
  const metaEnv = (import.meta as any)?.env
  const isDev = metaEnv?.DEV ?? window.electronAPI?.isPackaged === false
  if (!isDev || !urlStr) {
    return urlStr
  }

  try {
    const parsed = new URL(urlStr)
    // 拦截 creem.io 结账与 portal
    if (parsed.hostname === 'creem.io' || parsed.hostname === 'www.creem.io') {
      const devBase = metaEnv?.VITE_CREEM_CHECKOUT_BASE_URL || 'https://creem.io/payment'
      const devBaseUrl = new URL(devBase)
      parsed.protocol = devBaseUrl.protocol
      parsed.host = devBaseUrl.host
      return parsed.toString()
    }
  } catch (e) {
    // ignore
  }

  return urlStr
}

/**
 * 获取当前环境/区域的官方网站基础域名
 * 国内版 (CN): https://aifolder.iocn.cn
 * 国际版 (INTL): https://www.aifolder.net
 *
 * 区域判定见 `lib/app-region.ts`，域名表见 `@firefly/shared` 的 `SITE_DOMAINS`（双端唯一事实源）。
 */
export function getOfficialSiteDomain(region?: AppRegion): string {
  return getSiteDomain(region ?? getAppRegion())
}

/**
 * 获取当前区域官网根地址（无尾斜杠），供拼接 /pricing、/download 等子路径使用
 */
export function getOfficialSiteOrigin(region?: AppRegion): string {
  return getOfficialSiteDomain(region).replace(/\/+$/, '')
}

/**
 * 官网静态导出支持语言集合（与 apps/marketing-home/src/utils/lang.ts 的 SUPPORTED_LANGUAGES 严格一致）
 */
export const OFFLINE_DOWNLOAD_SUPPORTED_LANGUAGES = [
  'zh-CN',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ru-RU',
  'pt-PT',
  'ar-EG'
] as const

const OFFLINE_DOWNLOAD_LANG_MAP: Record<
  string,
  (typeof OFFLINE_DOWNLOAD_SUPPORTED_LANGUAGES)[number]
> = {
  'zh-cn': 'zh-CN',
  zh: 'zh-CN',
  'zh-tw': 'zh-CN',
  'zh-hk': 'zh-CN',
  'zh-mo': 'zh-CN',
  'en-us': 'en-US',
  'en-gb': 'en-US',
  en: 'en-US',
  'ja-jp': 'ja-JP',
  ja: 'ja-JP',
  'ko-kr': 'ko-KR',
  ko: 'ko-KR',
  'fr-fr': 'fr-FR',
  fr: 'fr-FR',
  'de-de': 'de-DE',
  de: 'de-DE',
  'es-es': 'es-ES',
  es: 'es-ES',
  'ru-ru': 'ru-RU',
  ru: 'ru-RU',
  'pt-pt': 'pt-PT',
  'pt-br': 'pt-PT',
  pt: 'pt-PT',
  'ar-eg': 'ar-EG',
  ar: 'ar-EG'
}

/**
 * 将渲染进程当前语言归一化为官网 SSG 支持的 10 个完整区域语言码；
 * 未命中语言表时按区域显式回退默认语言（cn -> zh-CN, intl -> en-US）。
 */
function resolveOfficialSiteLanguage(
  region: AppRegion,
  activeLanguage?: string | null
): (typeof OFFLINE_DOWNLOAD_SUPPORTED_LANGUAGES)[number] {
  const key = (activeLanguage ?? '').trim().toLowerCase()
  return OFFLINE_DOWNLOAD_LANG_MAP[key] ?? (region === 'cn' ? 'zh-CN' : 'en-US')
}

/**
 * 规范化拼接离线总包官网直链（Spec §2.5 / Ticket 04）：
 * `${origin}/${lang}/download/offline#offline-bundle`，严格对齐官网 SSG 10 个完整区域语言码，
 * 未命中语言表时按区域显式回退默认语言（cn -> zh-CN, intl -> en-US）。
 */
export function buildOfflineBundleDownloadUrl(
  region: AppRegion,
  activeLanguage?: string | null
): string {
  const origin = getOfficialSiteOrigin(region)
  const mappedLang = resolveOfficialSiteLanguage(region, activeLanguage)
  return `${origin}/${mappedLang}/download/offline#offline-bundle`
}

/**
 * 规范化拼接官网更新日志直链：
 * `${origin}/${lang}/updates` 或携带对应版本号锚点 `${origin}/${lang}/updates#v4.2.0`。
 * - 域名按当前区域分流（cn -> https://aifolder.iocn.cn, intl -> https://www.aifolder.net）；
 * - 语言码对齐官网 SSG 10 语种，缺省时读取当前 i18nScope.activeLanguage；
 * - 传入 version 时自动归一为 `#v<version>`（已带 v/V 前缀不重复拼接），与官网 UpdatesTimeline 锚点对齐。
 */
export function buildOfficialUpdatesUrl(
  version?: string | null,
  options?: {
    region?: AppRegion
    activeLanguage?: string | null
    forceProductionDomain?: boolean
  }
): string {
  const region = options?.region ?? getAppRegion()
  const editionWebsiteOrigin = getEditionPolicy().identity.websiteOrigin
  const usesDedicatedAlightSite = editionWebsiteOrigin === ALIGHT_SITE_ORIGIN
  const origin = usesDedicatedAlightSite ? editionWebsiteOrigin : getOfficialSiteOrigin(region)
  const lang = resolveOfficialSiteLanguage(
    region,
    options?.activeLanguage !== undefined ? options.activeLanguage : i18nScope?.activeLanguage
  )
  const normalizedVersion = (version ?? '').trim().replace(/^[vV]+/, '')
  const hash = normalizedVersion ? `#v${encodeURIComponent(normalizedVersion)}` : ''
  const trailing = usesDedicatedAlightSite ? '/' : ''
  const targetUrl = new URL(`${origin}/${lang}/updates${trailing}${hash}`)
  if (usesDedicatedAlightSite || options?.forceProductionDomain) {
    return targetUrl.toString()
  }
  return resolveDevMarketingUrl(targetUrl).toString()
}

const KNOWN_BLOCKED_PURCHASE_ACTIONS = new Set<string>([
  'buy_firecores',
  'upgrade_pro',
  'buy_item',
  'checkout',
  'purchase'
])

/**
 * 离线授权后置交易拦截放行白名单（Spec §2.5 / Ticket 04）：
 * - 仅放行：无 action 的纯定价浏览 与 enterprise 说明浏览；
 * - 已知交易动作（buy_firecores / upgrade_pro / 道具购买 / 应用内结算）一律拦截；
 * - 一切未知 action 均记录 logger.warn 并默认拦截（fail-closed）。
 */
export function shouldBlockPurchaseAction(action?: string | null): boolean {
  const normalized = (action ?? '').trim()
  if (!normalized || normalized === 'enterprise') {
    return false
  }
  if (KNOWN_BLOCKED_PURCHASE_ACTIONS.has(normalized)) {
    return true
  }
  logger.warn(
    LogCategory.RENDERER,
    `[MarketingLink] 未知的购买 action="${normalized}"，按安全默认策略拦截并要求登录`
  )
  return true
}

export interface PurchaseGuardOptions {
  isBound?: boolean
  skipActionCheck?: boolean
  probeOnline?: () => Promise<boolean>
  setPendingIntent?: (intent: { action: string }) => Promise<unknown>
  openLoginModal?: () => void
  openExternal?: (url: string) => Promise<void>
}

/**
 * 统一交易入口前置守卫（Spec §2.5 / Ticket 04）：
 * 离线轻提示“购买道具需要先联网”；在线未绑定账号则登记 10 分钟 TTL 待续跳意图并唤起锁区登录弹窗。
 */
export async function guardAndOpenPurchaseAction(
  action?: string,
  options: PurchaseGuardOptions = {}
): Promise<'allowed' | 'blocked_offline' | 'blocked_login_required'> {
  const shouldBlock = options.skipActionCheck ? true : shouldBlockPurchaseAction(action)
  if (!shouldBlock || options.isBound === true) {
    const urlStr = await getMarketingPricingUrl(action as MarketingAction | undefined)
    if (options.openExternal) {
      await options.openExternal(urlStr)
    } else {
      await openExternalLink(urlStr)
    }
    return 'allowed'
  }

  let online = true
  if (options.probeOnline) {
    online = await options.probeOnline()
  } else if (typeof window !== 'undefined' && window.electronAPI?.region?.probe) {
    try {
      const probeRes = await window.electronAPI.region.probe()
      online = Boolean(probeRes?.ok && probeRes.result?.online)
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[MarketingLink] 购买前置网络探测失败，按离线处理:', err)
      online = false
    }
  }

  if (!online) {
    toast.info(t('购买道具需要先联网'))
    return 'blocked_offline'
  }

  const intentPayload = { action: String(action || 'upgrade_pro') }
  if (options.setPendingIntent) {
    await options.setPendingIntent(intentPayload)
  } else if (typeof window !== 'undefined' && window.electronAPI?.purchase?.setPendingIntent) {
    await window.electronAPI.purchase.setPendingIntent(intentPayload)
  }

  if (options.openLoginModal) {
    options.openLoginModal()
  } else if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('firefly:open-region-login', { detail: { forPurchase: true } })
    )
  }

  return 'blocked_login_required'
}

/**
 * 获取定价页基础地址（唯一事实源）
 *
 * 语义区分（易错点）：
 * - `pricing_url` = 定价页**完整地址**，原样使用（可自带 query/路径）。
 * - `official_site_url` = 官网**根地址**，必须补 `/pricing` 才能落到定价页；
 *   若直接当定价页用会落在首页，`#firecores` / `#enterprise` 锚点与
 *   `PricingPlans` 的 action 兜底滚动都会失效。
 *
 * 兜底：按区域推导（国内版 aifolder.iocn.cn / 国际版 www.aifolder.net）。
 * ⚠️ 严禁在此硬编码国际版域名，否则"前往购买萤火""升级帐户"等入口会把国内版用户导向国际版站点。
 */
function getPricingBaseUrl(): string {
  const paymentInfo = getPaymentInfo()

  const pricingUrl = paymentInfo?.pricing_url
  if (pricingUrl) {
    return pricingUrl
  }

  const officialSiteUrl = paymentInfo?.official_site_url
  if (officialSiteUrl) {
    try {
      // 只取 origin，避免配置里带 path/query 污染定价页地址
      return `${new URL(officialSiteUrl).origin}/pricing`
    } catch (err) {
      console.warn(
        `[MarketingLink] official_site_url 非法（${officialSiteUrl}），改用区域域名推导:`,
        err
      )
    }
  }

  return `${getOfficialSiteOrigin()}/pricing`
}

/**
 * 按 action / identCode 组装定价页 URL
 */
function composePricingUrl(baseUrl: string, action?: MarketingAction, identCode?: string): string {
  const url = new URL(baseUrl)

  if (identCode) {
    url.searchParams.set('ident_code', identCode)
  }
  if (action) {
    url.searchParams.set('action', action)
    // 若是购买萤火点数，附加 #firecores 锚点直接定位到萤火加油包；若是企业版，定位到企业版方案
    if (action === 'buy_firecores') {
      url.hash = '#firecores'
    } else if (action === 'enterprise') {
      url.hash = '#enterprise'
    }
  }

  return url.toString()
}

/**
 * 同步构造定价/购买页 URL（渲染期展示文本、离线复制链接等无法 await 的场景使用）
 *
 * 配置值非法（缺 scheme、协议残缺等）时回退区域域名，避免在 JSX 渲染期抛错击穿 ErrorBoundary。
 *
 * @param action 可选的行为参数 (upgrade_pro | buy_firecores | enterprise)
 * @param identCode 可选设备标识码（44 位 Base64）
 */
export function buildPricingUrlSync(action?: MarketingAction, identCode?: string): string {
  const baseUrl = getPricingBaseUrl()
  try {
    return composePricingUrl(baseUrl, action, identCode)
  } catch (err) {
    const fallback = `${getOfficialSiteOrigin()}/pricing`
    console.warn(`[MarketingLink] 定价页地址非法（${baseUrl}），已回退 ${fallback}:`, err)
    return composePricingUrl(fallback, action, identCode)
  }
}

/**
 * 提取并校验用户输入的邀请码、KOL 专属码或包含 ref=/code= 的链接。
 * 纯函数解析：兼容 4–24 位字母/数字/`-`/`_`，仅执行 trim() 后原始大小写透传（严禁 .toUpperCase()），
 * 由云端统一区分 16 位大小写敏感的 V3 Base62 机器码与不区分大小写的活动码/邀请码。
 */
export function extractInvitationCodeInput(raw: string): string | null {
  const text = (raw || '').trim()
  const fromQuery = text.match(/[?&](?:ref|code)=([^&#\s]+)/i)?.[1]
  let candidate = text
  if (fromQuery) {
    try {
      candidate = decodeURIComponent(fromQuery).trim()
    } catch {
      candidate = fromQuery.trim()
    }
  }
  if (/^[0-9A-Za-z_-]{4,24}$/.test(candidate)) {
    return candidate
  }
  return null
}

/**
 * 根据用户的专属邀请码 (ref_code) 生成对应的专属邀请链接
 * 若未绑定或无有效 refCode，返回 null
 */
export function getInviteLink(refCode?: string | null): string | null {
  const cleanCode = refCode ? refCode.trim() : ''
  if (!cleanCode) return null
  const domain = getOfficialSiteDomain()
  const targetUrl = new URL(domain)
  targetUrl.searchParams.set('ref', cleanCode)
  return resolveDevMarketingUrl(targetUrl).toString()
}

/**
 * 构造官网营销站定价/购买页面的完整 URL (Promise<string>)
 * 自动在 URL query 中携带 44 位 Base64 标识码 (ident_code)，实现免密绑定设备
 * 在开发环境（import.meta.env.DEV）下默认拦截重定向至本地开发服务器（默认端口 38800）
 *
 * @param action 可选的行为参数 (upgrade_pro | buy_firecores | enterprise)
 * @param options 可选配置，例如 forceProductionDomain 在离线复制链接场景下强制输出公网生产域名
 */
export async function getMarketingPricingUrl(
  action?: MarketingAction,
  options?: { forceProductionDomain?: boolean }
): Promise<string> {
  let identCode = ''

  // 1. 获取机器码并生成统一的 44 位 Base64 标识码 ident_code
  try {
    if (window.electronAPI?.license?.getIdentCode) {
      identCode = await window.electronAPI.license.getIdentCode()
    }
    if (!identCode) {
      const machineId = await window.electronAPI?.getMachineId?.()
      if (machineId) {
        identCode = encodeMachineIdToBase64(machineId)
      }
    }
  } catch (err) {
    // 降级必须留痕：缺失 ident_code 时官网无法免密绑定设备，需用户手动复制标识码
    console.warn('[MarketingLink] 读取设备标识码失败，链接将不带 ident_code:', err)
  }

  // 2. 基础地址按区域推导（国内版 aifolder.iocn.cn / 国际版 www.aifolder.net），
  //    并严格仅携带 44 位 Base64 标识码 ident_code
  let url = new URL(buildPricingUrlSync(action, identCode || undefined))

  // 3. 携带 worktree 与环境标识，方便官网支付成功后精准单实例唤起对应分支客户端
  try {
    const worktreeInfo = await window.electronAPI?.getWorktreeInfo?.()
    if (worktreeInfo?.worktreeName) {
      url.searchParams.set('worktree', worktreeInfo.worktreeName)
      url.searchParams.set('env', worktreeInfo.isProd ? 'prod' : 'dev')
    }
  } catch (err) {
    // 降级必须留痕：缺失 worktree/env 会导致支付成功后无法精准唤起对应分支实例
    console.warn('[MarketingLink] 读取 worktree 信息失败，链接将不带 worktree/env:', err)
  }

  // 4. 开发环境自动拦截并替换至本地营销服务（若未强制生产域名）
  if (!options?.forceProductionDomain) {
    url = resolveDevMarketingUrl(url)
  }

  return url.toString()
}

/**
 * 构造并打开官网营销站定价/购买页面
 *
 * @param action 可选的行为参数 (upgrade_pro | buy_firecores | enterprise)
 */
export async function openMarketingPricingUrl(
  action?: MarketingAction,
  options?: { skipPurchaseGuard?: boolean }
) {
  try {
    const hasRegionBridge =
      typeof window !== 'undefined' && Boolean(window.electronAPI?.region?.probe)
    if (!options?.skipPurchaseGuard && hasRegionBridge && shouldBlockPurchaseAction(action)) {
      const regionSnap = getAppRegionStateSnapshot()
      let isBound = Boolean(regionSnap.confirmed && regionSnap.accountLinked)
      try {
        const statusRes = await window.electronAPI?.deviceBind?.getStatus?.()
        if (statusRes && statusRes.success) {
          isBound = Boolean(statusRes.bound)
        }
      } catch (err) {
        logger.warn(
          LogCategory.RENDERER,
          '[MarketingLink] 查询设备绑定状态失败，沿用区域快照判定:',
          err
        )
      }
      if (!isBound) {
        await guardAndOpenPurchaseAction(action, { isBound: false, skipActionCheck: true })
        return
      }
    }
    const urlStr = await getMarketingPricingUrl(action)
    console.log('[MarketingLink] Opening marketing pricing page:', urlStr)
    await openExternalLink(urlStr)
  } catch (error) {
    console.error('[MarketingLink] Failed to open marketing url:', error)
  }
}

export const IDENT_CODE_PATTERN = /^[A-Za-z0-9+/]{43}=$/

export const ENTERPRISE_PRODUCT_ID = 'ent_year' as const

/** 官方 Telegram 主账号（总联系账号 / 商务对接 / 客服支持） */
export const TELEGRAM_OFFICIAL_URL = 'https://t.me/Firefly_AI_Folder' as const
export const TELEGRAM_OFFICIAL_HANDLE = '@Firefly_AI_Folder' as const
/** 官方 Telegram 中文频道（频道底部「讨论」直达中文讨论组：萤核智能文件夹 Chat） */
export const TELEGRAM_CHANNEL_CN_URL = 'https://t.me/Firefly_AI_Folder_CN' as const
export const TELEGRAM_CHANNEL_CN_HANDLE = '@Firefly_AI_Folder_CN' as const
/** 官方 Telegram 国际频道（频道底部「Discuss」直达国际讨论组：Firefly_AI_Folder Chat） */
export const TELEGRAM_CHANNEL_INTL_URL = 'https://t.me/Firefly_AI_Folder_INTL' as const
export const TELEGRAM_CHANNEL_INTL_HANDLE = '@Firefly_AI_Folder_INTL' as const
/** 官方知乎圈子 */
export const ZHIHU_COMMUNITY_URL = 'https://www.zhihu.com/ring/2019089912897478826' as const
/** 官方 GitHub 开源桌面仓库 */
export const GITHUB_REPO_URL = 'https://github.com/Leonard-Li777/firefly-ai-folder-desktop' as const

/**
 * 按区域获取官方 Telegram 频道链接
 * cn -> https://t.me/Firefly_AI_Folder_CN
 * intl -> https://t.me/Firefly_AI_Folder_INTL
 */
export function getTelegramChannelUrl(region?: AppRegion): string {
  return (region ?? getAppRegion()) === 'cn' ? TELEGRAM_CHANNEL_CN_URL : TELEGRAM_CHANNEL_INTL_URL
}

/**
 * 按区域获取官方支持邮箱
 * cn -> support@iocn.cn
 * intl -> support@aifolder.net
 */
export function getSupportEmail(region?: AppRegion): string {
  return (region ?? getAppRegion()) === 'cn' ? 'support@iocn.cn' : 'support@aifolder.net'
}

/**
 * 严格 Base64 格式校验，必须先将 URL query 中的空格还原为 '+'，防止误杀
 */
export function validateIdentCode(raw: string | null | undefined): string | null {
  if (!raw) return null
  const clean = raw.trim().replace(/ /g, '+')
  return IDENT_CODE_PATTERN.test(clean) ? clean : null
}

export interface EnterprisePricingUrlOptions {
  region: AppRegion
  identCode: string
  forceProductionDomain?: boolean
}

/**
 * 构造企业版专属落地页 URL（纯同步函数，零网络请求）
 * 开发模式下总是使用本地 marketing-home 开发端口访问（默认本机局域网 IP 192.168.3.123 便于手机扫码联调）；非开发/打包模式下使用公网官网域名。
 */
export function buildEnterprisePricingUrl(options: EnterprisePricingUrlOptions): string {
  const validCode = validateIdentCode(options.identCode)
  if (!validCode) {
    throw new TypeError('Valid IdentCode is required to generate enterprise pricing URL')
  }

  const isDev = isDevMarketingMode()
  const origin = getSiteDomain(options.region).replace(/\/+$/, '')

  const params = new URLSearchParams({
    action: 'enterprise',
    tier: 'enterprise',
    product_id: ENTERPRISE_PRODUCT_ID,
    ident_code: validCode
  })
  const baseTarget = new URL(`${origin}/pricing?${params.toString()}#enterprise`)

  // 开发模式下，总是使用本地 marketing-home 的开发端口访问
  if (isDev) {
    return resolveDevMarketingUrl(baseTarget).toString()
  }

  return baseTarget.toString()
}

/**
 * 构造国际版客服邮件 mailto 链接
 */
export function buildSupportMailto(identCode: string): string {
  const validCode = validateIdentCode(identCode)
  const q = new URLSearchParams({
    subject: 'Enterprise Offline License Inquiry',
    body: `Hello Support Team,\n\nI would like to inquire about enterprise offline licensing.\nMachine Identifier:\n${validCode || '(Not Available)'}\n`
  })
  return `mailto:${getSupportEmail('intl')}?${q.toString()}`
}
