// @doc-anchor: docs/specs/intl-zero-cost-oauth-and-resend-auth-spec.md#36-桌面端-electron-接口与模块契约
import http from 'node:http'
import { logger, LogCategory } from '@firefly/shared'

/**
 * DEC-02 冻结：与 GOTRUE_URI_ALLOW_LIST 同源枚举的 20 个固定 Loopback 端口（43100~43119）
 * 严禁退回 http://127.0.0.1:* 通配符
 */
export const INTL_OAUTH_LOOPBACK_PORTS: readonly number[] = Array.from(
  { length: 20 },
  (_, i) => 43100 + i
)

export const DEEPLINK_REDIRECT_URI = 'firefly://auth/callback'

export interface OAuthCallbackParams {
  code?: string
  error?: string
}

export type LoopbackAcquireResult =
  | { mode: 'loopback'; port: number; redirectTo: string; server: http.Server }
  | { mode: 'deeplink'; redirectTo: string }

interface CallbackHtmlCopy {
  lang: string
  title: string
  headingSuccess: string
  bodySuccess: string
  headingError: string
  bodyError: string
}

/**
 * 主进程静态多语言回调页文案字典（渲染层 t() AST 宏不在主进程运行，禁加载外部 CDN）
 */
export const CALLBACK_HTML_COPY: Record<'zh' | 'en', CallbackHtmlCopy> = {
  zh: {
    lang: 'zh-CN',
    title: 'Firefly AI Folder - 登录完成',
    headingSuccess: '已收到授权结果',
    bodySuccess: '您可以关闭此页面并返回应用。',
    headingError: '登录未完成',
    bodyError: '您可以关闭此页面并返回应用重试。'
  },
  en: {
    lang: 'en',
    title: 'Firefly AI Folder - Sign-In Complete',
    headingSuccess: 'Authorization Received',
    bodySuccess: 'You can close this tab and return to the app.',
    headingError: 'Sign-In Not Completed',
    bodyError: 'You can close this tab and return to the app to try again.'
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 构建自包含多语言静态回调 HTML（零外部资源、零脚本依赖）
 */
export function buildCallbackHtml(locale: string, isError: boolean): string {
  const copy = locale.toLowerCase().startsWith('zh') ? CALLBACK_HTML_COPY.zh : CALLBACK_HTML_COPY.en
  const heading = isError ? copy.headingError : copy.headingSuccess
  const body = isError ? copy.bodyError : copy.bodySuccess
  const accent = isError ? '#dc2626' : '#16a34a'

  return `<!DOCTYPE html>
<html lang="${copy.lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(copy.title)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: flex; min-height: 100vh; align-items: center; justify-content: center; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 32px 28px; max-width: 420px; width: calc(100% - 32px); box-shadow: 0 8px 24px rgba(15, 23, 42, 0.08); text-align: center; }
    .dot { width: 12px; height: 12px; border-radius: 50%; background: ${accent}; display: inline-block; margin-bottom: 14px; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0; font-size: 14px; color: #475569; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <span class="dot" aria-hidden="true"></span>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(body)}</p>
  </div>
</body>
</html>`
}

/**
 * URL 日志脱敏：仅保留协议、主机与路径，严禁输出 query 中的 code / token / ident_code
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return '[invalid-url]'
  }
}

/**
 * 严格解析 OAuth 回调参数：
 * 仅接受单一非空 code 或单一 error（不可同时出现或重复）；既无 code 也无 error 时按 access_denied 结束
 */
export function extractOAuthCallbackParams(searchParams: URLSearchParams): OAuthCallbackParams {
  const rawCodes = searchParams.getAll('code')
  const rawErrors = searchParams.getAll('error')
  const nonEmptyCodes = rawCodes.map(v => v.trim()).filter(v => v.length > 0)
  const nonEmptyErrors = rawErrors.map(v => v.trim()).filter(v => v.length > 0)

  if (rawCodes.length === 1 && nonEmptyCodes.length === 1 && rawErrors.length === 0) {
    return { code: nonEmptyCodes[0] }
  }
  if (rawErrors.length === 1 && nonEmptyErrors.length === 1 && rawCodes.length === 0) {
    return { error: nonEmptyErrors[0] }
  }
  return { error: 'access_denied' }
}

/**
 * 立即关闭临时 Loopback HTTP Server 并断开全部 Keep-Alive 连接
 */
export function closeLoopbackServer(server?: http.Server): void {
  if (!server) return
  try {
    server.close()
  } catch {
    // 忽略已关闭异常
  }
  try {
    if (typeof (server as any).closeAllConnections === 'function') {
      ;(server as any).closeAllConnections()
    }
  } catch {
    // 忽略连接清理异常
  }
}

/**
 * 为已绑定成功的 Loopback HTTP Server 挂载严格请求校验器（§2.2）
 */
function attachLoopbackHandler(
  server: http.Server,
  port: number,
  getLocale: () => string,
  onCallback: (params: OAuthCallbackParams) => void
): void {
  const expectedHost = `127.0.0.1:${port}`
  let callbackHandled = false

  server.on('request', (req, res) => {
    const method = (req.method || '').toUpperCase()
    const host = String(req.headers.host || '')

    if (method !== 'GET') {
      res.writeHead(405, { Connection: 'close' })
      res.end()
      return
    }

    if (host !== expectedHost) {
      res.writeHead(403, { Connection: 'close' })
      res.end()
      return
    }

    let parsed: URL
    try {
      parsed = new URL(req.url || '/', `http://${expectedHost}`)
    } catch {
      res.writeHead(400, { Connection: 'close' })
      res.end()
      return
    }

    // 非 /auth/callback 路径（如浏览器自动请求的 /favicon.ico）直接返 204 且不 settle OAuth Promise
    if (parsed.pathname !== '/auth/callback') {
      res.writeHead(204, { Connection: 'close' })
      res.end()
      return
    }

    const callbackParams = extractOAuthCallbackParams(parsed.searchParams)
    const isError = !callbackParams.code
    const html = buildCallbackHtml(getLocale(), isError)

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      Connection: 'close'
    })

    res.end(html, () => {
      closeLoopbackServer(server)
    })

    if (callbackHandled) return
    callbackHandled = true

    onCallback(callbackParams)
  })
}

