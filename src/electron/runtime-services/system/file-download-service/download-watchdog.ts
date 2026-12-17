/**
 * 通用文件下载与资源解压服务 — 三重看门狗、Range 206 响应校验与 Node 降级传输层
 */

import type {
  DownloadWatchdogOptions,
  IDownloadTransport,
  IDownloadTransportRequest
} from './types'

/**
 * 挂载连接、首字节 (TTFB) 与流传输停滞三重独立看门狗定时器
 * 支持连接池复用已连接 socket 检测，防 CONNECT 误报；在 error/abort/end 及 signal 时统一清理防泄漏。
 */
export function attachDownloadWatchdogs(
  req: any,
  opts: DownloadWatchdogOptions,
  onTimeout: (stage: 'CONNECT_TIMEOUT' | 'TTFB_TIMEOUT' | 'STALL_TIMEOUT') => void
): () => void {
  let settled = false
  let currentTimer: ReturnType<typeof setTimeout> | null = null
  let currentSocket: any = null
  let currentResponse: any = null

  const clearAll = () => {
    if (currentTimer) {
      clearTimeout(currentTimer)
      currentTimer = null
    }
    if (currentSocket) {
      if (typeof currentSocket.removeAllListeners === 'function') {
        currentSocket.removeAllListeners('connect')
        currentSocket.removeAllListeners('secureConnect')
      }
      currentSocket = null
    }
    if (currentResponse) {
      if (typeof currentResponse.removeAllListeners === 'function') {
        currentResponse.removeAllListeners('data')
        currentResponse.removeAllListeners('end')
      }
      currentResponse = null
    }
  }

  const arm = (ms: number, stage: 'CONNECT_TIMEOUT' | 'TTFB_TIMEOUT' | 'STALL_TIMEOUT') => {
    if (currentTimer) clearTimeout(currentTimer)
    currentTimer = setTimeout(() => {
      if (settled) return
      settled = true
      clearAll()
      // 先回调 onTimeout 锁定真实超时阶段，再中止请求，防止 req.abort() 同步触发 'abort' 事件抢先覆写为 ABORTED
      try {
        onTimeout(stage)
      } finally {
        try {
          if (typeof req.abort === 'function') req.abort()
        } catch {}
      }
    }, ms)
  }

  // 1. 启动独立连接超时看门狗
  arm(opts.connectTimeoutMs ?? 15000, 'CONNECT_TIMEOUT')

  if (typeof req.on === 'function') {
    req.on('socket', (socket: any) => {
      currentSocket = socket
      const startTtfb = () => {
        if (!settled) {
          // 2. 握手完成，启动独立首字节 (TTFB) 超时看门狗
          arm(opts.ttfbTimeoutMs ?? 15000, 'TTFB_TIMEOUT')
        }
      }

      // 连接池复用已连接 socket：直接进入 TTFB 阶段，防 CONNECT 误报
      if (socket && (socket.remoteAddress || socket.readyState === 'open')) {
        startTtfb()
        return
      }

      if (socket && typeof socket.once === 'function') {
        socket.once('connect', () => {
          if (socket.encrypted) {
            socket.once('secureConnect', startTtfb)
          } else {
            startTtfb()
          }
        })
      }
    })

    req.on('response', (response: any) => {
      currentResponse = response
      // 3. 响应头到达，启动流传输停滞看门狗
      arm(opts.stallTimeoutMs ?? 30000, 'STALL_TIMEOUT')
      if (typeof response.on === 'function') {
        response.on('data', () => {
          if (!settled) {
            arm(opts.stallTimeoutMs ?? 30000, 'STALL_TIMEOUT')
          }
        })
        response.on('end', () => {
          settled = true
          clearAll()
        })
      }
    })

    req.on('error', () => {
      settled = true
      clearAll()
    })
    req.on('abort', () => {
      settled = true
      clearAll()
    })
  }

  if (opts.signal) {
    if (opts.signal.aborted) {
      settled = true
      clearAll()
      try {
        if (typeof req.abort === 'function') req.abort()
      } catch {}
    } else {
      opts.signal.addEventListener(
        'abort',
        () => {
          settled = true
          clearAll()
          try {
            if (typeof req.abort === 'function') req.abort()
          } catch {}
        },
        { once: true }
      )
    }
  }

  return clearAll
}

