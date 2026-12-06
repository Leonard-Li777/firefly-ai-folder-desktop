import { t } from '@app/languages'
import * as http from 'node:http'
import * as os from 'node:os'
import * as crypto from 'node:crypto'
import * as path from 'path'
import { logger, LogCategory, APP_PORTS, ServiceDiscoveryFile, isPidAlive } from '@firefly/shared'
import * as iconv from 'iconv-lite'
import {
  type ExternalApiActivityInfo,
  type ExternalApiTestResultDTO,
  type ExternalApiCapabilityId,
  EXTERNAL_API_CAPABILITIES
} from '@firefly/types'
import {
  SseChannel,
  type AISkillApiHost,
  type VideoSegmentItem,
  type SearchResultItemDTO
} from './ai-skill-api-host'
import {
  DiscoveryFileCoordinator,
  buildCapabilityDescriptors,
  cleanupTtsTempDir,
  testSelfLoopback
} from './ai-skill-api-capabilities'
import { handleFileAndOrganizeRoute } from './ai-skill-api-file-routes'
import { handleMultimodalRequest as handleMultimodalRequestRoute } from './ai-skill-api-multimodal-routes'

export { SseChannel, type VideoSegmentItem, type SearchResultItemDTO }

export class AISkillApiService {
  private server: http.Server | null = null
  private configuredPort: number = APP_PORTS.AI_SKILL_API
  private actualPort = 0
  private configFilePath = ''
  private discoveryFile: ServiceDiscoveryFile | null = null
  private readonly instanceId: string = crypto.randomUUID()
  private discoveryRevision = 0
  private inFlightAbortControllers: Set<AbortController> = new Set()
  private activeSearchesCount = 0
  private activeMultimodalCount = 0
  private activeTtsCount = 0
  private readonly maxBodyBytes = 1024 * 1024 // 普通接口 1MB
  private readonly maxMultimodalBodyBytes = 20 * 1024 * 1024 // 多模态 Base64 接口 20MB
  private readonly ttsTempDir = path.join(os.tmpdir(), 'firefly-skill-tts')
  private readonly tmpInputDir = path.join(os.tmpdir(), 'firefly-skill-tmp')
  private getActiveCapabilitiesProvider: () => ExternalApiCapabilityId[] = () => [
    ...EXTERNAL_API_CAPABILITIES
  ]

  // 生命周期、安全与探针状态
  private acceptingRequests = false
  private probeNonce: string = crypto.randomUUID()
  private inFlightRequests = 0
  private activeSseChannels: Set<SseChannel> = new Set()
  private currentEpoch = 0
  private startedAt: Date | null = null
  private discoveryPresent = false
  private crashListeners: Set<(err: Error) => void> = new Set()

  // 外部调用活动统计
  private totalRequests = 0
  private lastCallTimestamp: number | null = null
  private lastCaller: string | null = null
  private lastEndpoint: string | null = null
  private lastStatusCode: number | null = null

  // 时间常量注入接缝 (REV-ISS-10.1 DoD)
  private readonly drainBudgetMs: number
  private readonly stopBudgetMs: number

  // 窄 Host 适配与发现文件协调器
  private readonly host: AISkillApiHost
  private readonly discoveryCoordinator: DiscoveryFileCoordinator

  constructor(
    port: number = APP_PORTS.AI_SKILL_API,
    userDataPath?: string,
    options?: { drainBudgetMs?: number; stopBudgetMs?: number }
  ) {
    this.configuredPort = port
    // 默认排空预算 800ms + 强制关闭 1000ms = 1800ms，严格受控于 before-quit 2500ms 守护时限内
    this.drainBudgetMs = options?.drainBudgetMs ?? 800
    this.stopBudgetMs = options?.stopBudgetMs ?? 1000
    let resolvedUserDataPath = userDataPath
    if (!resolvedUserDataPath) {
      try {
        const { app } = require('electron')
        if (app && typeof app.getPath === 'function') {
          resolvedUserDataPath = app.getPath('userData')
        }
      } catch {
        // 非 Electron / 单测环境
      }
    }
    if (resolvedUserDataPath) {
      this.discoveryFile = new ServiceDiscoveryFile({
        fileName: 'ai-skill-config.json',
        serviceId: 'firefly-ai-skill-api',
        userDataPath: resolvedUserDataPath,
        legacyFallbackRead: true
      })
      this.configFilePath = this.discoveryFile.getFilePath()
    }
    // 启动期安全自愈：清理损坏或孤儿发现文件 (TEST-EXT-10 / Spec §2.2)
    this.discoveryFile?.cleanupOrphanOnStartup({ preserveAliveExternalPid: false })

    this.host = this.createHostAdapter()
    this.discoveryCoordinator = new DiscoveryFileCoordinator(this.host)
  }

