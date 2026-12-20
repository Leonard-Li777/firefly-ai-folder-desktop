/**
 * 渲染进程日志转发调度队列与每日错误上报配额管理
 *
 * 治理目标（Desktop Performance Optimization Spec §2.3）：
 * 1. `logQueue` 设硬上限 `MAX_LOG_QUEUE_SIZE = 1000` 条：
 *    - 溢出时优先淘汰最旧的 `debug` / `info` 低优先级日志；
 *    - 若队列全部为 `warn` / `error` 高优先级日志，则淘汰最旧条目并递增 `droppedHighPriorityCount`，杜绝队列无界增长。
 * 2. 每日错误上报配额（≤50 条/天）采用内存缓存 + 变更异步落盘，避免每次报错都同步读写 `localStorage`。
 */

export const MAX_LOG_QUEUE_SIZE = 1000
export const DAILY_ERROR_CAPTURE_LIMIT = 50
export const DAILY_QUOTA_STORAGE_KEY = 'ph_daily_app_log_quota'

export interface ForwardedLogPayload {
  category?: string
  level?: string
  message: string
  origin?: string
  origin_ts?: number
  trace_id?: string
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface DailyQuotaState {
  count: number
  date: string
}

function isHighPriorityLevel(level: string | undefined): boolean {
  return level === 'warn' || level === 'error'
}

export class BoundedLogQueue<T extends { level?: string } = ForwardedLogPayload> {
  private readonly items: T[] = []
  private readonly maxSize: number
  public droppedLowPriorityCount = 0
  public droppedHighPriorityCount = 0

  constructor(maxSize: number = MAX_LOG_QUEUE_SIZE) {
    this.maxSize = Math.max(1, maxSize)
  }

  get length(): number {
    return this.items.length
  }

  enqueue(item: T): void {
    if (this.items.length >= this.maxSize) {
      const lowIdx = this.items.findIndex(entry => !isHighPriorityLevel(entry.level))
      if (lowIdx !== -1) {
        this.items.splice(lowIdx, 1)
        this.droppedLowPriorityCount += 1
      } else {
        this.items.shift()
        this.droppedHighPriorityCount += 1
      }
    }
    this.items.push(item)
  }

  enqueueBatch(batch: readonly T[]): void {
    for (const item of batch) {
      this.enqueue(item)
    }
  }

  drain(count: number): T[] {
    if (count <= 0 || this.items.length === 0) return []
    return this.items.splice(0, count)
  }

  snapshot(): readonly T[] {
    return this.items
  }

  clear(): void {
    this.items.length = 0
    this.droppedLowPriorityCount = 0
    this.droppedHighPriorityCount = 0
  }
}

export class DailyErrorQuotaTracker {
  private cache: DailyQuotaState | null = null
  private persistScheduled = false
  private readonly limit: number
  private readonly storageKey: string
  private readonly getStorage: () => StorageLike | null
  private readonly getToday: () => string
  private readonly schedulePersist: (fn: () => void) => void

  constructor(options?: {
    limit?: number
    storageKey?: string
    getStorage?: () => StorageLike | null
    getToday?: () => string
    schedulePersist?: (fn: () => void) => void
  }) {
    this.limit = options?.limit ?? DAILY_ERROR_CAPTURE_LIMIT
    this.storageKey = options?.storageKey ?? DAILY_QUOTA_STORAGE_KEY
    this.getStorage =
      options?.getStorage ??
      (() => (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null))
    this.getToday = options?.getToday ?? (() => new Date().toISOString().slice(0, 10))
    this.schedulePersist =
      options?.schedulePersist ??
      (fn => {
        setTimeout(fn, 0)
      })
  }

  private ensureLoaded(): DailyQuotaState {
    const today = this.getToday()
    if (this.cache && this.cache.date === today) {
      return this.cache
    }
    try {
      const storage = this.getStorage()
      const stored = storage?.getItem(this.storageKey)
      if (stored) {
        const parsed = JSON.parse(stored) as Partial<DailyQuotaState>
        if (
          parsed.date === today &&
          typeof parsed.count === 'number' &&
          Number.isFinite(parsed.count)
        ) {
          this.cache = { count: parsed.count, date: today }
          return this.cache
        }
      }
    } catch {
      // localStorage 不可用或 JSON 损坏时回退内存计数
    }
    this.cache = { count: 0, date: today }
    return this.cache
  }

  getState(): DailyQuotaState {
    return { ...this.ensureLoaded() }
  }

  tryConsume(): boolean {
    const current = this.ensureLoaded()
    if (current.count >= this.limit) {
      return false
    }
    current.count += 1
    this.flushAsync()
    return true
  }

  private flushAsync(): void {
    if (this.persistScheduled) return
    this.persistScheduled = true
    this.schedulePersist(() => {
      this.persistScheduled = false
      if (!this.cache) return
      try {
        const storage = this.getStorage()
        storage?.setItem(this.storageKey, JSON.stringify(this.cache))
      } catch {
        // 隐私模式或存储配额满时忽略异步落盘失败
      }
    })
  }

  resetForTest(): void {
    this.cache = null
    this.persistScheduled = false
  }
}
