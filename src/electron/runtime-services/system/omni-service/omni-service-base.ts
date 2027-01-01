/**
 * Omni Native Service - Omni Rust 原生微服务管理器
 * （class 主体按职责块原样搬移；types/helpers 已抽至同目录子文件）
 */
import { ChildProcess } from 'node:child_process'
import { app } from 'electron'
import { Agent as UndiciAgent, Dispatcher } from 'undici'
import {
  logger,
  LogCategory,
  APP_PORTS,
  ServiceDiscoveryFile,
  ServiceDiscoveryFileV1,
  isPidAlive,
  ConnectedTargetIdentity
} from '@firefly/shared'
import { OmniInstanceLock, OmniTokenManager } from '../omni-security'
import { OmniStatusEvent } from './omni-status-contract'
import { ServeContractCache } from './omni-binary-contract'
import {
  omniDiscoveryPushStatus,
  omniDiscoveryApplyOffline,
  omniDiscoveryApplyStatusEvent,
  omniDiscoveryConnectOnce,
  omniDiscoveryRunStreamLoop,
  omniDiscoveryKickEventStreamReconnect,
  omniDiscoveryEnsureEventStream,
  omniDiscoveryIsCurrentTargetHealthy,
  omniDiscoveryIsCurrentOwner,
  omniDiscoveryHandleDiscoveryFileChanged,
  omniDiscoverySyncFromDiscoveryFileOnce,
  omniDiscoveryRegisterPowerResumeWakeup,
  omniDiscoveryUnmountDiscoveryWatcher,
  omniDiscoveryMountDiscoveryWatcher,
  omniDiscoveryGetDiscoveryFile,
  omniDiscoveryResolveUserDataDir
} from './omni-service-discovery-stream'
import {
  omniFetchHelperOmniFetch,
  omniFetchHelperRestartUnhealthyManaged,
  omniFetchHelperRecordManagedUnhealthyFailure
} from './omni-service-fetch'
import {
  omniStatusQueryIsServiceRunning,
  omniStatusQueryIsReady,
  omniStatusQueryGetVersion
} from './omni-service-status-queries'
import {
  omniDmlHandleKeyEpochMismatch,
  omniDmlPersistDmlCrash,
  omniDmlReadTextFileSafe,
  omniDmlResolveDmlCrashMarker
} from './omni-service-dml-guard'

/** Omni 本地 HTTP 四级通道类型 */
export type OmniFetchKind = 'probe' | 'call' | 'long' | 'stream'

export interface OmniFetchOptions extends RequestInit {
  /** 请求分级：probe(默认3s) / call(默认15s) / long(调用方限时) / stream(长连接不计 inflight) */
  kind?: OmniFetchKind
  /** 覆盖默认超时毫秒数（仅在未传外部 signal 或与外部 signal 合并时生效） */
  timeoutMs?: number
  /** 内部探活/重启流程标记：豁免 unhealthySince 记账与重启触发，仍执行目标同源 ECONNREFUSED/头不匹配自失效 */
  internal?: boolean
  /** 幂等请求标记：仅 GET/HEAD 或显式 idempotent=true 的只读 POST 允许跨代际 401/ECONNREFUSED 重试一次 */
  idempotent?: boolean
}

/** 每次 spawn 冻结的独立代际上下文（彻底取代易受 PID 复用污染的全局 Set） */
export interface LaunchContext {
  readonly generation: number
  readonly child: ChildProcess
  readonly pid: number | undefined
  readonly spawnedWithDml: boolean
  readonly stderrLines: string[]
  stderrPartial: string
  stderrBytes: number
  intentionalKill: boolean
  closed: boolean
  readonly closeDeferred: Promise<void>
  resolveClose: () => void
}

export interface VerifyInstanceResult {
  ok: boolean
  data?: Record<string, any>
  headerInstanceId?: string | null
  timedOut?: boolean
  portRefused?: boolean
  explicitNonTimeoutFailure?: boolean
}