  private createHostAdapter(): AISkillApiHost {
    return {
      getServer: () => this.server,
      getActualPort: () => this.actualPort,
      getProbeNonce: () => this.probeNonce,
      getDiscoveryFile: () => this.discoveryFile,
      getConfigFilePath: () => this.configFilePath,
      getInstanceId: () => this.instanceId,
      getStartedAt: () => this.startedAt,
      isAcceptingRequests: () => this.acceptingRequests,
      getCurrentEpoch: () => this.currentEpoch,
      nextDiscoveryRevision: () => ++this.discoveryRevision,
      setDiscoveryPresent: present => {
        this.discoveryPresent = present
      },
      getActiveCapabilities: () => this.getActiveCapabilities(),
      getTtsTempDir: () => this.ttsTempDir,
      getTmpInputDir: () => this.tmpInputDir,
      getActiveSearchesCount: () => this.activeSearchesCount,
      incrementActiveSearchesCount: () => {
        this.activeSearchesCount++
      },
      decrementActiveSearchesCount: () => {
        this.activeSearchesCount--
      },
      getActiveMultimodalCount: () => this.activeMultimodalCount,
      incrementActiveMultimodalCount: () => {
        this.activeMultimodalCount++
      },
      decrementActiveMultimodalCount: () => {
        this.activeMultimodalCount = Math.max(0, this.activeMultimodalCount - 1)
      },
      getActiveTtsCount: () => this.activeTtsCount,
      incrementActiveTtsCount: () => {
        this.activeTtsCount++
      },
      decrementActiveTtsCount: () => {
        this.activeTtsCount = Math.max(0, this.activeTtsCount - 1)
      },
      addAbortController: controller => {
        this.inFlightAbortControllers.add(controller)
      },
      deleteAbortController: controller => {
        this.inFlightAbortControllers.delete(controller)
      },
      addSseChannel: channel => {
        this.activeSseChannels.add(channel)
      },
      deleteSseChannel: channel => {
        this.activeSseChannels.delete(channel)
      },
      readBody: (req, maxBytes) => this.readBody(req, maxBytes),
      getMaxMultimodalBodyBytes: () => this.maxMultimodalBodyBytes,
      sendSuccess: (res, data) => this.sendSuccess(res, data),
      sendError: (res, statusCode, message) => this.sendError(res, statusCode, message),
      sendStructuredError: (res, statusCode, payload, headers) =>
        this.sendStructuredError(res, statusCode, payload, headers)
    }
  }

  getActualPort(): number {
    return this.actualPort
  }

  isRunning(): boolean {
    return this.server !== null && this.acceptingRequests
  }

  getUptimeSec(): number | null {
    if (!this.startedAt) return null
    return Math.max(0, Math.floor((Date.now() - this.startedAt.getTime()) / 1000))
  }

  getActivitySnapshot(): ExternalApiActivityInfo {
    return {
      totalRequests: this.totalRequests,
      lastCallTimestamp: this.lastCallTimestamp,
      lastCaller: this.lastCaller,
      lastEndpoint: this.lastEndpoint,
      lastStatusCode: this.lastStatusCode
    }
  }

  isDiscoveryPresent(): boolean {
    return this.discoveryPresent
  }

  getConfigFilePath(): string {
    return this.configFilePath
  }

  getProbeNonce(): string {
    return this.probeNonce
  }

  onCrash(listener: (err: Error) => void): () => void {
    this.crashListeners.add(listener)
    return () => {
      this.crashListeners.delete(listener)
    }
  }

  private handleUnexpectedError(err: any): void {
    logger.error(LogCategory.SYSTEM, '[AISkillApiService] 服务器非预期错误:', err)
    for (const listener of this.crashListeners) {
      try {
        listener(err instanceof Error ? err : new Error(String(err)))
      } catch {}
    }
  }

  private handleUnexpectedClose(): void {
    logger.warn(LogCategory.SYSTEM, '[AISkillApiService] 服务器在接受请求期间非预期关闭')
    this.acceptingRequests = false
    const err = new Error('服务器非预期意外关闭')
    ;(err as any).code = 'CRASH'
    for (const listener of this.crashListeners) {
      try {
        listener(err)
      } catch {}
    }
  }

