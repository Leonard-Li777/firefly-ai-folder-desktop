/**
 * 并发连通性与区域探针服务（Spec v2.0 §2.4 / §3.2 / Ticket 03）
 *
 * 全系统唯一网络连通性与区域建议探针（Single-Flight，1500ms 并发硬超时）：
 * - 并发 HEAD（redirect: 'manual'）探测国内/国际业务健康端点，405/501 回退 GET 一次；
 * - 校验同域重定向或业务特征响应头/JSON，防校园网/酒店 Captive Portal 误判；
 * - 时区白名单（仅中国大陆 5 时区归 'cn'，且 Asia/Shanghai + zh-HK/MO/TW 纠偏为 'intl'）；
 * - 离线结果 TTL = 0（永不缓存），在线结果 TTL = 60s（命中缓存不入 single-flight）；
 * - force: true 跳过在线缓存但复用在途真实探测；与 DOWNLOAD_MIRROR 写入彻底解耦。
 */

import { app } from 'electron'
import { logger, LogCategory } from '@firefly/shared'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import { nativeFetch } from '../../utils/native-network'
import {
  allocateProbeSeq,
  getDevRegionSimulationConfig,
  setLatestRegionProbeResult,
  type AppRegion
} from '../../main/worktree-env'

export interface RegionProbeResult {
  online: boolean
  cnReachable: boolean
  intlReachable: boolean
  timezoneRegion: AppRegion
  suggestedRegion: AppRegion
  rawTimeZone: string
  probedAt: number
  timeoutOccurred?: boolean
  cnTimedOut?: boolean
  intlTimedOut?: boolean
}

export interface ProbeResponseLike {
  status: number
  headers: {
    get(name: string): string | null
  }
}

export type ProbeFetchFn = (
  url: string,
  init: { method: 'HEAD' | 'GET'; redirect: 'manual'; signal: AbortSignal }
) => Promise<ProbeResponseLike>

export interface RegionProbeDeps {
  fetchFn?: ProbeFetchFn
  getTimeZone?: () => string
  getLocale?: () => string
  now?: () => number
  timeoutMs?: number
  onlineCacheTtlMs?: number
  cnEndpoints?: string[]
  intlEndpoints?: string[]
}

const DEFAULT_PROBE_TIMEOUT_MS = 3_500
const DEFAULT_ONLINE_CACHE_TTL_MS = 60_000

/** 中国大陆时区白名单（Spec §3.2）：仅以下 5 个时区归 'cn'，其余含港澳台/海外/UTC 一律归 'intl' */
const CN_MAINLAND_TIMEZONES = new Set<string>([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar'
])

/** 港澳台 locale 纠偏集合（修正 Windows 港澳默认中国标准时间 Asia/Shanghai 偏差） */
const HK_MO_TW_LOCALE_RE = /^zh-(hk|mo|tw)\b/i

const DEFAULT_CN_ENDPOINTS = [
  'https://download.iocn.cn/firefly-ai-folder/latest.json',
  'https://aifolder.iocn.cn/robots.txt'
]

const DEFAULT_INTL_ENDPOINTS = ['https://api.github.com']

/**
 * 纯函数：基于时区白名单与 locale 纠偏计算本地时区建议区域（Spec §3.2）
 */
export function resolveTimezoneRegion(timeZone?: string, locale?: string): AppRegion {
  const tz = (timeZone ?? '').trim()
  if (!CN_MAINLAND_TIMEZONES.has(tz)) {
    return 'intl'
  }
  if (tz === 'Asia/Shanghai' && locale && HK_MO_TW_LOCALE_RE.test(locale.trim())) {
    return 'intl'
  }
  return 'cn'
}

/**
 * 纯函数：根据双侧可达性与时区结果执行确定性仲裁（恒满足 Spec §3.2 两条不变量）
 */
export function arbitrateRegionProbe(params: {
  cnReachable: boolean
  intlReachable: boolean
  timezoneRegion: AppRegion
  rawTimeZone?: string
  probedAt: number
  timeoutOccurred: boolean
  cnTimedOut?: boolean
  intlTimedOut?: boolean
}): RegionProbeResult {
  const online = params.cnReachable || params.intlReachable
  const suggestedRegion: AppRegion =
    params.cnReachable && !params.intlReachable
      ? 'cn'
      : params.intlReachable && !params.cnReachable
        ? 'intl'
        : params.timezoneRegion

  return {
    online,
    cnReachable: params.cnReachable,
    intlReachable: params.intlReachable,
    timezoneRegion: params.timezoneRegion,
    suggestedRegion,
    rawTimeZone: params.rawTimeZone ?? '',
    probedAt: params.probedAt,
    timeoutOccurred: params.timeoutOccurred,
    ...(params.cnTimedOut !== undefined ? { cnTimedOut: params.cnTimedOut } : {}),
    ...(params.intlTimedOut !== undefined ? { intlTimedOut: params.intlTimedOut } : {})
  }
}

