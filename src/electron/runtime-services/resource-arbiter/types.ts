/**
 * Deep Module 1: ResourceArbiter 核心类型契约与四条端口接缝
 * 遵循 L3 规格书: docs/specs/unified-ram-vram-arbiter-and-scheduling-spec.md (v1.8 Final Locked)
 */

export type Priority = 'P0' | 'P1' | 'P2' | 'P3'

export const PRIORITY_RANK: Readonly<Record<Priority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3
}

export type BuiltinTargetId =
  | 'ai_engine_llm'
  | 'ai_engine_mt'
  | 'ai_engine_wemm'
  | 'omni_ort'
  | 'inproc_ram_burst'

export type TargetId = BuiltinTargetId | `plugin:${string}`

export type ExecutionProvider = 'cuda' | 'vulkan' | 'dml' | 'cpu'

export type TargetResourceMode = 'gpu_heavy' | 'cpu_ram' | 'mixed_dml'

/** 租约 4 态机（绝不混入 stale；ttlExpired 为独立派生标记） */
export type LeaseState = 'admitting' | 'active' | 'evicting' | 'released'

/** 物理驻留 4 态机 */
export type ResidencyState = 'absent' | 'loading' | 'ready' | 'evicting'

/** 分维遥测新鲜度四态 */
export type TelemetryFreshness = 'live' | 'stale' | 'unknown' | 'unsupported'

/** 适配器/目标级统一内存架构三态 */
export type UmaStatus = 'confirmed_uma' | 'confirmed_discrete' | 'unknown'

/** 目标级显存归属桶（单活跃 dGPU 模型：RAM 桶或 dGPU 独立 VRAM 桶） */
export type VramDomainBucket = 'ram' | 'dgpu_vram'

export interface PerAdapterVramTelemetry {
  readonly adapterIndex: number
  readonly name: string
  readonly luid: string
  readonly dedicatedTotalMb: number
  readonly dedicatedUsedMb: number | null
  readonly sharedSystemMb: number
  readonly umaStatus: UmaStatus
  readonly isDiscrete: boolean
}

export interface HostSystemTelemetry {
  readonly platform: string
  readonly totalRamMb: number
  readonly availableRamMb: number
  readonly commitLimitMb: number | null
  readonly commitUsedMb: number | null
  readonly commitFreeMb: number | null
  readonly perAdapterVram: readonly PerAdapterVramTelemetry[]
  readonly globalUnifiedMemory: boolean
}

export interface TelemetryDimension {
  readonly freeMb: number | null
  readonly totalMb: number | null
  readonly usedMb?: number | null
  readonly freshness: TelemetryFreshness
  readonly source?: string
}

export interface ResourceTelemetrySnapshot {
  readonly sampleSeq: number
  readonly sampledAt: number
  readonly ram: TelemetryDimension
  readonly vram: TelemetryDimension
  readonly commitCharge: TelemetryDimension
  readonly unifiedMemory: boolean
  /** 宿主机全平台系统内存与多适配器 LUID 探针快照（来自 Omni /v1/runtime/memory） */
  readonly hostSystem?: HostSystemTelemetry
  /** 当前活跃默认 GPU 适配器 LUID（混合双卡本场景按目标区分 iGPU / dGPU） */
  readonly activeAdapterLuid?: string
  /** 目标级实时驻留估算（MB），用于采样纪元围栏核销 */
  readonly perTargetResidentMb?: Partial<Record<TargetId, number>>
  /** 目标级当前物理状态快照 */
  readonly perTargetResidency?: Partial<Record<TargetId, ResidencyState>>
}

export interface TargetDemandEstimate {
  readonly ramMb: number
  readonly vramMb: number
  readonly executionProvider?: ExecutionProvider
  readonly mode?: TargetResourceMode
  /** 用于 historicalPeakEstimate 查找的键，如 `omni_ort:clip_zh` */
  readonly profileKey?: string
  /** 目标是否使用 GPU（显式 false 时强制 vramMb = 0） */
  readonly targetUsesGpu?: boolean
  /** 目标绑定的 GPU 适配器 LUID（混合双卡本精准归属 iGPU UMA 或 dGPU） */
  readonly adapterLuid?: string
  /** 目标级显式 UMA 三态覆盖（优先于全局 unifiedMemory） */
  readonly umaStatus?: UmaStatus
}

