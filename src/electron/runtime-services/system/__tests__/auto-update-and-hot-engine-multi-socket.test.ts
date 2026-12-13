import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as http from 'http'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as crypto from 'crypto'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '4.1.1'),
    isPackaged: false
  },
  net: {
    request: vi.fn(),
    resolveProxy: vi.fn(async () => 'DIRECT')
  }
}))

import { attachMultiSocketDownloadAccelerator } from '../auto-update-multi-socket-executor'
import { fileDownloadService } from '../file-download-service'
import { createMultiSocketHttpTransport } from '../file-download-service/download-watchdog'
import { executeFixedBlockDownload } from '../file-download-service/fixed-block-downloader'
import { streamVerifySha512 } from '../file-download-service/fs-atomics'
import { EngineHotUpdateService } from '../engine-hot-update-service'

describe('AutoUpdate & HotEngine Multi-Socket HTTP/1.1 Acceleration', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-auto-update-ms-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('supports real HTTP/1.1 Range multi-socket download with SHA-512 verification via attachMultiSocketDownloadAccelerator', async () => {
    const payload = crypto.randomBytes(5 * 1024 * 1024 + 12345) // > 4MiB -> 2 blocks
    const expectedSha512 = crypto.createHash('sha512').update(payload).digest('base64')
    let rangeRequestCount = 0

    const server = http.createServer((req, res) => {
      const range = req.headers.range
      if (range) {
        rangeRequestCount++
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)
        if (!m) {
          res.writeHead(416)
          res.end()
          return
        }
        const start = Number(m[1])
        const end = Math.min(Number(m[2]), payload.length - 1)
        const slice = payload.subarray(start, end + 1)
        res.writeHead(206, {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Accept-Ranges': 'bytes'
        })
        res.end(slice)
        return
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) })
      res.end(payload)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/firefly-4.1.1-setup.exe`
    const dest = path.join(tmpDir, 'firefly-4.1.1-setup.exe')

    try {
      const origDownload = vi.fn(async () => dest)
      // 模拟真实 electron-updater 契约：downloadOptions 不含 size，由 updater.updateInfoAndProvider.info.files 提供
      const updater = {
        httpExecutor: { download: origDownload },
        updateInfoAndProvider: {
          info: {
            files: [
              {
                url: 'firefly-4.1.1-setup.exe',
                sha512: expectedSha512,
                size: payload.length
              }
            ]
          }
        }
      }
      const transport = createMultiSocketHttpTransport({ maxSockets: 4 })

      try {
        const installed = attachMultiSocketDownloadAccelerator(updater, {
          minBytesForChunked: 1024 * 1024,
          allowLoopback: true,
          downloadWithFixedBlocksFn: opts => executeFixedBlockDownload(opts, transport)
        })
        expect(installed).toBe(true)

        const progressEvents: Array<{ percent: number; transferred: number; total: number }> = []
        const resultPath = await updater.httpExecutor.download(new URL(url), dest, {
          sha512: expectedSha512,
          onProgress: (p: any) => progressEvents.push(p)
        })

        expect(resultPath).toBe(dest)
        expect(origDownload).not.toHaveBeenCalled()
        expect(rangeRequestCount).toBeGreaterThanOrEqual(2)
        expect(fs.readFileSync(dest).equals(payload)).toBe(true)
        expect(progressEvents.length).toBeGreaterThan(0)
        expect(progressEvents[progressEvents.length - 1].transferred).toBe(payload.length)
      } finally {
        transport.destroy()
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('bypasses accelerator for small metadata files and loopback URLs by default', async () => {
    const origDownload = vi.fn(async (_u: any, dest: string) => dest)
    const downloadFn = vi.fn()
    const updater = { httpExecutor: { download: origDownload } }

    attachMultiSocketDownloadAccelerator(updater, {
      downloadWithFixedBlocksFn: downloadFn
    })

    // Small file (< 8 MiB)
    await updater.httpExecutor.download('https://download.iocn.cn/cn.yml', '/tmp/cn.yml', {
      size: 2048
    })
    // Loopback URL even if large
    await updater.httpExecutor.download('http://127.0.0.1:8080/setup.exe', '/tmp/setup.exe', {
      size: 50 * 1024 * 1024
    })
    // Authenticated request header even if large
    await updater.httpExecutor.download('https://download.iocn.cn/setup.exe', '/tmp/setup2.exe', {
      size: 50 * 1024 * 1024,
      headers: { Authorization: 'Bearer token' }
    })

    expect(downloadFn).not.toHaveBeenCalled()
    expect(origDownload).toHaveBeenCalledTimes(3)
  })

  it('falls back seamlessly to native httpExecutor.download on failure, cleans partial files, and throws CancellationError on cancel', async () => {
    const dest = path.join(tmpDir, 'fallback.exe')
    const origDownload = vi.fn(async () => dest)
    const downloadFn = vi.fn(async () => {
      fs.writeFileSync(`${dest}.part`, 'partial-data')
      fs.writeFileSync(`${dest}.meta.json`, '{}')
      return {
        success: false,
        actualSha256: '',
        finalBytes: 0,
        errorCode: 'CHECKSUM_MISMATCH',
        errorMessage: 'sha512 mismatch'
      }
    })
    const updater = { httpExecutor: { download: origDownload } }

    attachMultiSocketDownloadAccelerator(updater, {
      minBytesForChunked: 1024,
      downloadWithFixedBlocksFn: downloadFn
    })

    const out = await updater.httpExecutor.download(
      'https://download.iocn.cn/firefly-4.1.1-setup.exe',
      dest,
      { size: 10 * 1024 * 1024, sha512: 'bad-sha512' }
    )

    expect(out).toBe(dest)
    expect(downloadFn).toHaveBeenCalledTimes(1)
    expect(origDownload).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(`${dest}.part`)).toBe(false)
    expect(fs.existsSync(`${dest}.meta.json`)).toBe(false)

    // Pre-cancelled token throws CancellationError
    await expect(
      updater.httpExecutor.download('https://download.iocn.cn/firefly-4.1.1-setup.exe', dest, {
        size: 10 * 1024 * 1024,
        cancellationToken: { cancelled: true }
      })
    ).rejects.toMatchObject({ name: 'CancellationError' })
  })

  it('streamVerifySha512 supports both Base64 and 128-char Hex digests', async () => {
    const samplePath = path.join(tmpDir, 'sample.bin')
    const data = Buffer.from('firefly-sha512-verification-sample')
    fs.writeFileSync(samplePath, data)

    const b64 = crypto.createHash('sha512').update(data).digest('base64')
    const hex = crypto.createHash('sha512').update(data).digest('hex')

    expect((await streamVerifySha512(samplePath, b64)).valid).toBe(true)
    expect((await streamVerifySha512(samplePath, hex.toUpperCase())).valid).toBe(true)
    expect((await streamVerifySha512(samplePath, 'invalid-b64')).valid).toBe(false)
  })

  it('EngineHotUpdateService defaultDownloadArchive delegates to fileDownloadService.downloadWithFixedBlocks when size & sha256 are provided', async () => {
    const spy = vi.spyOn(fileDownloadService, 'downloadWithFixedBlocks').mockResolvedValue({
      success: true,
      actualSha256: 'a'.repeat(64),
      finalBytes: 42_000_000
    })

    const svc = new EngineHotUpdateService({
      slotsRootDir: tmpDir
    }) as any

    const destPath = path.join(tmpDir, 'firefly-omni-v0.1.10-win32-x64.zip')
    await svc.defaultDownloadArchive('firefly-omni-v0.1.10-win32-x64.zip', destPath, {
      size: 42_000_000,
      sha256: 'a'.repeat(64)
    })

    expect(spy).toHaveBeenCalledTimes(1)
    const callArg = spy.mock.calls[0][0]
    expect(callArg.destPath).toBe(destPath)
    expect(callArg.expectedBytes).toBe(42_000_000)
    expect(callArg.expectedSha256).toBe('a'.repeat(64))
    expect(callArg.urls).toHaveLength(2)
    expect(callArg.urls[0]).toContain('download.iocn.cn/firefly-resources/firefly-omni-v0.1.10-win32-x64.zip')
    expect(callArg.urls[1]).toContain('github.com/Leonard-Li777/firefly-resources/releases/download/resources/firefly-omni-v0.1.10-win32-x64.zip')
  })
})
