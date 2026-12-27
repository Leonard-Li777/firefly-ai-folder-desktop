/**
 * Deep Module 1: ResourceArbiter 主控门面
 *
 * 对外核心 4 方法契约：
 *   1. admit(request)         — 原子准入（支持复合目标、嵌套 parentLeaseId、两波抢占与 Shadow Mode）
 *   2. release(leaseId)       — 幂等释放（子释放绝不终止父租约）
 *   3. snapshot()             — 只读状态快照（双账本 + 遥测 + 冷却窗）
 *   4. notifySystemEvent(ev)  — 响应系统休眠/恢复/低电量/关机/遥测刷新/手动驱逐
 *
 * 附加内部/快路径入口：
 *   - init(preloadPeaks)      — 预热 historicalPeakEstimate 至内存 Map
 *   - tryAdmitSync(request)   — 100% 纯内存零 I/O 同步快路径（供 LocalInferenceLease ADR-0086 使用）
 */

import { HibernationPolicyScheduler } from './hibernation-policy-scheduler'
import {
  computeExclusiveSlotKeys,
  InternalLeaseRecord,
  LeaseAndResidencyLedger
} from './lease-ledger'
import {
  AdmitDecision,
  AdmitRequest,
  ArbiterSnapshot,
  AuditLoggerPort,
  DEFAULT_COMMIT_SAFETY_FLOOR_MB,
  DEFAULT_P0_BUDGET_MS,
  DEFAULT_RAM_SAFETY_FLOOR_MB,
  DEFAULT_VRAM_SAFETY_FLOOR_MB,
  LeaseHandle,
  PRIORITY_RANK,
  ProcessTreePort,
  QueueYieldPort,
  RejectReason,
  ResourceTelemetrySnapshot,
  RuntimeTargetPort,
  SystemEvent,
  TargetId,
  TelemetryPort
} from './types'

export interface ResourceArbiterOptions {
  readonly telemetryPort: TelemetryPort
  readonly runtimeTargetPort: RuntimeTargetPort
  readonly processTreePort: ProcessTreePort
  readonly queueYieldPort: QueueYieldPort
  readonly auditLogger?: AuditLoggerPort
  readonly shadowMode?: boolean
  readonly ramSafetyFloorMb?: number
  readonly vramSafetyFloorMb?: number
  readonly commitSafetyFloorMb?: number
  readonly now?: () => number
}

/** 零毒药错误码白名单：被仲裁器抢占或忙退避绝不可污染文件分析重试计数 */
export const ZERO_POISON_ARBITER_ERROR_CODES = new Set<string>([
  'ENGINE_BUSY',
  'ARBITER_PREEMPTED',
  'PREEMPTED_BY_HIGHER_PRIORITY',
  'INPROC_BURST_COOLDOWN',
  'TARGET_EVICTING',
  'INSUFFICIENT_RAM',
  'INSUFFICIENT_VRAM',
  'INSUFFICIENT_COMMIT_CHARGE'
])

export function isZeroPoisonArbiterError(err: unknown): boolean {
  if (!err) return false
  const code =
    typeof err === 'string'
      ? err
      : typeof (err as any)?.code === 'string'
        ? (err as any).code
        : typeof (err as any)?.message === 'string'
          ? (err as any).message
          : ''
  for (const token of ZERO_POISON_ARBITER_ERROR_CODES) {
    if (code.includes(token)) return true
  }
  return false
}

export class ResourceArbiter {
  private readonly ledger: LeaseAndResidencyLedger
  private readonly scheduler: HibernationPolicyScheduler
  private readonly telemetryPort: TelemetryPort
  private readonly auditLogger?: AuditLoggerPort
  private readonly ramFloorMb: number
  private readonly vramFloorMb: number
  private readonly commitFloorMb: number
  private readonly nowFn: () => number

  private shadowMode: boolean
  private lastTelemetry: ResourceTelemetrySnapshot | null = null

