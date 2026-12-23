/**
 * Engine Bridge Service - 桌面端与 Tier 2 上层 AI 引擎的桥接服务
 * （class 主体按职责职责块原样搬移；types/constants 已抽至同目录子文件）
 */
import {
  logger,
  LogCategory,
  ServiceDiscoveryFile,
  type ServiceDiscoveryFileV1,
  SSE_CONNECT_TIMEOUT_MS,
  SSE_READ_WATCHDOG_MS,
  DORMANT_MAX_ATTEMPTS,
  SseWatchdogTimeoutError,
  type ConnectedTargetIdentity,
  readWithWatchdog,
  sleepCancellable,
  isPathEqual,
  isTestEnvironment
} from '@firefly/shared'
import {
  isEngineMissingCooldownActive,
  isServiceUsableStatus,
  shouldTriggerServiceStartAt
} from '../service-start-policy'
import { engineSwappingCoordinator } from '../engine-swapping-coordinator'
import { moduleHibernationCoordinator } from '../../hibernation/module-hibernation-coordinator'
import {
  TIER2_ENGINE_PORT,
  ENGINE_MODELS_PATH,
  ENGINE_LIST_PATH,
  STATUS_TIMEOUT_MS,
  MODELS_TIMEOUT_MS,
  MODELS_REFRESH_TTL_MS,
  MODELS_RETRY_MS,
  PORT_SCAN_RANGE,
  PORT_PROBE_TIMEOUT_MS,
  PORT_RELEASE_WAIT_MS,
  OFFLINE_CONFIRM_FAILURES,
  STREAM_RECONNECT_BACKOFFS_MS
} from './constants'
import type { Tier2EngineStatus } from './types'

import { EngineBridgeBase } from './engine-bridge-base'

export abstract class EngineBridgeStreamMixin extends EngineBridgeBase {
  /**
   * 核验发现文件或引擎状态上报的 userDataDir 是否与当前桌面实例同源（isPathEqual）
   * - 若字段非空且路径不等，视为其他 Worktree 实例，严禁采纳
   */
  protected isSameOriginUserDataDir(candidate?: string | null): boolean {
    if (typeof candidate !== 'string' || !candidate.trim()) {
      return true
    }
    return isPathEqual(candidate, this.userDataPath)
  }