function getHeaderCaseInsensitive(res: ProbeResponseLike, name: string): string {
  try {
    const hdrs: any = res.headers
    if (!hdrs) return ''
    if (typeof hdrs.get === 'function') {
      return String(hdrs.get(name) ?? '').trim()
    }
    const target = name.toLowerCase()
    for (const [k, v] of Object.entries(hdrs)) {
      if (k.toLowerCase() === target) {
        return (Array.isArray(v) ? (v[0] ?? '') : String(v ?? '')).trim()
      }
    }
    return ''
  } catch {
    return ''
  }
}

function extractRegistrableSuffix(hostname: string): string {
  const parts = hostname.toLowerCase().split('.').filter(Boolean)
  if (parts.length <= 2) return parts.join('.')
  return parts.slice(-2).join('.')
}

function isSameDomainRedirect(requestUrl: string, locationHeader: string): boolean {
  if (!locationHeader) return false
  try {
    const reqUrl = new URL(requestUrl)
    const locUrl = new URL(locationHeader, reqUrl)
    const reqHost = reqUrl.hostname.toLowerCase()
    const locHost = locUrl.hostname.toLowerCase()
    if (reqHost === locHost) return true
    return extractRegistrableSuffix(reqHost) === extractRegistrableSuffix(locHost)
  } catch {
    return false
  }
}

/**
 * 校验响应是否为真实业务健康端点（防校园网/酒店 Captive Portal 200 HTML 或跨域 302 误判）
 */
export function isAuthenticEndpointResponse(requestUrl: string, res: ProbeResponseLike): boolean {
  const status = res.status

  // 3xx 重定向：仅放行同域重定向，跨域 302/301/307（典型 Captive Portal）直接判伪
  if (status >= 300 && status < 400) {
    const location = getHeaderCaseInsensitive(res, 'location')
    return isSameDomainRedirect(requestUrl, location)
  }

  const contentType = getHeaderCaseInsensitive(res, 'content-type').toLowerCase()
  // Captive Portal 经常直接返回 200 text/html 登录页，业务健康端点绝不返回 HTML
  if (contentType.includes('text/html')) {
    return false
  }

  const server = getHeaderCaseInsensitive(res, 'server').toLowerCase()
  const hasKnownServiceHeader = Boolean(
    getHeaderCaseInsensitive(res, 'x-github-request-id') ||
    getHeaderCaseInsensitive(res, 'x-kong-proxy-latency') ||
    getHeaderCaseInsensitive(res, 'x-kong-upstream-latency') ||
    getHeaderCaseInsensitive(res, 'cf-ray') ||
    getHeaderCaseInsensitive(res, 'x-amz-request-id') ||
    getHeaderCaseInsensitive(res, 'x-oss-request-id') ||
    getHeaderCaseInsensitive(res, 'eo-log-uuid') ||
    getHeaderCaseInsensitive(res, 'eo-cache-status') ||
    getHeaderCaseInsensitive(res, 'x-nws-log-uuid') ||
    server.includes('github') ||
    server.includes('cloudflare') ||
    server.includes('kong') ||
    server.includes('supabase')
  )

  const isJsonContent = contentType.includes('application/json')

  // 2xx / 204：须具备 JSON Content-Type 或业务特征响应头（防止空白/伪造 200 误判）
  if (status >= 200 && status < 300) {
    return isJsonContent || hasKnownServiceHeader
  }

  // Supabase REST / Edge 健康端点未带 apikey 时可能返回 401/403 + JSON/Kong 头，同样证明业务真实可达
  if (status === 401 || status === 403) {
    return isJsonContent || hasKnownServiceHeader
  }

  return false
}

async function defaultFetch(
  url: string,
  init: { method: 'HEAD' | 'GET'; redirect: 'manual'; signal: AbortSignal }
): Promise<ProbeResponseLike> {
  const res = await nativeFetch(url, {
    method: init.method,
    redirect: init.redirect,
    signal: init.signal,
    responseType: 'text'
  })
  const rawHeaders = res.headers || {}
  const lowerMap = new Map<string, string>()
  for (const [k, v] of Object.entries(rawHeaders)) {
    lowerMap.set(k.toLowerCase(), Array.isArray(v) ? (v[0] ?? '') : String(v ?? ''))
  }
  return {
    status: res.status,
    headers: {
      get: (name: string) => lowerMap.get(name.toLowerCase()) ?? null
    }
  }
}

