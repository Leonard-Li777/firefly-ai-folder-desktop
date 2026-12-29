/**
 * Deep Module 1: 统一休眠策略与两波升级排空调度器 (HibernationPolicyScheduler)
 *
 * 替代原 4,197 行 4 级继承链 module-hibernation-coordinator 的策略裁决与排空编排：
 * - 统一 1.08x 显式滞回与 Windows Commit Charge 双控；
 * - CAS tryHibernate(target, expectedEpoch) 跨表互锁；
 * - 单一单调 deadlineAt 约束下的动态两波升级扇出（Wave 1 协作取消/优雅驱逐 → Wave 2 进程树强杀）；
 * - 严禁对 inproc_ram_burst 触发 ProcessTreePort 强杀，改为 60s 半开探测窗口。
 */

import { LeaseAndResidencyLedger, InternalLeaseRecord } from './lease-ledger'
import {
  AuditLoggerPort,
  DEFAULT_COMMIT_SAFETY_FLOOR_MB,
  DEFAULT_RAM_SAFETY_FLOOR_MB,
  DEFAULT_VRAM_SAFETY_FLOOR_MB,
  HYSTERESIS_RATIO,
  INPROC_BURST_PROBE_COOLDOWN_MS,
  PreemptReason,
  ProcessTreePort,
  QueueYieldPort,
  ResourceTelemetrySnapshot,
  RuntimeTargetPort,
  TargetEvictResult,
  TargetId,
  WAVE1_CHECKPOINT_MS
} from './types'

export interface PressureEvaluation {
  readonly underPressure: boolean
  readonly ramUnderPressure: boolean
  readonly vramUnderPressure: boolean
  readonly commitUnderPressure: boolean
}

export class HibernationPolicyScheduler {
  private memoryPressureActive = false
  private inprocBurstCooldownUntil = 0
  private inprocHalfOpenProbeInFlight = false

