import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { nativeFetch } from '../../utils/native-network'
import fixPath from 'fix-path'
import { logger, LogCategory, isTestEnvironment } from '@firefly/shared'
import { ConfigOrchestrator } from '../../config/config-orchestrator'

// 在 macOS 和 Linux 上修复 PATH 环境变量
if (process.platform !== 'win32') {
  try {
    const fixPathFunc = typeof fixPath === 'function' ? fixPath : (fixPath as any).default
    if (typeof fixPathFunc === 'function') {
      fixPathFunc()
    }
  } catch (e) {
    console.error('Failed to fix PATH in SupabaseClientFactory:', e)
  }
}

/**
 * 全局代理状态管理 (利用 globalThis 跨模块共享)
 */
const getGlobalProxyState = () => {
  const g = globalThis as any
  if (!g._firefly_proxy_state) {
    g._firefly_proxy_state = {
      useProxy: false,
      lastSwitchTime: 0,
      consecutiveErrors: 0
    }
  }
  return g._firefly_proxy_state
}

const SWITCH_COOLDOWN = 15000 // 15秒内不重复切换
const ERROR_THRESHOLD = 1 // 1次网络错误即尝试切换

/**
 * 判断是否为网络连接相关的错误
 */
function isNetworkError(error: any): boolean {
  if (!error) return false
  const msg = (error.message || '').toLowerCase()
  const code = error.code || ''
  const name = error.name || ''

  return (
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('nativefetch') ||
    msg.includes('und_err_connect_timeout') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    code === 'PGRST301' ||
    name === 'ConnectTimeoutError' ||
    (name === 'TypeError' && msg.includes('fetch failed')) ||
    msg.includes('net::err')
  )
}

/**
 * 仅为非 PostgREST / 非 GoTrue Auth 端点（如 Edge Functions）追加 `_lang` 查询参数以隔离 CDN 缓存。
 * - PostgREST (`/rest/v1/*`) 会把未知查询参数当作列过滤器或 RPC 形参解析，
 *   追加 `_lang=zh-CN` 会触发 `failed to parse filter (zh-CN)` 400 错误；
 * - GoTrue Auth (`/auth/v1/*`) 严禁拼入 `_lang` 参数，避免干扰 OAuth/PKCE/OTP 端点参数校验。
 */
export function appendLangQueryIfSafe(input: any, language?: string): any {
  if (!language) return input
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : ''
  if (!rawUrl || /\/(rest|auth)\/v1(\/|$|\?)/i.test(rawUrl)) {
    return input
  }
  if (typeof input === 'string' && !input.includes('_lang=')) {
    const sep = input.includes('?') ? '&' : '?'
    return `${input}${sep}_lang=${encodeURIComponent(language)}`
  }
  if (input instanceof URL && !input.searchParams.has('_lang')) {
    const urlObj = new URL(input.toString())
    urlObj.searchParams.set('_lang', language)
    return urlObj.toString()
  }
  return input
}

/**
 * 隔离 Auth Client 专用内存 PKCE 存储接口（与 GoTrue SupportedStorage 对齐）
 */
export interface IsolatedAuthStorage {
  getItem(key: string): string | null | Promise<string | null>
  setItem(key: string, value: string): void | Promise<void>
  removeItem(key: string): void | Promise<void>
}

/**
 * 隔离 Auth Client 可选配置
 */
export interface IsolatedAuthClientOptions {
  /** 单次请求强制超时（毫秒），默认 30000ms */
  timeoutMs?: number
  /** 动态获取超时时间（毫秒），优先级高于静态 timeoutMs */
  getTimeoutMs?: () => number
  /** 动态获取短效用户 JWT（persistSession: false 时用于非 /auth/v1 RPC 注入 Bearer JWT） */
  getAccessToken?: () => string | null
  /** OAuth 默认走 'pkce'；Email OTP 发信与核验必须走 'implicit'（防止 GoTrue 给 OTP 加 pkce_ 前缀导致 verifyOtp 恒报过期） */
  flowType?: 'pkce' | 'implicit'
  /** 测试接缝：替换底层 nativeFetch 实现 */
  fetchImpl?: typeof nativeFetch
}

