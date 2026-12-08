/**
 * Engine Bridge Service - 桌面端与 Tier 2 上层 AI 引擎的桥接服务
 * （class 主体按职责职责块原样搬移；types/constants 已抽至同目录子文件）
 */
import { ChildProcess, spawn, execSync } from 'node:child_process'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { app, BrowserWindow } from 'electron'
import { subscribePowerEvent } from '../../../main/power-hub'
import {
  ResourceLocator,
  logger,
  LogCategory,
  APP_PORTS,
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
  isTestEnvironment,
  ErrorNormalizer
} from '@firefly/shared'
import { AIErrorType } from '@firefly/types'
import { Tier2CircuitBreaker, Tier2CircuitState } from '../tier2-circuit-breaker'
import { CRASH_HEAL_MAX_ATTEMPTS, decideCrashHeal } from '../crash-heal-policy'
import { isServiceUsableStatus, shouldTriggerServiceStartAt } from '../service-start-policy'
import {
  createAbortError,
  DEFAULT_ENSURE_MODE_TIMEOUT_MS,
  matchesEngineTargetMode,
  SHARED_STARTUP_HARD_TIMEOUT_MS,
  waitForEngineStatusReactive,
  type EngineTargetMode,
  type EnsureReadyOptions,
  type EnsureReadyResult
} from '../engine-readiness-barrier'
import {
  EngineCapability,
  EngineMetricsSnapshot,
  type EngineReadinessStatus,
  engineSwappingCoordinator,
  normalizeEngineMetricsPayload,
  parseRetryAfter,
  registerEngineReadinessChecker
} from '../engine-swapping-coordinator'
import { EngineLifecycleStateMachine } from '../engine-lifecycle-state-machine'
import { EngineModelCatalogResolver } from '../engine-model-catalog-resolver'
import { isLocalDevRuntime } from '../../../main/worktree-env'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import {
  OmniModuleDrainResult,
  OmniModuleLoadResult,
  OmniModuleStatusResult,
  ProcessTreeIdentity
} from '../../hibernation/types'
import { classifyOmniModuleLoadHttpResponse } from '../../hibernation/target-adapter'
import { moduleHibernationCoordinator } from '../../hibernation/module-hibernation-coordinator'
import { omniService } from '../../system/omni-service'
import {
  engineHotUpdateService,
  verifyBaselineCompanions
} from '../../system/engine-hot-update-service'
import type { SlotRecord, HotSwapResult } from '@firefly/shared'
import { processTreeManager, ProcessTreeManager } from '../process-tree-manager'
import {
  TIER2_ENGINE_PORT,
  ENGINE_STATUS_PATH,
  ENGINE_OPEN_UI_PATH,
  ENGINE_SHUTDOWN_PATH,
  ENGINE_MODELS_PATH,
  ENGINE_MODEL_META_PATH,
  ENGINE_LIST_PATH,
  ENGINE_SERVICE_START_PATH,
  ENGINE_SERVICE_STOP_PATH,
  ENGINE_SWITCH_PATH,
  ENGINE_THINKING_PATH,
  ENGINE_METRICS_PATH,
  STATUS_TIMEOUT_MS,
  OPEN_UI_TIMEOUT_MS,
  SHUTDOWN_TIMEOUT_MS,
  MODELS_TIMEOUT_MS,
  MODELS_REFRESH_TTL_MS,
  MODELS_RETRY_MS,
  SERVICE_ACTION_TIMEOUT_MS,
  PORT_SCAN_RANGE,
  PORT_PROBE_TIMEOUT_MS,
  PORT_RELEASE_WAIT_MS,
  READY_WAIT_LIMIT_MS,
  STABLE_RUN_RESET_MS,
  OFFLINE_CONFIRM_FAILURES,
  ENGINE_BIN_DIR_NAME,
  DEV_BINARY_WATCH_INTERVAL_MS
} from './constants'
import type {
  Tier2EngineStatus,
  EngineBridgeSnapshot,
  EngineBridgeServiceOptions,
  EngineSetupState
} from './types'

