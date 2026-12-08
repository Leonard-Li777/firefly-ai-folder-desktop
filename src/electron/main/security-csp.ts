/**
 * Electron 渲染进程 Content-Security-Policy 构建与开发态响应头注入器 (#130)
 *
 * 依据 docs/design/electron-websecurity-and-csp-research.md §4.2-§4.3：
 * - 严禁出现 'unsafe-eval'；
 * - 生产态 script-src 仅放行 'self' 'wasm-unsafe-eval'（支撑 Flyfish 7 类 WASM），严禁 'unsafe-inline'；
 * - 开发态按需放行 Vite HMR ('unsafe-inline' + 127.0.0.1 HTTP/WS)；
 * - 仅对自身渲染文档源注入，不覆盖 ff-preview:// 第三方沙箱 iframe 或外部 OAuth 回调页。
 */

import type { Session } from 'electron'

export interface BuildCspOptions {
  isDev: boolean
  /** 可选自定义 PostHog Origin（默认从 VITE_POSTHOG_HOST 解析；未配置或非法时返回空串，绝不越权放行） */
  posthogOrigin?: string
}

export function resolvePosthogOrigin(rawHost?: string): string {
  const candidate = (rawHost ?? process.env.VITE_POSTHOG_HOST ?? '').trim()
  if (!candidate) return ''
  try {
    const parsed = new URL(candidate)
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !parsed.origin ||
      parsed.origin === 'null'
    ) {
      return ''
    }
    return parsed.origin
  } catch {
    return ''
  }
}

/**
 * 构建开发态或生产态的 CSP 响应头字符串
 */
export function buildCspHeader(options: BuildCspOptions): string {
  const posthogOrigin = resolvePosthogOrigin(options.posthogOrigin)
  const posthogSuffix = posthogOrigin ? ` ${posthogOrigin}` : ''
  const scriptSrc = options.isDev
    ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'"
    : "script-src 'self' 'wasm-unsafe-eval'"
  const connectSrc = options.isDev
    ? `connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* blob: data: ff-media: ff-thumb: ff-preview: https://modelscope.cn https://huggingface.co${posthogSuffix}`
    : `connect-src 'self' blob: data: ff-media: ff-thumb: ff-preview: https://modelscope.cn https://huggingface.co${posthogSuffix}`

  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: ff-media: ff-thumb: ff-preview:",
    "font-src 'self' data:",
    "media-src 'self' blob: http://127.0.0.1:* ff-media: ff-thumb: ff-preview:",
    "worker-src 'self' blob:",
    connectSrc,
    "frame-src 'self' ff-preview: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'"
  ].join('; ')
}

const installedDevCspSessions = new WeakSet<Session>()

/**
 * 为开发态 Vite Dev Server 主文档响应注入开发态 CSP 响应头
 */
export function installDevCspHeaders(sess: Session, devRendererUrl?: string): void {
  if (!sess || !devRendererUrl || installedDevCspSessions.has(sess)) return

  let devOrigin = ''
  try {
    devOrigin = new URL(devRendererUrl).origin
  } catch {
    return
  }

  installedDevCspSessions.add(sess)
  const devCsp = buildCspHeader({ isDev: true })

  sess.webRequest.onHeadersReceived({ urls: [`${devOrigin}/*`] }, (details, callback) => {
    const responseHeaders = { ...(details.responseHeaders || {}) }
    // 清除大小写不一致的旧头后写入统一 CSP
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') {
        delete responseHeaders[key]
      }
    }
    responseHeaders['Content-Security-Policy'] = [devCsp]
    callback({ responseHeaders })
  })
}
