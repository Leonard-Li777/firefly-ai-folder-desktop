import * as os from 'node:os'
import { logger, LogCategory } from '@firefly/shared'
import { getEditionPolicy } from '../../../../shared/edition'
import { computeHibernationMemoryThreshold } from '../memory-probe'
import { projectMemoryGauges } from '../memory-gauges'
import {
  ANALYSIS_SUITE_IDLE_TIMEOUT_MS,
  HIBERNATABLE_TARGET_CATALOG,
  HibernationSnapshot,
  IPowerMonitorService,
  MAX_GRACE_PERIOD_MS,
  ModuleRuntimeMetric,
  STABLE_RESIDENT_RESET_MS,
  TTS_IDLE_TIMEOUT_MS
} from '../types'
import { resolveHibernationTargetAdapter } from '../target-adapter'

import { CoordinatorSwapAndGateMixin } from './coordinator-swap-and-gate'

export class ModuleHibernationCoordinator extends CoordinatorSwapAndGateMixin {
  // ==========================================
  // 群组空闲休眠定时器调度与动态内存判定 (Ticket 09)
  // ==========================================

  /**
   * 启动群组空闲休眠倒计时
   */
  scheduleIdleHibernation(clusterId: 'analysis_suite' | 'tts_media'): void {
    this.cancelIdleHibernation(clusterId)

    const idleTimeout =
      clusterId === 'analysis_suite' ? ANALYSIS_SUITE_IDLE_TIMEOUT_MS : TTS_IDLE_TIMEOUT_MS

    this.clusterIdleStartTime.set(clusterId, Date.now())

    const timer = setTimeout(() => {
      void this.handleClusterIdleTimeout(clusterId)
    }, idleTimeout)

    if (timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    this.clusterIdleTimers.set(clusterId, timer)
  }

  /**
   * 取消群组空闲休眠倒计时
   */
  cancelIdleHibernation(clusterId: 'analysis_suite' | 'tts_media'): void {
    logger.info(
      LogCategory.SYSTEM,
      `[HibernationDiag] cancelIdleHibernation 被调用: clusterId=${clusterId}`
    )
    const timer = this.clusterIdleTimers.get(clusterId)
    if (timer) {
      clearTimeout(timer)
      this.clusterIdleTimers.delete(clusterId)
    }
    const graceTimer = this.clusterGraceTimers.get(clusterId)
    if (graceTimer) {
      clearTimeout(graceTimer)
      this.clusterGraceTimers.delete(clusterId)
    }
    this.clusterIdleStartTime.delete(clusterId)
  }

  private async handleClusterIdleTimeout(clusterId: 'analysis_suite' | 'tts_media'): Promise<void> {
    logger.info(
      LogCategory.SYSTEM,
      `[HibernationDiag] handleClusterIdleTimeout 触发: clusterId=${clusterId}`
    )
    if (!this.isClusterDrainSafe(clusterId)) {
      logger.info(
        LogCategory.SYSTEM,
        `[HibernationDiag] 群组仍有活跃任务，取消空闲排空: clusterId=${clusterId}`
      )
      if (clusterId === 'analysis_suite' && (this.isAvEnhanceActive() || this.isSubtitleActive())) {
        this.scheduleIdleHibernation(clusterId)
      }
      return
    }

    if (!this.hasActiveOrSwappingTargets(clusterId)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[HibernationDiag] 群组无活跃或换型中模块，停止空闲休眠定时: clusterId=${clusterId}`
      )
      this.cancelIdleHibernation(clusterId)
      return
    }

    const idleStart = this.clusterIdleStartTime.get(clusterId) ?? Date.now()
    const idleDurationMs = Date.now() - idleStart
    const totalMem = this.getTotalMemoryProvider ? this.getTotalMemoryProvider() : os.totalmem()
    const freeMem = this.getFreeMemoryProvider ? this.getFreeMemoryProvider() : os.freemem()

    const idleSec = this.getSystemIdleTimeProvider
      ? this.getSystemIdleTimeProvider()
      : this.powerMonitorServiceInstance
        ? this.powerMonitorServiceInstance.getSystemIdleTime()
        : Math.floor(idleDurationMs / 1000)

    const threshold = computeHibernationMemoryThreshold(totalMem, idleSec * 1000)

    const isMemoryTight = freeMem < threshold
    const isGracePeriodExceeded = idleDurationMs >= MAX_GRACE_PERIOD_MS

    if (isMemoryTight || isGracePeriodExceeded) {
      logger.info(
        LogCategory.SYSTEM,
        `[Coordinator] 触发群组空闲排空: clusterId=${clusterId}, freeMem=${freeMem}, threshold=${threshold}`
      )
      await this.drainClusterResidentTargets(clusterId)
    } else {
      // 内存充裕，进入 60s 宽限重检
      const graceTimer = setTimeout(() => {
        void this.handleClusterIdleTimeout(clusterId)
      }, STABLE_RESIDENT_RESET_MS)
      if (graceTimer && typeof graceTimer.unref === 'function') {
        graceTimer.unref()
      }
      this.clusterGraceTimers.set(clusterId, graceTimer)
    }
  }

  /**
   * 优雅排空群组内所有处于 resident 的模块
   */
  async drainClusterResidentTargets(clusterId: 'analysis_suite' | 'tts_media'): Promise<void> {
    const targets = this.idleDrainTargets(clusterId)
    for (const targetId of targets) {
      await this.drainModuleTwoStage(targetId).catch(err => {
        logger.error(
          LogCategory.SYSTEM,
          `[Coordinator] drainModuleTwoStage failed: targetId=${targetId}`,
          err
        )
      })
    }
  }

  /**
   * 判断指定群组内是否存在处于 resident 或正在换型（swap-in）中的模块。
   * 覆盖 resident 与 isSwapInProgress 中间态，防止群组全休眠后 60s 无限空转，
   * 同时避免换型期过早取消空闲定时器。
   */
  hasActiveOrSwappingTargets(clusterId: 'analysis_suite' | 'tts_media'): boolean {
    for (const [id, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (meta.clusterId === clusterId) {
        const rt = this.runtimeStore.get(id)
        if (rt?.state === 'resident' || this.isSwapInProgress(id)) {
          return true
        }
      }
    }
    return false
  }

  /**
   * 获取指定群组内所有处于 resident 且未在换型中的目标列表
   */
  idleDrainTargets(clusterId: 'analysis_suite' | 'tts_media'): string[] {
    const targets: string[] = []
    for (const [id, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (meta.clusterId === clusterId) {
        const rt = this.runtimeStore.get(id)
        if (rt?.state === 'resident' && !this.isSwapInProgress(id)) {
          targets.push(id)
        }
      }
    }
    return targets
  }

  /**
   * 动态内存自适应阈值计算代理 (Ticket 04 / 09)
   */
  computeHibernationMemoryThreshold(
    totalPhysicalMemoryBytes: number,
    idleDurationMs: number = 0,
    userOverrideThresholdMb?: number
  ): number {
    return computeHibernationMemoryThreshold(
      totalPhysicalMemoryBytes,
      idleDurationMs,
      userOverrideThresholdMb
    )
  }

  // ==========================================
  // 系统事件即时节能 (powerMonitor 锁屏与休眠)
  // ==========================================

  /**
   * 绑定 powerMonitor 节能监听
   */
  setupPowerMonitorIntegration(pm?: IPowerMonitorService): void {
    const powerMonitor = pm ?? this.powerMonitorServiceInstance
    if (!powerMonitor) {
      const { getPowerEventHub } = require('../../../main/power-hub')
      const hub = getPowerEventHub()
      if (!hub) return
      hub.on(
        'lock-screen',
        () => {
          logger.info(LogCategory.SYSTEM, '[Coordinator] 收到锁屏事件 (lock-screen)，执行即时节能')
          this.handlePowerEventImmediateEviction()
        },
        { id: 'module-hibernation-lock' }
      )
      hub.on(
        'suspend',
        () => {
          logger.info(LogCategory.SYSTEM, '[Coordinator] 收到休眠挂起事件 (suspend)，执行即时节能')
          this.handlePowerEventImmediateEviction()
        },
        { id: 'module-hibernation-suspend' }
      )
      hub.on(
        'resume',
        () => {
          logger.info(LogCategory.SYSTEM, '[Coordinator] 收到系统恢复事件 (resume)，执行对账')
          void this.reconcileSuppressedIdentities()
          void this.triggerOmniModuleLiveReconcile(true)
        },
        { id: 'module-hibernation-resume', resumeOffsetMs: 800 }
      )
      return
    }

    this.powerMonitorServiceInstance = powerMonitor

    powerMonitor.on('lock-screen', () => {
      logger.info(LogCategory.SYSTEM, '[Coordinator] 收到锁屏事件 (lock-screen)，执行即时节能')
      this.handlePowerEventImmediateEviction()
    })

    powerMonitor.on('suspend', () => {
      logger.info(LogCategory.SYSTEM, '[Coordinator] 收到休眠挂起事件 (suspend)，执行即时节能')
      this.handlePowerEventImmediateEviction()
    })

    powerMonitor.on('resume', () => {
      logger.info(LogCategory.SYSTEM, '[Coordinator] 收到系统恢复事件 (resume)，执行对账')
      void this.reconcileSuppressedIdentities()
      void this.triggerOmniModuleLiveReconcile(true)
    })
  }

  private handlePowerEventImmediateEviction(): void {
    for (const [targetId, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      const rt = this.runtimeStore.get(targetId)
      if (
        rt?.state === 'resident' &&
        this.isClusterDrainSafe(meta.clusterId) &&
        !this.isSwapInProgress(targetId)
      ) {
        this.drainModuleTwoStage(targetId).catch(() => {})
      }
    }
  }

  /**
   * 覆写外部常驻通知：模块从非 resident 跃迁至 resident 且群组无活跃租约时，显式重武装空闲休眠定时器（重置旧倒计时防提前误休眠）
   */
  override notifyModuleResident(targetId: string, residentBytes?: number): void {
    if (!getEditionPolicy().hasCapability('generative_llm') && targetId === 'firefly-ai-engine') {
      return
    }
    const wasResident = this.runtimeStore.get(targetId)?.state === 'resident'
    super.notifyModuleResident(targetId, residentBytes)
    const rt = this.runtimeStore.get(targetId)
    const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
    if (
      !wasResident &&
      rt?.state === 'resident' &&
      clusterId &&
      (this.leaseRegistryInstance?.countActive(clusterId) ?? 0) === 0
    ) {
      this.scheduleIdleHibernation(clusterId)
    }
  }

  /** 触发集群活动变化通知 */
  onClusterActivityChanged(clusterId: 'analysis_suite' | 'tts_media'): void {
    try {
      this.onClusterActivityChangedCb?.(clusterId)
    } catch {
      // 容错隔离
    }

    const count =
      typeof this.leaseRegistryInstance?.countActive === 'function'
        ? this.leaseRegistryInstance.countActive(clusterId)
        : 0
    if (count === 0) {
      if (this.hasActiveOrSwappingTargets(clusterId)) {
        this.scheduleIdleHibernation(clusterId)
      } else {
        this.cancelIdleHibernation(clusterId)
      }
    } else {
      this.cancelIdleHibernation(clusterId)
    }
  }

  // ==========================================
  // 快照聚合、全量回收与 IPC 支撑 (Ticket 11)
  // ==========================================

  /**
   * 注册快照变更监听器（节流广播）
   */
  onSnapshotChanged(callback: (snapshot: HibernationSnapshot) => void): () => void {
    this.snapshotListeners.add(callback)
    return () => {
      this.snapshotListeners.delete(callback)
    }
  }

  /**
   * 触发快照广播（100ms 节流）
   */
  triggerSnapshotBroadcast(): void {
    if (this.snapshotBroadcastTimer) return
    this.snapshotBroadcastTimer = setTimeout(async () => {
      this.snapshotBroadcastTimer = undefined
      try {
        const snap = await this.getSnapshot()
        for (const cb of this.snapshotListeners) {
          try {
            cb(snap)
          } catch (err) {
            logger.warn(LogCategory.SYSTEM, '[Coordinator] snapshotListener 派发失败', err)
          }
        }
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[Coordinator] triggerSnapshotBroadcast 失败', err)
      }
    }, 100)
  }

  /**
   * 运行时事实源主动对账 (Active Liveness Reconciliation)
   * 确保当引擎或模块通过独立通道拉起（或正在处理队列任务）时，
   * 协调器状态与实际进程运行态绝对对齐，彻底杜绝「实际正在运行却显示已释放」的状态撒谎。
   */
  private reconcileLiveStates(): void {
    const diagLog: Record<string, any> = {}
    try {
      // 1. 萤核AI引擎 (firefly-ai-engine) 真实运行态对账
      const engineBridge = this.getEngineBridgeService()
      let engineOnline = false
      let engineRawStatus: string | undefined
      let engineSnapshotConnected: boolean | undefined
      if (engineBridge) {
        const raw =
          typeof (engineBridge as any).getEngineStatus === 'function'
            ? (engineBridge as any).getEngineStatus()
            : (engineBridge as any).lastRawStatus
        engineRawStatus = raw?.status
        const snap =
          typeof (engineBridge as any).getSnapshot === 'function'
            ? (engineBridge as any).getSnapshot()
            : undefined
        engineSnapshotConnected = snap?.connected
        engineOnline =
          engineSnapshotConnected === true ||
          engineRawStatus === 'ready' ||
          engineRawStatus === 'processing' ||
          engineRawStatus === 'starting'
      }
      diagLog.engine = {
        hasBridge: !!engineBridge,
        connected: engineSnapshotConnected,
        rawStatus: engineRawStatus,
        isOnline: engineOnline
      }

      // 2. 文件分析队列忙碌态联动对账
      let queueBusy = false
      let queueHasPending = false
      let queueRunning = false
      let isAudioVideoProcessing = false
      let currentFileExt = ''
      try {
        if (!this.analysisQueueServiceInstance && !this.lazyLoadAttempted.analysisQueue) {
          this.lazyLoadAttempted.analysisQueue = true
          void import('../../analysis-queue-service')
            .then(({ analysisQueueService }) => {
              if (analysisQueueService && !this.analysisQueueServiceInstance) {
                this.analysisQueueServiceInstance = analysisQueueService
              }
            })
            .catch(() => {
              // 测试或无队列环境下静默跳过
            })
        }
        const analysisQueueService = this.analysisQueueServiceInstance
        if (analysisQueueService) {
          queueBusy =
            typeof analysisQueueService.isLocalModelBusy === 'function' &&
            analysisQueueService.isLocalModelBusy()
          queueHasPending =
            typeof analysisQueueService.hasPendingItems === 'function' &&
            analysisQueueService.hasPendingItems()
          queueRunning =
            (analysisQueueService as any).running === true ||
            (analysisQueueService as any).isProcessingLoopActive === true

          // 检查当前处理项与待处理队列是否涉及音视频文件
          const queueSnap =
            typeof (analysisQueueService as any).getSnapshot === 'function'
              ? (analysisQueueService as any).getSnapshot()
              : undefined
          if (queueSnap && Array.isArray(queueSnap.items)) {
            const analyzingItem = queueSnap.items.find((i: any) => i.status === 'analyzing')
            const itemPath = analyzingItem?.file_path || analyzingItem?.path || ''
            if (itemPath) {
              const ext = (itemPath.split('.').pop() || '').toLowerCase()
              currentFileExt = ext
              const avExts = [
                'mp4',
                'mkv',
                'avi',
                'mov',
                'flv',
                'wmv',
                'mp3',
                'wav',
                'm4a',
                'aac',
                'flac',
                'webm',
                'ogg',
                'ts'
              ]
              if (avExts.includes(ext)) {
                isAudioVideoProcessing = true
              }
            }
          }
        }
      } catch (qErr) {
        diagLog.queueError = String(qErr)
      }
      diagLog.queue = {
        busy: queueBusy,
        hasPending: queueHasPending,
        running: queueRunning,
        isAudioVideoProcessing,
        currentFileExt
      }

      // 对 firefly-ai-engine 的决议：若引擎在线、分析队列在跑或 WeMM 影音增强活跃，必须常驻
      // 萤核千寻（search_free）不启停生成式引擎，跳过该模块常驻对账
      const avEnhanceActive = this.isAvEnhanceActive()
      const subtitleActive = this.isSubtitleActive()
      if (
        getEditionPolicy().hasCapability('generative_llm') &&
        (engineOnline ||
          queueBusy ||
          queueRunning ||
          queueHasPending ||
          avEnhanceActive ||
          subtitleActive)
      ) {
        const rt = this.runtimeStore.get('firefly-ai-engine')
        if (rt && rt.state !== 'resident') {
          this.runtimeStore.update('firefly-ai-engine', d => {
            d.state = 'resident'
            d.lastActiveTimestamp = Date.now()
            d.residentBytes =
              d.residentBytes && d.residentBytes > 0 ? d.residentBytes : 1800 * 1024 * 1024
            // 强制同步驻留采样，消除误报
            d.residentSample = {
              bytes: d.residentBytes,
              sampleSeq: (d.residentSample?.sampleSeq ?? 0) + 1,
              sampledAt: Date.now(),
              modelGeneration: d.modelGeneration,
              kind: d.effectiveMemoryKind ?? d.defaultMemoryKind
            }
          })
          diagLog.reconciledEngine = 'to_resident'
          this.triggerSnapshotBroadcast()
        }
      }

      // 3. 对 asr-sensevoice-onnx 的决议：仅当队列活跃、处于音视频提取中【且当前任务确实需要 ASR】时常驻。
      //    [SLICE-04] 关闭 ASR 的工作区即便在跑音视频，也严禁被后台对账偷标为 resident。
      if ((queueRunning || queueBusy) && this.asrExpectedActive) {
        const rt = this.runtimeStore.get('asr-sensevoice-onnx')
        if (rt && (isAudioVideoProcessing || rt.state !== 'resident')) {
          if (isAudioVideoProcessing) {
            this.runtimeStore.update('asr-sensevoice-onnx', d => {
              d.state = 'resident'
              d.lastActiveTimestamp = Date.now()
              d.residentBytes =
                d.residentBytes && d.residentBytes > 0 ? d.residentBytes : 250 * 1024 * 1024
              d.residentSample = {
                bytes: d.residentBytes,
                sampleSeq: (d.residentSample?.sampleSeq ?? 0) + 1,
                sampledAt: Date.now(),
                modelGeneration: d.modelGeneration,
                kind: d.effectiveMemoryKind ?? d.defaultMemoryKind
              }
            })
            diagLog.reconciledAsr = 'to_resident'
            this.triggerSnapshotBroadcast()
          }
        }
      }

      // 4. 语音合成 (tts-m5-onnx / tts-moss-onnx) 基于 LeaseRegistry 按真实 targetId 分别对账（彻底废除 isTTSActive 盲标）
      try {
        const reconciledTtsTargets: string[] = []
        for (const ttsTargetId of ['tts-m5-onnx', 'tts-moss-onnx'] as const) {
          const activeCount = this.leaseRegistryInstance?.countActiveByTarget(ttsTargetId) ?? 0
          if (activeCount > 0) {
            const rt = this.runtimeStore.get(ttsTargetId)
            const meta = HIBERNATABLE_TARGET_CATALOG[ttsTargetId]
            if (rt && rt.state !== 'resident' && rt.state !== 'loading') {
              this.runtimeStore.update(ttsTargetId, d => {
                d.state = 'resident'
                d.lastActiveTimestamp = Date.now()
                d.residentBytes =
                  d.residentBytes && d.residentBytes > 0
                    ? d.residentBytes
                    : (meta?.estimatedMemoryBytes ?? 315 * 1024 * 1024)
                d.residentSample = {
                  bytes: d.residentBytes,
                  sampleSeq: (d.residentSample?.sampleSeq ?? 0) + 1,
                  sampledAt: Date.now(),
                  modelGeneration: d.modelGeneration,
                  kind: d.effectiveMemoryKind ?? d.defaultMemoryKind
                }
              })
              reconciledTtsTargets.push(ttsTargetId)
            }
          }
        }
        if (reconciledTtsTargets.length > 0) {
          diagLog.reconciledTts = reconciledTtsTargets.join(',')
          this.triggerSnapshotBroadcast()
        }
      } catch {}

      const hasReconcileChange = Boolean(
        diagLog.reconciledEngine || diagLog.reconciledAsr || diagLog.reconciledTts
      )
      if (hasReconcileChange) {
        logger.info(
          LogCategory.SYSTEM,
          `[HibernationDiag] 对账纠偏完成: ${JSON.stringify(diagLog)}`
        )
      } else {
        logger.debug(LogCategory.SYSTEM, `[HibernationDiag] 对账完成: ${JSON.stringify(diagLog)}`)
      }

      // 5. 当 Omni 生命周期已就绪时，异步触发节流版 Omni 端侧模型实时态对账（不阻塞同步快照读取）
      void this.triggerOmniModuleLiveReconcile(false)
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[HibernationDiag] 对账异常:', err)
    }
  }

  /**
   * 异步调度的 Omni 模块实时状态对账入口：由 reconcileLiveStates (10s 节流) 与 powerMonitor.resume 调用
   */
  private triggerOmniModuleLiveReconcile(force: boolean): Promise<void> {
    if (typeof this.engineBridgeServiceInstance?.getOmniModuleStatus !== 'function') {
      return Promise.resolve()
    }
    if (!force && this.omniLifecycleProvider?.isReady?.() === false) {
      return Promise.resolve()
    }
    if (this.omniLiveReconcilePromise) {
      return this.omniLiveReconcilePromise
    }
    const now = Date.now()
    if (!force && now - this.lastOmniLiveReconcileAt < 10_000) {
      return Promise.resolve()
    }
    this.lastOmniLiveReconcileAt = now
    const task = (async () => {
      const omniTargets = Object.keys(HIBERNATABLE_TARGET_CATALOG).filter(
        id => resolveHibernationTargetAdapter(id).targetType === 'omni_module'
      )
      for (const targetId of omniTargets) {
        await this.reconcileOmniModuleLiveState(targetId).catch(err => {
          logger.warn(
            LogCategory.SYSTEM,
            `[Coordinator] 异步对账 Omni 模块失败: targetId=${targetId}`,
            err
          )
        })
      }
    })()
    this.omniLiveReconcilePromise = task
    return task.finally(() => {
      if (this.omniLiveReconcilePromise === task) {
        this.omniLiveReconcilePromise = null
      }
    })
  }

  /**
   * 异步探测并对齐 Omni 端侧模型状态：遇探测超时（'unknown'）保持原态并 warn，绝不误置 hibernated
   */
  async reconcileOmniModuleLiveState(
    targetId: string
  ): Promise<'resident' | 'hibernated' | 'unknown'> {
    const adapter = resolveHibernationTargetAdapter(targetId)
    if (adapter.targetType !== 'omni_module') {
      return 'unknown'
    }
    const probe = await adapter.probeStatus(targetId, this.engineBridgeServiceInstance)
    if (probe === 'unknown') {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] Omni 模块状态探测未知或超时，保持原状态不变: targetId=${targetId}`
      )
      return 'unknown'
    }
    const rt = this.runtimeStore.get(targetId)
    const meta = HIBERNATABLE_TARGET_CATALOG[targetId]
    if (!rt) return probe

    if (probe === 'resident' && rt.state !== 'resident' && rt.state !== 'loading') {
      this.runtimeStore.update(targetId, d => {
        d.state = 'resident'
        d.lastActiveTimestamp = Date.now()
        d.residentBytes =
          d.residentBytes && d.residentBytes > 0
            ? d.residentBytes
            : (meta?.estimatedMemoryBytes ?? 315 * 1024 * 1024)
      })
      this.triggerSnapshotBroadcast()
      if (meta?.clusterId && (this.leaseRegistryInstance?.countActive(meta.clusterId) ?? 0) === 0) {
        this.scheduleIdleHibernation(meta.clusterId)
      }
    } else if (
      probe === 'hibernated' &&
      rt.state === 'resident' &&
      (this.leaseRegistryInstance?.countActiveByTarget(targetId) ?? 0) === 0
    ) {
      this.runtimeStore.update(targetId, d => {
        d.state = 'hibernated'
        d.residentBytes = 0
        d.residentSample = undefined
        d.loadedGeneration = undefined
      })
      this.triggerSnapshotBroadcast()
    }
    return probe
  }

