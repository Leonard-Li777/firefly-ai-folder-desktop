import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '.', getName: () => 'firefly', isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, unknown> = {}
    get(k: string) {
      return this.store[k]
    }
    set(k: string, v: unknown) {
      this.store[k] = v
    }
    has(k: string) {
      return k in this.store
    }
  }
}))

import {
  extractAnalysisElapsedMs,
  resolveWorkspaceAutoIdleBackfillEnabled,
  resolveWorkspaceSwapFileNameDisplay
} from '@firefly/shared'
import { clearAll, clearPending, retryFailed } from '../analysis-queue-mutations'
import { VideoSegmentBackfillWorker } from '../video-segment-backfill-worker'
import { IdleBackfillCoordinator } from '../../system/idle-backfill-coordinator'
import {
  consumePendingQueueLocate,
  locateInQueueWindow,
  resetQueueWindowLocateStateForTest
} from '../../../main/ipc-handlers/queue-window-ipc'

vi.mock('../../../main/window', () => ({
  createQueueWindow: vi.fn(() => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { isLoading: () => true, send: vi.fn() }
  })),
  closeQueueWindow: vi.fn(),
  getQueueWindow: vi.fn(() => null)
}))

describe('Ticket 01: Scoped queue mutations, idle backfill filter & queue locate', () => {
  beforeEach(() => {
    resetQueueWindowLocateStateForTest()
  })

  it('scoped clearPending/clearAll on workspace A does not abort workspace B active or warmup task and uses invalidateItems', async () => {
    const clearSpy = vi.fn()
    const invalidateItemsSpy = vi.fn()
    const triggerAbortSpy = vi.fn()
    const clearPendingSpy = vi.fn(() => [101, 102])
    const clearAllSpy = vi.fn(() => [103])
    const retryFailedSpy = vi.fn(() => [104])

    const host: any = {
      ensureInitialized: vi.fn(async () => {}),
      getQueueManager: () => ({
        clearPending: clearPendingSpy,
        clearAll: clearAllSpy,
        retryFailed: retryFailedSpy
      }),
      getBatchPlanSession: () => ({
        clear: clearSpy,
        invalidateItems: invalidateItemsSpy
      }),
      hasAbortController: () => true,
      getCurrent: () => ({ id: 201, workspaceId: 2 }),
      getWarmingUpWorkspaceId: () => 2,
      triggerAbort: triggerAbortSpy,
      isRunning: () => true,
      isInitialized: () => true,
      start: vi.fn()
    }

    await clearPending(host, { workspaceId: 1, statusScope: 'pending' })
    expect(clearSpy).not.toHaveBeenCalled()
    expect(invalidateItemsSpy).toHaveBeenCalledWith([101, 102])
    expect(triggerAbortSpy).not.toHaveBeenCalled()

    await clearAll(host, { workspaceId: 1, statusScope: 'all' })
    expect(clearSpy).not.toHaveBeenCalled()
    expect(invalidateItemsSpy).toHaveBeenCalledWith([103])
    expect(triggerAbortSpy).not.toHaveBeenCalled()

    // Clearing workspace 2 with statusScope 'all' SHOULD abort because workspace 2 is active/warming
    await clearAll(host, { workspaceId: 2, statusScope: 'all' })
    expect(triggerAbortSpy).toHaveBeenCalledWith('drain')

    await retryFailed(host, { workspaceId: 1 })
    expect(invalidateItemsSpy).toHaveBeenCalledWith([104])
  })

  it('clearPending/clearAll while queue is paused does not resume global queue', async () => {
    const startSpy = vi.fn()
    const host: any = {
      ensureInitialized: vi.fn(async () => {}),
      getQueueManager: () => ({
        clearPending: vi.fn(() => [11]),
        clearAll: vi.fn(() => [12])
      }),
      getBatchPlanSession: () => ({
        clear: vi.fn(),
        invalidateItems: vi.fn()
      }),
      hasAbortController: () => false,
      getCurrent: () => null,
      getWarmingUpWorkspaceId: () => null,
      triggerAbort: vi.fn(),
      isRunning: () => false,
      isInitialized: () => true,
      start: startSpy
    }

    await clearPending(host, { workspaceId: 1, statusScope: 'pending' })
    await clearAll(host, { workspaceId: 1, statusScope: 'all' })
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('IdleBackfillCoordinator.onVideoBackfillDrained skips workspaces with autoIdleBackfillEnabled=false', async () => {
    const startedWeMM: number[] = []
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      listAllWorkspaceIds: () => [1, 2],
      isWorkspaceAutoIdleEnabled: wsId => wsId !== 1,
      tryStartWeMMAutoIdle: async wsId => {
        startedWeMM.push(wsId)
        return true
      },
      debounceMs: 0
    })

    coordinator.onVideoBackfillDrained()
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(startedWeMM).toEqual([2])
  })

  it('IdleBackfillCoordinator skips workspaces with isWorkspaceAutoIdleEnabled=false', async () => {
    const dispatchedWorkspaces: number[] = []
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      listAllWorkspaceIds: () => [1, 2],
      isWorkspaceAutoIdleEnabled: wsId => wsId !== 1,
      enqueueAutoRecovery: async wsId => {
        dispatchedWorkspaces.push(wsId)
        return { success: true, queued: 0, nonVideoQueued: 0, rendererThumbQueued: 0 }
      },
      debounceMs: 0
    })

    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(dispatchedWorkspaces).toEqual([2])
  })

  it('VideoSegmentBackfillWorker skips autoIdleBackfillEnabled=false on auto-idle, but allows manual trigger', async () => {
    const worker = new VideoSegmentBackfillWorker({
      isMainQueueActive: () => false,
      emitSnapshotUpdate: vi.fn(),
      resolveWorkspaceContext: async wsId => ({
        isFreeTier: false,
        effectiveLimitSec: 1800,
        configuredLimitSec: 1800,
        videoVisualAnalysisEnabled: true,
        autoIdleBackfillEnabled: wsId !== 1,
        paramsHash: 'h1',
        perceptionParams: { language: 'zh-CN' }
      }),
      getWorkspaceIdsWithPendingVideoSegments: () => [1],
      getPendingVideoSegmentsForWorkspace: wsId => [
        {
          fileFingerprint: `fp-${wsId}`,
          segmentIndex: 1,
          startPtsSec: 300,
          endPtsSec: 600,
          paramsHash: 'h1',
          workspaceId: wsId,
          path: `/ws${wsId}/v.mp4`,
          name: 'v.mp4'
        }
      ],
      getWorkspacePendingBackfillVideos: () => [],
      resetFailedVideoSegmentsForWorkspace: () => 0,
      getVideoSegments: () => []
    })

    const autoPick = await worker.pickNextEligibleSegment({ isAutoIdle: true })
    expect(autoPick).toBeNull()

    const manualPick = await worker.pickNextEligibleSegment({ isAutoIdle: false })
    expect(manualPick?.segment.workspaceId).toBe(1)
  })

  it('locateInQueueWindow stamps monotonic nonce and consumePendingQueueLocate consumes once', () => {
    const first = locateInQueueWindow({ tab: 'videos', workspaceId: 7, fileFingerprint: 'fp-1' })
    expect(first.nonce).toBe(1)
    expect(first.tab).toBe('videos')

    const consumed = consumePendingQueueLocate()
    expect(consumed).toMatchObject({
      tab: 'videos',
      workspaceId: 7,
      fileFingerprint: 'fp-1',
      nonce: 1
    })
    expect(consumePendingQueueLocate()).toBeNull()

    const second = locateInQueueWindow({ tab: 'av', workspaceId: 8 })
    expect(second.nonce).toBe(2)
  })

  it('pure helpers safely resolve workspace display config and extractAnalysisElapsedMs on null/corrupt JSON', () => {
    expect(resolveWorkspaceSwapFileNameDisplay(null)).toBe(false)
    expect(resolveWorkspaceSwapFileNameDisplay('{bad')).toBe(false)
    expect(resolveWorkspaceSwapFileNameDisplay({ swapFileNameDisplay: true })).toBe(true)
    expect(resolveWorkspaceAutoIdleBackfillEnabled(null)).toBe(true)
    expect(resolveWorkspaceAutoIdleBackfillEnabled({ autoIdleBackfillEnabled: false })).toBe(false)
    expect(extractAnalysisElapsedMs(null)).toBeNull()
    expect(extractAnalysisElapsedMs('{corrupt')).toBeNull()
    expect(
      extractAnalysisElapsedMs(
        JSON.stringify({ durationMs: 3000, performance: { fresh: { durationMs: 1200 } } })
      )
    ).toBe(1200)
  })
})
