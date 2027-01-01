// @oss-thin-shell: Ticket 05/06 OmniService lifecycle shell wiring Pro session snapshot, omniFetch single-token exit & fatal binding observer
/**
 * Omni Native Service - Omni Rust 原生微服务管理器
 * （class 主体按职责块原样搬移；types/helpers 已抽至同目录子文件）
 */
import { ChildProcess } from 'node:child_process'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { statOrNull } from '../../../infra/fs'
import { logger, LogCategory } from '@firefly/shared'
import { MagikaFileCategory } from '@firefly/types'
import { shouldTriggerRestartOnFetchError, STATUS_VERIFY_BACKOFF_MS } from './mount-verify-classify'
import { engineHotUpdateService } from '../engine-hot-update-service'
import { registerOmniEndpointProvider } from '../../resource-arbiter'
import type { SlotRecord, HotSwapResult } from '@firefly/shared'
import { OmniPerceptionHttpError, type VisualVocabStatusTelemetry } from './types'
import type { AssetsReloadResult } from '../visual-vocab-txn'
import type {
  OmniExtractionResponse,
  OmniGeoReversePoint,
  OmniGeoReverseResponse,
  OmniPerceptionOptions,
  OmniExtractOptions,
  OmniResolveParentResponse,
  OmniPerceptionResponse,
  OmniAudioTranscribeResponse,
  OmniAudioConvertResponse,
  OmniVisionInspectResponse,
  OmniFsAdsResponse,
  OmniIndexedDocument,
  OmniIndexResponse,
  OmniHybridSearchResponse,
  ClusteringMode,
  OmniClusterDocument,
  OmniClusterResponse,
  OmniClusterSessionCreateRequest,
  OmniClusterSessionCreateResponse,
  OmniClusterSessionAppendRequest,
  OmniClusterSessionAppendResponse,
  OmniClusterSessionRunRequest,
  OmniHowNetDescribeResult,
  OmniTextAnalysisResult,
  InspectControlledTagItem,
  InspectControlledTagsResponse
} from './types'
import { probeServeContract } from './omni-binary-contract'
import {
  omniAiRunSmokeTest,
  omniAiBatchEmbedText,
  omniAiResolveEmbeddingTarget,
  omniAiInspectControlledTags,
  omniAiResolveTaxonomyParent,
  omniAiAssertNsfw,
  omniAiAnalyzeText,
  omniAiGetEmbeddingProfile,
  omniAiDescribeHowNet,
  omniAiClusterDocuments,
  omniAiCreateClusterSession,
  omniAiAppendClusterSession,
  omniAiRunClusterSession,
  omniAiDeleteClusterSession,
  omniAiSearchHybrid,
  omniAiIndexDocuments,
  omniAiInspectAds,
  omniAiInspectVision,
  omniAiExtractVisualTags
} from './omni-service-ai-client'
import {
  omniMediaParsePerceptionHttpError,
  omniMediaConvertToStandardAudio,
  omniMediaTranscribeAudio,
  omniMediaPerceive,
  omniMediaGetPdfCover,
  omniMediaGetFileCover,
  omniMediaIdentifyMagika,
  omniMediaReverseGeo,
  omniMediaExtractMetadataFull,
  omniMediaExtract
} from './omni-service-media-client'
import {
  omniLauncherStop,
  omniLauncherHandleTopologyChanged,
  omniLauncherReloadVisualAssets,
  omniLauncherVerifyMountManifestStatusAttempt,
  omniLauncherVerifyMountManifestStatus,
  type HotSwapTopologyOptions
} from './omni-service-topology'
import { omniLauncherDoStart } from './omni-service-launcher'
import {
  omniDiscoveryResolveAdoptedInstanceId,
  omniDiscoveryApplyAdoptedInstanceIdentity,
  omniDiscoveryVerifyAdoptedReuseOnce,
  omniDiscoveryVerifyOmniInstance
} from './omni-service-discovery-stream'
import {
  omniProberNotifyBinaryMissing,
  omniProberDescribeBinarySearch,
  omniProberResolveContractCompatibleExecutable,
  omniProberProbeCandidateServeContract,
  omniProberCollectOmniExecutableCandidatesAsync,
  omniProberCollectOmniExecutableCandidates,
  omniProberBuildOmniExecutableCandidatePaths,
  omniProberCheckBinaryUpdated,
  omniProberStopDevBinaryWatch,
  omniProberStartDevBinaryWatch
} from './omni-service-binary-prober'
import {
  omniLifecycleReconnect,
  omniLifecycleUnloadSlot,
  omniLifecycleSyncConfigFromDesktop,
  omniLifecycleTriggerStartupVisualReconcile,
  omniLifecycleHandleStartupVisualVocabStatus,
  omniLifecycleReloadAssets,
  omniLifecycleWaitForEnginePortReady,
  omniLifecycleStopImmediately
} from './omni-service-lifecycle-ops'
import { omniStatusQueryEnsureRunning } from './omni-service-status-queries'
import {
  omniLaunchHelperUnlinkManifestSafe,
  omniLaunchHelperForceKillProcessTree,
  omniLaunchHelperAwaitLaunchContextClose,
  omniLaunchHelperGetLaunchStderrTail,
  omniLaunchHelperAppendLaunchStderr,
  omniLaunchHelperCreateLaunchContext
} from './omni-service-launch-helpers'
import {
  omniRestartScheduleRestart,
  omniRestartRestart,
  omniRestartWaitForPortReleased
} from './omni-service-restart'
import { isLocalDevRuntime } from '../../../main/worktree-env'
import {
  isValidGemmaTextState,
  isValidDecisionLoadState,
  type DecisionLoadState,
  type GemmaTextState,
  type OmniStatusEvent
} from './omni-status-contract'
import {
  isProHandshakeEnabled,
  createProSessionSnapshot,
  getProAuthHeaders as buildProAuthHeaders,
  type ProSessionSnapshot
} from '@pro/omni/pro-handshake'
import { notifyProSessionSnapshotChange } from './omni-service-pro-session'
import { OmniServiceBase } from './omni-service-base'
import type { LaunchContext, VerifyInstanceResult } from './omni-service-base'

export type {
  OmniFetchKind,
  OmniFetchOptions,
  LaunchContext,
  VerifyInstanceResult
} from './omni-service-base'

export type OmniConfigValueProvider = <T>(key: string) => T | undefined

let omniConfigValueProvider: OmniConfigValueProvider | null = null
let hasWarnedMissingConfigProvider = false

/**
 * 注册主进程配置读取回调（模块级注入，避免经 `omniService` Proxy 提前触发 `OmniService.getInstance()` 实例化副作用）。
 */
export function setOmniConfigValueProvider(provider: OmniConfigValueProvider | null): void {
  omniConfigValueProvider = provider
  if (provider === null) {
    hasWarnedMissingConfigProvider = false
  }
}

