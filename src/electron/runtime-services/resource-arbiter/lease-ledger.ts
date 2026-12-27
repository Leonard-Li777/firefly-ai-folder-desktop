/**
 * Deep Module 1: LeaseLedger & ResidencyLedger 双账本与跨表互锁
 *
 * 铁律：
 * 1. LeaseLedger 严格 4 态（admitting | active | evicting | released），ttlExpired 为派生布尔标记；
 * 2. ResidencyLedger 严格 4 态（absent | loading | ready | evicting）+ 单调 targetEpoch；
 * 3. historicalPeakEstimate 在 init() 预热至内存 Map，保证 tryAdmitSync 100% 纯内存零 I/O；
 * 4. leaseId 永不跨调用方静默复用；parentLeaseId 子请求仅记增量预留，子释放不终止父租约；
 * 5. 目标级采样纪元围栏：仅当新遥测 sampleSeq > target.lastReadySampleSeq 时核销预留，防双花与 Chrome 噪音。
 */

import * as crypto from 'node:crypto'
import {
  DEFAULT_LEASE_TTL_MS,
  ExecutionProvider,
  LeaseRecordView,
  LeaseState,
  Priority,
  PRIORITY_RANK,
  ResidencyRecordView,
  ResidencyState,
  ResourceTelemetrySnapshot,
  SKIPPED_BUSY_QUARANTINE_MS,
  SKIPPED_BUSY_QUARANTINE_THRESHOLD,
  SMALL_GPU_THRESHOLD_MB,
  TargetDemandEstimate,
  TargetId,
  TargetResourceMode
} from './types'

export interface InternalLeaseRecord {
  readonly leaseId: string
  readonly callerId: string
  readonly priority: Priority
  readonly targets: readonly TargetId[]
  readonly targetModes: Readonly<Partial<Record<TargetId, TargetResourceMode>>>
  readonly exclusiveSlotKeys: readonly string[]
  readonly parentLeaseId?: string
  readonly cancelable: boolean
  readonly blockingHttp: boolean
  readonly ttlMs: number
  readonly admittedAt: number
  readonly deadlineAt: number
  readonly onPreempt?: (reason: any) => Promise<void> | void
  state: LeaseState
  lastHeartbeatAt: number
  reservedRamMb: number
  reservedVramMb: number
  /** 每个目标的预留拆分，用于目标级采样纪元核销 */
  perTargetReservedRamMb: Map<TargetId, number>
  perTargetReservedVramMb: Map<TargetId, number>
  /** 已经过采样纪元核销的目标集合 */
  reconciledTargets: Set<TargetId>
}

export interface InternalResidencyRecord {
  readonly target: TargetId
  state: ResidencyState
  targetEpoch: number
  residentMb: number
  lastReadySampleSeq: number
  lastUpdatedAt: number
  consecutiveSkippedBusy: number
  quarantinedUntil: number
}

const ALL_TARGETS: readonly TargetId[] = [
  'ai_engine_llm',
  'ai_engine_mt',
  'ai_engine_wemm',
  'omni_ort',
  'inproc_ram_burst'
]

/**
 * 根据目标集合、EP、模式与 GPU 显存总容量推导排他槽集合（交集非空即互斥）
 */
export function computeExclusiveSlotKeys(params: {
  targets: readonly TargetId[]
  targetModes?: Partial<Record<TargetId, TargetResourceMode>>
  executionProvider?: ExecutionProvider
  gpuTotalMb?: number | null
  explicitKeys?: readonly string[]
}): string[] {
  const keys = new Set<string>(params.explicitKeys ?? [])
  const isSmallGpu =
    typeof params.gpuTotalMb === 'number' &&
    params.gpuTotalMb > 0 &&
    params.gpuTotalMb <= SMALL_GPU_THRESHOLD_MB

  for (const target of params.targets) {
    const mode = params.targetModes?.[target]
    const isCpuOnly = mode === 'cpu_ram' || params.executionProvider === 'cpu'

    if (target === 'ai_engine_llm') {
      keys.add('ai_engine:llm')
      if (!isCpuOnly && isSmallGpu) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'ai_engine_mt') {
      // ai_engine_mt 拥有独立槽，允许与大显存 LLM 共存；<=8GiB 且非 CPU 时追加 gpu:heavy 互斥
      keys.add('ai_engine:mt')
      if (!isCpuOnly && isSmallGpu) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'ai_engine_wemm') {
      keys.add('ai_engine:wemm')
      if (!isCpuOnly) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'omni_ort') {
      if (mode === 'gpu_heavy' || mode === 'mixed_dml' || params.executionProvider === 'dml') {
        if (isSmallGpu) {
          keys.add('gpu:heavy')
        }
      }
    }
  }

  return Array.from(keys).sort()
}

