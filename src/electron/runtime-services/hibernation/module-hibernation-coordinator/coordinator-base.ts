import { logger, LogCategory } from '@firefly/shared'
import { getEditionPolicy } from '../../../../shared/edition'
import { getRegisteredAvEnhanceRuntime } from '../../ai/av-enhance-runtime-registry'
import { LeaseRegistry } from '../lease-registry'
import { MemoryProbe, memoryProbe } from '../memory-probe'
import { IModuleRuntimeStore, moduleRuntimeStore } from '../module-runtime-store'
import {
  AsyncMutex,
  CRASH_BREAKER_THRESHOLD,
  CRASH_WINDOW_MS,
  DrainTransactionContext,
  GateQueueWaiter,
  HIBERNATABLE_TARGET_CATALOG,
  HibernationGateAbortedError,
  HibernationSnapshot,
  IEngineBridgeService,
  InFlightPhysicalOp,
  InflightLoad,
  IPowerMonitorService,
  LIFECYCLE_OWNER_MAX_TTL_MS,
  LifecycleOperation,
  LifecycleToken,
  ModuleRuntimeState,
  ProcessTreeIdentity,
  STABLE_RESIDENT_RESET_MS,
  StoppingTaskEntry,
  SuppressedStoppingIdentityEntry,
  SwapCancelContext,
  TargetCancelIntentEntry
} from '../types'
import type { ModuleHibernationCoordinatorOptions, OmniLifecycleProvider } from './types'

export abstract class ModuleHibernationCoordinatorBase {
  abstract onClusterActivityChanged(clusterId: 'analysis_suite' | 'tts_media'): void
  abstract setupPowerMonitorIntegration(pm?: IPowerMonitorService): void
  abstract triggerSnapshotBroadcast(): void
  abstract clearDrain(targetId: string, ctx?: DrainTransactionContext): void
  abstract getIdentityKey(identity: ProcessTreeIdentity): string
  protected readonly runtimeStore: IModuleRuntimeStore
  protected leaseRegistryInstance?: LeaseRegistry
  protected readonly memoryProbe: MemoryProbe
  protected engineBridgeServiceInstance?: IEngineBridgeService
  protected readonly onClusterActivityChangedCb?: (
    clusterId: 'analysis_suite' | 'tts_media'
  ) => void
  protected readonly coldStartTimeoutMsProvider?: (targetId?: string) => number

  /** 各目标当前代际 Fencing 计数器: targetId -> epoch */
  protected readonly targetEpochs = new Map<string, number>()
  /** 各目标当前生命周期活动所有者 (SSOT): targetId -> LifecycleToken */
  protected readonly activeLifecycleOwner = new Map<string, LifecycleToken>()

  /** 在途物理操作索引 (SSOT 以 opId 为键): opId -> InFlightPhysicalOp */
  protected readonly activeInFlightOps = new Map<string, InFlightPhysicalOp>()
  /** 全局抑制停止条目 (以 targetId_pid_startTime 为键): identityKey -> entry */
  protected readonly globalSuppressedStoppingIdentities = new Map<
    string,
    SuppressedStoppingIdentityEntry
  >()
  /** 取消意图条目: targetId -> TargetCancelIntentEntry */
  protected readonly targetCancelIntent = new Map<string, TargetCancelIntentEntry>()
  /** 内存门闩快速判定缓存: targetId -> boolean */
  protected readonly blockedUnloadCache = new Map<string, boolean>()

  /**
   * 当前活跃分析任务是否真正需要 ASR 常驻（由 acquireAsrActiveLease() 引用计数与 5s 宽限期驱动）。
   * 关闭 ASR 的工作区即便在跑音视频，对账器也严禁据此把 asr-sensevoice-onnx 标为 resident。
   */
  protected asrExpectedActive = false
  protected asrLeaseCount = 0
  protected asrGraceTimer: ReturnType<typeof setTimeout> | null = null
  protected static readonly ASR_LEASE_GRACE_MS = 5_000

  /** 崩溃滑动窗口与稳定驻留计时字典 */
  protected readonly lastCrashAtMap = new Map<string, number>()
  protected readonly residentSinceMap = new Map<string, number>()

  /** 换型与停机在途上下文跟踪集合与字典 */
  protected readonly swapCancelContexts = new Map<string, SwapCancelContext>()
  protected readonly targetStoppingIdentity = new Map<string, string>() // targetId -> identityKey
  protected readonly pendingSwapDraining = new Set<string>()

  /** 引擎生命周期全局互斥锁 (Ticket 08: 保护换型事务与取消协作) */
  protected readonly engineLifecycleMutex = new AsyncMutex()
  /** 换型引用计数持有集: targetId -> count */
  protected readonly swapHoldCount = new Map<string, number>()
  /** 处于换型锁定中的目标集合 */
  protected readonly swappingTargets = new Set<string>()

  /** per-target 停机串行化互斥锁: targetId -> AsyncMutex */
  protected readonly targetStoppingMutex = new Map<string, AsyncMutex>()
  /** 停机在途任务索引: identityKey -> StoppingTaskEntry */
  protected readonly activeStoppingTasksByIdentity = new Map<string, StoppingTaskEntry>()
  /** 活跃中的停机任务清理句柄集合 (P2-5 统一防泄漏) */
  protected readonly stoppingCleanups = new Set<() => void>()