export abstract class OmniServiceBase {
  protected process: ChildProcess | null = null
  protected basePort: number = APP_PORTS.OMNI_SERVER
  protected actualPort: number = APP_PORTS.OMNI_SERVER
  protected baseUrl = `http://127.0.0.1:${APP_PORTS.OMNI_SERVER}`
  protected isStarting = false
  protected startPromise: Promise<boolean> | null = null
  protected cachedVersion: string | null = null
  protected restartAttempts = 0
  protected maxRestartAttempts = 10
  protected restartTimeout: NodeJS.Timeout | null = null
  protected lastCoverDurationMs?: number
  protected coverDurationMap = new Map<string, number>()
  protected readyCallbacks: (() => void | Promise<void>)[] = []
  protected missingBinaryReported = false
  protected missingBinaryRetryAt = 0
  /** 契约不兼容（旧版/错版二进制）错误已上报标记，避免反复刷同一段诊断 */
  protected incompatibleBinaryReported = false
  /** 契约不兼容冷却截止时间：冷却期内不再重复探测与拉起 */
  protected incompatibleBinaryRetryAt = 0
  /** 二进制 CLI 契约结论缓存（键 = 路径 + mtime:size，二进制被覆盖后自动失效） */
  protected readonly serveContractCache = new ServeContractCache()
  /** 可执行文件候选列表进程生命周期缓存 */
  protected cachedExecutableCandidates: string[] | null = null
  protected binaryMissingNotified = false
  protected binaryMissingNotifyDeferred = false
  protected instanceLock: OmniInstanceLock | null = null
  protected tokenManager: OmniTokenManager | null = null
  protected isIntentionalStopping = false
  protected managedLifecycleActive = false
  protected currentMountManifestPath: string | null = null
  protected lastExpectedMounts: {
    manifestPath: string | null
    sharedDir: string | null
    expectedResourceIds: string[]
    strict: boolean
  } | null = null
  protected lastMountValidationError: string | null = null
  /** DirectML 原生崩溃标记文件路径（与主库同级；dbPath 未知时为 null） */
  protected dmlCrashMarkerPath: string | null = null
  /** 是否已判定需强制纯 CPU（进程内即时生效，供自愈重试；跨进程由标记文件承载） */
  protected forceCpuForNextStarts = false

  // —— 严格递增代际、复用态 TTL、Per-launch 上下文与 60s 自愈状态 (Spec v1.7.3) ——
  protected static readonly REUSE_READY_TTL_MS = 30_000
  protected static readonly STARTUP_GRACE_MS = 15_000
  protected static readonly UNHEALTHY_FAILURE_GAP_RESET_MS = 30_000
  protected static readonly UNHEALTHY_RESTART_THRESHOLD_MS = 60_000
  protected static readonly PROBE_DEFAULT_TIMEOUT_MS = 3_000
  protected static readonly CALL_DEFAULT_TIMEOUT_MS = 15_000
  protected static readonly STDERR_MAX_LINES = 32
  protected static readonly STDERR_MAX_BYTES = 8 * 1024
  /** 契约不兼容冷却窗口：期间跳过重复探测与拉起（与二进制缺失冷却同量级） */
  protected static readonly BINARY_CONTRACT_RETRY_MS = 60_000
  /** 单次 `serve --help` 契约探针超时（实测新版 149MB 二进制约 60~120ms，留足冷启动余量） */
  protected static readonly BINARY_CONTRACT_PROBE_TIMEOUT_MS = 5_000

  protected currentGeneration = 0
  protected instanceChangedCallbacks = new Set<(nextGeneration: number) => void>()
  protected lifecycleInactiveCallbacks = new Set<(nextGeneration: number) => void>()
  protected lastVerifiedAtMs = 0
  protected verifyPromise: Promise<boolean> | null = null
  protected currentLaunchCtx: LaunchContext | null = null
  protected inflightCount = 0
  protected unhealthySince: number | null = null
  protected lastFailureAt: number | null = null
  protected restartUnhealthyPromise: Promise<boolean> | null = null
  protected restartPromise: Promise<boolean> | null = null
  protected restartDetailedPromise: Promise<{
    ok: boolean
    outcome: 'ok' | 'failed' | 'cancelled'
  }> | null = null
  protected restartPhase: 'idle' | 'stopping' | 'starting' = 'idle'
  protected queuedFollowupRestart = false
  /** 单调递增的外部停机意图计数（仅外部主动停机与强制退出递增，内部停机不递增） */
  protected stopIntentSeq = 0
  /** 在途外部停机引用计数（每次外部 stop() 1 对 1 绑定 targetStopPromise 结算递减） */
  protected externalStopCount = 0
  /** 实例级不可逆进程退出闩锁（仅 stopImmediatelySync 置 true，永不清除） */
  protected shutdownLatched = false
  /** 当前在途 restartDetailedPromise 入口同步快照的 stopIntentSeq */
  protected restartBaseSeq = 0
  /** 配置变更防抖代际号（每次 scheduleConfigRestart 同步递增） */
  protected configChangeGen = 0
  /** 双配置变更 80ms 防抖定时器句柄 */
  protected configRestartTimer: NodeJS.Timeout | null = null
  protected missingInstanceIdHeaderWarned = false