/** 有界指数退避基础延迟序列（1s, 2s, 4s, 8s, 16s；附加 0~500ms 随机微抖动） */
const STREAM_RECONNECT_BACKOFFS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const
/** 受管子进程 stdout 行缓冲上限，防止异常长输出引发内存堆积 */
const STDOUT_BUFFER_MAX_BYTES = 64 * 1024
/** 受管子进程优雅退出等待上限（超时后强杀） */
const STOP_CHILD_EXIT_WAIT_MS = 1_500
/** stdout 快路径前缀（与 firefly-ai-engine server/mod.rs READY_STDOUT_PREFIX 严格对齐） */
const FIREFLY_READY_PREFIX = 'FIREFLY_READY:'

import { EngineBridgeLifecycleMixin } from './engine-bridge-lifecycle'

export class EngineBridgeService extends EngineBridgeLifecycleMixin {
  private static instance: EngineBridgeService

  private constructor(options?: EngineBridgeServiceOptions) {
    super(options)
  }

  public static getInstance(): EngineBridgeService {
    if (!EngineBridgeService.instance) {
      EngineBridgeService.instance = new EngineBridgeService()
    }
    return EngineBridgeService.instance
  }

  /**
   * 仅供单元测试构造隔离实例（注入自定义 userDataPath，避免污染全局单例）
   */
  public static createForTest(options?: EngineBridgeServiceOptions): EngineBridgeService {
    return new EngineBridgeService({
      disableDevBinaryWatch: true,
      disableLifecycleHooks: true,
      ...options
    })
  }


  /**
   * 引擎非预期退出后的自愈调度（2026-10-22 事故修复）
   *
   * 策略见 `crash-heal-policy.ts`：只治愈一次、留出间隔让崩溃残留条件（显存/端口/句柄）
   * 释放，主动 kill / 热部署 / 引擎已禁用一律不自愈。
   * **自愈失败不重试** —— 队列按既有 failed 路径处理，CPU 阶段（stage 1/2）产物不受影响。
   */
  protected async scheduleCrashHeal(deploying: boolean, exitCode: number | null): Promise<void> {
    if (engineHotUpdateService.isBaselineDegraded('firefly-ai-engine')) {
      logger.error(
        LogCategory.SYSTEM,
        '[EngineBridge] 处于 DEGRADED_BASELINE 终态（随包基线损坏），阻断崩溃自愈循环，请修复安装应用'
      )
      return
    }
    // 已有待执行的自愈：同一次崩溃的重复 exit 事件不重复安排
    if (this.autoHealTimer) {
      return
    }

    let shouldRun = false
    try {
      shouldRun = await this.shouldEngineRun()
    } catch {
      // 配置读取失败按「不应运行」处理：宁可不起，也不要在云端/禁用模式下擅自拉起本地引擎
      shouldRun = false
    }

    const decision = decideCrashHeal({
      msSinceSelfKill: this.lastSelfKillAt > 0 ? Date.now() - this.lastSelfKillAt : null,
      deploying,
      attempts: this.autoHealAttempts,
      shouldRun
    })

    if (!decision.heal) {
      logger.debug(
        LogCategory.SYSTEM,
        `[EngineBridge] 引擎退出后不自愈（${decision.reason}，code=${exitCode}）`
      )
      return
    }

    this.autoHealAttempts = decision.nextAttempts
    logger.warn(
      LogCategory.SYSTEM,
      `[EngineBridge] 引擎非预期退出 (code=${exitCode})，${decision.delayMs}ms 后自动治愈一次`
    )

    this.autoHealTimer = setTimeout(() => {
      this.autoHealTimer = null
      void this.runCrashHeal()
    }, decision.delayMs)
    // 不因自愈定时器阻止应用退出
    this.autoHealTimer.unref?.()
  }

