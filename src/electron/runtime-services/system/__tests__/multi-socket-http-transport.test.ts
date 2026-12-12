import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'

const mockNetRequest = vi.fn()
const mockResolveProxy = vi.fn<(_url: string) => Promise<string>>()

vi.mock('electron', () => ({
  net: {
    request: (...args: any[]) => mockNetRequest(...args)
  },
  session: {
    defaultSession: {
      resolveProxy: (url: string) => mockResolveProxy(url)
    }
  }
}))

import { createMultiSocketHttpTransport } from '../file-download-service/download-watchdog'
import { executeFixedBlockDownload } from '../file-download-service/fixed-block-downloader'

function startRangeServer(
  payload: Buffer,
  opts: { chunkDelayMs?: number } = {}
): Promise<{
  server: http.Server
  baseUrl: string
  getMaxConcurrentSockets: () => number
  getRedirectedRangeRequests: () => number
  close: () => Promise<void>
}> {
  return new Promise((resolve, reject) => {
    const activeSockets = new Set<string>()
    let maxConcurrentSockets = 0
    let redirectedRangeRequests = 0

    const server = http.createServer((req, res) => {
      const sockKey = `${req.socket.remoteAddress}:${req.socket.remotePort}`
      activeSockets.add(sockKey)
      if (activeSockets.size > maxConcurrentSockets) {
        maxConcurrentSockets = activeSockets.size
      }
      res.on('close', () => {
        activeSockets.delete(sockKey)
      })

      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/file' })
        res.end()
        return
      }

      if (req.url === '/stall') {
        res.writeHead(206, {
          'Content-Range': `bytes 0-99/${payload.length}`,
          'Content-Length': '100'
        })
        res.write(payload.subarray(0, 10))
        // Keep open until aborted by client
        return
      }

      const rangeHeader = req.headers.range
      if (!rangeHeader) {
        res.writeHead(200, { 'Content-Length': String(payload.length) })
        res.end(payload)
        return
      }

      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)
      if (!match) {
        res.writeHead(416)
        res.end()
        return
      }

      const start = parseInt(match[1], 10)
      const end = parseInt(match[2], 10)
      const slice = payload.subarray(start, end + 1)
      if (req.url === '/file') {
        redirectedRangeRequests++
      }

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length),
        'Accept-Ranges': 'bytes'
      })

      if (opts.chunkDelayMs && opts.chunkDelayMs > 0) {
        setTimeout(() => {
          if (!res.destroyed) {
            res.end(slice)
          }
        }, opts.chunkDelayMs)
      } else {
        res.end(slice)
      }
    })

    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind test server'))
        return
      }
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getMaxConcurrentSockets: () => maxConcurrentSockets,
        getRedirectedRangeRequests: () => redirectedRangeRequests,
        close: () =>
          new Promise<void>(res => {
            server.closeAllConnections?.()
            server.close(() => res())
          })
      })
    })
  })
}