export interface AdmitRequest {
  readonly callerId: string
  readonly priority: Priority
  readonly targets: readonly TargetId[]
  readonly targetModes?: Partial<Record<TargetId, TargetResourceMode>>
  readonly targetDemands?: Partial<Record<TargetId, TargetDemandEstimate>>
  readonly executionProvider?: ExecutionProvider
  /** 嵌套父租约 ID（如 Channel B / Queue 外层已持有排他槽，内层推理仅记增量预留） */
  readonly parentLeaseId?: string
  /** 是否允许协作取消 */
  readonly cancelable?: boolean
  /** 阻塞 HTTP 推理段（豁免 TTL 自动驱逐） */
  readonly blockingHttp?: boolean
  /** 租约 TTL（ms），仅置位 ttlExpired 标记，不绕过 P0/不可取消/blockingHttp 保护 */
  readonly ttlMs?: number
  /** 统一单调截止时间戳（ms，未传时 P0 默认 now + 1800ms） */
  readonly deadlineAt?: number
  /** 协作取消回调（当高优任务抢占时由 Arbiter 触发） */
  readonly onPreempt?: (reason: PreemptReason) => Promise<void> | void
  /** 排他槽覆盖（测试或特殊场景用；常规由 EP + GPU 档位自动推导） */
  readonly exclusiveSlotKeys?: readonly string[]
}

export type PreemptReason =
  | 'preempted_by_higher_priority'
  | 'memory_pressure'
  | 'system_suspend'
  | 'shutdown'

export type RejectReason =
  | 'insufficient_ram'
  | 'insufficient_vram'
  | 'insufficient_commit_charge'
  | 'exclusive_slot_busy'
  | 'target_evicting'
  | 'target_quarantined'
  | 'inproc_burst_cooldown'
  | 'deadline_exceeded'
  | 'telemetry_unknown_blocked'
  | 'p0_conflict'
  | 'arbiter_not_initialized'
  | 'plugin_mem_guard_cap_exceeded'

export interface LeaseHandle {
  readonly leaseId: string
  readonly callerId: string
  readonly priority: Priority
  readonly targets: readonly TargetId[]
  readonly exclusiveSlotKeys: readonly string[]
  readonly parentLeaseId?: string
  readonly shadowBypassed: boolean
  readonly admittedAt: number
  readonly deadlineAt: number
  release: () => Promise<void>
  markReady: (target?: TargetId, actualResidentMb?: number, sampleAt?: number) => void
  touchHeartbeat: () => void
  isReleased: () => boolean
}

/** 对外兼容别名：等同于 LeaseHandle */
export type ResourceLease = LeaseHandle

export type AdmitDecision =
  | {
      readonly admitted: true
      readonly lease: LeaseHandle
      readonly shadowWouldReject?: RejectReason
      readonly evictedTargets: readonly TargetId[]
    }
  | {
      readonly admitted: false
      readonly reason: RejectReason
      readonly retryAfterMs?: number
      readonly detail?: string
    }

export type SystemEvent =
  | { readonly type: 'system_suspend' }
  | { readonly type: 'system_resume' }
  | { readonly type: 'battery_low' }
  | { readonly type: 'app_shutdown' }
  | { readonly type: 'telemetry_refresh'; readonly snapshot: ResourceTelemetrySnapshot }
  | { readonly type: 'user_idle_changed'; readonly idleMs: number }
  | {
      readonly type: 'manual_evict'
      readonly targets: readonly TargetId[]
      readonly reason: string
    }

