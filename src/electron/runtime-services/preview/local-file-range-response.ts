/**
 * 本地文件 HTTP 206 Range 流式响应构造器
 *
 * 背景：Electron 45 中 `net.fetch('file:///...', { headers: { Range } })` 会忽略 Range 请求头，
 * 始终返回 HTTP 200 且缺失 `Content-Length` 与 `Content-Range`，导致 Chromium `<video>` / `<audio>`
 * 无法定位 MP4 `moov` 元数据与跳帧（表现为黑屏 `0:00 / 0:00` 及反复重载闪动）。
 *
 * 本模块直接基于 `fs.createReadStream` 按字节区间切片输出标准 RFC 9110 / 7233 响应（200 / 206 / 416 / HEAD），
 * 并在 Web `ReadableStream` 取消或 `AbortSignal` 触发时立即 `destroy()` 底层流以释放 Windows 文件句柄。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

const MIME_BY_EXT: Record<string, string> = {
  // 视频
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.3gp': 'video/3gpp',
  // 音频
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.wma': 'audio/x-ms-wma',
  // 图片
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  // 文档与常见预览资产
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm'
}

export function resolveLocalMediaMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export interface ParsedByteRange {
  start: number
  end: number
}

export type ParseByteRangeResult =
  { kind: 'ok'; range: ParsedByteRange } | { kind: 'ignore' } | { kind: 'unsatisfiable' }

/**
 * 解析单范围 RFC 9110 §14.1.2（原 RFC 7233）`Range: bytes=...` 请求头。
 * - 先做语法校验：非 `bytes=`、语法无效或多范围（含逗号）返回 `ignore`，按规范回落 200 完整响应；
 * - 合法语法再结合 `BigInt` 与 `fileSize` 判定：空文件、越界或反转返回 `unsatisfiable`（416），
 *   合法超大 `end` 钳位至 `fileSize - 1` 返回 `ok`（206）。
 */
export function parseByteRangeHeader(
  rangeHeader: string | null,
  fileSize: number
): ParseByteRangeResult {
  if (!rangeHeader) return { kind: 'ignore' }
  const trimmed = rangeHeader.trim()
  if (!/^bytes=/i.test(trimmed)) return { kind: 'ignore' }

  const spec = trimmed.slice(6).trim()
  if (!spec || spec.includes(',')) return { kind: 'ignore' }

  const dashIdx = spec.indexOf('-')
  if (dashIdx === -1) return { kind: 'ignore' }

  const startStr = spec.slice(0, dashIdx).trim()
  const endStr = spec.slice(dashIdx + 1).trim()

  // 至少一端必须有数字
  if (startStr === '' && endStr === '') return { kind: 'ignore' }
  if (startStr !== '' && !/^\d+$/.test(startStr)) return { kind: 'ignore' }
  if (endStr !== '' && !/^\d+$/.test(endStr)) return { kind: 'ignore' }

  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    return { kind: 'unsatisfiable' }
  }
  const sizeBig = BigInt(fileSize)

  // 后缀范围：bytes=-<suffixLength>
  if (startStr === '') {
    const suffixBig = BigInt(endStr)
    if (suffixBig <= 0n) {
      return { kind: 'unsatisfiable' }
    }
    const startBig = suffixBig >= sizeBig ? 0n : sizeBig - suffixBig
    return { kind: 'ok', range: { start: Number(startBig), end: fileSize - 1 } }
  }

  const startBig = BigInt(startStr)
  if (startBig >= sizeBig) {
    return { kind: 'unsatisfiable' }
  }

  // 开放尾部范围：bytes=<start>-
  if (endStr === '') {
    return { kind: 'ok', range: { start: Number(startBig), end: fileSize - 1 } }
  }

  const endBig = BigInt(endStr)
  if (endBig < startBig) {
    return { kind: 'unsatisfiable' }
  }

  const clampedEndBig = endBig >= sizeBig ? sizeBig - 1n : endBig
  return { kind: 'ok', range: { start: Number(startBig), end: Number(clampedEndBig) } }
}

function toAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new DOMException(
    typeof reason === 'string' && reason ? reason : 'The operation was aborted.',
    'AbortError'
  )
}

/**
 * 分类本地文件 `stat` / `realpath` 失败的系统错误码，避免裸 `catch {}` 静默吞掉权限/句柄/IO 故障。
 */
export function classifyLocalFileFsError(error: unknown): {
  status: 403 | 404 | 500
  code: string
  shouldWarn: boolean
} {
  const code =
    typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : 'UNKNOWN'
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return { status: 404, code, shouldWarn: false }
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return { status: 403, code, shouldWarn: true }
  }
  return { status: 500, code, shouldWarn: true }
}

/**
 * 将 Node `fs.ReadStream` 封装为支持背压、多路 `AbortSignal` 联动与确定性句柄释放的 Web `ReadableStream`。
 */