  /**
   * 读取并校验同源发现文件（userData/run/engine-config.json）
   */
  protected readSameOriginDiscovery(): ServiceDiscoveryFileV1 | null {
    const info = this.discoveryFile.read({ verifyPid: true })
    if (!info) {
      return null
    }
    if (!this.isSameOriginUserDataDir(info.userDataDir)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 发现文件 userDataDir 不同源 (${info.userDataDir} !== ${this.userDataPath})，拒绝采纳`
      )
      return null
    }
    return info
  }

  /**
   * 挂载 userData/run/engine-config.json 目录监听器（纯事件驱动，支持 stop -> doStart 重臂）
   */
  protected armDiscoveryWatcher(): void {
    if (this.discoveryWatchUnsubscribe) {
      return
    }
    try {
      this.discoveryWatchUnsubscribe = this.discoveryFile.watch(info => {
        this.handleDiscoveryFileChange(info)
      })
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 挂载 engine-config.json 目录监听失败:', err)
    }
  }

  /**
   * 卸载 DirWatcher 订阅（stop 同步段调用）
   */
  protected disarmDiscoveryWatcher(): void {
    if (this.discoveryWatchUnsubscribe) {
      try {
        this.discoveryWatchUnsubscribe()
      } catch {
        // 忽略退订异常
      }
      this.discoveryWatchUnsubscribe = null
    }
  }

  /**
   * 构造期条件式自引导：仅当同源发现文件存在且 PID 存活时启动单循环建连；
   * 否则保持 Dormant 静默态（0 定时器、0 网络请求）。
   */
  protected bootstrapFromDiscoveryFile(): void {
    const info = this.readSameOriginDiscovery()
    if (!info) {
      return
    }
    this.activePort = info.port
    this.kickEventStreamReconnect({
      expectedTarget: {
        baseUrl: info.baseUrl,
        pid: info.pid,
        instanceId: info.instanceId
      },
      resetFailures: true
    })
  }

  /**
   * 唤醒源 3：处理 userData/run/engine-config.json 变更事件（绕过熔断器 canExecute 门控）
   */
  public handleDiscoveryFileChange(info: ServiceDiscoveryFileV1 | null): void {
    if (this.stopController.signal.aborted) {
      return
    }
    if (!info) {
      return
    }
    if (!this.isSameOriginUserDataDir(info.userDataDir)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 忽略跨 Worktree 发现文件变更 (${info.userDataDir} !== ${this.userDataPath})`
      )
      return
    }
    this.activePort = info.port
    this.kickEventStreamReconnect({
      expectedTarget: {
        baseUrl: info.baseUrl,
        pid: info.pid,
        instanceId: info.instanceId
      },
      resetFailures: true
    })
  }

  /**
   * 唤醒源 5：系统休眠唤醒（powerMonitor.on('resume')）无闪烁重建 SSE 连接
   */
  public handleSystemResume(): void {
    if (this.stopController.signal.aborted) {
      return
    }
    this.discoveryFile.rearmWatcher()
    const info = this.readSameOriginDiscovery()
    if (info) {
      this.activePort = info.port
      // 系统唤醒后底层 TCP 可能已半开：先强制清空旧 connectedTarget 再抢占重建，期间不调用 applyOffline 避免 UI 闪烁
      this.connectedTarget = null
      this.kickEventStreamReconnect({
        expectedTarget: {
          baseUrl: info.baseUrl,
          pid: info.pid,
          instanceId: info.instanceId
        },
        resetFailures: true
      })
      return
    }
    if (this.lastRawStatus !== null || this.process !== null || this.connectedTarget !== null) {
      this.connectedTarget = null
      this.kickEventStreamReconnect({ resetFailures: true })
    }
  }

  /**
   * 唤醒源 6：主窗口获焦（browser-window-focus）或显式刷新时单次重读发现文件
   * 仅当 instanceId / revision / port 变化或当前离线而文件显示存活时触发重连
   */
  public handleWindowFocusRefresh(): void {
    if (this.stopController.signal.aborted) {
      return
    }
    this.discoveryFile.rearmWatcher()
    const info = this.readSameOriginDiscovery()
    if (!info) {
      return
    }
    const needsKick =
      this.lastRawStatus === null ||
      !this.isCurrentTargetHealthy() ||
      info.port !== this.activePort ||
      (Boolean(info.instanceId) && info.instanceId !== this.connectedTarget?.instanceId) ||
      info.revision > this.lastAppliedRevision
    if (!needsKick) {
      return
    }
    this.activePort = info.port
    this.kickEventStreamReconnect({
      expectedTarget: {
        baseUrl: info.baseUrl,
        pid: info.pid,
        instanceId: info.instanceId
      },
      resetFailures: true
    })
  }

  /** 获取当前 SSE 状态机所处阶段（供可观测性日志与单元测试断言） */
  public getStreamState(): 'dormant' | 'streaming' | 'reconnecting' {
    if (this.isCurrentTargetHealthy()) {
      return 'streaming'
    }
    if (this.activeLoopEpoch !== null) {
      return 'reconnecting'
    }
    return 'dormant'
  }

  /** 获取当前连接的引擎目标身份三元组（供测试与诊断） */
  public getConnectedTarget(): ConnectedTargetIdentity | null {
    return this.connectedTarget ? { ...this.connectedTarget } : null
  }

  /** 获取本实例关联的 ServiceDiscoveryFile（供测试断言与诊断） */
  public getDiscoveryFile(): ServiceDiscoveryFile {
    return this.discoveryFile
  }

  /**
   * 单一事实来源：仅在 ready/processing 态提取合法正整数 runtime_params.ctx_size，离线或过渡态返回 null
   */
  protected extractEffectiveCtxSize(raw: Tier2EngineStatus | null | undefined): number | null {
    if (!raw || (raw.status !== 'ready' && raw.status !== 'processing')) {
      return null
    }
    const val = (raw.runtime_params as { ctx_size?: unknown } | undefined)?.ctx_size
    return typeof val === 'number' && Number.isFinite(val) && val >= 1 ? Math.floor(val) : null
  }

  /** 采纳探活结果：刷新版本缓存与原始状态，并异步刷新模型计数 */
  public applyStatus(data: Tier2EngineStatus): void {
    // 1. 同源身份核验：若携带 user_data_dir 且与当前实例不一致，严禁采纳
    if (!this.isSameOriginUserDataDir(data.user_data_dir)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 拒绝采纳异源引擎状态 (user_data_dir=${data.user_data_dir} !== ${this.userDataPath})`
      )
      return
    }

    // 2. instance_id 切换时重置 lastAppliedRevision = 0，随后执行 revision 单调保序
    if (typeof data.instance_id === 'string' && data.instance_id.length > 0) {
      if (this.lastAppliedInstanceId !== null && this.lastAppliedInstanceId !== data.instance_id) {
        this.lastAppliedRevision = 0
      }
      this.lastAppliedInstanceId = data.instance_id
    }
    if (typeof data.revision === 'number' && Number.isFinite(data.revision) && data.revision > 0) {
      // 仅在当前已在线（lastRawStatus 非空）时按 revision 丢弃乱序/重复帧；
      // 离线恢复期间必须放行同实例同 revision 快照，否则引擎空闲无状态变更时 Desktop 会永久卡在「未连接」
      if (this.lastRawStatus !== null && data.revision <= this.lastAppliedRevision) {
        return
      }
      this.lastAppliedRevision = data.revision
    }

    if (typeof data.version === 'string' && data.version) {
      this.versionCache = data.version
    }
    const prevModel =
      this.lastRawStatus?.current_model || this.lastRawStatus?.model || this.lastKnownModel
    const currentModel = data.current_model || data.model || data.loaded_models?.[0] || null
    const modelChanged = currentModel !== null && currentModel !== prevModel
    // 槽位变更检测：引擎 UI 切换嵌入/语言模型时 current_model 可能不变或置空，
    // 若只检测 current_model 会漏播广播，渲染层只能等下个状态刷新 —— Footer 模型状态「不同步」的延迟根因
    const langSlotChanged =
      (data.active_language_model || null) !== (this.lastRawStatus?.active_language_model || null)
    const embSlotChanged =
      (data.active_embedding_model || null) !== (this.lastRawStatus?.active_embedding_model || null)
    const prevStatus = this.lastRawStatus?.status
    const statusChanged = data.status !== prevStatus
    const prevCtxSize = this.extractEffectiveCtxSize(this.lastRawStatus)
    const nextCtxSize = this.extractEffectiveCtxSize(data)
    const ctxSizeChanged = nextCtxSize !== prevCtxSize
    const prevGpuLayers = this.lastRawStatus?.runtime_params?.n_gpu_layers ?? null
    const nextGpuLayers = data.runtime_params?.n_gpu_layers ?? null
    const prevBackend = this.lastRawStatus?.active_backend ?? this.lastRawStatus?.backend ?? null
    const nextBackend = data.active_backend ?? data.backend ?? null
    const offloadParamsChanged = prevGpuLayers !== nextGpuLayers || prevBackend !== nextBackend
    const wasOffline = this.lastRawStatus === null

    this.lastRawStatus = data
    // current_model 有值时更新缓存，服务停止后保留上次值供 UI 展示
    if (currentModel) {
      this.lastKnownModel = currentModel
    }
    // 同步引擎侧真实错误信息：严禁在引擎上报 status=error 或携带 last_error 时无条件清空，
    // 否则桌面端错误弹窗永远退回「发生未知错误 / 详细信息: AI服务异常」；
    // stopped 态亦保留 startService() 刚记录的失败原因，仅在服务真正进入启动/就绪/处理态时清错。
    const incomingEngineError =
      (typeof data.last_error === 'string' && data.last_error.trim()) ||
      (typeof data.error === 'string' && data.error.trim()) ||
      null
    const prevLastError = this.lastError
    if (data.status === 'error' || incomingEngineError) {
      this.setLastError(incomingEngineError ?? this.lastError)
    } else if (
      data.status === 'ready' ||
      data.status === 'processing' ||
      data.status === 'starting'
    ) {
      // 推理服务已进入启动/就绪/处理态：清掉历史启动超时等陈旧错误，避免「已就绪却仍显示超时」
      this.setLastError(null)
    }
    // 挂载点 1：首次跃迁进入 status === 'error' 时直采 engine_lifecycle_fault（消灭 Tauri 引擎故障黑盒）
    if (data.status === 'error' && prevStatus !== 'error') {
      this.reportLifecycleFault(
        'engine_error',
        data.last_error_code ?? this.lastErrorCode,
        data.last_stderr_tail ?? incomingEngineError
      )
    }
    const errorChanged = this.lastError !== prevLastError
    // 状态变化（错误变更、模型切换、激活槽位切换、运行状态 ready/processing 切换、运行时上下文窗口变化、从离线恢复）时立即广播，无需等待后续异步操作
    if (
      errorChanged ||
      modelChanged ||
      langSlotChanged ||
      embSlotChanged ||
      statusChanged ||
      ctxSizeChanged ||
      offloadParamsChanged ||
      wasOffline
    ) {
      this.broadcastStatus()
    }
    // PRD-0044：探活成功后异步刷新已安装模型计数，不阻塞探活关键路径。
    // 该端点每次请求都要引擎侧全盘扫描，故按 TTL 节流，不跟随高频事件无脑重扫（见 shouldRefreshModelCount）
    if (data.status !== 'stopping' && this.shouldRefreshModelCount()) {
      void this.refreshModelCount()
    }
    // 异步刷新当前引擎适配类型（Footer「兼容模式」标记依据），不阻塞探活关键路径
    if (data.status !== 'stopping') {
      void this.refreshBackendMatchType()
      // 异步对齐思考模式（引擎 UI 变更后 desktop 请求级/Footer 需感知），不阻塞探活关键路径
      void this.syncThinkingModeFromEngine()
      // 确保已连接 SSE 实时状态流（用于毫秒级捕获引擎 API 开始/完成状态）
      this.ensureEventStream()
    }

    // 联动模型置换门闩：若引擎处于 Failed 状态则永久中止，若 stopped/stopping 则可重试中止
    if (data.status === 'error' || (data as any).reason === 'ProcessStatus::Failed') {
      engineSwappingCoordinator.abortSwapping({
        kind: 'permanent',
        code: 'engine_failed',
        message: 'AI engine failed to start (ProcessStatus::Failed)'
      })
    } else if (data.status === 'stopped' || data.status === 'stopping') {
      engineSwappingCoordinator.abortSwapping({
        kind: 'retryable',
        code: 'engine_stopped',
        message: 'AI engine service is not started'
      })
    }

    // 因分析进行中被推迟的二进制热更新：引擎回到空闲（ready）后补一次检测并重启
    if (this.deferredBinaryRestart && data.status === 'ready') {
      this.deferredBinaryRestart = false
      logger.info(
        LogCategory.SYSTEM,
        '[EngineBridge] 引擎已空闲，开始应用推迟的二进制更新（重启加载新版本）'
      )
      setTimeout(() => {
        void this.checkBinaryUpdated()
      }, 800)
    }

    // 同步引擎运行状态至休眠协调器（消除「引擎实际运行但 UI 显示已释放」的状态撒谎）
    // 懒加载避免 engine-bridge ↔ hibernation 的循环依赖（coordinator 注入了 engineBridgeService）
    this.syncEngineStateToCoordinator(data.status)
  }

  /**
   * 将引擎探活状态同步至休眠协调器的 runtimeStore
   * 懒加载 coordinator 单例，避免模块初始化时形成循环依赖
   *
   * ⚠️ 核心契约：探活可响应 ≠ 引擎在用
   * - ready/processing/starting **不再调用** notifyModuleResident：
   *   引擎宿主能应答 status 只证明进程活着，不代表有活跃请求。
   *   若在此谎报 resident，会把协调器已判定"无请求→可休眠"的引擎
   *   重新标回常驻，架空 idle_hibernation 倒计时（scheduleIdleHibernation）。
   *   引擎是否真的"在用"（有活跃租约 / 队列任务）由协调器的
   *   reconcileLiveStates（读真实进程态 + connected/ready/processing + 队列忙碌态）
   *   与 lease-registry 的活跃租约计数权威判定，bridge 不越权代劳。
   * - stopped/error/stopping 仍需 notifyModuleHibernated：引擎真下线要如实通知，
   *   避免协调器 runtimeStore 残留 resident 状态（UI 显示"已释放"的状态撒谎）。
   */
  protected syncEngineStateToCoordinator(
    status: 'starting' | 'ready' | 'processing' | 'error' | 'stopped' | 'stopping' | undefined
  ): void {
    try {
      // 仅在下线时通知协调器；在线状态交还租约 + reconcileLiveStates 判定
      if (status === 'stopped' || status === 'error' || status === 'stopping') {
        moduleHibernationCoordinator.notifyModuleHibernated('firefly-ai-engine')
      }
    } catch {
      // coordinator 尚未初始化或模块加载失败时静默跳过，不影响探活主路径
    }
  }

  /**
   * 采纳离线状态：清空原始状态缓存，中断 SSE 事件流，并在状态发生变化时按需广播离线
   */
  public applyOffline(): void {
    engineSwappingCoordinator.abortSwapping({
      kind: 'retryable',
      code: 'engine_stopped',
      message: 'AI engine service is not started'
    })
    if (this.eventStreamAbortController) {
      this.eventStreamAbortController.abort()
      this.eventStreamAbortController = null
    }
    this.connectedTarget = null
    const wasOnline = this.lastRawStatus !== null
    this.lastRawStatus = null
    // 离线时同步清空 revision 水位与实例 ID：防止同一引擎实例在空闲（revision 未递增）状态下
    // 被 healthCheck / SSE 重新采纳时命中 `revision <= lastAppliedRevision` 导致永久无法恢复在线
    this.lastAppliedRevision = 0
    this.lastAppliedInstanceId = null
    this.wemmFooterProjection.resetToIdle('dormant')
    if (wasOnline && !this.isStopping) {
      this.broadcastStatus()
    }
    // 引擎离线时同步通知协调器（确保 UI 显示已释放而非常驻）
    this.syncEngineStateToCoordinator('stopped')
  }

  /** 8 切面严格双代际所有权门控 */
  protected isCurrentOwner(myEpoch: number, myStopEpoch: number): boolean {
    return (
      myEpoch === this.connectionEpoch &&
      myStopEpoch === this.stopEpoch &&
      !this.stopController.signal.aborted
    )
  }

  /** 判断当前 SSE 连接是否已健康绑定在目标身份上 */
  protected isCurrentTargetHealthy(expectedTarget?: ConnectedTargetIdentity): boolean {
    if (
      this.eventStreamAbortController === null ||
      this.eventStreamAbortController.signal.aborted
    ) {
      return false
    }
    if (this.connectedTarget === null || this.connectedTarget.baseUrl !== this.baseUrl) {
      return false
    }
    if (expectedTarget) {
      if (expectedTarget.baseUrl !== this.connectedTarget.baseUrl) {
        return false
      }
      if (expectedTarget.pid !== undefined && expectedTarget.pid !== this.connectedTarget.pid) {
        return false
      }
      if (
        expectedTarget.instanceId !== undefined &&
        expectedTarget.instanceId !== this.connectedTarget.instanceId
      ) {
        return false
      }
    }
    return true
  }

  /**
   * 确保单一 SSE 状态流循环处于运行态（Spec §3.3）：
   * 1. stopController 已 abort → 早返
   * 2. 当前目标已健康 STREAMING → 早返复用
   * 3. 已有单循环在跑 → 早返让路
   * 4. 启动单循环 runStreamLoop(myEpoch, stopEpoch)
   */
  public ensureEventStream(): void {
    if (this.stopController.signal.aborted) {
      return
    }
    if (this.isCurrentTargetHealthy()) {
      return
    }
    if (this.activeLoopEpoch !== null) {
      return
    }
    const myEpoch = ++this.connectionEpoch
    this.wemmFooterProjection.bindConnectionEpoch(myEpoch)
    this.activeLoopEpoch = myEpoch
    void this.runStreamLoop(myEpoch, this.stopEpoch)
  }

  /**
   * 抢占式重连入口（Spec §3.3）：
   * - 若未传新 expectedTarget（或三元组全等）且当前连接已健康 STREAMING → no-op
   * - 同端口重启（pid / instanceId 变化）绝不误入 no-op，立即中断旧连接并启动新代际单循环
   * - 绕过 circuitBreaker.canExecute() 门控（open-circuit 豁免语义）
   */
  public kickEventStreamReconnect(options?: {
    expectedTarget?: ConnectedTargetIdentity
    resetFailures?: boolean
  }): void {
    if (this.stopController.signal.aborted) {
      return
    }
    if (options?.expectedTarget?.baseUrl) {
      try {
        const parsed = new URL(options.expectedTarget.baseUrl)
        const parsedPort = Number(parsed.port)
        if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
          this.activePort = parsedPort
        }
      } catch {
        // 非法 URL 忽略，沿用当前 activePort
      }
    }
    if (this.isCurrentTargetHealthy(options?.expectedTarget)) {
      return
    }
    if (options?.resetFailures) {
      this.consecutiveFailures = 0
    }
    // 同 tick 抢占重建：先中断旧连接与旧退避 sleep，再递增 connectionEpoch 启动新循环
    this.eventStreamAbortController?.abort()
    this.reconnectAbortController?.abort()
    this.connectedTarget = null
    const myEpoch = ++this.connectionEpoch
    this.wemmFooterProjection.bindConnectionEpoch(myEpoch)
    this.activeLoopEpoch = myEpoch
    void this.runStreamLoop(myEpoch, this.stopEpoch, options?.expectedTarget)
  }

  /**
   * 单一 SSE 流循环驱动器（Spec §2.1 机制 1/2/3）：
   * - 8 个异步切面强制校验 isCurrentOwner(myEpoch, myStopEpoch)
   * - 主动 abort 不计入失败
   * - 连续 DORMANT_MAX_ATTEMPTS = 5 次失败后强制退出循环进入 Dormant 静默态（0 定时器、0 请求）
   */
  protected async runStreamLoop(
    myEpoch: number,
    myStopEpoch: number,
    initialExpectedTarget?: ConnectedTargetIdentity
  ): Promise<void> {
    let pendingTarget = initialExpectedTarget
    let hasAttemptedFallbackScan = false

    try {
      while (this.isCurrentOwner(myEpoch, myStopEpoch)) {
        const discBeforeConnect = this.readSameOriginDiscovery()
        if (discBeforeConnect) {
          this.activePort = discBeforeConnect.port
        }
        const target: ConnectedTargetIdentity = {
          baseUrl: this.baseUrl,
          pid: pendingTarget?.pid ?? discBeforeConnect?.pid,
          instanceId: pendingTarget?.instanceId ?? discBeforeConnect?.instanceId
        }
        pendingTarget = undefined

        const outcome = await this.connectOnce(myEpoch, myStopEpoch, target)

        // 主动 abort 或已失权：绝不计入失败，绝不覆盖新连接状态
        if (outcome === 'aborted' || !this.isCurrentOwner(myEpoch, myStopEpoch)) {
          break
        }

        // 401 鉴权失败：立即复位 Footer 运行态投影为 idle 并退出重试循环
        if (outcome === 'unauthorized') {
          if (this.isCurrentOwner(myEpoch, myStopEpoch)) {
            this.wemmFooterProjection.resetToIdle('unauthorized_401')
          }
          break
        }

        // 引擎已发送 stopping 终帧后优雅闭合：不盲目无限重连，直接判定离线转 Dormant
        if (outcome === 'stopping') {
          if (this.isCurrentOwner(myEpoch, myStopEpoch)) {
            this.wemmFooterProjection.resetToIdle('stopping')
            if (!this.isStopping) {
              this.applyOffline()
            }
          }
          break
        }

        // 瞬态断连（eof / failed）：先标记 connectionState='stale'（保留上一稳定态最多 20s 宽限），
        // 后续若进入 Dormant 或确认离线会由 applyOffline 复位 idle
        if (this.isCurrentOwner(myEpoch, myStopEpoch)) {
          this.wemmFooterProjection.markTransientDisconnect(myEpoch)
        }

        this.consecutiveFailures++

        // Dormant 快速准入：无受管子进程且发现文件缺失或 PID 已死 → 仅做 1 次单轮降级扫描
        const discAfterFailure = this.readSameOriginDiscovery()
        if (this.process === null && discAfterFailure === null) {
          if (!hasAttemptedFallbackScan) {
            hasAttemptedFallbackScan = true
            const adopted = await this.adoptRunningEnginePort(myStopEpoch)
            if (!this.isCurrentOwner(myEpoch, myStopEpoch)) {
              break
            }
            if (adopted) {
              this.consecutiveFailures = 0
              continue
            }
          }
          // 切面 4：确认仍是当前代际所有权后判离线并立即转 Dormant（0 定时器、0 请求）
          if (this.isCurrentOwner(myEpoch, myStopEpoch) && !this.isStopping) {
            this.applyOffline()
          }
          break
        }

        // 连续 OFFLINE_CONFIRM_FAILURES (3) 次失败确认离线
        if (this.consecutiveFailures >= OFFLINE_CONFIRM_FAILURES) {
          if (this.isCurrentOwner(myEpoch, myStopEpoch) && !this.isStopping) {
            this.applyOffline()
          }
        }

        // 连续 DORMANT_MAX_ATTEMPTS (5) 次失败：强制退出循环进入 Dormant 静默态，绝不无限退避轮询
        if (this.consecutiveFailures >= DORMANT_MAX_ATTEMPTS) {
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineBridge] SSE 连续 ${this.consecutiveFailures} 次连接失败，转入 Dormant 静默挂起态（等待事件唤醒）`
          )
          if (this.isCurrentOwner(myEpoch, myStopEpoch) && !this.isStopping) {
            this.applyOffline()
          }
          break
        }

        // 有界指数退避（1s, 2s, 4s, 8s, 16s + 0~500ms 抖动）
        const baseDelay =
          STREAM_RECONNECT_BACKOFFS_MS[
            Math.min(this.consecutiveFailures - 1, STREAM_RECONNECT_BACKOFFS_MS.length - 1)
          ]
        const jitterMs = Math.floor(Math.random() * 500)
        const sleepAc = new AbortController()
        this.reconnectAbortController = sleepAc
        const sleepSignal = AbortSignal.any([sleepAc.signal, this.stopController.signal])
        const completed = await sleepCancellable(baseDelay + jitterMs, sleepSignal)
        if (this.reconnectAbortController === sleepAc) {
          this.reconnectAbortController = null
        }

        // 切面 5：退避 sleep 唤醒后再次校验双代际所有权
        if (!completed || !this.isCurrentOwner(myEpoch, myStopEpoch)) {
          break
        }
      }
    } finally {
      // 切面 6：仅当自身仍为 activeLoopEpoch 时复位，绝不误清已抢占的新循环
      if (this.activeLoopEpoch === myEpoch) {
        this.activeLoopEpoch = null
      }
    }
  }

  /**
   * 单次 SSE 建连与读流（含 10s 建连看门狗 + 35s 读流看门狗 + 锁死释放顺序）
   */
  protected async connectOnce(
    myEpoch: number,
    myStopEpoch: number,
    target: ConnectedTargetIdentity
  ): Promise<'aborted' | 'eof' | 'failed' | 'stopping' | 'unauthorized'> {
    if (!this.isCurrentOwner(myEpoch, myStopEpoch)) {
      return 'aborted'
    }

    const myAc = new AbortController()
    this.eventStreamAbortController = myAc
    const url = `${target.baseUrl}/api/engine/events`
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    let receivedStoppingFrame = false

    // 阶段一：建连 10s 看门狗（使用可显式 clearTimeout 的 controller，确保进入 STREAMING 态后活跃 Timer 严格为 1）
    const connectTimeoutAc = new AbortController()
    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      connectTimer = null
      connectTimeoutAc.abort(new SseWatchdogTimeoutError('connect', SSE_CONNECT_TIMEOUT_MS))
    }, SSE_CONNECT_TIMEOUT_MS)

    try {
      const fetchSignal = AbortSignal.any([myAc.signal, connectTimeoutAc.signal])
      let res: Response
      try {
        res = await fetch(url, { signal: fetchSignal })
      } finally {
        if (connectTimer !== null) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
      }

      // 切面 1：建连返回后立即校验双代际所有权
      if (!this.isCurrentOwner(myEpoch, myStopEpoch) || myAc.signal.aborted) {
        if (res.body) {
          void res.body.cancel().catch(() => {})
        }
        return 'aborted'
      }

      if (res.status === 401) {
        if (res.body) {
          void res.body.cancel().catch(() => {})
        }
        return 'unauthorized'
      }

      if (!res.ok || !res.body) {
        return 'failed'
      }

      reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let firstFrameValidated = false

      // 阶段二：流内每次 reader.read() 独立 35s 读超时看门狗
      while (this.isCurrentOwner(myEpoch, myStopEpoch) && !myAc.signal.aborted) {
        const { done, value } = await readWithWatchdog(reader, SSE_READ_WATCHDOG_MS, myAc.signal)
        if (done) {
          break
        }
        if (!value || value.byteLength === 0) {
          continue
        }

        // 切面 3 前置门控：收到字节后校验所有权
        if (!this.isCurrentOwner(myEpoch, myStopEpoch) || myAc.signal.aborted) {
          return 'aborted'
        }

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) {
            continue
          }
          const jsonStr = trimmed.slice(5).trim()
          if (!jsonStr) {
            continue
          }

          let statusData: Tier2EngineStatus
          try {
            statusData = JSON.parse(jsonStr) as Tier2EngineStatus
          } catch {
            continue
          }

          // 切面 2：首帧与后续帧强制同源身份核验
          if (!this.isSameOriginUserDataDir(statusData.user_data_dir)) {
            logger.warn(
              LogCategory.SYSTEM,
              `[EngineBridge] SSE 状态帧 user_data_dir 不同源 (${statusData.user_data_dir} !== ${this.userDataPath})，断开连接`
            )
            return 'failed'
          }

          // 切面 3：applyStatus 前严格校验双代际所有权
          if (!this.isCurrentOwner(myEpoch, myStopEpoch) || myAc.signal.aborted) {
            return 'aborted'
          }

          if (!firstFrameValidated) {
            firstFrameValidated = true
            const wasStale = this.wemmFooterProjection.isStale()
            this.wemmFooterProjection.bindConnectionEpoch(myEpoch)
            this.connectedTarget = {
              baseUrl: target.baseUrl,
              pid: typeof statusData.pid === 'number' ? statusData.pid : target.pid,
              instanceId:
                typeof statusData.instance_id === 'string' && statusData.instance_id
                  ? statusData.instance_id
                  : target.instanceId
            }
            this.consecutiveFailures = 0
            // 保留熔断器 open-circuit 豁免语义：首帧通过同源校验后复位熔断器
            this.circuitBreaker.recordSuccess()
            // 瞬态断连重连成功且本帧未携带 wemm 摘要时，立即通过 /api/wemm/profile 水合恢复 live
            if (wasStale && !statusData.wemm) {
              void this.rehydrateWemmProjectionAfterReconnect(myEpoch, myStopEpoch)
            }
          }

          if (statusData.wemm) {
            this.wemmFooterProjection.applySseSummary(myEpoch, statusData.wemm)
          }

          this.applyStatus(statusData)
          if (statusData.status === 'stopping') {
            this.wemmFooterProjection.resetToIdle('stopping')
            receivedStoppingFrame = true
          }
        }

        if (receivedStoppingFrame) {
          break
        }
      }

      if (!this.isCurrentOwner(myEpoch, myStopEpoch) || myAc.signal.aborted) {
        return 'aborted'
      }
      return receivedStoppingFrame ? 'stopping' : 'eof'
    } catch (err: any) {
      if (connectTimer !== null) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      // 主动 abort（非建连超时）不计入失败
      if (myAc.signal.aborted || !this.isCurrentOwner(myEpoch, myStopEpoch)) {
        return 'aborted'
      }
      if (err instanceof SseWatchdogTimeoutError) {
        logger.warn(LogCategory.SYSTEM, `[EngineBridge] ${err.message} (${url})`)
      } else {
        logger.debug(LogCategory.SYSTEM, `[EngineBridge] SSE 连接异常 (${url}):`, err)
      }
      return 'failed'
    } finally {
      if (connectTimer !== null) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      // 锁死释放顺序：myAc.abort() -> await reader.cancel().catch(() => {}) -> try { reader.releaseLock() } catch {}
      if (!myAc.signal.aborted) {
        myAc.abort()
      }
      if (reader) {
        await reader.cancel().catch(() => {})
        try {
          reader.releaseLock()
        } catch {
          // 忽略已释放或流已关闭导致的异常
        }
      }
      // 切面 7：仅当自身仍持有 eventStreamAbortController 时清理 connectedTarget
      if (this.eventStreamAbortController === myAc) {
        if (this.isCurrentOwner(myEpoch, myStopEpoch)) {
          this.connectedTarget = null
        }
        // 切面 8：仅当引用相等时清理 eventStreamAbortController
        this.eventStreamAbortController = null
      }
    }
  }

  /**
   * 在 38400~38419 区间扫描已运行的引擎并采纳其端口。
   * 引擎侧端口滑动（`config/store.rs`）对 desktop 不可见，不采纳就会一直「未连接」。
   * @returns 是否发现并采纳了可用端口
   */
  protected async adoptRunningEnginePort(epoch: number = this.stopEpoch): Promise<boolean> {
    const { gate, isStartupGatesInitialized } = await import('../../../main/startup-gates')
    if (!isTestEnvironment() || isStartupGatesInitialized()) {
      await gate('reaperDone')
    }
    const { processReaper } = await import('../../../main/process-reaper')
    if (epoch !== this.stopEpoch || processReaper.isQuittingState()) {
      return false
    }
    for (let port = TIER2_ENGINE_PORT; port < TIER2_ENGINE_PORT + PORT_SCAN_RANGE; port++) {
      if (epoch !== this.stopEpoch) {
        return false
      }
      if (port === this.activePort) {
        continue
      }
      const status = await this.probeStatus(port, PORT_PROBE_TIMEOUT_MS)
      if (epoch !== this.stopEpoch) {
        return false
      }
      if (status) {
        logger.info(
          LogCategory.SYSTEM,
          `[EngineBridge] 基准端口不可达，已在 ${port} 发现运行中的 Tier 2 引擎，采纳该端口`
        )
        this.activePort = port
        this.applyStatus(status)
        return true
      }
    }
    return false
  }

  /**
   * 等待当前端口上的引擎完全退出（最多 limitMs）。
   * 重启前必须确认旧实例已释放端口，否则新实例会顺延绑定到 38401，
   * 表现为 desktop 连不上刚拉起的引擎。
   */
  protected async waitForPortReleased(limitMs: number = PORT_RELEASE_WAIT_MS): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < limitMs) {
      if (!(await this.probeStatus(this.activePort, STATUS_TIMEOUT_MS))) {
        return
      }
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    logger.warn(
      LogCategory.SYSTEM,
      `[EngineBridge] 等待端口 ${this.activePort} 释放超时（${limitMs}ms），继续尝试拉起引擎`
    )
  }

  /**
   * 心跳节流判定：本次探活后是否真的需要刷新模型计数。
   *
   * `/api/models` 是磁盘扫描端点（引擎侧每次请求递归扫全目录），而模型集合只在
   * 下载完成 / 删除 / 外部拷入时变化 —— 跟随 5s 心跳无脑重扫既浪费 I/O，又会在
   * CPU 尖峰期与 `/api/engine/status` 抢引擎侧 config 锁，把探活一起拖慢。
   * 成功走 TTL（60s）、失败走短重试（15s）：既砍掉绝大部分扫描，又保留
   * 「引擎刚就绪那次失败」的自愈能力（若只在状态跳变时拉一次，首拉失败即长期缺省）。
   */
  protected shouldRefreshModelCount(): boolean {
    if (this.modelCountPromise) return false
    const elapsed = Date.now() - this.lastModelCountFetchAt
    return elapsed >= (this.lastModelCountFetchOk ? MODELS_REFRESH_TTL_MS : MODELS_RETRY_MS)
  }

  /**
   * 从引擎 /api/models 汇总已安装模型数量与可用模型总数并更新缓存（PRD-0044 状态卡增项）。
   * 分子：已安装模型数（合计所有已下载就绪的语言模型、Embedding 向量模型及本地自定义模型）
   * 分母：总可用模型数（合计所有官方推荐语言模型 31 个 + Embedding 向量模型 2 个 = 33 个，加上本地未在推荐库中的自定义模型）
   * 并发去重；数量变化时补播一次状态，让渲染层无需等下个轮询周期。
   * 本方法自身不做节流（显式调用即视为强制刷新），节流只在探活心跳入口 `applyStatus` 处判定。
   */
  protected async refreshModelCount(): Promise<void> {
    // 并发去重：进行中的刷新被共享，期间再收到请求置 dirty 并在当前请求结束后尾随补跑 1 次
    if (this.modelCountPromise) {
      this.modelCountDirty = true
      return this.modelCountPromise
    }
    const run = async (): Promise<void> => {
      do {
        this.modelCountDirty = false
        await this.doRefreshModelCount()
      } while (this.modelCountDirty)
    }
    const p = run().finally(() => {
      if (this.modelCountPromise === p) {
        this.modelCountPromise = null
      }
    })
    this.modelCountPromise = p
    return p
  }

  protected async doRefreshModelCount(): Promise<void> {
    const startedAt = Date.now()
    const startLangEpoch = this.modelCacheEpoch.language
    const startEmbEpoch = this.modelCacheEpoch.embedding
    // 本轮是否真正拿到了引擎的模型列表（决定下一轮心跳走 TTL 还是短重试）
    let ok = false
    try {
      const prevPair = this.resolveDisplayModelPair()
      // 预热引擎模型元数据目录（model_*.json 权威落点在 engine，desktop 一律经引擎查询）
      await this.fetchModelMeta()

      const res = await fetch(`${this.baseUrl}${ENGINE_MODELS_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS)
      })
      if (res.ok) {
        const list = (await res.json()) as Array<{
          isDownloaded?: boolean
          name?: string
          id?: string
          localPath?: string
          fileName?: string
          isEmbedding?: boolean
          isMultiModal?: boolean
          mmprojLocalPath?: string | null
        }>
        const prev = this.lastModelCount
        const prevEmb = this.lastEmbeddingModelCount
        const prevTotal = this.lastTotalModelCount
        const prevFirst = this.firstDownloadedModel

        // 1. 按 isEmbedding 拆分为双路真实计数：
        //    - lastModelCount 仅统计已下载语言模型（isDownloaded && !isEmbedding），驱动 UI needs_model
        //    - lastEmbeddingModelCount 仅统计已下载嵌入模型（isDownloaded && isEmbedding），独立维护
        const nextLangCount = Array.isArray(list)
          ? list.filter(m => m?.isDownloaded === true && !m?.isEmbedding).length
          : null
        const nextEmbCount = Array.isArray(list)
          ? list.filter(m => m?.isDownloaded === true && m?.isEmbedding === true).length
          : null

        if (this.modelCacheEpoch.language === startLangEpoch) {
          this.lastModelCount = nextLangCount
          if (prev !== nextLangCount) {
            this.modelCacheEpoch.language++
          }
          if (prev === 0 && typeof nextLangCount === 'number' && nextLangCount > 0) {
            this.modelMissingAt.language = null
          }
        }
        if (this.modelCacheEpoch.embedding === startEmbEpoch) {
          this.lastEmbeddingModelCount = nextEmbCount
          if (prevEmb !== nextEmbCount) {
            this.modelCacheEpoch.embedding++
          }
          if (prevEmb === 0 && typeof nextEmbCount === 'number' && nextEmbCount > 0) {
            this.modelMissingAt.embedding = null
          }
        }

        // 2. 总可用模型数量：合计所有官方推荐模型（经 /api/models/meta 引擎元数据目录），
        //    并加上扫描到的未在内置推荐列表中的外部自定义模型
        const catalog = this.loadBuiltinModelCatalog()
        const builtinCount = catalog.length > 0 ? catalog.length : 33
        let customCount = 0
        if (Array.isArray(list)) {
          for (const m of list) {
            if (!m) continue
            // 判断是否已被内置推荐目录包含（按 id、name 或文件名模糊匹配）
            const isBuiltin = catalog.some(b => {
              if (b.id && (b.id === m.id || b.name === m.name)) return true
              if (
                m.localPath &&
                b.id &&
                m.localPath.toLowerCase().includes(b.id.split(':')[0].toLowerCase())
              )
                return true
              return false
            })
            if (!isBuiltin) {
              customCount++
            }
          }
        }
        this.lastTotalModelCount = builtinCount + customCount

        // 3. 构建 id / localPath / fileName → name 映射及结构化缓存，供快照与槽位匹配使用
        const prevActiveMmproj = this.getDownloadedModelCapabilities()?.mmprojLocalPath ?? null
        if (Array.isArray(list)) {
          const map = new Map<string, string>()
          const downloadedCatalog: Array<{
            id: string
            name: string
            localPath?: string
            fileName?: string
            isEmbedding?: boolean
            isMultiModal?: boolean
            mmprojLocalPath?: string
          }> = []
          let firstDl: string | null = null
          for (const m of list) {
            if (!m) continue
            if (m.isDownloaded === true && !firstDl) {
              firstDl = m.localPath || m.id || m.fileName || m.name || null
            }
            if (!m.name || !String(m.name).trim()) continue
            const name = String(m.name).trim()
            const localPath =
              typeof m.localPath === 'string' && m.localPath.trim() ? m.localPath.trim() : undefined
            const rawId = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : undefined
            const idColonTail =
              rawId && rawId.includes(':') ? rawId.split(':').slice(1).join(':').trim() : undefined
            const fileName =
              typeof m.fileName === 'string' && m.fileName.trim()
                ? m.fileName.trim()
                : localPath
                  ? localPath.replace(/.*[/\\]/, '')
                  : idColonTail && idColonTail.toLowerCase().endsWith('.gguf')
                    ? idColonTail
                    : undefined
            const id = rawId || localPath || fileName || name
            const mmprojLocalPath =
              typeof m.mmprojLocalPath === 'string' && m.mmprojLocalPath.trim()
                ? m.mmprojLocalPath.trim()
                : undefined
            const isMultiModal = m.isMultiModal === true || Boolean(mmprojLocalPath)

            if (m.id) map.set(m.id, name)
            if (localPath) map.set(localPath, name)
            if (fileName) map.set(fileName, name)

            // 排除 mmproj 多模态投影器辅助文件，避免误绑为主语言模型或嵌入模型
            const lpBase = localPath ? localPath.replace(/.*[/\\]/, '') : ''
            const isMmproj = [id, name, fileName || '', lpBase].some(
              s => Boolean(s) && /mmproj/i.test(s)
            )
            if (!isMmproj) {
              const isEmbedding =
                m.isEmbedding === true ||
                [id, name, fileName || ''].some(s => Boolean(s) && /wemm|embedding/i.test(s))
              downloadedCatalog.push({
                id,
                name,
                localPath,
                fileName,
                isEmbedding,
                isMultiModal,
                mmprojLocalPath
              })
            }
          }
          this.lastModelNameMap = map
          this.firstDownloadedModel = firstDl
          this.downloadedModelCatalog = downloadedCatalog
        }
        const nextPair = this.resolveDisplayModelPair()
        const nextActiveMmproj = this.getDownloadedModelCapabilities()?.mmprojLocalPath ?? null
        if (
          prev !== this.lastModelCount ||
          prevTotal !== this.lastTotalModelCount ||
          prevFirst !== this.firstDownloadedModel ||
          prevPair.model !== nextPair.model ||
          prevPair.modelName !== nextPair.modelName ||
          prevActiveMmproj !== nextActiveMmproj
        ) {
          this.broadcastStatus()
        }
        ok = true
      } else {
        // 非 2xx 同属降级（引擎契约变更/路由缺失），显式上报，不静默保留旧值
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 拉取引擎模型列表失败 endpoint=${ENGINE_MODELS_PATH} status=${res.status} elapsedMs=${Date.now() - startedAt} timeoutBudgetMs=${MODELS_TIMEOUT_MS} fallback=retained_cached_count cached=${this.lastModelCount ?? 'null'}`
        )
      }
    } catch (err) {
      // 计数为展示增项，失败不影响桥接主链路；但必须显式上报失败原因与保留的兜底值
      // （AGENTS.md §2.9 禁止静默降级：原实现只记 debug，导致该端点长期超时无人察觉）
      const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 拉取引擎模型列表失败 endpoint=${ENGINE_MODELS_PATH} elapsedMs=${Date.now() - startedAt} timeoutBudgetMs=${MODELS_TIMEOUT_MS} fallback=retained_cached_count cached=${this.lastModelCount ?? 'null'} error=${reason}`
      )
    } finally {
      // 记录本轮结果供心跳节流判定：成功走长 TTL，失败走短重试（保留自愈能力）
      this.lastModelCountFetchAt = Date.now()
      this.lastModelCountFetchOk = ok
    }
  }

  /**
   * 异步刷新当前激活引擎的适配类型（/api/engine/list 的 matchType）。
   * Footer 仅在 matchType === 'compatible' 时展示「兼容模式」，与引擎管理列表标记保持一致。
   */
  protected async refreshBackendMatchType(): Promise<void> {
    if (!this.lastRawStatus) return
    if (this.engineListFetching) {
      // 并发请求在途时登记补刷标记，避免吞掉引擎下载完成后推送的 SSE 状态变更
      this.pendingEngineListRefresh = true
      return
    }
    this.engineListFetching = true
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_LIST_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS)
      })
      if (res.ok) {
        const list = (await res.json()) as Array<{
          backend?: string
          isInstalled?: boolean
          installed?: boolean
          matchType?: 'best' | 'compatible' | 'fallback'
        }>
        if (Array.isArray(list)) {
          const prevHasInstalled = this.hasInstalledEngines
          const prevInstalledKey = this.lastEngineListInstalledKey
          const installedBackends = list
            .filter(e => e?.isInstalled === true || e?.installed === true)
            .map(e => String(e?.backend ?? '').toLowerCase())
            .sort()
          const hasAnyInstalled = installedBackends.length > 0
          const nextInstalledKey = installedBackends.join(',')
          this.lastEngineListInstalledKey = nextInstalledKey

          // 当已安装引擎集合未发生任何变化且曾触发 422 no_engine_installed（已安装引擎全部不合规）时：
          // - 冷却窗内（含首次列表尚未记录 prevInstalledKey 的窗口）严禁清冷却或拉起，杜绝 422 <-> 列表振荡；
          // - 冷却到期后若已确认集合仍未变化（prevInstalledKey === nextInstalledKey），同样禁止由列表轮询主动清错/拉起，
          //   避免每 60s 错误态闪烁，到期按需探测统一由 checkEngineMissingBeforeImplicitStart 承接。
          const engineInstalledChanged =
            prevInstalledKey !== null && prevInstalledKey !== nextInstalledKey
          const isInMissingCooldown =
            this.engineMissingAt != null &&
            isEngineMissingCooldownActive(this.engineMissingAt, Date.now())
          const shouldSuppressUnchangedNonCompliant =
            hasAnyInstalled &&
            !engineInstalledChanged &&
            (isInMissingCooldown || (this.engineMissingAt != null && prevInstalledKey !== null))

          if (!shouldSuppressUnchangedNonCompliant) {
            this.hasInstalledEngines = hasAnyInstalled
            // 引擎从未安装（false）变为已安装（true），或冷却期间新增安装了可用引擎：
            // 清除旧的未安装错误并自动拉起推理服务，覆盖 stopped 与 error 两种前态
            if (
              (prevHasInstalled === false && hasAnyInstalled) ||
              (engineInstalledChanged && hasAnyInstalled && this.engineMissingAt != null)
            ) {
              this.engineMissingAt = null
              this.engineStateEpoch++
              this.setLastError(null)
              this.lastImplicitStartAt = 0
              this.broadcastStatus()
              const curStatus = this.lastRawStatus?.status
              if (
                (curStatus === 'stopped' || curStatus === 'error') &&
                (await this.shouldEngineRun())
              ) {
                logger.info(
                  LogCategory.SYSTEM,
                  `[EngineBridge] 检测到计算引擎已安装就绪（前态=${curStatus}），自动拉起推理服务`
                )
                this.triggerServiceStartIfNeeded(true, this.lastRawStatus)
              }
            } else if (prevHasInstalled !== hasAnyInstalled) {
              // 首次从 null -> false/true 或 true -> false 变更时必须立即广播，避免渲染层停留在旧状态
              this.broadcastStatus()
            }
          }
        }
        const activeBackend = this.lastRawStatus.active_backend || this.lastRawStatus.backend
        if (Array.isArray(list) && activeBackend) {
          // 归一化比较：cuda134/cuda 等具体变体与列表 backend 字段对齐（忽略大小写）
          const norm = (s: string) => s.toLowerCase()
          const item = list.find(e => e?.backend && norm(e.backend) === norm(activeBackend))
          const next = item?.matchType ?? null
          if (next !== this.lastBackendMatchType) {
            this.lastBackendMatchType = next
            this.broadcastStatus()
          }
        }
      }
    } catch (err) {
      // 适配类型为展示增项，失败不影响桥接主链路；记 debug 便于排查
      logger.debug(LogCategory.SYSTEM, '[EngineBridge] 拉取引擎列表失败（适配类型缺省）:', err)
    } finally {
      this.engineListFetching = false
      if (this.pendingEngineListRefresh && this.lastRawStatus) {
        this.pendingEngineListRefresh = false
        void this.refreshBackendMatchType()
      }
    }
  }

  /**
   * 获取引擎当前状态（快速路径，不做探活网络请求）
   */
  public getEngineStatus(): Tier2EngineStatus | null {
    return this.lastRawStatus
  }

  /**
   * 推理服务是否可用（`ready` / `processing` / `starting`）。
   *
   * **严禁**用「`/api/engine/status` 可响应」替代本判定：宿主进程重启后 HTTP 立刻
   * 可响应，但推理服务仍是 `stopped`（`target_port` 为 `None`），此时所有 `/v1/*`
   * 请求都会被反代拒绝为 503 —— 这正是 2026-10-30 持续 87 分钟的事故形态。
   */
  protected isServiceUsable(status: Tier2EngineStatus | null): boolean {
    return isServiceUsableStatus(status?.status)
  }

  /**
   * 是否应隐式触发一次 `startService()`。
   *
   * 判定逻辑见模块级纯函数 `shouldTriggerServiceStartAt`（单测直接覆盖该纯函数）。
   */
  protected shouldTriggerServiceStart(
    status: Tier2EngineStatus | null,
    options?: { explicit?: boolean; mode?: 'language' | 'embedding' }
  ): boolean {
    const targetMode: 'language' | 'embedding' =
      options?.mode === 'embedding' ? 'embedding' : 'language'
    return shouldTriggerServiceStartAt({
      status: status?.status,
      now: Date.now(),
      lastImplicitStartAt: this.lastImplicitStartAt,
      explicit: options?.explicit === true,
      hasInstalledEngines: this.hasInstalledEngines ?? undefined,
      modelMissingAt: this.modelMissingAt[targetMode]
    })
  }

  /**
   * 收口：宿主在线但推理服务未启动时，触发一次启动（不等待就绪）。
   *
   * 三处调用点（`ensureRunning` 命中分支、`doStart` 的探活命中与 spawn 之后）必须
   * 共用本方法，避免「清单与实际可达路径不一致」。
   *
   * **必须把调用方刚探到的 `status` 传进来**，不得只读 `this.lastRawStatus`：
   * `lastRawStatus` 可能被 `applyOffline()` 置空（宿主在探活与收口之间退出），
   * 此时按 `undefined` 判定会静默放弃触发 —— 与事故同源的「拿不到真实状态就当作没事」。
   *
   * 不 `await`：引擎侧启动最长持锁 `LLAMA_READY_TIMEOUT_SECS`（120s），同步等待会让
   * `engine-bridge/start` IPC 与启动流程阻塞。就绪状态由轮询广播。
   *
   * **已知行为变更（2026-10-30 裁定，非缺陷）**：用户在单次会话内手动「停止服务」后，
   * 只要 desktop 重启（宿主重新拉起）或后续 `ensureRunning()` 再次命中 `stopped`，
   * 推理服务会被重新启动 —— 即「stop 不跨会话持久」。刻意取舍：会话内 Stop 通常是
   * 为临时释放显存，而整个客户端重启后恢复 AI 可用符合多数用户直觉预期；为此引入
   * 持久化 `user_stopped` 状态机会显著增加状态机复杂度（见 Spec Out of Scope §6）。
   */
  protected triggerServiceStartIfNeeded(
    explicit: boolean,
    status?: Tier2EngineStatus | null
  ): void {
    const effective = status ?? this.lastRawStatus
    if (!this.shouldTriggerServiceStart(effective, { explicit })) {
      return
    }
    this.lastImplicitStartAt = Date.now()
    const detail = effective?.status ?? 'unknown'
    logger.warn(
      LogCategory.SYSTEM,
      `[EngineBridge] 宿主在线但推理服务未就绪（status=${detail}），触发启动推理服务`
    )
    void this.startService({ explicit }).catch((err: unknown) => {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 触发启动推理服务失败:', err)
    })
  }
}
