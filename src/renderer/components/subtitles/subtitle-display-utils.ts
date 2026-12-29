/**
 * 播放器双语字幕渲染层纯函数工具 (Ticket 06 / Spec §2.4 & AC-8)
 *
 * 严格遵循：
 * - Netflix 排版约束：简中/CJK ≤ 16 字/行，拉丁语系 ≤ 42 字符/行，最多 2 行
 * - 渲染层间隙桥接（绝不修改数据库）：仅 `80ms < gap < 500ms` 且非 `timingEdited` / `userEdited`
 *   执行桥接，严格满足 `old_end_ms <= new_end_ms < next_start_ms` 且单条总时长 ≤ 7000ms
 * - 复用 `SUBTITLE_MIN_DISPLAY_SEC = 1.6s` 与 `SUMMARY_MIN_DISPLAY_SEC = 2.5s`（静音 ≥ 2.5s 才回退切片摘要）
 */

import type { BilingualSubtitleCueView } from '@firefly/types'

export const SUBTITLE_MIN_DISPLAY_SEC = 1.6
export const SUMMARY_MIN_DISPLAY_SEC = 2.5

export const SUBTITLE_GAP_BRIDGE_MIN_MS = 80
export const SUBTITLE_GAP_BRIDGE_MAX_MS = 500
export const SUBTITLE_MAX_BRIDGED_DURATION_MS = 7_000
/** 桥接后的结束时间至少比下一句起点提前 1ms，严格保证 `new_end_ms < next_start_ms` */
export const SUBTITLE_BRIDGE_SAFETY_MARGIN_MS = 1

export const NETFLIX_MAX_CJK_CHARS_PER_LINE = 16
export const NETFLIX_MAX_LATIN_CHARS_PER_LINE = 42

export interface RenderableSubtitleCue extends BilingualSubtitleCueView {
  displayStartMs: number
  displayEndMs: number
  wasBridged: boolean
}

/**
 * 渲染层间隙桥接（AC-8）：
 * - 仅 `80ms < gap < 500ms`（严格开区间）时触发桥接
 * - 严格豁免 `timingEdited === true` 或 `userEdited === true` 的人工精校字幕
 * - 严格保证 `old_end_ms <= new_end_ms < next_start_ms`
 * - 桥接后单条显示时长不超过 7000ms（`new_end_ms - start_ms <= 7000`）
 */
export function applySubtitleGapBridging(
  cues: readonly BilingualSubtitleCueView[]
): RenderableSubtitleCue[] {
  const sorted = [...cues]
    .filter(c => Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs > c.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)

  return sorted.map((cue, idx) => {
    const next = sorted[idx + 1]
    let displayEndMs = cue.endMs
    let wasBridged = false

    if (next && !cue.timingEdited && !cue.userEdited) {
      const gapMs = next.startMs - cue.endMs
      if (gapMs > SUBTITLE_GAP_BRIDGE_MIN_MS && gapMs < SUBTITLE_GAP_BRIDGE_MAX_MS) {
        const maxByNext = next.startMs - SUBTITLE_BRIDGE_SAFETY_MARGIN_MS
        const maxByDuration = cue.startMs + SUBTITLE_MAX_BRIDGED_DURATION_MS
        const candidateEnd = Math.min(maxByNext, maxByDuration)
        if (candidateEnd > cue.endMs && candidateEnd < next.startMs) {
          displayEndMs = candidateEnd
          wasBridged = true
        }
      }
    }

    return {
      ...cue,
      displayStartMs: cue.startMs,
      displayEndMs,
      wasBridged
    }
  })
}

/**
 * 在当前播放时刻解析应展示的双语字幕或回退摘要（AC-8）：
 * - 命中桥接后 `[displayStartMs, displayEndMs)` 时展示对应字幕
 * - 若当前处于两条字幕之间的静音间隙，仅当静音间隙 `>= SUMMARY_MIN_DISPLAY_SEC (2.5s)`
 *   时才允许回退至切片摘要；短于 2.5s 的停顿返回 `hold_gap`（保持空或平滑过渡，防闪烁）
 */