  /** 执行一次崩溃自愈（force 拉起会复位熔断器，避免冷却期把恢复路径拦住） */
  private async runCrashHeal(): Promise<void> {
    this.isRunningCrashHeal = true
    try {
      // 延迟窗口内用户可能已停用高级引擎或切到云端：执行前必须重新确认意图。
      // ensureRunning({force:true}) 会跳过 shouldEngineRun 检查，故这里必须自己拦一道。
      if (!(await this.shouldEngineRun())) {
        logger.debug(
          LogCategory.SYSTEM,
          '[EngineBridge] 崩溃自愈取消：当前已停用高级AI引擎或切至云端模式'
        )
        return
      }
      const ok = await this.ensureRunning({ force: true })
      if (ok) {
        logger.info(LogCategory.SYSTEM, '[EngineBridge] 崩溃自愈成功，引擎已重新拉起')
      } else {
        logger.warn(
          LogCategory.SYSTEM,
          '[EngineBridge] 崩溃自愈失败，本次不再重试；分析队列按既有失败路径处理（CPU 阶段产物不受影响）'
        )
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 崩溃自愈异常，本次不再重试:', err)
    } finally {
      this.isRunningCrashHeal = false
      this.broadcastStatus()
    }
  }

  /**
   * 引擎稳定运行满 STABLE_RUN_RESET_MS 后归还自愈配额。
   * 只有真正存活满 1 分钟才算这次自愈成功，防止「崩→重启→再崩」被无限循环拉起。
   */
  protected armStableReset(): void {
    if (this.stableResetTimer) {
      clearTimeout(this.stableResetTimer)
    }
    this.stableResetTimer = setTimeout(() => {
      this.stableResetTimer = null
      this.autoHealAttempts = 0
    }, STABLE_RUN_RESET_MS)
    this.stableResetTimer.unref?.()
  }

  /**
   * 强制清理由本服务拉起的子进程（taskkill 兜底，Unix 走 SIGKILL）
   */
  protected killOwnProcess(): void {
    const proc = this.process
    this.process = null
    // 主动 kill 标记：抑制窗口内到达的 exit 事件不得触发崩溃自愈。
    // 覆盖「用户停止服务 / 切换引擎 / 退出应用 / 二进制热部署」四类主动退出。
    this.lastSelfKillAt = Date.now()
    // 宿主即将消失：清空在途启动表，避免旧请求残留挡住新进程拉起后的下一次启动。
    // 串行链本身不重置——旧请求会因连接被拒快速 settle 后自然排空。
    this.startServiceInFlight.clear()
    if (!proc || proc.killed) {
      return
    }
    try {
      if (process.platform === 'win32' && proc.pid) {
        // windowsHide: 抑制 taskkill 控制台窗口闪烁
        execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore', windowsHide: true })
      } else {
        proc.kill('SIGKILL')
      }
    } catch (err) {
      // kill 失败常见于进程已自行退出；仍记日志以便发现残留进程
      logger.debug(LogCategory.SYSTEM, '[EngineBridge] 回收自拉起引擎进程失败（可能已退出）:', err)
    }
  }

  /**
   * 订阅桥接状态变化
   * @returns 取消订阅函数
   */
  public subscribe(fn: (snapshot: EngineBridgeSnapshot) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /**
   * 组装统一引擎运行时指标段
   */
  private buildRuntimeMetricsSnapshotSection(): {
    metrics: EngineMetricsSnapshot | null
    metricsUpdatedAt: number | null
  } {
    return {
      metrics: this.latestMetrics,
      metricsUpdatedAt: this.latestMetricsUpdatedAt
    }
  }

  /**
   * 组装生命周期与模型状态扩展段
   */
  private buildLifecycleAndModelSnapshotSection(): {
    activeModel: string | null
    activeMmproj: string | null
    isDSparkActive: boolean
  } {
    const raw = this.lastRawStatus
    const pair = this.resolveDisplayModelPair()
    return {
      activeModel: pair.modelName || pair.model,
      activeMmproj: (raw as any)?.active_mmproj || null,
      isDSparkActive: this.isDSparkActive()
    }
  }

  /**
   * 组装对外状态快照
   */
  public getSnapshot(): EngineBridgeSnapshot {
    const raw = this.lastRawStatus
    const exePath = this.resolveEngineExecutable()
    return {
      connected: !!raw,
      // 托管标记：外部手动启动的引擎同样 connected，但它没有 exit 处理器，
      // 被杀后既无崩溃自愈也无重新拉起，验收脚本需据此排除该场景
      managed: this.process !== null,
      circuitState: this.circuitBreaker.getState(),
      available: exePath !== null,
      exePath,
      devMode: this.isDevMode(),
      port: this.activePort,
      version: raw?.version || this.versionCache || null,
      backend: raw?.active_backend || raw?.backend || null,
      backendMatchType: raw ? this.lastBackendMatchType : null,
      // 激活模型推导（对齐引擎 resolveDisplayModel 权威优先级：
      // 运行模型（仅 ready/starting）-> 激活语言槽位 -> 激活嵌入槽位 -> 兜底），
      // 避免引擎切换到嵌入模型（WeMM）时 desktop Footer 滞留陈旧语言模型名称
      ...this.resolveDisplayModelPair(),
      // 引擎契约字段为 vram_usage_mb（兼容旧 vram_mb / gpu_mem_mb）
      vramMb:
        typeof raw?.vram_usage_mb === 'number'
          ? raw.vram_usage_mb
          : typeof raw?.vram_mb === 'number'
            ? raw.vram_mb
            : typeof raw?.gpu_mem_mb === 'number'
              ? raw.gpu_mem_mb
              : null,
      modelCount: raw ? this.lastModelCount : null,
      totalModelCount: raw ? this.lastTotalModelCount : null,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      hasInstalledEngines: raw ? this.hasInstalledEngines : null,
      setupState: this.deriveSetupState(exePath, raw),
      updatedAt: raw ? Date.now() : null,
      raw,
      ...this.buildRuntimeMetricsSnapshotSection(),
      ...this.buildLifecycleAndModelSnapshotSection()
    }
  }

  /**
   * 引擎实际加载的上下文窗口（tokens），即 llama-server 真正的 `--ctx-size`
   *
   * 这是**唯一可信的上下文预算上限**：模型目录里的 `recommendedConfig.numCtx`
   * 只是静态推荐值，引擎侧 `ParamBuilder` 会按显存/内存预算把它夹到实际可加载的值
   * （事故：推荐 8192，实际 2048，桌面端按 8192 规划提示词 → 引擎 400
   *  `request (2469 tokens) exceeds the available context size (2048 tokens)`）。
   *
   * 引擎未启动、未加载模型或旧版本未上报 `runtime_params` 时返回 null，
   * 调用方应保持既有兜底行为（不得凭空放大预算）。
   */
  public getRuntimeContextSize(): number | null {
    const runtimeParams = this.lastRawStatus?.runtime_params as { ctx_size?: unknown } | undefined
    const ctxSize = runtimeParams?.ctx_size
    if (typeof ctxSize !== 'number' || !Number.isFinite(ctxSize) || ctxSize <= 0) {
      return null
    }
    return Math.floor(ctxSize)
  }

  /**
   * 判断当前引擎或主模型是否激活了 DSpark / 草稿投机采样加速
   */
  public isDSparkActive(): boolean {
    return EngineModelCatalogResolver.isDSparkActive(this.lastRawStatus)
  }

  /**
   * 广播状态快照给本进程监听者与所有渲染窗口（tier2:status-changed）
   */
  public broadcastStatus(): void {
    const snapshot = this.getSnapshot()
    this.listeners.forEach(fn => {
      try {
        fn(snapshot)
      } catch (err) {
        // 单个订阅者抛错不得中断其余广播；记日志暴露订阅方缺陷
        logger.warn(LogCategory.SYSTEM, '[EngineBridge] 状态订阅者回调异常:', err)
      }
    })
    try {
      if (
        typeof BrowserWindow !== 'undefined' &&
        typeof BrowserWindow?.getAllWindows === 'function'
      ) {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('tier2:status-changed', snapshot)
          }
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 向渲染窗口广播状态失败:', err)
    }
  }

  /**
   * 停止服务同步前置段（供 stop() 与 SIGINT/SIGTERM stopSyncForSignal() 共同复用）：
   * ① 首步局部捕获 childPid 与 lastInstanceId（严禁清空 connectedTarget 后再读）
   * ② 置 isStopping = true
   * ③ 递增 ++stopEpoch 且 ++connectionEpoch
   * ④ abort stopController
   * ⑤ 关闭 DirWatcher 订阅
   * ⑥ 中断客户端 SSE 流（先于关子进程，配合服务端 CancellationToken 双重防挂死）
   * ⑦ 中断退避 sleep
   * ⑧ 清空 activeLoopEpoch 与 connectedTarget
   */
  private beginStopSync(): {
    childPid: number | undefined
    lastInstanceId: string | undefined
    proc: ChildProcess | null
  } {
    const proc = this.process
    const childPid = proc?.pid
    const lastInstanceId = this.connectedTarget?.instanceId

    this.isStopping = true
    this.stopEpoch++
    this.connectionEpoch++
    if (!this.stopController.signal.aborted) {
      this.stopController.abort()
    }
    this.disarmDiscoveryWatcher()
    if (this.eventStreamAbortController) {
      this.eventStreamAbortController.abort()
      this.eventStreamAbortController = null
    }
    if (this.reconnectAbortController) {
      this.reconnectAbortController.abort()
      this.reconnectAbortController = null
    }
    this.activeLoopEpoch = null
    this.connectedTarget = null
    for (const resolve of this.readySignalResolvers) {
      resolve()
    }
    this.readySignalResolvers.clear()

    // 联动模型置换门闩：主动停止时取消所有等待中的置换请求
    engineSwappingCoordinator.abortSwapping({
      kind: 'cancelled',
      code: 'engine_cancelled',
      message: 'AI engine intentionally stopped by user'
    })
    // 主动停止：撤销待执行的崩溃自愈与配额重置，避免「停用后又被自己拉起来」
    if (this.autoHealTimer) {
      clearTimeout(this.autoHealTimer)
      this.autoHealTimer = null
    }
    if (this.stableResetTimer) {
      clearTimeout(this.stableResetTimer)
      this.stableResetTimer = null
    }
    this.autoHealAttempts = 0
    this.stopDevBinaryWatch()
    return { childPid, lastInstanceId, proc }
  }

  /**
   * 写入最近一次错误信息并同步缓存归一化错误码（避免 getSnapshot 热路径重复正则与日志）
   */
  protected setLastError(err: string | null): void {
    const normalizedText = typeof err === 'string' && err.trim() ? err.trim() : null
    if (
      normalizedText === this.lastError &&
      (normalizedText === null || this.lastErrorCode !== null)
    ) {
      return
    }
    this.lastError = normalizedText
    if (!normalizedText) {
      this.lastErrorCode = null
      return
    }
    try {
      const normalized = ErrorNormalizer.normalize(normalizedText, undefined, 'engine')
      this.lastErrorCode = normalized.code ? String(normalized.code) : null
    } catch {
      this.lastErrorCode = null
    }
  }

  /**
   * 权威派生结构化引擎配置就绪态，消除渲染层跨字段猜测与建连瞬间竞态
   */
  private deriveSetupState(
    exePath: string | null,
    raw: Tier2EngineStatus | null
  ): EngineSetupState {
    if (exePath === null) return 'needs_binary'
    if (!raw) return 'offline'
    if (this.hasInstalledEngines === false || this.lastErrorCode === AIErrorType.ENGINE_NOT_FOUND) {
      return 'needs_backend'
    }
    if (this.lastModelCount === 0 || this.lastErrorCode === AIErrorType.MODEL_NOT_FOUND) {
      return 'needs_model'
    }
    return 'ready'
  }

  private resetStateAfterStop(): void {
    this.activePort = TIER2_ENGINE_PORT
    this.spawnedBinarySignature = null
    this.lastRawStatus = null
    this.latestMetrics = null
    this.latestMetricsUpdatedAt = null
    this.lastModelCount = null
    this.lastBackendMatchType = null
    this.hasInstalledEngines = null
    this.setLastError(null)
    this.lastSyncedThinking = null
    // 清空模型元数据缓存，避免跨会话/测试复用陈旧目录
    this.modelMetaCache = null
    this.builtinModelCatalog = null
    this.builtinModelCatalogLang = null
    this.downloadedModelCatalog = []
    this.lastModelNameMap.clear()
    this.firstDownloadedModel = null
    this.lastKnownModel = null
    this.modelCountPromise = null
    // 重置节流状态：下次拉起引擎后必须立即重扫，不能沿用停止前的 TTL 窗口
    this.lastModelCountFetchAt = 0
    this.lastModelCountFetchOk = false
    this.consecutiveFailures = 0
    this.lastAppliedRevision = 0
    this.lastAppliedInstanceId = null
    this.circuitBreaker.reset()
  }

  /**
   * 进程收到 SIGINT/SIGTERM/exit 时的同步退场路径（复用 stop 同步段 + 同步撤销发现文件）
   */
  public stopSyncForSignal(): void {
    const { childPid, lastInstanceId } = this.beginStopSync()
    this.killOwnProcess()
    if (childPid) {
      this.discoveryFile.revokeSync({ pid: childPid, instanceId: lastInstanceId })
    }
    this.resetStateAfterStop()
    this.isStopping = false
  }


  /**
   * 同步注册 firefly-ai-engine 热更新运行时适配器（由主进程初始化早期调用）
   * probe 强制穿透 60s 缓存校验 /api/models/meta 返回 models.length > 0 (AC-17)
   */
  public registerHotUpdateAdapter(): void {
    engineHotUpdateService.registerRuntimeAdapter('firefly-ai-engine', {
      stop: () => this.stop(),
      start: async () => {
        const res = await this.start()
        return Boolean(res)
      },
      probe: async () => {
        const models = await this.fetchModelMeta(this.getActiveLanguage(), true)
        return Array.isArray(models) && models.length > 0
      },
      isRunning: () =>
        Boolean(this.process && !this.process.killed && this.process.exitCode === null),
      getRunningExecutablePath: () => this.lastSpawnedExePath
    })
  }

  /**
   * 全事务热更新换装入口（Ticket 07）：通过 EngineHotUpdateService + HotSwapWatchdogController
   * 协调停机 -> 切槽 -> 启动 -> 探活，超时或崩溃时自动回滚至随包基线。
   */
  public async hotSwapBinary(
    targetSlot: SlotRecord,
    opts?: {
      watchdogMs?: number
      graceMs?: number
      rollbackBudgetMs?: number
      filesInSlot?: string[]
    }
  ): Promise<HotSwapResult> {
    this.registerHotUpdateAdapter()
    return engineHotUpdateService.hotSwapEngine('firefly-ai-engine', targetSlot, opts)
  }

  /**
   * 停止服务（异步可重入闭环，Spec §2.1 机制 5）：
   * 同步段切断所有 SSE / watcher / 定时器并捕获 childPid + lastInstanceId；
   * 异步段等待受管子进程退出（带 bounded 超时强杀）并安全撤销发现文件，随后复位 isStopping。
   */
  public async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise
    }

    const { childPid, lastInstanceId, proc } = this.beginStopSync()
    // 显式保留在 stop() 主体内，便于静态契约护栏验证（实际清理由 beginStopSync 已执行）
    if (this.autoHealTimer) {
      clearTimeout(this.autoHealTimer)
      this.autoHealTimer = null
    }
    this.autoHealAttempts = 0

    const runAsyncStop = async () => {
      try {
        if (proc && !proc.killed && proc.exitCode === null) {
          // 先关闭 stdin 管道触发引擎优雅退出，等待有界超时后强杀
          try {
            proc.stdin?.end()
          } catch {
            // 忽略 stdin 已关闭
          }
          const exitedGracefully = await new Promise<boolean>(resolve => {
            let settled = false
            const done = (ok: boolean) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              proc.off('exit', onExit)
              resolve(ok)
            }
            const onExit = () => done(true)
            const timer = setTimeout(() => done(false), STOP_CHILD_EXIT_WAIT_MS)
            proc.once('exit', onExit)
          })
          if (!exitedGracefully) {
            this.killOwnProcess()
          } else {
            // 进程已优雅退出，仍需更新主动 kill 标记与清理在途表
            if (this.process === proc) {
              this.process = null
            }
            this.lastSelfKillAt = Date.now()
            this.startServiceInFlight.clear()
          }
        } else {
          this.killOwnProcess()
        }

        if (childPid) {
          await this.discoveryFile.revoke({ pid: childPid, instanceId: lastInstanceId })
        }
        this.resetStateAfterStop()
      } finally {
        this.isStopping = false
        this.stopPromise = null
      }
    }

