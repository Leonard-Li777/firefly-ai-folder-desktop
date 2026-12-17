import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    get(key: string, def?: any) {
      return this._store[key] ?? def
    }
    set(key: string, val: any) {
      this._store[key] = val
    }
  }
}))

import { IdleBackfillCoordinator } from '../idle-backfill-coordinator'
import type { RecoverableFileItem } from '../workspace-recovery-queue-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'

describe('IdleBackfillCoordinator (Unified Idle Cascade Scheduler)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('TC-01: 主队列排空后 2500ms 防抖内有新任务进入，应取消触发', async () => {
    const enqueueAutoRecovery = vi.fn()
    const startVideoBackfill = vi.fn(() => false)
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill,
      enqueueAutoRecovery,
      debounceMs: 2500
    })

    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    expect(coordinator.getSnapshot().phase).toBe('debouncing')

    vi.advanceTimersByTime(1000)
    coordinator.onMainQueueActivated()
    vi.advanceTimersByTime(5000)

    expect(enqueueAutoRecovery).not.toHaveBeenCalled()
    expect(startVideoBackfill).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot().phase).toBe('inactive')
  })

  it('TC-02 & TC-03: P1/P2 有推理项回流时不提前唤醒 P3；仅 P1 渲染补图或 P2 清零后自动推进至 P3', async () => {
    const startVideoBackfill = vi.fn(() => true)
    const enqueueAutoRecovery = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        queued: 5,
        rendererThumbQueued: 3,
        nonVideoQueued: 2
      })
      .mockResolvedValueOnce({
        success: true,
        queued: 3,
        rendererThumbQueued: 3,
        nonVideoQueued: 0
      })

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill,
      enqueueAutoRecovery,
      debounceMs: 100
    })

    // 第一轮：P2 有 2 条推理项回流主队列，不应提前唤醒 P3
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(150)
    expect(enqueueAutoRecovery).toHaveBeenCalledTimes(1)
    expect(startVideoBackfill).not.toHaveBeenCalled()

    // 第二轮：P2 推理项为 0（仅 P1 渲染补图），应推进唤醒 P3
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(150)
    expect(enqueueAutoRecovery).toHaveBeenCalledTimes(2)
    expect(startVideoBackfill).toHaveBeenCalledWith('queue_drained')
  })

  it('TC-04: 冷却表拦截重复失败的自动恢复项，防死循环；clearRecoveryCooldown 后可重试', async () => {
    const brokenItem: RecoverableFileItem = {
      workspaceFileId: 777,
      fileFingerprint: 'fp_broken',
      path: 'D:/ws/broken.png',
      name: 'broken.png',
      fileSize: 100,
      missingReasons: ['missing_ocr'],
      isPendingVideo: false
    }

    const skippedResults: boolean[] = []
    const enqueueAutoRecovery = vi.fn(async (_wsId, _ids, opts) => {
      const skipped = opts?.shouldSkipItem ? opts.shouldSkipItem(brokenItem) : false
      skippedResults.push(skipped)
      if (!skipped) {
        opts?.onAutoDispatched?.([brokenItem])
        return { success: true, queued: 1, rendererThumbQueued: 0, nonVideoQueued: 1 }
      }
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    })

    const startVideoBackfill = vi.fn(() => false)
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill,
      enqueueAutoRecovery,
      debounceMs: 50,
      cooldownMs: 30 * 60 * 1000
    })

    // 首次自动恢复：放行并写入冷却表
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(60)
    expect(skippedResults).toEqual([false])

    // 第二次同理由排空：命中冷却表拦截，不再重入主队列，直接推进 P3
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(60)
    expect(skippedResults).toEqual([false, true])
    expect(startVideoBackfill).toHaveBeenCalledTimes(1)

    // 手动清冷却后再次放行
    coordinator.clearRecoveryCooldown(1, [777])
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(60)
    expect(skippedResults).toEqual([false, true, false])
  })

  it('TC-05: WeMM 显存租约激活时暂停 P1 渲染补图，租约释放后自动恢复', () => {
    const setPaused = vi.fn()
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      setRendererThumbPausedByVram: setPaused
    })

    coordinator.onWeMMWaveStateChanged(true, 1)
    expect(setPaused).toHaveBeenCalledWith(true)
    expect(coordinator.getSnapshot().phase).toBe('p4_wemm_enhance')

    coordinator.onWeMMWaveStateChanged(false, 1)
    expect(setPaused).toHaveBeenCalledWith(false)
  })
})

describe('Atlas & IDML 后端 Sharp SVG 缩略图实测', () => {
  it('spineboy.atlas 与 business_cards_template.idml 均可在分析期直接生成有效 WebP 缩略图', async () => {
    const fixturesRoot = path.resolve(
      process.cwd(),
      'pro',
      'tests',
      'fixtures',
      'PRIVATE',
      'design'
    )
    const atlasPath = path.join(fixturesRoot, 'game-motion', 'spineboy.atlas')
    const idmlPath = path.join(fixturesRoot, 'graphic-ui', 'business_cards_template.idml')

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-thumb-test-'))
    const atlasOut = path.join(tmpDir, 'spineboy.webp')
    const idmlOut = path.join(tmpDir, 'business_cards.webp')

    try {
      const atlasOk = await (thumbnailService as any).generateAtlasThumbnailWithSharp(
        atlasPath,
        atlasOut,
        512
      )
      expect(atlasOk).toBe(true)
      const atlasStat = await fs.stat(atlasOut)
      expect(atlasStat.size).toBeGreaterThan(500)

      const idmlOk = await (thumbnailService as any).generateIdmlThumbnailWithSharp(
        idmlPath,
        idmlOut,
        512
      )
      expect(idmlOk).toBe(true)
      const idmlStat = await fs.stat(idmlOut)
      expect(idmlStat.size).toBeGreaterThan(500)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