function getDefaultTimeZone(): string {
  const simTz = getDevRegionSimulationConfig()?.timeZone
  if (simTz) return simTz
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    return ''
  }
}

function getDefaultLocale(): string {
  const simLocale = getDevRegionSimulationConfig()?.locale
  if (simLocale) return simLocale
  try {
    if (typeof app !== 'undefined' && typeof app.getLocale === 'function') {
      return app.getLocale() || ''
    }
  } catch {}
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}

function buildDefaultCnEndpoints(): string[] {
  const endpoints: string[] = []
  const cnSupabase =
    process.env.VITE_SUPABASE_URL_CN ||
    (WORKSPACE_CONSTANTS as any)?.SUPABASE_URL_CN ||
    WORKSPACE_CONSTANTS.SUPABASE_URL
  if (cnSupabase && /^https?:\/\//i.test(cnSupabase)) {
    endpoints.push(`${cnSupabase.replace(/\/+$/, '')}/rest/v1/`)
  }
  endpoints.push(...DEFAULT_CN_ENDPOINTS)
  return Array.from(new Set(endpoints)).slice(0, 3)
}

function buildDefaultIntlEndpoints(): string[] {
  const endpoints: string[] = []
  const intlSupabase =
    process.env.VITE_SUPABASE_URL_INTL || (WORKSPACE_CONSTANTS as any)?.SUPABASE_URL_INTL
  if (intlSupabase && /^https?:\/\//i.test(intlSupabase)) {
    endpoints.push(`${intlSupabase.replace(/\/+$/, '')}/rest/v1/`)
  }
  endpoints.push(...DEFAULT_INTL_ENDPOINTS)
  return Array.from(new Set(endpoints))
}

interface SideProbeOutcome {
  reachable: boolean
  timedOut: boolean
  hitHost?: string
}

export class RegionDetectionService {
  private static instance: RegionDetectionService | null = null
  private deps: RegionProbeDeps
  private cachedOnlineResult: RegionProbeResult | null = null
  private lastProbeResult: RegionProbeResult | null = null
  private inFlightProbe: Promise<RegionProbeResult> | null = null
  private latestProbeSeq = 0
  private simProbeCursor = 0

  constructor(deps: RegionProbeDeps = {}) {
    this.deps = deps
  }

  static getInstance(): RegionDetectionService {
    if (!RegionDetectionService.instance) {
      RegionDetectionService.instance = new RegionDetectionService()
    }
    return RegionDetectionService.instance
  }

  /**
   * 仅供单测注入依赖与重置状态
   */
  public _configureForTesting(deps: RegionProbeDeps = {}): void {
    this.deps = deps
    this.cachedOnlineResult = null
    this.lastProbeResult = null
    this.inFlightProbe = null
    this.latestProbeSeq = 0
    this.simProbeCursor = 0
  }

  /**
   * 获取最近一次探测结果（向后兼容旧调用方，含 online/timestamp 字段）
   */
  public getLastResult():
    | (RegionProbeResult & {
        google: boolean
        baidu: boolean
        mirror: 'cn' | 'global'
        timestamp: number
      })
    | null {
    if (!this.lastProbeResult) return null
    return {
      ...this.lastProbeResult,
      google: this.lastProbeResult.intlReachable,
      baidu: this.lastProbeResult.cnReachable,
      mirror: this.lastProbeResult.suggestedRegion === 'cn' ? 'cn' : 'global',
      timestamp: this.lastProbeResult.probedAt
    }
  }

  /**
   * 执行并发连通性与区域探针（Spec §3.2 / Ticket 03）：
   * - 缓存命中（仅在线结果、60s TTL）直接返回，不入 single-flight；
   * - 离线结果 TTL = 0，永不缓存；
   * - force: true 跳过在线缓存，但复用正在进行的真实探测 Promise；
   * - 绝不写 DOWNLOAD_MIRROR 或 pendingAuthRegion，绝不 reject。
   */
  public async probe(options?: { force?: boolean }): Promise<RegionProbeResult> {
    const force = Boolean(options?.force)
    const now = (this.deps.now ?? Date.now)()
    const cacheTtlMs = this.deps.onlineCacheTtlMs ?? DEFAULT_ONLINE_CACHE_TTL_MS

    if (
      !force &&
      this.cachedOnlineResult &&
      this.cachedOnlineResult.online &&
      now - this.cachedOnlineResult.probedAt < cacheTtlMs
    ) {
      return this.cachedOnlineResult
    }

    if (this.inFlightProbe) {
      return this.inFlightProbe
    }

    const runPromise = this.executeRealProbe().finally(() => {
      if (this.inFlightProbe === runPromise) {
        this.inFlightProbe = null
      }
    })
    this.inFlightProbe = runPromise
    return runPromise
  }

