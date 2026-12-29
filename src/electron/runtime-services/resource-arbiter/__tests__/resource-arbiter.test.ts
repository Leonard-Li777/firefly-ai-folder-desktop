/**
 * Deep Module 1: ResourceArbiter 4-Port Fake 接缝与关键故障注入 8 件套单测
 * 覆盖 Spec v1.8 §4.1 & Ticket 02 全部验收场景
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  computeExclusiveSlotKeys,
  FakeProcessTreeAdapter,
  FakeQueueYieldAdapter,
  FakeRuntimeTargetAdapter,
  FakeTelemetryAdapter,
  INPROC_BURST_PROBE_COOLDOWN_MS,
  isZeroPoisonArbiterError,
  LiveProcessTreeAdapter,
  normalizeVaultSlotId,
  OmniVaultHttpAdapter,
  registerPluginPreemptHandler,
  ResourceArbiter,
  resolveTargetResourceDemand,
  VAULT_SLOT_ALIAS_TO_RUNTIME_ID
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

  it('9. UMA / 混合双卡四防单测与账本单桶不变量（Σ per-target == bucket total）', async () => {
    const { arbiter, telemetry } = createHarness()

    // ① 纯 UMA 跳过独立 VRAM 门（即使 vram.freeMb = 64MB 且 ram 充裕）
    telemetry.setSnapshot({
      ram: { freeMb: 8192, totalMb: 16384, freshness: 'live' },
      vram: { freeMb: 64, totalMb: 128, freshness: 'live' },
      unifiedMemory: true
    })
    const umaRes = await arbiter.admit({
      callerId: 'uma-llm',
      priority: 'P2',
      targets: ['ai_engine_llm'],
      targetDemands: { ai_engine_llm: { ramMb: 512, vramMb: 2048 } }
    })
    expect(umaRes.admitted).toBe(true)
    if (umaRes.admitted) {
      const snap = arbiter.snapshot()
      const view = snap.activeLeases.find(l => l.leaseId === umaRes.lease.leaseId)!
      expect(view.reservedRamMb).toBe(2560)
      expect(view.reservedVramMb).toBe(0)
      expect(arbiter.assertLedgerBucketInvariants()).toEqual({
        ramTotalMb: 2560,
        dgpuVramTotalMb: 0
      })
      await umaRes.lease.release()
    }

    // ② 纯 CPU 与混合租约 CPU 目标 reservedVramMb === 0
    telemetry.setSnapshot({
      ram: { freeMb: 8192, totalMb: 16384, freshness: 'live' },
      vram: { freeMb: 6000, totalMb: 8192, freshness: 'live' },
      unifiedMemory: false
    })
    const cpuOnlyRes = await arbiter.admit({
      callerId: 'mixed-cpu-gpu',
      priority: 'P1',
      targets: ['omni_ort', 'ai_engine_mt'],
      targetModes: { omni_ort: 'cpu_ram', ai_engine_mt: 'gpu_heavy' },
      targetDemands: {
        omni_ort: { ramMb: 300, vramMb: 256, mode: 'cpu_ram' },
        ai_engine_mt: { ramMb: 400, vramMb: 1000, mode: 'gpu_heavy' }
      }
    })
    expect(cpuOnlyRes.admitted).toBe(true)
    if (cpuOnlyRes.admitted) {
      const snap = arbiter.snapshot()
      const view = snap.activeLeases.find(l => l.leaseId === cpuOnlyRes.lease.leaseId)!
      expect(view.reservedRamMb).toBe(700)
      expect(view.reservedVramMb).toBe(1000)
      expect(arbiter.assertLedgerBucketInvariants()).toEqual({
        ramTotalMb: 700,
        dgpuVramTotalMb: 1000
      })
      await cpuOnlyRes.lease.release()
    }

    // ③ 128MB 核显 UMA 架构 vramUnderPressure === false
    const pressureEval = arbiter.getScheduler().evaluatePressure({
      sampleSeq: 99,
      sampledAt: Date.now(),
      ram: { freeMb: 8192, totalMb: 16384, freshness: 'live' },
      vram: { freeMb: 64, totalMb: 128, freshness: 'live' },
      commitCharge: { freeMb: 12000, totalMb: 24000, freshness: 'live' },
      unifiedMemory: true
    })
    expect(pressureEval.vramUnderPressure).toBe(false)
    expect(pressureEval.underPressure).toBe(false)

    // ④ 混合双卡本（unifiedMemory: false）：分别验证 iGPU UMA / dGPU / CPU / 未知 LUID
    const hybridTelemetry = {
      sampleSeq: 100,
      sampledAt: Date.now(),
      ram: { freeMb: 8192, totalMb: 16384, freshness: 'live' as const },
      vram: { freeMb: 1500, totalMb: 6144, freshness: 'live' as const },
      commitCharge: { freeMb: 10000, totalMb: 24000, freshness: 'live' as const },
      unifiedMemory: false,
      hostSystem: {
        platform: 'windows',
        totalRamMb: 16384,
        availableRamMb: 8192,
        commitLimitMb: 24000,
        commitUsedMb: 14000,
        commitFreeMb: 10000,
        globalUnifiedMemory: false,
        perAdapterVram: [
          {
            adapterIndex: 0,
            name: 'Intel Iris Xe',
            luid: '0x00000000_0x00010001',
            dedicatedTotalMb: 128,
            dedicatedUsedMb: null,
            sharedSystemMb: 8192,
            umaStatus: 'confirmed_uma' as const,
            isDiscrete: false
          },
          {
            adapterIndex: 1,
            name: 'NVIDIA RTX 4060',
            luid: '0x00000000_0x00020002',
            dedicatedTotalMb: 8192,
            dedicatedUsedMb: 6692,
            sharedSystemMb: 8192,
            umaStatus: 'confirmed_discrete' as const,
            isDiscrete: true
          }
        ]
      }
    }
    telemetry.setSnapshot(hybridTelemetry)

    // 4a. iGPU UMA 目标扣减 RAM/Commit，不触发独立 VRAM 假阳（要求 2000MB VRAM，但 dGPU 仅剩 1500MB）
    const igpuRes = await arbiter.admit({
      callerId: 'hybrid-igpu',
      priority: 'P2',
      targets: ['omni_ort'],
      targetDemands: {
        omni_ort: { ramMb: 300, vramMb: 2000, adapterLuid: '0x00000000_0x00010001' }
      }
    })
    expect(igpuRes.admitted).toBe(true)
    if (igpuRes.admitted) {
      expect(arbiter.assertLedgerBucketInvariants()).toEqual({
        ramTotalMb: 2300,
        dgpuVramTotalMb: 0
      })
      await igpuRes.lease.release()
    }

    // 4b. dGPU 目标独立 VRAM 水位生效（需 1500 + 512 floor > 1500 -> insufficient_vram）
    const dgpuRes = await arbiter.admit({
      callerId: 'hybrid-dgpu',
      priority: 'P2',
      targets: ['ai_engine_llm'],
      targetDemands: {
        ai_engine_llm: { ramMb: 400, vramMb: 1500, adapterLuid: '0x00000000_0x00020002' }
      }
    })
    expect(dgpuRes.admitted).toBe(false)
    if (!dgpuRes.admitted) expect(dgpuRes.reason).toBe('insufficient_vram')

    // 4c. 未知 LUID 走 fail-closed 双保险不误判 UMA
    const unknownLuidDemand = resolveTargetResourceDemand({
      request: {
        priority: 'P2',
        targetDemands: {
          omni_ort: { ramMb: 300, vramMb: 600, adapterLuid: '0xdeadbeef_0x00009999' }
        }
      },
      target: 'omni_ort',
      telemetry: hybridTelemetry
    })
    expect(unknownLuidDemand.umaStatus).toBe('unknown')
    expect(unknownLuidDemand.vramDomainBucket).toBe('dgpu_vram')
    expect(unknownLuidDemand.ramMb).toBe(900)
    expect(unknownLuidDemand.vramMb).toBe(600)
  })

  it('10. 结构化 404 / 裸 404 / 实例变更复位三态 + normalizeVaultSlotId 全量覆盖 + enforced 非 UMA 未知态零误杀', async () => {
    // normalizeVaultSlotId 覆盖全量 Spec §3.2 别名
    for (const [alias, canonical] of Object.entries(VAULT_SLOT_ALIAS_TO_RUNTIME_ID)) {
      expect(normalizeVaultSlotId(alias)).toBe(canonical)
      expect(normalizeVaultSlotId(canonical)).toBe(canonical)
    }

    // 结构化 404（含匹配 slot_id + status='not_found'）映射 already_absent 且不熔断
    let instanceId = 'omni-inst-1'
    let mode: 'structured_404' | 'bare_404' | 'ok' = 'structured_404'
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      const headers = new Headers({ 'x-omni-instance-id': instanceId })
      if (url.endsWith('/v1/runtime/memory')) {
        return {
          status: 200,
          ok: true,
          headers,
          json: async () => ({ process_rss_bytes: 128 * 1024 * 1024, slots: [] })
        }
      }
      if (mode === 'structured_404') {
        return {
          status: 404,
          ok: false,
          headers,
          json: async () => ({ slot_id: 'vision_nsfw', status: 'not_found' })
        }
      }
      if (mode === 'bare_404') {
        return {
          status: 404,
          ok: false,
          headers,
          json: async () => {
            throw new Error('plain text 404')
          }
        }
      }
      return {
        status: 200,
        ok: true,
        headers,
        json: async () => ({ status: 'evicted', released_bytes: 64 * 1024 * 1024 })
      }
    })
    const adapter = new OmniVaultHttpAdapter({
      getBaseUrl: () => 'http://127.0.0.1:38200',
      fetchFn: mockFetch as any
    })

    const r1 = await adapter.evictSlotDirect({
      slotId: 'vision.nsfw',
      expectedEpoch: 1,
      deadlineAt: Date.now() + 1000,
      reason: 'test'
    })
    expect(r1.status).toBe('already_absent')
    expect(adapter.isEvictApiUnsupported()).toBe(false)

    // 裸 404 熔断 evictApiUnsupported，且同实例 GET /v1/runtime/memory 200 绝不复位
    mode = 'bare_404'
    const r2 = await adapter.evictSlotDirect({
      slotId: 'vision_nsfw',
      expectedEpoch: 1,
      deadlineAt: Date.now() + 1000,
      reason: 'test'
    })
    expect(r2.status).toBe('unsupported')
    expect(adapter.isEvictApiUnsupported()).toBe(true)

    await adapter.probeTargetMemoryMb('omni_ort')
    expect(adapter.isEvictApiUnsupported()).toBe(true)

    // 新实例 X-Omni-Instance-Id 变更后复位熔断并成功驱逐
    instanceId = 'omni-inst-2'
    mode = 'ok'
    await adapter.probeTargetMemoryMb('omni_ort')
    expect(adapter.isEvictApiUnsupported()).toBe(false)
    const r3 = await adapter.evictSlotDirect({
      slotId: 'vision_nsfw',
      expectedEpoch: 1,
      deadlineAt: Date.now() + 1000,
      reason: 'test'
    })
    expect(r3.status).toBe('evicted')
    expect(r3.releasedMb).toBe(64)

    // enforced 模式下非 UMA 独显 VRAM unknown 走静态保守预算，零 telemetry_unknown_blocked 误杀
    const { arbiter, telemetry } = createHarness({ shadowMode: false })
    telemetry.setSnapshot({
      ram: { freeMb: 8192, totalMb: 16384, freshness: 'live' },
      vram: { freeMb: null, totalMb: null, freshness: 'unknown' },
      unifiedMemory: false
    })
    const enforcedRes = await arbiter.admit({
      callerId: 'enforced-unknown-vram',
      priority: 'P2',
      targets: ['omni_ort'],
      targetDemands: { omni_ort: { ramMb: 320, vramMb: 512 } }
    })
    expect(enforcedRes.admitted).toBe(true)
    if (enforcedRes.admitted) await enforcedRes.lease.release()
  })

  it('11. LiveProcessTreeAdapter 通过依赖反转调度插件抢占且 live-adapters 零反向静态依赖 plugin-process-manager', async () => {
    const liveAdaptersSrc = fs.readFileSync(
      path.resolve(__dirname, '../adapters/live-adapters.ts'),
      'utf8'
    )
    expect(liveAdaptersSrc).not.toMatch(/from\s+['"][^'"]*plugin-process-manager['"]/)

    const calls: Array<{ pluginId: string; reason: string }> = []
    registerPluginPreemptHandler(async (pluginId, reason) => {
      calls.push({ pluginId, reason })
      return 'killed'
    })
    try {
      const adapter = new LiveProcessTreeAdapter()
      const res = await adapter.terminateTargetTree('plugin:demo-plugin', Date.now() + 1000)
      expect(res).toBe('killed')
      expect(calls).toEqual([{ pluginId: 'demo-plugin', reason: 'arbiter_preempted' }])
    } finally {
      registerPluginPreemptHandler(null)
    }
  })

  it('Test 12: OmniVaultHttpAdapter 兼容 Rust HostSystemMemorySnapshot 线缆字段 (ram_total_mb / ram_available_mb / commit_total_mb / unified_memory)', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'x-omni-instance-id': 'inst-rust-wire' }),
      json: async () => ({
        process_rss_bytes: 1_500_000_000,
        host_system: {
          ram_total_mb: 32610,
          ram_available_mb: 6416,
          commit_total_mb: 69473,
          commit_free_mb: 18074,
          unified_memory: false,
          per_adapter_vram: [
            {
              luid: 'luid_0x00000000_0x00012345',
              name: 'NVIDIA GeForce RTX 3060',
              uma_status: 'confirmed_discrete',
              dedicated_total_mb: 12113,
              dedicated_used_mb: 4200,
              shared_total_mb: 16305,
              source: 'dxgi_pdh'
            }
          ]
        }
      })
    }) as unknown as typeof fetch

    const adapter = new OmniVaultHttpAdapter({
      getBaseUrl: () => 'http://127.0.0.1:38200',
      fetchFn: mockFetch
    })
    const host = await adapter.probeHostSystemTelemetry()
    expect(host).not.toBeNull()
    expect(host?.totalRamMb).toBe(32610)
    expect(host?.availableRamMb).toBe(6416)
    expect(host?.commitLimitMb).toBe(69473)
    expect(host?.commitFreeMb).toBe(18074)
    expect(host?.commitUsedMb).toBe(69473 - 18074)
    expect(host?.globalUnifiedMemory).toBe(false)
    expect(host?.perAdapterVram).toHaveLength(1)
    expect(host?.perAdapterVram[0]?.adapterIndex).toBe(0)
    expect(host?.perAdapterVram[0]?.isDiscrete).toBe(true)
    expect(host?.perAdapterVram[0]?.sharedSystemMb).toBe(16305)
  })

  it('Test 13: P1 请求因 insufficient_ram 受阻且无低优租约时自动回收空闲驻留目标，仍不足则在审计日志附带诊断指标', async () => {
    const { arbiter, telemetry, runtime, auditLogs } = createHarness()
    telemetry.setSnapshot({
      ram: { freeMb: 8000, totalMb: 32610, freshness: 'live' },
      vram: { freeMb: 8000, totalMb: 12113, freshness: 'live' },
      unifiedMemory: false
    })

    // 1. 先让 omni_ort 进入空闲驻留（ready 且无活跃租约）
    const initLease = await arbiter.admit({
      callerId: 'omni_warmup',
      priority: 'P2',
      targets: ['omni_ort']
    })
    expect(initLease.admitted).toBe(true)
    if (initLease.admitted) {
      initLease.lease.markReady('omni_ort', 1500)
      await initLease.lease.release()
    }

    // 2. 此时 RAM 紧张（1200MB < 512 + 1024），模拟回收 omni_ort 后释放 1500MB RAM
    telemetry.setSnapshot({
      ram: { freeMb: 1200, totalMb: 32610, freshness: 'live' },
      vram: { freeMb: 8000, totalMb: 12113, freshness: 'live' },
      unifiedMemory: false
    })
    const origEvict = runtime.evictTarget.bind(runtime)
    runtime.evictTarget = async params => {
      const res = await origEvict(params)
      if (params.target === 'omni_ort' && res.status === 'evicted') {
        telemetry.setSnapshot({
          ram: { freeMb: 2700, totalMb: 32610, freshness: 'live' },
          vram: { freeMb: 8000, totalMb: 12113, freshness: 'live' },
          unifiedMemory: false
        })
      }
      return res
    }

    const wemmAdmit = await arbiter.admit({
      callerId: 'wemm_gpu:test-job',
      priority: 'P1',
      targets: ['ai_engine_wemm'],
      targetModes: { ai_engine_wemm: 'gpu_heavy' },
      targetDemands: { ai_engine_wemm: { ramMb: 512, vramMb: 2560 } },
      executionProvider: 'cuda'
    })
    expect(wemmAdmit.admitted).toBe(true)
    if (wemmAdmit.admitted) {
      expect(wemmAdmit.evictedTargets).toContain('omni_ort')
      await wemmAdmit.lease.release()
    }

    // 3. 若回收后仍不足，admit_rejected 审计日志必须包含 freeRamMb / pendingRamMb / ramFloorMb
    telemetry.setSnapshot({
      ram: { freeMb: 900, totalMb: 32610, freshness: 'live' },
      vram: { freeMb: 8000, totalMb: 12113, freshness: 'live' },
      unifiedMemory: false
    })
    const rejected = await arbiter.admit({
      callerId: 'wemm_gpu:test-job-reject',
      priority: 'P1',
      targets: ['ai_engine_wemm'],
      targetDemands: { ai_engine_wemm: { ramMb: 512, vramMb: 2560 } },
      executionProvider: 'cuda'
    })
    expect(rejected.admitted).toBe(false)
    if (!rejected.admitted) {
      expect(rejected.reason).toBe('insufficient_ram')
    }
    const rejectLog = auditLogs.find(
      entry => entry.event === 'admit_rejected' && entry.callerId === 'wemm_gpu:test-job-reject'
    )
    expect(rejectLog).toBeDefined()
    expect(rejectLog?.freeRamMb).toBe(900)
    expect(rejectLog?.pendingRamMb).toBe(0)
    expect(rejectLog?.ramFloorMb).toBe(1024)
  })
})
