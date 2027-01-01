/**
 * apps/desktop/src/electron/runtime-services/llm/llm-gateway-service.ts
 *
 * 桌面端统一大模型网关门面服务 (LlmGatewayService)
 * 规范依据：
 *   - docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §3.1, §3.2, §4.3, §10 (CONF-04, 06, 07)
 *   - docs/developer/references/public-services-catalog.md
 */

import { app, BrowserWindow } from 'electron'
import * as path from 'node:path'
import * as fs from 'node:fs'
import {
  logger,
  LogCategory,
  GenerativeEngineMode,
  GenerativeEngineSnapshot,
  GenerativeEngineInstallationState,
  GenerativeEngineRuntimeState,
  resolveEffectiveMode,
  ResourceLocator,
  PluginPathResolver,
  BUILTIN_PLUGIN_CATALOG_META,
  sanitizeUnicodeContent
} from '@firefly/shared'
import type { TaskSpec, FinishReason } from './task-specs/types'
import {
  emitRuntimeContextChange,
  subscribeRuntimeContextChange
} from '../system/workspace-runtime-context-bus'
import {
  broadcastToRenderers,
  createBroadcastCoalescer,
  type BroadcastCoalescer
} from '@pro/perf/broadcast'
import type { EngineBridgeSnapshot } from '../engine-bridge/engine-bridge-service/types'
import {
  shortNameTaskSpec,
  type ShortNameInput,
  type ShortNameOutput,
  tagTaskSpec,
  type TagTaskInput,
  type TagTaskOutput,
  qualityScoreTaskSpec,
  type QualityScoreInput,
  type QualityScoreOutput,
  directoryPlanTaskSpec,
  type DirectoryPlanInput,
  type DirectoryPlanOutput
} from './task-specs'
import { OmniService } from '../system/omni-service'
import { resourceArbiter } from '../resource-arbiter'
import { modularResourceService } from '../system/modular-resource-service'
import { EngineBridgeService, engineBridgeService } from '../engine-bridge/engine-bridge-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'

/**
 * 网关快照变更推送通道（TM-W2 / J-02）：
 * 主进程在全部状态变更写出口经 150ms 合帧后向所有渲染窗口推送最新
 * `GenerativeEngineSnapshot`，渲染层据此废除 3s/5s 周期轮询。
 */
export const LLM_GATEWAY_SNAPSHOT_CHANNEL = 'llm-gateway/snapshot-changed'

export type GatewayErrorCode =
  | 'MODE_DISABLED'
  | 'ENGINE_NOT_READY'
  | 'ENGINE_SWITCHED'
  | 'ENGINE_CRASHED'
  | 'QUEUE_FULL'
  | 'BUSY'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'CONTEXT_OVERFLOW'
  | 'LOW_MEMORY'
  | 'UNAUTHORIZED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UPSTREAM_4XX'
  | 'UPSTREAM_5XX'
  | 'SCHEMA_MISMATCH'
  | 'UNSAFE_OUTPUT'
  | 'TASK_NOT_SUPPORTED'
  | 'ASSET_INCOMPATIBLE'
  | 'CRASH_LOOP'
  | 'UNSUPPORTED_PARAMETER'
  | 'UNSUPPORTED_CAPABILITY'

export class LlmGatewayError extends Error {
  constructor(
    public readonly code: GatewayErrorCode,
    message: string,
    public readonly retryable: boolean = false
  ) {
    super(`[LlmGateway] ${code}: ${message}`)
    this.name = 'LlmGatewayError'
  }
}

/**
 * 底座独立并发排队调度车道 (BackendLaneQueue)
 * 严格按照 Spec §3.2 限制 CPU 底座并发深度 1、队列上限 8
 */
export class BackendLaneQueue {
  private activeCount = 0
  private queue: Array<() => void> = []

  constructor(
    public readonly maxConcurrency: number,
    public readonly queueLimit: number
  ) {}

  public get pendingCount(): number {
    return this.queue.length
  }

  public get activeRunningCount(): number {
    return this.activeCount
  }

  public enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.queue.length >= this.queueLimit) {
      throw new LlmGatewayError(
        'QUEUE_FULL',
        `底座并发队列已满 (当前排队: ${this.queue.length}, 上限: ${this.queueLimit})`
      )
    }

    return new Promise<T>((resolve, reject) => {
      const run = async () => {
        this.activeCount++
        try {
          const res = await task()
          resolve(res)
        } catch (err) {
          reject(err)
        } finally {
          this.activeCount--
          this.processNext()
        }
      }

      if (this.activeCount < this.maxConcurrency) {
        run()
      } else {
        this.queue.push(run)
      }
    })
  }

  private processNext(): void {
    if (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()
      if (next) next()
    }
  }
}

export interface ChatOptions {
  signal?: AbortSignal
  timeoutMs?: number
  temperature?: number
  maxTokens?: number
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatCompletionOptions {
  taskId: 'short-name' | 'tag' | 'quality-score' | 'directory-plan'
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  queueTimeoutMs?: number
  runTimeoutMs?: number
  signal?: AbortSignal
  responseFormat?: 'text' | 'json'
  taskIdTrace?: string
}

export interface ChatCompletionResult {
  content: string
  model: string
  finishReason: FinishReason
  servedBy: 'cpu' | 'local' | 'cloud'
  usage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  degraded?: boolean
}

export interface TokenizeResult {
  tokens: number[][]
  counts: number[]
}

export interface ILlmGatewayService {
  chat<I, O>(taskSpec: TaskSpec<I, O>, input: I, options?: ChatOptions): Promise<O>
  suggestShortName(input: ShortNameInput, options?: ChatOptions): Promise<ShortNameOutput>
  extractControlledTags(input: TagTaskInput, options?: ChatOptions): Promise<TagTaskOutput>
  evaluateQualityScore(input: QualityScoreInput, options?: ChatOptions): Promise<QualityScoreOutput>
  planDirectory(input: DirectoryPlanInput, options?: ChatOptions): Promise<DirectoryPlanOutput>
  chatCompletion(options: ChatCompletionOptions): Promise<ChatCompletionResult>
  tokenize(texts: string[]): Promise<TokenizeResult>
  getSnapshot(): GenerativeEngineSnapshot
  setDesiredMode(mode: GenerativeEngineMode): Promise<void>
  preheat(options?: { wait?: boolean }): Promise<void>
  drain(waitDrainMs?: number): Promise<void>
}

export class LlmGatewayService implements ILlmGatewayService {
  private static instance: LlmGatewayService | null = null

  private desiredMode: GenerativeEngineMode = 'local'
  private routeEpoch: number = 1
  private cpuLastError: string | null = null
  private cpuCrashCount: number = 0
  private cpuRuntimeState: 'ready' | 'loading' | 'stopped' | 'failed' = 'stopped'

  // CPU 底座并发深度 1，队列上限 8；本地底座并发深度 2，队列上限 16
  private cpuLane = new BackendLaneQueue(1, 8)
  private localLane = new BackendLaneQueue(2, 16)

  public installationOverride?: Partial<GenerativeEngineInstallationState> | null
  public runtimeOverride?: Partial<GenerativeEngineRuntimeState> | null

