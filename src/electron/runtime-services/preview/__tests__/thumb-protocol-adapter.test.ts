import { describe, it, expect, vi, beforeEach } from 'vitest'
import path from 'node:path'
import { logger } from '@firefly/shared'
import { ThumbProtocolAdapter, buildThumbProtocolUrl } from '@pro/perf/thumb-protocol-adapter'
import { EgressGuardService } from '../../e2e/egress-guard'

describe('ff-thumb:// 薄协议适配器与安全门禁 (Ticket 04)', () => {
  const workspaceRoot = path.resolve('D:/test-workspaces/photos')
  const casRoot = path.resolve('D:/test-common-resources/thumbnails')

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('越权路径（工作区外 / 路径穿越）返回 403 Forbidden 并记录 logger.warn', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const adapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: vi.fn(),
      renderWithSharp: vi.fn()
    })
    await adapter.refreshWhitelist()

    const outsideUrl = buildThumbProtocolUrl(path.resolve('C:/Windows/win.ini'), 256)
    const res1 = await adapter.handleRequest(new Request(outsideUrl))
    expect(res1.status).toBe(403)
    expect(warnSpy).toHaveBeenCalled()

    const traversalUrl = buildThumbProtocolUrl(`${workspaceRoot}/../../secret.png`, 256)
    const res2 = await adapter.handleRequest(new Request(traversalUrl))
    expect(res2.status).toBe(403)
  })

  it('已分析 CAS 缩略图直出，不触发 nativeImage 或 Sharp 二次转码', async () => {
    const casFile = path.join(casRoot, 'ab', 'abc123.webp')
    const createNative = vi.fn()
    const renderSharp = vi.fn()
    const readFile = vi.fn(async () => Buffer.from('CAS_WEBP_BYTES'))

    const adapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: createNative,
      renderWithSharp: renderSharp,
      statFile: async () => ({ mtimeMs: 1000, size: 14 }),
      readFile
    })
    await adapter.refreshWhitelist()

    const res = await adapter.handleRequest(new Request(buildThumbProtocolUrl(casFile, 384)))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('image/webp')
    expect(createNative).not.toHaveBeenCalled()
    expect(renderSharp).not.toHaveBeenCalled()
    expect(readFile).toHaveBeenCalledTimes(1)
  })

  it('未分析原图在 Windows 优先命中 nativeImage，Linux 或未命中时回落 Sharp 内存缩放', async () => {
    const photoFile = path.join(workspaceRoot, '4k-photo.jpg')
    const nativeBuf = Buffer.from('NATIVE_PNG')
    const sharpBuf = Buffer.from('SHARP_WEBP')

    // Windows 命中 nativeImage
    const winNative = vi.fn(async () => ({ buffer: nativeBuf, contentType: 'image/png' }))
    const winSharp = vi.fn(async () => sharpBuf)
    const winAdapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: winNative,
      renderWithSharp: winSharp,
      statFile: async () => ({ mtimeMs: 2000, size: 8_000_000 }),
      platform: 'win32'
    })
    await winAdapter.refreshWhitelist()

    const winRes = await winAdapter.handleRequest(
      new Request(buildThumbProtocolUrl(photoFile, 384))
    )
    expect(winRes.status).toBe(200)
    expect(winRes.headers.get('Content-Type')).toBe('image/png')
    expect(winNative).toHaveBeenCalledTimes(1)
    expect(winSharp).not.toHaveBeenCalled()

    // Linux 跳过 nativeImage 直接回落 Sharp 内存缩放
    const linuxNative = vi.fn()
    const linuxSharp = vi.fn(async () => sharpBuf)
    const linuxAdapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: linuxNative,
      renderWithSharp: linuxSharp,
      statFile: async () => ({ mtimeMs: 2000, size: 8_000_000 }),
      platform: 'linux'
    })
    await linuxAdapter.refreshWhitelist()

    const linuxRes = await linuxAdapter.handleRequest(
      new Request(buildThumbProtocolUrl(photoFile, 384))
    )
    expect(linuxRes.status).toBe(200)
    expect(linuxRes.headers.get('Content-Type')).toBe('image/webp')
    expect(linuxNative).not.toHaveBeenCalled()
    expect(linuxSharp).toHaveBeenCalledTimes(1)
  })

  it('内存 LRU 缓存键绑定 path + mtimeMs + size + width，文件变更自动失效', async () => {
    const photoFile = path.join(workspaceRoot, 'editable.png')
    let mtimeMs = 1000
    let size = 500
    const renderSharp = vi.fn(async () => Buffer.from(`V_${mtimeMs}_${size}`))

    const adapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: async () => null,
      renderWithSharp: renderSharp,
      statFile: async () => ({ mtimeMs, size }),
      platform: 'linux'
    })
    await adapter.refreshWhitelist()

    const url = buildThumbProtocolUrl(photoFile, 384)
    await adapter.handleRequest(new Request(url))
    await adapter.handleRequest(new Request(url))
    expect(renderSharp).toHaveBeenCalledTimes(1)

    // 修改 mtimeMs 后缓存失效，重新渲染
    mtimeMs = 2000
    await adapter.handleRequest(new Request(url))
    expect(renderSharp).toHaveBeenCalledTimes(2)
  })

  it('OPTIONS 预检请求返回 204 且 EgressGuard 放行 ff-thumb:// 协议', async () => {
    const adapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => [workspaceRoot],
      getCommonThumbnailsDir: () => casRoot,
      createNativeThumbnail: vi.fn(),
      renderWithSharp: vi.fn()
    })
    const optRes = await adapter.handleRequest(
      new Request('ff-thumb://local?path=test', { method: 'OPTIONS' })
    )
    expect(optRes.status).toBe(204)

    const guard = EgressGuardService.getInstance()
    expect(guard.isUrlAllowed('ff-thumb://local?path=D%3A%2Fphotos%2Fa.jpg&w=384')).toBe(true)
  })
})
