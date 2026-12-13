/**
 * 受控本地只读媒体协议服务 (`ff-media://`) (#130 Phase 1)
 *
 * 替代渲染进程直读 `file:///`，在 `webSecurity: true` 下为原图、视频、音频提供流式/Range 支持：
 * - 严格路径白名单门禁：仅放行已注册工作区目录、通用缩略图目录与应用内置资源目录内的物理文件；
 * - 遵循原生路径比较规范（异步 `fs.promises.realpath` fail-closed + `isSubPath` 防符号链接逃逸）；
 * - CORS 仅放行受控渲染源（`ff-app://renderer` 与开发态本机端口），严禁通配 `*`；
 * - 完整支持 `OPTIONS` 预检与 `Range` 字节流（支撑 `<video src="ff-media://local?path=...#t=...">` 跳帧）。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { app, protocol } from 'electron'
import { isSubPath, isPathEqual, logger, LogCategory, ResourceLocator } from '@firefly/shared'
import { databaseService } from '../database/database-service'
import { thumbnailService } from '../filesystem/thumbnail-service'
import { isDatabaseGateReady } from '../../main/region-lifecycle'
import { classifyLocalFileFsError, createLocalFileRangeResponse } from './local-file-range-response'

export const FF_MEDIA_SCHEME = 'ff-media'
const SLOW_MEDIA_REQUEST_MS = 200

const ALLOWED_DEV_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i

/**
 * 校验请求 `Origin` 是否在允许跨域读取受控本地媒体的渲染源白名单内。
 * 仅放行生产态 `ff-app://renderer` 与开发态本机 Vite Dev Server，
 * 拦截 `ff-preview://` 第三方沙箱 iframe 或未知来源的跨域 `fetch()`。
 */
export function resolveAllowedMediaCorsOrigin(
  originHeader: string | null,
  options?: { isDev?: boolean }
): string | null {
  const origin = (originHeader || '').trim()
  if (!origin) return null
  if (origin === 'ff-app://renderer') return origin
  const isDev = options?.isDev ?? !app?.isPackaged
  if (isDev && ALLOWED_DEV_ORIGIN_RE.test(origin)) return origin
  return null
}

function buildCorsHeaders(
  request: Request,
  extra: Record<string, string> = {},
  isDev?: boolean
): Record<string, string> {
  const allowedOrigin = resolveAllowedMediaCorsOrigin(request.headers.get('origin'), { isDev })
  if (!allowedOrigin) {
    return {
      ...extra,
      Vary: 'Origin'
    }
  }
  return {
    ...extra,
    'Access-Control-Allow-Origin': allowedOrigin,
    Vary: 'Origin'
  }
}

export interface LocalMediaProtocolDeps {
  getWorkspacePaths?: () => Promise<string[]>
  getCommonThumbnailsDir?: () => string
  getAppResourceDir?: () => string
  isDev?: boolean
  isDatabaseGateReady?: () => boolean
  tryEnsureInitialized?: () => boolean
}

export class LocalMediaProtocolService {
  private static instance: LocalMediaProtocolService | null = null
  private cachedWorkspacePaths: string[] = []
  private cachedRootRealpaths = new Map<string, string>()
  private hasLoadedWorkspaces = false
  private isRegistered = false
  private unsubscribeWhitelist: (() => void) | null = null
  private refreshPromise: Promise<void> | null = null
  private dbGateSkipLogged = false

  constructor(private readonly deps: LocalMediaProtocolDeps = {}) {}

  public static getInstance(): LocalMediaProtocolService {
    if (!LocalMediaProtocolService.instance) {
      LocalMediaProtocolService.instance = new LocalMediaProtocolService()
    }
    return LocalMediaProtocolService.instance
  }

  private isDbReadyForWhitelist(): boolean {
    const gateReady = this.deps.isDatabaseGateReady
      ? this.deps.isDatabaseGateReady()
      : isDatabaseGateReady()
    if (!gateReady) {
      return false
    }
    if (this.deps.tryEnsureInitialized) {
      return this.deps.tryEnsureInitialized()
    }
    if (this.deps.getWorkspacePaths) {
      return true
    }
    return databaseService.tryEnsureInitialized()
  }