  /**
   * 获取当前模块休眠与能耗全景快照 (spec §3.3.2)
   */
  async getSnapshot(): Promise<HibernationSnapshot> {
    logger.debug(LogCategory.SYSTEM, '[HibernationDiag] getSnapshot() 被调用，开始对账...')
    this.reconcileLiveStates()
    const metrics: ModuleRuntimeMetric[] = []
    for (const [targetId, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      if (!getEditionPolicy().hasCapability('generative_llm') && targetId === 'firefly-ai-engine') {
        continue
      }
      const state = this.runtimeStore.get(targetId)
      const activeTasks = this.leaseRegistryInstance?.countActiveByTarget(targetId) ?? 0
      if (state) {
        metrics.push({
          ...state,
          availability: meta.availability,
          estimatedMemoryBytes: meta.estimatedMemoryBytes,
          activeTasks
        })
      } else {
        metrics.push({
          id: targetId,
          clusterId: meta.clusterId,
          modelGeneration: 0,
          defaultMemoryKind: meta.defaultMemoryKind,
          effectiveMemoryKind: meta.defaultMemoryKind,
          i18nNameKey: meta.i18nNameKey,
          i18nDescKey: meta.i18nDescKey,
          estimatedMemoryBytes: meta.estimatedMemoryBytes,
          availability: meta.availability,
          state: 'hibernated',
          residentBytes: 0,
          lastActiveTimestamp: Date.now(),
          crashStreak: 0,
          unloadFailStreak: 0,
          blockedUnloadNoHandle: 0,
          blockedUnloadIdentity: null,
          activeTasks
        })
      }
    }

    const memoryGauges = projectMemoryGauges(metrics)
    const totalMemoryBytes = this.getTotalMemoryProvider?.() ?? os.totalmem()
    const availableMemoryBytes = this.getFreeMemoryProvider?.() ?? os.freemem()
    const memoryThresholdBytes = computeHibernationMemoryThreshold(totalMemoryBytes, 0)
    const isMemoryPressured = availableMemoryBytes < memoryThresholdBytes
    const totalSaved = memoryGauges.totalSavedRamBytes + memoryGauges.totalSavedVramBytes
    const isEnergySaving = totalSaved > 0 && metrics.some(m => m.state === 'hibernated')

    const snapshotResult: HibernationSnapshot = {
      enabled: true,
      isEnergySaving,
      ...memoryGauges,
      availableMemoryBytes,
      totalMemoryBytes,
      memoryThresholdBytes,
      isMemoryPressured,
      modules: metrics
    }

    logger.debug(
      LogCategory.SYSTEM,
      `[HibernationDiag] getSnapshot() 最终输出: isEnergySaving=${isEnergySaving}, totalSavedRam=${memoryGauges.totalSavedRamBytes}, totalSavedVram=${memoryGauges.totalSavedVramBytes}, modules=${metrics.map(m => `${m.id}:${m.state}(${m.residentBytes ?? 0})`).join(', ')}`
    )

    return snapshotResult
  }

  /**
   * 一键释放全量空闲可休眠模块 (spec §3.4.1)
   */
  async reclaimAll(): Promise<{ success: boolean; releasedBytes: number }> {
    let totalReleasedBytes = 0
    for (const [targetId, meta] of Object.entries(HIBERNATABLE_TARGET_CATALOG)) {
      const runtime = this.runtimeStore.get(targetId)
      if (!runtime) continue

      // 逐模块筛选：中间态与换型让权守卫
      if (
        runtime.state === 'hibernated' ||
        runtime.state === 'draining' ||
        runtime.state === 'loading' ||
        (this.leaseRegistryInstance?.countActiveByTarget(targetId) ?? 0) > 0 ||
        this.isSwapInProgress(targetId) ||
        (runtime.state === 'error' && runtime.lastFailureKind !== 'unload')
      ) {
        continue
      }

      if (runtime.state === 'resident') {
        const releasedBefore = runtime.lastReleasedBytes ?? 0
        const drained = await this.drainModuleTwoStage(targetId)
        if (drained) {
          const updated = this.runtimeStore.get(targetId)
          const delta = (updated?.lastReleasedBytes ?? 0) - releasedBefore
          totalReleasedBytes += delta > 0 ? delta : (runtime.residentBytes ?? 0)
        }
      } else if (runtime.state === 'error' && runtime.lastFailureKind === 'unload') {
        // error + unload 状态下的一键释放
        const slotAcquired = this.tryAcquireAdmissionSlot(targetId)
        if (!slotAcquired) continue
        try {
          const epoch = this.currentEpoch(targetId)
          if (meta.type === 'engine_service') {
            const oldId = this.engineBridgeServiceInstance?.currentIdentity?.(targetId)
            if (oldId) {
              await this.stopServiceBounded(targetId, oldId)
            }
          } else if (meta.type === 'omni_module') {
            await this.engineBridgeServiceInstance?.drainOmniModule?.(targetId)
          }

          const committed = this.commitIfEpoch(targetId, epoch, d => {
            d.state = 'hibernated'
            d.unloadFailStreak = 0
            if (runtime.residentBytes > 0) {
              d.lastReleasedBytes = runtime.residentBytes
            }
          })
          if (committed) {
            totalReleasedBytes += runtime.residentBytes ?? 0
            this.onClusterActivityChanged(meta.clusterId)
            this.dispatchWaitingForTarget(targetId)
          }
        } finally {
          this.releaseAdmissionSlot(slotAcquired)
        }
      }
    }

    this.triggerSnapshotBroadcast()
    return { success: true, releasedBytes: totalReleasedBytes }
  }

  /**
   * 手动强制解除模块持久门闩 (forceReset)
   */
  async forceReset(targetId: string): Promise<boolean> {
    const meta = HIBERNATABLE_TARGET_CATALOG[targetId]
    if (!meta) return false

    if (meta.type === 'engine_service') {
      const identity = this.engineBridgeServiceInstance?.currentIdentity?.(targetId)
      if (identity && !this.engineBridgeServiceInstance?.isProcessTreeExited?.(identity)) {
        await this.engineBridgeServiceInstance?.forceKillOldGeneration?.(
          targetId,
          identity.generation,
          identity.treeHandle
        )
      }
      await this.runtimeStore.persistBlockedUnloadGate(targetId, 0, null)
      this.blockedUnloadCache.set(targetId, false)
    }

    const current = this.runtimeStore.get(targetId)
    if (current && current.state === 'error') {
      const epoch = this.currentEpoch(targetId)
      this.commitIfEpoch(targetId, epoch, d => {
        d.state = 'hibernated'
        d.loadedGeneration = undefined
        d.crashStreak = 0
        d.unloadFailStreak = 0
        d.lastFailureKind = undefined
        d.blockedUnloadNoHandle = 0
        d.blockedUnloadIdentity = null
      })
    }

    this.triggerSnapshotBroadcast()
    return true
  }

  /**
   * 手动重试处于 error 态的模块 (retryModule)
   */
  async retryModule(targetId: string): Promise<boolean> {
    const current = this.runtimeStore.get(targetId)
    if (!current || current.state !== 'error') return false

    const token = this.beginLifecycleOperation(targetId, 'unload_retry')
    if (!token) return false

    this.commitRuntimeSnapshot(token, d => {
      d.state = 'hibernated'
      d.unloadFailStreak = 0
      d.lastFailureKind = undefined
    })
    this.triggerSnapshotBroadcast()
    return true
  }

  /** 测试清理 */
  destroy(): void {
    if (this.snapshotBroadcastTimer) {
      clearTimeout(this.snapshotBroadcastTimer)
      this.snapshotBroadcastTimer = undefined
    }
    this.snapshotListeners.clear()
    for (const cleanup of Array.from(this.stoppingCleanups)) {
      try {
        cleanup()
      } catch {}
    }
    this.stoppingCleanups.clear()

    // 清理群组定时器与排空窗口定时器
    for (const timer of Array.from(this.clusterIdleTimers.values())) {
      clearTimeout(timer)
    }
    this.clusterIdleTimers.clear()

    for (const timer of Array.from(this.clusterGraceTimers.values())) {
      clearTimeout(timer)
    }
    this.clusterGraceTimers.clear()
    this.clusterIdleStartTime.clear()

    for (const ctx of Array.from(this.activeDrain.values())) {
      if (ctx.cancelWindowTimer) {
        clearTimeout(ctx.cancelWindowTimer)
      }
    }
    this.activeDrain.clear()
    this.gateWaiters.clear()

    this.targetEpochs.clear()
    this.activeLifecycleOwner.clear()
    this.activeInFlightOps.clear()
    this.globalSuppressedStoppingIdentities.clear()
    this.targetCancelIntent.clear()
    this.blockedUnloadCache.clear()
    this.lastCrashAtMap.clear()
    this.residentSinceMap.clear()
    this.swapCancelContexts.clear()
    this.targetStoppingIdentity.clear()
    this.pendingSwapDraining.clear()
    this.targetStoppingMutex.clear()
    this.activeStoppingTasksByIdentity.clear()

    for (const load of Array.from(this.inflightLoads.values())) {
      if (load.watchdogTimer) {
        clearTimeout(load.watchdogTimer)
      }
    }
    this.inflightLoads.clear()
    this.inflightCapturedGenerations.clear()
    this.observedGeneration = 0
  }
}

/** 全局单例 */
export const moduleHibernationCoordinator = new ModuleHibernationCoordinator()