export class LeaseAndResidencyLedger {
  private readonly leases = new Map<string, InternalLeaseRecord>()
  private readonly residencies = new Map<TargetId, InternalResidencyRecord>()
  /** 预热至内存的历史峰值估算表（key -> { ramMb, vramMb }），保证 tryAdmitSync 零 I/O */
  private readonly historicalPeakEstimates = new Map<string, { ramMb: number; vramMb: number }>()
  private initialized = false
  private currentSampleSeq = 0

  constructor() {
    for (const target of ALL_TARGETS) {
      this.residencies.set(target, {
        target,
        state: 'absent',
        targetEpoch: 1,
        residentMb: 0,
        lastReadySampleSeq: 0,
        lastUpdatedAt: Date.now(),
        consecutiveSkippedBusy: 0,
        quarantinedUntil: 0
      })
    }
  }

  /** 在 init() 阶段从 KV/持久化源预热历史峰值估算到内存 Map */
  preloadHistoricalPeaks(
    entries: ReadonlyArray<{ key: string; ramMb: number; vramMb: number }>
  ): void {
    this.historicalPeakEstimates.clear()
    for (const item of entries) {
      if (item.key) {
        this.historicalPeakEstimates.set(item.key, {
          ramMb: Math.max(0, item.ramMb),
          vramMb: Math.max(0, item.vramMb)
        })
      }
    }
    this.initialized = true
  }

  isInitialized(): boolean {
    return this.initialized
  }

  recordHistoricalPeak(key: string, ramMb: number, vramMb: number): void {
    const prev = this.historicalPeakEstimates.get(key)
    this.historicalPeakEstimates.set(key, {
      ramMb: Math.max(prev?.ramMb ?? 0, Math.max(0, ramMb)),
      vramMb: Math.max(prev?.vramMb ?? 0, Math.max(0, vramMb))
    })
  }

  getHistoricalPeak(key: string): { ramMb: number; vramMb: number } | undefined {
    return this.historicalPeakEstimates.get(key)
  }

  getResidency(target: TargetId): InternalResidencyRecord {
    let rec = this.residencies.get(target)
    if (!rec) {
      rec = {
        target,
        state: 'absent',
        targetEpoch: 1,
        residentMb: 0,
        lastReadySampleSeq: 0,
        lastUpdatedAt: Date.now(),
        consecutiveSkippedBusy: 0,
        quarantinedUntil: 0
      }
      this.residencies.set(target, rec)
    }
    return rec
  }

  getLease(leaseId: string): InternalLeaseRecord | undefined {
    return this.leases.get(leaseId)
  }

  /** 检查租约是否处于活跃占位（admitting / active / evicting 均计入占位，直至 released） */
  isLeaseLive(lease: InternalLeaseRecord): boolean {
    return lease.state !== 'released'
  }

  /** 派生 ttlExpired 标记：不修改 4 态枚举，且对 P0 / cancelable=false / blockingHttp 豁免 */
  isLeaseTtlExpired(lease: InternalLeaseRecord, now = Date.now()): boolean {
    if (lease.state !== 'active') return false
    if (lease.priority === 'P0' || !lease.cancelable || lease.blockingHttp) return false
    return now - lease.lastHeartbeatAt > lease.ttlMs
  }

  /** 返回持有指定目标的所有未释放租约 */
  getActiveLeasesForTarget(target: TargetId): InternalLeaseRecord[] {
    const out: InternalLeaseRecord[] = []
    for (const lease of this.leases.values()) {
      if (this.isLeaseLive(lease) && lease.targets.includes(target)) {
        out.push(lease)
      }
    }
    return out
  }