/**
 * 校验分片下载响应的 Range 206 协议契约
 * 杜绝假 200/HTML 报错页或私网登录页污染 4MiB 块网格
 */
export function assertPartialResponse(
  res: any,
  start: number,
  end: number,
  expectedBytes?: number
): void {
  const statusCode = res.statusCode
  if (statusCode !== 206) {
    throw new Error(`RANGE_NOT_SUPPORTED: Expected HTTP 206, got ${statusCode}`)
  }

  const rawContentRange = res.headers?.['content-range'] || res.headers?.['Content-Range']
  const contentRange = Array.isArray(rawContentRange) ? rawContentRange[0] : rawContentRange
  if (contentRange && typeof contentRange === 'string') {
    const match = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
    if (match) {
      const actualStart = parseInt(match[1], 10)
      const actualEnd = parseInt(match[2], 10)
      const actualTotal = match[3] !== '*' ? parseInt(match[3], 10) : undefined

      if (actualStart !== start || actualEnd !== end) {
        throw new Error(
          `RANGE_MISMATCH: Requested bytes ${start}-${end}, got ${actualStart}-${actualEnd}`
        )
      }
      if (expectedBytes && actualTotal && actualTotal !== expectedBytes) {
        throw new Error(`RANGE_TOTAL_MISMATCH: Expected total ${expectedBytes}, got ${actualTotal}`)
      }
    }
  }

  const rawLength = res.headers?.['content-length'] || res.headers?.['Content-Length']
  const contentLength = rawLength
    ? parseInt(Array.isArray(rawLength) ? rawLength[0] : rawLength, 10)
    : undefined
  const expectedBlockLen = end - start + 1
  if (contentLength !== undefined && !isNaN(contentLength) && contentLength !== expectedBlockLen) {
    throw new Error(
      `RANGE_LENGTH_MISMATCH: Expected block length ${expectedBlockLen}, got ${contentLength}`
    )
  }
}

export function createNodeFallbackTransport(): IDownloadTransport {
  return createMultiSocketHttpTransport({ maxSockets: 8 })
}

export interface MultiSocketHttpTransport extends IDownloadTransport {
  destroy: () => void
}

/**
 * Node.js 原生多独立 TCP 连接 HTTP/1.1 传输层（Win / macOS / Linux 三端通用）：
 * - 通过独立 http.Agent / https.Agent（keepAlive + maxSockets）强制为并发分片建立多条独立 TCP 连接，
 *   绕开 Chromium/Electron net.request 对同域名走 HTTP/2 单 TCP 复用导致的丢包队头阻塞（HoL Blocking）；
 * - 支持 301/302/303/307/308 自动重定向并透传 Range 头（兼容 GitHub Releases -> objects.githubusercontent.com）；
 * - 完整透传 socket / response / error / abort 事件，无缝兼容三重看门狗。
 */