export function resolveActiveBilingualCue(params: {
  cues: readonly RenderableSubtitleCue[]
  currentTimeSec: number
  summaryText?: string | null
  summaryTimestampSec?: number
}):
  | { kind: 'cue'; cue: RenderableSubtitleCue }
  | { kind: 'summary'; text: string; timestampSec: number }
  | { kind: 'silence_hold' } {
  const currentMs = Math.max(0, params.currentTimeSec * 1000)

  for (const cue of params.cues) {
    if (currentMs >= cue.displayStartMs && currentMs < cue.displayEndMs) {
      return { kind: 'cue', cue }
    }
  }

  // 计算当前时刻前后的静音跨度：仅静音 >= 2.5s 才回退切片摘要
  let prevEndMs = 0
  let nextStartMs = Number.POSITIVE_INFINITY
  for (const cue of params.cues) {
    if (cue.displayEndMs <= currentMs) {
      prevEndMs = Math.max(prevEndMs, cue.displayEndMs)
    } else if (cue.displayStartMs > currentMs) {
      nextStartMs = Math.min(nextStartMs, cue.displayStartMs)
    }
  }

  const silenceSpanSec =
    nextStartMs === Number.POSITIVE_INFINITY
      ? (currentMs - prevEndMs) / 1000
      : (nextStartMs - prevEndMs) / 1000

  const cleanSummary = (params.summaryText ?? '').trim()
  if (cleanSummary && silenceSpanSec >= SUMMARY_MIN_DISPLAY_SEC) {
    return {
      kind: 'summary',
      text: cleanSummary,
      timestampSec: params.summaryTimestampSec ?? params.currentTimeSec
    }
  }

  return { kind: 'silence_hold' }
}

function isCjkText(text: string): boolean {
  const cjkMatches = text.match(
    /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g
  )
  if (!cjkMatches) return false
  return cjkMatches.length >= Math.max(1, text.length * 0.25)
}

/**
 * Netflix 字幕排版折行约束（Spec §2.4）：
 * - 简中/CJK：每行 ≤ 16 字
 * - 拉丁语系：每行 ≤ 42 字符（优先在空格处平衡折行）
 * - 最多返回 2 行
 */
export function wrapSubtitleLineNetflix(text: string): string[] {
  const clean = (text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return []

  const cjk = isCjkText(clean)
  const maxPerLine = cjk ? NETFLIX_MAX_CJK_CHARS_PER_LINE : NETFLIX_MAX_LATIN_CHARS_PER_LINE

  if (clean.length <= maxPerLine) {
    return [clean]
  }

  if (cjk) {
    const mid = Math.min(maxPerLine, Math.ceil(clean.length / 2))
    let splitAt = mid
    // 优先在中点附近（±4 字内）寻找标点后断点，避免把完整词拆成两行
    const punctBreakRe = /[，、；：。！？,;:\s]/
    let bestDist = Infinity
    const minIdx = Math.max(4, mid - 4)
    const maxIdx = Math.min(maxPerLine, clean.length - 1, mid + 4)
    for (let i = minIdx; i <= maxIdx; i++) {
      if (punctBreakRe.test(clean[i - 1])) {
        const dist = Math.abs(i - mid)
        if (dist < bestDist) {
          bestDist = dist
          splitAt = i
        }
      }
    }
    const line1 = clean.slice(0, splitAt).trim()
    const rest = clean.slice(splitAt).trim()
    const line2 = rest.length > maxPerLine ? `${rest.slice(0, maxPerLine - 1)}…` : rest
    return line2 ? [line1, line2] : [line1]
  }

  // 拉丁语系：在空格处寻找最接近中点的断点
  const target = Math.min(maxPerLine, Math.ceil(clean.length / 2))
  let breakIdx = -1
  for (let i = target; i >= 1; i--) {
    if (clean[i] === ' ') {
      breakIdx = i
      break
    }
  }
  if (breakIdx === -1) {
    for (let i = target + 1; i <= Math.min(maxPerLine, clean.length - 1); i++) {
      if (clean[i] === ' ') {
        breakIdx = i
        break
      }
    }
  }
  if (breakIdx === -1) {
    breakIdx = maxPerLine
  }

  const line1 = clean.slice(0, breakIdx).trim()
  const rest = clean.slice(breakIdx).trim()
  const line2 = rest.length > maxPerLine ? `${rest.slice(0, maxPerLine - 1)}…` : rest
  return line2 ? [line1, line2] : [line1]
}