  /**
   * 启动发布事务 (Spec §2.3)
   * 1. listen(exclusive: true) 绑定端口
   * 2. 原子发布发现文件 (若失败立即回滚关服)
   * 3. 宣告 acceptingRequests = true
   */
  async start(): Promise<void> {
    if (this.server) return

    // 检查是否有粘性端口可复用 (38300 ~ 38319)，兼容旧路径 legacyFallbackRead 迁移
    let stickyPort: number | null = null
    try {
      const parsed = this.discoveryFile?.read({ verifyPid: false })
      if (
        parsed &&
        parsed.port >= APP_PORTS.AI_SKILL_API &&
        parsed.port < APP_PORTS.AI_SKILL_API + 20 &&
        !isPidAlive(parsed.pid)
      ) {
        stickyPort = parsed.port
      }
    } catch {}

    const candidatePorts: number[] = []
    if (stickyPort !== null) {
      candidatePorts.push(stickyPort)
    }
    const basePort = this.configuredPort
    for (let p = basePort; p < basePort + 20; p++) {
      if (!candidatePorts.includes(p)) {
        candidatePorts.push(p)
      }
    }

    let hasAccessError = false

    for (const port of candidatePorts) {
      try {
        const server = http.createServer(async (req, res) => {
          const handled = await this.handleRequest(req, res)
          if (!handled && !res.writableEnded) {
            this.sendError(res, 404, t('接口不存在'))
          }
        })

        await new Promise<void>((resolve, reject) => {
          const onError = (err: any) => {
            server.off('listening', onListening)
            server.close()
            reject(err)
          }

          const onListening = () => {
            server.off('error', onError)
            const addr = server.address()
            if (addr && typeof addr === 'object') {
              this.actualPort = addr.port
            } else {
              this.actualPort = port
            }
            this.server = server
            resolve()
          }

          server.once('error', onError)
          server.once('listening', onListening)
          // 环回独占监听
          server.listen({ port, host: '127.0.0.1', exclusive: true })
        })

        // 绑定成功
        break
      } catch (err: any) {
        const code = err.code || ''
        if (code === 'EADDRNOTAVAIL') {
          // 本地环回栈异常，不作递增，快速失败归因 BIND_FAILED
          const fatalErr = new Error(`本地环回栈异常 (${code}): ${err.message}`)
          ;(fatalErr as any).code = 'BIND_FAILED'
          throw fatalErr
        }

        if (code === 'EACCES' || code === 'EPERM' || code === 'WSAEACCES') {
          hasAccessError = true
          logger.warn(
            LogCategory.SYSTEM,
            `[AI Skill API] 端口 ${port} 遇到端口特异性权限占用 (${code})，尝试下一个端口...`
          )
        } else if (code === 'EADDRINUSE') {
          logger.warn(
            LogCategory.SYSTEM,
            `[AI Skill API] 端口 ${port} 已被占用 (${code})，尝试下一个端口...`
          )
        } else {
          const fatalErr = new Error(`绑定端口发生未知错误 (${code}): ${err.message}`)
          ;(fatalErr as any).code = 'BIND_FAILED'
          throw fatalErr
        }
      }
    }

    const runningServer = this.server as http.Server | null
    if (!runningServer) {
      if (hasAccessError) {
        const err = new Error('绑定端口失败: 端口特异性权限不足且可用端口耗尽')
        ;(err as any).code = 'BIND_FAILED'
        throw err
      } else {
        const err = new Error('所有 20 个候选端口均已被占用')
        ;(err as any).code = 'PORT_EXHAUSTED'
        throw err
      }
    }

    runningServer.on('error', (err: any) => {
      this.handleUnexpectedError(err)
    })
    runningServer.on('close', () => {
      if (this.acceptingRequests) {
        this.handleUnexpectedClose()
      }
    })

    this.startedAt = new Date()

    // 事务性发布发现文件
    try {
      await this.discoveryCoordinator.atomicPublishDiscoveryFile()
    } catch (publishErr) {
      logger.error(
        LogCategory.SYSTEM,
        '[AI Skill API] 发布发现文件事务失败，执行回滚并关闭端口:',
        publishErr
      )
      this.acceptingRequests = false
      const serverToClose = runningServer
      this.server = null
      this.actualPort = 0
      this.startedAt = null
      this.discoveryPresent = false

      // D-05: 发布失败回滚时，确保不保留任何指向已关闭服务的死发现文件
      this.discoveryCoordinator.syncCleanupOnExit()

      await new Promise<void>(r => {
        try {
          serverToClose.closeAllConnections?.()
        } catch {}
        serverToClose.close(() => r())
      })
      throw publishErr
    }

    // 发布成功后才宣告就绪接客
    this.acceptingRequests = true
    logger.info(
      LogCategory.SYSTEM,
      `[AI Skill API] 服务启动成功并原子发布发现文件，监听 http://127.0.0.1:${this.actualPort}`
    )
  }

