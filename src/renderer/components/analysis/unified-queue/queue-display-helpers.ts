import { useEffect, useRef, useState } from 'react'
import type { AnalysisQueueItem } from '@firefly/types/types'
import { resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { getEditionPolicy } from '@shared/edition/index'
import { t } from '@app/languages'

/** 四队列 CSS 栅格（与 Demo HTML 像素级对齐） */
export const GRID_MAIN = '42px minmax(210px, 1.65fr) 176px 82px minmax(140px, 1.1fr) 86px 86px 96px'
export const GRID_VIDEOS = '42px minmax(230px, 1.85fr) 176px 88px 124px 74px 84px 138px'
export const GRID_ENV =
  '42px minmax(230px, 1.75fr) minmax(135px, 0.95fr) minmax(195px, 1.3fr) 84px 104px'
export const GRID_AV =
  '42px minmax(230px, 1.75fr) 104px 176px 92px minmax(115px, 0.95fr) 84px 116px'

/** 行高规范：新文件分析单行 38px，其余三页签双行 54px */
export const ROW_HEIGHT_MAIN = 38
export const ROW_HEIGHT_DOUBLE = 54

/** 定位脉冲高亮动画时长（ms） */
export const LOCATE_FLASH_DURATION_MS = 2200

export type MainQueueFilter = 'all' | 'analyzing' | 'pending' | 'failed' | 'completed'
export type SimpleQueueFilter = 'all' | 'pending' | 'failed' | 'completed'
export type AvQueueFilter = 'incomplete' | SimpleQueueFilter
export type EnvRecoveryFilter = 'all' | 'ocr' | 'content' | 'asr' | 'other'
export type AvQueueStage = 'stage2' | 'stage3'

export interface QueueRowInspectTarget {
  path: string
  name?: string | null
  smartName?: string | null
  id?: string | number
}

export type QueueRowSelectHandler = (
  target: QueueRowInspectTarget,
  options?: { openPreviewPanel?: boolean }
) => void

export function isSameQueueFilePath(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const norm = (p: string) =>
    p
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase()
  return norm(a) === norm(b)
}

export interface DualDisplayNameResult {
  primary: string
  secondary: string
  hasSmartName: boolean
  tooltip: string
}

/**
 * 解析文件名的主/副显示行（严格零前置图标、无 ✨、无「原名：」）。
 * swapFileNameDisplay=false（默认）时主行展示智能名、副行展示真实文件名；
 * swapFileNameDisplay=true 时主行展示真实文件名、副行展示智能名。
 */
export function resolveDualDisplayName(
  item: { name?: string | null; fileName?: string | null; smartName?: string | null },
  swapFileNameDisplay: boolean
): DualDisplayNameResult {
  const realName = String(item.fileName ?? item.name ?? '').trim()
  const smartName = String(item.smartName ?? '').trim()
  const hasSmartName = Boolean(smartName)
  const hasDistinct = Boolean(smartName && realName && smartName !== realName)

  if (!hasDistinct) {
    const primary = swapFileNameDisplay ? realName || smartName : smartName || realName
    return {
      primary,
      secondary: hasSmartName && smartName === realName ? smartName : '',
      hasSmartName,
      tooltip: realName || smartName
    }
  }

  if (swapFileNameDisplay) {
    return {
      primary: realName,
      secondary: smartName,
      hasSmartName: true,
      tooltip: `${realName}\n${smartName}`
    }
  }

  return {
    primary: smartName,
    secondary: realName,
    hasSmartName: true,
    tooltip: `${smartName}\n${realName}`
  }
}

export function getWorkspaceSwapPref(workspaceConfigRaw: unknown): boolean {
  try {
    return resolveWorkspaceSwapFileNameDisplay(workspaceConfigRaw)
  } catch {
    return false
  }
}

/**
 * 静态字面量 switch 映射：自适应清空按钮文案（严禁动态 t(var)）。
 */
export function getMainClearLabel(filter: MainQueueFilter): string {
  switch (filter) {
    case 'pending':
      return t('清空待处理')
    case 'failed':
      return t('清空失败项')
    case 'completed':
      return t('清空已完成')
    case 'analyzing':
      return t('清空进行中')
    case 'all':
    default:
      return t('清空全部')
  }
}

export function getVideoClearLabel(filter: SimpleQueueFilter): string {
  switch (filter) {
    case 'pending':
      return t('清空待处理')
    case 'failed':
      return t('清空失败项')
    case 'completed':
      return t('清空已完成')
    case 'all':
    default:
      return t('清空当前列表')
  }
}

export function getEnvClearLabel(filter: EnvRecoveryFilter): string {
  switch (filter) {
    case 'ocr':
      return t('清空文字识别')
    case 'content':
      return t('清空正文提取')
    case 'asr':
      return t('清空语音转写')
    case 'other':
      return t('清空其它待补')
    case 'all':
    default:
      return t('清空全部')
  }
}

export function getAvClearLabel(filter: AvQueueFilter): string {
  switch (filter) {
    case 'incomplete':
      return t('清空未完成')
    case 'pending':
      return t('清空待处理')
    case 'failed':
      return t('清空失败项')
    case 'completed':
      return t('清空已完成')
    case 'all':
    default:
      return t('清空当前阶段')
  }
}

/**
 * 主队列阶段短标签（无工程黑话）。
 */
export function getMainStageLabel(status: AnalysisQueueItem['status'], stage?: number): string {
  const effectiveStage =
    !getEditionPolicy().hasCapability('generative_llm') && typeof stage === 'number' && stage > 2
      ? 2
      : stage
  if (status === 'analyzing') {
    switch (effectiveStage ?? 0) {
      case 1:
        return t('特征识别中')
      case 2:
        return t('内容提取中')
      case 3:
        return t('质量评分中')
      case 4:
        return t('维度分析中')
      default:
        return t('准备分析中')
    }
  }
  if (status === 'completed') return t('已完成')
  if (status === 'failed') return t('分析失败')
  if (effectiveStage === undefined || effectiveStage === null || effectiveStage <= 0) {
    return t('等待中')
  }
  switch (effectiveStage) {
    case 1:
      return t('特征识别')
    case 2:
      return t('内容提取')
    case 3:
      return t('质量评分')
    case 4:
      return t('维度分析')
    default:
      return t('等待中')
  }
}

const RAW_SNAKE_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
const RAW_UPPER_SNAKE_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const RAW_DOTTED_ERROR_KEY_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){2,}$/