  /** 单飞加载在途屏障索引 (Ticket 07): targetId -> InflightLoad */
  protected readonly inflightLoads = new Map<string, InflightLoad>()
  protected readonly inflightCapturedGenerations = new Map<string, number>()
  protected nextAttemptId = 0
  protected observedGeneration = 0
  protected omniLifecycleProvider?: OmniLifecycleProvider

  /** Gate 阶段 2 分桶等待者队列 (Ticket 09): targetId -> GateQueueWaiter[] */
  protected readonly gateWaiters = new Map<string, GateQueueWaiter[]>()
  /** 在途两阶段排空事务上下文 (Ticket 09): targetId -> DrainTransactionContext */
  protected readonly activeDrain = new Map<string, DrainTransactionContext>()

  /** 群组空闲倒计时与宽限计时字典 (Ticket 09) */
  protected readonly clusterIdleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  protected readonly clusterGraceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  protected readonly clusterIdleStartTime = new Map<string, number>()
  protected powerMonitorServiceInstance?: IPowerMonitorService
  protected analysisQueueServiceInstance?: any
  protected ttsActiveChecker?: () => boolean
  protected avEnhanceActiveChecker?: () => boolean
  protected subtitleActiveChecker?: () => boolean
  protected readonly lazyLoadAttempted = {
    engineBridge: false,
    analysisQueue: false,
    tts: false
  }
  protected readonly getSystemIdleTimeProvider?: () => number
  protected readonly getFreeMemoryProvider?: () => number
  protected readonly getTotalMemoryProvider?: () => number

  /** 快照变更监听与节流广播状态（统一置于基类，防 ESNext 构造期子类字段覆写） */
  protected readonly snapshotListeners = new Set<(snapshot: HibernationSnapshot) => void>()
  protected snapshotBroadcastTimer?: ReturnType<typeof setTimeout>
  /** Omni 端侧模型实时态对账节流与单飞状态 */
  protected lastOmniLiveReconcileAt = 0
  protected omniLiveReconcilePromise: Promise<void> | null = null

  constructor(options?: ModuleHibernationCoordinatorOptions) {
    this.runtimeStore = options?.runtimeStore ?? moduleRuntimeStore
    this.leaseRegistryInstance =
      options?.leaseRegistry ??
      new LeaseRegistry({
        onClusterActivityChanged: clusterId => {
          this.onClusterActivityChanged(clusterId)
        },
        onLeaseExpired: lease => {
          this.leaseRegistryInstance?.forceRelease(lease.leaseId, { notifyActivity: true })
        }
      })
    this.memoryProbe = options?.memoryProbe ?? memoryProbe
    this.engineBridgeServiceInstance = options?.engineBridgeService
    this.omniLifecycleProvider = options?.omniLifecycle
    this.onClusterActivityChangedCb = options?.onClusterActivityChanged
    this.coldStartTimeoutMsProvider = options?.coldStartTimeoutMsProvider
    this.powerMonitorServiceInstance = options?.powerMonitorService
    this.getSystemIdleTimeProvider = options?.getSystemIdleTime
    this.getFreeMemoryProvider = options?.getFreeMemory
    this.getTotalMemoryProvider = options?.getTotalMemory

    if (options?.powerMonitorService) {
      this.setupPowerMonitorIntegration(options.powerMonitorService)
    }
  }

  /** 注入 Omni 生命周期提供者（ensureRunning / getGeneration） */
  setOmniLifecycleProvider(provider: OmniLifecycleProvider): void {
    this.omniLifecycleProvider = provider
  }

  /** 注入或绑定租约中心引用 */
  setLeaseRegistry(leaseRegistry: LeaseRegistry): void {
    this.leaseRegistryInstance = leaseRegistry
  }

  /** 获取底层租约中心 */
  getLeaseRegistry(): LeaseRegistry | undefined {
    return this.leaseRegistryInstance
  }

  /** 注入或绑定引擎桥接服务引用 */
  setEngineBridgeService(service: IEngineBridgeService): void {
    this.engineBridgeServiceInstance = service
  }

  /** 注入或绑定分析队列服务引用（避免打包态动态 require 失效） */
  setAnalysisQueueService(service: any): void {
    this.analysisQueueServiceInstance = service
  }

  /** 注入或绑定 TTS 活跃状态查询函数（避免打包态动态 require 失效） */
  setTtsActiveChecker(checker: () => boolean): void {
    this.ttsActiveChecker = checker
  }

  /** 注入或绑定 WeMM 影音深度增强活跃状态查询函数（用于防空闲/锁屏误杀引擎） */
  setAvEnhanceActiveChecker(checker: () => boolean): void {
    this.avEnhanceActiveChecker = checker
  }

  /** 注入或绑定实时字幕 P0 活跃状态查询函数（用于防空闲/锁屏误杀 AI 引擎与 ASR 模型） */
  setSubtitleActiveChecker(checker: () => boolean): void {
    this.subtitleActiveChecker = checker
  }

  /**
   * 检查当前是否存在活跃的实时字幕 P0 会话或泵送任务。
   * 仅作只读探查，绝不触发懒初始化或抛错。
   */
  protected isSubtitleActive(): boolean {
    if (!this.subtitleActiveChecker) return false
    try {
      return Boolean(this.subtitleActiveChecker())
    } catch {
      return false
    }
  }