  constructor(options: ResourceArbiterOptions) {
    this.telemetryPort = options.telemetryPort
    this.auditLogger = options.auditLogger
    this.shadowMode = options.shadowMode ?? false
    this.ramFloorMb = options.ramSafetyFloorMb ?? DEFAULT_RAM_SAFETY_FLOOR_MB
    this.vramFloorMb = options.vramSafetyFloorMb ?? DEFAULT_VRAM_SAFETY_FLOOR_MB
    this.commitFloorMb = options.commitSafetyFloorMb ?? DEFAULT_COMMIT_SAFETY_FLOOR_MB
    this.nowFn = options.now ?? (() => Date.now())

    this.ledger = new LeaseAndResidencyLedger()
    this.scheduler = new HibernationPolicyScheduler(
      this.ledger,
      options.runtimeTargetPort,
      options.processTreePort,
      options.queueYieldPort,
      options.auditLogger,
      this.ramFloorMb,
      this.vramFloorMb,
      this.commitFloorMb,
      this.nowFn
    )
  }

  /**
   * 同步预热 historicalPeakEstimate 至内存 Map（必须在 tryAdmitSync 开放前完成）
   */
  init(preloadPeaks: ReadonlyArray<{ key: string; ramMb: number; vramMb: number }> = []): void {
    this.ledger.preloadHistoricalPeaks(preloadPeaks)
    const syncSnap = this.telemetryPort.sampleSync?.() ?? null
    if (syncSnap) {
      this.lastTelemetry = syncSnap
      this.ledger.reconcileTelemetrySample(syncSnap)
    }
  }

  setShadowMode(enabled: boolean): void {
    this.shadowMode = enabled
  }

  isShadowMode(): boolean {
    return this.shadowMode
  }

  /** 供单测或监控读取内部账本引用（只读视图通过 snapshot() 暴露） */
  getScheduler(): HibernationPolicyScheduler {
    return this.scheduler
  }

  /**
   * 纯内存同步准入快路径（100% 零 I/O、零 await，专供 LocalInferenceLease ADR-0086 同步契约调用）
   */
  tryAdmitSync(request: AdmitRequest): AdmitDecision {
    if (!this.ledger.isInitialized()) {
      this.ledger.preloadHistoricalPeaks([])
    }
    const now = this.nowFn()
    const deadlineAt = request.deadlineAt ?? now + DEFAULT_P0_BUDGET_MS
    const syncSnap = this.telemetryPort.sampleSync?.() ?? this.lastTelemetry
    if (syncSnap) {
      this.lastTelemetry = syncSnap
      this.ledger.reconcileTelemetrySample(syncSnap)
    }

    const slotKeys = computeExclusiveSlotKeys({
      targets: request.targets,
      targetModes: request.targetModes,
      executionProvider: request.executionProvider,
      gpuTotalMb: this.lastTelemetry?.vram.totalMb,
      explicitKeys: request.exclusiveSlotKeys
    })

    const rejection = this.checkAdmissionGatesSync(request, slotKeys, now)
    if (rejection) {
      if (this.shadowMode) {
        const lease = this.materializeLease(request, slotKeys, deadlineAt, true, now)
        this.auditLogger?.log({
          event: 'shadow_bypass_sync',
          callerId: request.callerId,
          wouldReject: rejection,
          targets: request.targets
        })
        return { admitted: true, lease, shadowWouldReject: rejection, evictedTargets: [] }
      }
      return { admitted: false, reason: rejection }
    }

    const lease = this.materializeLease(request, slotKeys, deadlineAt, false, now)
    return { admitted: true, lease, evictedTargets: [] }
  }