    this.stopPromise = runAsyncStop()
    return this.stopPromise
  }

  // ==========================================
  // 操作系统进程树管理与代际控制原语 (Ticket 02)
  // ==========================================

  /** 采样当前子进程树身份（pid + 创建时间 + 平台 JobObject/PGID 句柄），无进程时返回 undefined */
  public currentIdentity(targetId: string = 'firefly-ai-engine'): ProcessTreeIdentity | undefined {
    let identity = this.processTreeManager.currentIdentity(targetId)
    if (!identity && targetId === 'firefly-ai-engine' && this.process?.pid) {
      identity = {
        pid: this.process.pid,
        startTimeMs: this.lastSpawnedAt || Date.now(),
        generation: 1
      }
    }
    return identity
  }

  /**
   * 检查指定目标模块底层物理进程是否在操作系统中运行
   */
  public isServiceRunning(targetId: string = 'firefly-ai-engine'): boolean {
    if (targetId === 'firefly-ai-engine') {
      if (this.process !== null && !this.process.killed && typeof this.process.pid === 'number') {
        const res = this.processTreeManager.isProcessTreeExited({
          pid: this.process.pid,
          startTimeMs: this.lastSpawnedAt || 0,
          generation: 1
        })
        return res === false
      }
    }
    const identity = this.processTreeManager.currentIdentity(targetId)
    if (!identity) return false
    return this.processTreeManager.isProcessTreeExited(identity) === false
  }

  /**
   * 核验指定身份的整棵进程树在操作系统中是否已确认退出
   */
  public isProcessTreeExited(identity: ProcessTreeIdentity): boolean {
    const res = this.processTreeManager.isProcessTreeExited(identity)
    return res === true
  }

  /** 订阅整棵进程树完全退出事件 */
  public onProcessTreeExit(identity: ProcessTreeIdentity, callback: () => void): () => void {
    return this.processTreeManager.onProcessTreeExit(identity, callback)
  }

  /** 终止整棵进程树 */
  public async stopProcessTree(identity: ProcessTreeIdentity): Promise<void> {
    await this.processTreeManager.stopProcessTree(identity)
  }

  /** 有界确认进程树退出（三态签名） */
  public async awaitProcessTreeExit(
    identity: ProcessTreeIdentity,
    timeoutMs: number
  ): Promise<'exited' | 'timeout' | 'unknown'> {
    return this.processTreeManager.awaitProcessTreeExit(identity, timeoutMs)
  }

  /**
   * 平台级代际精准强杀
   */
  public forceKillOldGeneration(
    targetId: string,
    generation: number,
    jobHandle?: string
  ): Promise<'killed' | 'no_handle' | 'unknown'> {
    return this.processTreeManager.forceKillOldGeneration(targetId, generation, jobHandle)
  }

  /** 加载大模型并返回生成的整棵进程树物理身份 */
  public async loadModel(
    targetId: string,
    modelId?: string,
    _opts?: { signal?: AbortSignal; onProgress?: (progress: number) => void }
  ): Promise<{ identity: ProcessTreeIdentity }> {
    const startRes = await this.startService({ modelId })
    if (!startRes.ok) {
      throw new Error(startRes.error || `Failed to load model for ${targetId}`)
    }
    const current = this.currentIdentity(targetId)
    if (current) {
      return { identity: current }
    }
    const pid = this.process?.pid
    if (typeof pid !== 'number' || pid <= 0) {
      throw new Error(`Engine process not available for target ${targetId}`)
    }
    const identity: ProcessTreeIdentity = {
      pid,
      startTimeMs: this.lastSpawnedAt || Date.now(),
      generation: 1
    }
    this.processTreeManager.setIdentity(targetId, identity)
    return { identity }
  }

  /**
   * 按需加载并激活 Omni 端侧模型 Session (POST /v1/modules/:module_id/session)
   * 走 omniService.omniFetch(kind: 'long') 并按契约映射 HTTP 状态码：
   * - 200 -> ok
   * - 503 MODULE_NOT_INSTALLED -> not_installed
   * - 409 LOAD_SUPERSEDED -> aborted
   * - 404 / 405 / 连接错 / 超时 -> unreachable（记 warn）
   * - 其余可达 5xx -> failed（供上层计入 crashStreak）
   */
  public async loadOmniModule(
    targetId: string,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<OmniModuleLoadResult> {
    const baseUrl = omniService.getBaseUrl()
    const url = `${baseUrl}/v1/modules/${encodeURIComponent(targetId)}/session`
    const timeoutMs = options?.timeoutMs ?? 90_000
    try {
      const res = await omniService.omniFetch(url, {
        kind: 'long',
        timeoutMs,
        method: 'POST',
        signal: options?.signal
      })
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (res.status === 404 || res.status === 405) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] loadOmniModule 端点不可达 HTTP ${res.status}: targetId=${targetId}`
        )
      }
      return classifyOmniModuleLoadHttpResponse(targetId, res.status, body)
    } catch (err: any) {
      if (options?.signal?.aborted || err?.name === 'AbortError') {
        return {
          outcome: 'aborted',
          residentBytes: 0,
          error: typeof options?.signal?.reason === 'string' ? options.signal.reason : 'ABORTED'
        }
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] loadOmniModule 请求异常 (unreachable): targetId=${targetId}`,
        err
      )
      return {
        outcome: 'unreachable',
        residentBytes: 0,
        error: err?.message || String(err)
      }
    }
  }

  /**
   * 触发 Omni 端侧模型 Session 动态排空与内存释放 (spec §3.4.2)
   */
  public async drainOmniModule(
    targetId: string,
    options?: { waitDrainMs?: number; signal?: AbortSignal }
  ): Promise<OmniModuleDrainResult> {
    const baseUrl = omniService.getBaseUrl()
    const waitMs = options?.waitDrainMs ?? 3000
    const url = `${baseUrl}/v1/modules/${encodeURIComponent(targetId)}/session?wait_drain_ms=${waitMs}`

    const res = await omniService.omniFetch(url, {
      kind: 'long',
      timeoutMs: waitMs + 3000,
      method: 'DELETE',
      signal: options?.signal
    })
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as any
      throw new Error(
        errJson.error || `Failed to drain omni module ${targetId}: HTTP ${res.status}`
      )
    }
    return (await res.json()) as OmniModuleDrainResult
  }

  /**
   * 探测 Omni 端侧模型 Session 驻留状态 (spec §3.4.2)
   */
  public async getOmniModuleStatus(
    targetId: string,
    options?: { signal?: AbortSignal }
  ): Promise<OmniModuleStatusResult> {
    try {
      const baseUrl = omniService.getBaseUrl()
      const url = `${baseUrl}/v1/modules/${encodeURIComponent(targetId)}/session/status`

      const res = await omniService.omniFetch(url, {
        kind: 'probe',
        timeoutMs: 3000,
        internal: true,
        method: 'GET',
        signal: options?.signal
      })
      if (!res.ok) {
        return {
          loaded: false,
          residentBytes: 0,
          serviceReachable: false,
          probeStatus: 'unreachable'
        }
      }
      const data = (await res.json()) as OmniModuleStatusResult
      return {
        ...data,
        probeStatus: 'ok'
      }
    } catch (err: any) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      return {
        loaded: false,
        residentBytes: 0,
        serviceReachable: false,
        probeStatus: isTimeout ? 'timeout' : 'unreachable'
      }
    }
  }
}

/** 全局单例 */
export const engineBridgeService = EngineBridgeService.getInstance()