  constructor(
    private readonly ledger: LeaseAndResidencyLedger,
    private readonly runtimePort: RuntimeTargetPort,
    private readonly processTreePort: ProcessTreePort,
    private readonly queueYieldPort: QueueYieldPort,
    private readonly auditLogger?: AuditLoggerPort,
    private readonly ramFloorMb = DEFAULT_RAM_SAFETY_FLOOR_MB,
    private readonly vramFloorMb = DEFAULT_VRAM_SAFETY_FLOOR_MB,
    private readonly commitFloorMb = DEFAULT_COMMIT_SAFETY_FLOOR_MB,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  isMemoryPressureActive(): boolean {
    return this.memoryPressureActive
  }

  clearBackgroundPressure(reason: string): void {
    this.queueYieldPort.clearBackgroundPressure?.(reason)
  }

  getInprocBurstCooldownUntil(): number {
    return this.inprocBurstCooldownUntil
  }

  /**
   * 评估当前内存/显存/Commit Charge 压力（带 1.08x 显式滞回，防边界震荡）
   */
  evaluatePressure(snapshot: ResourceTelemetrySnapshot): PressureEvaluation {
    const releaseFactor = this.memoryPressureActive ? HYSTERESIS_RATIO : 1.0
    const pending = this.ledger.getPendingReservations()

    const isGlobalUma =
      snapshot.unifiedMemory === true || snapshot.hostSystem?.globalUnifiedMemory === true
    const effRamFree =
      snapshot.ram.freshness === 'live' || snapshot.ram.freshness === 'stale'
        ? (snapshot.ram.freeMb ?? 0) - pending.ramMb
        : null
    const effVramFree =
      !isGlobalUma && (snapshot.vram.freshness === 'live' || snapshot.vram.freshness === 'stale')
        ? (snapshot.vram.freeMb ?? 0) - pending.vramMb
        : null
    // Windows Commit Charge 仅在 live/stale 时生效；unsupported/unknown 显式降级不误判为 0
    const effCommitFree =
      snapshot.commitCharge.freshness === 'live' || snapshot.commitCharge.freshness === 'stale'
        ? (snapshot.commitCharge.freeMb ?? 0) - pending.ramMb
        : null

    const ramUnderPressure = effRamFree !== null && effRamFree < this.ramFloorMb * releaseFactor
    // UMA 架构（含 128MB 核显）共享系统 RAM/Commit 池，严禁触发独立 VRAM 假阳压力
    const vramUnderPressure = isGlobalUma
      ? false
      : effVramFree !== null && effVramFree < this.vramFloorMb * releaseFactor
    const commitUnderPressure =
      effCommitFree !== null && effCommitFree < this.commitFloorMb * releaseFactor

    const wasUnderPressure = this.memoryPressureActive
    const underPressure = ramUnderPressure || vramUnderPressure || commitUnderPressure
    this.memoryPressureActive = underPressure
    if (wasUnderPressure && !underPressure) {
      this.queueYieldPort.clearBackgroundPressure?.('pressure_relieved')
    }
    return { underPressure, ramUnderPressure, vramUnderPressure, commitUnderPressure }
  }

  /** 触发 inproc_ram_burst 60s 半开冷却窗口（绝不强杀主进程/Worker 进程树） */
  tripInprocBurstCooldown(now = this.nowFn()): void {
    this.inprocBurstCooldownUntil = now + INPROC_BURST_PROBE_COOLDOWN_MS
    this.inprocHalfOpenProbeInFlight = false
  }

  /** 检查 inproc_ram_burst 是否允许准入（冷却期内拒绝；到期后放行单个半开探针） */
  checkInprocBurstGate(now = this.nowFn()): {
    allowed: boolean
    isHalfOpenProbe: boolean
    retryAfterMs?: number
  } {
    if (this.inprocBurstCooldownUntil === 0) {
      return { allowed: true, isHalfOpenProbe: false }
    }
    if (now < this.inprocBurstCooldownUntil) {
      return {
        allowed: false,
        isHalfOpenProbe: false,
        retryAfterMs: this.inprocBurstCooldownUntil - now
      }
    }
    if (this.inprocHalfOpenProbeInFlight) {
      return { allowed: false, isHalfOpenProbe: false, retryAfterMs: 1000 }
    }
    this.inprocHalfOpenProbeInFlight = true
    return { allowed: true, isHalfOpenProbe: true }
  }

  completeInprocHalfOpenProbe(succeeded: boolean, now = this.nowFn()): void {
    this.inprocHalfOpenProbeInFlight = false
    if (succeeded) {
      this.inprocBurstCooldownUntil = 0
    } else {
      this.inprocBurstCooldownUntil = now + INPROC_BURST_PROBE_COOLDOWN_MS
    }
  }

  /**
   * CAS 幂等休眠（跨表互锁）：
   * 仅当 target 无活跃租约且 residency.targetEpoch === expectedEpoch 时进入 evicting 并执行驱逐。
   */
  async tryHibernate(params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
  }): Promise<{
    ok: boolean
    status: TargetEvictResult['status'] | 'cas_rejected'
    releasedMb?: number
  }> {
    // @pitfall: inproc_ram_burst 仅运行在主进程/渲染进程内存突发区，严禁触发外部进程树强杀或跨进程驱逐
    if (params.target === 'inproc_ram_burst') {
      this.tripInprocBurstCooldown()
      return { ok: true, status: 'evicted', releasedMb: 0 }
    }

    const acquired = this.ledger.tryBeginEvict(params.target, params.expectedEpoch, false)
    if (!acquired) {
      return { ok: false, status: 'cas_rejected' }
    }

    try {
      const res = await this.runtimePort.evictTarget({
        target: params.target,
        expectedEpoch: params.expectedEpoch,
        deadlineAt: params.deadlineAt,
        reason: params.reason
      })

      if (res.status === 'evicted' || res.status === 'already_absent') {
        this.ledger.completeEvict(params.target, true)
        this.auditLogger?.log({
          event: 'target_evicted',
          target: params.target,
          expectedEpoch: params.expectedEpoch,
          releasedMb: res.releasedMb ?? 0,
          reason: params.reason,
          status: res.status
        })
        return { ok: true, status: res.status, releasedMb: res.releasedMb }
      }

      this.ledger.completeEvict(params.target, false)
      if (res.status === 'skipped_busy') {
        const q = this.ledger.recordSkippedBusy(params.target)
        this.auditLogger?.log({
          event: 'target_evict_skipped_busy',
          target: params.target,
          consecutiveCount: q.count,
          quarantined: q.quarantined
        })
      }
      return { ok: false, status: res.status }
    } catch {
      this.ledger.completeEvict(params.target, false)
      return { ok: false, status: 'failed' }
    }
  }