describe('createMultiSocketHttpTransport & fixed-block auto transport', () => {
  const savedProxyEnv: Record<string, string | undefined> = {}
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    for (const k of proxyKeys) {
      savedProxyEnv[k] = process.env[k]
      delete process.env[k]
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-multi-socket-'))
  })

  afterEach(() => {
    for (const k of proxyKeys) {
      if (savedProxyEnv[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = savedProxyEnv[k]
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('follows 302 redirects while preserving Range header and supports concurrent sockets', async () => {
    const payload = crypto.randomBytes(64 * 1024)
    const srv = await startRangeServer(payload, { chunkDelayMs: 40 })
    const transport = createMultiSocketHttpTransport({ maxSockets: 4 })

    try {
      const fetchRange = (url: string, start: number, end: number) =>
        new Promise<Buffer>((resolve, reject) => {
          const req = transport.request({
            url,
            method: 'GET',
            headers: { Range: `bytes=${start}-${end}` }
          })
          const chunks: Buffer[] = []
          req.on('response', res => {
            expect(res.statusCode).toBe(206)
            res.on('data', c => chunks.push(c))
            res.on('end', () => resolve(Buffer.concat(chunks)))
            res.on('error', reject)
          })
          req.on('error', reject)
          req.end()
        })

      const [partA, partB, partC] = await Promise.all([
        fetchRange(`${srv.baseUrl}/redirect`, 0, 16383),
        fetchRange(`${srv.baseUrl}/redirect`, 16384, 32767),
        fetchRange(`${srv.baseUrl}/redirect`, 32768, 49151)
      ])

      expect(partA.equals(payload.subarray(0, 16384))).toBe(true)
      expect(partB.equals(payload.subarray(16384, 32768))).toBe(true)
      expect(partC.equals(payload.subarray(32768, 49152))).toBe(true)
      expect(srv.getRedirectedRangeRequests()).toBe(3)
      expect(srv.getMaxConcurrentSockets()).toBeGreaterThanOrEqual(2)
    } finally {
      transport.destroy()
      await srv.close()
    }
  })

  it('emits abort and destroys in-flight request when abort() is called', async () => {
    const payload = crypto.randomBytes(1024)
    const srv = await startRangeServer(payload)
    const transport = createMultiSocketHttpTransport({ maxSockets: 2 })

    try {
      let abortedEvent = false
      await new Promise<void>((resolve, reject) => {
        const req = transport.request({
          url: `${srv.baseUrl}/stall`,
          method: 'GET',
          headers: { Range: 'bytes=0-99' }
        })
        req.on('abort', () => {
          abortedEvent = true
          resolve()
        })
        req.on('response', res => {
          res.on('data', () => {
            req.abort()
          })
        })
        req.on('error', reject)
        req.end()
      })
      expect(abortedEvent).toBe(true)
    } finally {
      transport.destroy()
      await srv.close()
    }
  })

  it('auto-selects multi-socket HTTP/1.1 transport when resolveProxy returns DIRECT', async () => {
    // 9 MiB -> 3 fixed 4 MiB blocks (4 + 4 + 1 MiB)
    const payload = crypto.randomBytes(9 * 1024 * 1024)
    const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex')
    const srv = await startRangeServer(payload, { chunkDelayMs: 50 })
    const destPath = path.join(tmpDir, 'plugin.tar.gz')

    mockResolveProxy.mockResolvedValue('DIRECT')

    try {
      const result = await executeFixedBlockDownload(
        {
          taskId: 'test-direct-multi-socket',
          urls: [`${srv.baseUrl}/redirect`],
          destPath,
          expectedBytes: payload.length,
          expectedSha256,
          maxConcurrency: 4,
          maxInflightBlocks: 4
        },
        null
      )

      expect(result.success).toBe(true)
      expect(result.actualSha256).toBe(expectedSha256)
      expect(result.finalBytes).toBe(payload.length)
      expect(mockNetRequest).not.toHaveBeenCalled()
      expect(srv.getMaxConcurrentSockets()).toBeGreaterThanOrEqual(2)
      expect(fs.readFileSync(destPath).equals(payload)).toBe(true)
    } finally {
      await srv.close()
    }
  })

  it('falls back to electron.net when resolveProxy reports a proxy', async () => {
    mockResolveProxy.mockResolvedValue('PROXY 127.0.0.1:7890')
    mockNetRequest.mockImplementation(() => {
      throw new Error('ELECTRON_NET_CALLED')
    })

    const destPath = path.join(tmpDir, 'proxied.bin')
    await expect(
      executeFixedBlockDownload(
        {
          taskId: 'test-proxy-fallback',
          urls: ['http://127.0.0.1:9/file'],
          destPath,
          expectedBytes: 1024,
          expectedSha256: '0'.repeat(64),
          maxConcurrency: 2,
          maxInflightBlocks: 2
        },
        null
      )
    ).rejects.toThrow('ELECTRON_NET_CALLED')

    expect(mockNetRequest).toHaveBeenCalled()
  })
})
