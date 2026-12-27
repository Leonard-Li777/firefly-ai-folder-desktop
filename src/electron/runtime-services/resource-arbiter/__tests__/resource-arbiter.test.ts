/**
 * Deep Module 1: ResourceArbiter 4-Port Fake 接缝与关键故障注入 8 件套单测
 * 覆盖 Spec v1.8 §4.1 & Ticket 02 全部验收场景
 */

import { describe, expect, it, vi } from 'vitest'
import {
  computeExclusiveSlotKeys,
  FakeProcessTreeAdapter,
  FakeQueueYieldAdapter,
  FakeRuntimeTargetAdapter,
  FakeTelemetryAdapter,
  INPROC_BURST_PROBE_COOLDOWN_MS,
  isZeroPoisonArbiterError,
  OmniVaultHttpAdapter,
  ResourceArbiter
} from '../index'

function createHarness(opts?: { shadowMode?: boolean; now?: () => number }) {
  const telemetry = new FakeTelemetryAdapter()
  const runtime = new FakeRuntimeTargetAdapter()
  const processTree = new FakeProcessTreeAdapter()
  const queueYield = new FakeQueueYieldAdapter()
  const auditLogs: Array<Record<string, unknown>> = []
  const arbiter = new ResourceArbiter({
    telemetryPort: telemetry,
    runtimeTargetPort: runtime,
    processTreePort: processTree,
    queueYieldPort: queueYield,
    auditLogger: { log: entry => auditLogs.push(entry) },
    shadowMode: opts?.shadowMode ?? false,
    now: opts?.now
  })
  arbiter.init([{ key: 'omni_ort:clip_zh', ramMb: 600, vramMb: 400 }])
  return { arbiter, telemetry, runtime, processTree, queueYield, auditLogs }
}