export class OmniService extends OmniServiceBase {
  private static instance: OmniService
  /** EmbeddingGemma 文本塔三态镜像（初值 cold_uninitialized，由 /health、SSE 与 clusterDocuments 双向同步） */
  private gemmaTextState: GemmaTextState = 'cold_uninitialized'
  /** 是否至少确认过一次有效文本塔状态（保护已确认态免受单次 /health 抖动误降级） */
  private hasConfirmedGemmaState = false
  /** 文本塔状态单调世代号（防止慢速 /health 或 clusterDocuments 响应覆写更新的 SSE 推送/重启重置） */
  private gemmaStateEpoch = 0
  /** Pro 握手永久绑定失配熔断锁（0 重试，阻断后续 ensureRunning / start 死循环拉起） */
  public fatalProBindingError: string | null = null
  /** 当前代际不可变单令牌会话快照（仅由 FIREFLY_READY / 握手完成原子发布） */
  private currentSessionSnapshot: ProSessionSnapshot | null = null
  /** 决策模型后台单飞加载状态（由 SSE / 状态响应同步） */
  private decisionLoadState: DecisionLoadState = 'not_mounted'

  private constructor() {
    super()
    try {
      // 开发模式下开机常驻监听 Omni 原生二进制热更新（感知 omni-build-to-desktop.js --watch 的重编译与部署）
      if (isLocalDevRuntime()) {
        this.startDevBinaryWatch()
      }
    } catch (error) {
      logger.error(LogCategory.SYSTEM, '[OmniService] 启动开发模式二进制监听失败:', error)
    }
  }

  public static getInstance(): OmniService {
    if (!OmniService.instance) {
      OmniService.instance = new OmniService()
    }
    return OmniService.instance
  }

  /**
   * 同源校验指定端口上的 Omni 实例（显式单发、0 重试、默认 3000ms 超时）。
   * 注意：默认 `internal: true`，且仅当请求目标等于当前 `baseUrl` 时才受 `omniFetch` 同源校验；
   * 探测其他端口绝不污染当前已采纳的 `expectedIdentity`。
   */
  private async verifyOmniInstance(
    port: number,
    expectedPid?: number,
    options?: {
      timeoutMs?: number
      internal?: boolean
      userDataDir?: string | null
      masterDbPath?: string | null
      targetVectorsDir?: string | null
    }
  ): Promise<VerifyInstanceResult> {
    return omniDiscoveryVerifyOmniInstance(this, port, expectedPid, options)
  }

  /**
   * 复用态单飞同源刷新（30s TTL 过期时由 ensureRunning 慢路径调用，杜绝并发探活风暴与裸 /health 跨仓误采纳）
   */
  private async verifyAdoptedReuseOnce(): Promise<boolean> {
    return omniDiscoveryVerifyAdoptedReuseOnce(this)
  }

  /** 原子写入已验证通过的 Omni 实例身份与健康基线（供首次采纳、复用刷新、spawn 落定及 close 外部接管共享） */
  private applyAdoptedInstanceIdentity(params: {
    port: number
    pid?: number
    instanceId: string
    version?: string | null
  }): void {
    omniDiscoveryApplyAdoptedInstanceIdentity(this, params)
  }

  /** 解析采纳实例的 instanceId：优先响应体 instanceId/instance_id，其次响应头，仅均缺失时退化 port:startTimeMs */
  private resolveAdoptedInstanceId(
    data: Record<string, any> | undefined,
    headerInstanceId: string | null | undefined,
    targetPort: number,
    fallbackInstanceId?: string
  ): string {
    return omniDiscoveryResolveAdoptedInstanceId(
      this,
      data,
      headerInstanceId,
      targetPort,
      fallbackInstanceId
    )
  }

  /**
   * 确保 Omni 服务处于运行与就绪状态（停机早退 + O(1) 存活快路径 + 单飞同源刷新 + 按需拉起）
   */
  public async ensureRunning(): Promise<boolean> {
    if (this.fatalProBindingError) {
      logger.error(
        LogCategory.SYSTEM,
        `[OmniService] ensureRunning() 命中 Pro 绑定熔断锁，拒绝继续拉起: ${this.fatalProBindingError}`
      )
      return false
    }
    return omniStatusQueryEnsureRunning(this)
  }

  /**
   * 计算二进制签名（规范路径 + mtimeMs + size）。
   * 包含规范路径后，开发态在 target/release 与 target/debug 之间按 mtime 切换产物时签名必然变化，触发热重启。
   */
  private binarySignature(exePath: string): string | null {
    try {
      const st = fs.statSync(exePath)
      return `${path.resolve(exePath)}|${st.mtimeMs}:${st.size}`
    } catch {
      return null
    }
  }

  private async binarySignatureAsync(exePath: string): Promise<string | null> {
    const st = await statOrNull(exePath)
    return st ? `${path.resolve(exePath)}|${st.mtimeMs}:${st.size}` : null
  }

  /**
   * 启动开发态二进制热更新监听。
   *
   * `pnpm omni:deploy:watch` / `node scripts/omni-build-to-desktop.js --watch`
   * 会在重编译后覆盖集成目录中的 exe。
   * 这里周期比对签名，发现变化且持续稳定后自动重启 Omni 引擎。
   * 生产环境不启动该监听（打包产物不会被就地覆盖）。
   */

