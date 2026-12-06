/**
 * 单机算力二方互斥租约 (LocalInferenceLease, ADR-0086)
 *
 * 二方仲裁优先级：
 *   文件分析队列（队列级持有，owner = 'queue'） > 通道 B（用户显式触发规则生成，owner = 'channel_b'）
 *
 * 核心不变量：
 * 1. 文件分析队列抢占通道 B 时，仅向通道 B 触发中止（返回 ENGINE_BUSY）；
 * 2. 若底层推理引擎不支持硬取消（hardCancelable = false），绝不提前释放 lease，
 *    保持占位直至通道 B 推理的 finally 回调单次释放，避免底层显存双推理并发踩踏；
 * 3. 文件分析队列在等待通道 B 退出时执行有界等待（超时仅记录 logger.warn 并返回 busy 退避，绝不误判文件分析失败）；
 * 4. 维护 60s TTL 的 pendingCancelSignals 集合，妥善处理乱序到达的 cancel 请求防漏锁与内存泄漏。
 */

import { LogCategory, logger } from '@firefly/shared'

export type InferenceLeaseOwner = 'queue' | 'channel_b'

export interface ActiveChannelBLease {
  signalId: string
  abortController: AbortController
  hardCancelable: boolean
  preemptedByQueue: boolean
  cancelRequested: boolean
  released: boolean
  releaseWaiters: Array<() => void>
}

const PENDING_CANCEL_TTL_MS = 60_000

export class LocalInferenceLease {
  private static instance: LocalInferenceLease

  private queueHoldCount = 0
  private activeChannelB: ActiveChannelBLease | null = null
  private readonly pendingCancelSignals = new Map<string, number>()

  static getInstance(): LocalInferenceLease {
    if (!LocalInferenceLease.instance) {
      LocalInferenceLease.instance = new LocalInferenceLease()
    }
    return LocalInferenceLease.instance
  }

  private pruneExpiredCancelSignals(): void {
    const now = Date.now()
    for (const [id, expiresAt] of this.pendingCancelSignals.entries()) {
      if (expiresAt <= now) {
        this.pendingCancelSignals.delete(id)
      }
    }
  }

  /**
   * 队列是否正在持有算力（支持队列级重入计数）
   */
  isQueueActive(): boolean {
    return this.queueHoldCount > 0
  }

  /**
   * 通道 B 是否正在占位（含正在等待不可硬取消任务结束的阶段）
   */
  isChannelBActive(): boolean {
    return this.activeChannelB !== null && !this.activeChannelB.released
  }

  /**
   * 文件分析队列申请租约：
   * - 若通道 B 正在运行，立即发出抢占中止信号（仅通道 B 收到 ENGINE_BUSY）；
   * - 始终等待通道 B 的 finally 单次释放完成后才交接给队列（有界等待，超时仅 logger.warn 并返回 acquired=false 供退避重试）。
   */
  async acquireForQueue(
    waitTimeoutMs = 5_000
  ): Promise<{ acquired: boolean; release: () => void }> {
    if (this.activeChannelB && !this.activeChannelB.released) {
      const target = this.activeChannelB
      target.preemptedByQueue = true
      if (!target.abortController.signal.aborted) {
        target.abortController.abort(new Error('ENGINE_BUSY'))
      }

      const waited = await new Promise<boolean>(resolve => {
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            resolve(false)
          }
        }, waitTimeoutMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }

        target.releaseWaiters.push(() => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve(true)
          }
        })
      })

      if (!waited && this.isChannelBActive()) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[LocalInferenceLease] 等待通道 B 释放租约超时 (${waitTimeoutMs}ms)，将按忙退避重试`
        )
        return { acquired: false, release: () => {} }
      }
    }

    this.queueHoldCount++
    let released = false
    return {
      acquired: true,
      release: () => {
        if (released) return
        released = true
        this.queueHoldCount = Math.max(0, this.queueHoldCount - 1)
      }
    }
  }

  /**
   * 通道 B 申请租约：
   * - 若文件分析队列正在占用或已有通道 B 运行，直接返回 ENGINE_BUSY；
   * - 若该 signalId 已提前收到取消信号（乱序到达），直接消费并返回 GENERATION_ABORTED。
   */
  tryAcquireForChannelB(
    signalId: string,
    options?: { hardCancelable?: boolean }
  ):
    | {
        acquired: true
        abortController: AbortController
        isPreemptedByQueue: () => boolean
        release: () => void
      }
    | { acquired: false; errorCode: 'ENGINE_BUSY' | 'GENERATION_ABORTED' } {
    this.pruneExpiredCancelSignals()

    if (this.pendingCancelSignals.has(signalId)) {
      this.pendingCancelSignals.delete(signalId)
      return { acquired: false, errorCode: 'GENERATION_ABORTED' }
    }

    if (this.queueHoldCount > 0 || this.isChannelBActive()) {
      return { acquired: false, errorCode: 'ENGINE_BUSY' }
    }

    const lease: ActiveChannelBLease = {
      signalId,
      abortController: new AbortController(),
      hardCancelable: options?.hardCancelable ?? false,
      preemptedByQueue: false,
      cancelRequested: false,
      released: false,
      releaseWaiters: []
    }
    this.activeChannelB = lease

    // 严格单次释放，仅由调用方 finally 触发（即使不可硬取消也绝不提前释放）
    const release = () => {
      if (lease.released) return
      lease.released = true
      if (this.activeChannelB === lease) {
        this.activeChannelB = null
      }
      const waiters = lease.releaseWaiters.splice(0)
      for (const wake of waiters) {
        try {
          wake()
        } catch {
          // 忽略唤醒回调异常
        }
      }
    }

    return {
      acquired: true,
      abortController: lease.abortController,
      isPreemptedByQueue: () => lease.preemptedByQueue,
      release
    }
  }

  /**
   * 取消指定 signalId 的通道 B 生成任务（支持乱序到达：登记至 60s TTL pendingCancelSignals）
   */
  cancelChannelB(signalId: string): { cancelled: boolean; deferred?: boolean } {
    this.pruneExpiredCancelSignals()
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
      return {
        cancelled: true,
        // 若底层不可硬取消，标记 deferred=true 供 UI 展示「正在停止」，租约仍在 finally 释放
        ...(this.activeChannelB.hardCancelable ? {} : { deferred: true })
      }
    }

    // 乱序取消（cancel 先于 generate 到达）：登记 60s TTL
    this.pendingCancelSignals.set(signalId, Date.now() + PENDING_CANCEL_TTL_MS)
    return { cancelled: true, deferred: true }
  }

  resetForTest(): void {
    this.queueHoldCount = 0
    this.activeChannelB = null
    this.pendingCancelSignals.clear()
  }
}

export const localInferenceLease = LocalInferenceLease.getInstance()