  // CPU 引擎安装探测缓存与防刷屏状态记录
  private cachedCpuInstallState: {
    state: 'installed' | 'not_installed' | 'corrupt'
    expireAt: number
  } | null = null
  // 本地引擎（llama.cpp 随包二进制）进程生命周期内探测缓存
  private cachedLocalInstallState: 'installed' | 'not_installed' | 'corrupt' | null = null
  private lastReportedCpuState: string | null = null
  private readonly CPU_PROBE_CACHE_TTL_MS = 15_000

  public invalidateCpuProbeCache(): void {
    this.cachedCpuInstallState = null
    // 安装探测缓存失效意味着下一次快照可能给出不同安装态，立即推送对齐渲染层
    this.notifySnapshotChanged('cpu_probe_cache_invalidated')
  }

  public invalidateLocalProbeCache(): void {
    this.cachedLocalInstallState = null
  }

  // ------------------------------------------------------------------
  // 状态推送（TM-W2 / J-02）：全变更点事件驱动，空闲 0 定时器唤醒
  // ------------------------------------------------------------------

  /** 快照合帧广播器（惰性创建；150ms leading+trailing 合帧防风暴） */
  private snapshotCoalescer: BroadcastCoalescer | null = null
  /** 上一次推送的快照签名：状态未实质变化时跳过推送（消除每次推理成功后的冗余广播） */
  private lastPushedSignature: string | null = null
  /** 引擎桥接订阅是否已接线（构造期一次性） */
  private statusPushWired = false
  private engineBridgeStatusWired = false
  /** 最近一次映射出的本地底座运行态（仅真实跃迁时递增 contextEpoch） */
  private lastLocalRuntime: GenerativeEngineRuntimeState['local'] | null = null
  /** 最近一次观测到的引擎桥接 setupState（用于模型/后端安装态跃迁时实时刷新 WorkspaceRuntimeContext） */
  private lastLocalSetupState: EngineBridgeSnapshot['setupState'] | null = null

  /**
   * 接线引擎桥接状态推送（支持 TDZ 兜底延迟到微任务补接，避免循环依赖导致永久失联）
   */
  private wireEngineBridgeStatusPush(allowDefer: boolean): void {
    if (this.engineBridgeStatusWired) return
    try {
      engineBridgeService.subscribe(snapshot => {
        const mapped = this.mapBridgeSnapshotToLocalRuntime(snapshot)
        const nextSetupState = snapshot.setupState ?? null
        const runtimeChanged = mapped !== this.lastLocalRuntime
        const setupChanged = nextSetupState !== this.lastLocalSetupState
        if (runtimeChanged || setupChanged) {
          this.lastLocalRuntime = mapped
          this.lastLocalSetupState = nextSetupState
          this.notifySnapshotChanged(
            setupChanged ? 'engine_bridge_setup_changed' : 'engine_bridge_status_changed'
          )
          emitRuntimeContextChange(
            setupChanged ? 'generative_engine_setup_changed' : 'generative_engine_runtime_changed'
          )
        }
      })
      this.engineBridgeStatusWired = true
    } catch (err) {
      if (allowDefer && err instanceof ReferenceError) {
        queueMicrotask(() => this.wireEngineBridgeStatusPush(false))
        return
      }
      logger.warn(LogCategory.SYSTEM, '[LlmGateway] 订阅引擎桥接状态推送失败:', err)
    }
  }

  /**
   * 接线状态推送源（构造期调用一次）：
   * 1. 订阅引擎桥接快照广播：本地底座真实运行态或 setupState 跃迁时推送网关快照，
   *    并 emit 运行时上下文变更（供 WorkspaceRuntimeContextService 重算生效模式）；
   * 2. 订阅运行时上下文总线的模块态变更（module_*）：CPU 安装探测缓存失效并推送。
   */
  private wireStatusPush(): void {
    if (this.statusPushWired) return
    this.statusPushWired = true
    this.wireEngineBridgeStatusPush(true)
    subscribeRuntimeContextChange(reason => {
      if (reason.startsWith('module_')) {
        this.invalidateCpuProbeCache()
      }
    })
  }

  /**
   * 引擎桥接快照 → 本地底座运行态映射（系统红线：严格区分宿主 HTTP 200 与真实状态）。
   * `connected` 仅代表宿主进程 HTTP 可响应；推理服务是否可用必须以 `raw.status` 为准：
   * 宿主重启后 HTTP 立刻 200 但服务仍是 stopped（2026-10-30 事故形态），
   * 此时必须映射为 'stopped'，绝不允许伪装成可用。
   */
  private mapBridgeSnapshotToLocalRuntime(
    snapshot: Pick<EngineBridgeSnapshot, 'connected' | 'raw'>
  ): GenerativeEngineRuntimeState['local'] {
    if (!snapshot.connected) return 'stopped'
    const status = snapshot.raw?.status
    if (status === 'ready' || status === 'processing') return 'ready'
    if (status === 'starting') return 'loading'
    if (status === 'error') return 'failed'
    // stopped / stopping / 未知上报：一律按不可用处理（fail-closed）
    return 'stopped'
  }

  /**
   * 状态变更写出口统一推送：快照签名去重后经合帧器广播给全部渲染窗口。
   * 仅在真实变更点调用（模式切换 / 预热 / 排空 / 推理成败 / 桥接跃迁 / 模块态变更），
   * 无任何周期定时器，引擎静止空闲时 0 唤醒。
   */
  private notifySnapshotChanged(reason: string): void {
    try {
      const snap = this.getSnapshot()
      const signature = JSON.stringify([
        snap.desiredMode,
        snap.effectiveMode,
        snap.unavailableReason ?? null,
        snap.installation,
        snap.runtime,
        snap.cpuCrashCount,
        snap.routeEpoch,
        snap.cpuLastError ?? null
      ])
      if (signature === this.lastPushedSignature) return
      this.lastPushedSignature = signature
      if (!this.snapshotCoalescer) {
        this.snapshotCoalescer = createBroadcastCoalescer({
          logger: {
            warn: (message, error) => logger.warn(LogCategory.SYSTEM, message, error)
          },
          send: (channel, payload) => {
            if (typeof BrowserWindow?.getAllWindows !== 'function') return
            broadcastToRenderers(BrowserWindow.getAllWindows(), channel, payload)
          }
        })
      }
      this.snapshotCoalescer.schedule(
        { kind: 'llm-gateway-snapshot' },
        LLM_GATEWAY_SNAPSHOT_CHANNEL,
        () => this.getSnapshot()
      )
      logger.debug(LogCategory.SYSTEM, `[LlmGateway] 状态推送: ${reason}`)
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGateway] 状态推送失败:', err)
    }
  }

  /**
   * 测试接缝：注入模块化资源服务（用于在测试中绑定内存库，
   * 避免生产代码 CJS require 与 ESM 单例不一致导致的探测失真）。
   */
  private modularResourceResolver: () => any = () => {
    return modularResourceService
  }

  public setModularResourceResolverForTesting(resolver: (() => any) | null): void {
    this.modularResourceResolver = resolver ?? (() => modularResourceService)
    this.cachedCpuInstallState = null
    this.lastReportedCpuState = null
  }

  /**
   * 测试接缝：注入 OmniService 单例解析器（允许单测注入 mock）
   */
  private omniServiceResolver: () => OmniService = () => {
    return OmniService.getInstance()
  }

  public setOmniServiceResolverForTesting(resolver: (() => OmniService) | null): void {
    this.omniServiceResolver = resolver ?? (() => OmniService.getInstance())
  }