  /**
   * 统一单调 deadlineAt 下的动态两波抢占与驱逐编排：
   * - Wave 1 (<= min(deadlineAt, now + 600ms)): 同步推进 evalEpoch 让后台队列让路 + 触发可取消租约 onPreempt + 优雅驱逐空闲/让出目标；
   * - Wave 2 (剩余预算): 若仍阻塞且允许强杀，升级至 ProcessTreePort 进程树强杀（严禁强杀 inproc_ram_burst）。
   */
  // @pitfall: 子预算（Wave 1 600ms / 单目标取消预算）必须严格服从同一个单调绝对 deadlineAt，
  // 绝不允许在 Wave 2 重置或延长总预算，也不允许把 skipped_busy 伪装成成功释放。
  async preemptAndEvict(params: {
    victims: readonly InternalLeaseRecord[]
    targetEvictions: readonly TargetId[]
    deadlineAt: number
    reason: PreemptReason
    allowForceKillWave2: boolean
  }): Promise<{ evictedTargets: TargetId[]; timedOut: boolean }> {
    const evictedTargets: TargetId[] = []
    const now = this.nowFn()
    if (now >= params.deadlineAt) {
      return { evictedTargets, timedOut: true }
    }

    // 1. 立即同步推进后台队列 evalEpoch，防止 TOCTOU 继续派发新任务
    this.queueYieldPort.yieldBackgroundQueues(params.reason)

    const wave1Deadline = Math.min(params.deadlineAt, now + WAVE1_CHECKPOINT_MS)

    // 2. Wave 1: 并发通知所有可取消的低优受害者租约协作让路
    const preemptTasks: Array<Promise<void>> = []
    for (const victim of params.victims) {
      if (victim.targets.includes('inproc_ram_burst')) {
        this.tripInprocBurstCooldown()
      }
      if (!victim.cancelable) continue
      victim.state = 'evicting'
      if (victim.onPreempt) {
        preemptTasks.push(
          Promise.resolve(victim.onPreempt(params.reason)).catch(() => {
            // 忽略单个回调异常，避免阻塞其余受害者让路
          })
        )
      }
    }

    if (preemptTasks.length > 0) {
      const remainingWave1 = Math.max(0, wave1Deadline - this.nowFn())
      await Promise.race([
        Promise.allSettled(preemptTasks),
        new Promise<void>(resolve => setTimeout(resolve, remainingWave1))
      ])
    }

    // 3. Wave 1 优雅驱逐目标（仅对已无活跃租约的外部目标发起 CAS 驱逐）
    const targetsToEvict = new Set<TargetId>(params.targetEvictions)
    for (const v of params.victims) {
      for (const t of v.targets) {
        targetsToEvict.add(t)
      }
    }

    const remainingAfterWave1: TargetId[] = []
    for (const target of targetsToEvict) {
      if (this.nowFn() >= params.deadlineAt) {
        return { evictedTargets, timedOut: true }
      }
      if (target === 'inproc_ram_burst') {
        this.tripInprocBurstCooldown()
        evictedTargets.push(target)
        continue
      }
      const res = this.ledger.getResidency(target)
      if (res.state === 'absent') continue

      const hib = await this.tryHibernate({
        target,
        expectedEpoch: res.targetEpoch,
        deadlineAt: Math.min(
          params.deadlineAt,
          this.nowFn() + Math.max(100, wave1Deadline - this.nowFn())
        ),
        reason: params.reason
      })
      if (hib.ok) {
        evictedTargets.push(target)
      } else {
        remainingAfterWave1.push(target)
      }
    }

    // 4. Wave 2 升级：仅当允许强杀（如 P0 紧急抢占）、仍有预算且存在未释放的外部进程目标时执行
    if (params.allowForceKillWave2 && remainingAfterWave1.length > 0) {
      for (const target of remainingAfterWave1) {
        if (this.nowFn() >= params.deadlineAt) {
          return { evictedTargets, timedOut: true }
        }
        // 红线双保险：绝不对 inproc_ram_burst 调用 ProcessTreePort
        if (target === 'inproc_ram_burst') continue

        const res = this.ledger.getResidency(target)
        if (!this.ledger.tryBeginEvict(target, res.targetEpoch, true)) {
          continue
        }
        try {
          const outcome = await this.processTreePort.terminateTargetTree(target, params.deadlineAt)
          if (outcome === 'killed') {
            this.ledger.completeEvict(target, true)
            // 同步清理该目标上被强杀的受害者租约
            for (const v of this.ledger.getActiveLeasesForTarget(target)) {
              if (params.victims.some(pv => pv.leaseId === v.leaseId)) {
                this.ledger.releaseLease(v.leaseId)
              }
            }
            evictedTargets.push(target)
            this.auditLogger?.log({
              event: 'wave2_force_killed',
              target,
              reason: params.reason
            })
          } else {
            this.ledger.completeEvict(target, false)
          }
        } catch {
          this.ledger.completeEvict(target, false)
        }
      }
    }

    return {
      evictedTargets,
      timedOut: this.nowFn() >= params.deadlineAt
    }
  }
}