describe('Deep Module 1: ResourceArbiter 关键故障注入 8 件套', () => {
  it('1. 分维四态遥测：commitCharge unsupported 显式降级不误判 0；RAM/VRAM unknown 阻断 P2/P3 但放行 P0', async () => {
    const { arbiter, telemetry } = createHarness()

    // commitCharge = unsupported 时，RAM/VRAM 充足应正常放行
    telemetry.setSnapshot({
      commitCharge: { freeMb: null, totalMb: null, freshness: 'unsupported', source: 'none' }
    })
    const okRes = await arbiter.admit({
      callerId: 'p2-task',
      priority: 'P2',
      targets: ['omni_ort']
    })
    expect(okRes.admitted).toBe(true)
    if (okRes.admitted) await okRes.lease.release()

    // RAM = unknown 时，P2 阻断但 P0 允许放行
    telemetry.setSnapshot({
      ram: { freeMb: null, totalMb: 16384, freshness: 'unknown', source: 'probe_err' }
    })
    const p2Blocked = await arbiter.admit({
      callerId: 'p2-unknown',
      priority: 'P2',
      targets: ['omni_ort']
    })
    expect(p2Blocked.admitted).toBe(false)
    if (!p2Blocked.admitted) expect(p2Blocked.reason).toBe('telemetry_unknown_blocked')

    const p0Allowed = await arbiter.admit({
      callerId: 'p0-subtitles',
      priority: 'P0',
      targets: ['omni_ort']
    })
    expect(p0Allowed.admitted).toBe(true)
    if (p0Allowed.admitted) await p0Allowed.lease.release()
  })

  it('2. skipped_busy 连续 3 次非超时驱逐触发目标隔离（target_quarantined）', async () => {
    const { arbiter, runtime } = createHarness()
    // 先让 omni_ort 进入 ready 驻留态再释放租约
    const initLease = await arbiter.admit({
      callerId: 'warmup',
      priority: 'P2',
      targets: ['omni_ort']
    })
    expect(initLease.admitted).toBe(true)
    if (initLease.admitted) {
      initLease.lease.markReady('omni_ort', 500)
      await initLease.lease.release()
    }

    runtime.setDefaultStatus('skipped_busy')
    const scheduler = arbiter.getScheduler()

    for (let i = 0; i < 3; i++) {
      const snap = arbiter.snapshot()
      const epoch = snap.residencies.find(r => r.target === 'omni_ort')!.targetEpoch
      const r = await scheduler.tryHibernate({
        target: 'omni_ort',
        expectedEpoch: epoch,
        deadlineAt: Date.now() + 2000,
        reason: 'pressure'
      })
      expect(r.ok).toBe(false)
      expect(r.status).toBe('skipped_busy')
    }

    // 第 3 次 skipped_busy 后，新准入应被隔离拒绝
    const blocked = await arbiter.admit({
      callerId: 'new-caller',
      priority: 'P2',
      targets: ['omni_ort']
    })
    expect(blocked.admitted).toBe(false)
    if (!blocked.admitted) expect(blocked.reason).toBe('target_quarantined')
  })

  it('3. 采样纪元围栏防双花 & Chrome 外部噪音：仅在 ready 后的新 sampleSeq 才核销预留', async () => {
    const { arbiter, telemetry } = createHarness()
    // 设置剩余 RAM 为 3000MB（扣除 1024MB 安全底线，可用 1976MB）
    telemetry.setSnapshot({
      ram: { freeMb: 3000, totalMb: 16384, freshness: 'live' },
      vram: { freeMb: 8192, totalMb: 12288, freshness: 'live' },
      commitCharge: { freeMb: 8192, totalMb: 16384, freshness: 'live' }
    })

    // 任务 A 申请 1500MB RAM
    const leaseA = await arbiter.admit({
      callerId: 'task-a',
      priority: 'P1',
      targets: ['omni_ort'],
      targetDemands: { omni_ort: { ramMb: 1500, vramMb: 0 } }
    })
    expect(leaseA.admitted).toBe(true)

    // 同一 sampleSeq 内尚未 ready：任务 B 再申请 1000MB 应因未核销预留被拒（防双花）
    const leaseB = await arbiter.admit({
      callerId: 'task-b',
      priority: 'P2',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 1000, vramMb: 0 } }
    })
    expect(leaseB.admitted).toBe(false)
    if (!leaseB.admitted) expect(leaseB.reason).toBe('insufficient_ram')

    // 标记 A ready，但遥测未推进新样本（仍同 seq）时，预留仍不可核销
    if (leaseA.admitted) {
      leaseA.lease.markReady('omni_ort', 1500)
    }
    const leaseBStillBlocked = await arbiter.admit({
      callerId: 'task-b-same-seq',
      priority: 'P2',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 1000, vramMb: 0 } }
    })
    expect(leaseBStillBlocked.admitted).toBe(false)

    // 推进新遥测样本（反映 A 的真实占用后仍有 2500MB 可用），A 的预留被围栏核销，B 获准
    telemetry.setSnapshot({
      ram: { freeMb: 2500, totalMb: 16384, freshness: 'live' }
    })
    const leaseBGranted = await arbiter.admit({
      callerId: 'task-b-after-fence',
      priority: 'P2',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 1000, vramMb: 0 } }
    })
    expect(leaseBGranted.admitted).toBe(true)
    if (leaseBGranted.admitted) await leaseBGranted.lease.release()
    if (leaseA.admitted) await leaseA.lease.release()
  })

  it('4. CAS tryHibernate 跨表互锁：活跃租约与错配 epoch 拒绝驱逐，空闲匹配 epoch 推进代次', async () => {
    const { arbiter } = createHarness()
    const lease = await arbiter.admit({
      callerId: 'active-job',
      priority: 'P1',
      targets: ['ai_engine_llm']
    })
    expect(lease.admitted).toBe(true)
    if (!lease.admitted) return
    lease.lease.markReady('ai_engine_llm', 2000)

    const scheduler = arbiter.getScheduler()
    const epoch1 = arbiter
      .snapshot()
      .residencies.find(r => r.target === 'ai_engine_llm')!.targetEpoch

    // 存在活跃租约 -> CAS 拒绝
    const rejectedBusy = await scheduler.tryHibernate({
      target: 'ai_engine_llm',
      expectedEpoch: epoch1,
      deadlineAt: Date.now() + 2000,
      reason: 'idle'
    })
    expect(rejectedBusy.status).toBe('cas_rejected')

    // 释放租约后传错 epoch -> CAS 拒绝
    await lease.lease.release()
    const rejectedEpoch = await scheduler.tryHibernate({
      target: 'ai_engine_llm',
      expectedEpoch: epoch1 + 99,
      deadlineAt: Date.now() + 2000,
      reason: 'idle'
    })
    expect(rejectedEpoch.status).toBe('cas_rejected')

    // 正确 epoch -> 驱逐成功并推进 targetEpoch
    const evicted = await scheduler.tryHibernate({
      target: 'ai_engine_llm',
      expectedEpoch: epoch1,
      deadlineAt: Date.now() + 2000,
      reason: 'idle'
    })
    expect(evicted.ok).toBe(true)
    const epoch2 = arbiter
      .snapshot()
      .residencies.find(r => r.target === 'ai_engine_llm')!.targetEpoch
    expect(epoch2).toBe(epoch1 + 1)
  })

  it('5. inproc_ram_burst 零强杀 + 60s 半开探测窗口 + burst 期间 P0 快速响应', async () => {
    let fakeNow = 100_000
    const { arbiter, telemetry, processTree } = createHarness({ now: () => fakeNow })

    telemetry.setSnapshot({
      ram: { freeMb: 2048, totalMb: 8192, freshness: 'live' },
      commitCharge: { freeMb: 4096, totalMb: 12288, freshness: 'live' }
    })

    let burstPreempted = false
    const burstLease = await arbiter.admit({
      callerId: 'thumb-burst',
      priority: 'P3',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 900, vramMb: 0 } },
      onPreempt: async () => {
        burstPreempted = true
        if (burstLease.admitted) await burstLease.lease.release()
      }
    })
    expect(burstLease.admitted).toBe(true)

    // P0 抢占：RAM 仅剩 2048MB，P0 需 1800MB，应抢占 inproc_ram_burst 但严禁调用 ProcessTreePort
    const p0Res = await arbiter.admit({
      callerId: 'realtime-subtitle',
      priority: 'P0',
      targets: ['omni_ort'],
      targetDemands: { omni_ort: { ramMb: 1800, vramMb: 256 } }
    })
    expect(p0Res.admitted).toBe(true)
    expect(burstPreempted).toBe(true)
    expect(processTree.terminateCalls.length).toBe(0)
    if (p0Res.admitted) await p0Res.lease.release()

    // 冷却期内再次申请 inproc_ram_burst 应被拒绝
    const cooldownBlocked = await arbiter.admit({
      callerId: 'thumb-burst-2',
      priority: 'P3',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 256, vramMb: 0 } }
    })
    expect(cooldownBlocked.admitted).toBe(false)
    if (!cooldownBlocked.admitted) expect(cooldownBlocked.reason).toBe('inproc_burst_cooldown')

    // 推进 60s 后进入半开探测并放行
    fakeNow += INPROC_BURST_PROBE_COOLDOWN_MS + 10
    const halfOpen = await arbiter.admit({
      callerId: 'thumb-burst-probe',
      priority: 'P3',
      targets: ['inproc_ram_burst'],
      targetDemands: { inproc_ram_burst: { ramMb: 256, vramMb: 0 } }
    })
    expect(halfOpen.admitted).toBe(true)
    if (halfOpen.admitted) await halfOpen.lease.release()
  })

  it('6. P0×P0 冲突 + 复合准入 + <=8GiB gpu:heavy 单租户互斥', async () => {
    const { arbiter, telemetry } = createHarness()
    telemetry.setSnapshot({
      vram: { freeMb: 5000, totalMb: 6144, freshness: 'live' }
    })

    // 6GB GPU 下 ai_engine_llm 与 ai_engine_mt 均追加 gpu:heavy
    const llmSlots = computeExclusiveSlotKeys({
      targets: ['ai_engine_llm'],
      gpuTotalMb: 6144
    })
    const mtSlots = computeExclusiveSlotKeys({
      targets: ['ai_engine_mt'],
      gpuTotalMb: 6144
    })
    expect(llmSlots).toContain('gpu:heavy')
    expect(mtSlots).toContain('gpu:heavy')

    // 复合 P0 字幕租约（omni_ort + ai_engine_mt）
    const p0First = await arbiter.admit({
      callerId: 'subtitle-session-1',
      priority: 'P0',
      targets: ['omni_ort', 'ai_engine_mt'],
      targetModes: { omni_ort: 'cpu_ram', ai_engine_mt: 'gpu_heavy' },
      targetDemands: {
        omni_ort: { ramMb: 300, vramMb: 0 },
        ai_engine_mt: { ramMb: 300, vramMb: 1200 }
      }
    })
    expect(p0First.admitted).toBe(true)

    // 第二个 P0 试图抢占同一 gpu:heavy -> 返回 p0_conflict 且不复用 leaseId
    const p0Second = await arbiter.admit({
      callerId: 'p0-chat',
      priority: 'P0',
      targets: ['ai_engine_llm'],
      targetDemands: { ai_engine_llm: { ramMb: 400, vramMb: 1200 } }
    })
    expect(p0Second.admitted).toBe(false)
    if (!p0Second.admitted) expect(p0Second.reason).toBe('p0_conflict')

    if (p0First.admitted) await p0First.lease.release()
  })

  it('7. evalEpoch 同步推进防 TOCTOU + parentLeaseId 增量预留（子释放不终止父租约）+ leaseId 永不复用', async () => {
    const { arbiter, queueYield } = createHarness()
    const epochBefore = queueYield.getCurrentEvalEpoch()

    // 父租约占位排他槽
    const parentRes = arbiter.tryAdmitSync({
      callerId: 'channel_b',
      priority: 'P2',
      targets: ['ai_engine_llm'],
      targetDemands: { ai_engine_llm: { ramMb: 500, vramMb: 1000 } }
    })
    expect(parentRes.admitted).toBe(true)
    if (!parentRes.admitted) return

    // 子租约通过 parentLeaseId 嵌套申请同一目标，仅记增量预留且生成全新 leaseId
    const childRes = await arbiter.admit({
      callerId: 'channel_b_llm_call',
      priority: 'P2',
      targets: ['ai_engine_llm'],
      parentLeaseId: parentRes.lease.leaseId,
      targetDemands: { ai_engine_llm: { ramMb: 700, vramMb: 1200 } }
    })
    expect(childRes.admitted).toBe(true)
    if (!childRes.admitted) return
    expect(childRes.lease.leaseId).not.toBe(parentRes.lease.leaseId)

    // 增量预留检查：parent(500/1000) + child delta(200/200)
    const snap = arbiter.snapshot()
    const childView = snap.activeLeases.find(l => l.leaseId === childRes.lease.leaseId)!
    expect(childView.reservedRamMb).toBe(200)
    expect(childView.reservedVramMb).toBe(200)

    // 释放子租约绝不终止父租约
    await childRes.lease.release()
    expect(parentRes.lease.isReleased()).toBe(false)

    // P0 抢占触发 evalEpoch 同步推进
    const p0Res = await arbiter.admit({
      callerId: 'p0-urgent',
      priority: 'P0',
      targets: ['ai_engine_llm'],
      targetDemands: { ai_engine_llm: { ramMb: 400, vramMb: 1000 } }
    })
    expect(queueYield.getCurrentEvalEpoch()).toBeGreaterThan(epochBefore)
    if (p0Res.admitted) await p0Res.lease.release()
    await parentRes.lease.release()
  })

  it('8. 零毒药白名单 + OmniVaultHttpAdapter 404 降级 + Shadow Mode 审计旁路', async () => {
    expect(isZeroPoisonArbiterError(new Error('ENGINE_BUSY'))).toBe(true)
    expect(isZeroPoisonArbiterError({ code: 'ARBITER_PREEMPTED' })).toBe(true)
    expect(isZeroPoisonArbiterError(new Error('CORRUPT_FILE_HEADER'))).toBe(false)

    // OmniVaultHttpAdapter 404 降级：仅请求一次，后续直接返回 unsupported 不再打网络
    const mockFetch = vi.fn().mockResolvedValue({ status: 404, ok: false })
    const adapter = new OmniVaultHttpAdapter({
      getBaseUrl: () => 'http://127.0.0.1:38200',
      fetchFn: mockFetch as any
    })
    const probe1 = await adapter.probeTargetMemoryMb('omni_ort')
    const probe2 = await adapter.probeTargetMemoryMb('omni_ort')
    expect(probe1.supported).toBe(false)
    expect(probe2.supported).toBe(false)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    // Shadow Mode 旁路：资源不足仍放行但记录 shadowWouldReject
    const { arbiter, telemetry, auditLogs } = createHarness({ shadowMode: true })
    telemetry.setSnapshot({ ram: { freeMb: 100, totalMb: 8192, freshness: 'live' } })
    const shadowRes = await arbiter.admit({
      callerId: 'shadow-caller',
      priority: 'P2',
      targets: ['omni_ort'],
      targetDemands: { omni_ort: { ramMb: 500, vramMb: 0 } }
    })
    expect(shadowRes.admitted).toBe(true)
    if (shadowRes.admitted) {
      expect(shadowRes.shadowWouldReject).toBe('insufficient_ram')
      expect(shadowRes.lease.shadowBypassed).toBe(true)
      await shadowRes.lease.release()
    }
    expect(auditLogs.some(e => e.event === 'shadow_bypass_async')).toBe(true)
  })
})