  /**
   * 两阶段排空停止协议 (Spec §2.3)
   * 阶段一：acceptingRequests=false ➔ 撤销发现文件 ➔ SSE 广播 stopping ➔ 排空在途请求 (预算 1500ms)
   * 阶段二：强制回收连接 ➔ closeAllConnections ➔ 释放端口 (总预算 2000ms)
   */
  async stop(): Promise<void> {
    // 阶段一：排空与撤销
    this.acceptingRequests = false
    await this.discoveryCoordinator.removeConfigFile()
    this.discoveryPresent = false

    // 向所有存量 SSE 客户端广播 stopping 事件
    for (const channel of this.activeSseChannels) {
      try {
        await channel.sendEvent('service-stopping', { reason: 'graceful-shutdown' })
      } catch {}
    }

    // 排空在途请求 (drainBudgetMs 预算)
    const drainStartTime = Date.now()
    while (this.inFlightRequests > 0 && Date.now() - drainStartTime < this.drainBudgetMs) {
      await new Promise(r => setTimeout(r, Math.min(50, this.drainBudgetMs)))
    }

    // 阶段二：强制回收连接与端口
    if (this.server) {
      const serverToClose = this.server
      this.server = null
      this.actualPort = 0
      this.startedAt = null
      this.currentEpoch++

      for (const controller of this.inFlightAbortControllers) {
        try {
          controller.abort()
        } catch {}
      }
      this.inFlightAbortControllers.clear()

      for (const channel of this.activeSseChannels) {
        try {
          channel.close()
        } catch {}
      }
      this.activeSseChannels.clear()

      await Promise.race([
        new Promise<void>(resolve => {
          try {
            serverToClose.closeAllConnections?.()
          } catch {}
          serverToClose.close(() => {
            logger.info(LogCategory.SYSTEM, '[AI Skill API] 服务已正常停止')
            resolve()
          })
        }),
        new Promise<void>(resolve => setTimeout(resolve, this.stopBudgetMs))
      ])
    }

    // 停机时清理 TTS 临时音频目录，杜绝磁盘残留
    await cleanupTtsTempDir(this.ttsTempDir, 'all').catch(() => {})
  }

  /**
   * 注入动态激活能力提供者（由 AISkillApiReconciler 注入，start() 与 refresh() 共用同一 SSOT）
   */
  setActiveCapabilitiesProvider(provider: () => ExternalApiCapabilityId[]): void {
    this.getActiveCapabilitiesProvider = provider
  }

  /**
   * 获取当前激活的能力列表
   */
  getActiveCapabilities(): ExternalApiCapabilityId[] {
    try {
      const caps = this.getActiveCapabilitiesProvider()
      return Array.isArray(caps) ? [...caps] : [...EXTERNAL_API_CAPABILITIES]
    } catch {
      return [...EXTERNAL_API_CAPABILITIES]
    }
  }

  /**
   * 运行期安全刷新发现文件中的 capabilities（仅 running 态生效，严禁停机后死文件复活）
   */
  async refreshDiscoveryCapabilities(): Promise<void> {
    return this.discoveryCoordinator.refreshDiscoveryCapabilities()
  }

  /**
   * 进程退出时的同步清理兜底 (DoD 10)
   */
  syncCleanupOnExit(): void {
    this.discoveryCoordinator.syncCleanupOnExit()
  }

  /**
   * 真实环回 HTTP 探针探活 (带 Nonce)
   */
  async testSelfLoopback(): Promise<ExternalApiTestResultDTO> {
    return testSelfLoopback(this.server, this.actualPort, this.probeNonce)
  }