export function isPrivateOrLoopbackHostForDownload(hostname: string): boolean {
  if (!hostname || typeof hostname !== 'string') return true
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  h = h.replace(/\.$/, '')
  if (!h) return true
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'ip6-localhost' ||
    h === 'ip6-loopback' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '0:0:0:0:0:0:0:0'
  ) {
    return true
  }
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7)
    if (mapped.includes('.')) return isPrivateOrLoopbackHostForDownload(mapped)
    const parts = mapped.split(':')
    if (parts.length === 2) {
      const hi = Number.parseInt(parts[0], 16)
      const lo = Number.parseInt(parts[1], 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isPrivateOrLoopbackHostForDownload(
          `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
        )
      }
    }
    return true
  }
  if (h.includes(':')) {
    const firstHextet = h.split(':')[0] || ''
    if (/^f[cd][0-9a-f]{0,2}$/.test(firstHextet)) return true
    if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return true
    return false
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    const c = Number(m[3])
    const d = Number(m[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return true
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
  }
  return false
}

export function createMultiSocketHttpTransport(
  opts: { maxSockets?: number; maxRedirects?: number; httpsOnly?: boolean } = {}
): MultiSocketHttpTransport {
  const http = require('node:http')
  const https = require('node:https')
  const { EventEmitter } = require('node:events')

  const maxSockets = Math.max(1, opts.maxSockets ?? 8)
  const maxRedirects = Math.max(0, opts.maxRedirects ?? 5)
  const httpsOnly = Boolean(opts.httpsOnly)
  const httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets,
    maxFreeSockets: maxSockets
  })
  const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets,
    maxFreeSockets: maxSockets
  })

  return {
    request(options: {
      url: string
      method?: string
      headers?: Record<string, string>
    }): IDownloadTransportRequest {
      const emitter = new EventEmitter()
      let currentReq: any = null
      let aborted = false
      let ended = false

      const sendRequest = (targetUrl: string, redirectDepth: number) => {
        if (aborted) return
        let urlObj: URL
        try {
          urlObj = new URL(targetUrl)
        } catch (err) {
          emitter.emit('error', err)
          return
        }
        const isHttps = urlObj.protocol === 'https:'
        if (httpsOnly && (!isHttps || isPrivateOrLoopbackHostForDownload(urlObj.hostname))) {
          const err: any = new Error(`ERR_UNSAFE_REDIRECT: blocked URL ${targetUrl}`)
          err.errorCode = 'ERR_UNSAFE_REDIRECT'
          err.nonRetryable = true
          emitter.emit('error', err)
          return
        }
        const client = isHttps ? https : http
        const agent = isHttps ? httpsAgent : httpAgent

        const req = client.request(targetUrl, {
          method: options.method || 'GET',
          headers: options.headers,
          agent
        })
        currentReq = req

        req.on('socket', (socket: any) => {
          if (!aborted) emitter.emit('socket', socket)
        })

        req.on('response', (res: any) => {
          if (aborted) {
            try {
              res.resume()
            } catch {}
            return
          }
          const status = res.statusCode || 0
          const locationHeader = res.headers?.location
          const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
          if ([301, 302, 303, 307, 308].includes(status) && location) {
            try {
              res.resume()
            } catch {}
            if (redirectDepth >= maxRedirects) {
              const err: any = new Error(`ERR_TOO_MANY_REDIRECTS: exceeded ${maxRedirects}`)
              err.errorCode = 'ERR_TOO_MANY_REDIRECTS'
              err.nonRetryable = true
              emitter.emit('error', err)
              return
            }
            let nextUrl: string
            try {
              nextUrl = new URL(location, targetUrl).toString()
            } catch (err) {
              emitter.emit('error', err)
              return
            }
            sendRequest(nextUrl, redirectDepth + 1)
            return
          }
          emitter.emit('response', res)
        })

        req.on('error', (err: any) => {
          if (!aborted) emitter.emit('error', err)
        })

        req.end()
      }

      const transportReq: IDownloadTransportRequest = {
        on(event: string, listener: any) {
          emitter.on(event, listener)
          return this
        },
        end() {
          if (ended || aborted) return
          ended = true
          sendRequest(options.url, 0)
        },
        abort() {
          if (aborted) return
          aborted = true
          emitter.emit('abort')
          try {
            currentReq?.destroy()
          } catch {}
        }
      }

      return transportReq
    },
    destroy() {
      try {
        httpAgent.destroy()
      } catch {}
      try {
        httpsAgent.destroy()
      } catch {}
    }
  }
}
