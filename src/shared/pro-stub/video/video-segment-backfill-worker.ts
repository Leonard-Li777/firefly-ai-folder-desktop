import { computeVideoVisualParamsHash, isVideoSegmentReusable } from '@firefly/shared'
import type {
  VideoBackfillPauseReason,
  VideoBackfillSnapshot,
  WorkspaceBackfillListResult
} from '@firefly/types'
import type {
  ExecuteSingleVideoSegmentInput,
  ExecuteSingleVideoSegmentResult,
  VideoSegmentExecutorDeps
} from '@runtime/analysis-queue-service/file-processor/video-segment-executor'

export function computeVideoBackfillProgressPct(
  _completedSlices: number,
  _targetSlices: number,
  _elapsedMs: number,
  lastReportedPct: number
): number {
  return Math.max(lastReportedPct, 0)
}

export interface VideoBackfillWorkspaceContext {
  isFreeTier?: boolean
  effectiveLimitSec: number
  configuredLimitSec: number
  videoVisualAnalysisEnabled: boolean
  autoIdleBackfillEnabled?: boolean
  workspaceName?: string
  paramsHash: string
  perceptionParams: ExecuteSingleVideoSegmentInput['perceptionParams']
}

export interface VideoSegmentBackfillWorkerDeps {
  isMainQueueActive: () => boolean
  isUserPaused?: () => boolean
  isSystemQuotaPaused?: () => boolean
  onDrained?: (workspaceId: number | null, info: { workDone: boolean }) => void
  emitSnapshotUpdate: () => void
  onHibernationChange?: (active: boolean) => void
  resolveWorkspaceContext: (workspaceId: number) => Promise<VideoBackfillWorkspaceContext | null>
  getWorkspaceIdsWithPendingVideoSegments: () => number[]
  getPendingVideoSegmentsForWorkspace: (
    workspaceId: number,
    maxStartPtsSec: number
  ) => Array<{
    fileFingerprint: string
    segmentIndex: number
    startPtsSec: number
    endPtsSec: number
    paramsHash: string
    workspaceId: number
    path: string
    name: string
  }>
  getWorkspacePendingBackfillVideos: (
    workspaceId: number,
    displayLimitSec: number
  ) => Array<{
    workspaceFileId?: number
    fileFingerprint: string
    path: string
    name: string
    smartName?: string | null
    totalElapsedMs?: number | null
    completedSlices: number
    targetSlices: number
    totalSlices: number
    completedDurationSec: number
    targetDurationSec: number
    totalDurationSec: number
    failedSlices: number
  }>
  resetFailedVideoSegmentsForWorkspace: (workspaceId: number, effectiveLimitSec: number) => number
  clearVideoBackfillClearedMeta?: (workspaceId: number, fileFingerprint?: string) => number
  resetUpgradedVideoSegmentsForWorkspace?: (
    workspaceId: number,
    effectiveLimitSec: number,
    expectedParamsHash: string,
    isReusableFn: typeof isVideoSegmentReusable
  ) => number
  getVideoSegments: (fileId: string) => Array<{
    segment_index: number
    start_pts_sec: number
    end_pts_sec: number
    status: string
  }>
  executeSegment?: (
    input: ExecuteSingleVideoSegmentInput
  ) => Promise<ExecuteSingleVideoSegmentResult>
  executorDeps?: VideoSegmentExecutorDeps
  sliceYieldDelayMs?: number
  creepIntervalMs?: number
}

/**
 * 开源构建最小降级存根（`@pro/video/video-segment-backfill-worker`，真实实现位于 `apps/desktop/pro/src/video/`）
 */
export class VideoSegmentBackfillWorker {
  constructor(_deps: VideoSegmentBackfillWorkerDeps) {}

  public getSnapshot(): VideoBackfillSnapshot {
    const pauseReason: VideoBackfillPauseReason | undefined = undefined
    return {
      running: false,
      userPaused: false,
      pauseReason,
      current: undefined,
      pendingVideoCount: 0,
      pendingSliceCount: 0
    }
  }

  public isRunning(): boolean {
    return false
  }

  public scheduleStart(_reason: string): boolean {
    return false
  }

  public requestSafeBoundaryYield(): void {}

  public requestYield(): void {}

  public requestPreemptionYield(_reason = 'arbiter_pressure'): number {
    return 0
  }

  public getPreemptionBackoffState(): {
    consecutivePreemptCount: number
    preemptBackoffUntilMs: number
  } {
    return {
      consecutivePreemptCount: 0,
      preemptBackoffUntilMs: 0
    }
  }

  public resetPreemptionBackoff(): void {}

  public async pauseByUser(): Promise<void> {}

  public resumeByUser(): boolean {
    return false
  }

  public async pauseByVisualBreaker(): Promise<void> {}

  public requestPauseByVisualBreakerNonBlocking(): void {}

  public resumeFromVisualBreaker(): boolean {
    return false
  }

  public prioritizeFile(_workspaceId: number, _fileFingerprint: string): boolean {
    return false
  }

  public async retryFailedForWorkspace(_workspaceId: number): Promise<number> {
    return 0
  }

  public async onWorkspaceConfigChanged(_workspaceId: number): Promise<void> {}

  public async listWorkspacePendingVideos(
    workspaceId: number
  ): Promise<WorkspaceBackfillListResult> {
    return {
      success: true,
      workspaceId,
      effectiveLimitSec: 300,
      configuredLimitSec: 300,
      items: [],
      snapshot: this.getSnapshot()
    }
  }

  public async abortAndWaitCurrent(_targetPath?: string): Promise<void> {}

  public abortCurrent(): void {}

  public async pickNextEligibleSegment(_options?: { isAutoIdle?: boolean }): Promise<null> {
    return null
  }
}

export { computeVideoVisualParamsHash }
