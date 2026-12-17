/**
 * WeMM 单一 SSE Footer 运行态投影模块（零 Electron 依赖纯逻辑模块）
 *
 * 职责边界（Spec v1.11.1 §2.3 & §3.3）：
 * 1. 仅消费 Engine `GET /api/engine/events` SSE 帧中的 `wemm` 运行态摘要（不含安装下载态）；
 * 2. 为每条 SSE 连接绑定单调连接代际号，彻底拦截旧连接残留帧串扰；
 * 3. 区分「确认离线」（stopping / 进程退出 / hibernated / Dormant / stop）立即复位 `idle`，
 *    与「瞬态断连」标记 `connectionState: 'stale'` 保留上一稳定态最多 20s 宽限；
 *    重连成功后通过 `GET /api/wemm/profile` 水合恢复 `'live'`；20s 超时、healthCheck 失败、
 *    进程退出或 401 任一成立立即复位 `idle`；
 * 4. 维护主进程单调递增的 `projectionRevision`，免疫 Engine 重启后内部 `revision` 归零。
 */

export type RuntimeSlotId = 'llm' | 'wemm_embed' | 'wemm_video'

/**
 * UI 投影态：由 Engine SSE 的 arbiterPhase (4 态) + focusState (6 态) + 启动/错误事件归一化派生
 */
export type RuntimeSlotPhase =
  | 'idle'
  | 'starting'
  | 'serving'
  | 'swapping'
  | 'cooling_down'
  | 'error'

export type RuntimeSlotErrorCode =
  | 'WEMM_START_FAILED'
  | 'WEMM_VRAM_EXHAUSTED'
  | 'WEMM_PROCESS_CRASHED'

export type EngineArbiterPhase = 'idle' | 'serving' | 'swapping' | 'cooling_down'
export type EngineFocusLeaseState =
  | 'free'
  | 'idle_lease'
  | 'held'
  | 'revoking'
  | 'reclaim_pending'
  | 'quarantined'

export interface EngineSseWeMMSummary {
  engineBootId: string
  activeSlot: 'idle' | 'embed' | 'video'
  arbiterPhase: EngineArbiterPhase
  focusState: EngineFocusLeaseState
  swappingTo?: RuntimeSlotId
  errorCode?: RuntimeSlotErrorCode
  errorSeq?: number
  vramMb?: number
  progress?: number
  etaMs?: number
  revision: number
  updatedAtMs: number
}

export interface WemmProfileHydrationInput {
  engineBootId?: string
  activeSlot?: 'idle' | 'embed' | 'video'
  arbiterPhase?: EngineArbiterPhase
  focusState?: EngineFocusLeaseState
  swappingTo?: RuntimeSlotId
  errorCode?: RuntimeSlotErrorCode
  errorSeq?: number
  vramMb?: number
  progress?: number
  etaMs?: number
  updatedAtMs?: number
}

export interface RuntimeSlotFooterPayload {
  engineBootId: string
  connectionState: 'live' | 'stale'
  slot: RuntimeSlotId
  phase: RuntimeSlotPhase
  vramMb?: number
  progress?: number
  etaMs?: number
  swappingTo?: RuntimeSlotId
  errorCode?: RuntimeSlotErrorCode
  errorSeq?: number
  projectionRevision: number
  updatedAtMs: number
}

export type WemmProjectionResetReason =
  | 'stopping'
  | 'process_exit'
  | 'hibernated'
  | 'dormant'
  | 'stale_timeout'
  | 'health_check_failed'
  | 'unauthorized_401'
  | 'stop'

/** 瞬态 SSE 断连宽限上限（20s） */
export const WEMM_STALE_GRACE_MS = 20_000

export interface WemmFooterProjectionOptions {
  staleGraceMs?: number
  now?: () => number
  onBroadcast?: (payload: RuntimeSlotFooterPayload) => void
}

function mapActiveSlot(activeSlot?: 'idle' | 'embed' | 'video'): RuntimeSlotId {
  if (activeSlot === 'embed') return 'wemm_embed'
  if (activeSlot === 'video') return 'wemm_video'
  return 'llm'
}

/**
 * 将 Engine 的 4 态 arbiterPhase + 6 态 focusState + 错误码归一化为 UI 投影态
 */
