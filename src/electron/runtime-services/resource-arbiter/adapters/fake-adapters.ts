/**
 * Deep Module 1: 内存确定性 Fake Adapters（4 条接缝单测与 8 件套故障注入专用）
 */

import {
  ProcessTreePort,
  QueueYieldPort,
  ResourceTelemetrySnapshot,
  RuntimeTargetPort,
  TargetEvictResult,
  TargetId,
  TelemetryPort
} from '../types'

export class FakeTelemetryAdapter implements TelemetryPort {
  private snapshot: ResourceTelemetrySnapshot

  constructor(initial?: Partial<ResourceTelemetrySnapshot>) {
    this.snapshot = {
      sampleSeq: initial?.sampleSeq ?? 1,
      sampledAt: initial?.sampledAt ?? Date.now(),
      ram: initial?.ram ?? { freeMb: 8192, totalMb: 16384, freshness: 'live', source: 'fake' },
      vram: initial?.vram ?? { freeMb: 6144, totalMb: 12288, freshness: 'live', source: 'fake' },
      commitCharge: initial?.commitCharge ?? {
        freeMb: 10240,
        totalMb: 24576,
        freshness: 'live',
        source: 'fake'
      },
      unifiedMemory: initial?.unifiedMemory ?? false,
      perTargetResidentMb: initial?.perTargetResidentMb ?? {},
      perTargetResidency: initial?.perTargetResidency ?? {}
    }
  }

  setSnapshot(patch: Partial<ResourceTelemetrySnapshot>, bumpSeq = true): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      sampleSeq: bumpSeq
        ? this.snapshot.sampleSeq + 1
        : (patch.sampleSeq ?? this.snapshot.sampleSeq),
      sampledAt: patch.sampledAt ?? Date.now()
    }
  }

  sampleSync(): ResourceTelemetrySnapshot {
    return this.snapshot
  }

  async sample(): Promise<ResourceTelemetrySnapshot> {
    return this.snapshot
  }
}

export class FakeRuntimeTargetAdapter implements RuntimeTargetPort {
  public readonly evictCalls: Array<{
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
  }> = []

  private nextResults = new Map<TargetId, TargetEvictResult[]>()
  private defaultResult: TargetEvictResult['status'] = 'evicted'

  enqueueEvictResult(target: TargetId, result: TargetEvictResult): void {
    const q = this.nextResults.get(target) ?? []
    q.push(result)
    this.nextResults.set(target, q)
  }

  setDefaultStatus(status: TargetEvictResult['status']): void {
    this.defaultResult = status
  }

  async evictTarget(params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
  }): Promise<TargetEvictResult> {
    this.evictCalls.push(params)
    const q = this.nextResults.get(params.target)
    if (q && q.length > 0) {
      return q.shift()!
    }
    return {
      target: params.target,
      status: this.defaultResult,
      releasedMb: this.defaultResult === 'evicted' ? 512 : 0
    }
  }
}

export class FakeProcessTreeAdapter implements ProcessTreePort {
  public readonly terminateCalls: Array<{ target: TargetId; deadlineAt: number }> = []
  public nextOutcome: 'killed' | 'no_handle' | 'unknown' = 'killed'

  async terminateTargetTree(
    target: TargetId,
    deadlineAt: number
  ): Promise<'killed' | 'no_handle' | 'unknown'> {
    this.terminateCalls.push({ target, deadlineAt })
    return this.nextOutcome
  }
}

export class FakeQueueYieldAdapter implements QueueYieldPort {
  public evalEpoch = 1
  public readonly yieldReasons: string[] = []

  yieldBackgroundQueues(reason: string): number {
    this.evalEpoch += 1
    this.yieldReasons.push(reason)
    return this.evalEpoch
  }

  getCurrentEvalEpoch(): number {
    return this.evalEpoch
  }
}
