import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('electron', () => ({
  default: {
    net: { fetch: vi.fn() },
    protocol: { handle: vi.fn() },
    app: { isPackaged: false, getPath: () => os.tmpdir() }
  },
  net: { fetch: vi.fn() },
  protocol: { handle: vi.fn() },
  app: { isPackaged: false, getPath: () => os.tmpdir() }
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

import { LocalMediaProtocolService } from '../local-media-protocol-service'
import { AppProtocolService, buildAppProtocolUrl } from '../../../main/app-protocol-service'
import { buildCspHeader } from '../../../main/security-csp'
import { EgressGuardService } from '../../e2e/egress-guard'

describe('Electron webSecurity & CSP 安全协议套件 (#130)', () => {
  let tmpRoot: string
  let workspaceDir: string
  let outsideDir: string
  let rendererDir: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-sec-130-'))
    workspaceDir = path.join(tmpRoot, 'workspace')
    outsideDir = path.join(tmpRoot, 'outside')
    rendererDir = path.join(tmpRoot, 'renderer')
    fs.mkdirSync(workspaceDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.mkdirSync(rendererDir, { recursive: true })

    fs.writeFileSync(path.join(workspaceDir, 'sample.png'), 'PNGDATA')
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SECRET')
    fs.writeFileSync(path.join(rendererDir, 'index.html'), '<html><body>ok</body></html>')
    fs.writeFileSync(path.join(rendererDir, 'app.js'), 'console.log("ok")')
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('LocalMediaProtocolService 放行白名单工作区文件，拦截越界路径与路径穿越', async () => {
    const mockFetch = vi.fn(async () => new Response('PNGDATA', { status: 200 }))
    const service = new LocalMediaProtocolService({
      getWorkspacePaths: async () => [workspaceDir],
      getCommonThumbnailsDir: () => path.join(tmpRoot, 'thumbs'),
      getAppResourceDir: () => path.join(tmpRoot, 'res'),
      fetchFile: mockFetch
    })

    // 1. 白名单内文件正常流式放行并带 CORS/Range 头
    const allowedPath = path.join(workspaceDir, 'sample.png')
    const okRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`)
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(okRes.headers.get('Accept-Ranges')).toBe('bytes')

    // 2. 白名单外绝对路径返回 403
    const outsidePath = path.join(outsideDir, 'secret.txt')
    const blockedRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(outsidePath)}`)
    )
    expect(blockedRes.status).toBe(403)

    // 3. 路径穿越逃逸返回 403
    const traversalPath = path.join(workspaceDir, '..', 'outside', 'secret.txt')
    const traversalRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(traversalPath)}`)
    )
    expect(traversalRes.status).toBe(403)

    // 4. 缺少 path 参数返回 400
    const missingRes = await service.handleRequest(new Request('ff-media://local'))
    expect(missingRes.status).toBe(400)

    // 5. OPTIONS 预检返回 204
    const optRes = await service.handleRequest(
      new Request('ff-media://local', { method: 'OPTIONS' })
    )
    expect(optRes.status).toBe(204)
  })

  it('AppProtocolService 正确服务 HTML 并注入生产态严格 CSP，拦截 .. 越界穿越', async () => {
    const mockFetch = vi.fn(async (fileUrl: string) => {
      const content = fileUrl.endsWith('.html') ? '<html></html>' : 'console.log(1)'
      return new Response(content, { status: 200 })
    })
    const service = new AppProtocolService({
      getRendererRootDir: () => rendererDir,
      fetchFile: mockFetch
    })

    const htmlRes = await service.handleRequest(new Request(buildAppProtocolUrl('index.html')))
    expect(htmlRes.status).toBe(200)
    const csp = htmlRes.headers.get('Content-Security-Policy') || ''
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(csp).not.toContain("'unsafe-eval'")
    expect(csp).toContain("object-src 'none'")

    // 静态 JS 不强制加 HTML CSP，正常返回 200
    const jsRes = await service.handleRequest(new Request('ff-app://renderer/app.js'))
    expect(jsRes.status).toBe(200)

    // 越界路径穿越（反斜杠编码绕过 WHATWG URL 归一化）必须由 isSubPath 物理拦截返回 403
    const escapeRes = await service.handleRequest(
      new Request('ff-app://renderer/..%5coutside%5csecret.txt')
    )
    expect(escapeRes.status).toBe(403)

    // 标准 %2e%2e 经 WHATWG URL 归一化后也绝不可读到越界文件
    const normalizedEscapeRes = await service.handleRequest(
      new Request('ff-app://renderer/%2e%2e/outside/secret.txt')
    )
    expect([403, 404]).toContain(normalizedEscapeRes.status)

    // 非法 host 返回 403
    const badHostRes = await service.handleRequest(new Request('ff-app://evil/index.html'))
    expect(badHostRes.status).toBe(403)
  })

  it('buildCspHeader 严格区分开发态与生产态，且 EgressGuard 放行 ff-media:// 与 ff-app://', () => {
    const prodCsp = buildCspHeader({ isDev: false })
    expect(prodCsp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(prodCsp).not.toContain('ws://127.0.0.1')
    expect(prodCsp).toContain('ff-media:')

    const devCsp = buildCspHeader({ isDev: true })
    expect(devCsp).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
    expect(devCsp).toContain('ws://127.0.0.1:*')

    expect(EgressGuardService.isAllowedUrl('ff-media://local?path=D%3A%2Fdemo.png')).toBe(true)
    expect(EgressGuardService.isAllowedUrl('ff-app://renderer/index.html')).toBe(true)
  })
})