  /** 判定两个租约是否存在父子血缘关系（允许子租约继承父租约的排他槽） */
  isDescendantOf(childParentId: string | undefined, candidateAncestorId: string): boolean {
    let cur = childParentId
    const visited = new Set<string>()
    while (cur) {
      if (cur === candidateAncestorId) return true
      if (visited.has(cur)) break
      visited.add(cur)
      cur = this.leases.get(cur)?.parentLeaseId
    }
    return false
  }

  /** 检查排他槽冲突（交集非空即冲突；忽略自身祖先父租约） */
  findConflictingLeases(
    slotKeys: readonly string[],
    parentLeaseId?: string
  ): InternalLeaseRecord[] {
    if (slotKeys.length === 0) return []
    const requested = new Set(slotKeys)
    const conflicts: InternalLeaseRecord[] = []

    for (const lease of this.leases.values()) {
      if (!this.isLeaseLive(lease)) continue
      if (parentLeaseId && this.isDescendantOf(parentLeaseId, lease.leaseId)) {
        continue
      }
      const intersects = lease.exclusiveSlotKeys.some(k => requested.has(k))
      if (intersects) {
        conflicts.push(lease)
      }
    }
    return conflicts
  }

  /** 计算单个目标的需求估算（优先显式 demand，其次内存预热的 historicalPeakEstimate） */
  resolveTargetDemand(
    target: TargetId,
    demand?: TargetDemandEstimate
  ): { ramMb: number; vramMb: number } {
    if (demand) {
      const peak = demand.profileKey
        ? this.historicalPeakEstimates.get(demand.profileKey)
        : undefined
      return {
        ramMb: Math.max(demand.ramMb, peak?.ramMb ?? 0),
        vramMb: Math.max(demand.vramMb, peak?.vramMb ?? 0)
      }
    }
    const peak = this.historicalPeakEstimates.get(target)
    if (peak) return { ...peak }
    // 默认保守估算
    switch (target) {
      case 'ai_engine_llm':
        return { ramMb: 512, vramMb: 2048 }
      case 'ai_engine_mt':
        return { ramMb: 384, vramMb: 1024 }
      case 'ai_engine_wemm':
        return { ramMb: 512, vramMb: 1536 }
      case 'omni_ort':
        return { ramMb: 320, vramMb: 256 }
      case 'inproc_ram_burst':
        return { ramMb: 256, vramMb: 0 }
    }
  }

  /** 计算当前全部未核销的在途预留总量（MB） */
  getPendingReservations(): { ramMb: number; vramMb: number } {
    let ramMb = 0
    let vramMb = 0
    for (const lease of this.leases.values()) {
      if (!this.isLeaseLive(lease)) continue
      for (const [target, r] of lease.perTargetReservedRamMb.entries()) {
        if (!lease.reconciledTargets.has(target)) {
          ramMb += r
        }
      }
      for (const [target, v] of lease.perTargetReservedVramMb.entries()) {
        if (!lease.reconciledTargets.has(target)) {
          vramMb += v
        }
      }
    }
    return { ramMb, vramMb }
  }

