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

import {
  IdleBackfillCoordinator,
  buildCooldownKey,
  resolveRuntimeResourceProfile
} from '../idle-backfill-coordinator'
import type { RecoverableFileItem } from '../workspace-recovery-queue-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'
import { shouldSkipQualityScoring } from '../../analysis-queue-service/file-processor/quality-scoring-skip-policy'
import { buildAppliedCapabilities } from '../../analysis-queue-service/file-processor/stage-shared'
import { rendererThumbnailBackfillService } from '../../filesystem/renderer-thumbnail-backfill-service'
import { CanonicalMaintenanceService } from '../../analysis-queue-service/canonical-maintenance-service'
import { WeMMWaveOrchestrator } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'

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

  it('TC-07: 用户暂停与系统配额硬停正交否决 A/B/C/D3，恢复后自动重新评估', async () => {
    let userPaused = true
    let quotaPaused = false
    const enqueueAutoRecovery = vi.fn().mockResolvedValue({
      success: true,
      queued: 0,
      rendererThumbQueued: 0,
      nonVideoQueued: 0
    })
    const startVideoBackfill = vi.fn(() => false)
    const resumeCanonicalIfPending = vi.fn().mockResolvedValue(0)
    const tryStartWeMMAutoIdle = vi.fn().mockResolvedValue(false)

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      isUserPaused: () => userPaused,
      isSystemQuotaPaused: () => quotaPaused,
      startVideoBackfill,
      enqueueAutoRecovery,
      resumeCanonicalIfPending,
      tryStartWeMMAutoIdle,
      debounceMs: 50
    })

    // 用户暂停态：全链拦截
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(100)
    expect(enqueueAutoRecovery).not.toHaveBeenCalled()
    expect(startVideoBackfill).not.toHaveBeenCalled()
    expect(resumeCanonicalIfPending).not.toHaveBeenCalled()
    expect(tryStartWeMMAutoIdle).not.toHaveBeenCalled()

    // 切换到系统配额硬停：仍全链拦截
    userPaused = false
    quotaPaused = true
    coordinator.onPauseStateChanged(false, 1)
    await vi.advanceTimersByTimeAsync(100)
    expect(enqueueAutoRecovery).not.toHaveBeenCalled()
    expect(startVideoBackfill).not.toHaveBeenCalled()

    // 解除配额硬停并通知暂停态解除：自动补发一次评估
    quotaPaused = false
    coordinator.onPauseStateChanged(false, 1)
    await vi.advanceTimersByTimeAsync(100)
    expect(enqueueAutoRecovery).toHaveBeenCalledTimes(1)
    expect(startVideoBackfill).toHaveBeenCalledTimes(1)
  })

  it('TC-11: 能力指纹变化触发冷却懒失效并受固定 30 分钟窗口 3 次上限保护；源文件指纹变更清零上限', async () => {
    let nowMs = 1_000_000
    let currentFp = 'v1:fp_A'
    let currentFileFp = 'file_fp_1'

    const makeItem = (): RecoverableFileItem => ({
      workspaceFileId: 101,
      fileFingerprint: currentFileFp,
      path: 'D:/ws/doc.png',
      name: 'doc.png',
      fileSize: 2048,
      missingReasons: ['missing_image_ocr'],
      isPendingVideo: false
    })

    const skippedLog: boolean[] = []
    const enqueueAutoRecovery = vi.fn(async (_wsId, _ids, opts) => {
      const item = makeItem()
      const skipped = opts?.shouldSkipItem ? opts.shouldSkipItem(item, currentFp) : false
      skippedLog.push(skipped)
      if (!skipped) {
        opts?.onAutoDispatched?.([item], currentFp)
        return { success: true, queued: 1, rendererThumbQueued: 0, nonVideoQueued: 1 }
      }
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    })

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      enqueueAutoRecovery,
      now: () => nowMs,
      debounceMs: 20,
      cooldownMs: 30 * 60 * 1000
    })

    // 第 1 次派发写入冷却表（fp_A）
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(skippedLog).toEqual([false])

    // 3 次能力指纹震荡（fp_B / fp_C / fp_D）均触发懒失效放行（count: 1, 2, 3）
    for (const fp of ['v1:fp_B', 'v1:fp_C', 'v1:fp_D']) {
      nowMs += 1000
      currentFp = fp
      coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
      await vi.advanceTimersByTimeAsync(30)
    }
    expect(skippedLog).toEqual([false, false, false, false])

    // 第 4 次能力指纹变化（fp_E）命中固定窗口 3 次上限，强制冷却拦截
    nowMs += 1000
    currentFp = 'v1:fp_E'
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(skippedLog).toEqual([false, false, false, false, true])

    // 源文件被用户真实替换（fileFingerprint 变化）→ 立即放行并清零 cap
    nowMs += 1000
    currentFileFp = 'file_fp_2'
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(skippedLog).toEqual([false, false, false, false, true, false])
  })

  it('TC-12: evalEpoch 防 TOCTOU（异步期间主队列激活或暂停则 isStillEligible 返回 false）', async () => {
    let eligibleDuringAsync: boolean | undefined
    let releaseAsync!: () => void
    const asyncGate = new Promise<void>(resolve => {
      releaseAsync = resolve
    })

    const enqueueAutoRecovery = vi.fn(async (_wsId, _ids, opts) => {
      await asyncGate
      eligibleDuringAsync = opts?.isStillEligible?.()
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    })

    const startVideoBackfill = vi.fn(() => false)
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill,
      enqueueAutoRecovery,
      debounceMs: 20
    })

    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(25)
    expect(enqueueAutoRecovery).toHaveBeenCalledTimes(1)

    // 异步恢复扫描期间，主队列被用户激活 → evalEpoch 递增
    coordinator.onMainQueueActivated()
    releaseAsync()
    await vi.advanceTimersByTimeAsync(10)

    expect(eligibleDuringAsync).toBe(false)
    expect(startVideoBackfill).not.toHaveBeenCalled()
  })

  it('TC-13: A/C 按 workspaceId 单来源轮换与 30 条共享配额，防互相饿死', async () => {
    const order: string[] = []
    let quotaInsideWindow: number[] = []
    const enqueueAutoRecovery = vi.fn(async () => {
      order.push('A')
      return { success: true, queued: 10, rendererThumbQueued: 0, nonVideoQueued: 10 }
    })
    const resumeCanonicalIfPending = vi.fn(async (_wsId: number, maxBatch: number) => {
      order.push(`C:${maxBatch}`)
      quotaInsideWindow = [
        coordinator.acquireIdleReanalysisQuota(20),
        coordinator.acquireIdleReanalysisQuota(20),
        coordinator.acquireIdleReanalysisQuota(5)
      ]
      return 5
    })

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      enqueueAutoRecovery,
      resumeCanonicalIfPending,
      debounceMs: 20,
      autoRecoveryBatchLimit: 30
    })

    // 评估窗口外申请共享配额必须恒返回 0
    expect(coordinator.acquireIdleReanalysisQuota(10)).toBe(0)

    // 第 1 轮：工作区 1 默认先 A
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    // 第 2 轮：工作区 1 轮换至 C（不饿死 C），且单波次共享配额上限严格 ≤ 30
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    // 第 3 轮：工作区 1 再轮换回 A
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)

    expect(order).toEqual(['A', 'C:30', 'A'])
    expect(quotaInsideWindow).toEqual([20, 10, 0])
    expect(coordinator.acquireIdleReanalysisQuota(5)).toBe(0)
  })

  it('TC-14: resolveRuntimeResourceProfile 严格维持 B ⊥ D3 无条件保守互斥且映射 DML 可观测标签', () => {
    expect(
      resolveRuntimeResourceProfile({ directmlDisabled: false, isWeMMWaveActive: false })
    ).toEqual({
      directmlDisabled: false,
      videoBackfillAllowed: true,
      videoVisualBackend: 'dml'
    })

    expect(
      resolveRuntimeResourceProfile({ directmlDisabled: true, isWeMMWaveActive: false })
    ).toEqual({
      directmlDisabled: true,
      videoBackfillAllowed: true,
      videoVisualBackend: 'cpu_fallback'
    })

    // 即使 directmlDisabled === true（B 退回纯 CPU），WeMM 波次激活期间仍禁止并发启动 B
    expect(
      resolveRuntimeResourceProfile({ directmlDisabled: true, isWeMMWaveActive: true })
    ).toEqual({
      directmlDisabled: true,
      videoBackfillAllowed: false,
      videoVisualBackend: 'cpu_fallback'
    })
  })

  it('TC-15: A ↔ B 双向互斥；B 空排空 (workDone=false) 零唤醒防乒乓，workDone=true 跳过重复启动 B', async () => {
    let videoRunning = true
    const enqueueAutoRecovery = vi.fn().mockResolvedValue({
      success: true,
      queued: 0,
      rendererThumbQueued: 0,
      nonVideoQueued: 0
    })
    const startVideoBackfill = vi.fn(() => false)

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      isVideoBackfillRunning: () => videoRunning,
      startVideoBackfill,
      enqueueAutoRecovery,
      debounceMs: 20
    })

    // B 正在运行时，A 不应启动
    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(enqueueAutoRecovery).not.toHaveBeenCalled()

    // B 结束但 workDone=false：零唤醒，不触发防抖乒乓
    videoRunning = false
    coordinator.onVideoBackfillDrained(1, { workDone: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(enqueueAutoRecovery).not.toHaveBeenCalled()
    expect(startVideoBackfill).not.toHaveBeenCalled()

    // B 结束且 workDone=true：触发下一轮评估（允许 A/C 跑，但跳过同轮重复启动 B）
    coordinator.onVideoBackfillDrained(1, { workDone: true })
    await vi.advanceTimersByTimeAsync(30)
    expect(enqueueAutoRecovery).toHaveBeenCalledTimes(1)
    expect(startVideoBackfill).not.toHaveBeenCalled()
  })

  it('TC-16: clearRecoveryCooldown 精确逗号拆段 reasonFilter 与防误伤契约', async () => {
    const itemSingle: RecoverableFileItem = {
      workspaceFileId: 10,
      fileFingerprint: 'fp_10',
      path: 'D:/ws/a.glb',
      name: 'a.glb',
      fileSize: 100,
      missingReasons: ['missing_thumbnail'],
      isPendingVideo: false
    }
    const itemMulti: RecoverableFileItem = {
      workspaceFileId: 11,
      fileFingerprint: 'fp_11',
      path: 'D:/ws/b.glb',
      name: 'b.glb',
      fileSize: 100,
      missingReasons: ['missing_thumbnail', 'missing_image_ocr'],
      isPendingVideo: false
    }
    const itemSimilarReason: RecoverableFileItem = {
      workspaceFileId: 12,
      fileFingerprint: 'fp_12',
      path: 'D:/ws/c.glb',
      name: 'c.glb',
      fileSize: 100,
      missingReasons: ['missing_thumbnail_v2'],
      isPendingVideo: false
    }

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      enqueueAutoRecovery: vi.fn(async (_wsId, _ids, opts) => {
        opts?.onAutoDispatched?.([itemSingle, itemMulti, itemSimilarReason], 'fp1')
        return { success: true, queued: 3, rendererThumbQueued: 2, nonVideoQueued: 1 }
      }),
      debounceMs: 20
    })

    coordinator.scheduleOnMainQueueIdle(1, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(coordinator.getSnapshot().cooldownEntryCount).toBe(3)

    // 非法组合 (undefined, [10]) 必须返回 0 且不清空冷却表
    expect(coordinator.clearRecoveryCooldown(undefined, [10])).toBe(0)
    expect(coordinator.getSnapshot().cooldownEntryCount).toBe(3)

    // 精确逗号拆段清除 missing_thumbnail：
    // - itemSingle(10) 被直接删除
    // - itemMulti(11) 重建键为 1:11:missing_image_ocr（保留其余缺口冷却）
    // - itemSimilarReason(12) 的 missing_thumbnail_v2 不受裸子串误伤
    const affected = coordinator.clearRecoveryCooldown(1, [10, 11, 12], {
      reasonFilter: 'missing_thumbnail'
    })
    expect(affected).toBe(2)
    expect(coordinator.getSnapshot().cooldownEntryCount).toBe(2)
    expect(buildCooldownKey(1, itemMulti)).toBe('1:11:missing_image_ocr,missing_thumbnail')
  })

  it('TC-10: 渲染补图四段视觉闭环（质量评分豁免 + visualTagsApplied 真实产出才置 true）', () => {
    // 无缩略图的二进制 .glb 仍跳过质量评分
    const skippedWithoutThumb = shouldSkipQualityScoring({
      filePath: 'D:/ws/scene.glb',
      magikaCategory: { group: 'application', label: 'glb', is_text: false } as any,
      extractedContent: '',
      isMedia: false,
      hasRendererThumbnail: false
    })
    expect(skippedWithoutThumb.skip).toBe(true)

    // 补图后携带 hasRendererThumbnail: true 放行进入 Stage 3 视觉评分
    const allowedWithThumb = shouldSkipQualityScoring({
      filePath: 'D:/ws/scene.glb',
      magikaCategory: { group: 'application', label: 'glb', is_text: false } as any,
      extractedContent: '',
      isMedia: false,
      hasRendererThumbnail: true
    })
    expect(allowedWithThumb.skip).toBe(false)

    // buildAppliedCapabilities 仅在 hasRendererThumbnailVisualOutput === true 时对非媒体置 visualTagsApplied: true
    const noOutputCaps = buildAppliedCapabilities({
      ocrModelSize: 'small',
      asrEffectivelyEnabled: false,
      enableOfficeCover: false,
      analysisStage: 4,
      isImage: false,
      isVideo: false,
      videoVisualAnalysisEnabled: false,
      nsfwEffectivelyEnabled: false,
      hasRendererThumbnailVisualOutput: false
    })
    expect(noOutputCaps.visualTagsApplied).toBe(false)

    const withOutputCaps = buildAppliedCapabilities({
      ocrModelSize: 'small',
      asrEffectivelyEnabled: false,
      enableOfficeCover: false,
      analysisStage: 4,
      isImage: false,
      isVideo: false,
      videoVisualAnalysisEnabled: false,
      nsfwEffectivelyEnabled: false,
      hasRendererThumbnailVisualOutput: true
    })
    expect(withOutputCaps.visualTagsApplied).toBe(true)
  })

  it('TC-08: D1 暂停丢弃 auto 任务精确清冷却且零触发 renderer_thumb_drained，manual 升级防误丢弃', async () => {
    const clearCooldownSpy = vi.fn(() => 1)
    const scheduleIdleSpy = vi.fn()
    rendererThumbnailBackfillService.dispose()
    rendererThumbnailBackfillService.setRuntimeDeps({
      isUserPaused: () => true,
      isMainQueueActive: () => false,
      clearRecoveryCooldown: clearCooldownSpy,
      scheduleOnMainQueueIdle: scheduleIdleSpy
    })

    // 暂停态入队 auto 任务：微任务排空时同步丢弃、精确清 missing_thumbnail 冷却，且不发 renderer_thumb_drained
    const added = rendererThumbnailBackfillService.enqueue([
      {
        filePath: 'D:/ws/nonexistent_model.glb',
        fileFingerprint: 'fp_glb_1',
        workspaceId: 1,
        workspaceFileId: 101,
        origin: 'auto',
        missingReasons: ['missing_thumbnail']
      }
    ])
    expect(added).toBe(1)
    await vi.advanceTimersByTimeAsync(10)

    expect(clearCooldownSpy).toHaveBeenCalledWith(1, [101], {
      reasonFilter: 'missing_thumbnail'
    })
    expect(scheduleIdleSpy).not.toHaveBeenCalled()

    // 验证同文件在队列中时 manual 覆盖升级 auto -> manual（VRAM 暂停期间挂在队列里检验）
    rendererThumbnailBackfillService.setPausedByVramLease(true)
    rendererThumbnailBackfillService.enqueue([
      {
        filePath: 'D:/ws/upgrade_model.glb',
        fileFingerprint: 'fp_glb_2',
        workspaceId: 1,
        workspaceFileId: 102,
        origin: 'auto'
      }
    ])
    const dupAdded = rendererThumbnailBackfillService.enqueue([
      {
        filePath: 'D:/ws/upgrade_model.glb',
        fileFingerprint: 'fp_glb_2',
        workspaceId: 1,
        workspaceFileId: 102,
        origin: 'manual'
      }
    ])
    expect(dupAdded).toBe(0)
    const internalQueue = (rendererThumbnailBackfillService as any).queue as Array<{
      origin?: string
    }>
    expect(internalQueue[0]?.origin).toBe('manual')
    rendererThumbnailBackfillService.setPausedByVramLease(false)
    rendererThumbnailBackfillService.dispose()
  })

  it('TC-09: Slice C 暂停门控与共享配额挂起 probeCursors，恢复后 resumeCanonicalIfPending 断点续跑', async () => {
    let userPaused = true
    let quotaRemaining = 1
    const enqueuedPaths: string[] = []
    const allFps = ['fp_1', 'fp_2', 'fp_3']

    const mockDao = {
      listAnalyzedFingerprints: vi.fn(
        ({ afterFingerprint }: { batchSize: number; afterFingerprint: string | null }) => {
          if (!afterFingerprint) return allFps
          const idx = allFps.indexOf(afterFingerprint)
          return idx >= 0 ? allFps.slice(idx + 1) : []
        }
      ),
      listAnalyzedFingerprintsByFileGroup: vi.fn(() => []),
      listReanalysisInputs: vi.fn((fps: string[]) =>
        fps.map(fp => ({
          fileFingerprint: fp,
          path: `D:/ws/${fp}.txt`,
          name: `${fp}.txt`,
          size: 10,
          type: 'txt'
        }))
      ),
      invalidateStaleCanonicalStates: vi.fn(() => 0),
      listCanonicalFingerprintsByState: vi.fn(() => []),
      getCanonicalRebuildCounts: vi.fn(() => ({
        pending: 0,
        uncomputed: 0,
        ready: 0,
        failed: 0,
        skipped: 0,
        visualOnly: 0
      }))
    }

    const svc = new CanonicalMaintenanceService({
      resolveDao: () => mockDao as any,
      resolveProfile: async () => 'classic_light',
      resolveGemmaDim: () => 512,
      isClipEnabled: () => false,
      getVectors: async () => ({ vectors: [] }),
      loadSourceData: () => null,
      isQueueBusy: async () => false,
      solidifyOne: async () => true,
      enqueueReanalysis: async inputs => {
        for (const it of inputs) enqueuedPaths.push(it.path)
      },
      isUserPaused: () => userPaused,
      isSystemQuotaPaused: () => false,
      acquireIdleReanalysisQuota: req => {
        const granted = Math.min(req, quotaRemaining)
        quotaRemaining -= granted
        return granted
      },
      now: () => 1_700_000_000_000
    })

    // 1) 用户暂停期间触发探活：0 条入队，游标保留断点，hasPendingResumeWork() 为 true
    await svc.runMaintenance('startup')
    expect(enqueuedPaths).toEqual([])
    expect(svc.hasPendingResumeWork()).toBe(true)

    // 2) 解除暂停但本轮共享配额仅 1 条：仅入队 fp_1，游标推进至 fp_1 后挂起
    userPaused = false
    const q1 = await svc.resumeCanonicalIfPending(1, 30)
    expect(q1).toBe(1)
    expect(enqueuedPaths).toEqual(['D:/ws/fp_1.txt'])
    expect(svc.hasPendingResumeWork()).toBe(true)

    // 3) 下轮配额恢复充足：从 fp_1 断点续跑 fp_2, fp_3 后完结清零
    quotaRemaining = 30
    const q2 = await svc.resumeCanonicalIfPending(1, 30)
    expect(q2).toBe(2)
    expect(enqueuedPaths).toEqual(['D:/ws/fp_1.txt', 'D:/ws/fp_2.txt', 'D:/ws/fp_3.txt'])
    expect(svc.hasPendingResumeWork()).toBe(false)
  })

  it('TC-17: 跨工作区空闲待补回退（当前工作区清空后自动顺延其余工作区的 A/C 与 P4 WeMM）', async () => {
    const probedRecoveryWs: number[] = []
    const probedWeMMWs: number[] = []
    let ws5HasSliceA = true

    const enqueueAutoRecovery = vi.fn(async (wsId: number) => {
      probedRecoveryWs.push(wsId)
      if (wsId === 5 && ws5HasSliceA) {
        ws5HasSliceA = false
        return { success: true, queued: 2, rendererThumbQueued: 0, nonVideoQueued: 2 }
      }
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    })

    const startVideoBackfill = vi.fn(() => false)
    const tryStartWeMMAutoIdle = vi.fn(async (wsId: number) => {
      probedWeMMWs.push(wsId)
      return wsId === 2
    })

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      listAllWorkspaceIds: () => [1, 2, 4, 5],
      enqueueAutoRecovery,
      startVideoBackfill,
      tryStartWeMMAutoIdle,
      debounceMs: 20
    })

    // 第 1 轮：当前在 WS 4（0 待补），应按去重后的 [4, 1, 2, 5] 顺延命中 WS 5 的 Slice A 并停在 P2
    coordinator.scheduleOnMainQueueIdle(4, 'startup_idle')
    await vi.advanceTimersByTimeAsync(30)
    expect(probedRecoveryWs).toEqual([4, 1, 2, 5])
    expect(startVideoBackfill).not.toHaveBeenCalled()
    expect(tryStartWeMMAutoIdle).not.toHaveBeenCalled()

    // 第 2 轮：全部工作区 Slice A/C 与 P3 均清空后，自动按 [4, 1, 2, 5] 顺延命中 WS 2 的 P4 WeMM
    probedRecoveryWs.length = 0
    coordinator.scheduleOnMainQueueIdle(4, 'queue_drained')
    await vi.advanceTimersByTimeAsync(30)
    expect(probedRecoveryWs).toEqual([4, 1, 2, 5])
    expect(startVideoBackfill).toHaveBeenCalledTimes(1)
    expect(probedWeMMWs).toEqual([4, 1, 2])
    expect(coordinator.getSnapshot().phase).toBe('p4_wemm_enhance')

    // 顺延工作区 WS 2 的 WeMM 结束后，不应覆盖当前活跃工作区 WS 4，且重评仍优先从 WS 4 开始
    probedRecoveryWs.length = 0
    coordinator.onWeMMWaveStateChanged(false, 2)
    await vi.advanceTimersByTimeAsync(30)
    expect(probedRecoveryWs[0]).toBe(4)

    // onVideoBackfillDrained(4, { workDone: false }) 同样支持跨工作区顺延命中 WS 2 的 WeMM
    probedWeMMWs.length = 0
    await coordinator.onVideoBackfillDrained(4, { workDone: false })
    expect(probedWeMMWs).toEqual([4, 1, 2])
    expect(coordinator.getSnapshot().phase).toBe('p4_wemm_enhance')
  })

  it('TC-18: WeMMWaveOrchestrator 与 IdleBackfillCoordinator 显存互斥联动（租约失败不触发；finalizeJob 抛错仍在 finally 释放 D1）', async () => {
    const vramStates: boolean[] = []
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      setRendererThumbPausedByVram: paused => vramStates.push(paused)
    })

    const setUserPaused = vi.fn()
    const mockDao = {
      getWorkspaceEffectiveTier: vi.fn(() => 'pro'),
      getWorkspaceControl: vi.fn(() => ({ user_paused: 0 })),
      listPendingVideos: vi.fn(() => []),
      setUserPaused,
      claimNextStage2Segment: vi.fn(() => null),
      claimNextStage3Segment: vi.fn(() => null),
      clearStickyDegradation: vi.fn(),
      rollbackAvEnhancementProcessing: vi.fn(() => ({ rolledBackStage2: 0, rolledBackStage3: 0 }))
    }

    const baseSnapshot = {
      platform: 'win32',
      platformProbeRegistered: true,
      isUnifiedMemory: false,
      budgetMb: 12288,
      currentUsageMb: 1024,
      physicalVramMb: 12288,
      physicalRamMb: 32768,
      freeRamMb: 16384,
      source: 'dxgi' as const,
      confidence: 'high' as const,
      sampledAt: Date.now(),
      quarantined: false
    }

    // 0) 硬件/显存忙碌 (paused_vram_busy)：绝不触发 onWaveStateChanged(true)，也不写 user_paused
    const busyOrch = new WeMMWaveOrchestrator({
      dao: mockDao as any,
      sleep: async () => {},
      engineClient: {
        getProfile: vi.fn().mockResolvedValue({
          snapshot: { ...baseSnapshot, currentUsageMb: 11800 }
        })
      } as any,
      vramArbiter: {
        acquireLease: vi.fn().mockResolvedValue({ granted: true }),
        releaseLease: vi.fn().mockResolvedValue(undefined),
        evictAndAwaitReclaim: vi.fn().mockResolvedValue({ reclaimed: true }),
        killAndRebuildSlot: vi.fn().mockResolvedValue(undefined)
      },
      mainQueue: {
        setEnginePaused: vi.fn().mockResolvedValue(undefined)
      },
      vectorStore: {
        upsertVector: vi.fn().mockResolvedValue(undefined),
        deleteVectors: vi.fn().mockResolvedValue({ deletedCount: 0 })
      },
      callbacks: {
        onWaveStateChanged: (active, wsId) => {
          coordinator.onWeMMWaveStateChanged(active, Number(wsId))
        }
      }
    })
    const busyRes = await busyOrch.startWorkspaceWave('4', { waitForCompletion: true })
    expect(busyRes.ok).toBe(false)
    expect(vramStates).toEqual([])
    expect(setUserPaused).not.toHaveBeenCalled()

    // 1) 租约被拒：绝不触发 onWaveStateChanged(true)，也不写 user_paused
    const deniedOrch = new WeMMWaveOrchestrator({
      dao: mockDao as any,
      engineClient: {
        getProfile: vi.fn().mockResolvedValue({ snapshot: baseSnapshot })
      } as any,
      vramArbiter: {
        acquireLease: vi.fn().mockResolvedValue({ granted: false, reason: 'busy' }),
        releaseLease: vi.fn().mockResolvedValue(undefined),
        evictAndAwaitReclaim: vi.fn().mockResolvedValue({ reclaimed: true }),
        killAndRebuildSlot: vi.fn().mockResolvedValue(undefined)
      },
      mainQueue: {
        setEnginePaused: vi.fn().mockResolvedValue(undefined)
      },
      vectorStore: {
        upsertVector: vi.fn().mockResolvedValue(undefined),
        deleteVectors: vi.fn().mockResolvedValue({ deletedCount: 0 })
      },
      callbacks: {
        onWaveStateChanged: (active, wsId) => {
          coordinator.onWeMMWaveStateChanged(active, Number(wsId))
        }
      }
    })

    const deniedRes = await deniedOrch.startWorkspaceWave('4', { waitForCompletion: true })
    expect(deniedRes.ok).toBe(false)
    expect(vramStates).toEqual([])
    expect(setUserPaused).not.toHaveBeenCalled()

    // 2) 租约成功但 finalizeJob 内部 releaseLease & setEnginePaused(false) 抛错：finally 仍必须释放 D1
    const throwingOrch = new WeMMWaveOrchestrator({
      dao: mockDao as any,
      engineClient: {
        getProfile: vi.fn().mockResolvedValue({ snapshot: baseSnapshot })
      } as any,
      vramArbiter: {
        acquireLease: vi.fn().mockResolvedValue({ granted: true, leaseId: 'lease-1', leaseSeq: 1 }),
        releaseLease: vi.fn().mockRejectedValue(new Error('release_boom')),
        evictAndAwaitReclaim: vi.fn().mockResolvedValue({ reclaimed: true }),
        killAndRebuildSlot: vi.fn().mockResolvedValue(undefined)
      },
      mainQueue: {
        setEnginePaused: vi.fn(async (paused: boolean) => {
          if (!paused) throw new Error('resume_boom')
        })
      },
      vectorStore: {
        upsertVector: vi.fn().mockResolvedValue(undefined),
        deleteVectors: vi.fn().mockResolvedValue({ deletedCount: 0 })
      },
      callbacks: {
        onWaveStateChanged: (active, wsId) => {
          coordinator.onWeMMWaveStateChanged(active, Number(wsId))
        }
      }
    })

    const okRes = await throwingOrch.startWorkspaceWave('4', { waitForCompletion: true })
    expect(okRes.ok).toBe(true)
    expect(vramStates).toEqual([true, false])
    expect(throwingOrch.isWaveActive()).toBe(false)
  })

  it('TC-19 (AC-1/2/3/6): 全局暂停停机链、5s 超时保护与 pauseEpoch 并发仲裁', async () => {
    let releaseSlowStop!: () => void
    let blockFirstVideoStop = true
    let heavyStillActive = true
    const stopOrder: string[] = []
    const thumbStates: boolean[] = []

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => heavyStillActive,
      startVideoBackfill: () => false,
      pauseTimeoutMs: 5000,
      setRendererThumbPausedByVram: paused => thumbStates.push(paused),
      pauseMainQueueActiveLoad: async () => {
        stopOrder.push('main_queue')
      },
      pauseVideoBackfillActiveLoad: async () => {
        stopOrder.push('video_backfill')
        if (blockFirstVideoStop) {
          blockFirstVideoStop = false
          await new Promise<void>(resolve => {
            releaseSlowStop = resolve
          })
        }
      },
      pauseWeMMActiveWave: async () => {
        stopOrder.push('wemm_wave')
      },
      onYieldDecisionBackfill: async reason => {
        stopOrder.push(`decision:${reason}`)
      }
    })

    // 1) 同步立闸 + 广播停机钩子 + 暂停渲染补图
    const pausePromise = coordinator.requestGlobalPause('main_queue', 1)
    expect(coordinator.isGloballyUserPaused()).toBe(true)
    expect(coordinator.getPauseEpoch()).toBe(1)
    expect(thumbStates).toEqual([true])

    // 2) evalEpoch 变化（如 onMainQueueActivated）不递增 pauseEpoch（AC-6）
    coordinator.onMainQueueActivated()
    expect(coordinator.getPauseEpoch()).toBe(1)

    // 3) 停机未完成且重负载仍活跃，超过 5000ms 超时拒绝恢复并保持全局暂停（AC-3）
    const resumeAttempt1 = coordinator.requestGlobalResume('main_queue', 1)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(resumeAttempt1).resolves.toBe(false)
    expect(coordinator.isGloballyUserPaused()).toBe(true)

    // 4) 停机期间再次点击暂停递增 pauseEpoch，旧恢复请求失效（AC-6）
    const resumeAttempt2 = coordinator.requestGlobalResume('video_backfill', 1)
    const pausePromise2 = coordinator.requestGlobalPause('av_enhance', 1)
    expect(coordinator.getPauseEpoch()).toBe(2)

    // 释放慢停机钩子且重负载静默
    heavyStillActive = false
    releaseSlowStop()
    await pausePromise
    await pausePromise2
    await expect(resumeAttempt2).resolves.toBe(false)
    expect(coordinator.isGloballyUserPaused()).toBe(true)
    expect(stopOrder).toContain('main_queue')
    expect(stopOrder).toContain('video_backfill')
    expect(stopOrder).toContain('wemm_wave')
    expect(stopOrder).toContain('decision:global_user_paused')

    // 5) 停机彻底落定后，新的恢复请求成功翻态并解除渲染补图暂停
    const resumed = await coordinator.requestGlobalResume('main_queue', 1)
    expect(resumed).toBe(true)
    expect(coordinator.isGloballyUserPaused()).toBe(false)
    expect(thumbStates[thumbStates.length - 1]).toBe(false)
  })

  it('TC-20 (AC-15/18/21 + cascade-preface + OSS stub): 交接门禁、压力下降沿、入队三分支与 OSS 存根边界', async () => {
    const thumbStates: boolean[] = []
    const resumeMainPending = vi.fn(() => true)
    const startVideoBackfill = vi.fn(() => false)
    let wemmActive = false

    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      isWeMMWaveActive: () => wemmActive,
      resumeMainQueueIfPending: resumeMainPending,
      startVideoBackfill,
      setRendererThumbPausedByVram: paused => thumbStates.push(paused),
      debounceMs: 100
    })

    // 1) runWithGlobalResume 空启动后通过 endResumeHandoff 补发空闲评估（AC-15）
    await coordinator.requestGlobalPause('main_queue', 2)
    const emptyStartRes = await coordinator.runWithGlobalResume(
      'video_backfill',
      2,
      async () => false
    )
    expect(emptyStartRes.resumed).toBe(true)
    expect(coordinator.isGloballyUserPaused()).toBe(false)
    await vi.advanceTimersByTimeAsync(150)
    // 级联前置先检主队列待办（resumeMainQueueIfPending）
    expect(resumeMainPending).toHaveBeenCalledTimes(1)

    // 2) 外部资源压力下降沿（true -> false 才唤醒，重复 false 不重复唤醒；派生 thumb 暂停合并）（AC-18）
    resumeMainPending.mockClear()
    thumbStates.length = 0
    coordinator.onExternalResourcePressure(true)
    expect(thumbStates).toEqual([true])
    wemmActive = true
    coordinator.onExternalResourcePressure(false)
    // WeMM 仍活跃，thumb 必须保持暂停不误放行
    expect(thumbStates).not.toContain(false)
    wemmActive = false
    coordinator.onWeMMWaveStateChanged(false, 2)
    expect(thumbStates[thumbStates.length - 1]).toBe(false)

    // 重复 false 不应再次触发唤醒
    await vi.advanceTimersByTimeAsync(150)
    const callsAfterFirstEdge = resumeMainPending.mock.calls.length
    coordinator.onExternalResourcePressure(false)
    await vi.advanceTimersByTimeAsync(150)
    expect(resumeMainPending.mock.calls.length).toBe(callsAfterFirstEdge)

    // 3) evaluateEnqueueDisposition 三分支语义（AC-4/5/11/12/13/22）
    await coordinator.requestGlobalPause('main_queue', 2)
    const pausedEpoch = coordinator.getPauseEpoch()
    expect(
      coordinator.evaluateEnqueueDisposition('user_new_file', true, true, pausedEpoch)
    ).toEqual({
      pauseEpochChanged: false,
      isUserWake: true,
      blockedByPause: false
    })
    expect(
      coordinator.evaluateEnqueueDisposition('user_new_file', false, true, pausedEpoch)
    ).toEqual({
      pauseEpochChanged: false,
      isUserWake: false,
      blockedByPause: true
    })
    expect(coordinator.evaluateEnqueueDisposition('internal', true, true, pausedEpoch)).toEqual({
      pauseEpochChanged: false,
      isUserWake: false,
      blockedByPause: true
    })
    // 异步入队期间 pauseEpoch 递增 → pauseEpochChanged=true 拦截本轮唤醒
    expect(
      coordinator.evaluateEnqueueDisposition('user_new_file', true, true, pausedEpoch - 1)
        .pauseEpochChanged
    ).toBe(true)

    // 未暂停时 internal 正常启动
    await coordinator.requestGlobalResume('main_queue', 2)
    coordinator.endResumeHandoff(true, 2)
    expect(
      coordinator.evaluateEnqueueDisposition('internal', true, true, coordinator.getPauseEpoch())
    ).toEqual({
      pauseEpochChanged: false,
      isUserWake: false,
      blockedByPause: false
    })

    // 4) OSS 存根模块不导出运行时 requestGlobalPause（保障 OSS 回退探针有效）
    const stubMod =
      await import('../../../../shared/pro-stub/hibernation/idle-backfill-coordinator')
    expect(typeof (stubMod.idleBackfillCoordinator as any).requestGlobalPause).toBe('undefined')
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
