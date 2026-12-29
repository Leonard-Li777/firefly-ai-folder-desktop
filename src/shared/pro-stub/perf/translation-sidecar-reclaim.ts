/**
 * Open-Core Lite 降级存根：翻译侧车空闲回收控制器（Pro 完整实现位于 apps/desktop/pro/src/perf/translation-sidecar-reclaim.ts）
 */

export interface TranslationSidecarStopResult {
  ok: boolean
  wasRunning: boolean
  reclaimed: boolean
  state?: string
  vramDeltaMb?: number | null
  reason?: string | null
}

export interface TranslationSidecarReclaimSnapshot {
  sidecarActive: boolean
  idleTimerArmed: boolean
  retryTimerArmed: boolean
  retryAttempt: number
  degradedReclaimPending: boolean
  holdingReclaimLease: boolean
}

export interface TranslationSidecarReclaimLeaseLike {
  release: () => Promise<void>
}

export interface TranslationSidecarReclaimControllerOptions {
  idleReclaimMs?: number
  retryBackoffMs?: number[]
  getEngineBaseUrl: () => string
  isSessionForegroundActive: () => boolean
  stopTranslationSidecar?: () => Promise<TranslationSidecarStopResult>
}

export const DEFAULT_TRANSLATION_IDLE_RECLAIM_MS = 60_000
export const DEFAULT_TRANSLATION_RECLAIM_RETRY_BACKOFF_MS = [2_000, 4_000, 8_000]

export class TranslationSidecarReclaimController<
  TLease extends TranslationSidecarReclaimLeaseLike = TranslationSidecarReclaimLeaseLike
> {
  private sidecarActive = false
  private pendingReclaimLease: TLease | null = null

  constructor(_options: TranslationSidecarReclaimControllerOptions) {}

  public isSidecarActive(): boolean {
    return this.sidecarActive
  }

  public setSidecarActive(active: boolean): void {
    this.sidecarActive = active
  }

  public getState(): TranslationSidecarReclaimSnapshot {
    return {
      sidecarActive: this.sidecarActive,
      idleTimerArmed: false,
      retryTimerArmed: false,
      retryAttempt: 0,
      degradedReclaimPending: false,
      holdingReclaimLease: this.pendingReclaimLease !== null
    }
  }

  public cancel(): void {}

  public cancelAndTakeHeldLease(): TLease | null {
    const held = this.pendingReclaimLease
    this.pendingReclaimLease = null
    return held
  }

  public scheduleIdleReclaim(leaseToHold: TLease | null): void {
    if (leaseToHold) {
      this.pendingReclaimLease = leaseToHold
    }
  }
}