  private constructor() {
    this.initModeFromConfig()
    this.loadCrashState()
    this.wireStatusPush()
  }

  public static getInstance(): LlmGatewayService {
    if (!LlmGatewayService.instance) {
      LlmGatewayService.instance = new LlmGatewayService()
    }
    return LlmGatewayService.instance
  }

  /**
   * 崩溃计数持久化路径：{userData}/run/cpu-session.state
   */
  private getCrashStateFilePath(): string {
    try {
      const base = app?.getPath ? app.getPath('userData') : process.cwd()
      return path.join(base, 'run', 'cpu-session.state')
    } catch {
      return path.join(process.cwd(), 'run', 'cpu-session.state')
    }
  }

  /**
   * 从持久化文件恢复 crashCount 与熔断状态
   */
  private loadCrashState(): void {
    try {
      const p = this.getCrashStateFilePath()
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'))
        if (typeof data.crashCount === 'number') {
          this.cpuCrashCount = data.crashCount
          if (this.cpuCrashCount >= 2) {
            this.cpuLastError = 'CRASH_LOOP'
            this.cpuRuntimeState = 'failed'
          }
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 加载 crashState 异常:', err)
    }
  }

  /**
   * 将熔断状态落盘保存
   */
  private saveCrashState(): void {
    try {
      const p = this.getCrashStateFilePath()
      const dir = path.dirname(p)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        p,
        JSON.stringify({
          crashCount: this.cpuCrashCount,
          lastError: this.cpuLastError,
          updatedAt: Date.now()
        }),
        'utf8'
      )
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 保存 crashState 失败:', err)
    }
  }

  /**
   * 初始化读取持久化配置模式
   */
  private initModeFromConfig(): void {
    try {
      const orchestrator = ConfigOrchestrator?.getInstance?.()
      const savedMode = (orchestrator?.getValue?.('AI_SERVICE_MODE') ||
        orchestrator?.getValue?.('AI_SERVICE_LAST_ENABLED_MODE')) as string | undefined
      if (savedMode && ['local', 'cpu', 'cloud', 'disabled'].includes(savedMode)) {
        this.desiredMode = savedMode as GenerativeEngineMode
      }
      orchestrator?.onConfigChange?.((changes: Record<string, any>) => {
        if ('AI_SERVICE_MODE' in changes) {
          const newMode = changes['AI_SERVICE_MODE']
          if (newMode && ['local', 'cpu', 'cloud', 'disabled'].includes(newMode)) {
            if (this.desiredMode !== newMode) {
              this.desiredMode = newMode as GenerativeEngineMode
              this.routeEpoch++
              this.notifySnapshotChanged('desired_mode_config_changed')
            }
          }
        }
      })
    } catch {
      // 容灾忽略（单测或无配置环境）
    }
  }

  /**
   * 真实探测 CPU 底座模型资产安装状态
   */
  /**
   * 单轨权威探测本地 CPU 极速推理引擎安装状态 (§3.2 SSOT)
   * 安装态口径与插件中心对齐：ai_engine_cpu 槽位模块的 active（已启用）与
   * installed_inactive（已下载权重、待启用）均视为 installed；
   * 再校验域 B _shared/pocket-cpu (.ready.json + >=10MB) 决定 installed / corrupt；
   * 严禁扫描只读安装目录 extraResources 或非受控旧目录。
   *
   * 优化说明：引入 15s 短缓存与状态变更差量日志，消除高频快照拉取引发的同步 I/O 与日志刷屏。
   */
  private probeCpuInstallation(forceRefresh = false): 'installed' | 'not_installed' | 'corrupt' {
    if (this.installationOverride?.cpu) {
      return this.installationOverride.cpu
    }

    const now = Date.now()
    if (!forceRefresh && this.cachedCpuInstallState && now < this.cachedCpuInstallState.expireAt) {
      return this.cachedCpuInstallState.state
    }

    try {
      const modularResourceService = this.modularResourceResolver?.()
      // 已安装 = 权重已就位可启用。installed_inactive 表示权重已下载完整、
      // 仅未设为激活态，不应被误判为「未安装」（与插件中心口径一致）。
      // 按 ai_engine_cpu 槽位聚合判定，不绑定单一模块 id，对未来 CPU 引擎成员更稳健。
      const dao = modularResourceService?.getDao?.()
      const allRows = dao?.modules?.listAllSync?.() ?? []
      const cpuModules = allRows.filter(
        (m: { capability_slot?: string; install_state?: string }) =>
          m.capability_slot === 'ai_engine_cpu'
      )
      const cpuStates = cpuModules
        .map((m: { id: string; install_state?: string }) => `${m.id}=${m.install_state}`)
        .join(',')
      const cpuInstalledState = cpuModules.some(
        (m: { capability_slot?: string; install_state?: string }) =>
          m.install_state === 'active' || m.install_state === 'installed_inactive'
      )

      let result: 'installed' | 'not_installed' | 'corrupt' = 'not_installed'
      let readyDir: string | null = null

      if (!cpuInstalledState) {
        result = 'not_installed'
      } else {
        const meta = BUILTIN_PLUGIN_CATALOG_META['pocket-cpu-int8-onnx']
        const pluginsRoot = modularResourceService?.getPluginsRootDir?.()
        if (!pluginsRoot) {
          result = 'corrupt'
        } else {
          readyDir = PluginPathResolver.getReadySharedResourceDirForRoot(
            pluginsRoot,
            meta.sharedSubDir,
            {
              requiredFileGroups: meta.requiredFileGroups,
              minPrimaryFileBytes: meta.minPrimaryFileBytes,
              requireReadyMarker: true
            }
          )
          result = readyDir ? 'installed' : 'corrupt'
        }
      }

      // 仅在状态改变时记录日志，杜绝每 3 秒高频日志刷屏
      const stateKey = `${result}:${cpuStates}`
      if (this.lastReportedCpuState !== stateKey) {
        this.lastReportedCpuState = stateKey
        logger.info(
          LogCategory.SYSTEM,
          `[LlmGateway] CPU安装探测状态: ${result} (槽位: [${cpuStates || '空'}], 资产: ${readyDir ? 'ready' : 'missing'})`
        )
      }

      this.cachedCpuInstallState = {
        state: result,
        expireAt: now + this.CPU_PROBE_CACHE_TTL_MS
      }
      return result
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 探测 CPU 引擎安装资产异常:', err)
      return 'not_installed'
    }
  }

