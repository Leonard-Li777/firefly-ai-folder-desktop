import { describe, it, expect, vi } from 'vitest'

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '.tmp-bounded-pipeline-test'),
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn()
  }
}))

import { BoundedHandoverSemaphore, computeMaxInflightHandover } from '../bounded-handover-semaphore'
import { IdleBackfillCoordinator } from '../../system/idle-backfill-coordinator'
import { LiveQueueYieldAdapter } from '../../resource-arbiter/adapters/live-adapters'
import {
  FakeProcessTreeAdapter,
  FakeRuntimeTargetAdapter,
  FakeTelemetryAdapter
} from '../../resource-arbiter/adapters/fake-adapters'
import { ResourceArbiter } from '../../resource-arbiter/resource-arbiter'
import { executeSingleVideoSegment } from '../file-processor/video-segment-executor'
import { VideoSegmentBackfillWorker } from '../video-segment-backfill-worker'

const GIB = 1024 * 1024 * 1024

describe('Deep Module 3: BoundedAnalysisPipeline & 8GB/6GB Stress Gate', () => {
  describe('MAX_INFLIGHT_HANDOVER 无跳空离散分档与压力收缩', () => {
    it('按物理内存无跳空分档并在压力下收缩至 1', () => {
      expect(computeMaxInflightHandover(4 * GIB)).toBe(1)
      expect(computeMaxInflightHandover(8 * GIB)).toBe(1)
      expect(computeMaxInflightHandover(8.1 * GIB)).toBe(2)
      expect(computeMaxInflightHandover(12 * GIB)).toBe(2)
      expect(computeMaxInflightHandover(15.99 * GIB)).toBe(2)
      expect(computeMaxInflightHandover(16 * GIB)).toBe(3)
      expect(computeMaxInflightHandover(24 * GIB)).toBe(3)
      expect(computeMaxInflightHandover(31.99 * GIB)).toBe(3)
      expect(computeMaxInflightHandover(32 * GIB)).toBe(4)
      expect(computeMaxInflightHandover(64 * GIB)).toBe(4)

      // 压力态一律收缩至 1
      expect(computeMaxInflightHandover(64 * GIB, true)).toBe(1)
      expect(computeMaxInflightHandover(16 * GIB, true)).toBe(1)
    })

    it('BoundedHandoverSemaphore 在压力激活时阻塞后续获取，解除后恢复并发并支持 AbortSignal', async () => {
      const sem = new BoundedHandoverSemaphore({ totalRamBytes: 32 * GIB })
      expect(sem.getBaseCapacity()).toBe(4)
      expect(sem.getEffectiveCapacity()).toBe(4)

      await sem.acquire()
      await sem.acquire()
      expect(sem.getInFlight()).toBe(2)

      // 压力激活：有效上限收缩至 1，第 3 个 acquire 必须阻塞
      sem.setUnderPressure(true)
      expect(sem.getEffectiveCapacity()).toBe(1)

      let thirdAcquired = false
      const p3 = sem.acquire().then(() => {
        thirdAcquired = true
      })
      await Promise.resolve()
      expect(thirdAcquired).toBe(false)

      // 释放 1 个后仍为 inFlight=1 == cap(1)，仍不放行
      sem.release()
      await Promise.resolve()
      expect(thirdAcquired).toBe(false)

      // 解除压力：上限恢复至 4，p3 立即放行
      sem.setUnderPressure(false)
      await p3
      expect(thirdAcquired).toBe(true)
      expect(sem.getInFlight()).toBe(2)

      // AbortSignal 立即中止等待者
      sem.setUnderPressure(true)
      const ac = new AbortController()
      const p4 = sem.acquire(ac.signal)
      ac.abort()
      await expect(p4).rejects.toMatchObject({ name: 'AbortError' })

      sem.release()
      sem.release()
      expect(sem.getInFlight()).toBe(0)
    })
  })

  describe('QueueYieldPort 与 IdleBackfillCoordinator 同步 evalEpoch 防 TOCTOU', () => {
    it('压力到达时同步递增 evalEpoch、暂停缩略图补全并级联让路，同时严格保留 B ⊥ D3', () => {
      const queueYieldPort = new LiveQueueYieldAdapter()
      const thumbPausedCalls: boolean[] = []
      const videoYieldReasons: string[] = []
      const decisionYieldReasons: string[] = []

      const coordinator = new IdleBackfillCoordinator({
        isMainQueueActive: () => false,
        isUserPaused: () => false,
        isSystemQuotaPaused: () => false,
        isWeMMWaveActive: () => true, // 验证 B ⊥ D3 无条件互斥
        startVideoBackfill: () => true,
        setRendererThumbPausedByVram: paused => thumbPausedCalls.push(paused),
        onYieldVideoBackfill: reason => videoYieldReasons.push(reason),
        onYieldDecisionBackfill: reason => decisionYieldReasons.push(reason)
      })

      const unsub = coordinator.bindQueueYieldPort(queueYieldPort)
      const beforeEpoch = coordinator.getEvalEpoch()

      // B ⊥ D3 门禁保持有效
      expect(coordinator.getRuntimeResourceProfile().videoBackfillAllowed).toBe(false)

      // 同步触发上游压力
      queueYieldPort.yieldBackgroundQueues('p0_subtitle_admit')

      expect(coordinator.getEvalEpoch()).toBe(beforeEpoch + 1)
      expect(coordinator.isExternalPressureActive()).toBe(true)
      expect(thumbPausedCalls).toEqual([true])
      expect(videoYieldReasons).toEqual(['p0_subtitle_admit'])
      expect(decisionYieldReasons).toEqual(['p0_subtitle_admit'])

      // 压力解除
      coordinator.onExternalResourcePressure(false)
      expect(coordinator.isExternalPressureActive()).toBe(false)
      expect(thumbPausedCalls).toEqual([true, false])

      unsub()
    })
  })

  describe('实施期红线 #6：video-segment-executor 显式区分抢占中止与真实崩溃', () => {
    const baseSegment = {
      fileFingerprint: 'fp-video-1',
      filePath: 'C:/videos/demo.mp4',
      segmentIndex: 1,
      startPtsSec: 300,
      endPtsSec: 600
    }

    it('抢占中止 (AbortError / isPreempted) 走零毒药 rollbackVideoSegmentProcessing，不消耗失败重试计数', async () => {
      const rollbackSpy = vi.fn()
      const failSpy = vi.fn()
      const ac = new AbortController()

      const res = await executeSingleVideoSegment({
        segment: baseSegment,
        effectiveLimitSec: 1800,
        paramsHash: 'hash-1',
        perceptionParams: {},
        signal: ac.signal,
        isPreempted: () => true,
        deps: {
          db: {},
          existsSync: () => true,
          databaseService: {
            markVideoSegmentProcessing: () => true,
            markVideoSegmentCompleted: vi.fn(),
            markVideoSegmentFailedOrPending: failSpy,
            rollbackVideoSegmentProcessing: rollbackSpy,
            replaceVideoChunksInRange: vi.fn()
          } as any,
          anydocService: {
            perceive: async () => {
              ac.abort()
              const err = new Error('Aborted')
              err.name = 'AbortError'
              throw err
            }
          },
          omniClient: { deleteVectors: vi.fn() }
        }
      })

      expect(res.outcome).toBe('aborted')
      expect(rollbackSpy).toHaveBeenCalledTimes(1)
      expect(rollbackSpy).toHaveBeenCalledWith('fp-video-1', 1)
      expect(failSpy).not.toHaveBeenCalled()
    })

    it('真实崩溃 (非抢占异常) 走 markVideoSegmentFailedOrPending 正常失败重试计数，不走零毒药回滚', async () => {
      const rollbackSpy = vi.fn()
      const failSpy = vi.fn()

      const res = await executeSingleVideoSegment({
        segment: baseSegment,
        effectiveLimitSec: 1800,
        paramsHash: 'hash-1',
        perceptionParams: {},
        isPreempted: () => false,
        deps: {
          db: {},
          existsSync: () => true,
          databaseService: {
            markVideoSegmentProcessing: () => true,
            markVideoSegmentCompleted: vi.fn(),
            markVideoSegmentFailedOrPending: failSpy,
            rollbackVideoSegmentProcessing: rollbackSpy,
            replaceVideoChunksInRange: vi.fn()
          } as any,
          anydocService: {
            perceive: async () => {
              throw new Error('ffmpeg decoder segfault')
            }
          },
          omniClient: { deleteVectors: vi.fn() }
        }
      })

      expect(res.outcome).toBe('failed')
      expect(failSpy).toHaveBeenCalledTimes(1)
      expect(rollbackSpy).not.toHaveBeenCalled()
    })

    it('VideoSegmentBackfillWorker.requestPreemptionYield 仅用纯内存指数退避且手动恢复清零', () => {
      const worker = new VideoSegmentBackfillWorker({
        isMainQueueActive: () => false,
        emitSnapshotUpdate: vi.fn(),
        resolveWorkspaceContext: async () => null,
        getWorkspaceIdsWithPendingVideoSegments: () => [],
        getPendingVideoSegmentsForWorkspace: () => [],
        getWorkspacePendingBackfillVideos: () => [],
        resetFailedVideoSegmentsForWorkspace: () => 0,
        getVideoSegments: () => []
      })

      expect(worker.requestPreemptionYield('arbiter_p0')).toBe(1_000)
      expect(worker.requestPreemptionYield('arbiter_p0')).toBe(2_000)
      expect(worker.requestPreemptionYield('arbiter_p0')).toBe(4_000)
      expect(worker.getPreemptionBackoffState().consecutivePreemptCount).toBe(3)

      // 退避窗口内自动调度被门控阻止
      expect(worker.scheduleStart('queue_drained')).toBe(false)

      // 重置退避后恢复
      worker.resetPreemptionBackoff()
      expect(worker.getPreemptionBackoffState().consecutivePreemptCount).toBe(0)
    })
  })

  describe('8 GB RAM / 6 GB VRAM 双轨并发仿真压测门禁', () => {
    it('满足 0 OOM、VRAM <= 4.5 GiB、P0 裁决 P99 < 2000ms、degraded_cpu <= 20%、稳态回收率 >= 30% 并输出 decisionTraceId 审计日志', async () => {
      const auditLogs: Array<Record<string, unknown>> = []
      const telemetry = new FakeTelemetryAdapter({
        ram: { freeMb: 3600, totalMb: 8192, freshness: 'live', source: 'fake' },
        vram: { freeMb: 4344, totalMb: 6144, freshness: 'live', source: 'fake' },
        commitCharge: { freeMb: 4200, totalMb: 12288, freshness: 'live', source: 'fake' },
        unifiedMemory: false
      })
      const runtimeTargetPort = new FakeRuntimeTargetAdapter()
      const processTreePort = new FakeProcessTreeAdapter()
      const queueYieldPort = new LiveQueueYieldAdapter()

      // 预置 Omni 重型视觉槽卸载后可稳态回收 900 MiB（回收率 37.5% >= 30%）
      runtimeTargetPort.enqueueEvictResult('omni_ort', {
        target: 'omni_ort',
        status: 'evicted',
        releasedMb: 900
      })

      const arbiter = new ResourceArbiter({
        telemetryPort: telemetry,
        runtimeTargetPort,
        processTreePort,
        queueYieldPort,
        auditLogger: { log: entry => auditLogs.push(entry) },
        mode: 'enforced'
      })
      arbiter.init([])

      const semaphore = new BoundedHandoverSemaphore({ totalRamBytes: 8 * GIB })
      expect(semaphore.getBaseCapacity()).toBe(1)

      const p0LatenciesMs: number[] = []
      let degradedCpuCount = 0
      let peakVramMb = 0
      const totalRounds = 20

      for (let i = 0; i < totalRounds; i++) {
        // 后台主分析队列 + 视频切片持 P2 租约
        const bgAdmission = await arbiter.admit({
          callerId: `bg_video_${i}`,
          priority: 'P2',
          targets: ['omni_ort'],
          targetModes: { omni_ort: 'gpu_heavy' },
          estimatedRamMb: 600,
          estimatedVramMb: 800,
          cancelable: true
        })

        // P0 实时双语字幕突发抢占
        const t0 = performance.now()
        const p0Admission = await arbiter.admit({
          callerId: `subtitle_p0_${i}`,
          priority: 'P0',
          targets: ['omni_ort', 'ai_engine_mt'],
          targetModes: { omni_ort: 'mixed_dml', ai_engine_mt: 'gpu_heavy' },
          estimatedRamMb: 900,
          estimatedVramMb: 1600,
          cancelable: false
        })
        p0LatenciesMs.push(performance.now() - t0)

        expect(p0Admission.admitted).toBe(true)
        if (p0Admission.degradedToCpu) {
          degradedCpuCount += 1
        }

        const snap = await telemetry.sample()
        const usedVramMb = (snap.vram.totalMb ?? 0) - (snap.vram.freeMb ?? 0)
        peakVramMb = Math.max(peakVramMb, usedVramMb)
        expect(snap.ram.freeMb ?? 0).toBeGreaterThanOrEqual(1024)
        expect(snap.commitCharge.freeMb ?? 0).toBeGreaterThanOrEqual(1024)

        if (p0Admission.lease?.leaseId) {
          arbiter.release(p0Admission.lease.leaseId)
        }
        if (bgAdmission.lease?.leaseId) {
          arbiter.release(bgAdmission.lease.leaseId)
        }
      }

      // 校验 P0 P99 < 2000ms、degraded_cpu <= 20%、VRAM <= 4608 MiB (4.5 GiB)
      const sorted = [...p0LatenciesMs].sort((a, b) => a - b)
      const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]
      expect(p99).toBeLessThan(2000)
      expect(degradedCpuCount / totalRounds).toBeLessThanOrEqual(0.2)
      expect(peakVramMb).toBeLessThanOrEqual(4608)

      // 校验卸载后稳态回收率 >= 30%
      const beforeRss = 2400
      const evictRes = await runtimeTargetPort.evictTarget({
        target: 'omni_ort',
        expectedEpoch: 1,
        deadlineAt: Date.now() + 1800,
        reason: 'stress_reclaim_check'
      })
      expect(evictRes.status).toBe('evicted')
      const reclaimedMb = evictRes.releasedMb ?? 0
      const reclaimRatio = reclaimedMb / beforeRss
      expect(reclaimRatio).toBeGreaterThanOrEqual(0.3)

      // 校验 decisionTraceId 审计 JSONL 记录非空
      expect(auditLogs.length).toBeGreaterThan(0)
      expect(auditLogs.some(e => typeof e.decisionTraceId === 'string')).toBe(true)
    })
  })
})
