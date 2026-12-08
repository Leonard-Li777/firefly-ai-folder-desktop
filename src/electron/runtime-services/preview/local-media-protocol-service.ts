/**
 * 受控本地只读媒体协议服务 (`ff-media://`) (#130 Phase 1)
 *
 * 替代渲染进程直读 `file:///`，在 `webSecurity: true` 下为原图、视频、音频提供流式/Range 支持：
 * - 严格路径白名单门禁：仅放行已注册工作区目录、通用缩略图目录与应用内置资源目录内的物理文件；
 * - 遵循原生路径比较规范（`isSubPath` + `fs.realpathSync` 防符号链接逃逸）；
 * - 完整支持 `OPTIONS` 预检与 `Range` 字节流（支撑 `<video src="ff-media://local?path=...#t=...">` 跳帧）。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { net, protocol } from 'electron'
import { isSubPath, isPathEqual, logger, LogCategory } from '@firefly/shared'
import { databaseService } from '../database/database-service'
import { thumbnailService } from '../filesystem/thumbnail-service'
import { ResourceLocator } from '../../config/resource-locator'

export const FF_MEDIA_SCHEME = 'ff-media'

export interface LocalMediaProtocolDeps {
  getWorkspacePaths?: () => Promise<string[]>
  getCommonThumbnailsDir?: () => string
  getAppResourceDir?: () => string
  fetchFile?: (fileUrl: string, headers: Headers) => Promise<Response>
}

export class LocalMediaProtocolService {
  private static instance: LocalMediaProtocolService | null = null
  private cachedWorkspacePaths: string[] = []
  private hasLoadedWorkspaces = false
  private isRegistered = false
  private unsubscribeWhitelist: (() => void) | null = null

  constructor(private readonly deps: LocalMediaProtocolDeps = {}) {}

  public static getInstance(): LocalMediaProtocolService {
    if (!LocalMediaProtocolService.instance) {
      LocalMediaProtocolService.instance = new LocalMediaProtocolService()
    }
    return LocalMediaProtocolService.instance
  }

  private async fetchWorkspacePaths(): Promise<string[]> {
    if (this.deps.getWorkspacePaths) {
      return this.deps.getWorkspacePaths()
    }
    try {
      const list = await databaseService.getWorkspaceDirectoriesWithStats()
      return Array.isArray(list)
        ? list.map((w: any) => (typeof w?.path === 'string' ? w.path : '')).filter(Boolean)
        : []
    } catch (err: any) {
      logger.warn(
        LogCategory.MAIN,
        `[LocalMediaProtocolService] 读取工作区白名单失败: ${err?.message ?? err}`
      )
      return []
    }
  }

  public async refreshWhitelist(): Promise<void> {
    this.cachedWorkspacePaths = await this.fetchWorkspacePaths()
    this.hasLoadedWorkspaces = true
  }

  private getAllowedRoots(): string[] {
    const roots: string[] = [...this.cachedWorkspacePaths]
    try {
      const thumbDir = this.deps.getCommonThumbnailsDir
        ? this.deps.getCommonThumbnailsDir()
        : thumbnailService.getThumbnailDirPath()
      if (thumbDir) roots.push(thumbDir)
    } catch (err: any) {
      logger.warn(
        LogCategory.MAIN,
        `[LocalMediaProtocolService] 获取缩略图目录失败: ${err?.message ?? err}`
      )
    }
    try {
      const resDir = this.deps.getAppResourceDir
        ? this.deps.getAppResourceDir()
        : ResourceLocator.getBaseResourceDir()
      if (resDir) roots.push(resDir)
    } catch (err: any) {
      logger.warn(
        LogCategory.MAIN,
        `[LocalMediaProtocolService] 获取应用资源目录失败: ${err?.message ?? err}`
      )
    }
    return roots
  }

  private safeRealpath(targetPath: string): string {
    try {
      return fs.realpathSync(targetPath)
    } catch {
      return path.resolve(targetPath)
    }
  }

  private isAllowedPath(resolvedTarget: string, roots: string[]): boolean {
    const realTarget = this.safeRealpath(resolvedTarget)
    for (const root of roots) {
      if (!root) continue
      const resolvedRoot = path.resolve(root)
      const realRoot = this.safeRealpath(resolvedRoot)
      if (
        isPathEqual(resolvedRoot, resolvedTarget) ||
        isSubPath(resolvedRoot, resolvedTarget) ||
        isPathEqual(realRoot, realTarget) ||
        isSubPath(realRoot, realTarget)
      ) {
        return true
      }
    }
    return false
  }

  private fetchFile(fileUrl: string, headers: Headers): Promise<Response> {
    if (this.deps.fetchFile) {
      return this.deps.fetchFile(fileUrl, headers)
    }
    return net.fetch(fileUrl, { headers })
  }

  public async handleRequest(request: Request): Promise<Response> {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Range, Content-Type, Accept',
            'Access-Control-Max-Age': '86400'
          }
        })
      }

      const url = new URL(request.url)
      const rawPath = url.searchParams.get('path')
      if (!rawPath || !rawPath.trim()) {
        return new Response('Missing path parameter', {
          status: 400,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      if (!path.isAbsolute(rawPath)) {
        return new Response('Path must be absolute', {
          status: 403,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      const resolvedTarget = path.resolve(rawPath)
      if (!this.hasLoadedWorkspaces) {
        await this.refreshWhitelist()
      }

      let allowed = this.isAllowedPath(resolvedTarget, this.getAllowedRoots())
      if (!allowed) {
        // 首次未命中时刷新一次工作区白名单，兼容刚添加工作区的瞬态竞态
        await this.refreshWhitelist()
        allowed = this.isAllowedPath(resolvedTarget, this.getAllowedRoots())
      }

      if (!allowed) {
        logger.warn(
          LogCategory.MAIN,
          `[LocalMediaProtocolService] 拦截白名单外媒体访问: ${resolvedTarget}`
        )
        return new Response('Forbidden: path outside allowed directories', {
          status: 403,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      if (!fs.existsSync(resolvedTarget) || fs.statSync(resolvedTarget).isDirectory()) {
        return new Response('File not found', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      const fileResponse = await this.fetchFile(
        pathToFileURL(resolvedTarget).toString(),
        request.headers
      )
      const headers = new Headers(fileResponse.headers)
      headers.set('Access-Control-Allow-Origin', '*')
      headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
      headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges')
      headers.set('Accept-Ranges', 'bytes')

      return new Response(fileResponse.body, {
        status: fileResponse.status,
        statusText: fileResponse.statusText,
        headers
      })
    } catch (error: any) {
      logger.warn(LogCategory.MAIN, `[LocalMediaProtocolService] 媒体流读取失败: ${error?.message}`)
      return new Response('Internal Media Protocol Error', {
        status: 500,
        headers: { 'Access-Control-Allow-Origin': '*' }
      })
    }
  }

  public initProtocolHandler(): void {
    if (this.isRegistered) return
    try {
      protocol.handle(FF_MEDIA_SCHEME, request => this.handleRequest(request))
      this.isRegistered = true
      if (
        !this.unsubscribeWhitelist &&
        typeof databaseService.onWorkspaceWhitelistChanged === 'function'
      ) {
        this.unsubscribeWhitelist = databaseService.onWorkspaceWhitelistChanged(() => {
          void this.refreshWhitelist()
        })
      }
      void this.refreshWhitelist()
      logger.info(
        LogCategory.MAIN,
        '[LocalMediaProtocolService] ff-media:// 本地媒体协议处理器注册成功'
      )
    } catch (e: any) {
      logger.error(
        LogCategory.MAIN,
        `[LocalMediaProtocolService] 协议处理器注册异常: ${e?.message}`
      )
    }
  }
}

export const localMediaProtocolService = LocalMediaProtocolService.getInstance()