  private async fetchWorkspacePaths(): Promise<string[]> {
    if (!this.isDbReadyForWhitelist()) {
      return []
    }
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

  public refreshWhitelist(): Promise<void> {
    if (!this.isDbReadyForWhitelist()) {
      if (!this.dbGateSkipLogged) {
        this.dbGateSkipLogged = true
        logger.info(
          LogCategory.MAIN,
          '[LocalMediaProtocolService] 数据库门控或实例尚未就绪，暂缓加载工作区白名单'
        )
      } else {
        logger.debug(
          LogCategory.MAIN,
          '[LocalMediaProtocolService] 数据库门控或实例尚未就绪，跳过工作区白名单刷新'
        )
      }
      return Promise.resolve()
    }
    this.dbGateSkipLogged = false

    if (this.refreshPromise) {
      return this.refreshPromise
    }
    this.refreshPromise = (async () => {
      this.cachedWorkspacePaths = await this.fetchWorkspacePaths()
      this.cachedRootRealpaths.clear()
      this.hasLoadedWorkspaces = true
    })().finally(() => {
      this.refreshPromise = null
    })
    return this.refreshPromise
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

  private async resolveRootRealpathOrNull(targetPath: string): Promise<string | null> {
    try {
      return await fs.promises.realpath(targetPath)
    } catch (err: unknown) {
      const classified = classifyLocalFileFsError(err)
      if (classified.shouldWarn) {
        logger.warn(
          LogCategory.MAIN,
          `[LocalMediaProtocolService] 解析白名单根目录 realpath 失败 (${classified.code}): ${targetPath}`
        )
      }
      return null
    }
  }

  private buildFsErrorResponse(
    request: Request,
    isDev: boolean,
    err: unknown,
    actionLabel: string,
    targetPath: string
  ): Response {
    const classified = classifyLocalFileFsError(err)
    if (classified.shouldWarn) {
      logger.warn(
        LogCategory.MAIN,
        `[LocalMediaProtocolService] ${actionLabel}失败 (${classified.code}): ${targetPath}`
      )
    }
    return new Response(
      classified.status === 404
        ? 'File not found'
        : classified.status === 403
          ? 'Forbidden'
          : 'Internal Media Protocol Error',
      {
        status: classified.status,
        headers: buildCorsHeaders(request, {}, isDev)
      }
    )
  }

  /**
   * 按与目标真实路径的同盘符/前缀相关性排序白名单根目录，
   * 避免请求 G: 盘文件时先串行探测十余个 F: 机械硬盘目录触发冷盘唤醒。
   */
  private prioritizeCandidateRoots(realTarget: string, roots: string[]): string[] {
    const targetLower = realTarget.toLowerCase()
    const targetDrive = /^[a-z]:[\\/]/i.test(realTarget) ? targetLower.slice(0, 2) : ''
    const exactOrSub: string[] = []
    const sameDrive: string[] = []
    const others: string[] = []
    const seen = new Set<string>()

    for (const root of roots) {
      if (!root) continue
      const resolved = path.resolve(root)
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)

      const cachedReal = this.cachedRootRealpaths.get(key)
      if (
        cachedReal &&
        (isPathEqual(cachedReal, realTarget) || isSubPath(cachedReal, realTarget))
      ) {
        exactOrSub.push(resolved)
        continue
      }
      if (isPathEqual(resolved, realTarget) || isSubPath(resolved, realTarget)) {
        exactOrSub.push(resolved)
      } else if (targetDrive && resolved.toLowerCase().startsWith(targetDrive)) {
        sameDrive.push(resolved)
      } else {
        others.push(resolved)
      }
    }

    return [...exactOrSub, ...sameDrive, ...others]
  }

  private async isAllowedRealPath(realTarget: string, roots: string[]): Promise<boolean> {
    const orderedRoots = this.prioritizeCandidateRoots(realTarget, roots)
    for (const resolvedRoot of orderedRoots) {
      const cacheKey = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot
      let realRoot: string | null | undefined = this.cachedRootRealpaths.get(cacheKey)
      if (!realRoot) {
        realRoot = await this.resolveRootRealpathOrNull(resolvedRoot)
        if (realRoot) {
          this.cachedRootRealpaths.set(cacheKey, realRoot)
        }
      }
      if (!realRoot) continue
      if (isPathEqual(realRoot, realTarget) || isSubPath(realRoot, realTarget)) {
        return true
      }
    }
    return false
  }

  private isDevMode(): boolean {
    return this.deps.isDev ?? !app?.isPackaged
  }

  public async handleRequest(request: Request): Promise<Response> {
    const isDev = this.isDevMode()
    try {
      const method = request.method.toUpperCase()
      if (method === 'OPTIONS') {
        const corsHeaders = buildCorsHeaders(
          request,
          {
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Range, Content-Type, Accept',
            'Access-Control-Max-Age': '86400'
          },
          isDev
        )
        return new Response(null, {
          status: 204,
          headers: corsHeaders
        })
      }

      if (method !== 'GET' && method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: buildCorsHeaders(request, { Allow: 'GET, HEAD, OPTIONS' }, isDev)
        })
      }

      const url = new URL(request.url)
      const rawPath = url.searchParams.get('path')
      if (!rawPath || !rawPath.trim()) {
        return new Response('Missing path parameter', {
          status: 400,
          headers: buildCorsHeaders(request, {}, isDev)
        })
      }

      if (!path.isAbsolute(rawPath)) {
        return new Response('Path must be absolute', {
          status: 403,
          headers: buildCorsHeaders(request, {}, isDev)
        })
      }

      const reqStartMs = Date.now()
      const resolvedTarget = path.resolve(rawPath)
      // fail-closed：先解析物理真实路径，解析失败按系统错误码分类（严禁回退逻辑路径绕过符号链接检查，也严禁吞掉非 ENOENT 异常）
      let realTarget: string
      try {
        realTarget = await fs.promises.realpath(resolvedTarget)
      } catch (err: unknown) {
        return this.buildFsErrorResponse(request, isDev, err, '解析媒体 realpath ', resolvedTarget)
      }
      const afterRealpathMs = Date.now()

      if (!this.hasLoadedWorkspaces) {
        await this.refreshWhitelist()
      }

      let allowed = await this.isAllowedRealPath(realTarget, this.getAllowedRoots())
      if (!allowed) {
        // 首次未命中时刷新一次工作区白名单，兼容刚添加工作区的瞬态竞态
        await this.refreshWhitelist()
        allowed = await this.isAllowedRealPath(realTarget, this.getAllowedRoots())
      }
      const afterWhitelistMs = Date.now()

      if (!allowed) {
        if (!this.isDbReadyForWhitelist()) {
          return new Response('Database not ready', {
            status: 503,
            headers: buildCorsHeaders(
              request,
              {
                'Cache-Control': 'no-store',
                'Retry-After': '1'
              },
              isDev
            )
          })
        }
        logger.warn(
          LogCategory.MAIN,
          `[LocalMediaProtocolService] 拦截白名单外媒体访问: ${resolvedTarget} (real=${realTarget})`
        )
        return new Response('Forbidden: path outside allowed directories', {
          status: 403,
          headers: buildCorsHeaders(request, {}, isDev)
        })
      }

      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(realTarget)
      } catch (err: unknown) {
        return this.buildFsErrorResponse(request, isDev, err, '读取媒体元数据', realTarget)
      }
      const afterStatMs = Date.now()
      if (!stat.isFile()) {
        return new Response('File not found', {
          status: 404,
          headers: buildCorsHeaders(request, {}, isDev)
        })
      }

      const totalMs = afterStatMs - reqStartMs
      if (totalMs >= SLOW_MEDIA_REQUEST_MS) {
        const ext = path.extname(realTarget).toLowerCase()
        logger.info(
          LogCategory.MAIN,
          `[LocalMediaProtocolService] 慢媒体请求: totalMs=${totalMs}, realpathMs=${afterRealpathMs - reqStartMs}, whitelistMs=${afterWhitelistMs - afterRealpathMs}, statMs=${afterStatMs - afterWhitelistMs}, ext=${ext}, hasRange=${Boolean(request.headers.get('range'))}`
        )
      }

      const extraHeaders = buildCorsHeaders(
        request,
        {
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
        },
        isDev
      )
      return createLocalFileRangeResponse({
        request,
        filePath: realTarget,
        stat,
        extraHeaders
      })
    } catch (error: any) {
      logger.warn(LogCategory.MAIN, `[LocalMediaProtocolService] 媒体流读取失败: ${error?.message}`)
      return new Response('Internal Media Protocol Error', {
        status: 500,
        headers: buildCorsHeaders(request, {}, isDev)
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
