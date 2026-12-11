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
    const service = new LocalMediaProtocolService({
      getWorkspacePaths: async () => [workspaceDir],
      getCommonThumbnailsDir: () => path.join(tmpRoot, 'thumbs'),
      getAppResourceDir: () => path.join(tmpRoot, 'res')
    })

    // 1. 白名单内文件 + 白名单 Origin (ff-app://renderer) 正常流式放行并精准回显 CORS/Range 头
    const allowedPath = path.join(workspaceDir, 'sample.png')
    const okRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'ff-app://renderer' }
      })
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('ff-app://renderer')
    expect(okRes.headers.get('Vary')).toBe('Origin')
    expect(okRes.headers.get('Accept-Ranges')).toBe('bytes')
    expect(await okRes.text()).toBe('PNGDATA')

    // 1b. 开发态本地回环 Origin (127.0.0.1 / localhost) 放行，第三方/沙箱/空 Origin 严禁输出通配 *
    const devOriginRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'http://127.0.0.1:5173' }
      })
    )
    expect(devOriginRes.status).toBe(200)
    expect(devOriginRes.headers.get('Access-Control-Allow-Origin')).toBe('http://127.0.0.1:5173')
    await devOriginRes.body?.cancel()

    const sandboxOriginRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'ff-preview://sandbox' }
      })
    )
    expect(sandboxOriginRes.status).toBe(200)
    expect(sandboxOriginRes.headers.get('Access-Control-Allow-Origin')).toBeNull()
    expect(sandboxOriginRes.headers.get('Vary')).toBe('Origin')
    await sandboxOriginRes.body?.cancel()

    const evilOriginRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'https://evil.example' }
      })
    )
    expect(evilOriginRes.status).toBe(200)
    expect(evilOriginRes.headers.get('Access-Control-Allow-Origin')).toBeNull()
    await evilOriginRes.body?.cancel()

    // 1c. 生产态 (isDev: false) 下仅放行 ff-app://renderer，拒绝 localhost / 127.0.0.1 跨域头
    const prodService = new LocalMediaProtocolService({
      getWorkspacePaths: async () => [workspaceDir],
      getCommonThumbnailsDir: () => path.join(tmpRoot, 'thumbs'),
      getAppResourceDir: () => path.join(tmpRoot, 'res'),
      isDev: false
    })
    const prodLocalhostRes = await prodService.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'http://127.0.0.1:5173' }
      })
    )
    expect(prodLocalhostRes.status).toBe(200)
    expect(prodLocalhostRes.headers.get('Access-Control-Allow-Origin')).toBeNull()
    await prodLocalhostRes.body?.cancel()

    const prodAppRes = await prodService.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(allowedPath)}`, {
        headers: { Origin: 'ff-app://renderer' }
      })
    )
    expect(prodAppRes.status).toBe(200)
    expect(prodAppRes.headers.get('Access-Control-Allow-Origin')).toBe('ff-app://renderer')
    await prodAppRes.body?.cancel()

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

    // 5. OPTIONS 预检返回 204，且同样执行 Origin 白名单收敛
    const optRes = await service.handleRequest(
      new Request('ff-media://local', {
        method: 'OPTIONS',
        headers: { Origin: 'ff-app://renderer' }
      })
    )
    expect(optRes.status).toBe(204)
    expect(optRes.headers.get('Access-Control-Allow-Origin')).toBe('ff-app://renderer')

    const optEvilRes = await service.handleRequest(
      new Request('ff-media://local', {
        method: 'OPTIONS',
        headers: { Origin: 'ff-preview://sandbox' }
      })
    )
    expect(optEvilRes.status).toBe(204)
    expect(optEvilRes.headers.get('Access-Control-Allow-Origin')).toBeNull()

    // 6. 工作区内指向白名单外文件的 symlink / junction 必须被 realpath 校验返回 403 拦截
    const linkDir = path.join(workspaceDir, 'escape-link')
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const escapedViaLink = path.join(linkDir, 'secret.txt')
    const symlinkRes = await service.handleRequest(
      new Request(`ff-media://local?path=${encodeURIComponent(escapedViaLink)}`, {
        headers: { Origin: 'ff-app://renderer' }
      })
    )
    expect(symlinkRes.status).toBe(403)
    expect(await symlinkRes.text()).not.toContain('SECRET')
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

    // renderer 目录下指向外部目录的 symlink / junction 必须被 realpath 纵深防御拦截返回 403
    const rendererLinkDir = path.join(rendererDir, 'escape-renderer')
    fs.symlinkSync(outsideDir, rendererLinkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const rendererSymlinkRes = await service.handleRequest(
      new Request('ff-app://renderer/escape-renderer/secret.txt')
    )
    expect(rendererSymlinkRes.status).toBe(403)
  })

  it('buildCspHeader 严格区分开发态与生产态，空 VITE_POSTHOG_HOST 不越权放行，且 EgressGuard 放行 ff-media:// 与 ff-app://', () => {
    const prodCsp = buildCspHeader({ isDev: false, posthogOrigin: '' })
    expect(prodCsp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(prodCsp).not.toContain('ws://127.0.0.1')
    expect(prodCsp).not.toContain('app.posthog.com')
    expect(prodCsp).toContain('ff-media:')

    const prodWithPosthog = buildCspHeader({
      isDev: false,
      posthogOrigin: 'https://eu.posthog.com/capture'
    })
    expect(prodWithPosthog).toContain('https://eu.posthog.com')

    // 非 HTTP(S) URI（会解析出 origin === 'null'）绝不可拼入 connect-src
    const prodFileUriCsp = buildCspHeader({
      isDev: false,
      posthogOrigin: 'file:///etc/passwd'
    })
    expect(prodFileUriCsp).not.toContain('null')
    expect(prodFileUriCsp).not.toContain('file:')

    const prodDataUriCsp = buildCspHeader({
      isDev: false,
      posthogOrigin: 'data:text/html,hi'
    })
    expect(prodDataUriCsp).not.toContain('null')

    const devCsp = buildCspHeader({ isDev: true, posthogOrigin: '' })
    expect(devCsp).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
    expect(devCsp).toContain('ws://127.0.0.1:*')
    expect(devCsp).not.toContain('app.posthog.com')

    expect(EgressGuardService.isAllowedUrl('ff-media://local?path=D%3A%2Fdemo.png')).toBe(true)
    expect(EgressGuardService.isAllowedUrl('ff-app://renderer/index.html')).toBe(true)
  })

  it('LocalMediaProtocolService 优先匹配同前缀白名单根目录并缓存 realRoot，refreshWhitelist 后失效重建', async () => {
    const earlierRoot = path.join(tmpRoot, 'earlier-root')
    const laterRoot = path.join(tmpRoot, 'later-root')
    fs.mkdirSync(earlierRoot, { recursive: true })
    fs.mkdirSync(laterRoot, { recursive: true })
    const targetFile = path.join(laterRoot, 'video.mp4')
    fs.writeFileSync(targetFile, 'MP4DATA')

    const service = new LocalMediaProtocolService({
      getWorkspacePaths: async () => [earlierRoot, laterRoot],
      getCommonThumbnailsDir: () => path.join(tmpRoot, 'thumbs'),
      getAppResourceDir: () => path.join(tmpRoot, 'res')
    })

    const realpathSpy = vi.spyOn(fs.promises, 'realpath')
    try {
      const reqUrl = `ff-media://local?path=${encodeURIComponent(targetFile)}`

      const firstRes = await service.handleRequest(new Request(reqUrl))
      expect(firstRes.status).toBe(200)
      expect(await firstRes.text()).toBe('MP4DATA')

      const calledPathsAfterFirst = realpathSpy.mock.calls.map(c => String(c[0]))
      expect(calledPathsAfterFirst).toContain(laterRoot)
      // 命中后置的 laterRoot，绝不应先去 stat/realpath 无关的前置 earlierRoot
      expect(calledPathsAfterFirst).not.toContain(earlierRoot)

      const laterRootCallsAfterFirst = calledPathsAfterFirst.filter(p => p === laterRoot).length
      expect(laterRootCallsAfterFirst).toBe(1)

      // 第二次请求同一文件：laterRoot 的 realRoot 命中缓存，不再重复 realpath
      const secondRes = await service.handleRequest(new Request(reqUrl))
      expect(secondRes.status).toBe(200)
      await secondRes.body?.cancel()

      const laterRootCallsAfterSecond = realpathSpy.mock.calls.filter(
        c => String(c[0]) === laterRoot
      ).length
      expect(laterRootCallsAfterSecond).toBe(1)

      // 刷新白名单后，缓存清空，下一次请求会重新 realpath laterRoot
      await service.refreshWhitelist()
      const thirdRes = await service.handleRequest(new Request(reqUrl))
      expect(thirdRes.status).toBe(200)
      await thirdRes.body?.cancel()

      const laterRootCallsAfterRefresh = realpathSpy.mock.calls.filter(
        c => String(c[0]) === laterRoot
      ).length
      expect(laterRootCallsAfterRefresh).toBe(2)
    } finally {
      realpathSpy.mockRestore()
    }
  })
})