/**
 * 创建国际版认证专用隔离 Supabase Auth Client（不污染 RemoteConfigService 共享 Client）：
 * - 复用 Electron nativeFetch 系统代理封装（确保 PAC / Clash / 企业代理环境下授权不超时）
 * - 固定 PKCE + 内存 Storage + 禁持久化/禁自动刷新/禁 URL 检测
 * - 对 `/auth/v1` 路径显式排除 `_lang` 查询参数与 `x-device-token` 请求头
 * - 支持强制 30s 超时控制
 */
export function createIsolatedAuthClient(
  url: string,
  anonKey: string,
  pkceStorage: IsolatedAuthStorage,
  options?: IsolatedAuthClientOptions
): SupabaseClient {
  const fetchFn = options?.fetchImpl ?? nativeFetch
  const resolveTimeout = () => options?.getTimeoutMs?.() ?? options?.timeoutMs ?? 30_000

  const isolatedFetch = async (input: any, init: any) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : String(input || '')
    const isAuthPath = /\/auth\/v1(\/|$|\?)/i.test(rawUrl)

    // 规范化 Headers，严禁在 /auth/v1 注入 x-device-token；非 /auth/v1 路径优先注入短效用户 JWT
    const headers = new Headers(init?.headers)
    if (isAuthPath) {
      headers.delete('x-device-token')
    } else {
      const userAccessToken = options?.getAccessToken?.()
      if (userAccessToken) {
        headers.set('authorization', `Bearer ${userAccessToken}`)
      }
    }
    if (!headers.has('apikey') && anonKey) {
      headers.set('apikey', anonKey)
    }
    if (!headers.has('authorization') && anonKey) {
      headers.set('authorization', `Bearer ${anonKey}`)
    }

    // 隔离 Auth Client 绝不对 /auth/v1 或 /rest/v1 追加 _lang 参数
    const response = await fetchFn(rawUrl, {
      method: init?.method,
      headers,
      body: init?.body,
      signal: init?.signal,
      timeout: resolveTimeout(),
      responseType: 'text'
    })

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      json: async () => {
        if (!response.data) return null
        try {
          return JSON.parse(response.data as string)
        } catch {
          return response.data
        }
      },
      text: async () => (response.data as string) || '',
      headers: new Headers(response.headers as any)
    } as any
  }

  return createClient(url, anonKey, {
    auth: {
      flowType: options?.flowType ?? 'pkce',
      storage: pkceStorage,
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    },
    global: {
      fetch: isolatedFetch
    }
  })
}

/**
 * Supabase 客户端创建工厂，强制使用 Electron 原生网络堆栈
 */