  /**
   * 异步原子准入（支持复合 targets[]、低优两波抢占驱逐与 Shadow Mode）
   */
  async admit(request: AdmitRequest): Promise<AdmitDecision> {
    if (!this.ledger.isInitialized()) {
      this.ledger.preloadHistoricalPeaks([])
    }
    const now = this.nowFn()
    const deadlineAt = request.deadlineAt ?? now + DEFAULT_P0_BUDGET_MS

    // 1. 采样最新遥测并推进采样纪元围栏核销
    const telemetry = await this.telemetryPort.sample().catch(() => this.lastTelemetry)
    if (telemetry) {
      this.lastTelemetry = telemetry
      this.ledger.reconcileTelemetrySample(telemetry)
      this.scheduler.evaluatePressure(telemetry)
    }

    const slotKeys = computeExclusiveSlotKeys({
      targets: request.targets,
      targetModes: request.targetModes,
      executionProvider: request.executionProvider,
      gpuTotalMb: this.lastTelemetry?.vram.totalMb,
      explicitKeys: request.exclusiveSlotKeys
    })

    // 2. 首轮门禁检查
    let rejection = this.checkAdmissionGatesSync(request, slotKeys, this.nowFn())
    let evictedTargets: TargetId[] = []

    // 3. 若因槽位冲突或资源不足被拒，且请求优先级高于在途持有者，启动统一 deadlineAt 下的两波抢占
    if (
      rejection &&
      (rejection === 'exclusive_slot_busy' ||
        rejection === 'insufficient_ram' ||
        rejection === 'insufficient_vram' ||
        rejection === 'insufficient_commit_charge')
    ) {
      const slotConflicts = this.ledger.findConflictingLeases(slotKeys, request.parentLeaseId)
      const hasSameOrHigherP0 = slotConflicts.some(
        c => PRIORITY_RANK[c.priority] <= PRIORITY_RANK[request.priority]
      )
      if (!hasSameOrHigherP0) {
        const victims =
          rejection === 'exclusive_slot_busy'
            ? slotConflicts
            : this.ledger.findPreemptableLeases(request.priority)

        if (victims.length > 0 && !this.shadowMode) {
          const preemptRes = await this.scheduler.preemptAndEvict({
            victims,
            targetEvictions: request.targets.filter(t => t !== 'inproc_ram_burst'),
            deadlineAt,
            reason: request.priority === 'P0' ? 'preempted_by_higher_priority' : 'memory_pressure',
            allowForceKillWave2: request.priority === 'P0'
          })
          evictedTargets = preemptRes.evictedTargets

          // 抢占后重新采样并复核准入门禁
          const postTelemetry = await this.telemetryPort.sample().catch(() => this.lastTelemetry)
          if (postTelemetry) {
            this.lastTelemetry = postTelemetry
            this.ledger.reconcileTelemetrySample(postTelemetry)
            this.scheduler.evaluatePressure(postTelemetry)
          }

          if (this.nowFn() >= deadlineAt) {
            rejection = 'deadline_exceeded'
          } else {
            rejection = this.checkAdmissionGatesSync(request, slotKeys, this.nowFn())
          }
        }
      } else if (request.priority === 'P0' && slotConflicts.some(c => c.priority === 'P0')) {
        rejection = 'p0_conflict'
      }
    }

    if (rejection) {
      if (this.shadowMode) {
        const lease = this.materializeLease(request, slotKeys, deadlineAt, true, this.nowFn())
        this.auditLogger?.log({
          event: 'shadow_bypass_async',
          callerId: request.callerId,
          priority: request.priority,
          wouldReject: rejection,
          targets: request.targets
        })
        return { admitted: true, lease, shadowWouldReject: rejection, evictedTargets }
      }
      this.auditLogger?.log({
        event: 'admit_rejected',
        decisionTraceId: `trace-${request.callerId}-${this.nowFn()}`,
        callerId: request.callerId,
        priority: request.priority,
        reason: rejection,
        targets: request.targets
      })
      const retryAfterMs =
        rejection === 'inproc_burst_cooldown'
          ? Math.max(500, this.scheduler.getInprocBurstCooldownUntil() - this.nowFn())
          : undefined
      return { admitted: false, reason: rejection, retryAfterMs }
    }

    const lease = this.materializeLease(request, slotKeys, deadlineAt, false, this.nowFn())
    this.auditLogger?.log({
      event: 'admit_granted',
      decisionTraceId: lease.leaseId,
      leaseId: lease.leaseId,
      callerId: request.callerId,
      priority: request.priority,
      targets: request.targets,
      evictedTargets
    })
    return { admitted: true, lease, evictedTargets }
  }

  /**
   * 幂等释放租约（子租约释放绝不终止父租约）
   */
  async release(leaseId: string): Promise<void> {
    const existing = this.ledger.getLease(leaseId)
    if (!existing) return
    const wasInproc = existing.targets.includes('inproc_ram_burst')
    const wasHighPriority = existing.priority === 'P0' || existing.priority === 'P1'
    this.ledger.releaseLease(leaseId)
    if (wasInproc) {
      this.scheduler.completeInprocHalfOpenProbe(true, this.nowFn())
    }
    if (wasHighPriority && !this.scheduler.isMemoryPressureActive()) {
      const remainingHigh = this.ledger
        .listLeaseViews(this.nowFn())
        .some(l => l.state !== 'released' && (l.priority === 'P0' || l.priority === 'P1'))
      if (!remainingHigh) {
        this.scheduler.clearBackgroundPressure('high_priority_lease_released')
      }
    }
    this.auditLogger?.log({
      event: 'lease_released',
      leaseId,
      callerId: existing.callerId
    })
  }