  private readBody(req: http.IncomingMessage, maxBytes: number = this.maxBodyBytes): Promise<any> {
    return new Promise((resolve, reject) => {
      const buffers: Buffer[] = []
      let totalBytes = 0
      let tooLarge = false

      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          tooLarge = true
          buffers.length = 0
          req.pause()
          const maxMb = Math.round(maxBytes / (1024 * 1024))
          const err: any = new Error(`Payload Too Large: request body exceeds ${maxMb}MB limit`)
          err.statusCode = 413
          reject(err)
          return
        }
        buffers.push(chunk)
      })
      req.on('end', () => {
        if (tooLarge) return
        const raw = Buffer.concat(buffers)
        if (!raw.length) {
          resolve({})
          return
        }

        const contentType = (req.headers['content-type'] || '').toLowerCase()
        let body: string
        if (contentType.includes('gbk') || contentType.includes('gb2312')) {
          try {
            body = iconv.decode(raw, 'gbk')
            resolve(JSON.parse(body))
            return
          } catch {
            // ignore
          }
        }

        try {
          body = raw.toString('utf-8')
          resolve(JSON.parse(body))
          return
        } catch {
          // ignore
        }

        try {
          body = iconv.decode(raw, 'gbk')
          resolve(JSON.parse(body))
          return
        } catch {
          // ignore
        }

        const err: any = new Error('Invalid JSON body')
        err.statusCode = 400
        reject(err)
      })
      req.on('error', reject)
    })
  }

  private recordBusinessRequest(
    req: http.IncomingMessage,
    pathname: string,
    res: http.ServerResponse,
    isProbe: boolean
  ): void {
    if (isProbe) return

    const epoch = this.currentEpoch
    this.inFlightRequests++
    this.totalRequests++

    const rawUa = (req.headers['user-agent'] as string) || 'unknown'
    const cleanedUa = Array.from(
      rawUa.replace(/[\x00-\x1F\x7F-\x9F\u200E\u200F\u202A-\u202E]/g, '')
    )
      .slice(0, 128)
      .join('')

    this.lastCaller = cleanedUa || 'unknown'
    this.lastEndpoint = pathname
    this.lastCallTimestamp = Date.now()

    res.once('close', () => {
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1)
      if (this.currentEpoch === epoch && this.server) {
        this.lastStatusCode = res.statusCode
      }
    })
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean> {
    let pathname = ''
    try {
      // 0. 安全响应头与跨域 OPTIONS 强阻断 (REV-ISS-08.1 DoD)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.method === 'OPTIONS') {
        this.sendError(res, 405, 'Method Not Allowed')
        return true
      }

      const isProbe = req.headers['x-firefly-probe'] === this.probeNonce

      // 1. 服务未就绪且非内部自检探针，返回 503
      if (!this.acceptingRequests && !isProbe) {
        this.sendError(res, 503, 'Service Unavailable: Not accepting requests')
        return true
      }

      // 2. 精确端口 Host 校验 (正则严格匹配 127.0.0.1:port 必带端口且与 actualPort 完全一致)
      const hostHeader = (req.headers.host || '').trim()
      const hostMatch = hostHeader.match(/^127\.0\.0\.1:(\d{1,5})$/)
      if (!hostMatch) {
        this.sendError(res, 403, 'Forbidden: Invalid Host header')
        return true
      }
      const hostPort = Number(hostMatch[1])
      if (this.actualPort > 0 && hostPort !== this.actualPort) {
        this.sendError(res, 403, 'Forbidden: Invalid Host header')
        return true
      }

      // 3. 跨站 Origin 强阻断 (浏览器发起跨站请求必带 Origin)
      if (req.headers.origin) {
        this.sendError(res, 403, 'Forbidden: Cross-origin requests not allowed')
        return true
      }

      // 4. Sec-Fetch-Site 校验 (仅允许 same-origin 与 none)
      const secFetchSite = req.headers['sec-fetch-site']
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        this.sendError(res, 403, 'Forbidden: Sec-Fetch-Site rejected')
        return true
      }

      // 5. 非 GET/HEAD 请求强制 application/json (物理绝杀 Simple CSRF)
      const method = (req.method || 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        const contentType = (req.headers['content-type'] || '').toLowerCase()
        if (!contentType.includes('application/json')) {
          this.sendError(res, 415, 'Unsupported Media Type: application/json required')
          return true
        }
      }

      const parsedUrl = new URL(req.url || '', 'http://127.0.0.1')
      pathname = parsedUrl.pathname || ''
      const query = Object.fromEntries(parsedUrl.searchParams.entries())

      // 6. GET /api/health 纯内存健康检查 (支持自检探针快速放行，并顺带广播最新能力集)
      if (method === 'GET' && pathname === '/api/health') {
        this.sendSuccess(res, {
          status: 'ok',
          service: 'firefly-ai-skill-api',
          schemaVersion: 1,
          pid: process.pid,
          startedAt: this.startedAt?.toISOString() || null,
          apiVersion: '1.2.0',
          uptime: this.getUptimeSec(),
          capabilities: this.getActiveCapabilities()
        })
        return true
      }

      // 7. GET /api/capabilities 纯内存自描述能力热发现端点（供外部 Agent 一次复制长期免重配）
      if (method === 'GET' && pathname === '/api/capabilities') {
        this.recordBusinessRequest(req, pathname, res, isProbe)
        this.sendSuccess(res, {
          capabilities: buildCapabilityDescriptors(this.getActiveCapabilities())
        })
        return true
      }

      // 8. 文件检索、分析详情、工作区与整理草案路由
      const fileHandled = await handleFileAndOrganizeRoute(
        this.host,
        method,
        pathname,
        query,
        req,
        res,
        () => this.recordBusinessRequest(req, pathname, res, isProbe)
      )
      if (fileHandled) return true

      // 9. 多模态扩展能力端点 (/api/ai/ocr, /api/ai/transcribe, /api/ai/synthesize, /api/ai/assert-sensitive)
      if (
        method === 'POST' &&
        (pathname === '/api/ai/ocr' ||
          pathname === '/api/ai/transcribe' ||
          pathname === '/api/ai/synthesize' ||
          pathname === '/api/ai/assert-sensitive')
      ) {
        this.recordBusinessRequest(req, pathname, res, isProbe)
        return await this.handleMultimodalRequest(pathname, req, res)
      }

      return false
    } catch (error: any) {
      if (res.writableEnded || res.destroyed) {
        logger.debug(LogCategory.SYSTEM, `[AI Skill API] 客户端已提前断开: ${pathname}`)
        return true
      }
      logger.error(LogCategory.SYSTEM, `[AI Skill API] 处理请求失败: ${pathname}`, error)
      const statusCode =
        typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 500
      if (statusCode === 413) {
        res.setHeader('Connection', 'close')
      }
      this.sendError(res, statusCode, error?.message || t('内部服务异常'))
      return true
    }
  }

  private async handleMultimodalRequest(
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean> {
    return handleMultimodalRequestRoute(this.host, pathname, req, res)
  }

  private sendStructuredError(
    res: http.ServerResponse,
    statusCode: number,
    payload: { error: string; message: string; [key: string]: any },
    headers?: Record<string, string>
  ) {
    if (res.writableEnded || res.destroyed) return
    try {
      res.statusCode = statusCode
      const responseData = JSON.stringify({ success: false, ...payload })
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Content-Length', Buffer.byteLength(responseData))
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          res.setHeader(k, v)
        }
      }
      res.end(responseData)
    } catch (error: any) {
      logger.error(LogCategory.SYSTEM, '[AI Skill API] 发送结构化错误响应失败', error)
      if (!res.writableEnded && !res.destroyed) {
        res.statusCode = 500
        res.end(JSON.stringify({ success: false, error: t('响应序列化失败') }))
      }
    }
  }

  private sendError(res: http.ServerResponse, statusCode: number, message: string) {
    if (res.writableEnded || res.destroyed) return
    try {
      res.statusCode = statusCode
      const payload = { success: false, error: message }
      const responseData = JSON.stringify(payload)
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Content-Length', Buffer.byteLength(responseData))
      res.end(responseData)
    } catch (error: any) {
      logger.error(LogCategory.SYSTEM, '[AI Skill API] 发送错误响应失败', error)
      if (!res.writableEnded && !res.destroyed) {
        res.statusCode = 500
        res.end(JSON.stringify({ success: false, error: t('响应序列化失败') }))
      }
    }
  }

  private sendSuccess(res: http.ServerResponse, data: any) {
    if (res.writableEnded || res.destroyed) return
    try {
      res.statusCode = 200
      const payload: any = { success: true }
      if (typeof data === 'object' && !Array.isArray(data)) {
        Object.assign(payload, data)
      } else {
        payload.data = data
      }
      const responseData = JSON.stringify(payload)
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Content-Length', Buffer.byteLength(responseData))
      res.end(responseData)
    } catch (error: any) {
      logger.error(LogCategory.SYSTEM, '[AI Skill API] 发送成功响应失败', error)
      if (!res.writableEnded) {
        res.statusCode = 500
        res.end(JSON.stringify({ success: false, error: t('响应序列化失败') }))
      }
    }
  }
}

export const aiSkillApiService = new AISkillApiService()