  /**
   * 原子创建租约并同步登记预留（支持 parentLeaseId 增量预留与单调递增唯一 leaseId）
   */
  createLease(params: {
    callerId: string
    priority: Priority
    targets: readonly TargetId[]
    targetModes?: Partial<Record<TargetId, TargetResourceMode>>
    targetDemands?: Partial<Record<TargetId, TargetDemandEstimate>>
    exclusiveSlotKeys: readonly string[]
    parentLeaseId?: string
    cancelable: boolean
    blockingHttp: boolean
    ttlMs?: number
    deadlineAt: number
    onPreempt?: (reason: any) => Promise<void> | void
    now?: number
  }): InternalLeaseRecord {
    const now = params.now ?? Date.now()
    const parent = params.parentLeaseId ? this.leases.get(params.parentLeaseId) : undefined
    const perTargetRam = new Map<TargetId, number>()
    const perTargetVram = new Map<TargetId, number>()
    let totalRam = 0
    let totalVram = 0

    for (const target of params.targets) {
      const est = this.resolveTargetDemand(target, params.targetDemands?.[target])
      const parentRam = parent?.perTargetReservedRamMb.get(target) ?? 0
      const parentVram = parent?.perTargetReservedVramMb.get(target) ?? 0
      // 实施期红线：parentLeaseId 子请求仅记增量预留 max(0, childEstimate - parentReserved)
      const deltaRam = Math.max(0, est.ramMb - parentRam)
      const deltaVram = Math.max(0, est.vramMb - parentVram)
      perTargetRam.set(target, deltaRam)
      perTargetVram.set(target, deltaVram)
      totalRam += deltaRam
      totalVram += deltaVram

      const res = this.getResidency(target)
      if (res.state === 'absent') {
        res.state = 'loading'
        res.lastUpdatedAt = now
      }
    }

    const lease: InternalLeaseRecord = {
      leaseId: `lease_${now}_${crypto.randomUUID().slice(0, 8)}`,
      callerId: params.callerId,
      priority: params.priority,
      targets: [...params.targets],
      targetModes: { ...(params.targetModes ?? {}) },
      exclusiveSlotKeys: [...params.exclusiveSlotKeys],
      parentLeaseId: params.parentLeaseId,
      cancelable: params.cancelable,
      blockingHttp: params.blockingHttp,
      ttlMs: params.ttlMs ?? DEFAULT_LEASE_TTL_MS,
      admittedAt: now,
      deadlineAt: params.deadlineAt,
      onPreempt: params.onPreempt,
      state: 'active',
      lastHeartbeatAt: now,
      reservedRamMb: totalRam,
      reservedVramMb: totalVram,
      perTargetReservedRamMb: perTargetRam,
      perTargetReservedVramMb: perTargetVram,
      reconciledTargets: new Set()
    }

    this.leases.set(lease.leaseId, lease)
    return lease
  }

  /** 标记某租约的指定目标已进入 ready，绑定当前遥测 sampleSeq 作为核销围栏 */
  markTargetReady(leaseId: string, target?: TargetId, actualResidentMb?: number): void {
    const lease = this.leases.get(leaseId)
    if (!lease || lease.state === 'released') return
    const targetsToMark = target ? [target] : lease.targets
    const now = Date.now()
    for (const t of targetsToMark) {
      const res = this.getResidency(t)
      if (res.state !== 'evicting') {
        res.state = 'ready'
        res.lastReadySampleSeq = this.currentSampleSeq
        res.lastUpdatedAt = now
        if (typeof actualResidentMb === 'number' && actualResidentMb >= 0) {
          res.residentMb = actualResidentMb
        }
      }
    }
  }

  touchHeartbeat(leaseId: string, now = Date.now()): void {
    const lease = this.leases.get(leaseId)
    if (lease && lease.state === 'active') {
      lease.lastHeartbeatAt = now
    }
  }

  /** 释放单个租约（子释放绝不终止父租约） */
  releaseLease(leaseId: string): boolean {
    const lease = this.leases.get(leaseId)
    if (!lease || lease.state === 'released') return false
    lease.state = 'released'
    lease.perTargetReservedRamMb.clear()
    lease.perTargetReservedVramMb.clear()
    lease.reconciledTargets.clear()
    this.leases.delete(leaseId)
    return true
  }

  /**
   * 遥测采样纪元围栏核销（ISS-R1）：
   * 仅当新样本 sampleSeq 严格大于某目标的 lastReadySampleSeq（表明样本采自目标 ready 之后）时，
   * 才核销该目标上活跃租约的预留估算，避免异步遥测窗口造成双花或被 Chrome 噪音误消。
   */
  reconcileTelemetrySample(snapshot: ResourceTelemetrySnapshot): void {
    if (snapshot.sampleSeq <= this.currentSampleSeq) return
    this.currentSampleSeq = snapshot.sampleSeq

    for (const target of ALL_TARGETS) {
      const res = this.getResidency(target)
      const reportedResident = snapshot.perTargetResidentMb?.[target]
      if (typeof reportedResident === 'number' && reportedResident >= 0) {
        res.residentMb = reportedResident
      }
      const reportedState = snapshot.perTargetResidency?.[target]
      if (reportedState && res.state !== 'evicting') {
        res.state = reportedState
      }

      if (res.state === 'ready' && snapshot.sampleSeq > res.lastReadySampleSeq) {
        for (const lease of this.leases.values()) {
          if (this.isLeaseLive(lease) && lease.targets.includes(target)) {
            lease.reconciledTargets.add(target)
          }
        }
      }
    }
  }

