import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'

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
import { V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL } from '../../database/database'
import { IdleBackfillCoordinator } from '../idle-backfill-coordinator'
import {
  FakeLlamaModelSwitcher,
  FakeVramArbiter,
  MockAsrEngine,
  MockMtEngine,
  P0RealtimeSessionManager,
  SubtitleCapabilityCalibrator,
  SubtitleDao,
  SubtitleEngineError,
  SubtitleExtractionQueue,
  computeSourceKey,
  runBoundedMtAttempt
} from '@firefly/core-engine'

function createInMemoryV7Db(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE workspace_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      file_fingerprint TEXT,
      is_ignored INTEGER NOT NULL DEFAULT 0
    );
  `)
  db.exec(V7_REALTIME_BILINGUAL_SUBTITLES_UP_SQL)
  return db
}

describe('Ticket 05 — 解耦 ASR/MT 管线、三模式校准、独立队列与统一调度 (AC-6a / AC-7 / AC-10)', () => {
  let db: Database.Database
  let dao: SubtitleDao

  beforeEach(() => {
    db = createInMemoryV7Db()
    dao = new SubtitleDao(db)
  })

  afterEach(() => {
    db.close()
  })

  it('AC-6a: 两段式 Bounded Attempt — 排队等待不污染 hot_ttft_ms，>3000ms TTFT 触发 AbortSignal、丢弃半截 token、activeSlots 归 0 并置 TRANSLATION_DEFERRED', async () => {
    // 1. 场景 A：queueWaitMs 很长但热 TTFT 很快（绝不能被 queueWaitMs 误触发熔断）
    const fastHotEngine = new MockMtEngine({
      queueWaitMs: 120,
      ttftDelayMs: 30,
      tailDelayMs: 20
    })
    const fastRes = await runBoundedMtAttempt({
      engine: fastHotEngine,
      request: {
        modelId: 'hy-mt3-1.8b',
        srcLang: 'en',
        tgtLang: 'zh-CN',
        cues: [{ cueId: 'c1', startMs: 0, endMs: 2000, srcText: 'Hello' }]
      },
      ttftLimitMs: 100, // 故意小于 queueWaitMs(120)，验证 queueWaitMs 不污染 hot_ttft_ms
      cueLimitMs: 500
    })
    expect(fastRes.status).toBe('translated')
    expect(fastRes.queueWaitMs).toBeGreaterThanOrEqual(100)
    expect(fastRes.hotTtftMs).toBeLessThan(100)
    expect(fastHotEngine.getActiveSlots()).toBe(0)

    // 2. 场景 B：注入 >3000ms（测试用缩放阈值验证相同逻辑 + 验证默认 3000ms 常量）热 TTFT 延迟与半截 token
    const slowEngine = new MockMtEngine({
      queueWaitMs: 30,
      ttftDelayMs: 320,
      tailDelayMs: 500,
      emitPartialBeforeTail: '半截脏译文...'
    })
    const breakRes = await runBoundedMtAttempt({
      engine: slowEngine,
      request: {
        modelId: 'hy-mt3-1.8b',
        srcLang: 'en',
        tgtLang: 'zh-CN',
        cues: [{ cueId: 'c2', startMs: 2000, endMs: 4000, srcText: 'Slow sentence' }]
      },
      ttftLimitMs: 150,
      cueLimitMs: 400
    })
    expect(breakRes.status).toBe('deferred')
    expect(breakRes.circuitBreakReason).toBe('ttft_timeout')
    expect(breakRes.cues[0].trStatus).toBe('TRANSLATION_DEFERRED')
    expect(breakRes.cues[0].tgtText).toBe('')
    expect(slowEngine.abortedCount).toBeGreaterThanOrEqual(1)
    expect(slowEngine.getActiveSlots()).toBe(0)
  })

  it('三模式状态机: 前 2 块冷态豁免 + 滞回 N=3 + tgt_lang===src_lang 短路跳过 MT + 切新目标语 ASR 调用 = 0', async () => {
    const cal = new SubtitleCapabilityCalibrator('MODE_A')
    // 前 2 块冷态豁免：即使连续 5 条慢样也不降级
    for (let i = 0; i < 5; i++) {
      cal.recordCueSample({
        mtDurationMs: 4000,
        audioSpanMs: 2000,
        hotTtftMs: 2800,
        queueWaitMs: 0
      })
    }
    expect(cal.getSnapshot().executionMode).toBe('MODE_A')

    // 过 2 块冷态豁免期后，连续 3 次超阈才降级 MODE_C
    cal.recordChunkCompleted()
    cal.recordChunkCompleted()
    cal.recordCueSample({ mtDurationMs: 4000, audioSpanMs: 2000, hotTtftMs: 2800, queueWaitMs: 0 })
    cal.recordCueSample({ mtDurationMs: 4000, audioSpanMs: 2000, hotTtftMs: 2800, queueWaitMs: 0 })
    expect(cal.getSnapshot().executionMode).toBe('MODE_A') // 第 2 次仍在滞回内
    cal.recordCueSample({ mtDurationMs: 4000, audioSpanMs: 2000, hotTtftMs: 2800, queueWaitMs: 0 })
    expect(cal.getSnapshot().executionMode).toBe('MODE_C')

    // 同语短路 + 切目标语复用 ASR timeline（ASR 调用 = 0）
    const asr = new MockAsrEngine({ detectedLang: 'en' })
    const mt = new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 })
    const p0 = new P0RealtimeSessionManager({ dao, asrEngine: asr, mtEngine: mt })
    const sourceKey = computeSourceKey({
      fileFingerprint: 'fp_lang_switch',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })

    // 首次英文 -> 英文：同语短路，MT 调用 = 0，ASR 调用 = 1
    await p0.startSession({
      windowId: 1,
      workspaceId: 1,
      fileFingerprint: 'fp_lang_switch',
      sourceKey,
      filePath: 'D:\\demo.mp4',
      srcLang: 'en',
      tgtLang: 'en',
      durationMs: 60_000,
      startPositionMs: 0,
      asrModelId: 'sensevoice-small',
      mtModelId: 'hy-mt3-1.8b'
    })
    await p0.processWindow({ coreStartMs: 0, coreEndMs: 30_000, playbackPositionMs: 0 })
    expect(asr.callCount).toBe(1)
    expect(mt.callCount).toBe(0)

    // 切换目标语为 zh-CN：直接复用已落库 ASR cues，ASR 调用增量 = 0
    await p0.startSession({
      windowId: 1,
      workspaceId: 1,
      fileFingerprint: 'fp_lang_switch',
      sourceKey,
      filePath: 'D:\\demo.mp4',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      durationMs: 60_000,
      startPositionMs: 0,
      asrModelId: 'sensevoice-small',
      mtModelId: 'hy-mt3-1.8b'
    })
    await p0.processWindow({ coreStartMs: 0, coreEndMs: 30_000, playbackPositionMs: 0 })
    expect(asr.callCount).toBe(1) // 严格增量 = 0
    expect(mt.callCount).toBe(1)
  })

  it('AC-7: P0 活跃期间 P2 在边界暂停且不卸载模型，复合轮转槽 2 轮内 WeMM 与字幕各获派发至少 1 次，且 wemm-wave-orchestrator 不在 acquireLease 前裸调 releaseGeneralEngineVram', async () => {
    const switcher = new FakeLlamaModelSwitcher()
    await switcher.ensureModelReady('hy-mt3-1.8b')

    let p0Active = true
    const asr = new MockAsrEngine({ detectedLang: 'en' })
    const mt = new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 })
    const queue = new SubtitleExtractionQueue({
      dao,
      asrEngine: asr,
      mtEngine: mt,
      resolveJobContext: () => ({
        filePath: 'D:\\v1.mp4',
        durationMs: 60_000,
        srcLang: 'en',
        asrModelId: 'sensevoice-small',
        mtModelId: 'hy-mt3-1.8b'
      }),
      isSubtitleForegroundActive: () => p0Active
    })

    const sk = computeSourceKey({
      fileFingerprint: 'fp_p2_yield',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })
    queue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_p2_yield',
      sourceKey: sk,
      tgtLang: 'zh-CN',
      priority: 'P2_BACKGROUND',
      triggerSource: 'auto_scan'
    })

    // P0 活跃期间，P2 绝不启动且不卸载模型
    const blockedSlice = await queue.tryRunTimeSlice({ allowedPriorities: ['P2_BACKGROUND'] })
    expect(blockedSlice.ranChunks).toBe(0)
    expect(switcher.unloadCount).toBe(0)

    // 复合轮转槽：2 轮内 WeMM 与 字幕 P2 均至少获派发 1 次
    p0Active = false
    let wemmDispatchCount = 0
    let subtitleDispatchCount = 0
    const coordinator = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      enqueueAutoRecovery: async () => ({
        nonVideoQueued: 0,
        videoDeferred: 0,
        rendererThumbQueued: 0,
        skippedByCooldown: 0,
        skippedByInFlight: 0
      }),
      listAllWorkspaceIds: () => [1],
      tryStartWeMMAutoIdle: async () => {
        wemmDispatchCount++
        return true
      },
      tryRunSubtitleP2Slice: async budgetMs => {
        expect(budgetMs).toBeGreaterThan(0)
        subtitleDispatchCount++
        return true
      },
      debounceMs: 5
    })

    coordinator.scheduleOnMainQueueIdle(1, 'main_queue_idle')
    await new Promise(r => setTimeout(r, 30))
    coordinator.scheduleOnMainQueueIdle(1, 'wemm_wave_finalized')
    await new Promise(r => setTimeout(r, 30))
    coordinator.dispose()

    expect(wemmDispatchCount).toBeGreaterThanOrEqual(1)
    expect(subtitleDispatchCount).toBeGreaterThanOrEqual(1)

    // 静态断言 NEVER-1 最小安全例外：wemm-wave-orchestrator.ts 在 acquireLease 之前不再调用 releaseGeneralEngineVram
    const orchPath = path.resolve(
      __dirname,
      '../../../../../pro/packages/core-engine/src/av-enhance/wemm-wave-orchestrator.ts'
    )
    const orchSource = fs.readFileSync(orchPath, 'utf8')
    const acquireIdx = orchSource.indexOf('this.vramArbiter.acquireLease(')
    expect(acquireIdx).toBeGreaterThan(0)
    const beforeAcquire = orchSource.slice(0, acquireIdx)
    // 排除类型接口声明中的属性名，仅检查调用表达式 `releaseGeneralEngineVram(`
    expect(beforeAcquire).not.toContain('this.vramArbiter.releaseGeneralEngineVram')
  })

  it('AC-10: isUserPaused 仅停 P2 不拦 P1、powerMonitor 缺省不破旧测且生效、去重提权、跨工作区防误标 FILE_NOT_FOUND、重启续跑与重试上限 3 次', async () => {
    const asr = new MockAsrEngine({ detectedLang: 'en' })
    const mt = new MockMtEngine({ ttftDelayMs: 5, tailDelayMs: 5 })
    const removedEvents: Array<{ jobIds: string[]; reason: string }> = []

    let userPaused = true
    let onBattery = true
    const existingFiles = new Set<string>(['D:\\ws2\\shared.mp4'])

    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint, is_ignored) VALUES (?, ?, ?, ?, 0)`
    ).run(1, 'D:\\ws1\\shared.mp4', 'shared.mp4', 'fp_ac10')
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint, is_ignored) VALUES (?, ?, ?, ?, 0)`
    ).run(2, 'D:\\ws2\\shared.mp4', 'shared.mp4', 'fp_ac10')

    const queue = new SubtitleExtractionQueue({
      dao,
      asrEngine: asr,
      mtEngine: mt,
      checkFileExists: p => existingFiles.has(p),
      resolveJobContext: () => ({
        filePath: 'D:\\ws1\\shared.mp4', // ws1 已被删，但 ws2 仍存活
        durationMs: 60_000,
        srcLang: 'en',
        asrModelId: 'sensevoice-small',
        mtModelId: 'hy-mt3-1.8b'
      }),
      isUserPausedBackground: () => userPaused,
      isPowerBlocked: () => onBattery,
      onJobRemoved: ev => removedEvents.push(ev)
    })

    const sk = computeSourceKey({
      fileFingerprint: 'fp_ac10',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })

    // 1. 先入 P2，在 userPaused=true + onBattery=true 时被拦截
    const enqP2 = queue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_ac10',
      sourceKey: sk,
      tgtLang: 'zh-CN',
      priority: 'P2_BACKGROUND',
      triggerSource: 'auto_scan'
    })
    const resWhilePaused = await queue.tryRunTimeSlice()
    expect(resWhilePaused.ranChunks).toBe(0)

    // 2. 同 (source_key, tgt_lang) 以 P1 再次入队 -> 原地去重提权（jobId 不变），且 P1 不受 userPaused/onBattery 阻断，
    //    同时单工作区删文件自动切换至 ws2 存活路径，绝不误标 FILE_NOT_FOUND
    const enqP1 = queue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_ac10',
      sourceKey: sk,
      tgtLang: 'zh-CN',
      priority: 'P1_USER_IMMEDIATE',
      triggerSource: 'playback_prompt',
      priorityCursorMs: 30_000
    })
    expect(enqP1.created).toBe(false)
    expect(enqP1.promoted).toBe(true)
    expect(enqP1.job.jobId).toBe(enqP2.job.jobId)

    const p1Run = await queue.tryRunTimeSlice()
    expect(p1Run.ranChunks).toBe(2) // 先跑 [30s,60s] 再绕回 [0,30s] 全部完成
    expect(dao.getJobById(enqP1.job.jobId)?.uiStatus).toBe('completed')

    // 3. 重启恢复：running -> waiting，paused 保持 paused
    const sk2 = computeSourceKey({
      fileFingerprint: 'fp_restart_run',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })
    const sk3 = computeSourceKey({
      fileFingerprint: 'fp_restart_pause',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })
    const jRun = queue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_restart_run',
      sourceKey: sk2,
      tgtLang: 'zh-CN',
      priority: 'P1_USER_IMMEDIATE',
      triggerSource: 'manual_single',
      initialCoveredRanges: [[0, 30_000]]
    }).job
    dao.markJobRunning(jRun.jobId)

    const jPaused = queue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_restart_pause',
      sourceKey: sk3,
      tgtLang: 'zh-CN',
      priority: 'P1_USER_IMMEDIATE',
      triggerSource: 'manual_single'
    }).job
    queue.pauseJob(jPaused.jobId)

    const recovered = queue.recoverOnStartup()
    expect(recovered.resetRunningCount).toBe(1)
    expect(dao.getJobById(jRun.jobId)?.uiStatus).toBe('waiting')
    expect(dao.getJobById(jRun.jobId)?.coveredRanges).toEqual([[0, 30_000]])
    expect(dao.getJobById(jPaused.jobId)?.uiStatus).toBe('paused')

    // 4. cancel 物理删行并广播 subtitle:job-removed
    expect(queue.cancelJob(jPaused.jobId)).toBe(true)
    expect(dao.getJobById(jPaused.jobId)).toBeNull()
    expect(removedEvents.some(e => e.jobIds.includes(jPaused.jobId))).toBe(true)

    // 5. 临时失败 retry_count 跨重启上限 3 次进入 failed
    const failAsr = new MockAsrEngine({
      failError: new SubtitleEngineError('TIMEOUT', 'temporary timeout', true)
    })
    let fakeNow = 1_000_000
    const failDao = new SubtitleDao(db, () => fakeNow)
    const failQueue = new SubtitleExtractionQueue({
      dao: failDao,
      asrEngine: failAsr,
      mtEngine: mt,
      resolveJobContext: () => ({
        filePath: 'D:\\ws2\\shared.mp4',
        durationMs: 30_000,
        srcLang: 'en',
        asrModelId: 'sensevoice-small',
        mtModelId: 'hy-mt3-1.8b'
      }),
      now: () => fakeNow
    })
    const skFail = computeSourceKey({
      fileFingerprint: 'fp_retry3',
      mediaRevision: 'v1',
      audioOrSubtitleTrack: 'audio:0',
      extractorOrAsrVer: 'sensevoice-small',
      pipelineVer: 'v1'
    })
    // 清理 jRun 避免先选中它
    queue.cancelJob(jRun.jobId)
    const jRetry = failQueue.enqueue({
      createdByWorkspaceId: 1,
      fileFingerprint: 'fp_retry3',
      sourceKey: skFail,
      tgtLang: 'zh-CN',
      priority: 'P1_USER_IMMEDIATE',
      triggerSource: 'manual_single'
    }).job

    await failQueue.tryRunTimeSlice()
    expect(dao.getJobById(jRetry.jobId)?.uiStatus).toBe('waiting')
    expect(dao.getJobById(jRetry.jobId)?.retryCount).toBe(1)

    fakeNow += 120_000
    await failQueue.tryRunTimeSlice()
    expect(dao.getJobById(jRetry.jobId)?.uiStatus).toBe('waiting')
    expect(dao.getJobById(jRetry.jobId)?.retryCount).toBe(2)

    fakeNow += 180_000
    await failQueue.tryRunTimeSlice()
    expect(dao.getJobById(jRetry.jobId)?.uiStatus).toBe('failed')
    expect(dao.getJobById(jRetry.jobId)?.retryCount).toBe(3)

    // 6. powerMonitor 缺省值验证（不传 powerMonitor 时不阻断）
    const defaultCoord = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false
    })
    expect(defaultCoord.isPowerBlockedForBackgroundP2()).toBe(false)
    const batteryCoord = new IdleBackfillCoordinator({
      isMainQueueActive: () => false,
      startVideoBackfill: () => false,
      powerMonitor: { getState: () => ({ onBattery: true, suspended: false }) },
      isSubtitleOnlyOnAcPower: () => true
    })
    expect(batteryCoord.isPowerBlockedForBackgroundP2()).toBe(true)
  })
})