  /**
   * 只读运行态快照
   */
  snapshot(): ArbiterSnapshot {
    const now = this.nowFn()
    return {
      initialized: this.ledger.isInitialized(),
      shadowMode: this.shadowMode,
      telemetry: this.lastTelemetry,
      activeLeases: this.ledger.listLeaseViews(now),
      residencies: this.ledger.listResidencyViews(),
      inprocBurstCooldownUntil: this.scheduler.getInprocBurstCooldownUntil(),
      memoryPressureActive: this.scheduler.isMemoryPressureActive()
    }
  }

  /**
   * 统一系统事件入口（系统休眠/恢复/低电量/关机/外部遥测推送/手动驱逐）
   */
  async notifySystemEvent(event: SystemEvent): Promise<void> {
    const now = this.nowFn()
    switch (event.type) {
      case 'telemetry_refresh': {
        this.lastTelemetry = event.snapshot
        this.ledger.reconcileTelemetrySample(event.snapshot)
        this.scheduler.evaluatePressure(event.snapshot)
        return
      }
      case 'system_suspend':
      case 'app_shutdown': {
        const victims = this.ledger.findPreemptableLeases('P0')
        const targets: TargetId[] = ['ai_engine_llm', 'ai_engine_mt', 'ai_engine_wemm', 'omni_ort']
        await this.scheduler.preemptAndEvict({
          victims,
          targetEvictions: targets,
          deadlineAt: now + 3000,
          reason: event.type === 'app_shutdown' ? 'shutdown' : 'system_suspend',
          allowForceKillWave2: event.type === 'app_shutdown'
        })
        return
      }
      case 'manual_evict': {
        for (const target of event.targets) {
          const res = this.ledger.getResidency(target)
          await this.scheduler.tryHibernate({
            target,
            expectedEpoch: res.targetEpoch,
            deadlineAt: now + 3000,
            reason: event.reason
          })
        }
        return
      }
      case 'battery_low':
      case 'user_idle_changed':
      case 'system_resume':
      default:
        return
    }
  }

