/**
 * Deep Module 3: BoundedAnalysisPipeline — CPU→GPU 交接背压信号量 (MAX_INFLIGHT_HANDOVER)
 *
 * 无跳空离散分档：
 * - totalRam <= 8 GiB  → 1
 * - 8 GiB < totalRam < 16 GiB → 2
 * - 16 GiB <= totalRam < 32 GiB → 3
 * - totalRam >= 32 GiB → 4
 *
 * 在 ResourceArbiter 外部压力信号激活时动态收缩有效上限至 1（已在途不强杀，阻止新交接继续堆积），
 * 压力解除后自动恢复基线档位并唤醒等待中的 CPU Producer。
 */

import os from 'node:os'

const GIB = 1024 * 1024 * 1024

/** 无跳空离散分档计算 MAX_INFLIGHT_HANDOVER */
export function computeMaxInflightHandover(totalRamBytes: number, underPressure = false): number {
  if (underPressure) return 1
  if (!Number.isFinite(totalRamBytes) || totalRamBytes <= 0) return 1
  const totalGib = totalRamBytes / GIB
  if (totalGib <= 8) return 1
  if (totalGib < 16) return 2
  if (totalGib < 32) return 3
  return 4
}

interface Waiter {
  resolve: () => void
  reject: (err: Error) => void
  cleanup: () => void
}

function createAbortError(): Error {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

export class BoundedHandoverSemaphore {
  private readonly baseCapacity: number
  private underPressure = false
  private inFlight = 0
  private peakInFlight = 0
  private readonly waiters: Waiter[] = []

  constructor(options?: { totalRamBytes?: number; underPressure?: boolean }) {
    const totalRamBytes = options?.totalRamBytes ?? os.totalmem()
    this.baseCapacity = computeMaxInflightHandover(totalRamBytes, false)
    this.underPressure = Boolean(options?.underPressure)
  }

  public getBaseCapacity(): number {
    return this.baseCapacity
  }

  public getEffectiveCapacity(): number {
    return this.underPressure ? 1 : this.baseCapacity
  }

  public getInFlight(): number {
    return this.inFlight
  }

  public getPeakInFlight(): number {
    return this.peakInFlight
  }

  public isUnderPressure(): boolean {
    return this.underPressure
  }

  /** 动态切换压力收缩状态：压力激活时上限立即收缩为 1；解除时恢复基线并唤醒等待者 */
  public setUnderPressure(active: boolean): void {
    if (this.underPressure === active) return
    this.underPressure = active
    if (!active) {
      this.drainWaiters()
    }
  }

  /** 获取一个 CPU→GPU 交接许可；超出有效上限时异步背压等待，支持 AbortSignal 立即退出 */
  public acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    if (this.inFlight < this.getEffectiveCapacity()) {
      this.inFlight += 1
      if (this.inFlight > this.peakInFlight) {
        this.peakInFlight = this.inFlight
      }
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        waiter.cleanup()
        reject(createAbortError())
      }
      const waiter: Waiter = {
        resolve: () => {
          waiter.cleanup()
          resolve()
        },
        reject: (err: Error) => {
          waiter.cleanup()
          reject(err)
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  /** 释放一个交接许可并按 FIFO 唤醒等待者（仅当 inFlight < effectiveCapacity 时放行） */
  public release(): void {
    if (this.inFlight > 0) {
      this.inFlight -= 1
    }
    this.drainWaiters()
  }

  private drainWaiters(): void {
    while (this.waiters.length > 0 && this.inFlight < this.getEffectiveCapacity()) {
      const next = this.waiters.shift()!
      this.inFlight += 1
      if (this.inFlight > this.peakInFlight) {
        this.peakInFlight = this.inFlight
      }
      next.resolve()
    }
  }
}