/**
 * 异步 Promise 尝试监听固定端口池 127.0.0.1:43100..43119：
 * - EADDRINUSE 顺延尝试下一端口
 * - EACCES / EPERM 或 20 端口全占立即降级为 firefly://auth/callback 深链模式
 */
export async function acquireLoopbackOrFallback(options: {
  createHttpServer: () => http.Server
  getLocale: () => string
  onCallback: (params: OAuthCallbackParams) => void
}): Promise<LoopbackAcquireResult> {
  const { createHttpServer, getLocale, onCallback } = options

  for (const port of INTL_OAUTH_LOOPBACK_PORTS) {
    const server = createHttpServer()

    const bindResult = await new Promise<'listening' | 'in_use' | 'fatal'>(resolve => {
      let settled = false
      const onListening = () => {
        if (settled) return
        settled = true
        server.removeListener('error', onError)
        resolve('listening')
      }
      const onError = (err: NodeJS.ErrnoException) => {
        if (settled) return
        settled = true
        server.removeListener('listening', onListening)
        if (err?.code === 'EADDRINUSE') {
          resolve('in_use')
        } else if (err?.code === 'EACCES' || err?.code === 'EPERM') {
          logger.warn(
            LogCategory.SYSTEM,
            `[IntlOAuthService] Loopback 端口 ${port} 遇权限拦截 (${err.code})，立即降级为深链模式`
          )
          resolve('fatal')
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            `[IntlOAuthService] Loopback 端口 ${port} 监听失败 (${err?.code || err?.message})，降级为深链模式`
          )
          resolve('fatal')
        }
      }

      server.once('listening', onListening)
      server.once('error', onError)

      try {
        server.listen(port, '127.0.0.1')
      } catch (syncErr: any) {
        onError(syncErr)
      }
    })

    if (bindResult === 'listening') {
      attachLoopbackHandler(server, port, getLocale, onCallback)
      return {
        mode: 'loopback',
        port,
        redirectTo: `http://127.0.0.1:${port}/auth/callback`,
        server
      }
    }

    closeLoopbackServer(server)

    if (bindResult === 'fatal') {
      return { mode: 'deeplink', redirectTo: DEEPLINK_REDIRECT_URI }
    }
  }

  logger.warn(
    LogCategory.SYSTEM,
    '[IntlOAuthService] 固定端口池 43100~43119 全部被占用，降级为 firefly://auth/callback 深链模式'
  )
  return { mode: 'deeplink', redirectTo: DEEPLINK_REDIRECT_URI }
}