  /**
   * 检查当前是否存在活跃的 WeMM 影音深度增强波次或在途插件安装/卸载任务。
   * 仅作只读探查，绝不触发懒初始化或抛错。
   */
  protected isAvEnhanceActive(): boolean {
    if (this.avEnhanceActiveChecker) {
      try {
        if (this.avEnhanceActiveChecker()) return true
      } catch {
        // ignore checker error
      }
    }
    try {
      if (getRegisteredAvEnhanceRuntime()?.isWaveActive?.()) {
        return true
      }
    } catch {
      // isolated test environment
    }
    return false
  }

  /** 获取底层引擎桥接服务（未显式注入时走 ESM 动态 import 异步兜底，避免 Vite 打包态 CJS require 失效） */
  getEngineBridgeService(): IEngineBridgeService | undefined {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return undefined
    }
    if (!this.engineBridgeServiceInstance && !this.lazyLoadAttempted.engineBridge) {
      this.lazyLoadAttempted.engineBridge = true
      void import('../../engine-bridge')
        .then(({ engineBridgeService }) => {
          if (engineBridgeService && !this.engineBridgeServiceInstance) {
            this.engineBridgeServiceInstance = engineBridgeService
            logger.info(
              LogCategory.SYSTEM,
              '[HibernationDiag] 成功异步注入 engineBridgeService 单例'
            )
          }
        })
        .catch(err => {
          logger.warn(LogCategory.SYSTEM, '[HibernationDiag] 懒加载 engineBridgeService 失败:', err)
        })
    }
    return this.engineBridgeServiceInstance
  }

  /**
   * 外部服务通知：模块已独立启动并常驻内存
   *
   * 适用场景：engine-bridge / omni-service 在自主启动模块后（未经过 withHibernationGate），
   * 通过此接口将实际运行状态同步至 runtimeStore，避免 UI 仍显示「已休眠」的状态撒谎。
   *
   * @param targetId   HIBERNATABLE_TARGET_CATALOG 中的模块 ID（如 'firefly-ai-engine', 'tts-m5-onnx'）
   * @param residentBytes  已知内存占用字节数（可选，0 或未传则不更新）
   */
  /**
   * 声明当前活跃分析任务是否需要 ASR 常驻（保留向后兼容；新代码统一使用 `acquireAsrActiveLease()`）。
   */
  setAsrExpectedActive(active: boolean): void {
    this.asrExpectedActive = active
  }

  /**
   * 获取有所有权的 ASR 活跃期望租约（Spec §2.1 / §3.1）。
   * - 支持批次预热窗口与单文件处理并行叠加引用计数；
   * - `release()` 幂等；计数归零时内置 5s 释放宽限期，期间若新窗口/文件续租则自动续期取消卸载。
   */
  acquireAsrActiveLease(): { release: () => void } {
    if (this.asrGraceTimer) {
      clearTimeout(this.asrGraceTimer)
      this.asrGraceTimer = null
    }
    this.asrLeaseCount += 1
    this.asrExpectedActive = true
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        this.asrLeaseCount = Math.max(0, this.asrLeaseCount - 1)
        if (this.asrLeaseCount === 0) {
          if (this.asrGraceTimer) {
            clearTimeout(this.asrGraceTimer)
          }
          this.asrGraceTimer = setTimeout(() => {
            this.asrGraceTimer = null
            if (this.asrLeaseCount === 0) {
              this.asrExpectedActive = false
            }
          }, ModuleHibernationCoordinatorBase.ASR_LEASE_GRACE_MS)
          this.asrGraceTimer.unref?.()
        }
      }
    }
  }

  notifyModuleResident(targetId: string, residentBytes?: number): void {
    if (!getEditionPolicy().hasCapability('generative_llm') && targetId === 'firefly-ai-engine') {
      return
    }
    logger.debug(
      LogCategory.SYSTEM,
      `[HibernationDiag] notifyModuleResident 收到调用: targetId=${targetId}, residentBytes=${residentBytes ?? 'unknown'}`
    )
    const rt = this.runtimeStore.get(targetId)
    if (!rt) {
      // 目标 ID 不在目录中，静默忽略（无需 warn，防止外部误传 ID 刷日志）
      return
    }
    const meta = HIBERNATABLE_TARGET_CATALOG[targetId]
    const effectiveBytes =
      residentBytes && residentBytes > 0
        ? residentBytes
        : rt.residentBytes && rt.residentBytes > 0
          ? rt.residentBytes
          : (meta?.estimatedMemoryBytes ?? 250 * 1024 * 1024)

    if (rt.state === 'resident') {
      // 已经是常驻状态：仅当内存字节数或采样发生实质变化时才触发快照广播，避免探活心跳导致高频刷屏与无效 IPC 推送
      const bytesChanged = rt.residentBytes !== effectiveBytes
      const needsSample = !rt.residentSample || rt.residentSample.bytes <= 0
      this.runtimeStore.update(targetId, d => {
        d.residentBytes = effectiveBytes
        d.lastActiveTimestamp = Date.now()
        if (!d.residentSample || d.residentSample.bytes <= 0) {
          d.residentSample = {
            bytes: effectiveBytes,
            sampleSeq: (d.residentSample?.sampleSeq ?? 0) + 1,
            sampledAt: Date.now(),
            modelGeneration: d.modelGeneration,
            kind: d.effectiveMemoryKind ?? d.defaultMemoryKind
          }
        }
      })
      if (bytesChanged || needsSample) {
        this.triggerSnapshotBroadcast()
      }
      return
    }
    this.runtimeStore.update(targetId, d => {
      d.state = 'resident'
      d.residentBytes = effectiveBytes
      // 重新常驻后清空历史休眠释放快照，防止后续非休眠手动停服误沿用旧释放记录
      d.lastReleased = undefined
      d.lastReleasedBytes = undefined
      // 同时固化实测采样以满足 memory-gauges 核验规则，消除“确认中”误报
      d.residentSample = {
        bytes: effectiveBytes,
        sampleSeq: (d.residentSample?.sampleSeq ?? 0) + 1,
        sampledAt: Date.now(),
        modelGeneration: d.modelGeneration,
        kind: d.effectiveMemoryKind ?? d.defaultMemoryKind
      }
      d.lastActiveTimestamp = Date.now()
    })
    logger.info(
      LogCategory.SYSTEM,
      `[HibernationDiag] 外部通知：模块已常驻内存 targetId=${targetId}, residentBytes=${effectiveBytes}`
    )
    this.triggerSnapshotBroadcast()
  }

  /**
   * 外部服务通知：模块已独立关闭并释放内存
   *
   * 适用场景：engine-bridge 引擎停止、omni-service TTS 卸载等场景，
   * 通过此接口将状态同步回 runtimeStore，确保 UI 准确反映已休眠/已释放。
   *
   * @param targetId        HIBERNATABLE_TARGET_CATALOG 中的模块 ID
   * @param lastReleasedBytes  本次释放的内存字节数（可选）
   */
  notifyModuleHibernated(targetId: string, lastReleasedBytes?: number): void {
    logger.debug(
      LogCategory.SYSTEM,
      `[HibernationDiag] notifyModuleHibernated 收到调用: targetId=${targetId}, lastReleasedBytes=${lastReleasedBytes ?? 'unknown'}`
    )
    const rt = this.runtimeStore.get(targetId)
    if (!rt) {
      return
    }
    if (rt.state === 'hibernated') {
      // 已经是休眠状态，无需重复通知
      return
    }
    if (
      rt.state === 'draining' ||
      rt.state === 'loading' ||
      this.activeLifecycleOwner.has(targetId)
    ) {
      // 协调器自有生命周期事务（排空休眠 / 冷启动唤醒 / 模型热切换等）进行中，
      // 交由事务原子提交终态与释放字节，严禁外部下线通知抢先覆写或误清 lastReleased
      logger.debug(
        LogCategory.SYSTEM,
        `[Coordinator] 忽略生命周期过渡期外部休眠通知: targetId=${targetId}, state=${rt.state}, hasOwner=${this.activeLifecycleOwner.has(targetId)}`
      )
      return
    }
    this.runtimeStore.update(targetId, d => {
      d.state = 'hibernated'
      if (lastReleasedBytes && lastReleasedBytes > 0) {
        d.lastReleasedBytes = lastReleasedBytes
      } else {
        // 外部停服/离线未携带有效释放字节数时，清空历史释放记录，避免将手动关停误判为节能休眠
        d.lastReleased = undefined
        d.lastReleasedBytes = undefined
      }
      d.residentBytes = 0
    })
    logger.info(
      LogCategory.SYSTEM,
      `[Coordinator] 外部通知：模块已休眠/释放 targetId=${targetId}, lastReleasedBytes=${lastReleasedBytes ?? 'unknown'}`
    )
    this.triggerSnapshotBroadcast()
  }

  /**
   * 外部实例失活/换代时的单调代际围栏复位（带防新代自伤守卫）：
   * - 忽略 nextGeneration <= observedGeneration 的过时事件；
   * - 若快照 loadedGeneration 或在途 capturedGeneration >= nextGeneration，
   *   说明状态/在途加载属于新代，仅推进 observedGeneration 绝不复位或中止新代加载；
   * - 否则同步首行推进 epoch、作废在途加载、释放残留租约并原子复位为 hibernated。
   */
  forceResetExternalHibernated(targetId: string, nextGeneration?: number): void {
    const rt = this.runtimeStore.get(targetId)
    if (!rt) return

    if (typeof nextGeneration === 'number') {
      if (nextGeneration <= this.observedGeneration) {
        logger.debug(
          LogCategory.SYSTEM,
          `[Coordinator] 忽略过期代际复位事件: targetId=${targetId}, nextGen=${nextGeneration}, observed=${this.observedGeneration}`
        )
        return
      }
      this.observedGeneration = nextGeneration

      const inflightCapturedGen = this.inflightCapturedGenerations.get(targetId)
      if (
        (typeof rt.loadedGeneration === 'number' && rt.loadedGeneration >= nextGeneration) ||
        (typeof inflightCapturedGen === 'number' && inflightCapturedGen >= nextGeneration)
      ) {
        logger.debug(
          LogCategory.SYSTEM,
          `[Coordinator] 新代加载已领先到达，仅推进 observedGeneration=${nextGeneration} 不执行旧代复位: targetId=${targetId}, loadedGen=${rt.loadedGeneration}, inflightGen=${inflightCapturedGen}`
        )
        return
      }
    }

    // 同步首行：递增 epoch、中止在途单飞、释放属主与残余租约、清零驻留与错误态
    this.bumpEpoch(targetId)

    const inflight = this.inflightLoads.get(targetId)
    if (inflight) {
      if (inflight.watchdogTimer) {
        clearTimeout(inflight.watchdogTimer)
        inflight.watchdogTimer = undefined
      }
      this.inflightLoads.delete(targetId)
      this.inflightCapturedGenerations.delete(targetId)
      inflight.abort.abort('LOAD_ABORTED')
      inflight.rejectWaiters(
        new HibernationGateAbortedError(targetId, 'LOAD_ABORTED', 'Omni 实例代际失活已中断旧代加载')
      )
    } else {
      this.inflightCapturedGenerations.delete(targetId)
    }

    this.activeLifecycleOwner.delete(targetId)
    this.clearDrain(targetId)
    this.leaseRegistryInstance?.forceReleaseByTarget?.(targetId, { notifyActivity: false })

    this.runtimeStore.update(targetId, d => {
      d.state = 'hibernated'
      d.residentBytes = 0
      d.residentSample = undefined
      d.loadedGeneration = undefined
      d.crashStreak = 0
      d.unloadFailStreak = 0
      d.lastCrashGeneration = undefined
      d.lastFailureKind = undefined
      d.errorPhase = undefined
      d.errorMessage = undefined
      d.lastErrorI18nKey = undefined
    })

    const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
    if (clusterId) {
      this.onClusterActivityChanged(clusterId)
    }
    this.triggerSnapshotBroadcast()
  }

  /** 获取内存探针引用 */
  getMemoryProbe(): MemoryProbe {
    return this.memoryProbe
  }

  /** 获取运行时存储引用 */
  getRuntimeStore(): IModuleRuntimeStore {
    return this.runtimeStore
  }

  /** 获取指定目标当前代际 (Epoch) */
  currentEpoch(targetId: string): number {
    return this.targetEpochs.get(targetId) ?? 0
  }

  /**
   * 递增代际 Fencing 计数器 (Bump Epoch)
   * 原子使旧协程提交与在途排空事务立即失效
   */
  bumpEpoch(targetId: string): number {
    const next = (this.targetEpochs.get(targetId) ?? 0) + 1
    this.targetEpochs.set(targetId, next)
    return next
  }

  /**
   * 目标是否正处于模型换型持有中 (Ticket 08: 引用计数持有 + 属主判定)
   */
  isSwapInProgress(targetId: string): boolean {
    return (
      (this.swapHoldCount.get(targetId) ?? 0) > 0 ||
      this.swappingTargets.has(targetId) ||
      this.activeLifecycleOwner.get(targetId)?.operation === 'model_swap'
    )
  }

  /**
   * 换型前置标记持有 (holdSwap)
   * 在进入互斥锁之前同步执行，清算阶段 2 等待分桶，阻止新请求进入
   */
  holdSwap(targetId: string): void {
    this.bumpEpoch(targetId) // 换型登记前严格推进代际，使在此之前发起的收割回写立即失效
    const cur = this.swapHoldCount.get(targetId) ?? 0
    this.swapHoldCount.set(targetId, cur + 1)
    this.swappingTargets.add(targetId)
  }

  /**
   * 释放换型持有 (releaseSwapHold)
   * 引用计数归零前绝不提前移除标记
   */
  releaseSwapHold(targetId: string): void {
    const cur = this.swapHoldCount.get(targetId) ?? 0
    if (cur <= 1) {
      this.swapHoldCount.delete(targetId)
      this.swappingTargets.delete(targetId)
    } else {
      this.swapHoldCount.set(targetId, cur - 1)
    }
  }

  /** 推进模型代次 (Ticket 08) */
  bumpModelGeneration(targetId: string): number {
    const current = this.runtimeStore.get(targetId)?.modelGeneration ?? 1
    const next = current + 1
    this.runtimeStore.update(targetId, d => {
      d.modelGeneration = next
    })
    return next
  }

  /** 回滚模型代次 (Ticket 08) */
  restoreModelGeneration(
    targetId: string,
    initiatorToken: LifecycleToken,
    expectedGeneration: number,
    previousGeneration: number
  ): boolean {
    const currentOwner = this.activeLifecycleOwner.get(targetId)
    if (
      initiatorToken.tokenId !== 'rollback_stub' &&
      (!currentOwner || currentOwner.tokenId !== initiatorToken.tokenId)
    ) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] restoreModelGeneration 属主冲突拒绝: targetId=${targetId}`
      )
      return false
    }
    return this.runtimeStore.update(targetId, d => {
      if (d.modelGeneration === expectedGeneration) {
        d.modelGeneration = previousGeneration
      }
    })
  }

  /** 获取指定目标当前活跃属主 Token */
  getActiveOwner(targetId: string): LifecycleToken | undefined {
    return this.activeLifecycleOwner.get(targetId)
  }

  /**
   * 申请进入生命周期操作事务 (beginLifecycleOperation)
   * 严格状态机前置守卫与 Fencing 抢占机制
   */
  beginLifecycleOperation(
    targetId: string,
    operation: LifecycleOperation
  ): LifecycleToken | undefined {
    const rt = this.runtimeStore.get(targetId)
    if (!rt) {
      logger.warn(LogCategory.SYSTEM, `[Coordinator] 目标未在纳管字典中: ${targetId}`)
      return undefined
    }

    // 1. idle_hibernation 守卫：必须为 resident、无在途租约、无换型事务
    if (operation === 'idle_hibernation') {
      const activeLeases = this.leaseRegistryInstance
        ? this.leaseRegistryInstance.countActiveByTarget(targetId)
        : undefined
      if (activeLeases === undefined) {
        logger.warn(LogCategory.SYSTEM, `[Coordinator] 租约中心尚未就绪，拒绝空闲休眠: ${targetId}`)
        return undefined
      }
      if (rt.state !== 'resident' || activeLeases > 0 || this.isSwapInProgress(targetId)) {
        logger.warn(
          LogCategory.SYSTEM,
          `[Coordinator] 空闲休眠前置条件不满足: targetId=${targetId}, state=${rt.state}, activeLeases=${activeLeases}`
        )
        return undefined
      }
    } else if (operation === 'unload_retry') {
      // 2. unload_retry 守卫：必须为 error + unload 且无换型
      if (
        rt.state !== 'error' ||
        rt.lastFailureKind !== 'unload' ||
        this.isSwapInProgress(targetId)
      ) {
        logger.warn(
          LogCategory.SYSTEM,
          `[Coordinator] 卸载重试前置条件不满足: targetId=${targetId}, state=${rt.state}, failureKind=${rt.lastFailureKind}`
        )
        return undefined
      }
    } else if (operation === 'crash_recovery') {
      // 3. crash_recovery 守卫：覆盖 resident, loading, draining, error (含内存残留、load失败与unload对账自愈)
      const isRecoverableState =
        rt.state === 'resident' ||
        rt.state === 'loading' ||
        rt.state === 'draining' ||
        rt.state === 'error'

      if (!isRecoverableState || this.isSwapInProgress(targetId)) {
        logger.warn(
          LogCategory.SYSTEM,
          `[Coordinator] 崩溃恢复前置条件不满足: targetId=${targetId}, state=${rt.state}, isSwapInProgress=${this.isSwapInProgress(targetId)}`
        )
        return undefined
      }
    }

    // 4. 处理当前活跃所有者抢占与排他 (SSOT 单一决议出口，防代际多跳与代际毒化)
    const current = this.activeLifecycleOwner.get(targetId)
    if (current) {
      if (operation === 'model_swap' && current.operation !== 'model_swap') {
        // 换型事务拥有最高抢占优先级：原子推进代际让前任失效
        this.bumpEpoch(targetId)
      } else if (
        operation === 'crash_recovery' &&
        (current.operation === 'single_flight_load' ||
          current.operation === 'idle_hibernation' ||
          current.operation === 'unload_retry')
      ) {
        // 崩溃恢复抢占低优先级协程
        this.bumpEpoch(targetId)
      } else {
        // 其余并发冲突拒绝，返回 undefined (绝不提前 bumpEpoch 毒化合法在途协程)
        return undefined
      }
    }

    const epoch = this.currentEpoch(targetId)
    const currentGen = rt.modelGeneration
    const token: LifecycleToken = {
      tokenId: `token_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      targetId,
      epoch,
      modelGeneration: currentGen,
      operation,
      grantedAt: Date.now()
    }

    this.activeLifecycleOwner.set(targetId, token)
    return token
  }

  /**
   * 子协程生命周期所有权原子交接入口
   * 严格核验 parentToken 与 generation 吻合，随后 bumpEpoch 并生成新 Token
   */
  handoverLifecycleOwner(
    parentToken: LifecycleToken,
    nextOperation: LifecycleOperation
  ): LifecycleToken | undefined {
    const targetId = parentToken.targetId
    const currentOwner = this.activeLifecycleOwner.get(targetId)
    if (!currentOwner || currentOwner.tokenId !== parentToken.tokenId) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] Token 交接被拒：非当前合法属主: targetId=${targetId}`
      )
      return undefined
    }

    const currentRt = this.runtimeStore.get(targetId)
    if (!currentRt || parentToken.modelGeneration !== currentRt.modelGeneration) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] Token 交接被拒：模型代次不匹配: targetId=${targetId}`
      )
      return undefined
    }

    const newEpoch = this.bumpEpoch(targetId)
    const nextToken: LifecycleToken = {
      tokenId: `token_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      targetId,
      epoch: newEpoch,
      modelGeneration: currentRt.modelGeneration,
      operation: nextOperation,
      grantedAt: Date.now()
    }

    this.activeLifecycleOwner.set(targetId, nextToken)
    return nextToken
  }

  /**
   * 提交运行时快照变更 (commitRuntimeSnapshot)
   * 严格核验 Token 所有者、Epoch 代际与 ModelGeneration，确保非法/陈旧协程无法污染数据
   */
  commitRuntimeSnapshot(
    token: LifecycleToken,
    apply: (draft: ModuleRuntimeState) => void
  ): boolean {
    const { targetId, epoch, tokenId, modelGeneration } = token
    const currentOwner = this.activeLifecycleOwner.get(targetId)

    if (!currentOwner || currentOwner.tokenId !== tokenId) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] 提交被拒：Token 已非在册合法所有者: targetId=${targetId}, token=${tokenId}`
      )
      return false
    }

    if (this.currentEpoch(targetId) !== epoch) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] 提交被拒：Epoch 代际已漂移: targetId=${targetId}, tokenEpoch=${epoch}, currentEpoch=${this.currentEpoch(targetId)}`
      )
      return false
    }

    const current = this.runtimeStore.get(targetId)
    if (!current || current.modelGeneration !== modelGeneration) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] 提交被拒：ModelGeneration 代次漂移: targetId=${targetId}`
      )
      return false
    }

    const updated = this.runtimeStore.update(targetId, apply)
    if (updated) {
      this.triggerSnapshotBroadcast()
    }
    return updated
  }

  /**
   * 按代际提交运行时快照变更 (commitIfEpoch)
   * 仅当当前代际与采样代际一致时写入并触发广播
   */
  commitIfEpoch(
    targetId: string,
    epoch: number,
    apply: (draft: ModuleRuntimeState) => void
  ): boolean {
    if (this.currentEpoch(targetId) !== epoch) {
      return false
    }
    const updated = this.runtimeStore.update(targetId, apply)
    if (updated) {
      this.triggerSnapshotBroadcast()
    }
    return updated
  }

  /**
   * 结束生命周期事务清理
   * 仅当在册所有者仍然严格为 token.tokenId 时才执行删除，杜绝让权方误删新 owner
   */
  endLifecycleOperation(token?: LifecycleToken): void {
    if (!token) return
    const current = this.activeLifecycleOwner.get(token.targetId)
    if (current && current.tokenId === token.tokenId) {
      this.activeLifecycleOwner.delete(token.targetId)
    }
  }

  // ==========================================
  // 在途物理操作管理 (InFlightPhysicalOp)
  // ==========================================

  registerInFlightOp(op: InFlightPhysicalOp): void {
    this.activeInFlightOps.set(op.opId, op)
  }

  getInFlightOp(opId: string): InFlightPhysicalOp | undefined {
    return this.activeInFlightOps.get(opId)
  }

  finalizeOpAsSettled(op: InFlightPhysicalOp): void {
    op.status = 'settled'
    try {
      op.resolveCompletion?.()
    } catch {}
    this.activeInFlightOps.delete(op.opId)
  }

  finalizeOpAsFailedUnknown(op: InFlightPhysicalOp): void {
    op.status = 'failed_unknown'
    try {
      op.resolveCompletion?.()
    } catch {}
    this.activeInFlightOps.delete(op.opId)
  }

  // ==========================================
  // 门闩状态与持久化闭环 (SSOT SQLite First)
  // ==========================================

  /**
   * 持久化门闩标记至 SQLite (SSOT)
   * 必须在更新内存缓存前调用
   */
  async persistBlockedUnloadGate(
    targetId: string,
    blocked: 0 | 1,
    identity: ProcessTreeIdentity | null
  ): Promise<void> {
    if (typeof this.runtimeStore.persistBlockedUnloadGate === 'function') {
      await this.runtimeStore.persistBlockedUnloadGate(targetId, blocked, identity)
      return
    }
    const success = this.runtimeStore.update(targetId, draft => {
      draft.blockedUnloadNoHandle = blocked
      draft.blockedUnloadIdentity = identity
    })
    if (!success) {
      throw new Error(`Failed to persist blocked unload gate for ${targetId}`)
    }
  }

  updateBlockedUnloadCache(targetId: string, blocked: boolean): void {
    this.blockedUnloadCache.set(targetId, blocked)
  }

  isBlockedUnload(targetId: string): boolean {
    if (this.blockedUnloadCache.has(targetId)) {
      return this.blockedUnloadCache.get(targetId) === true
    }
    const rt = this.runtimeStore.get(targetId)
    const isBlocked = rt?.blockedUnloadNoHandle === 1
    this.blockedUnloadCache.set(targetId, isBlocked)
    return isBlocked
  }

  dispatchRuntimeError(
    targetId: string,
    phase: 'load' | 'unload',
    message: string,
    i18nKey?: string
  ): void {
    this.runtimeStore.update(targetId, draft => {
      draft.state = 'error'
      draft.errorPhase = phase
      draft.lastFailureKind = phase
      draft.errorMessage = message
      if (i18nKey) {
        draft.lastErrorI18nKey = i18nKey
      }
    })
  }

  // ==========================================
  // 抑制条目与取消意图登记
  // ==========================================

  suppressStoppingIdentity(entry: SuppressedStoppingIdentityEntry): void {
    const key = this.getIdentityKey(entry.identity)
    this.globalSuppressedStoppingIdentities.set(key, entry)
  }

  getSuppressedStoppingIdentity(key: string): SuppressedStoppingIdentityEntry | undefined {
    return this.globalSuppressedStoppingIdentities.get(key)
  }

  hasSuppressedStoppingIdentity(key: string): boolean {
    return this.globalSuppressedStoppingIdentities.has(key)
  }

  registerCancelIntent(targetId: string): void {
    this.targetCancelIntent.set(targetId, {
      targetId,
      registeredAt: Date.now()
    })
  }

  hasCancelIntent(targetId: string): boolean {
    return this.targetCancelIntent.has(targetId)
  }

  setSwapCancelContext(targetId: string, active: boolean): void {
    if (active) {
      if (!this.swapCancelContexts.has(targetId)) {
        this.swapCancelContexts.set(targetId, {
          targetId,
          swapTokenId: 'manual_swap_context',
          abortController: new AbortController(),
          cancelRequested: false,
          inFlightOps: new Map(),
          rollbackSnapshot: {
            generation: this.runtimeStore.get(targetId)?.modelGeneration ?? 1,
            residentBytes: this.runtimeStore.get(targetId)?.residentBytes ?? 0
          }
        })
      }
    } else {
      this.swapCancelContexts.delete(targetId)
    }
  }

  hasSwapCancelContext(targetId: string): boolean {
    return this.swapCancelContexts.has(targetId)
  }

  setStoppingIdentity(targetId: string, identityKeyOrActive?: string | boolean): void {
    if (typeof identityKeyOrActive === 'string') {
      this.targetStoppingIdentity.set(targetId, identityKeyOrActive)
    } else if (identityKeyOrActive === true) {
      this.targetStoppingIdentity.set(targetId, 'active')
    } else {
      this.targetStoppingIdentity.delete(targetId)
    }
  }

  hasStoppingIdentity(targetId: string): boolean {
    return this.targetStoppingIdentity.has(targetId)
  }

  getStoppingIdentityKey(targetId: string): string | undefined {
    return this.targetStoppingIdentity.get(targetId)
  }

  setPendingSwapDraining(targetId: string, active: boolean): void {
    if (active) {
      this.pendingSwapDraining.add(targetId)
    } else {
      this.pendingSwapDraining.delete(targetId)
    }
  }

  isPendingSwapDraining(targetId: string): boolean {
    return this.pendingSwapDraining.has(targetId)
  }

  isOwnerStale(targetId: string): boolean {
    const owner = this.activeLifecycleOwner.get(targetId)
    if (!owner) return true
    return Date.now() - owner.grantedAt >= LIFECYCLE_OWNER_MAX_TTL_MS
  }

  // ==========================================
  // 崩溃滑动窗口与断路器 (CRASH_LOOP)
  // ==========================================

  /**
   * 统一原子自增崩溃计数并执行熔断判定
   * 涵盖：加载失败、停机失败、看门狗超时、自愈失败
   */
  incrementCrashStreak(
    targetId: string,
    failureKind: 'load' | 'unload' = 'load',
    error?: { code?: string },
    currentGeneration?: number
  ): number {
    const now = Date.now()
    const rt = this.runtimeStore.get(targetId)
    if (!rt) return 0

    // 1. 稳定驻留拉式单调重置铁律 (ISS-06 / ISS-07)
    const residentSince = this.residentSinceMap.get(targetId)
    if (
      rt.state === 'resident' &&
      residentSince !== undefined &&
      now - residentSince >= STABLE_RESIDENT_RESET_MS
    ) {
      this.runtimeStore.update(targetId, draft => {
        draft.crashStreak = 0
      })
    }

    // 2. 错误码为 SERVICE_UNAVAILABLE 时，严禁计入 crashStreak，杜绝基础设施抖动误熔断
    if (error?.code === 'SERVICE_UNAVAILABLE') {
      return this.runtimeStore.get(targetId)?.crashStreak ?? 0
    }

    // 3. 5 分钟滑动窗口核验
    const lastCrashAt = this.lastCrashAtMap.get(targetId) ?? 0
    let nextStreak = (rt.crashStreak ?? 0) + 1
    if (lastCrashAt > 0 && now - lastCrashAt > CRASH_WINDOW_MS) {
      nextStreak = 1
    }

    this.lastCrashAtMap.set(targetId, now)
    const gen = currentGeneration ?? rt.modelGeneration

    // 4. 原子更新到 Store 并标记崩溃代次
    this.runtimeStore.update(targetId, draft => {
      draft.crashStreak = nextStreak
      draft.lastFailureKind = failureKind
      draft.errorPhase = failureKind
      // 连续崩溃达阈值（>=2 次）且为 load 失败，触发断路器熔断
      if (nextStreak >= CRASH_BREAKER_THRESHOLD && failureKind === 'load') {
        draft.state = 'error'
        draft.errorMessage = 'CRASH_LOOP'
        draft.lastErrorI18nKey = 'CRASH_LOOP'
      }
    })

    logger.warn(
      LogCategory.SYSTEM,
      `[Coordinator] incrementCrashStreak: targetId=${targetId}, streak=${nextStreak}, gen=${gen}, failureKind=${failureKind}`
    )
    return nextStreak
  }

  /**
   * 模块加载成功时严格清零 crashStreak 并记录驻留时间戳
   */
  recordLoadSuccess(targetId: string): void {
    const now = Date.now()
    this.residentSinceMap.set(targetId, now)
    this.runtimeStore.update(targetId, draft => {
      draft.crashStreak = 0
      draft.lastErrorI18nKey = undefined
      draft.errorMessage = undefined
      draft.errorPhase = undefined
      draft.lastFailureKind = undefined
    })
  }

  /**
   * 是否处于 CRASH_LOOP 熔断保护态
   */
  isCrashLoopBlocked(targetId: string): boolean {
    const rt = this.runtimeStore.get(targetId)
    if (!rt) return false
    const now = Date.now()
    const lastCrashAt = this.lastCrashAtMap.get(targetId) ?? 0
    return (
      rt.crashStreak >= CRASH_BREAKER_THRESHOLD &&
      now - lastCrashAt <= CRASH_WINDOW_MS &&
      rt.lastFailureKind !== 'unload'
    )
  }
}