  /** 安全惰性获取 ConfigOrchestrator 中的配置值，避免顶层同步导入 electron-conf 破坏单测 */
  private getConfigValue<T>(key: string): T | undefined {
    if (!omniConfigValueProvider) {
      if (
        !hasWarnedMissingConfigProvider &&
        typeof process !== 'undefined' &&
        (process as any).type === 'browser' &&
        !process.env.ELECTRON_RUN_AS_NODE
      ) {
        hasWarnedMissingConfigProvider = true
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] configValueProvider 尚未注入，跳过读取配置键: ${key}`
        )
      }
      return undefined
    }
    try {
      return omniConfigValueProvider<T>(key)
    } catch (error) {
      logger.warn(LogCategory.SYSTEM, `[OmniService] 读取配置键 ${key} 失败:`, error)
      return undefined
    }
  }

  public startDevBinaryWatch(intervalMs: number = OmniService.DEV_BINARY_WATCH_INTERVAL_MS): void {
    omniProberStartDevBinaryWatch(this, intervalMs)
  }

  /** 停止开发态二进制热更新监听 */
  public stopDevBinaryWatch(): void {
    omniProberStopDevBinaryWatch(this)
  }

  /**
   * 比对当前二进制签名与本服务拉起时的签名；变化且稳定后自动重启 Omni 引擎。
   */
  private async checkBinaryUpdated(): Promise<void> {
    return omniProberCheckBinaryUpdated(this)
  }

  /**
   * 枚举 firefly-omni 可执行文件候选（按优先级排序，已存在的才返回）。
   *
   * 顺序语义：
   * 1. 生产/已部署环境以 ResourceLocator 解析的集成目录为首选（该目录同时携带 DirectML 等
   *    推理动态库，是完整运行时）；
   * 2. 其后是本地 cargo 编译产物，保证开发态即使集成目录被旧构件占位也能落到新构建。
   * 调用方（`resolveContractCompatibleExecutable`）会逐个做 CLI 契约预检后择优。
   */
  /**
   * 显式失效可执行文件探测缓存与契约缓存（二进制替换/删除后调用）
   */
  public invalidateExecutableProbeCache(): void {
    this.cachedExecutableCandidates = null
  }

  private buildOmniExecutableCandidatePaths(): string[] {
    return omniProberBuildOmniExecutableCandidatePaths(this)
  }

  private collectOmniExecutableCandidates(): string[] {
    return omniProberCollectOmniExecutableCandidates(this)
  }

  private async collectOmniExecutableCandidatesAsync(forceRefresh = false): Promise<string[]> {
    return omniProberCollectOmniExecutableCandidatesAsync(this, forceRefresh)
  }

  /**
   * 定位 firefly-omni 可执行文件（首个存在的候选，保持既有同步语义供热更新监听使用）。
   * 启动路径请改用 `resolveContractCompatibleExecutable`，避免被旧版构件占位。
   */
  public resolveOmniExecutable(): string | null {
    const candidates = this.collectOmniExecutableCandidates()
    return candidates.length > 0 ? candidates[0] : null
  }

  /**
   * 契约预检单个候选（按「路径 + mtime:size」缓存结论，二进制被覆盖后自动重探）。
   * 探针自身无法执行时不缓存，避免把瞬时失败固化。
   */
  private async probeCandidateServeContract(
    exePath: string
  ): Promise<{ result: Awaited<ReturnType<typeof probeServeContract>>; cached: boolean }> {
    return omniProberProbeCandidateServeContract(this, exePath)
  }

  /**
   * 选出第一个满足宿主 CLI 契约的二进制候选。
   *
   * 设计要点（2026-11-26 事故）：
   * - 集成目录被旧版 v0.1.8（仅支持 `-a/--addr`）占位时，旧实现会直接拉起 ⇒ clap 退出码 2
   *   ⇒ 盲目重启 10 次后静默放弃。这里改为「预检不通过就顺延到下一个候选」，
   *   既不再拿旧构件试错，也不会让旧构件遮蔽本地新构建；
   * - 全部候选都确定性不兼容 ⇒ 返回诊断文案，由调用方显式报错并冷却，绝不 spawn；
   * - 存在探针失败（无法判定）的候选且无兼容候选 ⇒ 放行首个可执行候选，仅显式记录原因，
   *   避免因杀软/权限导致的探针异常反向废掉本来可用的引擎。
   */
  private async resolveContractCompatibleExecutable(): Promise<{
    exePath: string | null
    contractMismatch: string | null
  }> {
    return omniProberResolveContractCompatibleExecutable(this)
  }

  /**
   * 启动并守护 firefly-omni 子进程（支持并发 Promise 合并）
   */

  private describeBinarySearch(): string {
    return omniProberDescribeBinarySearch(this)
  }

  private notifyBinaryMissing(): void {
    omniProberNotifyBinaryMissing(this)
  }

  public async start(options?: { fromRestart?: boolean }): Promise<boolean> {
    if (this.fatalProBindingError) {
      this.lastMountValidationError = this.fatalProBindingError
      logger.error(
        LogCategory.SYSTEM,
        `[OmniService] start() 命中 Pro 绑定熔断锁，拒绝拉起: ${this.fatalProBindingError}`
      )
      return false
    }
    if (this.shutdownLatched) {
      this.lastMountValidationError = '引擎已进入关机退出态，禁止拉起'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] start() 命中不可逆关机闩锁 (shutdownLatched=true)，跳过拉起'
      )
      return false
    }
    if (this.externalStopCount > 0) {
      this.lastMountValidationError = '引擎正在执行外部停机，暂无法拉起'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] start() 命中在途外部停机门禁 (externalStopCount>0)，跳过拉起'
      )
      return false
    }
    if (!options?.fromRestart && this.restartDetailedPromise) {
      if ((this.stopIntentSeq ?? 0) !== (this.restartBaseSeq ?? 0)) {
        await this.restartDetailedPromise.catch(() => {})
        return this.start(options)
      }
      return this.restartPromise ?? this.restartDetailedPromise.then(r => r.ok)
    }
    if (this.isIntentionalStopping) {
      this.lastMountValidationError = '引擎正在停止中，暂无法拉起'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] start() 命中主动停机门禁 (isIntentionalStopping=true)，跳过拉起'
      )
      return false
    }
    if (this.hasLiveManagedProcess()) {
      if (await this.checkHealth()) {
        return true
      }
      if (this.isStarting && this.startPromise) {
        return this.startPromise
      }
    } else if (this.isReady() && (await this.checkHealth())) {
      return true
    }

    if (this.startPromise) {
      return this.startPromise
    }

    this.startPromise = this.doStart()
    try {
      return await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  /** 创建 per-launch 不可变代际上下文 */
  private createLaunchContext(
    generation: number,
    child: ChildProcess,
    spawnedWithDml: boolean
  ): LaunchContext {
    return omniLaunchHelperCreateLaunchContext(this, generation, child, spawnedWithDml)
  }

  /** 向 LaunchContext 缓冲追加 stderr 文本（保留无换行尾段 stderrPartial，限 32 行 / 8KB） */
  private appendLaunchStderr(ctx: LaunchContext, rawChunk: string): void {
    omniLaunchHelperAppendLaunchStderr(this, ctx, rawChunk)
  }

  /** 读取 LaunchContext 合并后的 stderr 尾段（包含无换行尾段 stderrPartial） */
  private getLaunchStderrTail(ctx: LaunchContext): string {
    return omniLaunchHelperGetLaunchStderrTail(this, ctx)
  }

  /** 等待上一代托管 LaunchContext 管道排空关闭（有界 2000ms，超时促发 stderr 排空） */
  private async awaitLaunchContextClose(ctx: LaunchContext | null): Promise<void> {
    return omniLaunchHelperAwaitLaunchContextClose(this, ctx)
  }

  private async doStart(): Promise<boolean> {
    return omniLauncherDoStart(this)
  }

  /**
   * 停止子进程
   */
  /**
   * 物理终止当前持有的 firefly-omni 子进程树（纯净终止，不污染 isStarting 状态机）
   */
  /**
   * 强制终结子进程树辅助方法：
   * 先标记对应 LaunchContext 的 intentionalKill = true，再委托 @firefly/shared::killProcessTree，
   * 仅终止成功后注销 processReaper（失败保留追踪并 warn）。
   */
  private forceKillProcessTree(child: ChildProcess | null, reason = 'force_kill'): void {
    omniLaunchHelperForceKillProcessTree(this, child, reason)
  }

  /**
   * 安全清理单轨挂载清单临时文件
   */
  private unlinkManifestSafe(manifestPath: string | null | undefined): void {
    omniLaunchHelperUnlinkManifestSafe(this, manifestPath)
  }

  /**
   * 判定 Omni 是否处于受管运行时生命周期内（区分独立 DB 单测与完整运行期）
   */
  public isManagedLifecycleActive(): boolean {
    return this.managedLifecycleActive
  }

  /**
   * 返回最近一次挂载清单双向校验错误信息
   */
  public getLastMountValidationError(): string | null {
    return this.lastMountValidationError
  }

  /**
   * 同步立即终结当前持有的 firefly-omni 进程树（仅用于 process.once('exit') / 信号强制退出）
   */
  public stopImmediatelySync(): void {
    omniLifecycleStopImmediately(this)
  }

  /**
   * 有界等待引擎 HTTP 端口真正可达。
   *
   * 背景：引擎子进程 `start()` 返回 ≠ HTTP 端口已监听。刚装完/刚拉起时端口可能仍在
   * 初始化，此时直接探测会得到 fetch failed（连接拒绝 / ECONNREFUSED）。
   * 这里按固定间隔轮询 `/api/v1/engine/status`，直到端口可达或总时限耗尽。
   *
   * @param totalMs  总等待上限（默认 30s，覆盖首次冷启动 + 模型加载）
   * @param intervalMs 轮询间隔（默认 500ms）
   * @returns true=端口已可达；false=超时仍未可达
   */
  private async waitForEnginePortReady(totalMs = 30_000, intervalMs = 500): Promise<boolean> {
    return omniLifecycleWaitForEnginePortReady(this, totalMs, intervalMs)
  }

  /**
   * 通知已运行的 Omni 实例热重载资产与单轨挂载清单（POST /api/v1/assets/reload）
   */
  public async reloadAssets(): Promise<boolean> {
    return omniLifecycleReloadAssets(this)
  }

  /**
   * 双向核验 /api/v1/engine/status 中的 mountManifest 与 visualVocab / mobileClipVocab
   */
  public async verifyMountManifestStatus(expected?: {
    manifestPath: string | null
    sharedDir: string | null
    expectedResourceIds: string[]
    strict: boolean
  }): Promise<{
    ok: boolean
    error?: string
    /** true 表示失败源于超时/网络等瞬时故障（重试耗尽），不代表挂载清单不一致 */
    transient?: boolean
    statusData?: Record<string, any>
    visualVocabStatus?: string
    visualVocab?: VisualVocabStatusTelemetry
  }> {
    return omniLauncherVerifyMountManifestStatus(this, expected)
  }

  /**
   * 单次核验实现；瞬时故障（超时/网络/5xx/半截响应）按预算重试，
   * 确定性不一致立即返回，避免把忙碌引擎误判为清单错误。
   */
  private async verifyMountManifestStatusAttempt(
    expected:
      | {
          manifestPath: string | null
          sharedDir: string | null
          expectedResourceIds: string[]
          strict: boolean
        }
      | undefined,
    attempt: number
  ): Promise<{
    ok: boolean
    error?: string
    transient?: boolean
    statusData?: Record<string, any>
    visualVocabStatus?: string
    visualVocab?: VisualVocabStatusTelemetry
  }> {
    return omniLauncherVerifyMountManifestStatusAttempt(this, expected, attempt)
  }

  private sleepStatusVerifyBackoff(attempt: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, STATUS_VERIFY_BACKOFF_MS * attempt))
  }

  public isVisualTaggerAvailable(): boolean {
    return this.visualTaggerAvailable
  }

  public isVisualVocabWarmingPending(): boolean {
    return this.visualVocabWarmingPending
  }

  public resetVisualVocabWarmingState(): void {
    this.visualVocabWarmingPending = false
    this.visualVocabRefreshInFlight = false
    this.visualVocabRefreshQueued = false
  }

  /**
   * 视觉词表异步预热完成后复核真实快照状态（单飞 + 脏队列防丢帧），将 visualTaggerAvailable 收敛到终态
   */
  public async refreshVisualVocabAfterWarmup(): Promise<void> {
    if (!this.visualVocabWarmingPending) {
      return
    }
    if (this.visualVocabRefreshInFlight) {
      this.visualVocabRefreshQueued = true
      return
    }
    this.visualVocabRefreshInFlight = true
    try {
      do {
        this.visualVocabRefreshQueued = false
        try {
          const verifyRes = await this.verifyMountManifestStatus()
          this.handleStartupVisualVocabStatus(verifyRes)
        } catch (err) {
          logger.debug(LogCategory.SYSTEM, '[OmniService] 视觉词表预热复核异常:', err)
        }
      } while (this.visualVocabRefreshQueued && this.visualVocabWarmingPending)
    } finally {
      this.visualVocabRefreshInFlight = false
      this.visualVocabRefreshQueued = false
    }
  }

  /**
   * 视觉槽启动三态非阻断处理（Spec v2.12 §3.3 / Ticket 08）：
   * - ok: 记录视觉可用并推进代际观测；
   * - stale: 保留进程不触发 stop()，异步调度一次本地优先对账（绝不连坐 /batch-embed-text）；
   * - missing / corrupt: 仅标记视觉不可用，绝不终止 Omni。
   */
  private getHostAppVersionSafe(): string | null {
    try {
      const { app } = require('electron')
      const ver = app?.getVersion?.()
      return typeof ver === 'string' && ver.trim() ? ver.trim() : null
    } catch {
      return null
    }
  }

  private notifyVisualTaggerRecovered(
    encoderId: number,
    expectedFingerprint?: string | null
  ): void {
    try {
      const {
        visualTaggerCoordinator
      } = require('../../analysis-queue-service/visual-tagger-coordinator')
      visualTaggerCoordinator?.markVisualTaggerHealthy?.(encoderId)
      const { databaseService } = require('../../database/database-service')
      const appVersion = this.getHostAppVersionSafe()
      const obs = databaseService?.observeTaggerHealthyOrFingerprintChangedTx?.(
        encoderId,
        expectedFingerprint ?? null,
        appVersion
      )
      if (obs?.bumped || obs?.appVersionChanged) {
        visualTaggerCoordinator?.resetBreakerForGeneration?.(obs.currentGeneration)
        visualTaggerCoordinator?.notifyRecoveryWake?.(encoderId, obs.currentGeneration, {
          includeNeedsAppUpdate: Boolean(obs.appVersionChanged || obs.previousGeneration === 0)
        })
      }
    } catch {
      // 单元测试未初始化 DB 时忽略
    }
  }

  public handleStartupVisualVocabStatus(verifyRes: {
    visualVocabStatus?: string
    visualVocab?: VisualVocabStatusTelemetry
    statusData?: Record<string, any>
  }): void {
    omniLifecycleHandleStartupVisualVocabStatus(this, verifyRes)
  }

  private async triggerStartupVisualReconcile(encoderId: number): Promise<void> {
    return omniLifecycleTriggerStartupVisualReconcile(this, encoderId)
  }

  /**
   * 独立视觉资产热重载入口（POST /api/v1/assets/reload），与 /api/v1/taxonomy/reload-policies 物理隔离
   */
  public async reloadVisualAssets(langOpt?: string): Promise<AssetsReloadResult> {
    return omniLauncherReloadVisualAssets(this, langOpt)
  }

  /**
   * 响应插件拓扑变更（激活、切换、卸载、后台修复完成）：
   * 重启 Omni 刷新单轨清单并执行真实能力探活；失败即抛出异常以触发上层状态/Epoch 回滚
   */
  public async handleTopologyChanged(opts: {
    moduleId?: string
    reason: string
    restartPolicy: 'restart' | 'ensure-running' | 'none'
    hotSwap?: HotSwapTopologyOptions
  }): Promise<void> {
    return omniLauncherHandleTopologyChanged(this, opts)
  }

  /**
   * 获取当前 Omni 进程的安全授权 Token (Spec §8 / v3.0 单令牌快照)
   * - Pro 模式下直接返回当前不可变代际快照的 sessionToken（不再读磁盘 run/omni.token）
   * - OSS 模式下沿用既有 tokenManager
   */
  public getOmniToken(): string | null {
    if (isProHandshakeEnabled()) {
      return this.currentSessionSnapshot?.sessionToken ?? null
    }
    return this.tokenManager?.readToken()?.token || null
  }

  public getCurrentSessionSnapshot(): ProSessionSnapshot | null {
    return this.currentSessionSnapshot
  }

  public getProAuthHeaders(targetUrl: string | URL): Record<string, string> {
    return buildProAuthHeaders(targetUrl, this.currentSessionSnapshot)
  }

  public getDecisionLoadState(): DecisionLoadState {
    return this.decisionLoadState
  }

  public publishSessionSnapshot(
    generation: number,
    baseUrl: string,
    sessionToken: string | null
  ): ProSessionSnapshot {
    const snap = createProSessionSnapshot(generation, baseUrl, sessionToken)
    this.currentSessionSnapshot = snap
    notifyProSessionSnapshotChange(snap, this.fatalProBindingError, url =>
      this.getProAuthHeaders(url)
    )
    return snap
  }
  public clearSessionSnapshotIfGeneration(exitedGen: number): void {
    if (this.currentSessionSnapshot && this.currentSessionSnapshot.generation === exitedGen) {
      this.currentSessionSnapshot = null
      notifyProSessionSnapshotChange(null, this.fatalProBindingError, url =>
        this.getProAuthHeaders(url)
      )
    }
  }

  /**
   * 同步注册火萤 Omni 热更新运行时适配器（由主进程初始化早期调用，先于一切换装与复检）
   * 关键：stop/start 前强制调用 invalidateExecutableProbeCache()，防止命中旧 cachedExecutableCandidates
   */
  public registerHotUpdateAdapter(): void {
    engineHotUpdateService.registerRuntimeAdapter('firefly-omni', {
      stop: async () => {
        this.invalidateExecutableProbeCache()
        await this.stop()
      },
      start: async () => {
        this.invalidateExecutableProbeCache()
        return this.start()
      },
      probe: () => this.checkHealth({ timeoutMs: 3000 }),
      isRunning: () =>
        Boolean(this.process && !this.process.killed && this.process.exitCode === null),
      getRunningExecutablePath: () => this.lastSpawnedExePath
    })
  }

  /**
   * 协调 Omni 停机 -> 切槽 -> 启动 -> checkHealth 探活，失败自动回滚随包基线。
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
    return engineHotUpdateService.hotSwapEngine('firefly-omni', targetSlot, opts)
  }

  /**
   * 两阶段停机协议：同步段先捕获身份并断开 SSE / watcher -> SIGTERM 优雅落盘（<=1.5s）-> taskkill /T /F + SIGKILL -> 按 pid/instanceId 撤销发现文件
   */
  public async stop(options?: { internal?: boolean }): Promise<void> {
    const resetDecisionRuntimeReady = (): void => {
      try {
        const { getDecisionRuntimeSingleton } =
          require('../../ai/decision-runtime-singleton') as typeof import('../../ai/decision-runtime-singleton')
        getDecisionRuntimeSingleton().setReady(false)
      } catch (decErr) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] 停机重置决策模型就绪态失败:', decErr)
      }
    }
    // 停机入口立即推进世代号并重置三态与决策模型就绪态，阻断异步停机窗口期内 in-flight /health 或 clusterDocuments 响应回写陈旧 loaded
    this.gemmaTextState = 'cold_uninitialized'
    this.hasConfirmedGemmaState = false
    this.gemmaStateEpoch += 1
    resetDecisionRuntimeReady()
    try {
      await omniLauncherStop(this, options)
    } finally {
      this.gemmaTextState = 'cold_uninitialized'
      this.hasConfirmedGemmaState = false
      this.gemmaStateEpoch += 1
      resetDecisionRuntimeReady()
    }
  }

  /**
   * 等待当前服务端口彻底释放（避免旧进程尚未完全退出时被误判为已存在而假活）
   */
  public async waitForPortReleased(limitMs: number = 3000): Promise<boolean> {
    return omniRestartWaitForPortReleased(this, limitMs)
  }

  /**
   * 优雅热重启 Omni 服务（档位变更、插件拓扑变化或异常恢复）
   */
  public async restart(): Promise<boolean> {
    return omniRestartRestart(this)
  }

  /**
   * 指数退避自愈重启
   */
  private async scheduleRestart(): Promise<void> {
    return omniRestartScheduleRestart(this)
  }

  /**
   * 获取本地缓存的 Omni EmbeddingGemma 文本塔三态
   */
  public getGemmaTextState(): GemmaTextState {
    return this.gemmaTextState
  }

  /**
   * 获取当前文本塔状态单调世代号（供异步请求发起前快照，防陈旧响应覆盖新 SSE 状态）
   */
  public getGemmaStateEpoch(): number {
    return this.gemmaStateEpoch
  }

  /**
   * 更新本地缓存的 EmbeddingGemma 文本塔三态，并置位已确认标记。
   * 当提供 expectedEpoch 且期间状态已被更新的 SSE/重置推进时，跳过陈旧写入。
   */
  public updateGemmaTextState(nextState: GemmaTextState, expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && expectedEpoch !== this.gemmaStateEpoch) {
      return
    }
    this.gemmaTextState = nextState
    this.hasConfirmedGemmaState = true
    this.gemmaStateEpoch += 1
  }

  /**
   * 覆写 SSE 状态事件应用逻辑：保序应用后同步消费合法 gemma_text_state
   */
  protected override applyStatusEvent(evt: OmniStatusEvent, targetBaseUrl: string): void {
    const prevInstanceId = this.lastAppliedInstanceId
    super.applyStatusEvent(evt, targetBaseUrl)
    if (this.lastStatusEvent !== evt) {
      return
    }
    if (isValidGemmaTextState(evt.gemma_text_state)) {
      this.updateGemmaTextState(evt.gemma_text_state)
    } else if (prevInstanceId && evt.instanceId && prevInstanceId !== evt.instanceId) {
      this.gemmaTextState = 'cold_uninitialized'
      this.hasConfirmedGemmaState = false
      this.gemmaStateEpoch += 1
    }
    if (isValidDecisionLoadState(evt.decisionLoadState)) {
      this.applyDecisionLoadState(evt.decisionLoadState)
    }
  }

  public applyDecisionLoadState(nextState: DecisionLoadState): void {
    this.decisionLoadState = nextState
    try {
      const { getDecisionRuntimeSingleton } =
        require('../../ai/decision-runtime-singleton') as typeof import('../../ai/decision-runtime-singleton')
      getDecisionRuntimeSingleton().setReady(nextState === 'ready')
    } catch (decErr) {
      logger.warn(LogCategory.SYSTEM, '[OmniService] SSE 同步决策模型就绪态失败:', decErr)
    }
    if (nextState === 'epoch_mismatch') {
      this.handleKeyEpochMismatch('decision_model_epoch_mismatch')
      try {
        const { modularResourceService } = require('../../modular-resource') as {
          modularResourceService?: Record<string, any>
        }
        const markRepair =
          modularResourceService?.markResourcePendingRepair ??
          modularResourceService?.markPendingRepair
        if (typeof markRepair === 'function') {
          for (const rid of [
            'decision-model-cpu-onnx-avx2',
            'decision-model-cpu-onnx-vnni',
            'decision-model-cpu-onnx-arm64'
          ]) {
            void Promise.resolve(
              markRepair.call(modularResourceService, rid, 'epoch_mismatch')
            ).catch(() => {})
          }
        }
      } catch {}
    }
  }

  /**
   * 服务健康探活（消费 gemma_text_state，向后兼容旧版无字段为 loaded，已确认态免疫单次抖动）
   */
  public async checkHealth(options?: {
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<boolean> {
    const epochBefore = this.gemmaStateEpoch
    try {
      const timeoutMs = options?.timeoutMs ?? 1000
      const res = await this.omniFetch(`${this.baseUrl}/health`, {
        kind: 'probe',
        timeoutMs,
        signal: options?.signal,
        internal: true
      })
      if (res.ok) {
        let data: Record<string, any> | null = null
        try {
          data = (await res.json()) as Record<string, any> | null
        } catch {
          data = null
        }
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          if (typeof data.version === 'string') {
            this.cachedVersion = data.version
          }
          if (isValidGemmaTextState(data.gemma_text_state)) {
            this.updateGemmaTextState(data.gemma_text_state, epochBefore)
          } else if (data.gemma_text_state === undefined) {
            // 旧版 Omni /health 无该字段时向后兼容置 'loaded'
            this.updateGemmaTextState('loaded', epochBefore)
          } else {
            logger.warn(
              LogCategory.SYSTEM,
              `[OmniService] /health 返回非法 gemma_text_state=${String(data.gemma_text_state)}，保留当前状态: ${this.gemmaTextState}`
            )
          }
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            `[OmniService] /health 2xx 响应体非有效 JSON 对象，保留当前文本塔状态: ${this.gemmaTextState}`
          )
        }
        return true
      }
      if (this.hasConfirmedGemmaState) {
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] /health 返回非 2xx (HTTP ${res.status})，保留上次已确认文本塔状态: ${this.gemmaTextState}`
        )
      }
      return false
    } catch (err: any) {
      if (this.hasConfirmedGemmaState) {
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] /health 探活瞬时异常，保留上次已确认文本塔状态 (${this.gemmaTextState}):`,
          err?.message || err
        )
      }
      return false
    }
  }

  /**
   * 向 Omni 引擎同步最新配置 (ENABLE_IMAGE_OCR, ENABLE_DOCUMENT_OCR, OCR_MODEL_SIZE 等)
   */
  public async syncConfigFromDesktop(): Promise<boolean> {
    return omniLifecycleSyncConfigFromDesktop(this)
  }

  /**
   * 卸载指定插槽的模型（释放 Windows 文件句柄）
   */
  public async unloadSlot(slot: string): Promise<boolean> {
    return omniLifecycleUnloadSlot(this, slot)
  }

  /**
   * 语言切换后通知 Omni 重载只读 SQLite 连接
   * POST /api/reconnect { dbPath } (ADR-0035 §8.4 双消费者热重连契约)
   */
  public async reconnect(dbPath: string): Promise<boolean> {
    return omniLifecycleReconnect(this, dbPath)
  }

  /**
   * 侧通道业务请求异常后的统一自愈判定入口（委托 mount-verify-classify::shouldTriggerRestartOnFetchError）
   */
  private shouldRestartAfterFetchError(
    error: unknown,
    signalAborted = false,
    httpStatus?: number | null,
    generationBefore?: number
  ): boolean {
    const hasHttpStatus = typeof httpStatus === 'number' && Number.isFinite(httpStatus)
    const generationChanged =
      typeof generationBefore === 'number' && generationBefore !== this.currentGeneration
    // 优雅热重启（如后台可选插件静默激活触发的 topology restart）会短暂 SIGTERM 旧进程；
    // 若在途请求因此中断（无论是重启仍在进行中，还是重启刚完成导致代际已切换），均允许等待重启就绪并重试一次。
    if (this.restartPromise || (generationChanged && !this.isIntentionalStopping)) {
      return !signalAborted && !hasHttpStatus
    }
    if (this.isIntentionalStopping) {
      return false
    }
    return shouldTriggerRestartOnFetchError({
      error,
      signalAborted,
      httpStatus,
      processAlive: this.hasLiveManagedProcess() || this.isAdoptedPidAlive(),
      withinStartupGrace: this.isWithinStartupGrace()
    })
  }

  /**
   * 提取文件全量信息 (元数据, Magika, Markdown, EXIF, 音视频标签)
   */
  public async extract(
    filePath: string,
    options?: OmniExtractOptions
  ): Promise<OmniExtractionResponse | null> {
    return omniMediaExtract(this, filePath, options)
  }

  /**
   * 统一通过 Omni 引擎提取全量 ExifTool/媒体/文档元数据 (供属性面板与分析流水线使用)
   */
  public async extractMetadataFull(filePath: string): Promise<Record<string, any>> {
    return omniMediaExtractMetadataFull(this, filePath)
  }

  /**
   * GPS 经纬度逆地理编码: POST /api/geo/reverse (对接 omni-geo 微服务)
   */
  public async reverseGeo(
    pointsOrLat: OmniGeoReversePoint[] | number,
    lonOrLang?: number | string,
    optionalLang?: string
  ): Promise<OmniGeoReverseResponse | null> {
    return omniMediaReverseGeo(this, pointsOrLat, lonOrLang, optionalLang)
  }

  /**
   * 获取 Magika 分类信息 (与历史 Node.js Magika 返回格式 100% 对齐)
   */
  public async identifyMagika(filePath: string): Promise<MagikaFileCategory | null> {
    return omniMediaIdentifyMagika(this, filePath)
  }

  /**
   * 获取多模态文件首页/关键帧高清封面图 (WebP/Image Buffer)
   * 接口: GET /api/cover?path=...
   * 支持 PDF, PSD, 视频 (MP4/MKV/MOV/AVI/WEBM), SVG, EPUB 等格式由 Omni Rust 引擎直接零拷贝渲染为 WebP
   * 不支持的格式服务端返回 204，此处直接返回 null 并平滑降级
   */
  public async getFileCover(
    filePath: string,
    options?: {
      skipIfExistsPath?: string
      skipIfExists?: boolean
      enableOfficeCover?: boolean
    }
  ): Promise<Buffer | null> {
    return omniMediaGetFileCover(this, filePath, options)
  }

  /**
   * 获取最近一次由 Omni 引擎执行封面提取的物理耗时 (毫秒)
   * 若指定 forFilePath，则精准返回该文件的耗时并即焚（防止后续未调用封面提取的文件污染），
   * 若未指定，则降级返回全局 lastCoverDurationMs（兼容旧调用）。
   */
  public getLastCoverDurationMs(forFilePath?: string): number | undefined {
    if (forFilePath) {
      const resolved = path.resolve(forFilePath)
      const duration = this.coverDurationMap.get(resolved)
      if (duration !== undefined) {
        this.coverDurationMap.delete(resolved)
        return duration
      }
      return undefined
    }
    return this.lastCoverDurationMs
  }

  /**
   * 兼容别名：获取 PDF 封面图
   */
  public async getPdfCover(filePath: string): Promise<Buffer | null> {
    return omniMediaGetPdfCover(this, filePath)
  }

  /**
   * 原生多模态感知 (单点聚合: 元数据 + NTFS ADS + 频域水印/打码 + CLIP + SenseVoice ASR + 逆地理)
   * POST /api/perceive
   */
  public async perceive(
    filePath: string,
    options?: OmniPerceptionOptions
  ): Promise<OmniPerceptionResponse | null> {
    return omniMediaPerceive(this, filePath, options)
  }

  /**
   * 单指标：音频转文本 (SenseVoice ASR)
   * POST /api/audio/transcribe
   */
  public async transcribeAudio(
    filePath: string,
    options?: { language?: string; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<OmniAudioTranscribeResponse | null> {
    return omniMediaTranscribeAudio(this, filePath, options)
  }

  /**
   * 单指标：转换标准音频并降噪 (16kHz, mono, pcm_s16le WAV)
   * POST /api/audio/convert
   */
  public async convertToStandardAudio(
    filePath: string,
    durationSeconds?: number,
    timeoutMs: number = 60000
  ): Promise<OmniAudioConvertResponse | null> {
    return omniMediaConvertToStandardAudio(this, filePath, durationSeconds, timeoutMs)
  }

  /**
   * 统一解析 Omni 感知/视觉接口非 2xx 响应为强类型 `OmniPerceptionHttpError`
   */
  private async parsePerceptionHttpError(
    res: Response,
    endpointLabel: string,
    elapsedMs?: number
  ): Promise<OmniPerceptionHttpError> {
    return omniMediaParsePerceptionHttpError(this, res, endpointLabel, elapsedMs)
  }

  /**
   * 单指标：提取视觉标签 (CLIP 图像特征向量)
   * POST /api/vision/tags
   */
  public async extractVisualTags(
    filePath: string,
    options?: { language?: string; topK?: number; timeoutMs?: number }
  ): Promise<string[] | null> {
    return omniAiExtractVisualTags(this, filePath, options)
  }

  /**
   * 单指标：图像水印与打码频域检测
   * POST /api/vision/inspect
   */
  public async inspectVision(
    filePath: string,
    timeoutMs: number = 10000
  ): Promise<OmniVisionInspectResponse | null> {
    return omniAiInspectVision(this, filePath, timeoutMs)
  }

  /**
   * 单指标：文件系统 NTFS ADS 来源追踪 (Zone.Identifier)
   * POST /api/fs/ads
   */
  public async inspectAds(
    filePath: string,
    timeoutMs: number = 5000
  ): Promise<OmniFsAdsResponse | null> {
    return omniAiInspectAds(this, filePath, timeoutMs)
  }

  /**
   * 工业级混合检索：批量写入双轨索引 (USearch 密集向量 + Tantivy BM25)
   * POST /api/search/index
   */
  public async indexDocuments(
    documents: OmniIndexedDocument[],
    timeoutMs: number = 30000
  ): Promise<OmniIndexResponse | null> {
    return omniAiIndexDocuments(this, documents, timeoutMs)
  }

  /**
   * 工业级混合检索：双轨混合检索与加权 RRF 融合打分 + 规则重排
   * POST /api/search/hybrid
   */
  public async searchHybrid(
    options: {
      queryText?: string
      queryEmbedding?: number[]
      topK?: number
    },
    timeoutMs: number = 10000
  ): Promise<OmniHybridSearchResponse | null> {
    return omniAiSearchHybrid(this, options, timeoutMs)
  }

  /**
   * 约束层次凝聚聚类 (HAC) 与提示词向量引导多级目录自动归档
   * POST /api/search/cluster
   */
  public async clusterDocuments(
    options: {
      documents?: OmniClusterDocument[]
      prompt?: string
      promptEmbedding?: number[]
      /** 当前嵌入档位：classic_light (bekko 384d) | gemma_unified (MRL 256/512/768d) */
      embeddingProfile?: string
      /** 当前目标向量维度；缺省时由 Omni 端按档位与服务器配置自适应 */
      embeddingDim?: number
      distanceThreshold?: number
      /** 可选两级分辨率粗聚 L1 距离阈值（标签聚类传 0.55，配合 distanceThreshold=0.38 细切 L2） */
      coarseDistanceThreshold?: number
      maxLeafSize?: number
      maxDepth?: number
      maxRootDirectories?: number
      maxSubdirectories?: number
      similarityFloor?: number
      similarityStep?: number
      clusteringMode?: ClusteringMode
      /** V3 §3.1：会话级 Dendrogram 缓存键 */
      cacheKey?: string
      /** V3 §3.2：是否显式启用视觉/物理属性标签 */
      includeAttributeKeywords?: boolean
      /** V3 §3.3：扩展禁用命名词表 */
      bannedNamingLemmas?: string[]
      /** Phase 1A：最小成簇成员数（标签聚类传 2；缺省沿用 Omni 默认规则） */
      minClusterSize?: number
      /** Phase 1A：是否禁用多视图关键词 Jaccard 距离惩罚（标签聚类传 true，消除单标签 +0.25 偏置） */
      disableKeywordJaccard?: boolean
      /** Phase 1A：Balanced 模式全部分散时是否允许打包成单个全局兜底巨簇（标签聚类传 false） */
      allowSingleFallbackCluster?: boolean
      /** Phase 2：是否对批次主向量执行 All-but-the-Top 轻量均值中心化 */
      enableMeanCentering?: boolean
      /** Phase 2：命名策略（'keyword_consensus' | 'ontology_medoid'） */
      namingStrategy?: 'keyword_consensus' | 'ontology_medoid'
      /** V3 §5.2：半监督 Must-Link / Cannot-Link 约束对 */
      constraints?: {
        mustLink: Array<[string, string]>
        cannotLink: Array<[string, string]>
      }
      /** 是否启用原始空间有门禁二轮原型吸收（泛维度标签聚类传 true） */
      enableGuardedAbsorption?: boolean
      /** 二轮原型吸收最低原始空间余弦相似度（默认 0.60） */
      guardedAbsorptionMinSimilarity?: number
      /** 文本塔已被空闲驱逐时跳过本次聚类（透传 X-Omni-Skip-If-Evicted: 1，防止后台 SWR 误唤醒） */
      skipIfEvicted?: boolean
      /** 单次请求允许用于 JIT 向量补全的软时间预算（毫秒），超出时主动中止并返回 partialTimeout */
      jitBudgetMs?: number
    },
    timeoutMs: number = 30000,
    skipEnsureRunning: boolean = false,
    signal?: AbortSignal
  ): Promise<OmniClusterResponse | null> {
    return omniAiClusterDocuments(this, options, timeoutMs, skipEnsureRunning, signal)
  }

  /**
   * 创建内存聚类预热会话: POST /api/search/cluster/session/create
   */
  public async createClusterSession(
    options: OmniClusterSessionCreateRequest = {},
    timeoutMs: number = 15000,
    signal?: AbortSignal
  ): Promise<OmniClusterSessionCreateResponse | null> {
    return omniAiCreateClusterSession(this, options, timeoutMs, signal)
  }

  /**
   * 追加并分批量化预热会话向量: POST /api/search/cluster/session/append
   */
  public async appendClusterSession(
    options: OmniClusterSessionAppendRequest,
    timeoutMs: number = 60000,
    signal?: AbortSignal
  ): Promise<OmniClusterSessionAppendResponse | null> {
    return omniAiAppendClusterSession(this, options, timeoutMs, signal)
  }

  /**
   * 执行预热会话 HAC 建树: POST /api/search/cluster/session/run
   */
  public async runClusterSession(
    options: OmniClusterSessionRunRequest,
    timeoutMs: number = 120000,
    signal?: AbortSignal
  ): Promise<OmniClusterResponse | null> {
    return omniAiRunClusterSession(this, options, timeoutMs, signal)
  }

  /**
   * 幂等销毁预热会话: DELETE /api/search/cluster/session/:id
   */
  public async deleteClusterSession(sessionId: string, timeoutMs: number = 5000): Promise<boolean> {
    return omniAiDeleteClusterSession(this, sessionId, timeoutMs)
  }

  /**
   * OpenHowNet 语义描述查询与自然语言描述句合成 (支柱 3)
   * POST /api/hownet/describe
   */
  public async describeHowNet(
    word: string,
    timeoutMs: number = 5000
  ): Promise<OmniHowNetDescribeResult | null> {
    return omniAiDescribeHowNet(this, word, timeoutMs)
  }

  /**
   * 获取当前生效的嵌入模型档位 (classic_light | gemma_unified)
   */
  public async getEmbeddingProfile(): Promise<'classic_light' | 'gemma_unified'> {
    return omniAiGetEmbeddingProfile(this)
  }

  /**
   * Tier 1 端侧纯 CPU 文本特征与 384 维向量提取 (支柱 4)
   * POST /api/text/analyze
   */
  public async analyzeText(
    text: string,
    options?: { fileName?: string; mtime?: string },
    timeoutMs: number = 10000
  ): Promise<OmniTextAnalysisResult | null> {
    return omniAiAnalyzeText(this, text, options, timeoutMs)
  }

  /**
   * 原生多模态敏感内容鉴别 (POST /api/text/nsfw)
   * 同时支持纯文本 (FastText + nsfw-l3)、本地文件 (图片/文档) 与 Base64 图片 (nsfw-mobilenetv2)，
   * 覆盖 暴恐 / 涉政 / 违规 / 色情 / 辱骂 / 血腥 等多维鉴别。
   */
  public async assertNsfw(
    params: {
      text?: string
      filePath?: string
      imageBase64?: string
      language?: string
    },
    timeoutMs: number = 30000
  ): Promise<{
    success: boolean
    is_sensitive: boolean
    status: 'clean' | 'flagged' | 'skipped'
    tags: string[]
    sensitive_types: string[]
    content_rating?: string | null
    nsfw_probs?: number[] | null
    supported_dimensions?: string[]
  } | null> {
    return omniAiAssertNsfw(this, params, timeoutMs)
  }

  /**
   * 语义标签父级推荐与物化路径推导 (POST /api/taxonomy/resolve-parent)
   */
  public async resolveTaxonomyParent(
    params: {
      tagName: string
      language?: string
      contextHint?: string
    },
    timeoutMs: number = 300
  ): Promise<OmniResolveParentResponse | null> {
    return omniAiResolveTaxonomyParent(this, params, timeoutMs)
  }

  /** 批量鉴别标签受控语义本体与祖先继承链（1500ms 悲观熔断） */
  public async inspectControlledTags(
    items: InspectControlledTagItem[],
    language: string = 'zh-CN',
    timeoutMs: number = 1500
  ): Promise<InspectControlledTagsResponse> {
    return omniAiInspectControlledTags(this, items, language, timeoutMs)
  }

  /** 解析当前激活的多模态嵌入画像档位与向量维度 (Spec §3.2.1) */
  public async resolveEmbeddingTarget(options?: {
    skipAutoStart?: boolean
  }): Promise<{ profile: 'classic_light' | 'gemma_unified'; dim: number }> {
    return omniAiResolveEmbeddingTarget(this, options)
  }

  /** 批量计算文本特征向量 (POST /api/v1/vector/batch-embed-text) */
  public async batchEmbedText(
    texts: string[],
    options?: {
      profile?: string
      dim?: number
      timeoutMs?: number
      skipAutoStart?: boolean
      signal?: AbortSignal
    }
  ): Promise<{
    vectors: number[][]
    count: number
    dim: number
    profile: string
    durationMs: number
  }> {
    return omniAiBatchEmbedText(this, texts, options)
  }

  /** 基础引擎真实推理探活冒烟自检协议 */
  public async runSmokeTest(payload: {
    profile: 'classic_light' | 'gemma_unified'
    model_paths?: Record<string, string>
    test_tokens?: string[]
    timeoutMs?: number
  }): Promise<{ success: boolean; latency_ms?: number; error?: string; errorCode?: string }> {
    return omniAiRunSmokeTest(this, payload)
  }
}

export const omniService: OmniService = new Proxy({} as OmniService, {
  get(_target, prop) {
    const inst = OmniService.getInstance()
    const val = Reflect.get(inst as any, prop, inst)
    return typeof val === 'function' ? val.bind(inst) : val
  },
  set(_target, prop, value) {
    const inst = OmniService.getInstance()
    return Reflect.set(inst as any, prop, value, inst)
  },
  has(_target, prop) {
    return prop in OmniService.getInstance()
  },
  getPrototypeOf() {
    return Reflect.getPrototypeOf(OmniService.getInstance())
  },
  ownKeys() {
    return Reflect.ownKeys(OmniService.getInstance())
  },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(OmniService.getInstance(), prop)
    return desc ? { ...desc, configurable: true } : undefined
  },
  defineProperty(_target, prop, descriptor) {
    return Reflect.defineProperty(OmniService.getInstance(), prop, descriptor)
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(OmniService.getInstance(), prop)
  }
})

// 向 ResourceArbiter 延迟注册 Omni 端点与 Token 读取器，避免反向静态依赖拉入 electron.app
registerOmniEndpointProvider(omniService)