  private async executeRealProbe(): Promise<RegionProbeResult> {
    const probeSeq = allocateProbeSeq()
    this.latestProbeSeq = Math.max(this.latestProbeSeq, probeSeq)
    const nowFn = this.deps.now ?? Date.now
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    const fetchFn = this.deps.fetchFn ?? defaultFetch
    const tz = (this.deps.getTimeZone ?? getDefaultTimeZone)()
    const locale = (this.deps.getLocale ?? getDefaultLocale)()
    const timezoneRegion = resolveTimezoneRegion(tz, locale)

    const cnEndpoints = this.deps.cnEndpoints ?? buildDefaultCnEndpoints()
    const intlEndpoints = this.deps.intlEndpoints ?? buildDefaultIntlEndpoints()

    // 仅非打包开发仿真模式：按序消费 FF_DEV_REGION_SIM.probeSequence，完整走通仲裁/缓存/代次链
    const sim = !this.deps.fetchFn ? getDevRegionSimulationConfig() : null
    if (sim?.probeSequence && sim.probeSequence.length > 0) {
      const stepIdx = Math.min(this.simProbeCursor, sim.probeSequence.length - 1)
      const step = sim.probeSequence[stepIdx]
      this.simProbeCursor += 1
      if (step.delayMs && step.delayMs > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, step.delayMs))
      }
      const probedAt = nowFn()
      const cnTimedOut = Boolean(step.cnTimedOut)
      const intlTimedOut = Boolean(step.intlTimedOut)
      const result = arbitrateRegionProbe({
        cnReachable: step.cnReachable,
        intlReachable: step.intlReachable,
        timezoneRegion,
        rawTimeZone: tz,
        probedAt,
        timeoutOccurred: cnTimedOut && intlTimedOut,
        cnTimedOut,
        intlTimedOut
      })
      this.lastProbeResult = result
      const isOwnTimezoneSideTimedOut =
        (result.timezoneRegion === 'cn' && Boolean(result.cnTimedOut)) ||
        (result.timezoneRegion === 'intl' && Boolean(result.intlTimedOut))
      if (probeSeq >= this.latestProbeSeq) {
        if (result.online && !isOwnTimezoneSideTimedOut) {
          this.cachedOnlineResult = result
        } else {
          this.cachedOnlineResult = null
        }
      }
      setLatestRegionProbeResult(result, probeSeq)
      logger.info(
        LogCategory.SYSTEM,
        `[RegionProbe][DEV-SIM step=${stepIdx + 1}/${sim.probeSequence.length}] online=${result.online}, cn=${result.cnReachable}, intl=${result.intlReachable}, cnTimedOut=${cnTimedOut}, intlTimedOut=${intlTimedOut}, tz=${tz || 'unknown'}(${locale || 'unknown'})->${result.timezoneRegion}, suggested=${result.suggestedRegion}`
      )
      return result
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()

