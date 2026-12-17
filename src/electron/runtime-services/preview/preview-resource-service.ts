/**
 * 预览资源服务 (PreviewResourceService)
 * 托管 ff-preview:// 会话流式协议与生命周期挂载
 * 遵循规格书 docs/specs/file-previewer-engine-and-custom-extensions-spec.md (v1.2 §4)
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { protocol } from 'electron'
import { isSubPath, logger, LogCategory } from '@firefly/shared'
import { classifyLocalFileFsError, createLocalFileRangeResponse } from './local-file-range-response'

export interface ActiveSessionEntry {
  filePath: string
  abortController: AbortController
  createdAt: number
}

/**
 * ff-preview://plugin/ 原子不可变静态快照（Ticket 06 / Spec §7.2）
 */
export interface PluginStaticSnapshot {
  readonly pluginId: string
  readonly enabled: boolean
  readonly generation: number
  readonly rootDir: string
  /** 允许对外提供静态访问的相对路径白名单（POSIX 斜杠小写规范化，若为空则允许 rootDir 下白名单 MIME 资源） */
  readonly assetWhitelistMap: ReadonlyMap<string, string>
}

export const PLUGIN_STATIC_CSP =
  "default-src 'none'; script-src ff-preview://plugin 'wasm-unsafe-eval'; style-src ff-preview://plugin 'unsafe-inline'; img-src ff-preview://plugin data: blob:; connect-src ff-preview://session ff-preview://plugin blob:; font-src ff-preview://plugin data:; frame-ancestors 'self' ff-app://renderer file: http://localhost:* http://127.0.0.1:*"

export const PLUGIN_STATIC_MIME_WHITELIST: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2'
}

function normalizePathForContainment(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function isDisallowedPathInput(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return true
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) return true
  const segments = rawPath.split(/[\\/]+/)
  return segments.some(seg => seg === '..')
}

export class PreviewResourceService {
  private static instance: PreviewResourceService | null = null
  private activeSessionMap = new Map<string, ActiveSessionEntry>()
  /** 按插件 ID 存储的原子不可变快照引用（启停/更新/卸载时整体替换，绝不原地 mutate） */
  private pluginStaticSnapshots = new Map<string, PluginStaticSnapshot>()
  private pluginGenerationCounter = new Map<string, number>()
  private isProtocolHandlerRegistered = false

  public static getInstance(): PreviewResourceService {
    if (!PreviewResourceService.instance) {
      PreviewResourceService.instance = new PreviewResourceService()
    }
    return PreviewResourceService.instance
  }

  /**
   * 原子注册或更新插件静态资源快照并递增代际号 (Ticket 06)
   */
  registerPluginStaticBundle(params: {
    pluginId: string
    rootDir: string
    enabled?: boolean
    assetWhitelist?: ReadonlyArray<string>
  }): PluginStaticSnapshot {
    const nextGen = (this.pluginGenerationCounter.get(params.pluginId) ?? 0) + 1
    this.pluginGenerationCounter.set(params.pluginId, nextGen)

    const whitelistMap = new Map<string, string>()
    if (params.assetWhitelist) {
      for (const rel of params.assetWhitelist) {
        const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '')
        if (!isDisallowedPathInput(norm)) {
          whitelistMap.set(norm.toLowerCase(), norm)
        }
      }
    }

    const snapshot: PluginStaticSnapshot = Object.freeze({
      pluginId: params.pluginId,
      enabled: params.enabled ?? true,
      generation: nextGen,
      rootDir: path.resolve(params.rootDir),
      assetWhitelistMap: whitelistMap
    })