/**
 * 静态字面量 switch 映射：将内部错误码 / 状态码转换为用户易懂的中文提示
 * （严禁动态 t(var)，严禁暴露 WeMM / ONNX / CUDA / GGUF / FFmpeg / Stage 2/3 等工程黑话）。
 * 任意未知纯 snake_case / UPPER_SNAKE_CASE / 点分内部错误码均安全降级为通用文案。
 */
export function formatQueueErrorMessage(raw?: string | null): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  const lower = text.toLowerCase()

  if (lower.startsWith('analysis_degraded')) {
    return t('视频画面分析未完整完成，可尝试重试')
  }
  if (lower.startsWith('video_chunk_span_outdated')) {
    return t('视频切片规则已更新')
  }

  switch (lower) {
    case 'none':
      return ''
    case 'codec_error':
      return t('音视频编码不受支持或文件损坏')
    case 'io_error':
      return t('文件读取异常，请检查磁盘连接或权限')
    case 'disk_full':
    case 'enospc':
      return t('磁盘剩余空间不足，已暂停以保护系统盘')
    case 'oom_error':
      return t('可用内存不足，已暂停处理')
    case 'vram_overflow':
      return t('显存占用过高，已自动降级保护')
    case 'vram_busy':
      return t('显存紧张等待恢复')
    case 'timeout_recoverable':
    case 'request_timeout':
    case 'timeout':
    case 'etimedout':
      return t('当前任务处理超时，可点击重试')
    case 'process_crash':
      return t('本地处理进程意外中断，可点击重试')
    case 'module_uninstalled':
      return t('所需增强组件已卸载')
    case 'entitlement_downgraded':
    case 'locked_pro':
    case 'wemm_pro_cap':
    case 'free_cap':
    case 'pro_cap':
    case 'free_tier_cap':
      return t('超出当前版本体验范围')
    case 'cancelled':
      return t('已取消处理')
    case 'visual_skipped_budget':
      return t('分析耗时超出预算，已跳过部分画面')
    case 'budget_structural':
      return t('视频时长或复杂度超出当前分析预算')
    case 'pre_elapsed':
      return t('预处理耗时较长，可点击重试')
    case 'engine_service_stopped':
      return t('本地计算服务未启动，请稍候重试')
    case 'engine_starting':
      return t('本地计算服务正在启动，请稍候')
    case 'engine_swapping':
      return t('正在切换本地模型，请稍候')
    case 'engine_failed':
      return t('本地计算服务启动失败，请检查设置')
    case 'econnrefused':
    case 'econnreset':
    case 'ebusy':
    case 'err_connection_refused':
    case 'err_connection_reset':
    case 'err_connection_closed':
    case 'err_connection_aborted':
    case 'err_connection_failed':
      return t('本地服务连接中断，可点击重试')
    case 'enoent':
    case 'file_not_found':
      return t('文件不存在或已被移动')
    case 'eacces':
    case 'eperm':
    case 'permission_denied':
      return t('没有文件访问权限')
    case 'av_enhance.error.pro_required':
      return t('升级 Pro 后可解锁整部视频的影音深度增强')
    case 'av_enhance.error.vram_busy':
      return t('当前显卡显存占用较高，已自动暂停')
    case 'av_enhance.error.stage3_vram_insufficient':
      return t('当前可用显存不足，请关闭占用显存的应用后重试')
    case 'av_enhance.error.hardware_unsupported':
      return t('当前设备暂不支持影音深度增强')
    case 'av_enhance.error.module_missing':
      return t('尚未配置影音深度增强组件')
    case 'av_enhance.error.engine_busy':
      return t('本地计算引擎正在处理其他任务，请稍候')
    case 'av_enhance.error.job_already_running':
      return t('当前目录正在执行影音深度增强')
    case 'av_enhance.error.stale_version':
      return t('任务状态已更新，请重新操作')
    case 'av_enhance.error.not_found':
      return t('未找到对应的视频增强任务')
    case 'av_enhance.error.chunk_out_of_order':
      return t('视频片段进度出现偏差，请稍后重试')
    case 'av_enhance.error.not_initialized':
      return t('影音深度增强服务正在准备中')
    case 'av_enhance.error.internal':
      return t('处理异常，可尝试重试')
    default:
      if (
        RAW_SNAKE_CODE_PATTERN.test(text) ||
        RAW_UPPER_SNAKE_CODE_PATTERN.test(text) ||
        RAW_DOTTED_ERROR_KEY_PATTERN.test(lower)
      ) {
        return t('处理异常，可尝试重试')
      }
      return text
  }
}