export function deriveRuntimeSlotState(input: {
  activeSlot?: 'idle' | 'embed' | 'video'
  arbiterPhase?: EngineArbiterPhase
  focusState?: EngineFocusLeaseState
  swappingTo?: RuntimeSlotId
  errorCode?: RuntimeSlotErrorCode
  progress?: number
}): { slot: RuntimeSlotId; phase: RuntimeSlotPhase } {
  const mappedSlot = mapActiveSlot(input.activeSlot)
  const hasWemmSlot = mappedSlot !== 'llm'

  // 错误态优先（仅限结构化 WeMM 错误码）
  if (input.errorCode) {
    const errSlot: RuntimeSlotId = hasWemmSlot
      ? mappedSlot
      : input.swappingTo === 'wemm_embed' || input.swappingTo === 'wemm_video'
        ? input.swappingTo
        : 'wemm_embed'
    return { slot: errSlot, phase: 'error' }
  }

  const arbiterPhase = input.arbiterPhase ?? 'idle'
  const focusState = input.focusState ?? 'free'

  if (arbiterPhase === 'swapping') {
    const swapSlot = hasWemmSlot
      ? mappedSlot
      : input.swappingTo && input.swappingTo !== 'llm'
        ? input.swappingTo
        : 'llm'
    return { slot: swapSlot, phase: 'swapping' }
  }

  if (arbiterPhase === 'cooling_down') {
    return { slot: mappedSlot, phase: 'cooling_down' }
  }

  if (arbiterPhase === 'serving') {
    if (hasWemmSlot) {
      return { slot: mappedSlot, phase: 'serving' }
    }
    // llm 槽位不作独立投影源，回到 idle 由现有 resolveFooterEnginePresentation 透传
    return { slot: 'llm', phase: 'idle' }
  }

  // arbiterPhase === 'idle'：仅当 WeMM 槽位已持租（held / idle_lease）或正在加载进度时派生 starting
  if (
    hasWemmSlot &&
    (focusState === 'held' || focusState === 'idle_lease' || typeof input.progress === 'number')
  ) {
    return { slot: mappedSlot, phase: 'starting' }
  }

  return { slot: 'llm', phase: 'idle' }
}

/**
 * 轻量只读运行态投影器（由 EngineBridgeService 内部持有，不另起独立单例）
 */
export class WemmFooterProjection {
  private readonly staleGraceMs: number
  private readonly now: () => number
  private readonly onBroadcast?: (payload: RuntimeSlotFooterPayload) => void

  private projectionRevision = 0
  private activeConnectionEpoch = 0
  private lastEngineBootId = ''
  private lastSummaryRevision = 0
  private staleTimer: ReturnType<typeof setTimeout> | null = null

  private current: RuntimeSlotFooterPayload

  constructor(options?: WemmFooterProjectionOptions) {
    this.staleGraceMs = options?.staleGraceMs ?? WEMM_STALE_GRACE_MS
    this.now = options?.now ?? (() => Date.now())
    this.onBroadcast = options?.onBroadcast
    this.current = {
      engineBootId: '',
      connectionState: 'live',
      slot: 'llm',
      phase: 'idle',
      projectionRevision: 0,
      updatedAtMs: 0
    }
  }

  /** Pull 接口：返回当前运行态投影快照（浅拷贝，避免外部篡改） */
  public getState(): RuntimeSlotFooterPayload {
    return { ...this.current }
  }

  /** 是否正处于瞬态断连 stale 宽限态 */
  public isStale(): boolean {
    return this.current.connectionState === 'stale'
  }

  /** 绑定当前活跃 SSE 连接代际号，旧连接残留帧将被无条件丢弃 */
  public bindConnectionEpoch(epoch: number): void {
    if (epoch > this.activeConnectionEpoch) {
      this.activeConnectionEpoch = epoch
    }
  }

  /** 消费来自当前活跃 SSE 连接的 `wemm` 运行态摘要 */
  public applySseSummary(
    connectionEpoch: number,
    summary: EngineSseWeMMSummary | null | undefined
  ): boolean {
    if (connectionEpoch !== this.activeConnectionEpoch) {
      return false
    }
    if (!summary || typeof summary !== 'object') {
      return false
    }

    const bootId = typeof summary.engineBootId === 'string' ? summary.engineBootId : ''
    const summaryRev =
      typeof summary.revision === 'number' && Number.isFinite(summary.revision)
        ? summary.revision
        : 0

    if (bootId && bootId !== this.lastEngineBootId) {
      this.lastEngineBootId = bootId
      this.lastSummaryRevision = 0
    } else if (
      this.current.connectionState === 'live' &&
      summaryRev > 0 &&
      summaryRev < this.lastSummaryRevision
    ) {
      return false
    }
    if (summaryRev > 0) {
      this.lastSummaryRevision = summaryRev
    }

    this.clearStaleTimer()
    const { slot, phase } = deriveRuntimeSlotState(summary)
    return this.commit({
      engineBootId: bootId || this.current.engineBootId,
      connectionState: 'live',
      slot,
      phase,
      vramMb: typeof summary.vramMb === 'number' ? summary.vramMb : undefined,
      progress: typeof summary.progress === 'number' ? summary.progress : undefined,
      etaMs: typeof summary.etaMs === 'number' ? summary.etaMs : undefined,
      swappingTo: summary.swappingTo,
      errorCode: phase === 'error' ? summary.errorCode : undefined,
      errorSeq:
        phase === 'error' && typeof summary.errorSeq === 'number' ? summary.errorSeq : undefined,
      updatedAtMs:
        typeof summary.updatedAtMs === 'number' && summary.updatedAtMs > 0
          ? summary.updatedAtMs
          : this.now()
    })
  }