  /**
   * 真实探测本地高级引擎资产安装状态（进程生命周期内缓存，避免重复落盘）
   */
  private probeLocalInstallation(): 'installed' | 'not_installed' | 'corrupt' {
    if (this.installationOverride?.local) {
      return this.installationOverride.local
    }
    // 单一事实源：实时消费引擎桥接派生的 setupState（不写入进程级静态缓存，确保模型/后端安装态跃迁即时生效）
    try {
      const setupState = engineBridgeService?.getSnapshot?.()?.setupState
      if (
        setupState === 'needs_binary' ||
        setupState === 'needs_backend' ||
        setupState === 'needs_model'
      ) {
        return 'not_installed'
      }
    } catch {
      // 桥接未就绪或单测环境异常时回退可执行文件探测
    }
    if (this.cachedLocalInstallState !== null) {
      return this.cachedLocalInstallState
    }

    try {
      // 萤核AI引擎为系统内置捆绑组件（PRD-0044 Invariant），探查实际引擎可执行文件
      const exe = EngineBridgeService?.getInstance?.()?.resolveEngineExecutable?.()
      if (exe && fs.existsSync(exe)) {
        this.cachedLocalInstallState = 'installed'
        return 'installed'
      }

      // 生产环境打包后恒为内置已安装
      if (process.env.NODE_ENV === 'production' || app?.isPackaged) {
        this.cachedLocalInstallState = 'installed'
        return 'installed'
      }

      const candidates = [
        path.join(ResourceLocator.getBaseResourceDir(), 'bin', 'llama.cpp'),
        path.join(process.cwd(), 'apps/desktop/build/extraResources/bin/llama.cpp'),
        path.join(process.cwd(), 'build/extraResources/bin/llama.cpp')
      ]
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          this.cachedLocalInstallState = 'installed'
          return 'installed'
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 探测本地高级引擎安装资产异常:', err)
    }

    // 萤核AI引擎随客户端捆绑交付，默认作为内置已安装
    this.cachedLocalInstallState = 'installed'
    return 'installed'
  }

  /**
   * 探测云端底座凭据配置状态
   */
  private probeCloudInstallation(): 'ready' | 'missing_api_key' {
    if (this.installationOverride?.cloud) {
      return this.installationOverride.cloud
    }

    try {
      if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) {
        return 'ready'
      }
    } catch {}

