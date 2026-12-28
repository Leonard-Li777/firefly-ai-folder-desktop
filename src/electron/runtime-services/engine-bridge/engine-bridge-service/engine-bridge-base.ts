/**
 * Engine Bridge Service - 桌面端与 Tier 2 上层 AI 引擎的桥接服务
 * （class 主体按职责职责块原样搬移；types/constants 已抽至同目录子文件）
 */
import { ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { app } from 'electron'
import { subscribePowerEvent } from '../../../main/power-hub'
import {
  ResourceLocator,
  logger,
  LogCategory,
  ServiceDiscoveryFile,
  type ConnectedTargetIdentity
} from '@firefly/shared'
import { Tier2CircuitBreaker } from '../tier2-circuit-breaker'
import { CRASH_HEAL_MAX_ATTEMPTS } from '../crash-heal-policy'
import {
  SHARED_STARTUP_HARD_TIMEOUT_MS,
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
  registerEngineReadinessChecker
} from '../engine-swapping-coordinator'
import { EngineLifecycleStateMachine } from '../engine-lifecycle-state-machine'
import { getEditionPolicy } from '../../../../shared/edition'
import { EngineModelCatalogResolver } from '../engine-model-catalog-resolver'
import { isLocalDevRuntime } from '../../../main/worktree-env'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { engineHotUpdateService } from '../../system/engine-hot-update-service'
import { loggingService } from '../../system/logging-service'
import { compactPathsForForward, sanitizeForTelemetry } from '../../../services/log-forward-policy'
import { processTreeManager, ProcessTreeManager } from '../process-tree-manager'
import {
  TIER2_ENGINE_PORT,
  ENGINE_STATUS_PATH,
  ENGINE_LANGUAGE_PATH,
  ENGINE_MODEL_META_PATH,
  ENGINE_METRICS_PATH,
  ENGINE_WEMM_PROFILE_PATH,
  ENGINE_TOKEN_HEADER,
  STATUS_TIMEOUT_MS,
  ENGINE_BIN_DIR_NAME,
  DEV_BINARY_WATCH_INTERVAL_MS
} from './constants'
import type {
  Tier2EngineStatus,
  EngineBridgeSnapshot,
  EngineBridgeServiceOptions,
  EngineLifecycleFaultCode,
  EngineLifecycleFaultPayload
} from './types'
import {
  WemmFooterProjection,
  type RuntimeSlotFooterPayload,
  type WemmProfileHydrationInput
} from './wemm-footer-projection'

/** 引擎生命周期故障上报 60s 同指纹去重窗口（Spec §3.4） */
export const ENGINE_FAULT_DEDUP_WINDOW_MS = 60_000
/** 引擎生命周期故障上报主进程本地自然日硬配额上限（Spec §3.4） */
export const ENGINE_FAULT_DAILY_LIMIT = 30
/** 引擎生命周期故障 stderr_tail 字符截断上限 */
export const ENGINE_FAULT_STDERR_MAX_CHARS = 300
/** 故障去重表容量上限 */
const ENGINE_FAULT_DEDUP_MAX_KEYS = 128

export abstract class EngineBridgeBase {
  protected lastSpawnedExePath: string | null = null
  public abstract getSnapshot(): EngineBridgeSnapshot
  public abstract ensureReady(options: EnsureReadyOptions): Promise<EnsureReadyResult>
  protected abstract armDiscoveryWatcher(): void
  protected abstract bootstrapFromDiscoveryFile(): void
  public abstract stop(): Promise<void>
  public abstract handleWindowFocusRefresh(): void
  public abstract handleSystemResume(): void
  public abstract stopSyncForSignal(): void
  public abstract setThinkingMode(enableThinking: boolean): Promise<{ ok: boolean; error?: string }>
  public abstract broadcastStatus(): void
  protected abstract broadcastRuntimeSlotFooterState(payload: RuntimeSlotFooterPayload): void
  public abstract ensureRunning(options?: {
    force?: boolean
    mode?: 'language' | 'embedding'
  }): Promise<boolean>
  protected abstract killOwnProcess(): void
  protected abstract waitForPortReleased(limitMs?: number): Promise<void>
  public abstract applyStatus(data: Tier2EngineStatus): void
  protected abstract adoptRunningEnginePort(epoch?: number): Promise<boolean>
  protected abstract isSameOriginUserDataDir(candidate?: string | null): boolean
  protected abstract setLastError(err: string | null): void
  public abstract syncThinkingModeFromEngine(): Promise<void>
  public abstract startService(options?: {
    mode?: 'language' | 'embedding'
    modelId?: string
    forceRestart?: boolean
    explicit?: boolean
    force?: boolean
    skipImplicitProbe?: boolean
  }): Promise<{ ok: boolean; code?: string; canDegrade?: boolean; error?: string }>
  protected abstract scheduleCrashHeal(deploying: boolean, exitCode: number | null): Promise<void>
  protected abstract armStableReset(): void
  public abstract subscribe(fn: (snapshot: EngineBridgeSnapshot) => void): () => void
  protected lifecycle = new EngineLifecycleStateMachine()
  protected process: ChildProcess | null = null
  /** 当前实际通信端口（初始为基准端口；引擎滑动时经探测采纳实际端口） */
  protected activePort: number = TIER2_ENGINE_PORT
  protected isStarting = false
  protected startPromise: Promise<boolean> | null = null
  /**
   * 推理服务启动请求的在途表（key = `mode|modelId`）。
   *
   * 同一意图的并发调用共享同一个 Promise；**不同意图不得合并** —— 隐式触发是
   * `startService()`（无 mode，引擎侧回退到语言模型），若与
   * `ensureMode('embedding')` 的 `startService({mode:'embedding'})` 合并，
   * `mode` 会被静默丢弃（静默降级），随后 `waitForServiceReady('embedding')` 必然超时。
   */
  protected startServiceInFlight = new Map<
    string,
    Promise<{ ok: boolean; code?: string; canDegrade?: boolean; error?: string }>
  >()
  /**
   * 推理服务启动的串行链：不同意图**排队执行**，绝不并发下发。
   *
   * 并发下发会让引擎侧 `start_engine_service` 在 `Starting` 态直接覆写 `active_model`
   * 后调用 `start_service`，而后者因 `Starting` 早返回成功 ⇒ 返回「启动成功」但
   * 实际加载的仍是上一个模型（`active_model` 与 `running_model` 从此不一致）。
   *
   * 链上必须吞掉前序 Reject（`then(undefined, undefined)`），否则一次启动失败会毒化
   * 整条链，后续所有启动请求永久拒绝。
   */
  protected startServiceChain: Promise<unknown> = Promise.resolve()
  /** 宿主是否已安装可用的 llama-server 引擎（null=未知/初始状态，false=明确未安装，true=已安装就绪） */
  public hasInstalledEngines: boolean | null = null
  /** 最近一次「隐式触发」启动的时刻（0 = 从未触发）；见 `service-start-policy.ts` */
  protected lastImplicitStartAt = 0
  /** 服务停止代际计数，每次 stop() 递增以拦截在途异步探活与 SSE 流回写已停止状态 */
  protected stopEpoch = 0
  /** SSE 连接代际计数，每次新循环或抢占重连递增，8 切面严格双代际门控 */
  protected connectionEpoch = 0
  /** 当前活跃单循环 `runStreamLoop` 所属连接代际（null 表示处于 Dormant 静默挂起态） */
  protected activeLoopEpoch: number | null = null
  /** 停机中止控制器：`stop()` 时 abort，`doStart()` 重入时重建 */
  protected stopController: AbortController = new AbortController()
  /** 是否正处于 `stop()` 执行窗口（期间抑制 `applyOffline` 重复广播闪烁） */
  protected isStopping = false
  /** 在途 `stop()` Promise，供并发 `stop()` 合并及 `doStart()` 串行等待 */
  protected stopPromise: Promise<void> | null = null
  /** 当前已建连（或正在建连）目标三元组，用于同端口重启身份变化识别 */
  protected connectedTarget: ConnectedTargetIdentity | null = null
  /** 连续连接失败计数（达 OFFLINE_CONFIRM_FAILURES=3 判离线，达 DORMANT_MAX_ATTEMPTS=5 转 Dormant） */
  protected consecutiveFailures = 0
  /** 最近一次已采纳的引擎状态单调版本号（用于丢弃乱序旧快照） */
  protected lastAppliedRevision = 0
  /** 最近一次已采纳的引擎实例 ID（切换新实例时重置 lastAppliedRevision = 0） */
  protected lastAppliedInstanceId: string | null = null
  /** 构造期显式注入的 userData 目录（单测隔离用）；未注入时动态读取 app.getPath('userData')，防模块加载早于 app.setPath('userData') 固化为默认 Electron 目录 */
  private readonly explicitUserDataPath?: string
  /** 当前桌面实例的 userData 目录路径缓存 */
  private _userDataPath: string
  /** 跨模块服务发现文件缓存（userData/run/engine-config.json） */
  private _discoveryFile: ServiceDiscoveryFile
  /** 当前桌面实例的 userData 目录路径（用于 isPathEqual 同源校验与发现文件定位） */
  protected get userDataPath(): string {
    this.syncUserDataPathIfChanged()
    return this._userDataPath
  }
  /** 跨模块服务发现文件（userData/run/engine-config.json） */
  protected get discoveryFile(): ServiceDiscoveryFile {
    this.syncUserDataPathIfChanged()
    return this._discoveryFile
  }
  /** DirWatcher 订阅取消函数 */
  protected discoveryWatchUnsubscribe: (() => void) | null = null
  /** 退避 sleep 阶段的中止控制器（被 kickEventStreamReconnect / stop 立即打断） */
  protected reconnectAbortController: AbortController | null = null
  /** 在途语言同步请求中止控制器（快速连续切换语言时取消旧请求防乱序） */
  protected languageSyncAbortController: AbortController | null = null
  /** 启动期 stdout FIREFLY_READY 快路径回调集合（用于即时唤醒 waitForReady） */
  protected readySignalResolvers = new Set<() => void>()
  protected lastRawStatus: Tier2EngineStatus | null = null
  protected versionCache: string | null = null
  protected lastError: string | null = null
  /** 写入 lastError 时同步缓存的强类型错误码，避免 getSnapshot 热路径重复归一化 */
  protected lastErrorCode: string | null = null
  /** 引擎已安装语言模型计数缓存（经 /api/models 异步汇总，仅统计 `isDownloaded && !isEmbedding`，见 refreshModelCount） */
  protected lastModelCount: number | null = null
  /** 引擎已安装嵌入模型计数缓存（经 /api/models 异步汇总，仅统计 `isDownloaded && isEmbedding`，不触发全局 needs_model） */
  protected lastEmbeddingModelCount: number | null = null
  /** 按模式独立的缺模型冷却时间戳（毫秒）；null 表示未处于缺模型冷却 */
  protected modelMissingAt: { language: number | null; embedding: number | null } = {
    language: null,
    embedding: null
  }
  /** 无可用/兼容计算引擎（422 no_engine_installed）冷却时间戳（毫秒）；全局共享同一计算引擎池，null 表示未处于该冷却 */
  protected engineMissingAt: number | null = null
  /** 最近一次 `/api/engine/list` 返回的已安装引擎集合签名，用于区分「新安装引擎」与「已安装但全不合规」 */
  protected lastEngineListInstalledKey: string | null = null
  /** 引擎可用性状态代际号（防止在途 422 覆盖更新的 200 / 安装完成 / 复位状态） */
  protected engineStateEpoch = 0
  /** 按模式独立递增的模型缓存代际号（防止在途 422 或过期 refreshModelCount 覆盖最新状态） */
  protected modelCacheEpoch: { language: number; embedding: number } = {
    language: 0,
    embedding: 0
  }
  /** refreshModelCount 在途期间收到新刷新请求时置脏，结束后尾随补跑 1 次防 UI 陈旧 */
  protected modelCountDirty = false
  /** 支持的可用模型总数缓存（默认 33，合计语言模型与 embedding 模型） */
  protected lastTotalModelCount: number = 33
  /** model id / fileName → 展示名称映射（随 refreshModelCount 一并更新） */
  protected lastModelNameMap: Map<string, string> = new Map()
  /** 最近一次有效的 current_model（服务停止后保留，用于 UI 持续展示上次激活模型） */
  protected lastKnownModel: string | null = null
  /** 引擎本地已下载的默认激活模型（服务未启动时兜底展示激活模型） */
  protected firstDownloadedModel: string | null = null
  /** 当前激活引擎在引擎列表中的适配类型缓存（Footer「兼容模式」标记依据） */
  protected lastBackendMatchType: 'best' | 'compatible' | 'fallback' | null = null
  /** 引擎列表拉取防抖标志（与模型计数同策略，避免并发重复拉取） */
  protected engineListFetching = false
  /** 引擎列表请求在途期间若再次收到状态变更通知，记录脏标记并在当前请求结束后补拉一次，避免吞掉刚安装完成事件 */
  protected pendingEngineListRefresh = false
  /** 操作系统原生进程树与 JobObject 管理中心 (Ticket 02) */
  protected readonly processTreeManager: ProcessTreeManager = processTreeManager
  /** 引擎思考模式同步 in-flight Promise（并发调用共享同一次同步，均可 await 到完成） */
  protected thinkingSyncPromise: Promise<void> | null = null
  /** 最近一次与引擎对齐的思考模式值（防止「引擎→桌面」回写再触发「桌面→引擎」死循环） */
  protected lastSyncedThinking: boolean | null = null
  /** ENABLE_THINKING_MODE 变更订阅取消函数 */
  protected thinkingConfigUnsubscribe: (() => void) | null = null
  /** 内置模型元数据缓存（包含所有语言模型与 embedding 模型；权威来源 = engine /api/models/meta） */
  protected builtinModelCatalog: Array<{ id: string; name: string; isEmbedding?: boolean }> | null =
    null
  protected builtinModelCatalogLang: string | null = null
  protected catalogRefreshSeq = 0
  /** 引擎 /api/models 模型列表缓存（随 refreshModelCount 更新，作为 matchSlotToCatalog 第二层匹配源与物理多模态真值源） */
  protected downloadedModelCatalog: Array<{
    id: string
    name: string
    localPath?: string
    fileName?: string
    isEmbedding?: boolean
    isMultiModal?: boolean
    mmprojLocalPath?: string
  }> = []
  /** 引擎模型元数据全量缓存（含 totalSize / vramRequiredGB / recommendedConfig 等，供 enrichAIStatus 匹配） */
  protected modelMetaCache: { lang: string; models: any[]; fetchedAt: number } | null = null
  /** 统一引擎最新运行时指标快照与更新时间戳缓存 */
  protected latestMetrics: EngineMetricsSnapshot | null = null
  protected latestMetricsUpdatedAt: number | null = null
  /** 模型计数刷新进行中的 Promise（并发调用共享同一刷新，await 可等待真正完成） */
  protected modelCountPromise: Promise<void> | null = null
  /** 最近一次模型计数刷新尝试的完成时刻（0 = 从未尝试；心跳节流判据，见 shouldRefreshModelCount） */
  protected lastModelCountFetchAt = 0
  /** 最近一次模型计数刷新是否成功（决定下一轮用 TTL 还是短重试间隔） */
  protected lastModelCountFetchOk = false
  /**
   * 本服务已拉起二进制的签名（mtimeMs:size）。
   * 非 null 表示「本服务托管过引擎」，用于开发态感知 `engine:deploy:watch` 的重编译覆盖。
   */
  protected spawnedBinarySignature: string | null = null
  /** 最近一次成功拉起子进程的时间戳，用于启动冷静期保护 */
  protected lastSpawnedAt = 0
  /** 热更新待确认的候选签名 */
  protected pendingUpdateSignature: string | null = null
  /** 候选签名首次被发现的时间戳（用于防抖稳定期判断） */
  protected pendingUpdateSince = 0
  /** 开发态二进制热更新轮询定时器 */
  protected devBinaryWatchTimer: NodeJS.Timeout | null = null
  /**
   * 已确认有新二进制、但因引擎正在处理分析请求而推迟的重启。
   * 待引擎回到 ready 后由 applyStatus 触发一次补检，避免在分析中途强杀引擎。
   */
  protected deferredBinaryRestart = false
  /**
   * 最近一次「我方主动 kill 子进程」的时间戳。
   * 用户停止服务 / 切换引擎 / 退出应用 / 二进制热部署都会走 `killOwnProcess()`，
   * 这些退出不得触发崩溃自愈（否则表现为「点了停止又自己起来」）。
   * 用时间戳而非布尔标志：exit 事件异步到达，布尔标志容易残留并吞掉下一次真崩溃。
   */
  protected lastSelfKillAt = 0
  /** 本崩溃窗口内已消耗的自愈次数（稳定运行满 STABLE_RUN_RESET_MS 后清零） */
  protected autoHealAttempts = 0
  /** 崩溃自愈定时器 */
  protected autoHealTimer: NodeJS.Timeout | null = null
  /** 是否正在执行 runCrashHeal 异步自愈流程 */
  protected isRunningCrashHeal = false
  /** 稳定运行重置计时器：到点归还自愈配额 */
  protected stableResetTimer: NodeJS.Timeout | null = null
  protected eventStreamAbortController: AbortController | null = null
  protected listeners = new Set<(snapshot: EngineBridgeSnapshot) => void>()
  /** 按 mode 键控的 Single-Flight 共享启动在途表（与调用方预算解耦） */
  protected inFlightEnsureByMode = new Map<
    EngineTargetMode,
    { promise: Promise<EnsureReadyResult>; force: boolean }
  >()
  /** 共享体自身失败终态单向事件订阅者（供 AIServiceManager 记账冷却） */
  protected ensureFailedListeners = new Set<
    (mode: EngineTargetMode, res: EnsureReadyResult) => void
  >()
  readonly circuitBreaker = new Tier2CircuitBreaker()
  /**
   * 进程级 32 字节加密随机鉴权令牌（Spec v1.11.1 §2.4）：
   * 仅驻留主进程内存并经 FIREFLY_ENGINE_TOKEN 环境变量注入子进程，
   * 严禁写入 CLI argv、日志、EngineBridgeSnapshot 或经 preload/IPC 暴露给渲染层。
   */
  protected readonly engineToken: string = crypto.randomBytes(32).toString('hex')
  /** 单一权威 SSE Footer 运行态投影模块（由 EngineBridgeService 内部持有，零独立单例） */
  protected readonly wemmFooterProjection: WemmFooterProjection
  /** 引擎生命周期故障结构化直采回调（测试可注入，默认绑定 postHogMain.capture） */
  protected readonly onLifecycleFault?: (
    event: 'engine_lifecycle_fault',
    payload: EngineLifecycleFaultPayload
  ) => void
  /** `(fault_code, error_code, backend)` 60s 滑动窗口去重表 */
  private readonly faultDedupMap = new Map<string, number>()
  /** 主进程纯内存态本地自然日配额日期（YYYY-MM-DD） */
  private faultDailyDate = ''
  /** 当前本地自然日已上报 `engine_lifecycle_fault` 次数 */
  private faultDailyCount = 0

  /** 格式化本地自然日键（YYYY-MM-DD） */
  private formatLocalDateKey(now: number): string {
    const d = new Date(now)
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }

  /**
   * 统一引擎生命周期故障结构化直采入口（Spec §2.2 & §3.4）：
   * - 按 `(fault_code, error_code, backend)` 执行 60s 滑动窗口去重；
   * - 受主进程纯内存本地自然日配额硬上限 `ENGINE_FAULT_DAILY_LIMIT = 30` 保护；
   * - 显式读取 `loggingService.getRunId()` 与 `loggingService.getCurrentSessionId()`；
   * - `model_id` 经 `compactPathsForForward` 剥离绝对路径，`stderr_tail` 经 `sanitizeForTelemetry` 全环境脱敏并截断至 ≤ 300 字符。
   */
  protected reportLifecycleFault(
    faultCode: EngineLifecycleFaultCode,
    errorCode?: string | null,
    stderrTail?: string | null
  ): boolean {
    const now = Date.now()
    const today = this.formatLocalDateKey(now)
    if (today !== this.faultDailyDate) {
      this.faultDailyDate = today
      this.faultDailyCount = 0
      this.faultDedupMap.clear()
    }

    const backend = this.lastRawStatus?.active_backend || this.lastRawStatus?.backend || 'unknown'
    const resolvedErrorCode =
      (typeof errorCode === 'string' && errorCode.trim()) ||
      (typeof this.lastRawStatus?.last_error_code === 'string' &&
        this.lastRawStatus.last_error_code.trim()) ||
      (typeof this.lastErrorCode === 'string' && this.lastErrorCode.trim()) ||
      faultCode

    const fingerprint = JSON.stringify([faultCode, resolvedErrorCode, backend])
    const lastSentAt = this.faultDedupMap.get(fingerprint)
    const elapsed = lastSentAt !== undefined ? now - lastSentAt : -1
    if (lastSentAt !== undefined && elapsed >= 0 && elapsed < ENGINE_FAULT_DEDUP_WINDOW_MS) {
      return false
    }

    if (this.faultDailyCount >= ENGINE_FAULT_DAILY_LIMIT) {
      return false
    }

    const rawModelId =
      this.lastRawStatus?.current_model || this.lastRawStatus?.model || this.lastKnownModel || ''
    const modelId = rawModelId ? compactPathsForForward(rawModelId) : ''

    const rawStderr =
      (typeof stderrTail === 'string' && stderrTail.trim()
        ? stderrTail
        : this.lastRawStatus?.last_stderr_tail) || ''
    const sanitizedStderr = rawStderr ? sanitizeForTelemetry(rawStderr) : ''
    const stderrTailCapped =
      sanitizedStderr.length > ENGINE_FAULT_STDERR_MAX_CHARS
        ? Array.from(sanitizedStderr).slice(0, ENGINE_FAULT_STDERR_MAX_CHARS).join('')
        : sanitizedStderr

    const vramMb =
      typeof this.lastRawStatus?.vram_usage_mb === 'number' &&
      Number.isFinite(this.lastRawStatus.vram_usage_mb)
        ? this.lastRawStatus.vram_usage_mb
        : typeof this.lastRawStatus?.vram_mb === 'number' &&
            Number.isFinite(this.lastRawStatus.vram_mb)
          ? this.lastRawStatus.vram_mb
          : typeof this.lastRawStatus?.gpu_mem_mb === 'number' &&
              Number.isFinite(this.lastRawStatus.gpu_mem_mb)
            ? this.lastRawStatus.gpu_mem_mb
            : null

    const payload: EngineLifecycleFaultPayload = {
      fault_code: faultCode,
      backend,
      model_id: modelId,
      error_code: resolvedErrorCode,
      stderr_tail: stderrTailCapped,
      vram_mb: vramMb,
      run_id: loggingService.getRunId(),
      session_id: loggingService.getCurrentSessionId()
    }

    if (
      this.faultDedupMap.size >= ENGINE_FAULT_DEDUP_MAX_KEYS &&
      !this.faultDedupMap.has(fingerprint)
    ) {
      const oldestKey = this.faultDedupMap.keys().next().value
      if (oldestKey !== undefined) {
        this.faultDedupMap.delete(oldestKey)
      }
    }
    this.faultDedupMap.delete(fingerprint)
    this.faultDedupMap.set(fingerprint, now)
    this.faultDailyCount += 1

    try {
      if (this.onLifecycleFault) {
        this.onLifecycleFault('engine_lifecycle_fault', payload)
      } else {
        // 延迟动态导入 postHogMain，切断 engine-bridge-base -> posthog-service -> user-tier -> database 静态循环依赖
        void import('../../../services/posthog-service')
          .then(({ postHogMain }) => {
            postHogMain.capture('engine_lifecycle_fault', payload)
          })
          .catch(err => {
            logger.warn(LogCategory.SYSTEM, '[EngineBridge] 上报 engine_lifecycle_fault 失败:', err)
          })
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 上报 engine_lifecycle_fault 失败:', err)
    }

    return true
  }

  /** 仅供主进程内部调用构造 X-Firefly-Engine-Token 请求头 */
  public getEngineAuthHeaders(): Record<string, string> {
    return { [ENGINE_TOKEN_HEADER]: this.engineToken }
  }

  /** Pull 接口：获取当前 WeMM Footer 运行态投影快照 */
  public getRuntimeSlotFooterState(): RuntimeSlotFooterPayload {
    return this.wemmFooterProjection.getState()
  }

  /** 外部休眠通知入口：进入 hibernated 时立即复位 Footer 运行态投影为 idle */
  public resetWemmProjectionForHibernation(): void {
    this.wemmFooterProjection.resetToIdle('hibernated')
  }

  /** 主进程内部请求 GET /api/wemm/profile（自动附带 X-Firefly-Engine-Token） */
  public async fetchWemmProfile(options?: {
    timeoutMs?: number
  }): Promise<{ ok: boolean; status: number; data?: Record<string, any> }> {
    const timeoutMs = options?.timeoutMs ?? STATUS_TIMEOUT_MS
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_WEMM_PROFILE_PATH}`, {
        method: 'GET',
        headers: this.getEngineAuthHeaders(),
        signal: AbortSignal.timeout(timeoutMs)
      })
      if (!res.ok) {
        return { ok: false, status: res.status }
      }
      const data = (await res.json().catch(() => undefined)) as Record<string, any> | undefined
      return { ok: true, status: res.status, data }
    } catch {
      return { ok: false, status: 0 }
    }
  }

  /** 供子类在 SSE 断连重连成功后经 /api/wemm/profile 水合投影态 */
  protected async rehydrateWemmProjectionAfterReconnect(
    expectedEpoch: number,
    expectedStopEpoch: number
  ): Promise<void> {
    const res = await this.fetchWemmProfile()
    if (expectedEpoch !== this.connectionEpoch || expectedStopEpoch !== this.stopEpoch) {
      return
    }
    if (res.status === 401) {
      this.wemmFooterProjection.resetToIdle('unauthorized_401')
      return
    }
    if (res.ok && res.data) {
      const profileData = res.data as WemmProfileHydrationInput & {
        snapshot?: { currentUsageBytes?: unknown }
      }
      const hydratedVramMb =
        typeof profileData.vramMb === 'number'
          ? profileData.vramMb
          : typeof profileData.snapshot?.currentUsageBytes === 'number' &&
              Number.isFinite(profileData.snapshot.currentUsageBytes)
            ? Math.round(profileData.snapshot.currentUsageBytes / (1024 * 1024))
            : undefined
      this.wemmFooterProjection.hydrateFromProfile({
        ...profileData,
        ...(hydratedVramMb !== undefined ? { vramMb: hydratedVramMb } : {})
      })
      return
    }
    // 水合请求失败时立即检查宿主存活，不可达则复位 idle
    const alive = await this.healthCheck({ recordFailure: false })
    if (expectedEpoch !== this.connectionEpoch || expectedStopEpoch !== this.stopEpoch) {
      return
    }
    if (!alive) {
      this.wemmFooterProjection.resetToIdle('health_check_failed')
    }
  }

  /** 当前是否正处于拉起启动流程中 */
  public isStartingNow(): boolean {
    return this.isStarting
  }

  /** 当前是否处于崩溃自愈排期或自愈执行中 */
  public isAutoHealing(): boolean {
    return this.autoHealTimer !== null || this.isRunningCrashHeal
  }

  /**
   * 崩溃自愈配额已耗尽、且引擎仍未恢复（无进程、无状态快照）。
   *
   * 供分析队列做「快速失败」短路：引擎已判定救不回来时，后续文件不应再逐个
   * 空等 `waitForAIServiceReady` 的 120s 预算（166 个文件会累计成数小时），
   * 直接按既有 failed 路径处理即可 —— CPU 阶段（stage 1/2）产物早已落库，不受影响。
   *
   * 一旦引擎被任何路径拉起（`lastRawStatus` 恢复非空），本判定自动失效。
   */
  public isCrashHealExhaustedAndOffline(): boolean {
    return this.autoHealAttempts >= CRASH_HEAL_MAX_ATTEMPTS && !this.process && !this.lastRawStatus
  }

  /** 跨包 DIP 传输层就绪检查器注销函数 */
  protected readinessCheckerDisposer: (() => void) | null = null

  protected constructor(options?: EngineBridgeServiceOptions) {
    this.explicitUserDataPath = options?.userDataPath
    this._userDataPath = this.resolveUserDataPath(options?.userDataPath)
    this.onLifecycleFault = options?.onLifecycleFault
    this.wemmFooterProjection = new WemmFooterProjection({
      onBroadcast: payload => {
        this.broadcastRuntimeSlotFooterState(payload)
      }
    })
    this._discoveryFile = new ServiceDiscoveryFile({
      fileName: 'engine-config.json',
      serviceId: 'firefly-engine-bridge',
      userDataPath: this._userDataPath
    })
    // 构造期同步注入跨包传输门闩就绪检查器（零 Electron 依赖 DIP 桥接，使 Pro 包 HttpClient 感知宿主实态）
    this.readinessCheckerDisposer = registerEngineReadinessChecker({
      getStatus: (): EngineReadinessStatus => {
        const snap = this.getSnapshot()
        if (!snap.connected) return 'unknown'
        const status = snap.raw?.status
        if (status === 'error') return 'error'
        if (status === 'stopped' || status === 'stopping') return 'stopped'
        if (
          engineSwappingCoordinator?.isInSwapping?.() ||
          Boolean(this.latestMetrics?.swapping?.isSwapping)
        ) {
          return 'swapping'
        }
        if (status === 'ready' || status === 'processing') return 'ready'
        if (status === 'starting') return 'starting'
        return 'unknown'
      },
      isSwapping: () =>
        engineSwappingCoordinator.isInSwapping() ||
        Boolean(this.latestMetrics?.swapping?.isSwapping),
      getPort: () => {
        const snap = this.getSnapshot()
        return snap.connected && snap.port > 0 ? snap.port : null
      },
      ensureReady: (signal?: AbortSignal) =>
        this.ensureReady({
          mode: 'language',
          timeoutMs: SHARED_STARTUP_HARD_TIMEOUT_MS,
          signal
        })
    })
    if (!options?.disableLifecycleHooks) {
      this.setupLifecycleHooks()
    }
    this.setupThinkingConfigSync()
    if (!options?.disableAutoBootstrap) {
      // 启动期清理孤儿发现文件与陈旧 *.tmp.*（保留同源存活的外部引擎实例）
      this.discoveryFile.cleanupOrphanOnStartup({ preserveAliveExternalPid: true })
      // 启动 userData/run/engine-config.json 单例 DirWatcher 监听（纯事件驱动，0 周期定时器）
      this.armDiscoveryWatcher()
      // 条件式自引导：仅当同源发现文件存在且 PID 存活时建连；否则保持 Dormant 静默态（0 定时器、0 请求）
      this.bootstrapFromDiscoveryFile()
    }
    // 开发模式下开机常驻监听引擎二进制热更新（感知 engine:deploy:watch 重编译与部署）
    if (!options?.disableDevBinaryWatch && this.isDevMode()) {
      this.startDevBinaryWatch()
    }
  }

  /**
   * 当主进程在模块导入之后调用 app.setPath('userData', ...) 切换开发/打包数据目录时，
   * 同步更新 _userDataPath 与 _discoveryFile，避免 FIREFLY_USER_DATA_DIR 固化为默认的 AppData/Roaming/Electron。
   */
  protected syncUserDataPathIfChanged(): void {
    if (this.explicitUserDataPath && this.explicitUserDataPath.trim()) {
      return
    }
    const latest = this.resolveUserDataPath()
    if (!latest) {
      return
    }
    const normLatest = path.resolve(latest)
    const normCurrent = path.resolve(this._userDataPath)
    const samePath =
      process.platform === 'win32'
        ? normLatest.toLowerCase() === normCurrent.toLowerCase()
        : normLatest === normCurrent
    if (samePath) {
      return
    }
    const prev = this._userDataPath
    this._userDataPath = latest
    const hadWatcher = this.discoveryWatchUnsubscribe !== null
    if (this.discoveryWatchUnsubscribe) {
      try {
        this.discoveryWatchUnsubscribe()
      } catch {
        // ignore watcher dispose error
      }
      this.discoveryWatchUnsubscribe = null
    }
    this._discoveryFile = new ServiceDiscoveryFile({
      fileName: 'engine-config.json',
      serviceId: 'firefly-engine-bridge',
      userDataPath: latest
    })
    logger.info(
      LogCategory.SYSTEM,
      `[EngineBridge] 检测到 userData 目录更新，已同步发现文件与引擎工作目录: ${prev} -> ${latest}`
    )
    if (hadWatcher) {
      this.armDiscoveryWatcher()
    }
  }

  protected resolveUserDataPath(override?: string): string {
    if (override && override.trim()) {
      return override
    }
    try {
      const resolved = app && typeof app.getPath === 'function' ? app.getPath('userData') : ''
      if (resolved && resolved.trim()) {
        return resolved
      }
    } catch {
      // 无 Electron 上下文（如独立单测环境）时回退临时目录
    }
    return path.join(os.tmpdir(), 'firefly-ai-folder-engine-bridge')
  }

  protected setupLifecycleHooks(): void {
    try {
      if (app && typeof app.on === 'function') {
        app.on('will-quit', () => {
          void this.stop()
        })
        app.on('before-quit', () => {
          void this.stop()
        })
        // 唤醒源 6：主窗口获焦时单次重读发现文件（作为 fs.watch 极端丢事件的最终自愈网）
        app.on('browser-window-focus', () => {
          this.handleWindowFocusRefresh()
        })
      }
      // 唤醒源 5：通过 PowerEventHub 订阅系统休眠唤醒（0ms 首顺位错峰，无闪烁重建 SSE 连接）
      subscribePowerEvent(
        'resume',
        () => {
          this.handleSystemResume()
        },
        { id: 'engine-bridge', resumeOffsetMs: 0 }
      )
      const cleanExitSync = () => this.stopSyncForSignal()
      process.once('exit', cleanExitSync)
      process.once('SIGINT', cleanExitSync)
      process.once('SIGTERM', cleanExitSync)
    } catch (err) {
      // 生命周期钩子注册失败仅意味着退出回收依赖 Electron 默认行为，记日志便于排查残留进程
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 注册退出清理钩子失败:', err)
    }
  }

  /**
   * 订阅桌面端 ENABLE_THINKING_MODE 变更，双向对齐引擎思考模式：
   * - 桌面设置/云端思考开关变更 → 推送到引擎 config.json（下次启动 llama-server 注入思考参数）
   * - 引擎 UI 变更 → 由探活路径 pull 回写桌面（见 syncThinkingModeFromEngine）
   */
  protected setupThinkingConfigSync(): void {
    try {
      this.thinkingConfigUnsubscribe = ConfigOrchestrator.getInstance().onValueChange<boolean>(
        'ENABLE_THINKING_MODE',
        (value: boolean) => {
          const next = Boolean(value)
          // 引擎→桌面回写触发的变更不再回推，避免死循环
          if (this.lastSyncedThinking === next) {
            return
          }
          void this.setThinkingMode(next)
        }
      )
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[EngineBridge] 订阅思考模式配置失败:', err)
    }
  }

  /**
   * 定位 firefly-ai-engine 可执行文件
   *
   * **唯一来源 = desktop 集成目录** `<extraResources>/bin/firefly-ai-engine/`（ADR-0033 1:1 镜像）：
   * - 开发态：`apps/desktop/build/extraResources/bin/firefly-ai-engine/`（由 `pnpm engine:deploy:watch` 部署）
   * - 生产态：`process.resourcesPath/extraResources/bin/firefly-ai-engine/`
   *
   * 引擎工程自身的 `src-tauri/target/{release,debug}` 产物**不再作为加载来源**：
   * 它既不是最终发布形态，也会让引擎的资源锚点落在引擎工程目录内，
   * 从而无法验证「只读自身安装目录 + 自身用户数据目录」这一发布约束。
   */
  public resolveEngineExecutable(): string | null {
    const exeName = process.platform === 'win32' ? 'firefly-ai-engine.exe' : 'firefly-ai-engine'

    // 0. 热更新激活槽位覆盖（生产态由 EngineHotUpdateService 管理；未激活或文件缺失时回落随包基线）
    const hotOverride = engineHotUpdateService.getActiveExecutableOverride('firefly-ai-engine')
    if (hotOverride && fs.existsSync(hotOverride)) {
      return hotOverride
    }

    // 1. 首选 ResourceLocator：开发态解析到 apps/desktop/build/extraResources，
    //    生产态解析到 process.resourcesPath/extraResources。
    //    关闭 8.3 短路径转换与递归检索，保证路径可读且唯一确定。
    const bin = ResourceLocator.resolveBin(`${ENGINE_BIN_DIR_NAME}/${exeName}`, {
      useShortPath: false,
      recursive: false
    })
    if (bin && fs.existsSync(bin)) {
      return bin
    }

    // 2. monorepo 相对路径兜底（cwd 可能是仓库根，也可能是 apps/desktop）
    for (const root of this.collectMonorepoRoots()) {
      const candidates = [
        path.join(
          root,
          'apps',
          'desktop',
          'build',
          'extraResources',
          'bin',
          ENGINE_BIN_DIR_NAME,
          exeName
        ),
        path.join(
          root,
          'apps',
          'desktop',
          'pro',
          'build',
          'extraResources',
          'bin',
          ENGINE_BIN_DIR_NAME,
          exeName
        ),
        path.join(root, 'build', 'extraResources', 'bin', ENGINE_BIN_DIR_NAME, exeName)
      ]
      for (const cand of candidates) {
        if (fs.existsSync(cand)) {
          return cand
        }
      }
    }

    return null
  }

  /**
   * 收集候选 monorepo 根：process.cwd() 及其祖先目录。
   * 用于在 ResourceLocator 未命中时，以「仓库根 / apps/desktop」两种 cwd 起点
   * 拼出 desktop 集成目录的候选路径。
   */
  protected collectMonorepoRoots(): string[] {
    const roots: string[] = []
    const push = (p: string) => {
      if (p && !roots.includes(p)) roots.push(p)
    }
    push(process.cwd())
    let probe = process.cwd()
    for (let i = 0; i < 6; i++) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
      push(probe)
    }
    return roots
  }

  /**
   * 获取引擎二进制部署信息，供监控面板展示与降级提示
   */
  public getExeInfo(): { available: boolean; path: string | null; devMode: boolean } {
    const exePath = this.resolveEngineExecutable()
    return { available: exePath !== null, path: exePath, devMode: this.isDevMode() }
  }

  /** 是否开发态（未打包或非 production） */
  protected isDevMode(): boolean {
    return isLocalDevRuntime()
  }

  /** 获取当前应用展示语言（默认 zh-CN） */
  protected getActiveLanguage(): string {
    try {
      return ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
    } catch {
      return 'zh-CN'
    }
  }

  /**
   * 从引擎 /api/models/meta 拉取推荐模型元数据（model_*.json 权威落点在 engine build/extraResources/model）。
   * desktop 一律经引擎查询模型信息，不再读取 desktop 侧 model_*.json。
   * @param lang 语言代码（默认取当前应用语言；引擎侧缺省会回退 zh-CN）
   * @param force 强制刷新缓存
   */
  public async fetchModelMeta(lang = this.getActiveLanguage(), force = false): Promise<any[]> {
    const now = Date.now()
    // 仅命中非空缓存：空结果视为未命中，允许下次重试（探活早期误匹配或引擎未就绪时会写入空值）
    if (
      !force &&
      this.modelMetaCache &&
      this.modelMetaCache.lang === lang &&
      this.modelMetaCache.models.length > 0 &&
      now - this.modelMetaCache.fetchedAt < 60_000
    ) {
      return this.modelMetaCache.models
    }

    try {
      const res = await fetch(
        `${this.baseUrl}${ENGINE_MODEL_META_PATH}?lang=${encodeURIComponent(lang)}`,
        { method: 'GET', signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) }
      )
      if (res.ok) {
        const payload = (await res.json()) as { models?: any[] }
        const models = Array.isArray(payload?.models) ? payload.models : []
        if (models.length > 0) {
          this.modelMetaCache = { lang, models, fetchedAt: now }
          // 仅当响应语种与当前活跃语种一致时才写入全局目录缓存，防止慢请求乱序覆盖新语种
          if (lang === this.getActiveLanguage()) {
            this.builtinModelCatalog = models.map((m: any) => ({
              id: String(m.id || ''),
              name: String(m.name || ''),
              isEmbedding: Boolean(m.isEmbedding)
            }))
            this.builtinModelCatalogLang = lang
          }
        }
        return models
      }
      logger.debug(LogCategory.SYSTEM, `[EngineBridge] /api/models/meta 响应非 OK: ${res.status}`)
    } catch (err) {
      logger.debug(LogCategory.SYSTEM, '[EngineBridge] 拉取引擎模型元数据失败:', err)
    }
    if (force) {
      // 强制穿透探活（如热更切槽 probe）失败时严禁回落返回旧内存缓存，杜绝 60s 假阳
      return []
    }
    return this.modelMetaCache?.lang === lang ? this.modelMetaCache.models : []
  }

  /**
   * 同步当前应用展示语言到运行中的 Tier 2 引擎（POST /api/engine/language）。
   * 并发调用时自动中止在途旧请求防止乱序覆盖；失败仅记录日志，绝不阻塞主流程或抛出未捕获异常。
   */
  public async syncEngineLanguage(lang = this.getActiveLanguage()): Promise<boolean> {
    const trimmed = typeof lang === 'string' ? lang.trim() : ''
    if (!trimmed) {
      return false
    }
    this.languageSyncAbortController?.abort()
    const controller = new AbortController()
    this.languageSyncAbortController = controller
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_LANGUAGE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: trimmed }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)])
      })
      if (res.ok) {
        return true
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 同步引擎语言 (${trimmed}) 响应非 OK: ${res.status}`
      )
    } catch (err) {
      if (controller.signal.aborted) {
        logger.debug(LogCategory.SYSTEM, `[EngineBridge] 同步引擎语言 (${trimmed}) 已被新请求取代`)
      } else {
        logger.warn(LogCategory.SYSTEM, `[EngineBridge] 同步引擎语言 (${trimmed}) 失败:`, err)
      }
    } finally {
      if (this.languageSyncAbortController === controller) {
        this.languageSyncAbortController = null
      }
    }
    return false
  }

  /**
   * 语言切换后刷新多语言模型目录并主动广播最新引擎状态快照，确保已打开的设置页即时刷新模型名称。
   */
  public async refreshLocalizedModelCatalog(lang?: string): Promise<void> {
    const targetLang = lang || this.getActiveLanguage()
    const seq = ++this.catalogRefreshSeq
    this.builtinModelCatalog = null
    this.builtinModelCatalogLang = null
    if (this.lastRawStatus || this.process) {
      await this.syncEngineLanguage(targetLang)
      await this.fetchModelMeta(targetLang, true).catch(() => [])
    }
    // 并发切换防乱序：仅最新代际且未偏离当前活跃语言时才落盘并广播
    if (seq !== this.catalogRefreshSeq) {
      return
    }
    this.loadBuiltinModelCatalog(targetLang)
    this.broadcastStatus()
  }

  /**
   * 获取引擎模型元数据目录（id/name/isEmbedding），供友好名映射与总模型数计算。
   * 按当前语言命中缓存；切换语言时自动重载对应 `model_<lang>.json`（非中文先回退 `model_en-US.json` 再兜底 `model_zh-CN.json`）。
   */
  protected loadBuiltinModelCatalog(
    langOverride?: string
  ): Array<{ id: string; name: string; isEmbedding?: boolean }> {
    const lang = langOverride || this.getActiveLanguage()
    if (
      this.builtinModelCatalog &&
      this.builtinModelCatalog.length > 0 &&
      this.builtinModelCatalogLang === lang
    ) {
      return this.builtinModelCatalog
    }
    if (
      this.modelMetaCache &&
      this.modelMetaCache.lang === lang &&
      this.modelMetaCache.models.length > 0
    ) {
      this.builtinModelCatalog = this.modelMetaCache.models.map((m: any) => ({
        id: String(m.id || ''),
        name: String(m.name || ''),
        isEmbedding: Boolean(m.isEmbedding)
      }))
      this.builtinModelCatalogLang = lang
      return this.builtinModelCatalog
    }
    const candidates: string[] =
      lang === 'zh-CN' || lang === 'zh'
        ? ['model_zh-CN.json']
        : lang === 'en-US' || lang === 'en'
          ? ['model_en-US.json', 'model_zh-CN.json']
          : [`model_${lang}.json`, 'model_en-US.json', 'model_zh-CN.json']
    for (const fileName of candidates) {
      try {
        const configPath = ResourceLocator.resolveModelConfig(fileName)
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        const models = Array.isArray(raw?.models) ? raw.models : []
        if (models.length > 0) {
          const catalog = models.map((m: any) => ({
            id: String(m.id || ''),
            name: String(m.name || ''),
            isEmbedding: Boolean(m.isEmbedding)
          }))
          this.builtinModelCatalog = catalog
          // 仅精确命中目标语种或非中文命中 en-US 时标记缓存语种，避免中文兜底伪装成外语命中
          const isZhFallbackForNonZh =
            fileName === 'model_zh-CN.json' && lang !== 'zh-CN' && lang !== 'zh'
          this.builtinModelCatalogLang = isZhFallbackForNonZh ? 'zh-CN' : lang
          return catalog
        }
      } catch (err: any) {
        if (err?.code === 'ENOENT') continue
        logger.debug(
          LogCategory.SYSTEM,
          `[EngineBridge] 从本地 ${fileName} 加载 catalog 失败:`,
          err
        )
      }
    }
    return []
  }

  /**
   * 同步获取已缓存的模型元数据全量条目（含 totalSize / vramRequiredGB 等）。
   * 未缓存时返回空数组；调用方可用 fetchModelMeta 异步预热。
   */
  public getCachedModelMeta(): any[] {
    return this.modelMetaCache?.models || []
  }

  /**
   * 将当前加载的原始模型标识（路径、文件名、简写 ID）解析为规范的模型展示名称
   */
  public resolveFriendlyModelName(identifier: string | null): string | null {
    if (!identifier) return null
    return (
      EngineModelCatalogResolver.resolveFriendlyModelName(identifier, {
        catalog: this.loadBuiltinModelCatalog(),
        modelNameMap: this.lastModelNameMap
      }) || null
    )
  }

  /**
   * 推导展示模型及其友好名称（对齐 firefly-ai-engine resolveDisplayModel 的权威优先级）
   */
  protected resolveDisplayModelPair(): { model: string | null; modelName: string | null } {
    const res = EngineModelCatalogResolver.resolveDisplayModelPair(this.lastRawStatus, {
      builtinCatalog: this.loadBuiltinModelCatalog(),
      downloadedCatalog: this.downloadedModelCatalog,
      modelNameMap: this.lastModelNameMap,
      lastKnownModel: this.lastKnownModel,
      firstDownloadedModel: this.firstDownloadedModel
    })
    return { model: res.model, modelName: res.modelName }
  }

  /**
   * 将引擎激活槽位值匹配到内置模型目录或已下载/自定义模型列表条目
   */
  protected matchSlotToCatalog(
    slot: string,
    prefer: 'language' | 'embedding'
  ): { id: string; name: string } | null {
    return EngineModelCatalogResolver.matchSlotToCatalog(slot, prefer, [
      this.loadBuiltinModelCatalog(),
      this.downloadedModelCatalog
    ])
  }

  /**
   * 仅当 `@` 位于最后一个路径分隔符之后且后缀属于已知模型源白名单时才剥离 `@source`，
   * 避免误截断包含 `@` 的本地用户名或目录路径（如 `C:\Users\alice@corp.com\models\...`）。
   */
  private stripKnownSourceSuffix(raw: string): { clean: string; source?: string } {
    const trimmed = raw.trim()
    const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    const atIdx = trimmed.lastIndexOf('@')
    if (atIdx > lastSep && atIdx > 0) {
      const candidateSource = trimmed.slice(atIdx + 1).toLowerCase()
      const knownSources = ['huggingface', 'modelscope', 'ollama', 'local']
      if (knownSources.includes(candidateSource)) {
        return { clean: trimmed.slice(0, atIdx), source: candidateSource }
      }
    }
    return { clean: trimmed }
  }

  /**
   * 同步查询引擎 `/api/models` 物理扫描缓存中指定模型（或当前激活模型）的多模态能力。
   * 引擎侧 `list_models` 直接扫描物理磁盘上的 `mmproj*.gguf` 并设置 `isMultiModal` / `mmprojLocalPath`，
   * 是本地运行时是否具备视觉投影器的权威物理真相，避免被陈旧的云端/SQLite 目录配置误判为纯文本模型。
   */
  public getDownloadedModelCapabilities(
    identifier?: string | null
  ): { isMultiModal: boolean; mmprojLocalPath?: string } | null {
    if (this.downloadedModelCatalog.length === 0) return null
    let candidates: string[]
    if (identifier) {
      candidates = [identifier]
    } else if (
      typeof this.lastRawStatus?.current_model === 'string' &&
      this.lastRawStatus.current_model.trim().length > 0
    ) {
      // 运行态已有明确加载的 current_model 时，严格只匹配当前实际加载的模型，
      // 严禁在切换为 Embedding 模型（如 WeMM）或未命中条目时穿透到旧的 active_language_model
      candidates = [this.lastRawStatus.current_model]
    } else {
      candidates = [
        this.resolveDisplayModelPair().model,
        this.lastRawStatus?.active_language_model
      ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    }
    if (candidates.length === 0) return null

    const normalizePath = (p: string): string => p.replace(/\\/g, '/').toLowerCase().trim()
    const canonical = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const stripModelExt = (s: string): string =>
      s.replace(/\.(gguf|bin|safetensors|onnx|pt|pth)$/i, '')
    const trimmedMmproj = (entry: { mmprojLocalPath?: string }): string | undefined => {
      const trimmed = entry.mmprojLocalPath?.trim()
      return trimmed ? trimmed : undefined
    }
    const matchesRepoBoundary = (normalizedPath: string, repo: string): boolean =>
      normalizedPath === repo ||
      normalizedPath.startsWith(`${repo}/`) ||
      normalizedPath.endsWith(`/${repo}`) ||
      normalizedPath.includes(`/${repo}/`)

    for (const rawCandidate of candidates) {
      const cand = rawCandidate.trim()
      if (!cand) continue
      const candNorm = normalizePath(cand)
      const candNoSource = normalizePath(this.stripKnownSourceSuffix(cand).clean)
      const candHasPathSep = candNoSource.includes('/')
      const candBase = candNoSource.split('/').pop() || candNoSource
      const candStem = canonical(stripModelExt(candBase))
      const rawRepoPart = candHasPathSep ? candNoSource.split(':')[0] : ''
      const candRepo = rawRepoPart.includes('/') ? rawRepoPart : ''

      // 1) 高置信精确匹配：仅匹配完整 localPath / id / name（禁止纯 fileName 混入，防止同名文件劫持全路径匹配）
      const exactHit = this.downloadedModelCatalog.find(entry => {
        const lp = entry.localPath ? normalizePath(entry.localPath) : ''
        const id = normalizePath(entry.id)
        const idNoSource = normalizePath(this.stripKnownSourceSuffix(entry.id).clean)
        const nm = normalizePath(entry.name)
        return (
          (lp && (lp === candNorm || lp === candNoSource)) ||
          id === candNorm ||
          id === candNoSource ||
          idNoSource === candNoSource ||
          nm === candNorm ||
          nm === candNoSource
        )
      })
      if (exactHit) {
        const mmprojLocalPath = trimmedMmproj(exactHit)
        return {
          isMultiModal: Boolean(exactHit.isMultiModal || mmprojLocalPath),
          mmprojLocalPath
        }
      }

      // 2) 确定性路径/文件名/主干回退：含路径分隔符时仅允许完整 owner/repo 路径段边界匹配，
      // 无路径分隔符时才允许纯文件名或去模型扩展名后的主干相等；
      // 若命中多条且多模态结论冲突，fail-closed 返回 null（拒绝猜测）
      const pathOrStemMatches = this.downloadedModelCatalog.filter(entry => {
        const lp = entry.localPath ? normalizePath(entry.localPath) : ''
        if (candRepo.length > 3 && lp && matchesRepoBoundary(lp, candRepo)) {
          return true
        }
        if (!candHasPathSep) {
          const fn = entry.fileName ? normalizePath(entry.fileName) : ''
          if (fn && (fn === candBase || fn === candNoSource)) {
            return true
          }
          if (candStem) {
            const entryBase = (entry.fileName || entry.id || '').replace(/.*[/\\]/, '')
            const entryStem = canonical(stripModelExt(entryBase))
            if (entryStem && entryStem === candStem) return true
          }
        }
        return false
      })
      if (pathOrStemMatches.length > 0) {
        const firstMm = Boolean(
          pathOrStemMatches[0].isMultiModal || trimmedMmproj(pathOrStemMatches[0])
        )
        const hasConflict = pathOrStemMatches.some(
          m => Boolean(m.isMultiModal || trimmedMmproj(m)) !== firstMm
        )
        if (hasConflict) {
          return null
        }
        const uniqueMmprojs = Array.from(
          new Set(
            pathOrStemMatches.map(m => trimmedMmproj(m)).filter((p): p is string => Boolean(p))
          )
        )
        return {
          isMultiModal: firstMm,
          mmprojLocalPath: uniqueMmprojs.length === 1 ? uniqueMmprojs[0] : undefined
        }
      }
    }

    return null
  }

  /**
   * 同步查询引擎 `/api/models/meta` 权威模型目录缓存（model_*.json 权威落点在 engine）。
   * 供 `ModelCapabilityAdapter` 在本地 SQLite `LOCAL_MODEL_CONFIGS` 陈旧或缺失时读取权威能力定义。
   */
  public getCachedEngineModelMeta(identifier?: string | null): Record<string, any> | null {
    const models = this.modelMetaCache?.models
    if (!Array.isArray(models) || models.length === 0) return null

    const candidates = identifier
      ? [identifier]
      : [
          this.lastRawStatus?.active_language_model,
          this.resolveDisplayModelPair().model,
          this.resolveDisplayModelPair().modelName,
          this.lastRawStatus?.current_model
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    if (candidates.length === 0) return null

    const normalizePath = (p: string): string => p.replace(/\\/g, '/').toLowerCase().trim()
    const matchesRepoBoundary = (normalizedPath: string, repo: string): boolean =>
      normalizedPath === repo ||
      normalizedPath.startsWith(`${repo}/`) ||
      normalizedPath.endsWith(`/${repo}`) ||
      normalizedPath.includes(`/${repo}/`)

    for (const rawCandidate of candidates) {
      const cand = rawCandidate.trim()
      if (!cand) continue
      const { clean: candClean, source: candSource } = this.stripKnownSourceSuffix(cand)
      const candLower = candClean.toLowerCase()
      const candNorm = normalizePath(candClean)

      // 1) 精确匹配 id（优先带 source）或展示名 name
      if (candSource) {
        const byIdSource = models.find(
          (m: any) =>
            typeof m?.id === 'string' &&
            m.id.toLowerCase() === candLower &&
            typeof m?.source === 'string' &&
            m.source.toLowerCase() === candSource
        )
        if (byIdSource) return byIdSource
      }
      const byDirect = models.find(
        (m: any) =>
          (typeof m?.id === 'string' && m.id.toLowerCase() === candLower) ||
          (typeof m?.name === 'string' && m.name.toLowerCase() === candLower)
      )
      if (byDirect) return byDirect

      // 2) 物理路径形态回退：仅匹配包含 `/` 的完整 `owner/repo` 路径段边界（防 Windows 盘符误命中）
      let best: Record<string, any> | null = null
      let bestRepoLen = 0
      for (const m of models) {
        if (typeof m?.id !== 'string') continue
        const repo = m.id.split(':')[0].toLowerCase()
        if (
          repo.includes('/') &&
          repo.length > bestRepoLen &&
          repo.length > 3 &&
          matchesRepoBoundary(candNorm, repo)
        ) {
          best = m
          bestRepoLen = repo.length
        }
      }
      if (best) return best
    }

    return null
  }

  /**
   * 计算二进制签名（mtimeMs + size）。
   * 集成目录被 `engine:deploy:watch` 覆盖后签名必然变化，用于判断是否需要重启引擎。
   */
  protected binarySignature(exePath: string): string | null {
    try {
      const st = fs.statSync(exePath)
      return `${st.mtimeMs}:${st.size}`
    } catch (err) {
      logger.debug(LogCategory.SYSTEM, `[EngineBridge] 读取引擎二进制签名失败: ${exePath}`, err)
      return null
    }
  }

  /**
   * 当前配置是否要求引擎常驻运行（高级AI引擎 = 萤核AI引擎，即 local）
   * 读取失败时保守返回 false，避免误拉起。
   */
  protected async shouldEngineRun(): Promise<boolean> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return false
    }
    try {
      const mode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE') || 'local'
      return mode === 'local'
    } catch (err) {
      logger.debug(
        LogCategory.SYSTEM,
        '[EngineBridge] 读取 AI_SERVICE_MODE 失败，跳过自动拉起:',
        err
      )
      return false
    }
  }

  /**
   * 启动开发态二进制热更新监听。
   *
   * `pnpm engine:deploy:watch` 会在重编译后覆盖集成目录中的 exe（覆盖前先 taskkill 占锁进程），
   * 若 desktop 不做任何处理，用户会一直跑在旧二进制上。这里周期比对签名，
   * 发现变化即回收本服务拉起的旧进程，并在「高级AI引擎 = 萤核AI引擎」时重新拉起新二进制。
   *
   * 生产环境不启动该监听（打包产物不会被就地覆盖）。
   */
  public startDevBinaryWatch(intervalMs: number = DEV_BINARY_WATCH_INTERVAL_MS): void {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return
    }
    if (this.devBinaryWatchTimer || !this.isDevMode()) {
      return
    }
    this.devBinaryWatchTimer = setInterval(() => {
      void this.checkBinaryUpdated()
    }, intervalMs)
    this.devBinaryWatchTimer.unref?.()
    logger.debug(
      LogCategory.SYSTEM,
      `[EngineBridge] 已开启引擎二进制热更新监听（每 ${intervalMs}ms 比对集成目录产物）`
    )
  }

  /** 停止开发态二进制热更新监听 */
  public stopDevBinaryWatch(): void {
    if (this.devBinaryWatchTimer) {
      clearInterval(this.devBinaryWatchTimer)
      this.devBinaryWatchTimer = null
    }
  }

  /**
   * 比对当前二进制签名与本服务拉起时的签名；变化则重启引擎。
   * - 本服务托管过引擎：回收旧进程 → 按当前模式决定是否重新拉起
   * - 从未托管（引擎由外部启动）：不越权结束进程，仅提示需重启后生效
   */
  protected async checkBinaryUpdated(): Promise<void> {
    if (this.isStarting) {
      return
    }
    // 启动冷静期（15秒）：若子进程存在且刚启动不久，给其足够的稳定初始化时间，避免启动期抖动
    if (this.process && this.lastSpawnedAt > 0 && Date.now() - this.lastSpawnedAt < 15_000) {
      return
    }
    const exePath = this.resolveEngineExecutable()
    if (!exePath) {
      return
    }
    const signature = this.binarySignature(exePath)
    if (!signature || signature === this.spawnedBinarySignature) {
      this.pendingUpdateSignature = null
      this.pendingUpdateSince = 0
      return
    }

    // 首次检测到签名变更：进入待定状态，不立即杀死进程
    if (this.pendingUpdateSignature !== signature) {
      this.pendingUpdateSignature = signature
      this.pendingUpdateSince = Date.now()
      return
    }

    // 连续两次检测到相同新签名，且持续稳定至少 3 秒（确保外部文件复制落盘完全完毕）
    if (Date.now() - this.pendingUpdateSince < 3_000) {
      return
    }

    // 分析进行中不得重启：此刻回收进程会让正在分析的文件整批失败，
    // 且会被上层错误处理误判为「引擎异常」再次重启（放大成连环重启）。
    // 保留 pending 状态，等引擎回到 ready 后由 applyStatus 触发补检。
    if (this.lastRawStatus?.status === 'processing') {
      if (!this.deferredBinaryRestart) {
        logger.debug(
          LogCategory.SYSTEM,
          '[EngineBridge] 检测到引擎二进制更新，但引擎正在处理分析请求，推迟到空闲后重启'
        )
      }
      this.deferredBinaryRestart = true
      return
    }

    const previous = this.spawnedBinarySignature
    this.spawnedBinarySignature = signature
    this.pendingUpdateSignature = null
    this.pendingUpdateSince = 0

    if (previous === null) {
      // 本服务未托管过引擎：若当前有外部实例在跑，不越权处理
      if (this.lastRawStatus) {
        logger.warn(
          LogCategory.SYSTEM,
          '[EngineBridge] 检测到引擎二进制已更新，但当前实例非本服务拉起，需重启该实例后新版本才会生效'
        )
      } else if (await this.shouldEngineRun()) {
        logger.info(
          LogCategory.SYSTEM,
          `[EngineBridge] 检测到新部署的引擎二进制（${signature}），主动拉起`
        )
        await this.ensureRunning().catch(() => false)
        this.broadcastStatus()
      }
      return
    }

    logger.info(
      LogCategory.SYSTEM,
      `[EngineBridge] 检测到引擎二进制更新（${previous} → ${signature}），回收旧进程并重新拉起`
    )
    this.killOwnProcess()
    // 先等旧实例（可能绑定在滑动端口上）真正释放端口，再复位到基准端口，
    // 否则新实例会顺延绑定，desktop 将连不上刚拉起的引擎
    await this.waitForPortReleased()
    this.activePort = TIER2_ENGINE_PORT
    this.lastRawStatus = null
    this.lastModelCount = null
    this.lastEmbeddingModelCount = null
    this.modelMissingAt = { language: null, embedding: null }
    this.engineMissingAt = null
    this.hasInstalledEngines = null
    this.lastEngineListInstalledKey = null
    this.engineStateEpoch++
    this.modelCacheEpoch.language++
    this.modelCacheEpoch.embedding++
    this.circuitBreaker.reset()

    if (await this.shouldEngineRun()) {
      const ok = await this.ensureRunning().catch(() => false)
      logger.info(
        LogCategory.SYSTEM,
        `[EngineBridge] 引擎二进制更新后重启${ok ? '成功' : '未就绪（将由 Tier 1 兜底）'}`
      )
    }
    this.broadcastStatus()
  }

  /** 当前生效的引擎端点基址 */
  protected get baseUrl(): string {
    return `http://127.0.0.1:${this.activePort}`
  }

  /** 公开获取当前生效的引擎端点基址（供主进程同级模块调用，避免 any 强转访问 protected 属性） */
  public getBaseUrl(): string {
    return this.baseUrl
  }

  /**
   * 拉取统一引擎运行时指标与显存/Worker快照 (/v1/engine/metrics) (Ticket 3)
   * 归一化为标准 EngineMetricsSnapshot，在超时或瞬态失败时保留上一次有效缓存且不累加探活失败计数
   */
  public async fetchMetrics(): Promise<EngineMetricsSnapshot | null> {
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_METRICS_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS)
      })
      if (!res.ok) {
        return this.latestMetrics
      }
      const rawData = (await res.json()) as any
      const data = normalizeEngineMetricsPayload(rawData)
      if (data) {
        this.latestMetrics = data
        this.latestMetricsUpdatedAt = Date.now()
      }
      return this.latestMetrics
    } catch {
      // 超时或瞬态失败保留上一次有效 metrics，且不累加 probeFailureCount
      return this.latestMetrics
    }
  }

  /**
   * 获取当前引擎能力快照 (严守 AGENTS.md §2.12：五态 starting / ready / processing / error / stopped) (Ticket 3)
   */
  public async getEngineCapability(): Promise<EngineCapability> {
    const raw = this.lastRawStatus
    const metrics = await this.fetchMetrics()

    let state: 'starting' | 'ready' | 'processing' | 'error' | 'stopped' = 'stopped'
    let reasonCode: string | undefined

    if (raw?.status === 'ready') {
      state = 'ready'
      if (metrics?.swapping?.isSwapping) {
        reasonCode = 'engine_swapping'
      }
    } else if (raw?.status === 'processing') {
      state = 'processing'
    } else if (raw?.status === 'starting' || this.isStarting) {
      state = 'starting'
    } else if (raw?.status === 'error') {
      state = 'error'
    } else {
      state = 'stopped'
    }

    return {
      state,
      reasonCode,
      metrics: metrics || undefined,
      supportedChannels: ['chat', 'embeddings']
    }
  }

  /**
   * 探活：向 /api/engine/status 发起一次状态查询
   * 默认每次失败都将计入熔断器（Tier 2 静默熔断）；后台轮询与启动等待可传入 `{ recordFailure: false }` 走裸探活。
   *
   * 基准端口不可达时会扫描 38400~38419，采纳引擎实际绑定的滑动端口，
   * 避免引擎顺延后 desktop 永久显示「未连接」。
   */
  public async healthCheck(options?: {
    recordFailure?: boolean
  }): Promise<Tier2EngineStatus | null> {
    const epoch = this.stopEpoch
    const data = await this.probeStatus(this.activePort, STATUS_TIMEOUT_MS)
    if (epoch !== this.stopEpoch) {
      return null
    }
    if (data) {
      this.circuitBreaker.recordSuccess()
      this.applyStatus(data)
      return data
    }

    // 基准端口不可达：引擎可能因端口占用顺延绑定，扫描区间并采纳实际端口
    if (await this.adoptRunningEnginePort(epoch)) {
      this.circuitBreaker.recordSuccess()
      return this.lastRawStatus
    }
    if (epoch !== this.stopEpoch) {
      return null
    }

    if (options?.recordFailure !== false) {
      this.circuitBreaker.recordFailure()
    }
    return null
  }

  /** 单端口探活（不触碰熔断器与状态缓存，供探活主路径与滑动探测复用） */
  protected async probeStatus(port: number, timeoutMs: number): Promise<Tier2EngineStatus | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${ENGINE_STATUS_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
      })
      if (!res.ok) {
        return null
      }
      const data = (await res.json()) as Tier2EngineStatus
      if (!this.isSameOriginUserDataDir(data?.user_data_dir)) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 探测端口 ${port} 命中跨 Worktree 引擎实例 (user_data_dir=${data?.user_data_dir} !== ${this.userDataPath})，拒绝采纳`
        )
        return null
      }
      return data
    } catch (err) {
      return null
    }
  }
}