/**
 * 统一总耗时自适应格式化：
 * - 空值 / <= 0 / 非有限数：`—`
 * - 0 < ms < 1000：`<1s`
 * - < 60s：`${s}s`（如 `14s`）
 * - 60s <= s < 3600s：`MM:SS`（两位补零，如 `02:14`）
 * - >= 3600s：`HH:MM:SS`（两位补零，如 `01:02:14`）
 */
export function formatElapsedMs(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return '<1s'
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

export interface LiveElapsedActiveEntry {
  key: string
  baseElapsedMs?: number | null
  seedStartedAt?: number | null
}

export interface LiveElapsedTrackerResult {
  nowMs: number
  resolveElapsedMs: (
    key: string,
    baseElapsedMs?: number | null,
    isActive?: boolean
  ) => number | null
}

const MAX_REASONABLE_SEED_AGE_MS = 6 * 60 * 60 * 1000

/**
 * 计算单个队列项的累计总耗时（ms）：
 * - 未在处理中：返回已持久化的基础耗时（无则返回 null）；
 * - 处理中：在基础耗时之上实时叠加当前活跃段已耗时（若基础耗时在分析中途增长，则自动重置起点避免重复累计）。
 */
export function resolveCumulativeElapsedMs(options: {
  baseElapsedMs?: number | null
  isActive: boolean
  startedAtMs?: number | null
  nowMs: number
}): number | null {
  const base =
    typeof options.baseElapsedMs === 'number' &&
    Number.isFinite(options.baseElapsedMs) &&
    options.baseElapsedMs > 0
      ? options.baseElapsedMs
      : 0
  if (!options.isActive) {
    return base > 0 ? base : null
  }
  const liveDelta =
    typeof options.startedAtMs === 'number' && Number.isFinite(options.startedAtMs)
      ? Math.max(0, options.nowMs - options.startedAtMs)
      : 0
  const total = base + liveDelta
  return total > 0 ? total : 1000
}

/**
 * 追踪当前页签内正在分析/处理中的条目，每秒刷新一次时钟，
 * 以便「总耗时」列在任务尚未完成时也能实时显示至当前为止的累计已耗时。
 */
export function useLiveElapsedTracker(
  activeEntries: LiveElapsedActiveEntry[]
): LiveElapsedTrackerResult {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const trackedRef = useRef<Map<string, { startedAt: number; baseSnapshot: number }>>(new Map())

  const now = Date.now()
  const activeKeySet = new Set<string>()
  for (const entry of activeEntries) {
    activeKeySet.add(entry.key)
    const currentBase =
      typeof entry.baseElapsedMs === 'number' &&
      Number.isFinite(entry.baseElapsedMs) &&
      entry.baseElapsedMs > 0
        ? entry.baseElapsedMs
        : 0
    const existing = trackedRef.current.get(entry.key)
    if (!existing) {
      const validSeed =
        typeof entry.seedStartedAt === 'number' &&
        Number.isFinite(entry.seedStartedAt) &&
        entry.seedStartedAt > 0 &&
        entry.seedStartedAt <= now &&
        now - entry.seedStartedAt < MAX_REASONABLE_SEED_AGE_MS
          ? entry.seedStartedAt
          : now
      trackedRef.current.set(entry.key, { startedAt: validSeed, baseSnapshot: currentBase })
    } else if (currentBase > existing.baseSnapshot) {
      // 后端更新了阶段持久化耗时：将起点对齐到当前时刻，避免旧阶段耗时被重复计入
      existing.startedAt = now
      existing.baseSnapshot = currentBase
    }
  }
  for (const key of Array.from(trackedRef.current.keys())) {
    if (!activeKeySet.has(key)) {
      trackedRef.current.delete(key)
    }
  }

  const hasActive = activeEntries.length > 0
  useEffect(() => {
    if (!hasActive) return
    setNowMs(Date.now())
    const timer = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => clearInterval(timer)
  }, [hasActive])

  const effectiveNow = Math.max(nowMs, now)
  return {
    nowMs: effectiveNow,
    resolveElapsedMs: (key: string, baseElapsedMs?: number | null, isActive = false) =>
      resolveCumulativeElapsedMs({
        baseElapsedMs,
        isActive,
        startedAtMs: trackedRef.current.get(key)?.startedAt,
        nowMs: effectiveNow
      })
  }
}

/** 音画增强「已完成」隐藏水位线 localStorage Key */
export function getAvEnhanceClearedWatermarkKey(
  workspaceId: number | string,
  queue: AvQueueStage
): string {
  return `ff:av-enhance-cleared-watermark:v1:${workspaceId}:${queue}`
}

export function readAvClearedWatermark(
  workspaceId: number | string | null | undefined,
  queue: AvQueueStage
): number {
  if (workspaceId == null || typeof localStorage === 'undefined') return 0
  try {
    const raw = localStorage.getItem(getAvEnhanceClearedWatermarkKey(workspaceId, queue))
    const parsed = raw ? Number(raw) : 0
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function writeAvClearedWatermark(
  workspaceId: number | string | null | undefined,
  queue: AvQueueStage,
  timestamp: number
): void {
  if (workspaceId == null || typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(getAvEnhanceClearedWatermarkKey(workspaceId, queue), String(timestamp))
  } catch {
    // 忽略存储配额等异常
  }
}

/**
 * 兼容 react-window v2 (`scrollToRow({ index, align: 'center' })`) 与 v1 (`scrollToItem(index, 'center')`)
 */
export const UNIFIED_QUEUE_STYLES = `
@keyframes queueLocateFlash {
  0% { box-shadow: inset 0 0 0 2px var(--primary); background-color: color-mix(in srgb, var(--primary) 18%, transparent); }
  65% { box-shadow: inset 0 0 0 2px var(--primary); background-color: color-mix(in srgb, var(--primary) 12%, transparent); }
  100% { box-shadow: inset 0 0 0 0 transparent; background-color: transparent; }
}
.row-located { animation: queueLocateFlash 2.2s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
@keyframes queuePulseDot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.35; transform: scale(0.82); }
}
.pulse-dot { animation: queuePulseDot 1.6s ease-in-out infinite; }
@keyframes queueShimmerMove {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(220%); }
}
.bar-shimmer::after {
  content: '';
  position: absolute;
  inset: 0;
  width: 45%;
  background: linear-gradient(90deg, transparent, rgba(255,255,255,0.28), transparent);
  animation: queueShimmerMove 1.75s ease-in-out infinite;
}
.deck-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 36px;
  padding: 0 13px;
  border-top-left-radius: 9px;
  border-top-right-radius: 9px;
  border: 1px solid transparent;
  border-bottom: none;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  margin-bottom: -1px;
}
.deck-tab[aria-selected="false"] { color: var(--muted-foreground); font-weight: 500; background: transparent; }
.deck-tab[aria-selected="false"]:hover { color: var(--foreground); background: color-mix(in srgb, var(--card) 55%, transparent); }
.deck-tab[aria-selected="true"] {
  color: var(--foreground);
  font-weight: 700;
  background: var(--card);
  border-color: var(--border);
  box-shadow: 0 2px 0 0 var(--card);
  z-index: 2;
}
.deck-tab[aria-selected="true"]::before {
  content: '';
  position: absolute;
  top: -1px;
  left: 10px;
  right: 10px;
  height: 2.5px;
  border-radius: 999px;
  background: var(--primary);
}
.th-cell { position: relative; padding: 0 8px; display: flex; align-items: center; min-width: 0; height: 100%; white-space: nowrap; overflow: hidden; }
.th-cell > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.th-cell:not(:last-child)::after {
  content: '';
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 1px;
  height: 13px;
  background: var(--border);
  opacity: 0.85;
}
@keyframes queuePanelFade {
  0% { opacity: 0; transform: translateY(2px); }
  100% { opacity: 1; transform: translateY(0); }
}
.panel-fade { animation: queuePanelFade 0.15s ease-out; }
`

export function scrollVirtualListToRow(listRef: any, index: number): void {
  if (!listRef || index < 0) return
  if (typeof listRef.scrollToRow === 'function') {
    listRef.scrollToRow({ index, align: 'center' })
    return
  }
  if (typeof listRef.scrollToItem === 'function') {
    listRef.scrollToItem(index, 'center')
  }
}
