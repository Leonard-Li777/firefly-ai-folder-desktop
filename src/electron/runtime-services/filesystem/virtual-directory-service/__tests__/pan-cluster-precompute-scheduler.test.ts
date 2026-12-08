import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

vi.mock('../../../system/omni-service', () => ({
  omniService: {
    isReady: () => false
  }
}))

import { GENESIS_V1_SCHEMA } from '../../../database/database'
import {
  buildDimensionTreeScopeKey,
  getCurrentDimensionTreeRev,
  resolveShowMissingFiles,
  writeDimensionTreeSnapshotAsync
} from '../dimension-tree-snapshot-helper'
import { PanClusterPrecomputeScheduler } from '../pan-cluster-precompute-scheduler'

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  return db
}

describe('PanClusterPrecomputeScheduler (#62)', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createInMemoryDb()
  })

  afterEach(() => {
    db.close()
  })

  it('Omni 未就绪时立即短路返回 skipped_omni_not_ready，绝不触发冷启动', async () => {
    const executePrecompute = vi.fn()
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => false,
      executePrecompute
    })

    const res = await scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 1,
      workspacePath: 'D:\\ws1',
      reason: 'queue_drained'
    })

    expect(res.status).toBe('skipped_omni_not_ready')
    expect(executePrecompute).not.toHaveBeenCalled()
  })

  it('前台分析队列再次活跃时通过 shouldYield 主动让路', async () => {
    const executePrecompute = vi.fn()
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      executePrecompute
    })

    const res = await scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 1,
      workspacePath: 'D:\\ws1',
      reason: 'queue_drained',
      shouldYield: () => true
    })

    expect(res.status).toBe('yielded')
    expect(executePrecompute).not.toHaveBeenCalled()
  })

  it('维度树快照缺失或已过期时，以 deferPanClustering=false 同步物化全量泛维度聚类快照', async () => {
    const executePrecompute = vi.fn().mockResolvedValue({ groups: [] })
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      executePrecompute
    })

    const res = await scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 42,
      workspacePath: 'D:\\ws42',
      language: 'zh-CN',
      reason: 'queue_drained'
    })

    expect(res.status).toBe('precomputed')
    expect(executePrecompute).toHaveBeenCalledTimes(1)
    expect(executePrecompute).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        workspaceId: 42,
        workspaceDirectoryPath: 'D:\\ws42',
        language: 'zh-CN',
        deferPanClustering: false,
        allowStaleSnapshot: false,
        forceRefresh: true,
        _isIdleWarmup: true
      })
    )
  })

  it('SQLite 快照 tree_rev 与当前版本号一致且为 omni_full 时 O(1) 短路跳过重算', async () => {
    const executePrecompute = vi.fn().mockResolvedValue({ groups: [] })
    const scheduler = new PanClusterPrecomputeScheduler({
      isOmniReady: () => true,
      executePrecompute
    })

    const showMissing = resolveShowMissingFiles()
    const opts = {
      workspaceId: 7,
      workspaceDirectoryPath: 'D:\\ws7',
      language: 'zh-CN'
    }
    const { scopeKey } = buildDimensionTreeScopeKey(db, opts, showMissing, 'zh-CN')
    const currentRev = getCurrentDimensionTreeRev(db)

    await writeDimensionTreeSnapshotAsync(db, {
      scopeKey,
      workspaceId: 7,
      treeRev: currentRev,
      sourceQuality: 'omni_full',
      payload: { groups: [], pathCountMap: {}, analyzedFilesCount: 10, panClusterEdges: [] }
    })

    const res = await scheduler.executeWorkspacePrecomputeNow({
      db,
      workspaceId: 7,
      workspacePath: 'D:\\ws7',
      language: 'zh-CN',
      reason: 'queue_drained'
    })

    expect(res.status).toBe('up_to_date')
    expect(executePrecompute).not.toHaveBeenCalled()
  })

  it('同工作区高频防抖合并为单次预计算，且 cancelAll 可取消待执行定时器', async () => {
    vi.useFakeTimers()
    try {
      const executePrecompute = vi.fn().mockResolvedValue({ groups: [] })
      const scheduler = new PanClusterPrecomputeScheduler({
        isOmniReady: () => true,
        executePrecompute
      })

      scheduler.scheduleWorkspacePrecompute({
        db,
        workspaceId: 9,
        workspacePath: 'D:\\ws9',
        reason: 'queue_drained',
        debounceMs: 200
      })
      scheduler.scheduleWorkspacePrecompute({
        db,
        workspaceId: 9,
        workspacePath: 'D:\\ws9',
        reason: 'queue_drained',
        debounceMs: 200
      })
      expect(scheduler.getPendingCount()).toBe(1)

      await vi.advanceTimersByTimeAsync(250)
      expect(executePrecompute).toHaveBeenCalledTimes(1)

      scheduler.scheduleWorkspacePrecompute({
        db,
        workspaceId: 10,
        workspacePath: 'D:\\ws10',
        reason: 'queue_drained',
        debounceMs: 200
      })
      expect(scheduler.getPendingCount()).toBe(1)
      scheduler.cancelAll()
      expect(scheduler.getPendingCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(300)
      expect(executePrecompute).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
