/**
 * 生产态渲染应用特权协议服务 (`ff-app://`) (#130 Phase 2)
 *
 * 将 `ff-app://renderer/*` 确定性映射到打包态 `out_build/renderer/*`，
 * 彻底替代 `file://` 加载 `index.html` / `preview.html`：
 * 1. 使 `document.baseURI` 成为安全同源 URL (`ff-app://renderer/`)，在 `webSecurity: true` 下
 *    无阻断支撑 Flyfish 7 类 `.wasm` `fetch()` 与 6 类 Web Worker 创建；
 * 2. 在 HTML 响应头直接注入生产态严格 CSP（零竞态、无 `'unsafe-inline'`、无 `'unsafe-eval'`）；
 * 3. 通过 `isSubPath` 物理阻断任何 `..` 路径穿越逃逸渲染产物根目录。
 */

import * as path from 'node:path'
import * as fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { net, protocol } from 'electron'
import { isSubPath, logger, LogCategory } from '@firefly/shared'
import { buildCspHeader } from './security-csp'

export const FF_APP_SCHEME = 'ff-app'
export const FF_APP_RENDERER_HOST = 'renderer'

/**
 * 构造生产态 `ff-app://renderer/<entry><suffix>` 入口 URL
 */
export function buildAppProtocolUrl(entryFile: 'index.html' | 'preview.html', suffix = ''): string {
  return `${FF_APP_SCHEME}://${FF_APP_RENDERER_HOST}/${entryFile}${suffix}`
}

export interface AppProtocolDeps {
  getRendererRootDir?: () => string
  fetchFile?: (fileUrl: string, headers: Headers) => Promise<Response>
  posthogOrigin?: string
}

export class AppProtocolService {
  private static instance: AppProtocolService | null = null
  private isRegistered = false

  constructor(private readonly deps: AppProtocolDeps = {}) {}

  public static getInstance(): AppProtocolService {
    if (!AppProtocolService.instance) {
      AppProtocolService.instance = new AppProtocolService()
    }
    return AppProtocolService.instance
  }

  private getRendererRootDir(): string {
    return this.deps.getRendererRootDir
      ? this.deps.getRendererRootDir()
      : path.resolve(__dirname, '../renderer')
  }

  private fetchFile(fileUrl: string, headers: Headers): Promise<Response> {
    if (this.deps.fetchFile) {
      return this.deps.fetchFile(fileUrl, headers)
    }
    return net.fetch(fileUrl, { headers })
  }

  public async handleRequest(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url)
      if (url.host !== FF_APP_RENDERER_HOST) {
        return new Response('Forbidden host', { status: 403 })
      }

      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(url.pathname)) {
        logger.warn(LogCategory.MAIN, `[AppProtocolService] 拦截路径穿越片段: ${url.pathname}`)
        return new Response('Forbidden', { status: 403 })
      }

      let decodedPathname: string
      try {
        decodedPathname = decodeURIComponent(url.pathname)
      } catch {
        return new Response('Malformed URL path', { status: 400 })
      }

      const relPath = decodedPathname.replace(/^\/+/, '') || 'index.html'
      const rootDir = path.resolve(this.getRendererRootDir())
      const resolvedPath = path.resolve(rootDir, relPath)

      // 物理路径穿越拦截：目标必须严格位于 renderer 产物根目录内
      if (!isSubPath(rootDir, resolvedPath)) {
        logger.warn(
          LogCategory.MAIN,
          `[AppProtocolService] 拦截越界路径访问: ${decodedPathname} -> ${resolvedPath}`
        )
        return new Response('Forbidden', { status: 403 })
      }

      let realRoot: string
      let realTarget: string
      let stat: fs.Stats
      try {
        ;[realRoot, realTarget] = await Promise.all([
          fs.promises.realpath(rootDir),
          fs.promises.realpath(resolvedPath)
        ])
        stat = await fs.promises.stat(realTarget)
      } catch {
        return new Response('Not Found', { status: 404 })
      }

      if (!isSubPath(realRoot, realTarget)) {
        logger.warn(
          LogCategory.MAIN,
          `[AppProtocolService] 拦截符号链接越界访问: ${decodedPathname} -> ${realTarget}`
        )
        return new Response('Forbidden', { status: 403 })
      }

      if (stat.isDirectory()) {
        return new Response('Not Found', { status: 404 })
      }

      const fileResponse = await this.fetchFile(
        pathToFileURL(realTarget).toString(),
        request.headers
      )
      const headers = new Headers(fileResponse.headers)

      // HTML 文档响应直接附带生产态严格 CSP
      if (realTarget.toLowerCase().endsWith('.html')) {
        headers.set(
          'Content-Security-Policy',
          buildCspHeader({ isDev: false, posthogOrigin: this.deps.posthogOrigin })
        )
      }

      return new Response(fileResponse.body, {
        status: fileResponse.status,
        statusText: fileResponse.statusText,
        headers
      })
    } catch (error: any) {
      logger.warn(LogCategory.MAIN, `[AppProtocolService] 静态资源响应失败: ${error?.message}`)
      return new Response('Internal App Protocol Error', { status: 500 })
    }
  }

  public initProtocolHandler(): void {
    if (this.isRegistered) return
    try {
      protocol.handle(FF_APP_SCHEME, request => this.handleRequest(request))
      this.isRegistered = true
      logger.info(LogCategory.MAIN, '[AppProtocolService] ff-app:// 生产态应用协议处理器注册成功')
    } catch (e: any) {
      logger.error(LogCategory.MAIN, `[AppProtocolService] 协议处理器注册异常: ${e?.message}`)
    }
  }
}

export const appProtocolService = AppProtocolService.getInstance()
