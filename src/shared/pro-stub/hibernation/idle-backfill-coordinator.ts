import type { RecoverableFileItem } from '@runtime/system/workspace-recovery-queue-service'
import type { enqueueRecovery } from '@runtime/system/workspace-recovery-queue-service'

export type GlobalAnalysisControlSource =
  | 'main_queue'
  | 'video_backfill'
  | 'av_enhance'
  | 'recovery'
  | 'file_watcher'
export type MainQueueResumeResult = 'started' | 'none' | 'blocked'

export type IdleBackfillTriggerReason =
  | 'queue_drained'
  | 'main_queue_idle'
  | 'renderer_thumb_drained'
  | 'workspace_switched'
  | 'startup_idle'
  | 'main_queue_paused'
  | 'video_backfill_drained'
  | 'wemm_wave_finalized'
  | 'manual_recovery'
  | 'subtitle_p0_ended'
  | 'subtitle_slice_yielded'
  | 'pressure_relieved'

export interface IdlePowerMonitorState {
  onBattery: boolean
  suspended: boolean
}

export interface IdlePowerMonitorAdapter {
  getState: () => IdlePowerMonitorState
}

export type IdleBackfillPhase =
  | 'inactive'
  | 'debouncing'
  | 'p1_renderer_thumbnail'
  | 'p2_env_recovery'
  | 'p3_video_backfill'
  | 'p4_wemm_enhance'

export interface CooldownEntry {
  attemptedAt: number
  capabilityFingerprint?: string
  sourceFileFingerprint?: string | null
}

export interface InvalidationCapEntry {
  count: number
  expiresAt: number
  sourceFileFingerprint?: string | null
  capLogged?: boolean
}

export interface RuntimeResourceProfile {
  directmlDisabled: boolean
  videoBackfillAllowed: boolean
  videoVisualBackend: 'dml' | 'cpu_fallback'
}

export interface ClearRecoveryCooldownOptions {
  reasonFilter?: string
}

export interface IdleBackfillCoordinatorSnapshot {
  phase: IdleBackfillPhase
  activeWorkspaceId: number | null
  cooldownEntryCount: number
  invalidationCapEntryCount: number
  rendererThumbQueued: number
  rendererThumbPausedByVram: boolean
  lastTriggerReason: IdleBackfillTriggerReason | null
  updatedAt: number
}

export interface IdleBackfillCoordinatorDeps {
  isMainQueueActive: () => boolean
  isUserPaused?: () => boolean
  isSystemQuotaPaused?: () => boolean
  isVideoBackfillRunning?: () => boolean
  startVideoBackfill: (reason: string) => Promise<boolean> | boolean
  pauseMainQueueActiveLoad?: () => Promise<void> | void
  pauseVideoBackfillActiveLoad?: () => Promise<void> | void
  pauseWeMMActiveWave?: () => Promise<void> | void
  resumeMainQueueIfPending?: () => MainQueueResumeResult
  pauseTimeoutMs?: number
  resumeCanonicalIfPending?: (workspaceId: number, maxBatch: number) => Promise<number>
  isWeMMWaveActive?: () => boolean
  tryStartWeMMAutoIdle?: (workspaceId: number) => Promise<boolean>
  isSubtitleForegroundActive?: () => boolean
  tryRunSubtitleP2Slice?: (budgetMs: number, isPreempted: () => boolean) => Promise<boolean>
  getSubtitleRemainingDurationMs?: () => number | null
  powerMonitor?: IdlePowerMonitorAdapter
  isSubtitleOnlyOnAcPower?: () => boolean
  subtitleSlotMaxBudgetMs?: number
  listAllWorkspaceIds?: () => Promise<number[]> | number[]
  isWorkspaceAutoIdleEnabled?: (workspaceId: number) => Promise<boolean> | boolean
  isDirectMLDisabled?: () => boolean
  enqueueAutoRecovery?: typeof enqueueRecovery
  setRendererThumbPausedByVram?: (paused: boolean) => void
  getRendererThumbPendingCount?: () => number
  onYieldVideoBackfill?: (reason: string) => void
  onYieldDecisionBackfill?: (reason: string) => void
  now?: () => number
  debounceMs?: number
  cooldownMs?: number
  autoRecoveryBatchLimit?: number
}

