/**
 * 主进程日志转发策略纯模块（零 electron 顶层依赖，100% 可单测）
 *
 * 落地规格书 `posthog-log-observability-and-bandwidth-governance-spec.md` §2.1 & §3.2：
 * - Layer 1: 高频噪音静音过滤（单一真相源，仅作用于 INFO，WARN/ERROR 永不静音）
 * - Layer 2: 20s 滑动窗口有界 LRU 同模板去重（硬上限 256 键）
 * - Layer 3: 纯展示/遥测域路径压缩并同步分段脱敏 + 级别分级截断 + metaSuffix 比例封顶
 * - 遥测脱敏流水线：`compactPathsForForward` → 全环境凭据清洗 → `maskSensitiveInfo`
 */
import { maskNameSegment, maskSensitiveInfo } from '@firefly/shared'

export type ForwardLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogForwardBudget {
  readonly maxMessageChars: number
  readonly maxObjectChars: number
}

/** 按级别分级预算常量（UTF-16 字符数，单行在中文场景下仍 ≤ 1.5KB） */
export const LOG_FORWARD_BUDGETS: Record<Exclude<ForwardLogLevel, 'debug'>, LogForwardBudget> = {
  info: { maxMessageChars: 140, maxObjectChars: 80 },
  warn: { maxMessageChars: 320, maxObjectChars: 160 },
  error: { maxMessageChars: 500, maxObjectChars: 240 }
}

/**
 * 生产态仅写本地 app.log、不转发渲染进程的高频 INFO 静音规则（单一真相源）
 * - 原样迁移原 index.ts 的条件静音语义（不扩大为整分类一刀切拦截，保留状态跃迁/重试 INFO）：
 *   1) HTTP_CLIENT：仅静音 level === 'info' 且消息含 '[DEBUG]' 或 '[INFO]'（大小写不敏感）的日志
 *   2) ANALYSIS_QUEUE：仅静音 level === 'info' 且消息含 '发送状态更新' 的日志
 * - 注意：仅对 level === 'info' 生效，WARN / ERROR 永远不受静音规则拦截
 */
export interface CategoryInfoMuteRule {
  readonly category: string
  readonly messageIncludesAny: readonly string[]
}

export const INFO_FORWARD_CATEGORY_MUTE_RULES: readonly CategoryInfoMuteRule[] = [
  { category: 'HTTP_CLIENT', messageIncludesAny: ['[DEBUG]', '[INFO]'] },
  { category: 'ANALYSIS_QUEUE', messageIncludesAny: ['发送状态更新'] }
]

export const INFO_FORWARD_MUTE_PREFIXES: readonly string[] = [
  '[HibernationDiag]',
  '[Fastfetch] 原始检测结果数据',
  '[UserTierQueries]',
  '[事实标签:Desktop]',
  '[ConfigOrchestrator] flushAndEmitChanges'
]

/** 滑动窗口同模板去重、元数据封顶与限流巡检配置 */
export const LOG_DEDUP_WINDOW_MS = 20_000
export const LOG_DEDUP_MAX_KEYS = 256
export const LOG_META_SUFFIX_MAX_CHARS = 120
export const LOG_META_SUFFIX_MAX_RATIO = 0.4
export const LOG_FLUSH_POLL_INTERVAL_MS = 10_000
export const LOG_THROTTLE_SUMMARY_INTERVAL_MS = 30_000

/** 获取日志级别对应的转发字符预算 */
export function getLogForwardBudget(level: string): LogForwardBudget {
  if (level === 'error') return LOG_FORWARD_BUDGETS.error
  if (level === 'warn') return LOG_FORWARD_BUDGETS.warn
  return LOG_FORWARD_BUDGETS.info
}

/**
 * 匹配带 scheme 的 URL 或绝对路径（Windows 盘符、UNC、Unix 绝对路径）：
 * - 分支 1（URL）：`[A-Za-z][A-Za-z0-9+.-]*://...` 原样放行，彻底避免误伤 http/https/ws/wss/file/ff-preview/ff-media 等 URL
 * - 分支 2（Windows 盘符路径，兼容 `\` 与 `/`）
 * - 分支 3（UNC 路径）
 * - 分支 4（Unix 绝对路径，至少两级目录）
 */