    // 原子替换引用
    this.pluginStaticSnapshots.set(params.pluginId, snapshot)
    return snapshot
  }

  /**
   * 停用/卸载插件时先行递增 generation 并原子置为 disabled（立即使活跃静态路由 404）
   */
  revokePluginStaticBundle(pluginId: string): number {
    const nextGen = (this.pluginGenerationCounter.get(pluginId) ?? 0) + 1
    this.pluginGenerationCounter.set(pluginId, nextGen)
    const prev = this.pluginStaticSnapshots.get(pluginId)
    const disabledSnapshot: PluginStaticSnapshot = Object.freeze({
      pluginId,
      enabled: false,
      generation: nextGen,
      rootDir: prev?.rootDir ?? '',
      assetWhitelistMap: new Map()
    })
    this.pluginStaticSnapshots.set(pluginId, disabledSnapshot)
    return nextGen
  }

  /**
   * 查询插件当前不可变快照
   */
  getPluginStaticSnapshot(pluginId: string): PluginStaticSnapshot | undefined {
    return this.pluginStaticSnapshots.get(pluginId)
  }

  /**
   * 处理 ff-preview://plugin/${pluginId}/${assetPath} 安全静态路由（Ticket 06）
   */
  async handlePluginStaticRequest(request: Request, url: URL): Promise<Response> {
    const method = request.method.toUpperCase()
    if (method !== 'GET' && method !== 'OPTIONS') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: {
          'X-Content-Type-Options': 'nosniff',
          Allow: 'GET, OPTIONS'
        }
      })
    }

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad Request', {
        status: 400,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    if (isDisallowedPathInput(decodedPath)) {
      return new Response('Forbidden', {
        status: 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    const trimmed = decodedPath.replace(/^\/+/, '')
    const slashIdx = trimmed.indexOf('/')
    if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    const pluginId = trimmed.slice(0, slashIdx)
    const assetRel = trimmed.slice(slashIdx + 1)
    if (isDisallowedPathInput(pluginId) || isDisallowedPathInput(assetRel)) {
      return new Response('Forbidden', {
        status: 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    const snapshot = this.pluginStaticSnapshots.get(pluginId)
    if (!snapshot || !snapshot.enabled || !snapshot.rootDir) {
      return new Response('Plugin Not Active', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    // 若请求携带预期代际号，失配立即 404
    const reqGen = url.searchParams.get('gen')
    if (reqGen !== null && Number(reqGen) !== snapshot.generation) {
      return new Response('Plugin Generation Expired', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    // sandbox="allow-scripts" iframe 发起跨源 fetch / ES Module 时会携带 Origin: null，需放行 '*'
    // 未携带 Origin 或普通请求保持 'ff-preview://plugin' 以满足既有协议契约
    const reqOrigin = request.headers.get('origin')
    const pluginCorsOrigin = reqOrigin === 'null' ? '*' : 'ff-preview://plugin'

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': pluginCorsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept',
          'X-Content-Type-Options': 'nosniff',
          'X-Plugin-Generation': String(snapshot.generation)
        }
      })
    }

    const normRel = assetRel.replace(/\\/g, '/').replace(/^\/+/, '')
    if (
      snapshot.assetWhitelistMap.size > 0 &&
      !snapshot.assetWhitelistMap.has(normRel.toLowerCase())
    ) {
      return new Response('Asset Not Whitelisted', {
        status: 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    const ext = path.extname(normRel).toLowerCase()
    const contentType = PLUGIN_STATIC_MIME_WHITELIST[ext]
    if (!contentType) {
      return new Response('Unsupported Media Type', {
        status: 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    const candidatePath = path.resolve(snapshot.rootDir, normRel)
    let realRoot: string
    let realAsset: string
    try {
      realRoot = await fs.promises.realpath(snapshot.rootDir)
      realAsset = await fs.promises.realpath(candidatePath)
    } catch (err: unknown) {
      const classified = classifyLocalFileFsError(err)
      return new Response(classified.status === 404 ? 'Not Found' : 'Forbidden', {
        status: classified.status === 404 ? 404 : 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    if (!isSubPath(normalizePathForContainment(realRoot), normalizePathForContainment(realAsset))) {
      return new Response('Forbidden: Path Escape', {
        status: 403,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }

    // lstat + open + fstat(fd) 防 TOCTOU 替换（Windows ino === 0n 退化比对 size/mtimeNs/isFile）
    let handle: fs.promises.FileHandle | null = null
    try {
      const lstatRes = await fs.promises.lstat(realAsset, { bigint: true })
      if (!lstatRes.isFile()) {
        return new Response('Forbidden', {
          status: 403,
          headers: { 'X-Content-Type-Options': 'nosniff' }
        })
      }

      handle = await fs.promises.open(realAsset, fs.constants.O_RDONLY)
      const fstatRes = await handle.stat({ bigint: true })

      const identityMatches =
        lstatRes.ino !== 0n && fstatRes.ino !== 0n
          ? lstatRes.dev === fstatRes.dev && lstatRes.ino === fstatRes.ino && fstatRes.isFile()
          : lstatRes.size === fstatRes.size &&
            lstatRes.mtimeNs === fstatRes.mtimeNs &&
            fstatRes.isFile()

      if (!identityMatches) {
        await handle.close()
        handle = null
        return new Response('Forbidden: File Identity Changed', {
          status: 403,
          headers: { 'X-Content-Type-Options': 'nosniff' }
        })
      }

      // 再次检查原子快照是否仍在同一启用代际
      const latestSnapshot = this.pluginStaticSnapshots.get(pluginId)
      if (
        !latestSnapshot ||
        !latestSnapshot.enabled ||
        latestSnapshot.generation !== snapshot.generation
      ) {
        await handle.close()
        handle = null
        return new Response('Plugin Generation Expired', {
          status: 404,
          headers: { 'X-Content-Type-Options': 'nosniff' }
        })
      }

      const contentBuf = await handle.readFile()
      await handle.close()
      handle = null

      return new Response(new Uint8Array(contentBuf), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(contentBuf.byteLength),
          'X-Content-Type-Options': 'nosniff',
          'Access-Control-Allow-Origin': pluginCorsOrigin,
          'Content-Security-Policy': PLUGIN_STATIC_CSP,
          'Cache-Control': 'no-store',
          'X-Plugin-Generation': String(snapshot.generation)
        }
      })
    } catch {
      if (handle) {
        try {
          await handle.close()
        } catch {}
      }
      return new Response('Not Found', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff' }
      })
    }
  }

  /**
   * 挂载一个预览会话
   */
  mountSession(sessionId: string, filePath: string): boolean {
    if (!sessionId || !filePath) return false

    // 若旧 Session 存在，先 abort 并清理
    const oldEntry = this.activeSessionMap.get(sessionId)
    if (oldEntry) {
      try {
        oldEntry.abortController.abort()
      } catch {}
    }

    this.activeSessionMap.set(sessionId, {
      filePath,
      abortController: new AbortController(),
      createdAt: Date.now()
    })

    logger.debug(
      LogCategory.MAIN,
      `[PreviewResourceService] 已挂载会话: ${sessionId} -> ${filePath}`
    )
    return true
  }

  /**
   * 卸载一个预览会话并终止对应的数据流
   */
  unmountSession(sessionId: string): boolean {
    const entry = this.activeSessionMap.get(sessionId)
    if (!entry) return false

    try {
      entry.abortController.abort()
    } catch {}

    this.activeSessionMap.delete(sessionId)
    logger.debug(LogCategory.MAIN, `[PreviewResourceService] 已卸载会话: ${sessionId}`)
    return true
  }

  /**
   * 获取指定会话项（用于测试或诊断）
   */
  getSession(sessionId: string): ActiveSessionEntry | undefined {
    return this.activeSessionMap.get(sessionId)
  }

  /**
   * 获取当前全部活跃会话数量
   */
  getActiveSessionCount(): number {
    return this.activeSessionMap.size
  }

  /**
   * 核心请求路由与流式分发
   */
  async handleRequest(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url)
      // Ticket 06: ff-preview://plugin/${pluginId}/${assetPath} 安全静态路由
      if (url.host === 'plugin') {
        return this.handlePluginStaticRequest(request, url)
      }

      // 处理 CORS OPTIONS 预检请求（沙箱 opaque origin 带 Range 时由 Chromium 发起）
      const method = request.method.toUpperCase()
      if (method === 'OPTIONS') {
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

      if (method !== 'GET' && method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: {
            'Access-Control-Allow-Origin': '*',
            Allow: 'GET, HEAD, OPTIONS'
          }
        })
      }

      // 格式为: ff-preview://session/${sessionId}/stream
      const pathSegments = url.pathname.replace(/^\/+/, '').split('/')
      const sessionId = url.host === 'session' ? pathSegments[0] : pathSegments[1]

      if (!sessionId) {
        return new Response('Invalid Session URL format', {
          status: 400,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      const session = this.activeSessionMap.get(sessionId)
      if (!session) {
        return new Response('Preview Session Not Found or Expired', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      let realTarget: string
      let stat: fs.Stats
      try {
        realTarget = await fs.promises.realpath(session.filePath)
        stat = await fs.promises.stat(realTarget)
      } catch (err: unknown) {
        const classified = classifyLocalFileFsError(err)
        if (classified.shouldWarn) {
          logger.warn(
            LogCategory.MAIN,
            `[PreviewResourceService] 读取预览文件元数据失败 (${classified.code}): ${session.filePath}`
          )
        }
        return new Response(
          classified.status === 404
            ? 'Preview File Not Found'
            : classified.status === 403
              ? 'Preview File Forbidden'
              : 'Internal Preview Stream Error',
          {
            status: classified.status,
            headers: { 'Access-Control-Allow-Origin': '*' }
          }
        )
      }

      // 异步 I/O 期间若会话已卸载/中止，直接阻断不再构造 200/206 响应
      if (session.abortController.signal.aborted) {
        return new Response('Preview Session Not Found or Expired', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      if (!stat.isFile()) {
        return new Response('Preview File Not Found', {
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
      }

      // 直接按字节区间流式读取本地文件（真正返回 206/Content-Range/Content-Length，避免 net.fetch('file://') 忽略 Range）
      return createLocalFileRangeResponse({
        request,
        filePath: realTarget,
        stat,
        signal: session.abortController.signal,
        extraHeaders: {
          // 强制注入 CORS 头，支持 null opaque origin
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges'
        }
      })
    } catch (error: any) {
      logger.warn(LogCategory.MAIN, `[PreviewResourceService] 流式读取失败: ${error?.message}`)
      return new Response(error?.message || 'Internal Preview Stream Error', {
        status: 500,
        headers: { 'Access-Control-Allow-Origin': '*' }
      })
    }
  }

  /**
   * 初始化 ff-preview:// 协议流式处理器
   * 必须在 app.whenReady() 之后调用
   */
  initProtocolHandler(): void {
    if (this.isProtocolHandlerRegistered) return

    try {
      protocol.handle('ff-preview', async request => this.handleRequest(request))
      this.isProtocolHandlerRegistered = true
      logger.info(LogCategory.MAIN, '[PreviewResourceService] ff-preview:// 协议流式处理器注册成功')
    } catch (e: any) {
      logger.error(LogCategory.MAIN, `[PreviewResourceService] 协议处理器注册异常: ${e?.message}`)
    }
  }
}

export const previewResourceService = PreviewResourceService.getInstance()