export interface LeaseRecordView {
  readonly leaseId: string
  readonly callerId: string
  readonly priority: Priority
  readonly targets: readonly TargetId[]
  readonly state: LeaseState
  readonly ttlExpired: boolean
  readonly cancelable: boolean
  readonly blockingHttp: boolean
  readonly parentLeaseId?: string
  readonly exclusiveSlotKeys: readonly string[]
  readonly reservedRamMb: number
  readonly reservedVramMb: number
  readonly admittedAt: number
}

export interface ResidencyRecordView {
  readonly target: TargetId
  readonly state: ResidencyState
  readonly targetEpoch: number
  readonly residentMb: number
  readonly lastReadySampleSeq: number
  readonly consecutiveSkippedBusy: number
  readonly quarantinedUntil: number
}

export interface ArbiterSnapshot {
  readonly initialized: boolean
  readonly shadowMode: boolean
  readonly telemetry: ResourceTelemetrySnapshot | null
  readonly activeLeases: readonly LeaseRecordView[]
  readonly residencies: readonly ResidencyRecordView[]
  readonly inprocBurstCooldownUntil: number
  readonly memoryPressureActive: boolean
}

/** 驱逐结果（区分真实释放、已缺席、忙碌跳过与不可中断例外） */
export interface TargetEvictResult {
  readonly target: TargetId
  readonly status: 'evicted' | 'already_absent' | 'skipped_busy' | 'unsupported' | 'failed'
  readonly releasedMb?: number
  readonly expectedEpochMatched?: boolean
  readonly error?: string
}

/** Port 1: 主机与引擎遥测端口 */
export interface TelemetryPort {
  sample(): Promise<ResourceTelemetrySnapshot>
  sampleSync?(): ResourceTelemetrySnapshot | null
}

/** Port 2: 运行时目标执行端口（驱逐/停机/状态探测） */
export interface RuntimeTargetPort {
  evictTarget(params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
    deficitMb?: number
    forceTopology?: boolean
    allowedSlotIds?: readonly string[]
  }): Promise<TargetEvictResult>
  probeTargetMemoryMb?(target: TargetId): Promise<{ residentMb: number; supported: boolean }>
}

/** Port 3: 进程树强杀端口（严禁用于 inproc_ram_burst） */
export interface ProcessTreePort {
  terminateTargetTree(
    target: TargetId,
    deadlineAt: number
  ): Promise<'killed' | 'no_handle' | 'unknown'>
}

/** Port 4: 队列/后台让路端口（绑定 IdleBackfillCoordinator） */
export interface QueueYieldPort {
  /** 同步推进 evalEpoch 并要求低优队列让路 */
  yieldBackgroundQueues(reason: string): number
  /** 对称解除后台压力阻塞，恢复空闲回填调度 */
  clearBackgroundPressure?(reason?: string): void
  getCurrentEvalEpoch(): number
}

/** 审计日志端口 */
export interface AuditLoggerPort {
  log(entry: Record<string, unknown>): void
}

/** 常量阈值（v1.8 Final Locked SSOT） */
export const HYSTERESIS_RATIO = 1.08
export const SMALL_GPU_THRESHOLD_MB = 8192
export const DEFAULT_P0_BUDGET_MS = 1800
export const WAVE1_CHECKPOINT_MS = 600
export const SKIPPED_BUSY_QUARANTINE_THRESHOLD = 3
export const SKIPPED_BUSY_QUARANTINE_MS = 30_000
export const INPROC_BURST_PROBE_COOLDOWN_MS = 60_000
export const DEFAULT_LEASE_TTL_MS = 60_000
export const DEFAULT_RAM_SAFETY_FLOOR_MB = 1024
export const DEFAULT_VRAM_SAFETY_FLOOR_MB = 512
export const DEFAULT_COMMIT_SAFETY_FLOOR_MB = 1024
/** 非 UMA 独显在 VRAM 遥测 unknown/unsupported 时的静态保守预算（MB），避免 enforced 模式误杀 */
export const CONSERVATIVE_STATIC_VRAM_BUDGET_MB = 4096
/** UMA 统一内存小资源池阈值（16GiB 及以下共享内存池触发 gpu:heavy 互斥） */
export const SMALL_UMA_RAM_THRESHOLD_MB = 16384