export function buildCooldownKey(
  workspaceId: number,
  item: Pick<RecoverableFileItem, 'workspaceFileId' | 'missingReasons'>
): string {
  const reasons = [...item.missingReasons].sort().join(',')
  return `${workspaceId}:${item.workspaceFileId}:${reasons}`
}

export function resolveRuntimeResourceProfile(params: {
  directmlDisabled: boolean
  isWeMMWaveActive: boolean
}): RuntimeResourceProfile {
  return {
    directmlDisabled: params.directmlDisabled,
    videoBackfillAllowed: false,
    videoVisualBackend: params.directmlDisabled ? 'cpu_fallback' : 'dml'
  }
}

/**
 * 开源构建最小降级存根（`@pro/hibernation/idle-backfill-coordinator`，真实实现位于 `apps/desktop/pro/src/hibernation/`）
 */
export class IdleBackfillCoordinator {
  private deps: IdleBackfillCoordinatorDeps
  private evalEpoch = 0

  constructor(deps: IdleBackfillCoordinatorDeps) {
    this.deps = deps
  }

  public updateDeps(partial: Partial<IdleBackfillCoordinatorDeps>): void {
    this.deps = { ...this.deps, ...partial }
  }

  public getRuntimeResourceProfile(): RuntimeResourceProfile {
    return resolveRuntimeResourceProfile({
      directmlDisabled: Boolean(this.deps.isDirectMLDisabled?.()),
      isWeMMWaveActive: Boolean(this.deps.isWeMMWaveActive?.())
    })
  }

  public getSnapshot(): IdleBackfillCoordinatorSnapshot {
    return {
      phase: 'inactive',
      activeWorkspaceId: null,
      cooldownEntryCount: 0,
      invalidationCapEntryCount: 0,
      rendererThumbQueued: 0,
      rendererThumbPausedByVram: false,
      lastTriggerReason: null,
      updatedAt: Date.now()
    }
  }

  public acquireIdleReanalysisQuota(_requested: number): number {
    return 0
  }

  public onMainQueueActivated(): void {
    this.evalEpoch += 1
  }

  public onPauseStateChanged(_paused: boolean, _workspaceId?: number | null): void {}

  public dispose(): void {}

  public scheduleOnMainQueueIdle(
    _workspaceId: number | null,
    _reason: IdleBackfillTriggerReason,
    _options?: { skipVideoStart?: boolean }
  ): void {}

  public onWeMMWaveStateChanged(_active: boolean, _workspaceId?: number): void {}

  public async onVideoBackfillDrained(
    _workspaceId?: number | null,
    _options?: { workDone?: boolean }
  ): Promise<void> {}

  public clearRecoveryCooldown(
    _workspaceId?: number,
    _workspaceFileIds?: number[],
    _options?: ClearRecoveryCooldownOptions
  ): number {
    return 0
  }

  public onSubtitleForegroundStateChanged(_active: boolean, _workspaceId?: number | null): void {}

  public isPowerBlockedForBackgroundP2(): boolean {
    return false
  }

  public isUserPausedForBackground(): boolean {
    return Boolean(this.deps.isUserPaused?.())
  }

  public computeSubtitleSlotBudgetMs(): number {
    return this.deps.subtitleSlotMaxBudgetMs ?? 5 * 60 * 1000
  }

  public getEvalEpoch(): number {
    return this.evalEpoch
  }

  public isExternalPressureActive(): boolean {
    return false
  }

  public onExternalResourcePressure(_active: boolean, _reason = 'arbiter_pressure'): number {
    return this.evalEpoch
  }

  public bindQueueYieldPort(_port: {
    subscribe: (listener: (epoch: number, reason: string, active?: boolean) => void) => () => void
  }): () => void {
    return () => {}
  }
}

export const idleBackfillCoordinator = new IdleBackfillCoordinator({
  isMainQueueActive: () => false,
  startVideoBackfill: () => false
})
