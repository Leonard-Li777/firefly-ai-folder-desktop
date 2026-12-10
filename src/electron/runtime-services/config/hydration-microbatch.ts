/**
 * Code-First 标签管道 v1.8.2 / Ticket 03：按 locale 分桶的 50ms 前沿非重置微批聚合器。
 *
 * 设计契约（Spec §2.2）：
 * - 统一汇入主进程内回调（`onControlledCodesPersisted`）、子进程 `TAIL_HOOK`
 *   （`controlledCodesToHydrate`）与读修复未补译受控码三路来源；
 * - 内部采用 `Map<locale, Map<code, { requeueCount: 0 | 1 }>>`（严禁进程全局 Set 跨事件永久抑制）；
 * - 入队不可变绑定当前 `readDisplayLocale()`，首条到达启动 50ms 定时器，窗口内后续仅追加且**不重置定时器**防饥饿；
 * - 到期若 `bucketLocale !== readDisplayLocale()`：取消旧语种补译，对 `requeueCount === 0` 的条目以
 *   `requeueCount = 1` 重入最新语种目标桶并递增结构化指标 `hydration_microbatch_requeued_on_locale_switch`；
 *   对已达 `requeueCount === 1` 的条目丢弃并交由时机 ③ 四源 UNION + trailing `dirty` 兜底；
 * - 仅对匹配当前语种的桶触发 `onFlush(codes, bucketLocale)`（默认委托 `ConfigDbManager.ensureCodesHydrated`）。
 */

import { LogCategory, logger, isControlledTagCode, normalizeLocaleTag } from '@firefly/shared'
import { readDisplayLocale } from '../database/database-service/display-locale-seam'

export const HYDRATION_MICROBATCH_WINDOW_MS = 50

export interface HydrationMicrobatchEntryMeta {
  requeueCount: 0 | 1
}

export interface HydrationMicrobatchMetrics {
  hydration_microbatch_requeued_on_locale_switch: number
  hydration_microbatch_dropped_after_requeue_limit: number
  hydration_microbatch_flushed_batches: number
}

export type HydrationMicrobatchFlushHandler = (
  codes: string[],
  locale: string
) => void | Promise<unknown>

function resolveCurrentBucketLocale(): string {
  const normalized = normalizeLocaleTag(readDisplayLocale())
  return normalized === 'und' ? 'zh-CN' : normalized
}

export class HydrationMicrobatchAggregator {
  private readonly buckets = new Map<string, Map<string, HydrationMicrobatchEntryMeta>>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly windowMs: number
  private flushHandler: HydrationMicrobatchFlushHandler | null
  private metrics: HydrationMicrobatchMetrics = {
    hydration_microbatch_requeued_on_locale_switch: 0,
    hydration_microbatch_dropped_after_requeue_limit: 0,
    hydration_microbatch_flushed_batches: 0
  }

  constructor(options?: { windowMs?: number; onFlush?: HydrationMicrobatchFlushHandler }) {
    this.windowMs = options?.windowMs ?? HYDRATION_MICROBATCH_WINDOW_MS
    this.flushHandler = options?.onFlush ?? null
  }

  setFlushHandler(handler: HydrationMicrobatchFlushHandler | null): void {
    this.flushHandler = handler
  }

  getMetrics(): Readonly<HydrationMicrobatchMetrics> {
    return { ...this.metrics }
  }

  getPendingCount(): number {
    let total = 0
    for (const bucket of this.buckets.values()) {
      total += bucket.size
    }
    return total
  }

  /**
   * 仅入队合法受控码，默认不可变绑定当前 readDisplayLocale()（可选显式传入 locale），前沿非重置启动 50ms 定时器。
   */
  enqueue(codes: ReadonlyArray<string | undefined | null>, localeOverride?: string): void {
    if (!Array.isArray(codes) || codes.length === 0) return
    const normalizedOverride =
      typeof localeOverride === 'string' ? normalizeLocaleTag(localeOverride) : 'und'
    const targetLocale =
      normalizedOverride !== 'und' ? normalizedOverride : resolveCurrentBucketLocale()
    let bucket = this.buckets.get(targetLocale)
    let added = false

    for (const raw of codes) {
      const code = typeof raw === 'string' ? raw.trim() : ''
      if (!code || !isControlledTagCode(code)) continue
      if (!bucket) {
        bucket = new Map<string, HydrationMicrobatchEntryMeta>()
        this.buckets.set(targetLocale, bucket)
      }
      if (!bucket.has(code)) {
        bucket.set(code, { requeueCount: 0 })
      }
      added = true
    }

    if (added) {
      this.scheduleTimerIfNeeded()
    }
  }

