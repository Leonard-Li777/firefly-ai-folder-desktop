/**
 * 单机算力二方互斥租约薄语义 Facade (LocalInferenceLease, ADR-0086)
 *
 * 将原独立状态机收口至 Deep Module 1 ResourceArbiter：
 * - 队列 (owner = 'queue') -> P1；通道 B (owner = 'channel_b') -> P2；
 * - tryAcquireForChannelB 经由纯内存 ResourceArbiter.tryAdmitSync 落账排他槽并暴露 leaseId（供下游 parentLeaseId 嵌套）；
 * - acquireForQueue 具备首次 in-flight 等待 Promise 缓存，100% 保持 5s 有界等待、60s 乱序取消与并发重入契约。
 */

import { LogCategory, logger } from '@firefly/shared'
import { LeaseHandle, ResourceArbiter, resourceArbiter } from '../resource-arbiter'
import { ChannelBCancelRegistry } from './channel-b-cancel-registry'

export type InferenceLeaseOwner = 'queue' | 'channel_b'

export interface ActiveChannelBLease {
  signalId: string
  abortController: AbortController
  hardCancelable: boolean
  preemptedByQueue: boolean
  cancelRequested: boolean
  released: boolean
  arbiterLease: LeaseHandle
  releaseWaiters: Array<() => void>
}

const EXCLUSIVE_SLOT = ['local_inference:exclusive'] as const

export class LocalInferenceLease {
  private static instance: LocalInferenceLease

  private readonly arbiter: ResourceArbiter
  private readonly cancelRegistry = new ChannelBCancelRegistry()
  private queueHoldCount = 0
  private queueArbiterLease: LeaseHandle | null = null
  private activeChannelB: ActiveChannelBLease | null = null
  private inFlightQueueWait: Promise<boolean> | null = null

  constructor(arbiter: ResourceArbiter = resourceArbiter) {
    this.arbiter = arbiter
  }

  static getInstance(): LocalInferenceLease {
    if (!LocalInferenceLease.instance) {
      LocalInferenceLease.instance = new LocalInferenceLease(resourceArbiter)
    }
    return LocalInferenceLease.instance
  }

  isQueueActive(): boolean {
    return this.queueHoldCount > 0
  }

  isChannelBActive(): boolean {
    return this.activeChannelB !== null && !this.activeChannelB.released
  }

  getActiveQueueLeaseId(): string | undefined {
    return this.queueArbiterLease && !this.queueArbiterLease.isReleased()
      ? this.queueArbiterLease.leaseId
      : undefined
  }

  async acquireForQueue(
    waitTimeoutMs = 5_000
  ): Promise<{ acquired: boolean; leaseId?: string; release: () => void }> {
    if (this.activeChannelB && !this.activeChannelB.released) {
      const target = this.activeChannelB
      target.preemptedByQueue = true
      if (!target.abortController.signal.aborted) {
        target.abortController.abort(new Error('ENGINE_BUSY'))
      }
      if (!this.inFlightQueueWait) {
        this.inFlightQueueWait = new Promise<boolean>(resolve => {
          let settled = false
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true
              resolve(false)
            }
          }, waitTimeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
          target.releaseWaiters.push(() => {
            if (!settled) {
              settled = true
              clearTimeout(timer)
              resolve(true)
            }
          })
        }).finally(() => {
          this.inFlightQueueWait = null
        })
      }
      const waited = await this.inFlightQueueWait
      if (!waited && this.isChannelBActive()) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[LocalInferenceLease] 等待通道 B 释放租约超时 (${waitTimeoutMs}ms)，将按忙退避重试`
        )
        return { acquired: false, release: () => {} }
      }
    }

    if (this.queueHoldCount === 0) {
      const res = this.arbiter.tryAdmitSync({
        callerId: 'analysis_queue',
        priority: 'P1',
        targets: [],
        exclusiveSlotKeys: EXCLUSIVE_SLOT,
        cancelable: true
      })
      if (!res.admitted) return { acquired: false, release: () => {} }
      this.queueArbiterLease = res.lease
    }

    this.queueHoldCount++
    const leaseId = this.queueArbiterLease?.leaseId
    let released = false
    return {
      acquired: true,
      leaseId,
      release: () => {
        if (released) return
        released = true
        this.queueHoldCount = Math.max(0, this.queueHoldCount - 1)
        if (this.queueHoldCount === 0 && this.queueArbiterLease) {
          const toRelease = this.queueArbiterLease
          this.queueArbiterLease = null
          void toRelease.release()
        }
      }
    }
  }

  tryAcquireForChannelB(
    signalId: string,
    options?: { hardCancelable?: boolean }
  ):
    | {
        acquired: true
        leaseId: string
        abortController: AbortController
        isPreemptedByQueue: () => boolean
        release: () => void
      }
    | { acquired: false; errorCode: 'ENGINE_BUSY' | 'GENERATION_ABORTED' } {
    if (this.cancelRegistry.consume(signalId)) {
      return { acquired: false, errorCode: 'GENERATION_ABORTED' }
    }
    if (this.queueHoldCount > 0 || this.isChannelBActive()) {
      return { acquired: false, errorCode: 'ENGINE_BUSY' }
    }
    const admit = this.arbiter.tryAdmitSync({
      callerId: `channel_b:${signalId}`,
      priority: 'P2',
      targets: [],
      exclusiveSlotKeys: EXCLUSIVE_SLOT,
      cancelable: options?.hardCancelable ?? false
    })
    if (!admit.admitted) return { acquired: false, errorCode: 'ENGINE_BUSY' }

    const lease: ActiveChannelBLease = {
      signalId,
      abortController: new AbortController(),
      hardCancelable: options?.hardCancelable ?? false,
      preemptedByQueue: false,
      cancelRequested: false,
      released: false,
      arbiterLease: admit.lease,
      releaseWaiters: []
    }
    this.activeChannelB = lease

    const release = () => {
      if (lease.released) return
      lease.released = true
      if (this.activeChannelB === lease) this.activeChannelB = null
      void lease.arbiterLease.release()
      for (const wake of lease.releaseWaiters.splice(0)) {
        try {
          wake()
        } catch {}
      }
    }

    return {
      acquired: true,
      leaseId: admit.lease.leaseId,
      abortController: lease.abortController,
      isPreemptedByQueue: () => lease.preemptedByQueue,
      release
    }
  }

  cancelChannelB(signalId: string): { cancelled: boolean; deferred?: boolean } {
    this.cancelRegistry.prune()
    if (!signalId) return { cancelled: false }
    if (
      this.activeChannelB &&
      this.activeChannelB.signalId === signalId &&
      !this.activeChannelB.released
    ) {
      this.activeChannelB.cancelRequested = true
      if (!this.activeChannelB.abortController.signal.aborted) {
        this.activeChannelB.abortController.abort(new Error('GENERATION_ABORTED'))
      }
      return { cancelled: true, ...(this.activeChannelB.hardCancelable ? {} : { deferred: true }) }
    }
    this.cancelRegistry.defer(signalId)
    return { cancelled: true, deferred: true }
  }

  resetForTest(): void {
    this.queueHoldCount = 0
    if (this.queueArbiterLease) {
      void this.queueArbiterLease.release()
      this.queueArbiterLease = null
    }
    if (this.activeChannelB) {
      void this.activeChannelB.arbiterLease.release()
      this.activeChannelB = null
    }
    this.inFlightQueueWait = null
    this.cancelRegistry.clear()
  }
}

export const localInferenceLease = LocalInferenceLease.getInstance()