  /**
   * Omni 本地微服务专用 HTTP Dispatcher
   * 将 headersTimeout 与 bodyTimeout 设为 0（禁用 undici 内部默认 300s 超时），
   * 确保长耗时视频/音频多模态感知或批量向量计算完全由 AbortSignal 业务超时控制，
   * 杜绝在 300s 时触发 UND_ERR_HEADERS_TIMEOUT 扼杀 CPU 兜底推理。
   */
  protected readonly omniDispatcher: Dispatcher = new UndiciAgent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connectTimeout: 10_000,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000
  })

  /** 获取当前严格递增的 Omni 实例代际号 */
  public getGeneration(): number {
    return this.currentGeneration
  }

  /** 订阅 Omni 新实例就绪/采纳切换事件（传递严格递增的转移后新代际） */
  public onInstanceChanged(callback: (nextGeneration: number) => void): () => void {
    this.instanceChangedCallbacks.add(callback)
    return () => {
      this.instanceChangedCallbacks.delete(callback)
    }
  }

  /** 订阅 Omni 生命周期失活事件（停机或崩溃时先递增代际再发出转移后新代际） */
  public onLifecycleInactive(callback: (nextGeneration: number) => void): () => void {
    this.lifecycleInactiveCallbacks.add(callback)
    return () => {
      this.lifecycleInactiveCallbacks.delete(callback)
    }
  }

  protected emitInstanceChanged(nextGeneration: number): void {
    for (const cb of this.instanceChangedCallbacks) {
      try {
        cb(nextGeneration)
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] onInstanceChanged 回调执行异常:', err)
      }
    }
  }

  protected emitLifecycleInactive(nextGeneration: number): void {
    for (const cb of this.lifecycleInactiveCallbacks) {
      try {
        cb(nextGeneration)
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] onLifecycleInactive 回调执行异常:', err)
      }
    }
  }

  /** 判断当前是否存在存活的托管子进程 */
  protected hasLiveManagedProcess(): boolean {
    return Boolean(
      this.process &&
      this.process.exitCode === null &&
      this.process.signalCode === null &&
      !this.process.killed
    )
  }

  /** 判断当前复用态记录的外部 PID 是否仍存活 */
  protected isAdoptedPidAlive(): boolean {
    if (this.process !== null) return false
    const pid = this.expectedIdentity?.pid
    return typeof pid === 'number' && pid > 0 && isPidAlive(pid)
  }

  /** 判断是否仍处于最近一次拉起后的启动宽限期内 */
  protected isWithinStartupGrace(): boolean {
    return (
      this.lastSpawnedAt > 0 && Date.now() - this.lastSpawnedAt < OmniServiceBase.STARTUP_GRACE_MS
    )
  }

  /** 判断请求 URL 的 origin 是否严格等于当前已采纳的 baseUrl */
  protected isRequestTargetCurrentBaseUrl(url: string | URL): boolean {
    try {
      const targetOrigin = new URL(typeof url === 'string' ? url : url.toString()).origin
      const currentOrigin = new URL(this.baseUrl).origin
      return targetOrigin === currentOrigin
    } catch {
      return false
    }
  }

  /** 复用态/已采纳身份立即自失效（ECONNREFUSED 或 X-Omni-Instance-Id 不匹配触发） */
  protected invalidateAdoptedIdentity(reason: string): void {
    // 若当前尚未采纳任何外部实例且无连接/版本缓存（例如冷启动首次建连探测阶段），无需清零或输出误导告警
    if (!this.expectedIdentity && !this.connectedTarget && !this.cachedVersion) {
      return
    }
    logger.warn(
      LogCategory.SYSTEM,
      `[OmniService] 检测到当前实例身份失效 (${reason})，立即清零采纳状态`
    )
    this.expectedIdentity = null
    this.cachedVersion = null
    this.connectedTarget = null
    this.lastVerifiedAtMs = 0
  }

  /** 统一记录托管进程不健康失败并在满足 60s 且无其他在途请求时触发单飞有序重启 */
  protected recordManagedUnhealthyFailure(countSelfInflight: boolean): void {
    omniFetchHelperRecordManagedUnhealthyFailure(this, countSelfInflight)
  }

  /**
   * 托管进程持续不健康满 60s 后的单飞自愈恢复终态：
   * 强杀前必经一次新鲜的 `verifyOmniInstance(internal: true)` 失败确证，
   * 确证失败才经 `ctx.intentionalKill = true` 有序重启一次，防误杀与递归风暴。
   */
  public async restartUnhealthyManaged(): Promise<boolean> {
    return omniFetchHelperRestartUnhealthyManaged(this)
  }

  /**
   * 针对 Omni 本地进程的统一四级 HTTP 通道封装（注入 omniDispatcher）：
   * ① `probe`(默认3s) / `call`(默认15s) / `long`(调用方控制) / `stream`(不计 inflightCount)
   * ② 仅当请求目标等于当前已采纳 `baseUrl` 时，对 2xx 核验 `X-Omni-Instance-Id` 响应头（匹配刷新 TTL 并清零不健康计数；不匹配立即自失效）
   * ③ 仅对目标等于当前 `baseUrl` 的复用态 `ECONNREFUSED` 执行自失效
   * ④ 非 `internal` 的 `probe`/`call` 遇超时、`ECONNRESET` 或 5xx 且托管进程存活时累计不健康窗口，满 60s 且 `otherInflight === 0` 触发 `restartUnhealthyManaged()`
   */
  public async omniFetch(url: string | URL, init?: OmniFetchOptions): Promise<Response> {
    return omniFetchHelperOmniFetch(this, url, init)
  }

  /** 开发态二进制热更新检测周期 (毫秒) */
  protected static readonly DEV_BINARY_WATCH_INTERVAL_MS = 3_000
  /** 本服务已拉起二进制的签名 (mtimeMs:size) */
  protected spawnedBinarySignature: string | null = null
  /** 最近一次成功拉起子进程的时间戳，用于启动冷静期保护 */
  protected lastSpawnedAt = 0
  /** 热更新待确认的候选签名 */
  protected pendingUpdateSignature: string | null = null
  /** 候选签名首次被发现的时间戳（用于防抖稳定期判断） */
  protected pendingUpdateSince = 0
  /** 开发态二进制热更新轮询定时器 */
  protected devBinaryWatchTimer: NodeJS.Timeout | null = null
  /** 密钥代次失配防重复弹窗标志 */
  protected isKeyEpochMismatchPrompted = false

  // —— 跨模块服务发现与零轮询 SSE 单循环状态机字段 (Spec v2.3) ——
  protected static readonly OFFLINE_CONFIRM_FAILURES = 3
  protected discoveryFile: ServiceDiscoveryFile | null = null
  protected discoveryWatchDispose: (() => void) | null = null
  protected stopController: AbortController = new AbortController()
  protected stopEpoch = 0
  protected connectionEpoch = 0
  protected activeLoopEpoch: number | null = null
  protected eventStreamAbortController: AbortController | null = null
  protected reconnectAbortController: AbortController | null = null
  protected connectedTarget: ConnectedTargetIdentity | null = null
  protected expectedIdentity: { pid?: number; instanceId?: string; port?: number } | null = null
  protected consecutiveFailures = 0
  protected lastAppliedRevision = 0
  protected lastAppliedInstanceId: string | null = null
  protected lastStatusEvent: OmniStatusEvent | null = null
  protected stopPromise: Promise<void> | null = null
  protected expectedMasterDbPath: string | null = null
  protected expectedVectorsDir: string | null = null
  protected powerResumeListener: (() => void) | null = null

  /** 解析并缓存 DirectML 崩溃标记文件路径（与主库同级；dbPath 未知时沿用上次缓存）。 */
  protected resolveDmlCrashMarker(dbPath: string | null | undefined): string | null {
    return omniDmlResolveDmlCrashMarker(this, dbPath)
  }

  protected readTextFileSafe(file: string): string | null {
    return omniDmlReadTextFileSafe(this, file)
  }

  /**
   * 持久化 DirectML 原生崩溃标记（滑动窗口两击计数），并在本进程内立即生效（后续 `start()` 直接走纯 CPU）。
   * 写入失败不阻断（仅告警）：跨进程兜底失效时，本次进程内重试仍会强制 CPU。
   */
  protected persistDmlCrash(marker: string | null, exitCode = 0): void {
    omniDmlPersistDmlCrash(this, marker, exitCode)
  }

  /**
   * 拦截处理 Omni KeyEpoch 失配，触发前端大白话 UX 提示与系统通知 (Ticket 07)
   */
  protected handleKeyEpochMismatch(detail: string): void {
    omniDmlHandleKeyEpochMismatch(this, detail)
  }

  /**
   * 注册 Omni 服务启动/重启就绪回调
   * 用于在 Omni 进程初次就绪或崩溃重启恢复时触发自定义音色重注册等动作
   */
  public onReady(callback: () => void | Promise<void>): void {
    this.readyCallbacks.push(callback)
    if (this.process && !this.process.killed && !this.isStarting) {
      Promise.resolve(callback()).catch(err => {
        logger.warn(LogCategory.SYSTEM, '[OmniService] onReady 回调执行异常:', err)
      })
    }
  }

  protected notifyReady(): void {
    for (const cb of this.readyCallbacks) {
      try {
        Promise.resolve(cb()).catch(err => {
          logger.warn(LogCategory.SYSTEM, '[OmniService] onReady 回调执行异常:', err)
        })
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] onReady 同步调用异常:', err)
      }
    }
  }

  protected constructor() {
    try {
      if (app && typeof app.on === 'function') {
        app.on('will-quit', () => {
          this.stopDevBinaryWatch()
          this.stopImmediatelySync()
        })
        app.on('before-quit', () => {
          this.stopDevBinaryWatch()
          // 正常退出走两阶段优雅停机（与 main/index.ts 中的 await omniService.stop() 通过 stopPromise 合并去重），
          // 避免抢跑强杀短路 Rust 侧 stopping 终帧与 omni-config.json 自删
          void this.stop()
        })
      }

      // 注册 Node.js 进程级退出事件（针对开发模式下 Ctrl+C 或终端被杀）
      const cleanExit = () => {
        this.stopDevBinaryWatch()
        this.stopImmediatelySync()
      }
      process.once('exit', cleanExit)
      process.once('SIGINT', cleanExit)
      process.once('SIGTERM', cleanExit)

      // 注册系统休眠唤醒（powerMonitor.resume）与 userData/run/omni-config.json 目录监听
      this.registerPowerResumeWakeup()
      this.mountDiscoveryWatcher()

      if (process.platform === 'win32') {
        process.once('message', (msg: any) => {
          if (msg === 'shutdown') {
            this.stopImmediatelySync()
          }
        })
      }

      // 监听 Desktop 端 OCR 与分析相关的 ConfigKey 变更，实时自动推送到 Omni
      import('../../../config/config-orchestrator')
        .then(({ ConfigOrchestrator }) => {
          const orchestrator = ConfigOrchestrator.getInstance()
          // 注意：VIDEO_SOFT_TOKEN_BUDGET 不在此列——它是逐请求参数（随 perceive 请求体透传），不进全局 OmniConfig
          const ocrKeys = [
            'ENABLE_IMAGE_OCR',
            'ENABLE_DOCUMENT_OCR',
            'MAX_DOCUMENT_OCR_ITEMS',
            'ENABLE_OFFICE_COVER',
            'OCR_MODEL_SIZE',
            'MAX_DOCUMENT_OCR_FILE_SIZE',
            'MAX_CONTENT_SIZE_KB',
            'MAX_FILE_SIZE',
            'ANALYSIS_MODE',
            'REUSE_BASIC_ANALYSIS_DATA',
            // 抽帧间隔已由引擎按预算自决，不再进配置监听；语音识别时长仍需同步为引擎默认值
            'AUDIO_ANALYSIS_DURATION'
          ] as const
          ocrKeys.forEach(key => {
            orchestrator.onValueChange(key as any, () => {
              this.syncConfigFromDesktop().catch(() => {})
            })
          })

          // 监听多模态嵌入档位与 MRL 维度变更，统一经 80ms 防抖入口触发优雅热重启
          orchestrator.onValueChange('AI_EMBEDDING_PROFILE' as any, (newVal, oldVal) => {
            if (newVal && oldVal && newVal !== oldVal) {
              this.scheduleConfigRestart(`AI_EMBEDDING_PROFILE 变更 (${oldVal} -> ${newVal})`)
            }
          })
          orchestrator.onValueChange('EMBEDDING_MRL_DIMENSION' as any, (newVal, oldVal) => {
            if (newVal && oldVal && newVal !== oldVal) {
              this.scheduleConfigRestart(`EMBEDDING_MRL_DIMENSION 变更 (${oldVal} -> ${newVal})`)
            }
          })
        })
        .catch(() => {})
    } catch {}
  }

  public getBaseUrl(): string {
    return this.baseUrl
  }

  /** 获取最近一次经 SSE 采纳的 Omni 状态事件快照 */
  public getLastStatusEvent(): OmniStatusEvent | null {
    return this.lastStatusEvent
  }

  /** 当前是否处于 Dormant 静默挂起态（无活跃 SSE 流循环） */
  public isDormant(): boolean {
    return this.activeLoopEpoch === null && this.connectedTarget === null
  }

  /** 解析 Desktop userData 绝对路径 */
  protected resolveUserDataDir(): string | null {
    return omniDiscoveryResolveUserDataDir(this)
  }

  /** 惰性获取 `userData/run/omni-config.json` 发现文件管理器 */
  protected getDiscoveryFile(): ServiceDiscoveryFile | null {
    return omniDiscoveryGetDiscoveryFile(this)
  }

  /** 挂载 `userData/run/omni-config.json` 单例 DirWatcher 监听 */
  protected mountDiscoveryWatcher(): void {
    omniDiscoveryMountDiscoveryWatcher(this)
  }

  /** 卸载 `userData/run/omni-config.json` 目录监听 */
  protected unmountDiscoveryWatcher(): void {
    omniDiscoveryUnmountDiscoveryWatcher(this)
  }

  /** 注册系统休眠唤醒（PowerEventHub resume）纯事件唤醒源 */
  protected registerPowerResumeWakeup(): void {
    omniDiscoveryRegisterPowerResumeWakeup(this)
  }

  /** 单次重读 `userData/run/omni-config.json` 并按需触发 SSE 重连（供 resume / 焦点刷新等事件源使用） */
  public syncFromDiscoveryFileOnce(options?: { resetFailures?: boolean }): void {
    omniDiscoverySyncFromDiscoveryFileOnce(this, options)
  }

  /** 处理发现文件变更事件：严格按「校验同源 → 先更新端口与预期身份 → 后 kick」顺序执行 */
  protected handleDiscoveryFileChanged(
    info: ServiceDiscoveryFileV1 | null,
    resetFailures = true
  ): void {
    omniDiscoveryHandleDiscoveryFileChanged(this, info, resetFailures)
  }

  /** 8 阶段双代际归属校验：彻底阻断旧连接延迟回调覆盖新连接状态 */
  protected isCurrentOwner(myEpoch: number, myStopEpoch: number): boolean {
    return omniDiscoveryIsCurrentOwner(this, myEpoch, myStopEpoch)
  }

  /** 判断当前 SSE 连接是否针对当前目标健康在线 */
  protected isCurrentTargetHealthy(expectedTarget?: ConnectedTargetIdentity): boolean {
    return omniDiscoveryIsCurrentTargetHealthy(this, expectedTarget)
  }

  /** 确保单循环 SSE 状态流已建立（幂等入口） */
  public ensureEventStream(): void {
    omniDiscoveryEnsureEventStream(this)
  }

  /** 事件驱动抢占重连（支持三元组身份比对与失败计数重置） */
  public kickEventStreamReconnect(options?: {
    expectedTarget?: ConnectedTargetIdentity
    resetFailures?: boolean
  }): void {
    omniDiscoveryKickEventStreamReconnect(this, options)
  }

  /** 单循环 SSE 状态驱动器（10s Connect + 35s Read 双阶看门狗 + DORMANT_MAX_ATTEMPTS=5 有界退避） */
  protected async runStreamLoop(myEpoch: number, myStopEpoch: number): Promise<void> {
    return omniDiscoveryRunStreamLoop(this, myEpoch, myStopEpoch)
  }

  /** 执行单次 SSE 建连与流读取（严格落实 10s Connect + 35s Read 看门狗与锁释放顺序） */
  protected async connectOnce(
    myEpoch: number,
    myStopEpoch: number
  ): Promise<'stopping' | 'eof' | 'failed'> {
    return omniDiscoveryConnectOnce(this, myEpoch, myStopEpoch)
  }

  /** 应用经同源校验的 SSE 状态帧：按 instanceId + revision 严格保序 */
  protected applyStatusEvent(evt: OmniStatusEvent, targetBaseUrl: string): void {
    omniDiscoveryApplyStatusEvent(this, evt, targetBaseUrl)
  }

  /** 标记离线并向渲染进程广播（stop 期间抑制重复闪烁） */
  protected applyOffline(): void {
    omniDiscoveryApplyOffline(this)
  }

  /**
   * 基于当前状态快照推送至渲染进程（omni:status-changed），不再主动发起周期轮询探活
   */
  protected async pushStatus(): Promise<void> {
    return omniDiscoveryPushStatus(this)
  }

  /**
   * 获取 Omni 引擎版本号
   */
  public async getVersion(): Promise<string> {
    return omniStatusQueryGetVersion(this)
  }

  /**
   * 同步判定 Omni 服务是否已处于就绪运行态（纯同步布尔谓词，无异步阻塞开销）：
   * ① 托管活体（含 signalCode === null）
   * ② 采纳复用活体（instanceId 有效且 30s TTL 未过期；过期同步返回 false，由 ensureRunning 慢路径单飞刷新）
   */
  public isReady(): boolean {
    return omniStatusQueryIsReady(this)
  }

  /**
   * 检查 Omni 服务是否处于运行状态（isReady 的友好别名）
   */
  public isServiceRunning(): boolean {
    return omniStatusQueryIsServiceRunning(this)
  }

  protected visualTaggerAvailable = true
  protected startupVisualReconcileInFlight = false
  protected visualVocabWarmingPending = false
  protected visualVocabRefreshInFlight = false
  protected visualVocabRefreshQueued = false

  /**
   * 配置变更消费侧防抖重启入口：
   * - 未启动态（兼顾外部复用态）直接短路跳过；
   * - 80ms 防抖窗口合并连续配置写入，到期同步校验 stopIntentSeq/configChangeGen/managedLifecycleActive/shutdownLatched 后直接同步调用 restart()。
   */
  protected scheduleConfigRestart(reason: string, debounceMs = 80): void {
    if (
      !this.managedLifecycleActive ||
      this.shutdownLatched ||
      this.externalStopCount > 0 ||
      (!this.process &&
        !this.startPromise &&
        !this.restartPromise &&
        !this.restartDetailedPromise &&
        !this.isReady())
    ) {
      logger.debug(
        LogCategory.SYSTEM,
        `[OmniService] 跳过配置变更重启 (${reason})：Omni 尚未启动或处于未托管/停机/关机态`
      )
      return
    }

    if (this.configRestartTimer) {
      clearTimeout(this.configRestartTimer)
      this.configRestartTimer = null
    }

    const scheduledGen = ++this.configChangeGen
    const scheduledSeq = this.stopIntentSeq
    logger.info(
      LogCategory.SYSTEM,
      `[OmniService] 检测到 ${reason}，已安排 ${debounceMs}ms 防抖重启 (gen=${scheduledGen}, seq=${scheduledSeq})...`
    )

    this.configRestartTimer = setTimeout(() => {
      this.configRestartTimer = null
      if (
        this.stopIntentSeq !== scheduledSeq ||
        this.configChangeGen !== scheduledGen ||
        !this.managedLifecycleActive ||
        this.shutdownLatched ||
        this.externalStopCount > 0
      ) {
        logger.debug(
          LogCategory.SYSTEM,
          `[OmniService] 取消已过期的配置变更防抖重启 (${reason}, gen=${scheduledGen}/${this.configChangeGen}, seq=${scheduledSeq}/${this.stopIntentSeq})`
        )
        return
      }
      // 直接同步调用 restart()，不额外包裹 Promise.resolve().then(...)，消除校验与 seq0 快照之间的微任务穿透窗口
      void this.restart().catch(err => {
        logger.warn(LogCategory.SYSTEM, '[OmniService] 配置变更防抖重启异常:', err)
      })
    }, debounceMs)
  }

  public lastSpawnedExePath: string | null = null
  public abstract stopDevBinaryWatch(): void
  public abstract stopImmediatelySync(): void
  public abstract stop(options?: { internal?: boolean }): Promise<void>
  public abstract restart(): Promise<boolean>
  public abstract syncConfigFromDesktop(): Promise<boolean>
}