function createAbortableFileReadableStream(
  filePath: string,
  options?: { start?: number; end?: number; signals?: AbortSignal[] }
): ReadableStream<Uint8Array> {
  const activeSignals = (options?.signals ?? []).filter(Boolean)
  let nodeStream: fs.ReadStream | null = null
  let destroyPromise: Promise<void> | null = null
  let closed = false
  const abortCleanups: Array<() => void> = []

  const detachSignals = () => {
    while (abortCleanups.length > 0) {
      const fn = abortCleanups.pop()
      fn?.()
    }
  }

  const destroyNodeStream = (): Promise<void> => {
    if (destroyPromise) return destroyPromise
    detachSignals()
    const stream = nodeStream
    nodeStream = null
    if (!stream || stream.closed) {
      destroyPromise = Promise.resolve()
      return destroyPromise
    }
    destroyPromise = new Promise<void>(resolve => {
      const noop = () => {}
      const onClose = () => {
        stream.off('close', onClose)
        stream.off('error', noop)
        resolve()
      }
      // 以 close 事件作为底层 fd 释放完成的唯一信号，挂空 error 监听避免销毁期未捕获异常
      stream.once('close', onClose)
      stream.on('error', noop)
      if (!stream.destroyed) {
        stream.destroy()
      }
      if (stream.closed) {
        onClose()
      }
    })
    return destroyPromise
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const alreadyAborted = activeSignals.find(s => s.aborted)
      if (alreadyAborted) {
        closed = true
        controller.error(toAbortError(alreadyAborted))
        return
      }

      const streamOpts: { start?: number; end?: number; highWaterMark: number } = {
        highWaterMark: 256 * 1024
      }
      if (typeof options?.start === 'number') streamOpts.start = options.start
      if (typeof options?.end === 'number') streamOpts.end = options.end

      const stream = fs.createReadStream(filePath, streamOpts)
      nodeStream = stream

      stream.on('data', chunk => {
        if (closed) return
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        try {
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            stream.pause()
          }
        } catch {
          closed = true
          void destroyNodeStream()
        }
      })

      stream.on('end', () => {
        if (closed) return
        closed = true
        detachSignals()
        nodeStream = null
        try {
          controller.close()
        } catch {}
      })

      stream.on('error', err => {
        if (closed) return
        closed = true
        detachSignals()
        nodeStream = null
        try {
          controller.error(err)
        } catch {}
      })

      for (const sig of activeSignals) {
        const onAbort = () => {
          if (closed) return
          closed = true
          // 先等待底层 fs.ReadStream 触发 close 释放 Windows 文件句柄，再向消费侧抛出 AbortError
          void destroyNodeStream().finally(() => {
            try {
              controller.error(toAbortError(sig))
            } catch {}
          })
        }
        sig.addEventListener('abort', onAbort, { once: true })
        abortCleanups.push(() => sig.removeEventListener('abort', onAbort))
      }
    },
    pull() {
      if (nodeStream && !closed && nodeStream.isPaused()) {
        nodeStream.resume()
      }
    },
    cancel() {
      closed = true
      return destroyNodeStream()
    }
  })
}

export interface CreateLocalFileRangeResponseOptions {
  request: Request
  filePath: string
  stat: fs.Stats
  extraHeaders?: Record<string, string>
  signal?: AbortSignal
}

/**
 * 为受控本地文件构造标准流式 HTTP Response（支持 Range / 206 / 416 / HEAD，自动联动 `request.signal`）。
 */
export function createLocalFileRangeResponse({
  request,
  filePath,
  stat,
  extraHeaders = {},
  signal
}: CreateLocalFileRangeResponseOptions): Response {
  const fileSize = stat.size
  const isHead = request.method.toUpperCase() === 'HEAD'
  const rangeResult = parseByteRangeHeader(request.headers.get('range'), fileSize)
  const signals: AbortSignal[] = []
  if (signal) signals.push(signal)
  if (request.signal && request.signal !== signal) signals.push(request.signal)

  const headers = new Headers(extraHeaders)
  headers.set('Content-Type', resolveLocalMediaMimeType(filePath))
  headers.set('Accept-Ranges', 'bytes')
  headers.set('Last-Modified', stat.mtime.toUTCString())

  if (rangeResult.kind === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${fileSize}`)
    headers.set('Content-Length', '0')
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers
    })
  }

  if (rangeResult.kind === 'ok') {
    const { start, end } = rangeResult.range
    const chunkLength = end - start + 1
    headers.set('Content-Range', `bytes ${start}-${end}/${fileSize}`)
    headers.set('Content-Length', String(chunkLength))

    if (isHead) {
      return new Response(null, {
        status: 206,
        statusText: 'Partial Content',
        headers
      })
    }

    const body = createAbortableFileReadableStream(filePath, { start, end, signals })
    return new Response(body, {
      status: 206,
      statusText: 'Partial Content',
      headers
    })
  }

  // 完整响应（无 Range 头或非单范围）
  headers.set('Content-Length', String(fileSize))
  if (isHead || fileSize === 0) {
    return new Response(null, {
      status: 200,
      statusText: 'OK',
      headers
    })
  }

  const body = createAbortableFileReadableStream(filePath, { signals })
  return new Response(body, {
    status: 200,
    statusText: 'OK',
    headers
  })
}