  /** CAS 尝试将目标置为 evicting（跨表互锁：存在活跃租约或 epoch 不匹配即拒绝） */
  tryBeginEvict(target: TargetId, expectedEpoch: number, allowWithActiveLeases = false): boolean {
    const res = this.getResidency(target)
    if (res.targetEpoch !== expectedEpoch) return false
    if (res.state === 'evicting' || res.state === 'absent') return false
    if (!allowWithActiveLeases && this.getActiveLeasesForTarget(target).length > 0) {
      return false
    }
    res.state = 'evicting'
    res.lastUpdatedAt = Date.now()
    return true
  }

  /** 完成驱逐：推进 targetEpoch 并清空驻留状态 */
  completeEvict(target: TargetId, succeeded: boolean): void {
    const res = this.getResidency(target)
    res.lastUpdatedAt = Date.now()
    if (succeeded) {
      res.state = 'absent'
      res.residentMb = 0
      res.targetEpoch += 1
      res.consecutiveSkippedBusy = 0
    } else if (res.state === 'evicting') {
      res.state = 'ready'
    }
  }

  /** 记录连续非超时 skipped_busy，达到 3 次触发隔离窗口 */
  recordSkippedBusy(target: TargetId, now = Date.now()): { quarantined: boolean; count: number } {
    const res = this.getResidency(target)
    res.consecutiveSkippedBusy += 1
    if (res.consecutiveSkippedBusy >= SKIPPED_BUSY_QUARANTINE_THRESHOLD) {
      res.quarantinedUntil = now + SKIPPED_BUSY_QUARANTINE_MS
      return { quarantined: true, count: res.consecutiveSkippedBusy }
    }
    return { quarantined: false, count: res.consecutiveSkippedBusy }
  }

  isTargetQuarantined(target: TargetId, now = Date.now()): boolean {
    const res = this.getResidency(target)
    if (res.quarantinedUntil > now) return true
    if (res.quarantinedUntil > 0 && res.quarantinedUntil <= now) {
      res.quarantinedUntil = 0
      res.consecutiveSkippedBusy = 0
    }
    return false
  }

  /** 按优先级从低到高排序可被抢占的活跃租约（严格小于 requestorPriority） */
  findPreemptableLeases(
    requestorPriority: Priority,
    filterTargets?: readonly TargetId[]
  ): InternalLeaseRecord[] {
    const reqRank = PRIORITY_RANK[requestorPriority]
    const candidates: InternalLeaseRecord[] = []
    for (const lease of this.leases.values()) {
      if (!this.isLeaseLive(lease)) continue
      if (PRIORITY_RANK[lease.priority] <= reqRank) continue
      if (filterTargets && !lease.targets.some(t => filterTargets.includes(t))) continue
      candidates.push(lease)
    }
    // 先驱逐最低优（P3 -> P2 -> P1），同优按最近心跳最早优先
    candidates.sort((a, b) => {
      const rankDiff = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]
      if (rankDiff !== 0) return rankDiff
      return a.lastHeartbeatAt - b.lastHeartbeatAt
    })
    return candidates
  }

  listLeaseViews(now = Date.now()): LeaseRecordView[] {
    return Array.from(this.leases.values()).map(l => ({
      leaseId: l.leaseId,
      callerId: l.callerId,
      priority: l.priority,
      targets: [...l.targets],
      state: l.state,
      ttlExpired: this.isLeaseTtlExpired(l, now),
      cancelable: l.cancelable,
      blockingHttp: l.blockingHttp,
      parentLeaseId: l.parentLeaseId,
      exclusiveSlotKeys: [...l.exclusiveSlotKeys],
      reservedRamMb: l.reservedRamMb,
      reservedVramMb: l.reservedVramMb,
      admittedAt: l.admittedAt
    }))
  }

  listResidencyViews(): ResidencyRecordView[] {
    return ALL_TARGETS.map(t => {
      const r = this.getResidency(t)
      return {
        target: r.target,
        state: r.state,
        targetEpoch: r.targetEpoch,
        residentMb: r.residentMb,
        lastReadySampleSeq: r.lastReadySampleSeq,
        consecutiveSkippedBusy: r.consecutiveSkippedBusy,
        quarantinedUntil: r.quarantinedUntil
      }
    })
  }
}