    return 'missing_api_key'
  }

  /**
   * 探测本地高级引擎运行时状态。
   * 以引擎桥接的真实状态快照为权威源（raw.status），严禁把「宿主 HTTP 探活 200」
   * 当作推理服务可用；桥接不可读时显式 warn 并按 stopped 处理（fail-closed）。
   */
  private probeLocalRuntime(): 'ready' | 'loading' | 'stopped' | 'failed' {
    if (this.runtimeOverride?.local) {
      return this.runtimeOverride.local
    }
    try {
      return this.mapBridgeSnapshotToLocalRuntime(engineBridgeService.getSnapshot())
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGateway] 读取引擎桥接真实运行态失败:', err)
      return 'stopped'
    }
  }

  /**
   * 获取动态 Omni 基础端点 (优先直连单例，备份跨进程端口文件)
   */
  public getOmniBaseUrl(): string {
    try {
      const omni = OmniService.getInstance()
      const url = omni.getBaseUrl()
      if (url && url.startsWith('http')) {
        return url.replace(/\/$/, '')
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 获取 OmniService baseUrl 失败:', err)
    }

    // 跨进程 run 目录端口文件发现兜底
    try {
      const runFile = path.join(app.getPath('userData'), 'run', 'firefly-omni.json')
      if (fs.existsSync(runFile)) {
        const data = JSON.parse(fs.readFileSync(runFile, 'utf8'))
        if (data.port) {
          return `http://127.0.0.1:${data.port}`
        }
      }
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[LlmGatewayService] 读取 firefly-omni.json 失败:', err)
    }

    return 'http://127.0.0.1:38200'
  }

  /**
   * 获取当前生成式引擎状态快照 (真实探针驱动，零虚假硬编码)
   */
  public getSnapshot(): GenerativeEngineSnapshot {
    // 始终以 ConfigOrchestrator 为单一事实源同步 desiredMode（避免运行时动态切配置后失步）
    const orchestratorMode = ConfigOrchestrator?.getInstance?.()?.getValue?.('AI_SERVICE_MODE') as
      | GenerativeEngineMode
      | undefined
    if (orchestratorMode && ['local', 'cpu', 'cloud', 'disabled'].includes(orchestratorMode)) {
      this.desiredMode = orchestratorMode
    }

    const rawSnapshot: GenerativeEngineSnapshot = {
      desiredMode: this.desiredMode,
      effectiveMode: 'disabled',
      installation: {
        local: this.probeLocalInstallation(),
        cpu: this.probeCpuInstallation(),
        cloud: this.probeCloudInstallation()
      },
      runtime: {
        local: this.probeLocalRuntime(),
        cpu: this.runtimeOverride?.cpu ?? this.cpuRuntimeState,
        cloud: this.runtimeOverride?.cloud ?? 'ready'
      },
      cpuLastError: this.cpuLastError,
      cpuCrashCount: this.cpuCrashCount,
      routeEpoch: this.routeEpoch
    }

    const { effectiveMode, unavailableReason } = resolveEffectiveMode(rawSnapshot)
    rawSnapshot.effectiveMode = effectiveMode
    rawSnapshot.unavailableReason = unavailableReason

    return rawSnapshot
  }

  /**
   * 变更期望底座模式 (Zero-Barrier 秒级平滑切换)
   */
  public async setDesiredMode(mode: GenerativeEngineMode): Promise<void> {
    this.cachedCpuInstallState = null
    if (this.desiredMode === mode) return

    const prevMode = this.desiredMode
    this.desiredMode = mode
    this.routeEpoch++
    // 引擎底座切换是 contextEpoch 的权威触发源，渲染侧据此实时反映有效模式
    emitRuntimeContextChange('generative_engine_mode_changed')

    logger.info(
      LogCategory.AI_SERVICE,
      `[LlmGateway] 底座切换: ${prevMode} -> ${mode} (routeEpoch=${this.routeEpoch})`
    )

    // 持久化记录前序生效模式供仪表盘与向导回溯
    try {
      const orchestrator = ConfigOrchestrator?.getInstance?.()
      if (mode !== 'disabled' && orchestrator) {
        if (typeof orchestrator.updateValues === 'function') {
          await orchestrator.updateValues({
            AI_SERVICE_MODE: mode,
            AI_SERVICE_LAST_ENABLED_MODE: mode
          })
        } else if (typeof orchestrator.setValue === 'function') {
          orchestrator.setValue('AI_SERVICE_MODE', mode)
          orchestrator.setValue('AI_SERVICE_LAST_ENABLED_MODE', mode)
        }
      }
    } catch {}

    // 推送必须在配置持久化之后：getSnapshot 以 ConfigOrchestrator 为 desiredMode
    // 单一事实源，提前推送会读到旧配置并回退desiredMode、诱发配置监听器重复递增 routeEpoch
    this.notifySnapshotChanged('desired_mode_changed')

    // 状态双向对齐与引擎互斥逻辑 (TASK-04 / 插件中心与全局设置双向互斥对齐)
    if (mode === 'cpu') {
      try {
        const modularService = this.modularResourceResolver?.() ?? modularResourceService
        const dao = modularService?.getDao?.()
        const cpuMod = dao?.modules?.findByIdSync?.('pocket-cpu-int8-onnx')
        const isPhysicallyInstalled = this.probeCpuInstallation() === 'installed'
        if (isPhysicallyInstalled && (!cpuMod || cpuMod.install_state !== 'active')) {
          await modularService?.updateModuleState?.('pocket-cpu-int8-onnx', { active: true })
        } else if (
          cpuMod &&
          (cpuMod.install_state === 'installed_inactive' || cpuMod.install_state === 'active')
        ) {
          if (cpuMod.install_state !== 'active') {
            await modularService?.updateModuleState?.('pocket-cpu-int8-onnx', { active: true })
          }
        }
      } catch (err) {
        logger.warn(LogCategory.AI_SERVICE, '[LlmGateway] 激活 CPU 引擎插件状态异常:', err)
      }
      try {
        await engineBridgeService.shutdown()
      } catch (err) {
        logger.warn(LogCategory.AI_SERVICE, '[LlmGateway] 切换至 CPU 模式关停萤核引擎异常:', err)
      }
    } else if (mode === 'local') {
      try {
        const modularService = this.modularResourceResolver?.() ?? modularResourceService
        const dao = modularService?.getDao?.()
        const cpuMod = dao?.modules?.findByIdSync?.('pocket-cpu-int8-onnx')
        if (cpuMod && cpuMod.install_state === 'active') {
          await modularService.updateModuleState('pocket-cpu-int8-onnx', { active: false })
        }
      } catch (err) {
        logger.warn(LogCategory.AI_SERVICE, '[LlmGateway] 停用 CPU 引擎插件异常:', err)
      }
      try {
        await this.drain()
      } catch (err) {
        logger.warn(LogCategory.AI_SERVICE, '[LlmGateway] 排空 CPU 会话异常:', err)
      }
    } else if (mode === 'cloud' || mode === 'disabled') {
      try {
        const modularService = this.modularResourceResolver?.() ?? modularResourceService
        const dao = modularService?.getDao?.()
        const cpuMod = dao?.modules?.findByIdSync?.('pocket-cpu-int8-onnx')
        if (cpuMod && cpuMod.install_state === 'active') {
          await modularService.updateModuleState('pocket-cpu-int8-onnx', { active: false })
        }
      } catch {}
      try {
        await engineBridgeService.shutdown()
      } catch {}
    }
    // 互斥对齐（插件启停 / 引擎关停 / 排空）完成后安装态与运行态可能已变化，再推送一次终态
    this.notifySnapshotChanged('desired_mode_alignment_settled')
  }

  /**
   * 显式预热底座模型 (可解开 CRASH_LOOP 熔断)。
   * 预热终态（成功 / 失败 / 跳过）统一经推送通道对齐渲染层，无需前端轮询等待。
   */
  public async preheat(options?: { wait?: boolean }): Promise<void> {
    try {
      await this.preheatInternal(options)
    } finally {
      this.notifySnapshotChanged('cpu_preheat_settled')
    }
  }

  private async preheatInternal(options?: { wait?: boolean }): Promise<void> {
    const configMode = ConfigOrchestrator?.getInstance?.()?.getValue?.('AI_SERVICE_MODE') as
      | GenerativeEngineMode
      | undefined
    if (configMode && ['local', 'cpu', 'cloud', 'disabled'].includes(configMode)) {
      this.desiredMode = configMode
    }

    const snapshot = this.getSnapshot()
    // 只要期望模式或生效模式是 cpu，就应当推进预热
    if (snapshot.effectiveMode !== 'cpu' && snapshot.desiredMode !== 'cpu') {
      const reason = snapshot.unavailableReason || `desiredMode=${snapshot.desiredMode}`
      this.cpuLastError = `预热被跳过: 模式不可用 (${reason})`
      logger.warn(
        LogCategory.AI_SERVICE,
        `[LlmGateway] 预热被跳过: effectiveMode=${snapshot.effectiveMode}, reason=${reason}`
      )
      return
    }

    // 检查安装资产状态
    if (snapshot.installation.cpu === 'not_installed' || snapshot.installation.cpu === 'corrupt') {
      const msg = snapshot.installation.cpu === 'not_installed' ? '模型资产未安装' : '模型资产损坏'
      this.cpuRuntimeState = 'failed'
      this.cpuLastError = msg
      logger.warn(LogCategory.AI_SERVICE, `[LlmGateway] 预热失败: ${msg}`)
      return
    }

    this.cpuRuntimeState = 'loading'
    this.notifySnapshotChanged('cpu_preheat_loading')

    // 自动拉起底座微服务 (firefly-omni)，消除因微服务未启动导致的 fetch failed
    try {
      const omniService = this.omniServiceResolver()
      const omniReady = await omniService.ensureRunning()
      if (!omniReady) {
        this.cpuRuntimeState = 'failed'
        this.cpuLastError = '底座引擎服务启动失败'
        logger.error(LogCategory.AI_SERVICE, '[LlmGateway] 预热失败: 无法拉起 Omni 基础服务')
        return
      }
    } catch (err: any) {
      this.cpuRuntimeState = 'failed'
      this.cpuLastError = `底座引擎服务启动异常: ${err?.message || err}`
      logger.error(LogCategory.AI_SERVICE, '[LlmGateway] 预热异常: 拉起 Omni 服务失败', err)
      return
    }

    const baseUrl = this.getOmniBaseUrl()
    const wait = options?.wait ?? true

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      let token = this.omniServiceResolver().getOmniToken()
      if (!token) {
        try {
          const runFile = path.join(app.getPath('userData'), 'run', 'omni.token')
          if (fs.existsSync(runFile)) {
            const tokenData = JSON.parse(fs.readFileSync(runFile, 'utf8'))
            if (tokenData?.token) token = tokenData.token
          }
        } catch {}
      }
      if (token) {
        headers['Authorization'] = `Bearer ${token}`
      }

      // 瞬态网络重试（最多 3 次，间隔 500ms），防止微服务刚就绪时的连接握手边缘
      let lastErr: any = null
      let res: Response | null = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          res = await fetch(`${baseUrl}/v1/engines/cpu/session`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ wait, reset_crash_count: true })
          })
          if (res) break
        } catch (fetchErr: any) {
          lastErr = fetchErr
          logger.warn(
            LogCategory.AI_SERVICE,
            `[LlmGateway] 预热网络请求异常 (尝试 ${attempt + 1}/3): ${fetchErr?.message}`
          )
          if (attempt < 2) {
            await new Promise(r => setTimeout(r, 500))
          }
        }
      }

      if (!res) {
        throw lastErr || new Error('网络连接异常')
      }

      if (res.ok) {
        // 预热成功主动清零 crash 计数与熔断状态
        this.cpuCrashCount = 0
        this.cpuLastError = null
        this.cpuRuntimeState = 'ready'
        this.saveCrashState()
        logger.info(LogCategory.AI_SERVICE, '[LlmGateway] 轻量CPU引擎预热成功，状态已就绪')
      } else {
        const errorText = await res.text().catch(() => '')
        this.cpuRuntimeState = 'failed'
        this.cpuLastError = `HTTP ${res.status}${errorText ? `: ${errorText}` : ''}`
        logger.error(LogCategory.AI_SERVICE, `[LlmGateway] 预热请求返回错误: ${this.cpuLastError}`)
      }
    } catch (err: any) {
      this.cpuRuntimeState = 'failed'
      this.cpuLastError = err?.message || '网络连接异常'
      logger.warn(LogCategory.AI_SERVICE, `[LlmGateway] 预热请求异常: ${this.cpuLastError}`)
    }
  }

  /**
   * 销毁或排空活跃请求 (CONF-05 / 优雅退出)
   */
  public async drain(waitDrainMs: number = 2000): Promise<void> {
    const baseUrl = this.getOmniBaseUrl()
    try {
      await fetch(`${baseUrl}/v1/engines/cpu/session?wait_drain_ms=${waitDrainMs}`, {
        method: 'DELETE'
      })
      this.cpuRuntimeState = 'stopped'
      this.notifySnapshotChanged('cpu_drained')
    } catch {}
  }

  /**
   * 统一分词端点
   */
  public async tokenize(texts: string[]): Promise<TokenizeResult> {
    const baseUrl = this.getOmniBaseUrl()
    const res = await fetch(`${baseUrl}/v1/tokenize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts })
    })

    if (!res.ok) {
      throw new LlmGatewayError(
        'UPSTREAM_5XX',
        `分词请求失败 (status=${res.status}): ${await res.text()}`
      )
    }

    return (await res.json()) as TokenizeResult
  }

  /**
   * 核心统一提示词推理执行方法
   */
  public async chat<I, O>(taskSpec: TaskSpec<I, O>, input: I, options?: ChatOptions): Promise<O> {
    const snapshot = this.getSnapshot()
    const mode = snapshot.effectiveMode

    if (mode === 'disabled') {
      const reason = snapshot.unavailableReason || 'MODE_DISABLED'
      const code: GatewayErrorCode =
        reason === 'CRASH_LOOP'
          ? 'CRASH_LOOP'
          : reason === 'NOT_INSTALLED' || reason === 'CORRUPT'
            ? 'ASSET_INCOMPATIBLE'
            : 'MODE_DISABLED'
      throw new LlmGatewayError(code, `生成式 AI 能力当前不可用: ${reason}`)
    }

    // 底座白名单门禁拦截 (如 directory-plan 严禁在 cpu 底座运行)
    if (!taskSpec.allowedModes.includes(mode)) {
      throw new LlmGatewayError(
        'TASK_NOT_SUPPORTED',
        `任务 [${taskSpec.taskId}] 不支持在 [${mode}] 底座运行 (仅允许: ${taskSpec.allowedModes.join(', ')})`
      )
    }

    // 超时与中断信号绑定 (M-5 / S-3)
    const timeoutMs = options?.timeoutMs ?? 120000
    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timeoutController.abort(new LlmGatewayError('TIMEOUT', `推理执行超时 (${timeoutMs}ms)`))
    }, timeoutMs)

    let combinedSignal: AbortSignal
    if (options?.signal) {
      const userSignal = options.signal
      if (typeof AbortSignal !== 'undefined' && 'any' in AbortSignal) {
        combinedSignal = (AbortSignal as any).any([userSignal, timeoutController.signal])
      } else {
        const combinedController = new AbortController()
        userSignal.addEventListener('abort', () => combinedController.abort(userSignal.reason), {
          once: true
        })
        timeoutController.signal.addEventListener(
          'abort',
          () => combinedController.abort(timeoutController.signal.reason),
          { once: true }
        )
        combinedSignal = combinedController.signal
      }
    } else {
      combinedSignal = timeoutController.signal
    }

    try {
      if (mode === 'cpu') {
        return await this.cpuLane.enqueue(async () => {
          return await this.executeCpuChat(taskSpec, input, options, combinedSignal)
        })
      } else if (mode === 'local') {
        return await this.localLane.enqueue(async () => {
          return await this.executeLocalChat(taskSpec, input, options, combinedSignal)
        })
      } else if (mode === 'cloud') {
        // C-1: 拒绝生产代码欺诈性 Mock 交付，显式抛出未配置/能力不支持异常
        throw new LlmGatewayError(
          'UNSUPPORTED_CAPABILITY',
          '云端大模型底座尚未配置 API Key 或未在当前切片启用'
        )
      } else {
        throw new LlmGatewayError('MODE_DISABLED', `未知或未启用底座: ${mode}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async executeCpuChat<I, O>(
    taskSpec: TaskSpec<I, O>,
    input: I,
    options?: ChatOptions,
    signal?: AbortSignal
  ): Promise<O> {
    const systemPrompt = await taskSpec.systemPrompt('cpu', input)
    const userPrompt = await taskSpec.userPrompt('cpu', input)
    const baseUrl = this.getOmniBaseUrl()

    const reqBody: Record<string, unknown> = {
      model: 'pocket-cpu-int8',
      task_id: taskSpec.taskId,
      messages: [
        { role: 'system', content: sanitizeUnicodeContent(systemPrompt) },
        { role: 'user', content: sanitizeUnicodeContent(userPrompt) }
      ],
      temperature: options?.temperature ?? 0.0,
      max_tokens: options?.maxTokens ?? 64
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    }
    const token = OmniService.getInstance().getOmniToken()
    if (token) {
      headers['Authorization'] = `Bearer ${token}`
      headers['X-Omni-Token'] = token
    }

    const combinedController = new AbortController()
    const onExternalAbort = () => combinedController.abort(signal?.reason ?? 'aborted')
    if (signal?.aborted) combinedController.abort(signal.reason ?? 'aborted')
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    const admission = await resourceArbiter.admit({
      callerId: 'llm_gateway_pocket_cpu',
      priority: 'P1',
      targets: ['omni_ort'],
      targetModes: { omni_ort: 'cpu_ram' },
      targetDemands: { omni_ort: { ramMb: 380, vramMb: 0 } },
      executionProvider: 'cpu',
      cancelable: true,
      onPreempt: reason => combinedController.abort(reason)
    })
    if (!admission.admitted) {
      signal?.removeEventListener('abort', onExternalAbort)
      throw new LlmGatewayError(
        'BUSY',
        `Pocket CPU 资源准入受限 (${admission.reason ?? 'RESOURCE_BUSY'})`
      )
    }
    const lease = admission.lease

    let res: Response
    try {
      res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal: combinedController.signal
      })
    } catch (err: any) {
      if (signal?.aborted || combinedController.signal.aborted) {
        if (signal?.reason instanceof LlmGatewayError) {
          throw signal.reason
        }
        throw new LlmGatewayError('CANCELLED', '请求已被取消')
      }
      this.cpuRuntimeState = 'failed'
      this.notifySnapshotChanged('cpu_connection_lost')
      throw new LlmGatewayError('ENGINE_CRASHED', `连接 Pocket CPU 失败: ${err.message}`)
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      await lease?.release()
    }

    if (!res.ok) {
      if (res.status === 429) {
        throw new LlmGatewayError('BUSY', 'Pocket CPU 当前繁忙 (429)')
      }
      if (res.status === 500) {
        this.cpuCrashCount++
        if (this.cpuCrashCount >= 2) {
          this.cpuLastError = 'CRASH_LOOP'
        }
        this.cpuRuntimeState = 'failed'
        this.saveCrashState()
        this.notifySnapshotChanged('cpu_chat_crashed')
        throw new LlmGatewayError('ENGINE_CRASHED', `Pocket CPU 发生故障 (500)`)
      }
      if (res.status >= 500) {
        throw new LlmGatewayError('UPSTREAM_5XX', `上游服务错误: status=${res.status}`)
      }
      throw new LlmGatewayError('UPSTREAM_4XX', `请求参数不合法: status=${res.status}`)
    }

    const data = await res.json()
    this.cpuRuntimeState = 'ready'
    // 签名去重保证稳态推理（ready→ready）不产生冗余广播
    this.notifySnapshotChanged('cpu_chat_ready')
    const rawText = data?.choices?.[0]?.message?.content || ''
    const finishReason = (data?.choices?.[0]?.finish_reason as FinishReason) || 'stop'

    return await taskSpec.postValidate(rawText, finishReason)
  }

  /**
   * 智能文件名提炼门面方法 (short-name)
   */
  public async suggestShortName(
    input: ShortNameInput,
    options?: ChatOptions
  ): Promise<ShortNameOutput> {
    return this.chat(shortNameTaskSpec, input, options)
  }

  /**
   * 受控概念语义打标门面方法 (tag)
   */
  public async extractControlledTags(
    input: TagTaskInput,
    options?: ChatOptions
  ): Promise<TagTaskOutput> {
    return this.chat(tagTaskSpec, input, options)
  }

  /**
   * 文件内容质量评分门面方法 (quality-score)
   */
  public async evaluateQualityScore(
    input: QualityScoreInput,
    options?: ChatOptions
  ): Promise<QualityScoreOutput> {
    return this.chat(qualityScoreTaskSpec, input, options)
  }

  /**
   * 目录智能重构规划门面方法 (directory-plan)
   */
  public async planDirectory(
    input: DirectoryPlanInput,
    options?: ChatOptions
  ): Promise<DirectoryPlanOutput> {
    return this.chat(directoryPlanTaskSpec, input, options)
  }

  /**
   * 通用结构化对话补全门面方法 (chatCompletion)
   * 遵守统一网关与契约-A/B/C
   */
  public async chatCompletion(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    // 约束校验：单请求消息数 <= 16，单条消息字符数 <= 16,000 (契约-B)
    if (!options.messages || options.messages.length === 0) {
      throw new LlmGatewayError('UNSUPPORTED_PARAMETER', 'messages 不能为空')
    }
    if (options.messages.length > 16) {
      throw new LlmGatewayError(
        'PAYLOAD_TOO_LARGE',
        `单请求消息数 (${options.messages.length}) 超过上限 16`
      )
    }
    for (const msg of options.messages) {
      if (msg.content && msg.content.length > 16000) {
        throw new LlmGatewayError(
          'PAYLOAD_TOO_LARGE',
          `单条消息字符数 (${msg.content.length}) 超过上限 16,000`
        )
      }
    }

    const snapshot = this.getSnapshot()
    const mode = snapshot.effectiveMode
    if (mode === 'disabled') {
      const reason = snapshot.unavailableReason || 'MODE_DISABLED'
      const code: GatewayErrorCode =
        reason === 'CRASH_LOOP'
          ? 'CRASH_LOOP'
          : reason === 'NOT_INSTALLED' || reason === 'CORRUPT'
            ? 'ASSET_INCOMPATIBLE'
            : 'MODE_DISABLED'
      throw new LlmGatewayError(code, `生成式 AI 能力当前不可用: ${reason}`)
    }

    // directory-plan 任务禁止在 cpu 底座运行
    if (options.taskId === 'directory-plan' && mode === 'cpu') {
      throw new LlmGatewayError(
        'TASK_NOT_SUPPORTED',
        '任务 [directory-plan] 不支持在 [cpu] 底座运行'
      )
    }

    // 超时与中断信号绑定
    const runTimeoutMs = options.runTimeoutMs ?? (mode === 'cpu' ? 30000 : 120000)
    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timeoutController.abort(new LlmGatewayError('TIMEOUT', `推理执行超时 (${runTimeoutMs}ms)`))
    }, runTimeoutMs)

    let combinedSignal: AbortSignal
    if (options.signal) {
      const userSignal = options.signal
      if (typeof AbortSignal !== 'undefined' && 'any' in AbortSignal) {
        combinedSignal = (AbortSignal as any).any([userSignal, timeoutController.signal])
      } else {
        const combinedController = new AbortController()
        userSignal.addEventListener('abort', () => combinedController.abort(userSignal.reason), {
          once: true
        })
        timeoutController.signal.addEventListener(
          'abort',
          () => combinedController.abort(timeoutController.signal.reason),
          { once: true }
        )
        combinedSignal = combinedController.signal
      }
    } else {
      combinedSignal = timeoutController.signal
    }

    try {
      if (mode === 'cpu') {
        return await this.cpuLane.enqueue(async () => {
          return await this.executeRawCpuChat(options, combinedSignal)
        })
      } else if (mode === 'local') {
        return await this.localLane.enqueue(async () => {
          return await this.executeRawLocalChat(options, combinedSignal)
        })
      } else if (mode === 'cloud') {
        throw new LlmGatewayError(
          'UNSUPPORTED_CAPABILITY',
          '云端大模型底座尚未配置 API Key 或未在当前切片启用'
        )
      } else {
        throw new LlmGatewayError('MODE_DISABLED', `未知或未启用底座: ${mode}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async executeRawCpuChat(
    options: ChatCompletionOptions,
    signal?: AbortSignal
  ): Promise<ChatCompletionResult> {
    const baseUrl = this.getOmniBaseUrl()
    const reqBody: Record<string, unknown> = {
      model: 'pocket-cpu-int8',
      task_id: options.taskId,
      messages: options.messages,
      temperature: options.temperature ?? 0.0,
      max_tokens: options.maxTokens ?? 64
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    }
    const token = OmniService.getInstance().getOmniToken()
    if (token) {
      headers['Authorization'] = `Bearer ${token}`
      headers['X-Omni-Token'] = token
    }

    const combinedController = new AbortController()
    const onExternalAbort = () => combinedController.abort(signal?.reason ?? 'aborted')
    if (signal?.aborted) combinedController.abort(signal.reason ?? 'aborted')
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    const admission = await resourceArbiter.admit({
      callerId: 'llm_gateway_pocket_cpu',
      priority: 'P1',
      targets: ['omni_ort'],
      targetModes: { omni_ort: 'cpu_ram' },
      targetDemands: { omni_ort: { ramMb: 380, vramMb: 0 } },
      executionProvider: 'cpu',
      cancelable: true,
      onPreempt: reason => combinedController.abort(reason)
    })
    if (!admission.admitted) {
      signal?.removeEventListener('abort', onExternalAbort)
      throw new LlmGatewayError(
        'BUSY',
        `Pocket CPU 资源准入受限 (${admission.reason ?? 'RESOURCE_BUSY'})`
      )
    }
    const lease = admission.lease

    let res: Response
    try {
      res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal: combinedController.signal
      })
    } catch (err: any) {
      if (signal?.aborted || combinedController.signal.aborted) {
        if (signal?.reason instanceof LlmGatewayError) {
          throw signal.reason
        }
        throw new LlmGatewayError('CANCELLED', '请求已被取消')
      }
      this.cpuRuntimeState = 'failed'
      this.notifySnapshotChanged('cpu_connection_lost')
      throw new LlmGatewayError('ENGINE_CRASHED', `连接 Pocket CPU 失败: ${err.message}`)
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      await lease?.release()
    }

    if (!res.ok) {
      if (res.status === 429) {
        throw new LlmGatewayError('BUSY', 'Pocket CPU 当前繁忙 (429)')
      }
      if (res.status === 500) {
        this.cpuCrashCount++
        if (this.cpuCrashCount >= 2) {
          this.cpuLastError = 'CRASH_LOOP'
        }
        this.cpuRuntimeState = 'failed'
        this.saveCrashState()
        this.notifySnapshotChanged('cpu_chat_crashed')
        throw new LlmGatewayError('ENGINE_CRASHED', `Pocket CPU 发生故障 (500)`)
      }
      if (res.status >= 500) {
        throw new LlmGatewayError('UPSTREAM_5XX', `上游服务错误: status=${res.status}`)
      }
      throw new LlmGatewayError('UPSTREAM_4XX', `请求参数不合法: status=${res.status}`)
    }

    const data = await res.json()
    this.cpuRuntimeState = 'ready'
    // 签名去重保证稳态推理（ready→ready）不产生冗余广播
    this.notifySnapshotChanged('cpu_chat_ready')
    const rawText = data?.choices?.[0]?.message?.content || ''
    const finishReason = (data?.choices?.[0]?.finish_reason as FinishReason) || 'stop'

    return {
      content: rawText,
      model: data?.model || 'pocket-cpu-int8',
      finishReason,
      servedBy: 'cpu',
      usage: {
        promptTokens: data?.usage?.prompt_tokens ?? 0,
        completionTokens: data?.usage?.completion_tokens ?? 0,
        totalTokens: data?.usage?.total_tokens ?? 0
      }
    }
  }

  /**
   * 主动就绪门控：本地高级引擎处于 stopped/stopping/starting 或断联态时，
   * 经由 engineBridgeService.ensureReady({ mode: 'language' }) 主动拉起并等待就绪，
   * 避免宿主在线但 llama-server 未启动时直发 /v1/chat/completions 触发 503。
   */
  private async ensureLocalEngineReady(signal?: AbortSignal, force = false): Promise<string> {
    const snap = engineBridgeService.getSnapshot()
    const rawStatus = snap?.raw?.status
    const alreadyReady =
      !force && snap?.connected === true && (rawStatus === 'ready' || rawStatus === 'processing')

    if (!alreadyReady && typeof engineBridgeService.ensureReady === 'function') {
      logger.info(
        LogCategory.SYSTEM,
        `[LlmGateway] 本地高级引擎未就绪 (connected=${snap?.connected}, status=${rawStatus ?? 'unknown'}, force=${force})，主动拉起并等待 language 模式就绪`
      )
      let readyRes
      try {
        readyRes = await engineBridgeService.ensureReady({
          mode: 'language',
          force,
          signal
        })
      } catch (err: any) {
        if (signal?.aborted) {
          if (signal.reason instanceof LlmGatewayError) {
            throw signal.reason
          }
          throw new LlmGatewayError('CANCELLED', '请求已被取消')
        }
        throw new LlmGatewayError(
          'ENGINE_CRASHED',
          `本地高级引擎拉起异常: ${err?.message || String(err)}`
        )
      }
      if (!readyRes?.ok) {
        throw new LlmGatewayError(
          'ENGINE_CRASHED',
          readyRes?.error || `本地高级引擎未就绪 (${readyRes?.code || 'unknown'})`
        )
      }
    }

    const latestPort = engineBridgeService.getSnapshot()?.port || 38400
    return `http://127.0.0.1:${latestPort}`
  }

  /**
   * 向本地高级引擎发送 /v1/chat/completions；若因快照短暂陈旧遇 503，
   * 自动触发一次强制拉起 (force=true) 后重试一次。
   */
  private async postLocalChatCompletion(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<any> {
    const combinedController = new AbortController()
    const onExternalAbort = () => combinedController.abort(signal?.reason ?? 'aborted')
    if (signal?.aborted) combinedController.abort(signal.reason ?? 'aborted')
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    const admission = await resourceArbiter.admit({
      callerId: 'llm_gateway_local_engine',
      priority: 'P1',
      targets: ['ai_engine_llm'],
      targetModes: { ai_engine_llm: 'gpu_heavy' },
      targetDemands: { ai_engine_llm: { ramMb: 512, vramMb: 2048 } },
      executionProvider: 'cuda',
      cancelable: true,
      onPreempt: reason => combinedController.abort(reason)
    })
    if (!admission.admitted) {
      signal?.removeEventListener('abort', onExternalAbort)
      throw new LlmGatewayError(
        'BUSY',
        `本地高级引擎资源准入受限 (${admission.reason ?? 'RESOURCE_BUSY'})`
      )
    }
    const lease = admission.lease

    try {
      let localUrl = await this.ensureLocalEngineReady(combinedController.signal, false)

      for (let attempt = 0; attempt < 2; attempt++) {
        let res: Response
        try {
          res = await fetch(`${localUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: combinedController.signal
          })
        } catch (err: any) {
          if (signal?.aborted || combinedController.signal.aborted) {
            if (signal?.reason instanceof LlmGatewayError) {
              throw signal.reason
            }
            throw new LlmGatewayError('CANCELLED', '请求已被取消')
          }
          throw new LlmGatewayError('ENGINE_CRASHED', `本地高级引擎连接失败: ${err.message}`)
        }

        if (res.status === 503 && attempt === 0) {
          logger.warn(
            LogCategory.SYSTEM,
            '[LlmGateway] 本地高级引擎返回 503（可能刚休眠或重启），触发一次主动拉起后重试'
          )
          localUrl = await this.ensureLocalEngineReady(combinedController.signal, true)
          continue
        }

        if (!res.ok) {
          throw new LlmGatewayError('ENGINE_CRASHED', `本地高级引擎推理失败 (status=${res.status})`)
        }

        return await res.json()
      }
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      await lease?.release()
    }

    throw new LlmGatewayError('ENGINE_CRASHED', '本地高级引擎推理失败 (status=503)')
  }

  private async executeRawLocalChat(
    options: ChatCompletionOptions,
    signal?: AbortSignal
  ): Promise<ChatCompletionResult> {
    const baseBody: Record<string, unknown> = {
      messages: options.messages,
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens
    }
    let data: any
    if (options.responseFormat === 'json') {
      try {
        data = await this.postLocalChatCompletion(
          {
            ...baseBody,
            response_format: { type: 'json_object' }
          },
          signal
        )
      } catch (err: any) {
        // 兼容旧版 llama-server 或不支持 response_format 的本地模型：仅在明确 HTTP 400 时降级重试一次
        if (err instanceof LlmGatewayError && err.message.includes('status=400')) {
          logger.warn(
            LogCategory.SYSTEM,
            '[LlmGateway] 本地高级引擎拒绝 response_format=json_object (400)，降级为无约束 JSON 提示重试'
          )
          data = await this.postLocalChatCompletion(baseBody, signal)
        } else {
          throw err
        }
      }
    } else {
      data = await this.postLocalChatCompletion(baseBody, signal)
    }

    const rawText = data?.choices?.[0]?.message?.content || ''
    const finishReason = (data?.choices?.[0]?.finish_reason as FinishReason) || 'stop'

    return {
      content: rawText,
      model: data?.model || 'local-llm',
      finishReason,
      servedBy: 'local',
      usage: {
        promptTokens: data?.usage?.prompt_tokens ?? 0,
        completionTokens: data?.usage?.completion_tokens ?? 0,
        totalTokens: data?.usage?.total_tokens ?? 0
      }
    }
  }

  private async executeLocalChat<I, O>(
    taskSpec: TaskSpec<I, O>,
    input: I,
    options?: ChatOptions,
    signal?: AbortSignal
  ): Promise<O> {
    const systemPrompt = await taskSpec.systemPrompt('local', input)
    const userPrompt = await taskSpec.userPrompt('local', input)
    const data = await this.postLocalChatCompletion(
      {
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: options?.temperature ?? 0.2
      },
      signal
    )

    const rawText = data?.choices?.[0]?.message?.content || ''
    const finishReason = (data?.choices?.[0]?.finish_reason as FinishReason) || 'stop'

    return await taskSpec.postValidate(rawText, finishReason)
  }
}

export const llmGatewayService = LlmGatewayService.getInstance()