  private scheduleTimerIfNeeded(): void {
    // 前沿非重置：已有在途定时器绝不重置，防止高频落库导致饥饿
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flushNow()
    }, this.windowMs)
    this.timer.unref?.()
  }

  /**
   * 立即刷出当前所有分桶快照（定时器到期调用，或供测试/关闭流程显式驱动）。
   */
  async flushNow(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.buckets.size === 0) return

    const snapshot = Array.from(this.buckets.entries())
    this.buckets.clear()

    const currentLocale = resolveCurrentBucketLocale()
    let requeuedAny = false
    const tasks: Array<Promise<unknown>> = []

    for (const [bucketLocale, codeMap] of snapshot) {
      if (codeMap.size === 0) continue

      if (bucketLocale !== currentLocale) {
        let requeuedCount = 0
        let droppedCount = 0
        let nextBucket = this.buckets.get(currentLocale)

        for (const [code, meta] of codeMap.entries()) {
          if (meta.requeueCount === 0) {
            if (!nextBucket) {
              nextBucket = new Map<string, HydrationMicrobatchEntryMeta>()
              this.buckets.set(currentLocale, nextBucket)
            }
            if (!nextBucket.has(code)) {
              nextBucket.set(code, { requeueCount: 1 })
            }
            requeuedCount += 1
            requeuedAny = true
          } else {
            droppedCount += 1
          }
        }

        if (requeuedCount > 0) {
          this.metrics.hydration_microbatch_requeued_on_locale_switch += requeuedCount
          logger.debug(
            LogCategory.CONFIG,
            `[HydrationMicrobatch] 语种已由 ${bucketLocale} 切换至 ${currentLocale}，重入队 ${requeuedCount} 个受控码 (hydration_microbatch_requeued_on_locale_switch=${this.metrics.hydration_microbatch_requeued_on_locale_switch})`
          )
        }
        if (droppedCount > 0) {
          this.metrics.hydration_microbatch_dropped_after_requeue_limit += droppedCount
          logger.debug(
            LogCategory.CONFIG,
            `[HydrationMicrobatch] 丢弃已达重入队上限(requeueCount=1)的 ${droppedCount} 个受控码（交由时机③四源 UNION + trailing dirty 兜底）`
          )
        }
        continue
      }

      const codes = Array.from(codeMap.keys())
      this.metrics.hydration_microbatch_flushed_batches += 1
      if (this.flushHandler) {
        try {
          const res = this.flushHandler(codes, bucketLocale)
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            tasks.push(
              (res as Promise<unknown>).catch(err => {
                logger.warn(
                  LogCategory.CONFIG,
                  `[HydrationMicrobatch] 补译刷新失败 (locale=${bucketLocale}, count=${codes.length}):`,
                  err
                )
              })
            )
          }
        } catch (err) {
          logger.warn(
            LogCategory.CONFIG,
            `[HydrationMicrobatch] 补译刷新同步异常 (locale=${bucketLocale}, count=${codes.length}):`,
            err
          )
        }
      }
    }

    if (requeuedAny) {
      this.scheduleTimerIfNeeded()
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks)
    }
  }

  /** 清理所有挂起分桶、定时器与指标（供测试隔离或关停使用） */
  reset(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.buckets.clear()
    this.metrics = {
      hydration_microbatch_requeued_on_locale_switch: 0,
      hydration_microbatch_dropped_after_requeue_limit: 0,
      hydration_microbatch_flushed_batches: 0
    }
  }
}

/** 主进程全局唯一受控码后置补译 50ms 微批聚合器 */
export const controlledCodeHydrationMicrobatch = new HydrationMicrobatchAggregator()
