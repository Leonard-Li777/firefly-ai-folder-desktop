/**
 * 预览资源服务 (PreviewResourceService)
 * 托管 ff-preview:// 会话流式协议与生命周期挂载
 * 遵循规格书 docs/specs/file-previewer-engine-and-custom-extensions-spec.md (v1.2 §4)
 */

import * as fs from 'node:fs'
import { protocol } from 'electron'
import { logger, LogCategory } from '@firefly/shared'
import { classifyLocalFileFsError, createLocalFileRangeResponse } from './local-file-range-response'

export interface ActiveSessionEntry {
  filePath: string
  abortController: AbortController
  createdAt: number
}

export class PreviewResourceService {
  private static instance: PreviewResourceService | null = null
  private activeSessionMap = new Map<string, ActiveSessionEntry>()
  private isProtocolHandlerRegistered = false

  public static getInstance(): PreviewResourceService {
    if (!PreviewResourceService.instance) {
      PreviewResourceService.instance = new PreviewResourceService()
    }
    return PreviewResourceService.instance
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

      const url = new URL(request.url)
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
