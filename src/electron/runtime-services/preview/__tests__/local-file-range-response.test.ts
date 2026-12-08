// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('electron', () => ({
  default: {
    protocol: { handle: vi.fn() },
    app: { isPackaged: false, getPath: () => os.tmpdir() }
  },
  protocol: { handle: vi.fn() },
  app: { isPackaged: false, getPath: () => os.tmpdir() }
}))

vi.mock('../../../main/region-lifecycle', () => ({
  isDatabaseGateReady: () => true
}))

vi.mock('../../database/database-service', () => ({
  databaseService: {
    getWorkspaceDirectoriesWithStats: vi.fn(async () => []),
    onWorkspaceWhitelistChanged: vi.fn(() => () => undefined)
  }
}))

vi.mock('../../filesystem/thumbnail-service', () => ({
  thumbnailService: {
    getThumbnailDirPath: vi.fn(() => os.tmpdir())
  }
}))

import { logger } from '@firefly/shared'
import {
  classifyLocalFileFsError,
  parseByteRangeHeader,
  resolveLocalMediaMimeType,
  createLocalFileRangeResponse
} from '../local-file-range-response'
import { LocalMediaProtocolService } from '../local-media-protocol-service'
import { PreviewResourceService } from '../preview-resource-service'

describe('local-file-range-response · HTTP 206 Range 流式协议回归套件', () => {
  let tmpDir: string
  let videoPath: string
  let emptyPath: string
  let subDirPath: string
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ') // 36 bytes

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-range-'))
    videoPath = path.join(tmpDir, 'demo.mp4')
    emptyPath = path.join(tmpDir, 'empty.mp4')
    subDirPath = path.join(tmpDir, 'nested-dir')
    fs.writeFileSync(videoPath, payload)
    fs.writeFileSync(emptyPath, Buffer.alloc(0))
    fs.mkdirSync(subDirPath, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('parseByteRangeHeader 正确解析开闭区间、开放尾、后缀区间、超大整数与空文件语法边界', () => {
    expect(parseByteRangeHeader('bytes=0-9', 36)).toEqual({
      kind: 'ok',
      range: { start: 0, end: 9 }
    })
    expect(parseByteRangeHeader('bytes=10-', 36)).toEqual({
      kind: 'ok',
      range: { start: 10, end: 35 }
    })
    expect(parseByteRangeHeader('bytes=-6', 36)).toEqual({
      kind: 'ok',
      range: { start: 30, end: 35 }
    })
    expect(parseByteRangeHeader('bytes=-100', 36)).toEqual({
      kind: 'ok',
      range: { start: 0, end: 35 }
    })
    expect(parseByteRangeHeader('bytes=0-999', 36)).toEqual({
      kind: 'ok',
      range: { start: 0, end: 35 }
    })
    // 超出 Number.MAX_SAFE_INTEGER 的合法上界钳位至 fileSize - 1；合法超大起始偏移返回 unsatisfiable
    expect(parseByteRangeHeader('bytes=0-18446744073709551615', 36)).toEqual({
      kind: 'ok',
      range: { start: 0, end: 35 }
    })
    expect(parseByteRangeHeader('bytes=99999999999999999999-', 36)).toEqual({
      kind: 'unsatisfiable'
    })

    expect(parseByteRangeHeader('bytes=36-40', 36)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRangeHeader('bytes=20-10', 36)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRangeHeader('bytes=-0', 36)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRangeHeader('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' })

    // 语法非法头在空文件与非空文件均应忽略（回落 200）而非误返 416
    expect(parseByteRangeHeader('bytes=foo-bar', 0)).toEqual({ kind: 'ignore' })
    expect(parseByteRangeHeader('bytes=-', 0)).toEqual({ kind: 'ignore' })
    expect(parseByteRangeHeader(null, 36)).toEqual({ kind: 'ignore' })
    expect(parseByteRangeHeader('items=0-5', 36)).toEqual({ kind: 'ignore' })
    expect(parseByteRangeHeader('bytes=0-5, 10-15', 36)).toEqual({ kind: 'ignore' })
  })

  it('resolveLocalMediaMimeType 识别常见音视频与图片扩展名', () => {
    expect(resolveLocalMediaMimeType('a/b/demo.MP4')).toBe('video/mp4')
    expect(resolveLocalMediaMimeType('a/b/demo.webm')).toBe('video/webm')
    expect(resolveLocalMediaMimeType('a/b/demo.mov')).toBe('video/quicktime')
    expect(resolveLocalMediaMimeType('a/b/demo.mp3')).toBe('audio/mpeg')
    expect(resolveLocalMediaMimeType('a/b/demo.unknownext')).toBe('application/octet-stream')
  })

  it('createLocalFileRangeResponse 返回精确 206 Partial Content、Content-Range 与 Content-Length', async () => {
    const stat = fs.statSync(videoPath)
    const res = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=demo.mp4', {
        headers: { Range: 'bytes=10-15' }
      }),
      filePath: videoPath,
      stat
    })

    expect(res.status).toBe(206)
    expect(res.headers.get('Content-Type')).toBe('video/mp4')
    expect(res.headers.get('Accept-Ranges')).toBe('bytes')
    expect(res.headers.get('Content-Range')).toBe('bytes 10-15/36')
    expect(res.headers.get('Content-Length')).toBe('6')
    expect(await res.text()).toBe('ABCDEF')
  })

  it('无 Range 返回 200 + 完整 Content-Length；空文件无 Range 返回 200+null body；HEAD 无体；越界返 416', async () => {
    const stat = fs.statSync(videoPath)

    const fullRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=demo.mp4'),
      filePath: videoPath,
      stat
    })
    expect(fullRes.status).toBe(200)
    expect(fullRes.headers.get('Content-Length')).toBe('36')
    expect(await fullRes.text()).toBe(payload.toString())

    const headRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=demo.mp4', {
        method: 'HEAD',
        headers: { Range: 'bytes=0-9' }
      }),
      filePath: videoPath,
      stat
    })
    expect(headRes.status).toBe(206)
    expect(headRes.headers.get('Content-Length')).toBe('10')
    expect(headRes.headers.get('Content-Range')).toBe('bytes 0-9/36')
    expect(headRes.body).toBeNull()

    const badRangeRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=demo.mp4', {
        headers: { Range: 'bytes=100-200' }
      }),
      filePath: videoPath,
      stat
    })
    expect(badRangeRes.status).toBe(416)
    expect(badRangeRes.headers.get('Content-Range')).toBe('bytes */36')

    const emptyStat = fs.statSync(emptyPath)
    const emptyFullRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=empty.mp4'),
      filePath: emptyPath,
      stat: emptyStat
    })
    expect(emptyFullRes.status).toBe(200)
    expect(emptyFullRes.headers.get('Content-Length')).toBe('0')
    expect(emptyFullRes.body).toBeNull()

    const emptyInvalidRangeRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=empty.mp4', {
        headers: { Range: 'bytes=foo-bar' }
      }),
      filePath: emptyPath,
      stat: emptyStat
    })
    expect(emptyInvalidRangeRes.status).toBe(200)
    expect(emptyInvalidRangeRes.headers.get('Content-Length')).toBe('0')

    const emptyRangeRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=empty.mp4', {
        headers: { Range: 'bytes=0-0' }
      }),
      filePath: emptyPath,
      stat: emptyStat
    })
    expect(emptyRangeRes.status).toBe(416)
    expect(emptyRangeRes.headers.get('Content-Range')).toBe('bytes */0')
  })

  it('AbortSignal 预中止与中途中止均以 AbortError 报错终止流（严禁静默截断）', async () => {
    const bigPath = path.join(tmpDir, 'large-abort.mp4')
    fs.writeFileSync(bigPath, Buffer.alloc(600 * 1024, 0x41))
    const bigStat = fs.statSync(bigPath)

    // 1. 预中止 signal
    const preAc = new AbortController()
    preAc.abort()
    const preRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=large-abort.mp4'),
      filePath: bigPath,
      stat: bigStat,
      signal: preAc.signal
    })
    await expect(preRes.arrayBuffer()).rejects.toThrow()

    // 2. 流读取中途触发 abort（验证报错终止且底层句柄释放后文件可立即删除）
    const midAc = new AbortController()
    const midRes = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=large-abort.mp4'),
      filePath: bigPath,
      stat: bigStat,
      signal: midAc.signal
    })
    const reader = midRes.body!.getReader()
    const firstChunk = await reader.read()
    expect(firstChunk.done).toBe(false)
    midAc.abort()
    await expect(
      (async () => {
        while (true) {
          const next = await reader.read()
          if (next.done) return
        }
      })()
    ).rejects.toThrow()
    // AbortError 到达时底层 ReadStream 已完成 close，Windows 上可直接 unlink 无需 sleep
    expect(() => fs.unlinkSync(bigPath)).not.toThrow()
  })

  it('超过 256KB 大文件背压消费中途 reader.cancel() 同步等待底层句柄关闭，Windows 上可立即删除文件', async () => {
    const bigPath = path.join(tmpDir, 'large-cancel.mp4')
    fs.writeFileSync(bigPath, Buffer.alloc(768 * 1024, 0x42))
    const bigStat = fs.statSync(bigPath)

    const res = createLocalFileRangeResponse({
      request: new Request('ff-media://local?path=large-cancel.mp4'),
      filePath: bigPath,
      stat: bigStat
    })
    const reader = res.body!.getReader()
    const chunk = await reader.read()
    expect(chunk.done).toBe(false)
    expect(chunk.value!.byteLength).toBeGreaterThan(0)

    await reader.cancel('seek-cancelled')
    // cancel() 返回的 Promise 已等待 fs.ReadStream close，Windows 下可立刻 unlink 不报 EBUSY
    expect(() => fs.unlinkSync(bigPath)).not.toThrow()
  })

  it('LocalMediaProtocolService 真实返回 206、CORS 隔离、Vary: Origin、目录/缺失 404 及非 GET/HEAD 405', async () => {
    const service = new LocalMediaProtocolService({
      getWorkspacePaths: async () => [tmpDir],
      getCommonThumbnailsDir: () => path.join(tmpDir, 'thumbs'),
      getAppResourceDir: () => path.join(tmpDir, 'res'),
      isDatabaseGateReady: () => true,
      isDev: true
    })

    const res = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(videoPath)}`, {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Range: 'bytes=0-9'
        }
      })
    )
    expect(res.status).toBe(206)
    expect(res.headers.get('Content-Type')).toBe('video/mp4')
    expect(res.headers.get('Content-Range')).toBe('bytes 0-9/36')
    expect(res.headers.get('Content-Length')).toBe('10')
    expect(res.headers.get('Accept-Ranges')).toBe('bytes')
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://127.0.0.1:5173')
    expect(res.headers.get('Vary')).toBe('Origin')
    expect(await res.text()).toBe('0123456789')

    // 未命中 Origin 白名单同样输出 Vary: Origin 且不输出 Access-Control-Allow-Origin
    const sandboxRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(videoPath)}`, {
        headers: { Origin: 'ff-preview://sandbox', Range: 'bytes=0-3' }
      })
    )
    expect(sandboxRes.status).toBe(206)
    expect(sandboxRes.headers.get('Access-Control-Allow-Origin')).toBeNull()
    expect(sandboxRes.headers.get('Vary')).toBe('Origin')
    await sandboxRes.body?.cancel()

    // 目录与不存在文件返回 404
    const dirRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(subDirPath)}`)
    )
    expect(dirRes.status).toBe(404)

    const missingRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(path.join(tmpDir, 'missing.mp4'))}`)
    )
    expect(missingRes.status).toBe(404)

    // 非 GET/HEAD/OPTIONS 返回 405
    const postRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(videoPath)}`, {
        method: 'POST'
      })
    )
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD, OPTIONS')
  })

  it('PreviewResourceService 真实返回 206、目录/缺失 404、405 及 unmountSession 中止活跃流', async () => {
    const service = new PreviewResourceService()
    service.mountSession('s-video', videoPath)

    const res = await service.handleRequest(
      new Request('ff-preview://session/s-video/stream', {
        headers: { Range: 'bytes=-6' }
      })
    )
    expect(res.status).toBe(206)
    expect(res.headers.get('Content-Range')).toBe('bytes 30-35/36')
    expect(res.headers.get('Content-Length')).toBe('6')
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await res.text()).toBe('UVWXYZ')

    // 目录与缺失文件返回 404
    service.mountSession('s-dir', subDirPath)
    const dirRes = await service.handleRequest(new Request('ff-preview://session/s-dir/stream'))
    expect(dirRes.status).toBe(404)

    service.mountSession('s-missing', path.join(tmpDir, 'nope.mp4'))
    const missingRes = await service.handleRequest(
      new Request('ff-preview://session/s-missing/stream')
    )
    expect(missingRes.status).toBe(404)

    // 非 GET/HEAD/OPTIONS 返回 405
    const postRes = await service.handleRequest(
      new Request('ff-preview://session/s-video/stream', { method: 'POST' })
    )
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD, OPTIONS')

    // unmountSession 触发活跃流以 AbortError 中止
    const bigPath = path.join(tmpDir, 'session-unmount.mp4')
    fs.writeFileSync(bigPath, Buffer.alloc(600 * 1024, 0x43))
    service.mountSession('s-unmount', bigPath)
    const streamRes = await service.handleRequest(
      new Request('ff-preview://session/s-unmount/stream')
    )
    const reader = streamRes.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    service.unmountSession('s-unmount')
    await expect(
      (async () => {
        while (true) {
          const next = await reader.read()
          if (next.done) return
        }
      })()
    ).rejects.toThrow()
  })

  it('classifyLocalFileFsError 及 realpath/stat 非 ENOENT 系统错误精确返回 403/500 并记录 logger.warn', async () => {
    expect(
      classifyLocalFileFsError(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    ).toEqual({ status: 404, code: 'ENOENT', shouldWarn: false })
    expect(
      classifyLocalFileFsError(Object.assign(new Error('notdir'), { code: 'ENOTDIR' }))
    ).toEqual({ status: 404, code: 'ENOTDIR', shouldWarn: false })
    expect(
      classifyLocalFileFsError(Object.assign(new Error('denied'), { code: 'EACCES' }))
    ).toEqual({ status: 403, code: 'EACCES', shouldWarn: true })
    expect(classifyLocalFileFsError(Object.assign(new Error('perm'), { code: 'EPERM' }))).toEqual({
      status: 403,
      code: 'EPERM',
      shouldWarn: true
    })
    expect(classifyLocalFileFsError(Object.assign(new Error('io'), { code: 'EIO' }))).toEqual({
      status: 500,
      code: 'EIO',
      shouldWarn: true
    })
    expect(classifyLocalFileFsError(new Error('unknown'))).toEqual({
      status: 500,
      code: 'UNKNOWN',
      shouldWarn: true
    })

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const realpathSpy = vi.spyOn(fs.promises, 'realpath')
    const statSpy = vi.spyOn(fs.promises, 'stat')

    try {
      const mediaService = new LocalMediaProtocolService({
        getWorkspacePaths: async () => [tmpDir],
        getCommonThumbnailsDir: () => path.join(tmpDir, 'thumbs'),
        getAppResourceDir: () => path.join(tmpDir, 'res'),
        isDatabaseGateReady: () => true,
        isDev: true
      })

      // 1. LocalMediaProtocolService realpath 遭遇 EACCES → 403 + warn
      realpathSpy.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
      const mediaRealpath403 = await mediaService.handleRequest(
        new Request(`ff-media://local?path=${encodeURIComponent(videoPath)}`)
      )
      expect(mediaRealpath403.status).toBe(403)
      expect(warnSpy).toHaveBeenCalled()

      // 2. LocalMediaProtocolService stat 遭遇 EIO → 500 + warn
      warnSpy.mockClear()
      statSpy.mockRejectedValueOnce(Object.assign(new Error('disk io'), { code: 'EIO' }))
      const mediaStat500 = await mediaService.handleRequest(
        new Request(`ff-media://local?path=${encodeURIComponent(videoPath)}`)
      )
      expect(mediaStat500.status).toBe(500)
      expect(warnSpy).toHaveBeenCalled()

      // 3. PreviewResourceService realpath/stat 遭遇 EPERM / EIO → 403 / 500 + warn
      const previewService = new PreviewResourceService()
      previewService.mountSession('s-err', videoPath)

      warnSpy.mockClear()
      realpathSpy.mockRejectedValueOnce(Object.assign(new Error('perm'), { code: 'EPERM' }))
      const preview403 = await previewService.handleRequest(
        new Request('ff-preview://session/s-err/stream')
      )
      expect(preview403.status).toBe(403)
      expect(warnSpy).toHaveBeenCalled()

      warnSpy.mockClear()
      statSpy.mockRejectedValueOnce(Object.assign(new Error('io'), { code: 'EIO' }))
      const preview500 = await previewService.handleRequest(
        new Request('ff-preview://session/s-err/stream')
      )
      expect(preview500.status).toBe(500)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      realpathSpy.mockRestore()
      statSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})
