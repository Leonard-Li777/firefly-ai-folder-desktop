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
import { isPluginTargetId, resolveColdStartPluginDemand } from '@pro'
import {
  AdmitRequest,
  BuiltinTargetId,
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
  SMALL_UMA_RAM_THRESHOLD_MB,
  TargetDemandEstimate,
  TargetId,
  TargetResourceMode,
  UmaStatus,
  VramDomainBucket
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
  /** 每个目标的预留拆分，用于目标级采样纪元核销与单桶不变量校验 */
  perTargetReservedRamMb: Map<TargetId, number>
  perTargetReservedVramMb: Map<TargetId, number>
  perTargetVramBucket: Map<TargetId, VramDomainBucket>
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

const BUILTIN_TARGETS: readonly BuiltinTargetId[] = [
  'ai_engine_llm',
  'ai_engine_mt',
  'ai_engine_wemm',
  'omni_ort',
  'inproc_ram_burst'
]

/** 显式内置目标默认资源需求表（Spec §2.1.2） */
export const DEFAULT_TARGET_DEMANDS: Readonly<
  Record<BuiltinTargetId, { ramMb: number; vramMb: number }>
> = {
  ai_engine_llm: { ramMb: 512, vramMb: 2048 },
  ai_engine_mt: { ramMb: 384, vramMb: 1024 },
  ai_engine_wemm: { ramMb: 512, vramMb: 1536 },
  omni_ort: { ramMb: 320, vramMb: 256 },
  inproc_ram_burst: { ramMb: 256, vramMb: 0 }
}

export interface ResolvedTargetResourceDemand {
  readonly ramMb: number
  readonly vramMb: number
  readonly vramDomainBucket: VramDomainBucket
  readonly umaStatus: UmaStatus
  readonly targetUsesGpu: boolean
  /** unknown 态非 P0 双保险同时计入静态 VRAM 预算的增量 */
  readonly dualInsuranceVramMb: number
}

/**
 * 单点纯函数：解析单个目标的 RAM / VRAM 需求与单桶归属（Spec v1.6.3 §2.1.2）。
 *
 * 规则：
 * 1. 目标 `ramMb` 恒记 RAM 桶，`vramDomainBucket: 'ram' | 'dgpu_vram'` 仅决定 VRAM 归属；
 * 2. `targetUsesGpu === false`（含 `inproc_ram_burst` / `cpu_ram` / `cpu` EP / `vramMb <= 0`）强制 `vramMb = 0, vramDomainBucket = 'ram'`；
 * 3. `confirmed_uma`（含混合双卡本绑定 iGPU 的目标）在本函数内一次性将 `vramMb` 折入 `ramMb` 并置 `vramMb = 0, vramDomainBucket = 'ram'`；
 * 4. `confirmed_discrete` 保持独立 VRAM（`vramDomainBucket = 'dgpu_vram'`）；
 * 5. `unknown` 走 fail-closed 双保险：P0 放行（仅计 RAM 不阻断未知 VRAM），非 P0 同时计入 RAM 与保守静态 VRAM 预算。
 */
export function resolveTargetResourceDemand(params: {
  request: Pick<AdmitRequest, 'targetModes' | 'targetDemands' | 'executionProvider' | 'priority'>
  target: TargetId
  telemetry?: ResourceTelemetrySnapshot | null
  historicalPeak?: { ramMb: number; vramMb: number }
}): ResolvedTargetResourceDemand {
  const { request, target, telemetry, historicalPeak } = params
  const demand = request.targetDemands?.[target]
  const mode = demand?.mode ?? request.targetModes?.[target]
  const ep = demand?.executionProvider ?? request.executionProvider
  const pluginUsesGpu =
    demand?.targetUsesGpu === true ||
    mode === 'gpu_heavy' ||
    mode === 'mixed_dml' ||
    (ep !== undefined && ep !== 'cpu')
  const fallback = isPluginTargetId(target)
    ? resolveColdStartPluginDemand(pluginUsesGpu)
    : (DEFAULT_TARGET_DEMANDS[target as BuiltinTargetId] ?? { ramMb: 256, vramMb: 0 })

  const rawRamMb = demand
    ? Math.max(0, Math.max(demand.ramMb, historicalPeak?.ramMb ?? 0))
    : Math.max(0, historicalPeak?.ramMb ?? fallback.ramMb)
  const rawVramMb = demand
    ? Math.max(0, Math.max(demand.vramMb, historicalPeak?.vramMb ?? 0))
    : Math.max(0, historicalPeak?.vramMb ?? fallback.vramMb)

  const targetUsesGpu =
    demand?.targetUsesGpu !== undefined
      ? demand.targetUsesGpu && rawVramMb > 0
      : target !== 'inproc_ram_burst' && mode !== 'cpu_ram' && ep !== 'cpu' && rawVramMb > 0

  if (!targetUsesGpu) {
    return {
      ramMb: rawRamMb,
      vramMb: 0,
      vramDomainBucket: 'ram',
      umaStatus: 'confirmed_uma',
      targetUsesGpu: false,
      dualInsuranceVramMb: 0
    }
  }

  // 解析目标级 UMA 三态（混合双卡本优先按 adapterLuid 精确查表）
  let umaStatus: UmaStatus = 'unknown'
  if (demand?.umaStatus) {
    umaStatus = demand.umaStatus
  } else {
    const requestedLuid = demand?.adapterLuid ?? telemetry?.activeAdapterLuid
    const adapters = telemetry?.hostSystem?.perAdapterVram
    if (requestedLuid) {
      const matched = adapters?.find(a => a.luid.toLowerCase() === requestedLuid.toLowerCase())
      // 指定了 LUID 但适配器列表无匹配时严禁猜 UMA，保持 unknown 走双保险
      umaStatus = matched ? matched.umaStatus : 'unknown'
    } else if (
      telemetry?.unifiedMemory === true ||
      telemetry?.hostSystem?.globalUnifiedMemory === true
    ) {
      umaStatus = 'confirmed_uma'
    } else if (telemetry?.unifiedMemory === false) {
      if (adapters && adapters.length > 0) {
        const discreteAdapters = adapters.filter(a => a.umaStatus === 'confirmed_discrete')
        if (discreteAdapters.length > 0) {
          umaStatus = 'confirmed_discrete'
        } else if (adapters.every(a => a.umaStatus === 'confirmed_uma')) {
          umaStatus = 'confirmed_uma'
        } else {
          umaStatus = 'unknown'
        }
      } else {
        umaStatus = 'confirmed_discrete'
      }
    }
  }

  if (umaStatus === 'confirmed_uma') {
    return {
      ramMb: rawRamMb + rawVramMb,
      vramMb: 0,
      vramDomainBucket: 'ram',
      umaStatus: 'confirmed_uma',
      targetUsesGpu: true,
      dualInsuranceVramMb: 0
    }
  }

  if (umaStatus === 'confirmed_discrete') {
    return {
      ramMb: rawRamMb,
      vramMb: rawVramMb,
      vramDomainBucket: 'dgpu_vram',
      umaStatus: 'confirmed_discrete',
      targetUsesGpu: true,
      dualInsuranceVramMb: 0
    }
  }

  // unknown 态：fail-closed 双保险
  if (request.priority === 'P0') {
    return {
      ramMb: rawRamMb,
      vramMb: 0,
      vramDomainBucket: 'ram',
      umaStatus: 'unknown',
      targetUsesGpu: true,
      dualInsuranceVramMb: 0
    }
  }
  return {
    ramMb: rawRamMb + rawVramMb,
    vramMb: rawVramMb,
    vramDomainBucket: 'dgpu_vram',
    umaStatus: 'unknown',
    targetUsesGpu: true,
    dualInsuranceVramMb: rawVramMb
  }
}

/**
 * 根据目标集合、EP、模式与资源池档位（小显存 dGPU 或小内存 UMA 统一池）推导排他槽集合
 */
export function computeExclusiveSlotKeys(params: {
  targets: readonly TargetId[]
  targetModes?: Partial<Record<TargetId, TargetResourceMode>>
  executionProvider?: ExecutionProvider
  gpuTotalMb?: number | null
  ramTotalMb?: number | null
  unifiedMemory?: boolean
  explicitKeys?: readonly string[]
}): string[] {
  const keys = new Set<string>(params.explicitKeys ?? [])
  const isSmallDiscreteGpu =
    !params.unifiedMemory &&
    typeof params.gpuTotalMb === 'number' &&
    params.gpuTotalMb > 0 &&
    params.gpuTotalMb <= SMALL_GPU_THRESHOLD_MB
  const isSmallUmaPool =
    params.unifiedMemory === true &&
    typeof params.ramTotalMb === 'number' &&
    params.ramTotalMb > 0 &&
    params.ramTotalMb <= SMALL_UMA_RAM_THRESHOLD_MB
  const isSmallResourcePool = isSmallDiscreteGpu || isSmallUmaPool

  for (const target of params.targets) {
    const mode = params.targetModes?.[target]
    const isCpuOnly = mode === 'cpu_ram' || params.executionProvider === 'cpu'

    if (target === 'ai_engine_llm') {
      keys.add('ai_engine:llm')
      if (!isCpuOnly && isSmallResourcePool) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'ai_engine_mt') {
      // ai_engine_mt 拥有独立槽，允许与大显存 LLM 共存；小资源池且非 CPU 时追加 gpu:heavy 互斥
      keys.add('ai_engine:mt')
      if (!isCpuOnly && isSmallResourcePool) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'ai_engine_wemm') {
      keys.add('ai_engine:wemm')
      if (!isCpuOnly) {
        keys.add('gpu:heavy')
      }
    } else if (target === 'omni_ort') {
      if (mode === 'gpu_heavy' || mode === 'mixed_dml' || params.executionProvider === 'dml') {
        if (isSmallResourcePool) {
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
  /** 动态目标注册表（内置 5 目标 + 动态 'plugin:*'） */
  private readonly registeredTargets = new Set<TargetId>(BUILTIN_TARGETS)
  /** 预热至内存的历史峰值估算表（key -> { ramMb, vramMb }），保证 tryAdmitSync 零 I/O */
  private readonly historicalPeakEstimates = new Map<string, { ramMb: number; vramMb: number }>()
  private initialized = false
  private currentSampleSeq = 0

  constructor() {
    for (const target of BUILTIN_TARGETS) {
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

  /** 注册动态目标（如 'plugin:cad'） */
  registerTarget(target: TargetId): void {
    this.registeredTargets.add(target)
    this.getResidency(target)
  }

  /**
   * 在同一同步账本域内原子注销动态目标：
   * 仅当 activeLeases === 0 && !resident && exited 时允许移除；内置目标不可注销。
   */
  unregisterTarget(
    target: TargetId,
    opts?: { exited?: boolean }
  ): { unregistered: boolean; reason?: string } {
    if ((BUILTIN_TARGETS as readonly string[]).includes(target)) {
      return { unregistered: false, reason: 'builtin_target' }
    }
    const activeLeases = this.getActiveLeasesForTarget(target)
    if (activeLeases.length > 0) {
      return { unregistered: false, reason: 'active_leases_present' }
    }
    const res = this.residencies.get(target)
    const isResident = !!res && (res.state !== 'absent' || res.residentMb > 0)
    if (isResident) {
      return { unregistered: false, reason: 'target_still_resident' }
    }
    const exited = opts?.exited ?? (!res || res.state === 'absent')
    if (!exited) {
      return { unregistered: false, reason: 'process_not_exited' }
    }
    this.registeredTargets.delete(target)
    this.residencies.delete(target)
    return { unregistered: true }
  }

  /** 账本全量目标视图：取 registered ∪ leased ∪ resident 并集 */
  getAllTrackedTargets(): TargetId[] {
    const union = new Set<TargetId>(this.registeredTargets)
    for (const lease of this.leases.values()) {
      if (!this.isLeaseLive(lease)) continue
      for (const t of lease.targets) {
        union.add(t)
      }
    }
    for (const [t, rec] of this.residencies.entries()) {
      if (rec.state !== 'absent' || rec.residentMb > 0) {
        union.add(t)
      }
    }
    return Array.from(union)
  }

  /**
   * 统计全插件（'plugin:*'）聚合内存占用（MB）：
   * 取 registered ∪ leased ∪ resident 并集，同一插件的租约预留与物理驻留取 max 绝不双算。
   */
  getPluginAggregateRamMb(incoming?: ReadonlyArray<{ target: TargetId; ramMb: number }>): {
    totalMb: number
    perPluginMb: Map<TargetId, number>
  } {
    const perPluginMb = new Map<TargetId, number>()
    for (const target of this.getAllTrackedTargets()) {
      if (!isPluginTargetId(target)) continue
      const res = this.residencies.get(target)
      const residentMb = res && res.state !== 'absent' ? Math.max(0, res.residentMb) : 0
      let pendingLeaseMb = 0
      for (const lease of this.leases.values()) {
        if (!this.isLeaseLive(lease)) continue
        if (!lease.reconciledTargets.has(target)) {
          pendingLeaseMb += lease.perTargetReservedRamMb.get(target) ?? 0
        }
      }
      const effectiveMb = Math.max(residentMb, pendingLeaseMb)
      if (effectiveMb > 0) {
        perPluginMb.set(target, effectiveMb)
      }
    }
    if (incoming) {
      for (const item of incoming) {
        if (!isPluginTargetId(item.target)) continue
        const existing = perPluginMb.get(item.target) ?? 0
        perPluginMb.set(item.target, Math.max(existing, Math.max(0, item.ramMb)))
      }
    }
    let totalMb = 0
    for (const mb of perPluginMb.values()) {
      totalMb += mb
    }
    return { totalMb, perPluginMb }
  }

  /** 查找当前无活跃租约的空闲驻留插件（按 lastUpdatedAt 升序，LRU 优先回收） */
  findIdleResidentPlugins(): TargetId[] {
    const idle: InternalResidencyRecord[] = []
    for (const target of this.getAllTrackedTargets()) {
      if (!isPluginTargetId(target)) continue
      const res = this.residencies.get(target)
      if (!res || (res.state === 'absent' && res.residentMb <= 0)) continue
      if (this.getActiveLeasesForTarget(target).length === 0) {
        idle.push(res)
      }
    }
    idle.sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt)
    return idle.map(r => r.target)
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

  /** 计算单个目标的需求估算（委托单点纯函数 resolveTargetResourceDemand） */
  resolveTargetDemand(
    target: TargetId,
    demand?: TargetDemandEstimate,
    context?: {
      request?: Pick<
        AdmitRequest,
        'targetModes' | 'targetDemands' | 'executionProvider' | 'priority'
      >
      telemetry?: ResourceTelemetrySnapshot | null
    }
  ): ResolvedTargetResourceDemand {
    const peakKey = demand?.profileKey ?? target
    const historicalPeak = this.historicalPeakEstimates.get(peakKey)
    const request: Pick<
      AdmitRequest,
      'targetModes' | 'targetDemands' | 'executionProvider' | 'priority'
    > = context?.request ?? {
      priority: 'P1',
      targetDemands: demand ? { [target]: demand } : undefined
    }
    return resolveTargetResourceDemand({
      request,
      target,
      telemetry: context?.telemetry ?? null,
      historicalPeak
    })
  }

  /** 计算当前全部未核销的在途预留总量（MB），按单桶（RAM / dGPU VRAM）精确累加 */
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
        if (
          !lease.reconciledTargets.has(target) &&
          lease.perTargetVramBucket.get(target) === 'dgpu_vram'
        ) {
          vramMb += v
        }
      }
    }
    return { ramMb, vramMb }
  }

  /**
   * 校验账本单桶不变量（Σ per-target reserved == bucket total），供 debug/CI 与单测断言
   */
  assertBucketInvariants(): { ramTotalMb: number; dgpuVramTotalMb: number } {
    let ramSum = 0
    let dgpuVramSum = 0
    for (const lease of this.leases.values()) {
      if (!this.isLeaseLive(lease)) continue
      let leaseRam = 0
      let leaseVram = 0
      for (const [target, r] of lease.perTargetReservedRamMb.entries()) {
        leaseRam += r
        if (!lease.reconciledTargets.has(target)) {
          ramSum += r
        }
      }
      for (const [target, v] of lease.perTargetReservedVramMb.entries()) {
        const bucket = lease.perTargetVramBucket.get(target) ?? 'ram'
        if (bucket === 'ram' && v !== 0) {
          throw new Error(
            `Ledger invariant violated: target=${target} bucket=ram but reservedVramMb=${v}`
          )
        }
        leaseVram += v
        if (!lease.reconciledTargets.has(target) && bucket === 'dgpu_vram') {
          dgpuVramSum += v
        }
      }
      if (leaseRam !== lease.reservedRamMb || leaseVram !== lease.reservedVramMb) {
        throw new Error(
          `Ledger invariant violated: lease=${lease.leaseId} sum(${leaseRam},${leaseVram}) != recorded(${lease.reservedRamMb},${lease.reservedVramMb})`
        )
      }
    }
    const pending = this.getPendingReservations()
    if (pending.ramMb !== ramSum || pending.vramMb !== dgpuVramSum) {
      throw new Error(
        `Ledger bucket total mismatch: pending=(${pending.ramMb},${pending.vramMb}) != sum=(${ramSum},${dgpuVramSum})`
      )
    }
    return { ramTotalMb: ramSum, dgpuVramTotalMb: dgpuVramSum }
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
    executionProvider?: ExecutionProvider
    telemetry?: ResourceTelemetrySnapshot | null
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
    const perTargetVramBucket = new Map<TargetId, VramDomainBucket>()
    let totalRam = 0
    let totalVram = 0

    for (const target of params.targets) {
      const resolved = this.resolveTargetDemand(target, params.targetDemands?.[target], {
        request: {
          priority: params.priority,
          targetModes: params.targetModes,
          targetDemands: params.targetDemands,
          executionProvider: params.executionProvider
        },
        telemetry: params.telemetry
      })
      const parentRam = parent?.perTargetReservedRamMb.get(target) ?? 0
      const parentVram = parent?.perTargetReservedVramMb.get(target) ?? 0
      // 实施期红线：parentLeaseId 子请求仅记增量预留 max(0, childEstimate - parentReserved)
      const deltaRam = Math.max(0, resolved.ramMb - parentRam)
      const deltaVram =
        resolved.vramDomainBucket === 'dgpu_vram' ? Math.max(0, resolved.vramMb - parentVram) : 0
      perTargetRam.set(target, deltaRam)
      perTargetVram.set(target, deltaVram)
      perTargetVramBucket.set(target, deltaVram > 0 ? 'dgpu_vram' : 'ram')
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
      perTargetVramBucket,
      reconciledTargets: new Set()
    }

    this.leases.set(lease.leaseId, lease)
    if (process.env.NODE_ENV !== 'production') {
      this.assertBucketInvariants()
    }
    return lease
  }

  /** 标记某租约的指定目标已进入 ready，绑定当前遥测 sampleSeq 作为核销围栏 */
  markTargetReady(
    leaseId: string,
    target?: TargetId,
    actualResidentMb?: number,
    sampleAt?: number
  ): void {
    const lease = this.leases.get(leaseId)
    if (!lease || lease.state === 'released') return
    const targetsToMark = target ? [target] : lease.targets
    const now = typeof sampleAt === 'number' && sampleAt > 0 ? sampleAt : Date.now()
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
    lease.perTargetVramBucket.clear()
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

    for (const target of this.getAllTrackedTargets()) {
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
    return this.getAllTrackedTargets().map(t => {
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