    try {
      const [cnOutcome, intlOutcome] = await Promise.all([
        this.probeRegionSide(cnEndpoints, fetchFn, controller.signal, () => timedOut),
        this.probeRegionSide(intlEndpoints, fetchFn, controller.signal, () => timedOut)
      ])

      const probedAt = nowFn()
      const result = arbitrateRegionProbe({
        cnReachable: cnOutcome.reachable,
        intlReachable: intlOutcome.reachable,
        timezoneRegion,
        rawTimeZone: tz,
        probedAt,
        // 仅当双侧均未返回且因超时终止时置 timeoutOccurred = true
        timeoutOccurred: cnOutcome.timedOut && intlOutcome.timedOut,
        cnTimedOut: cnOutcome.timedOut,
        intlTimedOut: intlOutcome.timedOut
      })

      this.lastProbeResult = result
      const isOwnTimezoneSideTimedOut =
        (result.timezoneRegion === 'cn' && Boolean(result.cnTimedOut)) ||
        (result.timezoneRegion === 'intl' && Boolean(result.intlTimedOut))
      if (probeSeq >= this.latestProbeSeq) {
        if (result.online && !isOwnTimezoneSideTimedOut) {
          this.cachedOnlineResult = result
        } else {
          // 离线或本时区侧超时降级结果 TTL = 0，强制清空缓存避免后续误命中旧降级态
          this.cachedOnlineResult = null
        }
      }

      // 经单调序号槽回写完整探针快照（纯状态槽写入，冲突锁存统一由 resolveAppRegionState 仲裁）
      setLatestRegionProbeResult(result, probeSeq)

      logger.info(
        LogCategory.SYSTEM,
        `[RegionProbe] 并发探测完成: online=${result.online}, cn=${result.cnReachable}, intl=${result.intlReachable}, cnTimedOut=${Boolean(result.cnTimedOut)}, intlTimedOut=${Boolean(result.intlTimedOut)}, cnHitHost=${cnOutcome.hitHost || 'none'}, intlHitHost=${intlOutcome.hitHost || 'none'}, tz=${tz || 'unknown'}(${locale || 'unknown'})->${result.timezoneRegion}, suggested=${result.suggestedRegion}, timeoutOccurred=${result.timeoutOccurred}`
      )

      return result
    } catch (err) {
      const probedAt = nowFn()
      const fallback = arbitrateRegionProbe({
        cnReachable: false,
        intlReachable: false,
        timezoneRegion,
        rawTimeZone: tz,
        probedAt,
        timeoutOccurred: timedOut,
        cnTimedOut: timedOut,
        intlTimedOut: timedOut
      })
      this.lastProbeResult = fallback
      if (probeSeq >= this.latestProbeSeq) {
        this.cachedOnlineResult = null
      }
      setLatestRegionProbeResult(fallback, probeSeq)
      logger.warn(LogCategory.SYSTEM, '[RegionProbe] 探测异常，降级为离线态:', err)
      return fallback
    } finally {
      clearTimeout(timer)
      if (!controller.signal.aborted) {
        controller.abort()
      }
    }
  }

  private async probeRegionSide(
    endpoints: string[],
    fetchFn: ProbeFetchFn,
    parentSignal: AbortSignal,
    isTimedOut: () => boolean
  ): Promise<SideProbeOutcome> {
    if (endpoints.length === 0) {
      return { reachable: false, timedOut: false }
    }

    const sideController = new AbortController()
    const onParentAbort = () => {
      if (!sideController.signal.aborted) {
        sideController.abort()
      }
    }
    if (parentSignal.aborted) {
      sideController.abort()
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }

    try {
      return await new Promise<SideProbeOutcome>(resolve => {
        let settled = false
        let remaining = endpoints.length
        let anyTimedOut = false

        const finish = (outcome: SideProbeOutcome) => {
          if (settled) return
          settled = true
          resolve(outcome)
        }

        for (const url of endpoints) {
          void this.probeSingleEndpoint(url, fetchFn, sideController.signal, isTimedOut)
            .catch(() => ({ reachable: false, timedOut: isTimedOut() }))
            .then(outcome => {
              if (settled) return
              if (outcome.reachable) {
                let hitHost: string | undefined
                try {
                  hitHost = new URL(url).hostname
                } catch {
                  hitHost = url
                }
                if (!sideController.signal.aborted) {
                  sideController.abort()
                }
                finish({ reachable: true, timedOut: false, hitHost })
                return
              }
              if (outcome.timedOut) {
                anyTimedOut = true
              }
              remaining -= 1
              if (remaining === 0) {
                finish({ reachable: false, timedOut: anyTimedOut })
              }
            })
        }
      })
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  private async probeSingleEndpoint(
    url: string,
    fetchFn: ProbeFetchFn,
    signal: AbortSignal,
    isTimedOut: () => boolean
  ): Promise<SideProbeOutcome> {
    try {
      let res = await fetchFn(url, { method: 'HEAD', redirect: 'manual', signal })
      // 仅当远端不支持 HEAD (405 / 501) 时回退 GET 一次
      if (res.status === 405 || res.status === 501) {
        res = await fetchFn(url, { method: 'GET', redirect: 'manual', signal })
      }
      const authentic = isAuthenticEndpointResponse(url, res)
      if (!authentic) {
        logger.debug(
          LogCategory.SYSTEM,
          `[RegionProbe] 端点 ${url} 响应未通过真实性校验 (status=${res.status})，疑似 Captive Portal 或异常页`
        )
      }
      return { reachable: authentic, timedOut: false }
    } catch (err: any) {
      // 仅以父级超时标志判定 timedOut，避免同侧首达短路 sideController.abort() 的 AbortError 误标超时
      const abortedByTimeout = isTimedOut()
      logger.debug(
        LogCategory.SYSTEM,
        `[RegionProbe] 探测 ${url} 失败 (timedOut=${abortedByTimeout}): ${err?.message || err}`
      )
      return { reachable: false, timedOut: abortedByTimeout }
    }
  }
}

export const regionDetectionService = RegionDetectionService.getInstance()
