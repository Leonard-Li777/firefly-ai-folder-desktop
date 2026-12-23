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
export const ERROR_FINGERPRINT_DEDUP_WINDOW_MS = 60_000
export const ERROR_FINGERPRINT_MAX_KEYS = 128

// 日志来源图标映射：后端使用 ⚙️，前端使用 🖥️
export const LOG_ORIGIN_ICONS: Record<string, string> = {
  backend: '⚙️',
  frontend: '🖥️'
}

const FORWARD_FULL_HEADER_PATTERN =
  /^\[\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?\s+#\d+\]\s*\[[^\]]+\]\s*\[(?:DEBUG|INFO|WARN|ERROR|LOG|FATAL)\]\s*/i
const FORWARD_TIME_SEQ_HEADER_PATTERN = /^\[\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?\s+#\d+\]\s*/
const WINDOWS_PATH_PATTERN = /(?<![A-Za-z0-9_:/\\])[A-Za-z]:[\\/][^\s"'<>|,;:)\]。，；：）】》]+/g
const UNC_PATH_PATTERN =
  /(?<![A-Za-z0-9_:])\\\\[^\\/\s:。，；：）】》]+\\[^\s"'<>|,;:)\]。，；：）】》]+/g
const UNIX_PATH_PATTERN =
  /(?<![A-Za-z0-9_:/])\/[^/\s"'<>|,;:)\]。，；：）】》]+\/[^/\s"'<>|,;:)\]。，；：）】》]+\/[^\s"'<>|,;:)\]。，；：）】》]+/g
const COMPACTED_PATH_PATTERN = /(?<![A-Za-z0-9_:/\\])\.\.\.\/[^\s"'<>|,;:)\]。，；：）】》]+/g
const REPEAT_SUMMARY_SUFFIX_PATTERN = /\s*\(重复\s+\d+\s+次\)$/
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const ELAPSED_MS_PATTERN = /\b\d+(?:\.\d+)?\s*ms\b/gi
const HEX_TOKEN_PATTERN =
  /(?<![A-Za-z0-9_])(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,})(?![A-Za-z0-9_])/gi
const DYNAMIC_NUMBER_PATTERN = /\b\d+(?:\.\d+)?\b/g

function safeToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try {
    return String(value)
  } catch {
    return ''
  }
}

function normalizeCategory(category: string | undefined): string {
  return typeof category === 'string' && category.trim().length > 0 ? category.trim() : 'UNKNOWN'
}

/**
 * 提取错误指纹：
 * 1. 先剥离主进程转发头 `[HH:mm:ss.SSS #NNNN] [CATEGORY] [LEVEL] `（防止时间戳与单调序号打穿去重）；
 * 2. 剥离路径（含压缩脱敏路径 `.../...`）、耗时毫秒数、UUID/十六进制串与动态数字；
 * 3. 组合 `${category ?? 'UNKNOWN'}:${normalizedBody.slice(0, 80)}`。
 */
export function buildErrorFingerprint(category: string | undefined, message: string): string {
  const normalizedCategory = normalizeCategory(category)

  let body = safeToString(message).trim()
  body = body.replace(/^(?:⚙️|🖥️)\s*/, '')

  if (FORWARD_FULL_HEADER_PATTERN.test(body)) {
    body = body.replace(FORWARD_FULL_HEADER_PATTERN, '')
  } else if (FORWARD_TIME_SEQ_HEADER_PATTERN.test(body)) {
    body = body.replace(FORWARD_TIME_SEQ_HEADER_PATTERN, '')
  }

  const normalizedBody = body
    .replace(REPEAT_SUMMARY_SUFFIX_PATTERN, '')
    .replace(WINDOWS_PATH_PATTERN, '<path>')
    .replace(UNC_PATH_PATTERN, '<path>')
    .replace(UNIX_PATH_PATTERN, '<path>')
    .replace(COMPACTED_PATH_PATTERN, '<path>')
    .replace(UUID_PATTERN, '<uuid>')
    .replace(ELAPSED_MS_PATTERN, '<ms>')
    .replace(HEX_TOKEN_PATTERN, '<hex>')
    .replace(DYNAMIC_NUMBER_PATTERN, '<num>')
    .replace(/\s+/g, ' ')
    .trim()

  return `${normalizedCategory}:${normalizedBody.slice(0, 80)}`
}

/** 构造严格单行纯文本控制台输出，确保零 Object/Array 透传 */
export function formatForwardedConsoleLine(payload: ForwardedLogPayload): string {
  const icon = LOG_ORIGIN_ICONS[payload.origin ?? ''] || '🖥️'
  const safeMessage = safeToString(payload.message)
  return safeMessage.startsWith('[')
    ? safeMessage
    : `${icon}[${normalizeCategory(payload.category)}] ${safeMessage}`
}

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
  private readonly recentFingerprints = new Map<string, number>()
  private readonly limit: number
  private readonly storageKey: string
  private readonly dedupWindowMs: number
  private readonly maxFingerprints: number
  private readonly getStorage: () => StorageLike | null
  private readonly getToday: (now?: number) => string
  private readonly schedulePersist: (fn: () => void) => void
  private readonly getNow: () => number

  constructor(options?: {
    limit?: number
    storageKey?: string
    dedupWindowMs?: number
    maxFingerprints?: number
    getStorage?: () => StorageLike | null
    getToday?: (now?: number) => string
    schedulePersist?: (fn: () => void) => void
    now?: () => number
  }) {
    this.limit = options?.limit ?? DAILY_ERROR_CAPTURE_LIMIT
    this.storageKey = options?.storageKey ?? DAILY_QUOTA_STORAGE_KEY
    this.dedupWindowMs = options?.dedupWindowMs ?? ERROR_FINGERPRINT_DEDUP_WINDOW_MS
    this.maxFingerprints = Math.max(1, options?.maxFingerprints ?? ERROR_FINGERPRINT_MAX_KEYS)
    this.getStorage =
      options?.getStorage ??
      (() => (typeof window !== 'undefined' && window.localStorage ? window.localStorage : null))
    this.getToday =
      options?.getToday ?? ((ts?: number) => new Date(ts ?? Date.now()).toISOString().slice(0, 10))
    this.schedulePersist =
      options?.schedulePersist ??
      (fn => {
        setTimeout(fn, 0)
      })
    this.getNow = options?.now ?? (() => Date.now())
  }

  get fingerprintCount(): number {
    return this.recentFingerprints.size
  }

  private ensureLoaded(now?: number): DailyQuotaState {
    const today = this.getToday(now)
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

  getState(now?: number): DailyQuotaState {
    return { ...this.ensureLoaded(now) }
  }

  private recordFingerprint(fingerprint: string, now: number): void {
    // 刷新已有键顺序，保持按最近写入时间淘汰最旧键
    if (this.recentFingerprints.has(fingerprint)) {
      this.recentFingerprints.delete(fingerprint)
    }

    // 超限前优先清理已过期指纹，再淘汰最旧键，严格守住 ERROR_FINGERPRINT_MAX_KEYS 上限
    if (this.recentFingerprints.size >= this.maxFingerprints) {
      for (const [key, ts] of this.recentFingerprints) {
        if (now - ts >= this.dedupWindowMs || now < ts) {
          this.recentFingerprints.delete(key)
        }
      }
      while (this.recentFingerprints.size >= this.maxFingerprints) {
        const oldestKey = this.recentFingerprints.keys().next().value
        if (oldestKey === undefined) break
        this.recentFingerprints.delete(oldestKey)
      }
    }

    this.recentFingerprints.set(fingerprint, now)
  }

  tryConsume(fingerprint?: string, now?: number): boolean {
    const currentTime = now ?? this.getNow()
    const normalizedFingerprint =
      typeof fingerprint === 'string' && fingerprint.trim().length > 0
        ? fingerprint.trim()
        : undefined

    if (normalizedFingerprint !== undefined) {
      const lastSeenAt = this.recentFingerprints.get(normalizedFingerprint)
      if (
        lastSeenAt !== undefined &&
        currentTime >= lastSeenAt &&
        currentTime - lastSeenAt < this.dedupWindowMs
      ) {
        // 60s 窗口内同指纹重复到达：直接抑制且不扣减当日配额
        return false
      }
    }

    const current = this.ensureLoaded(currentTime)
    if (current.count >= this.limit) {
      return false
    }

    if (normalizedFingerprint !== undefined) {
      this.recordFingerprint(normalizedFingerprint, currentTime)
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
    this.recentFingerprints.clear()
  }
}

export interface ForwardedErrorCaptureEvent {
  log_level: 'error'
  category?: string
  message: string
  origin_ts: number
  trace_id?: string
}

/**
 * 渲染进程日志转发单条处理入口：
 * 1. 严格维持 `console[safeLevel](singleLineStr)` 单参数纯文本不变量（零 Object/Array）；
 * 2. ERROR 经 `buildErrorFingerprint` + 60s 窗口去重与每日 50 条配额后触发 `app_log` 上报。
 */
export function dispatchForwardedLogItem(
  payload: ForwardedLogPayload | null | undefined,
  deps: {
    consoleObj: Pick<Console, 'info' | 'warn' | 'error' | 'log'>
    quotaTracker: DailyErrorQuotaTracker
    onCaptureError: (eventPayload: ForwardedErrorCaptureEvent) => void
    now?: number
  }
): void {
  if (!payload || typeof payload !== 'object') return

  const { category, level, origin_ts, trace_id } = payload
  const safeLevel = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'
  const consoleMethod = deps.consoleObj?.[safeLevel] || deps.consoleObj?.log

  // 严格单参数纯文本调用，消灭 rrweb 深克隆大对象
  const formattedLine = formatForwardedConsoleLine(payload)
  if (typeof consoleMethod === 'function') {
    consoleMethod.call(deps.consoleObj, formattedLine)
  }

  // 致命 ERROR 结构化直采上报（受 60s 指纹去重 + 单日 50 条硬配额保护）
  if (level === 'error') {
    const safeMessage = safeToString(payload.message)
    const fingerprint = buildErrorFingerprint(category, safeMessage)
    const now = deps.now ?? Date.now()
    if (deps.quotaTracker.tryConsume(fingerprint, now)) {
      deps.onCaptureError({
        log_level: 'error',
        category,
        message: formattedLine,
        origin_ts: origin_ts || now,
        trace_id
      })
    }
  }
}
