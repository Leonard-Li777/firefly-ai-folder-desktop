import { useMemo } from 'react'
import { useConfigStore } from '../stores/config-store'

export interface AvEnhanceQuotaDisplay {
  /** 免费版可分析比例整数百分比，缺失/非法兜底 60 */
  freeCapPercent: number
  /** 免费版单视频最长可分析分钟展示值（整分钟无小数，非整分钟最多 1 位小数），缺失/非法兜底 '5' */
  freeMaxMinutes: string
}

export interface AvEnhanceQuotaSource {
  freeCapRatio?: unknown
  freeMaxCapSec?: unknown
}

function formatCompactMinutes(seconds: number): string {
  const mins = seconds / 60
  const rounded = Math.round(mins * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '')
}

/**
 * 纯函数：格式化免费版影音深度增强展示配额。
 * 严格防护 NaN / 0 / 负数 / >1，兜底 60% / 5 分钟。
 */
export function formatAvEnhanceQuotaDisplay(
  source?: AvEnhanceQuotaSource | null
): AvEnhanceQuotaDisplay {
  const rawRatio = source?.freeCapRatio
  const freeCapPercent =
    typeof rawRatio === 'number' && Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio <= 1
      ? Math.max(1, Math.min(100, Math.round(rawRatio * 100)))
      : 60

  const rawMaxSec = source?.freeMaxCapSec
  const freeMaxMinutes =
    typeof rawMaxSec === 'number' && Number.isFinite(rawMaxSec) && rawMaxSec > 0
      ? formatCompactMinutes(rawMaxSec)
      : '5'

  return { freeCapPercent, freeMaxMinutes }
}

/**
 * 从 TIER_CONSTANTS（及可选主进程 ResolvedWeMMConfig）合成动态展示配额。
 * 优先采用已解析的 IPC ResolvedWeMMConfig，否则回退读取 TIER_CONSTANTS.tierLimits.free。
 */
export function resolveAvEnhanceQuotaDisplayFromTierConstants(
  tierConstants?: unknown,
  resolvedConfig?: { freeCapRatio?: number; freeMaxCapSec?: number } | null
): AvEnhanceQuotaDisplay {
  if (
    resolvedConfig &&
    (typeof resolvedConfig.freeCapRatio === 'number' ||
      typeof resolvedConfig.freeMaxCapSec === 'number')
  ) {
    return formatAvEnhanceQuotaDisplay({
      freeCapRatio: resolvedConfig.freeCapRatio,
      freeMaxCapSec: resolvedConfig.freeMaxCapSec
    })
  }

  const freeLimits = (tierConstants as any)?.tierLimits?.free
  return formatAvEnhanceQuotaDisplay({
    freeCapRatio: freeLimits?.av_enhance_cap_ratio,
    freeMaxCapSec: freeLimits?.av_enhance_max_cap_sec
  })
}

/**
 * 渲染层动态配额展示 Hook：自动响应 `useConfigStore` 中 `TIER_CONSTANTS` 运行期变更
 * 以及（可选）主进程 `av-enhance:config-changed` 推送的新配额。
 */
export function useAvEnhanceQuotaDisplay(
  resolvedConfig?: { freeCapRatio?: number; freeMaxCapSec?: number } | null
): AvEnhanceQuotaDisplay {
  const tierConstants = useConfigStore(state => (state.config as any)?.TIER_CONSTANTS)
  const resolvedRatio = resolvedConfig?.freeCapRatio
  const resolvedMaxCapSec = resolvedConfig?.freeMaxCapSec

  return useMemo(
    () =>
      resolveAvEnhanceQuotaDisplayFromTierConstants(
        tierConstants,
        resolvedRatio !== undefined || resolvedMaxCapSec !== undefined
          ? { freeCapRatio: resolvedRatio, freeMaxCapSec: resolvedMaxCapSec }
          : null
      ),
    [tierConstants, resolvedRatio, resolvedMaxCapSec]
  )
}