  /**
   * 同步执行全维度准入门禁核验（复合目标任一不满足即整体拒绝，保证原子性）
   */
  private checkAdmissionGatesSync(
    request: AdmitRequest,
    slotKeys: readonly string[],
    now: number
  ): RejectReason | null {
    // 1. 目标级状态与隔离检查（任一目标处于 evicting / 3次 skipped_busy 隔离即拒）
    for (const target of request.targets) {
      const res = this.ledger.getResidency(target)
      if (res.state === 'evicting') {
        return 'target_evicting'
      }
      if (this.ledger.isTargetQuarantined(target, now)) {
        return 'target_quarantined'
      }
      if (target === 'inproc_ram_burst') {
        const gate = this.scheduler.checkInprocBurstGate(now)
        if (!gate.allowed) {
          return 'inproc_burst_cooldown'
        }
      }
    }

    // 2. 排他槽交集检查（忽略自身祖先父租约）
    const conflicts = this.ledger.findConflictingLeases(slotKeys, request.parentLeaseId)
    if (conflicts.length > 0) {
      if (request.priority === 'P0' && conflicts.some(c => c.priority === 'P0')) {
        return 'p0_conflict'
      }
      return 'exclusive_slot_busy'
    }

    // 3. 资源余量判据（含未核销预留 + Windows Commit Charge 双控 + 分维四态遥测）
    if (!this.lastTelemetry) return null

    const pending = this.ledger.getPendingReservations()
    const parent = request.parentLeaseId ? this.ledger.getLease(request.parentLeaseId) : undefined
    let reqRamMb = 0
    let reqVramMb = 0
    let needsGpu = false

    for (const target of request.targets) {
      const est = this.ledger.resolveTargetDemand(target, request.targetDemands?.[target])
      const parentRam = parent?.perTargetReservedRamMb.get(target) ?? 0
      const parentVram = parent?.perTargetReservedVramMb.get(target) ?? 0
      reqRamMb += Math.max(0, est.ramMb - parentRam)
      const deltaVram = Math.max(0, est.vramMb - parentVram)
      reqVramMb += deltaVram
      if (
        deltaVram > 0 &&
        request.targetModes?.[target] !== 'cpu_ram' &&
        request.executionProvider !== 'cpu'
      ) {
        needsGpu = true
      }
    }

    const snap = this.lastTelemetry

    // 分维四态遥测：RAM/VRAM 为 unknown 时，低优（P2/P3）阻断，P0 允许降级放行避免误死锁
    if (snap.ram.freshness === 'unknown' && PRIORITY_RANK[request.priority] >= PRIORITY_RANK.P2) {
      return 'telemetry_unknown_blocked'
    }
    if (
      needsGpu &&
      snap.vram.freshness === 'unknown' &&
      PRIORITY_RANK[request.priority] >= PRIORITY_RANK.P2
    ) {
      return 'telemetry_unknown_blocked'
    }

    // RAM 余量检查
    if (
      (snap.ram.freshness === 'live' || snap.ram.freshness === 'stale') &&
      typeof snap.ram.freeMb === 'number'
    ) {
      const effectiveFreeRam = snap.ram.freeMb - pending.ramMb
      const requiredTotalRam = reqRamMb + (request.priority === 'P0' ? 0 : this.ramFloorMb)
      if (effectiveFreeRam < requiredTotalRam) {
        return 'insufficient_ram'
      }
    }

    // Windows Commit Charge 双控检查（unsupported 时显式跳过，绝不按 0 误判）
    if (
      (snap.commitCharge.freshness === 'live' || snap.commitCharge.freshness === 'stale') &&
      typeof snap.commitCharge.freeMb === 'number'
    ) {
      const effectiveFreeCommit = snap.commitCharge.freeMb - pending.ramMb
      const requiredCommit = reqRamMb + (request.priority === 'P0' ? 0 : this.commitFloorMb)
      if (effectiveFreeCommit < requiredCommit) {
        return 'insufficient_commit_charge'
      }
    }

    // VRAM 余量检查（统一内存架构下共享 RAM 预算池，不重复扣减）
    if (
      needsGpu &&
      !snap.unifiedMemory &&
      (snap.vram.freshness === 'live' || snap.vram.freshness === 'stale') &&
      typeof snap.vram.freeMb === 'number'
    ) {
      const effectiveFreeVram = snap.vram.freeMb - pending.vramMb
      const requiredVram = reqVramMb + (request.priority === 'P0' ? 0 : this.vramFloorMb)
      if (effectiveFreeVram < requiredVram) {
        return 'insufficient_vram'
      }
    }

    return null
  }

  private materializeLease(
    request: AdmitRequest,
    slotKeys: readonly string[],
    deadlineAt: number,
    shadowBypassed: boolean,
    now: number
  ): LeaseHandle {
    // 实施期红线：每次 admit 必生成全新唯一 leaseId，严禁跨调用方静默复用
    const record: InternalLeaseRecord = this.ledger.createLease({
      callerId: request.callerId,
      priority: request.priority,
      targets: request.targets,
      targetModes: request.targetModes,
      targetDemands: request.targetDemands,
      exclusiveSlotKeys: slotKeys,
      parentLeaseId: request.parentLeaseId,
      cancelable: request.cancelable ?? request.priority !== 'P0',
      blockingHttp: request.blockingHttp ?? false,
      ttlMs: request.ttlMs,
      deadlineAt,
      onPreempt: request.onPreempt,
      now
    })

    return {
      leaseId: record.leaseId,
      callerId: record.callerId,
      priority: record.priority,
      targets: record.targets,
      exclusiveSlotKeys: record.exclusiveSlotKeys,
      parentLeaseId: record.parentLeaseId,
      shadowBypassed,
      admittedAt: record.admittedAt,
      deadlineAt: record.deadlineAt,
      release: async () => {
        await this.release(record.leaseId)
      },
      markReady: (target?: TargetId, actualResidentMb?: number) => {
        this.ledger.markTargetReady(record.leaseId, target, actualResidentMb)
      },
      touchHeartbeat: () => {
        this.ledger.touchHeartbeat(record.leaseId, this.nowFn())
      },
      isReleased: () => record.state === 'released'
    }
  }
}