export function createSupabaseClient(
  url: string,
  key: string,
  machineId?: string,
  signature?: string,
  language?: string
): SupabaseClient {
  if (!url || !key) {
    if (isTestEnvironment()) {
      return {} as any
    }
  }
  const baseHeaders = {
    'x-machine-id': machineId || '',
    'x-signature': signature || '',
    'x-language': language || 'zh-CN',
    'Accept-Language': language || 'zh-CN',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Pragma: 'no-cache',
    Expires: '0'
  }

  const state = getGlobalProxyState()
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy

  /**
   * 智能 Fetch 包装器 - 始终使用 nativeFetch 以利用 Electron 的网络功能 (如自动系统代理)
   */
  const smartFetch = async (input: any, init: any) => {
    const executeFetch = async () => {
      const fetchOptions = { ...init }
      let deviceToken: string | undefined
      try {
        deviceToken = ConfigOrchestrator.getInstance().getValue('DEVICE_AUTH_TOKEN') as string
      } catch (e) {
        logger.warn(LogCategory.SUPABASE, '[SupabaseClientFactory] 读取 DEVICE_AUTH_TOKEN 失败:', e)
      }

      // 规范化 Headers 实例，杜绝因对 Headers 对象执行普通对象展开展开为 {} 导致 apikey 与 authorization 凭据丢失
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : ''
      const isAuthPath = /\/auth\/v1(\/|$|\?)/i.test(rawUrl)
      const headers = new Headers(init?.headers)
      if (deviceToken && !isAuthPath) {
        headers.set('x-device-token', deviceToken)
      } else if (isAuthPath) {
        headers.delete('x-device-token')
      }
      if (!headers.has('apikey') && key) {
        headers.set('apikey', key)
      }
      if (!headers.has('authorization') && key) {
        headers.set('authorization', `Bearer ${key}`)
      }
      if (machineId && !headers.has('x-machine-id')) {
        headers.set('x-machine-id', machineId)
      }
      if (signature && !headers.has('x-signature')) {
        headers.set('x-signature', signature)
      }
      fetchOptions.headers = headers

      let timeout = 60000
      try {
        timeout = ConfigOrchestrator.getInstance().getValue('AI_REQUEST_TIMEOUT') || 60000
      } catch (e) {
        // 忽略测试或未初始化时的错误
      }

      // 仅为非 PostgREST 端点拼上 _lang 参数，避免 PostgREST 将 _lang=zh-CN 当作列过滤器解析报错
      const targetUrl = appendLangQueryIfSafe(input, language)

      // 核心：使用 Electron 原生 net 模块，指定 text 类型以保留原始 JSON 双引号，避免 text() 返回无引号字符串导致客户端解析报错
      const response = await nativeFetch(targetUrl, {
        method: fetchOptions.method,
        headers: fetchOptions.headers,
        body: fetchOptions.body,
        signal: fetchOptions.signal,
        timeout,
        responseType: 'text'
      })

      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        json: async () => {
          if (!response.data) return null
          try {
            return JSON.parse(response.data as string)
          } catch (e) {
            return response.data
          }
        },
        text: async () => (response.data as string) || '',
        headers: new Headers(response.headers as any)
      } as any
    }

    try {
      return await executeFetch()
    } catch (err: any) {
      // 详细错误日志：捕获所有错误详情
      logger.error(LogCategory.SUPABASE, `SmartFetch 失败 (nativeFetch)`, {
        errName: err.name,
        errMessage: err.message,
        errStack: err.stack?.split('\n').slice(0, 6).join('\n'),
        url: input,
        proxy: envProxy || '未设置'
      })

      if (isNetworkError(err)) {
        const now = Date.now()
        state.consecutiveErrors++

        // 如果连续出错，且不在冷却期，尝试记录并重试
        if (
          state.consecutiveErrors >= ERROR_THRESHOLD &&
          now - state.lastSwitchTime > SWITCH_COOLDOWN
        ) {
          state.lastSwitchTime = now
          state.consecutiveErrors = 0

          logger.warn(
            LogCategory.SUPABASE,
            `Supabase Client: 网络请求失败，尝试重试。当前环境代理配置: ${envProxy || '未设置 (将使用系统默认)'}`,
            { url: input, error: err.message }
          )

          try {
            return await executeFetch()
          } catch (retryErr: any) {
            logger.error(LogCategory.SUPABASE, `SmartFetch 重试也失败`, {
              errName: retryErr?.name,
              errMessage: retryErr?.message,
              errStack: retryErr?.stack?.split('\n').slice(0, 6).join('\n'),
              url: input
            })
            throw retryErr
          }
        }
      }

      throw err
    }
  }

  const client = createClient(url, key, {
    global: {
      fetch: smartFetch,
      headers: baseHeaders
    }
  })

  ;(client as any).customFetch = smartFetch

  return client
}
