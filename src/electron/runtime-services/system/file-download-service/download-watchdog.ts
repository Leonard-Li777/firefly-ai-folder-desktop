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
      try {
        if (typeof req.abort === 'function') req.abort()
      } catch {}
      onTimeout(stage)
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
  const http = require('node:http')
  const https = require('node:https')

  return {
    request(options: {
      url: string
      method?: string
      headers?: Record<string, string>
    }): IDownloadTransportRequest {
      const urlObj = new URL(options.url)
      const client = urlObj.protocol === 'https:' ? https : http

      const req = client.request(options.url, {
        method: options.method || 'GET',
        headers: options.headers
      })

      const transportReq: IDownloadTransportRequest = {
        on(event: string, listener: any) {
          req.on(event, listener)
          return this
        },
        end() {
          req.end()
        },
        abort() {
          req.destroy()
        }
      }

      return transportReq
    }
  }
}