const URL_OR_PATH_PATTERN =
  // eslint-disable-next-line security/detect-unsafe-regex -- 分支互斥且路径字符集不含空白与全角标点，无灾难性回溯
  /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>|。，；：）】》]+)|((?<![A-Za-z0-9_:/\\])[A-Za-z]:[\\/][^\s"'<>|:。，；：）】》]+)|((?<![A-Za-z0-9_:])\\\\[^\\/\s:。，；：）】》]+\\[^\s"'<>|:。，；：）】》]+)|((?<![A-Za-z0-9_:/])\/(?:[^/\s"'<>|:。，；：）】》]+\/){2,}[^/\s"'<>|:。，；：）】》]+)/g

/** 路径末尾可能粘连的标点（不纳入文件名脱敏，保留在原位） */
const TRAILING_PUNCT_PATTERN = /([,;:)\]}>。，；：）】》]+)$/

/** 全环境凭据脱敏正则（不依赖 NODE_ENV） */
const TELEMETRY_API_KEY_PATTERN =
  /\b([\w-]*(?:api[_-]?key|apikey|token|secret|authorization|bearer|password|auth[_-]?key)[\w-]*)\s*([=:])\s*["']?([^\s"'`,;}\]]{8,})/gi
const TELEMETRY_BEARER_PATTERN = /\b(Bearer\s+)([A-Za-z0-9_\-./+]{8,})/gi

/**
 * 脱敏单个文件或目录段（无条件执行，不依赖 NODE_ENV）：
 * - 当 `preserveExtension === true` 且存在有效扩展名时保留扩展名、仅脱敏主名；
 * - 无扩展名时整段脱敏。
 */
function maskPathSegment(segment: string, preserveExtension: boolean): string {
  if (!segment) return segment
  if (preserveExtension) {
    const dotIdx = segment.lastIndexOf('.')
    if (dotIdx > 0 && dotIdx < segment.length - 1) {
      const base = segment.slice(0, dotIdx)
      const ext = segment.slice(dotIdx)
      return `${maskNameSegment(base)}${ext}`
    }
  }
  return maskNameSegment(segment)
}

/** 将单条绝对路径压缩并同步分段脱敏为 `.../<脱敏父目录>/<脱敏文件名>` */
function compactAndMaskSinglePath(rawPath: string): string {
  let trailing = ''
  let pathBody = rawPath
  const punctMatch = pathBody.match(TRAILING_PUNCT_PATTERN)
  if (punctMatch) {
    trailing = punctMatch[1]
    pathBody = pathBody.slice(0, -trailing.length)
  }

  const rawSegments = pathBody.split(/[\\/]+/).filter(Boolean)
  // 剔除 Windows 盘符段（如 "C:"）
  const segments =
    rawSegments.length > 0 && /^[A-Za-z]:$/.test(rawSegments[0])
      ? rawSegments.slice(1)
      : rawSegments

  if (segments.length === 0) {
    return rawPath
  }
  if (segments.length === 1) {
    return `.../${maskPathSegment(segments[0], true)}${trailing}`
  }

  const parentSeg = segments[segments.length - 2]
  const fileSeg = segments[segments.length - 1]
  return `.../${maskPathSegment(parentSeg, false)}/${maskPathSegment(fileSeg, true)}${trailing}`
}

/**
 * 纯展示/遥测域路径压缩并同步分段脱敏：
 * 将长绝对路径压缩并脱敏为 `.../<脱敏父目录>/<脱敏文件名>`（全环境无条件生效），
 * 严格排除 `http://`、`https://`、`ws://`、`wss://`、`file://`、`ff-preview://`、`ff-media://` 等 URL。
 * 仅用于日志转发与遥测展示，严禁用于任何文件路径比较逻辑。
 */
export function compactPathsForForward(message: string): string {
  if (!message) return message
  URL_OR_PATH_PATTERN.lastIndex = 0
  return message.replace(URL_OR_PATH_PATTERN, (match, urlGroup) => {
    if (urlGroup) return match
    return compactAndMaskSinglePath(match)
  })
}

/**
 * 遥测全环境脱敏流水线：
 * 严格按 `compactPathsForForward`（含分段脱敏）→ 全环境凭据清洗 → `maskSensitiveInfo`（大白话转译与兜底）顺序执行。
 */
export function sanitizeForTelemetry(raw: string): string {
  if (!raw) return raw
  let text = compactPathsForForward(raw)

  TELEMETRY_API_KEY_PATTERN.lastIndex = 0
  text = text.replace(TELEMETRY_API_KEY_PATTERN, (_match, keyName, separator, value) => {
    return `${keyName}${separator}${String(value).substring(0, 5)}***`
  })

  TELEMETRY_BEARER_PATTERN.lastIndex = 0
  text = text.replace(TELEMETRY_BEARER_PATTERN, (_match, prefix, token) => {
    return `${prefix}${String(token).substring(0, 5)}***`
  })

  return maskSensitiveInfo(text)
}

/** 生成用于去重的归一化模板键（剥离路径、已压缩路径、耗时毫秒数、文件哈希/UUID 等高基数片段） */
export function normalizeLogTemplate(category: string, level: string, message: string): string {
  let normalized = message.replace(/[\r\n]+/g, ' ')
  // 先替换绝对路径（保留 URL），再替换已压缩的 `.../<parent>/<file>` 路径
  URL_OR_PATH_PATTERN.lastIndex = 0
  normalized = normalized.replace(URL_OR_PATH_PATTERN, (match, urlGroup) =>
    urlGroup ? match : '<PATH>'
  )
  normalized = normalized.replace(/\.\.\.\/[^\s"'<>|]+/g, '<PATH>')
  // UUID 与长十六进制哈希
  normalized = normalized.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    '<UUID>'
  )
  normalized = normalized.replace(/\b[0-9a-f]{16,}\b/gi, '<HEX>')
  // 耗时与数字（拆分小数/整数两步，避免可选量词分组触发 SAST ReDoS 规则）
  normalized = normalized.replace(/\b\d+\.\d+\s*(?:ms|s|sec|secs|秒|毫秒)\b/gi, '<DUR>')
  normalized = normalized.replace(/\b\d+\s*(?:ms|s|sec|secs|秒|毫秒)\b/gi, '<DUR>')
  normalized = normalized.replace(/\b\d+\.\d+\b/g, '<NUM>')
  normalized = normalized.replace(/\b\d+\b/g, '<NUM>')
  normalized = normalized.replace(/\s+/g, ' ').trim()
  return `${category}|${level}|${normalized.slice(0, 200)}`
}

/** 判定 INFO 日志是否命中条件分类静音规则或前缀静音清单（WARN/ERROR 恒返回 false） */
export function shouldMuteForwardInfo(
  category: string,
  level: string,
  rawMessage: string
): boolean {
  if (level !== 'info') return false

  const upperMsg = rawMessage.toUpperCase()
  for (const rule of INFO_FORWARD_CATEGORY_MUTE_RULES) {
    if (rule.category !== category) continue
    for (const kw of rule.messageIncludesAny) {
      if (upperMsg.includes(kw.toUpperCase())) {
        return true
      }
    }
  }

  const trimmed = rawMessage.trimStart()
  for (const prefix of INFO_FORWARD_MUTE_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return true
    }
  }

  return false
}

/**
 * 按级别预算执行智能截断：
 * 1. 先执行 compactPathsForForward（压缩并同步脱敏父目录/文件名，dev/prod 均生效）；
 * 2. 非开发态下，对 metaSuffix 执行级别封顶（`Math.min(LOG_META_SUFFIX_MAX_CHARS, Math.floor(maxMessageChars * LOG_META_SUFFIX_MAX_RATIO))`，
 *    即 INFO ≤ 56、WARN/ERROR ≤ 120），防止病态 code 字段撑爆预算或挤压 INFO 正文；
 * 3. 正文按 `maxMessageChars - cappedMetaSuffix.length` 裁切，保证整体输出 ≤ maxMessageChars 且 metaSuffix 完整保留。
 */
export function formatForwardMessage(params: {
  level: string
  rawMessage: string
  metaSuffix: string
  isDev: boolean
}): string {
  const { level, rawMessage, metaSuffix, isDev } = params
  const singleLine = compactPathsForForward(rawMessage.replace(/[\r\n]+/g, ' '))
  const cleanMeta = metaSuffix ? compactPathsForForward(metaSuffix.replace(/[\r\n]+/g, ' ')) : ''

  if (isDev) {
    return `${singleLine}${cleanMeta}`
  }

  const budget = getLogForwardBudget(level)
  // INFO: floor(140 * 0.4) = 56；WARN: min(120, floor(320 * 0.4)) = 120；ERROR: min(120, floor(500 * 0.4)) = 120
  const maxMetaChars = Math.min(
    LOG_META_SUFFIX_MAX_CHARS,
    Math.floor(budget.maxMessageChars * LOG_META_SUFFIX_MAX_RATIO)
  )

  let cappedMeta = cleanMeta
  if (cappedMeta.length > maxMetaChars) {
    cappedMeta =
      maxMetaChars > 3
        ? `${cappedMeta.slice(0, maxMetaChars - 3)}...`
        : cappedMeta.slice(0, maxMetaChars)
  }

  const maxBodyChars = Math.max(0, budget.maxMessageChars - cappedMeta.length)
  let body = singleLine
  if (body.length > maxBodyChars) {
    // 中段省略：优先保留头部上下文与末尾错误原因，防止超长日志截断末尾死因
    if (maxBodyChars > 24) {
      const tailLen = Math.min(Math.floor(maxBodyChars * 0.4), maxBodyChars - 10)
      const headLen = maxBodyChars - tailLen - 3
      body = `${body.slice(0, headLen)}...${body.slice(body.length - tailLen)}`
    } else if (maxBodyChars > 3) {
      body = `${body.slice(0, maxBodyChars - 3)}...`
    } else {
      body = body.slice(0, maxBodyChars)
    }
  }

  return `${body}${cappedMeta}`
}

export interface SuppressedLogSummary {
  readonly category: string
  readonly level: 'info' | 'warn' | 'error'
  readonly sampleMessage: string
  readonly count: number
}

export interface DedupDecision {
  readonly action: 'emit' | 'suppress'
  readonly suppressedSummaries: readonly SuppressedLogSummary[]
}

interface DedupEntry {
  readonly category: string
  readonly level: 'info' | 'warn' | 'error'
  readonly sampleMessage: string
  readonly firstSeenAt: number
  suppressedCount: number
}

/** 有界 LRU 滑动窗口去重器（纯内存、O(1) 判定、硬上限 LOG_DEDUP_MAX_KEYS 防内存泄漏） */
export class LogForwardDeduplicator {
  private readonly entries = new Map<string, DedupEntry>()
  private readonly windowMs: number
  private readonly maxKeys: number

  constructor(windowMs: number = LOG_DEDUP_WINDOW_MS, maxKeys: number = LOG_DEDUP_MAX_KEYS) {
    this.windowMs = windowMs
    this.maxKeys = Math.max(1, maxKeys)
  }

  get size(): number {
    return this.entries.size
  }

  evaluate(
    category: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    now: number
  ): DedupDecision {
    const key = normalizeLogTemplate(category, level, message)
    const suppressedSummaries: SuppressedLogSummary[] = []
    const existing = this.entries.get(key)

    if (existing) {
      if (now - existing.firstSeenAt < this.windowMs) {
        existing.suppressedCount += 1
        // 维护 LRU 访问顺序
        this.entries.delete(key)
        this.entries.set(key, existing)
        return { action: 'suppress', suppressedSummaries }
      }

      this.entries.delete(key)
      if (existing.suppressedCount > 0) {
        suppressedSummaries.push({
          category: existing.category,
          level: existing.level,
          sampleMessage: existing.sampleMessage,
          count: existing.suppressedCount
        })
      }
    }

    // 硬上限淘汰最旧键（LRU 头部），若被淘汰键有未输出抑制计数则一并吐出
    while (this.entries.size >= this.maxKeys) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (evicted && evicted.suppressedCount > 0) {
        suppressedSummaries.push({
          category: evicted.category,
          level: evicted.level,
          sampleMessage: evicted.sampleMessage,
          count: evicted.suppressedCount
        })
      }
    }

    this.entries.set(key, {
      category,
      level,
      sampleMessage: message,
      firstSeenAt: now,
      suppressedCount: 0
    })

    return { action: 'emit', suppressedSummaries }
  }

  flushExpired(now: number): readonly SuppressedLogSummary[] {
    const summaries: SuppressedLogSummary[] = []
    for (const [key, entry] of this.entries.entries()) {
      if (now - entry.firstSeenAt >= this.windowMs) {
        this.entries.delete(key)
        if (entry.suppressedCount > 0) {
          summaries.push({
            category: entry.category,
            level: entry.level,
            sampleMessage: entry.sampleMessage,
            count: entry.suppressedCount
          })
        }
      }
    }
    return summaries
  }

  reset(): void {
    this.entries.clear()
  }
}