  /**
   * 瞬态断连后重连成功：通过 `GET /api/wemm/profile` 权威结果水合恢复 `'live'`
   */
  public hydrateFromProfile(profile: WemmProfileHydrationInput): boolean {
    this.clearStaleTimer()
    const bootId =
      typeof profile.engineBootId === 'string' && profile.engineBootId
        ? profile.engineBootId
        : this.current.engineBootId
    if (bootId && bootId !== this.lastEngineBootId) {
      this.lastEngineBootId = bootId
      this.lastSummaryRevision = 0
    }
    const { slot, phase } = deriveRuntimeSlotState(profile)
    return this.commit({
      engineBootId: bootId,
      connectionState: 'live',
      slot,
      phase,
      vramMb: typeof profile.vramMb === 'number' ? profile.vramMb : undefined,
      progress: typeof profile.progress === 'number' ? profile.progress : undefined,
      etaMs: typeof profile.etaMs === 'number' ? profile.etaMs : undefined,
      swappingTo: profile.swappingTo,
      errorCode: phase === 'error' ? profile.errorCode : undefined,
      errorSeq:
        phase === 'error' && typeof profile.errorSeq === 'number' ? profile.errorSeq : undefined,
      updatedAtMs:
        typeof profile.updatedAtMs === 'number' && profile.updatedAtMs > 0
          ? profile.updatedAtMs
          : this.now()
    })
  }

  /**
   * 瞬态 SSE 断连：保留上一稳定态并置 `connectionState: 'stale'`，最多宽限 20s，
   * 超时未恢复自动复位 `idle`。若当前已为 `idle` 则不触发无效广播。
   */
  public markTransientDisconnect(connectionEpoch: number): boolean {
    if (connectionEpoch !== this.activeConnectionEpoch) {
      return false
    }
    if (this.current.phase === 'idle') {
      return false
    }
    if (this.current.connectionState === 'stale') {
      return false
    }

    this.clearStaleTimer()
    const capturedEpoch = connectionEpoch
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null
      if (this.current.connectionState === 'stale') {
        this.resetToIdle('stale_timeout')
      }
    }, this.staleGraceMs)
    if (typeof (this.staleTimer as NodeJS.Timeout).unref === 'function') {
      ;(this.staleTimer as NodeJS.Timeout).unref()
    }
    // 保留 capturedEpoch 仅作语义记录；无论代际如何，若 20s 内已恢复 live 则定时器会被 clearStaleTimer 取消
    void capturedEpoch

    return this.commit({
      ...this.current,
      connectionState: 'stale',
      updatedAtMs: this.now()
    })
  }

  /**
   * 确认离线/休眠/停机/401/超时：立即清除宽限并复位 `idle`
   */
  public resetToIdle(_reason: WemmProjectionResetReason): boolean {
    this.clearStaleTimer()
    if (
      this.current.phase === 'idle' &&
      this.current.slot === 'llm' &&
      this.current.connectionState === 'live' &&
      this.current.swappingTo === undefined &&
      this.current.errorCode === undefined
    ) {
      return false
    }
    return this.commit({
      engineBootId: this.current.engineBootId,
      connectionState: 'live',
      slot: 'llm',
      phase: 'idle',
      updatedAtMs: this.now()
    })
  }

  /** 释放内部定时器 */
  public dispose(): void {
    this.clearStaleTimer()
  }

  private clearStaleTimer(): void {
    if (this.staleTimer !== null) {
      clearTimeout(this.staleTimer)
      this.staleTimer = null
    }
  }

  private commit(nextWithoutRev: Omit<RuntimeSlotFooterPayload, 'projectionRevision'>): boolean {
    const next: RuntimeSlotFooterPayload = {
      ...nextWithoutRev,
      projectionRevision: ++this.projectionRevision
    }
    this.current = next
    if (this.onBroadcast) {
      this.onBroadcast({ ...next })
    }
    return true
  }
}
