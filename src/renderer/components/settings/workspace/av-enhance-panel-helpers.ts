import type {
  AvEnhanceItem,
  ResolvedWeMMConfig,
  WeMMModuleId,
  WeMMStageErrorCode
} from '@firefly/types'
import { t } from '@app/languages'
import type { PluginModuleItem } from '../../../stores/plugin-center-store'
import type {
  AvEnhanceModuleId,
  AvEnhanceSetupErrorCode
} from '../../../../electron/runtime-services/ai/av-enhance-setup-lock'

/** 内部模块 ID 常量（仅用于后端 IPC / 插件通道，严禁渲染至用户界面） */
export const STAGE2_MODULE_ID: WeMMModuleId = 'wemm-stage2-omni-0.9b'
export const STAGE3_MODULE_ID: WeMMModuleId = 'wemm-stage3-video-2b'
export const FALLBACK_MODULE_BYTES: Record<WeMMModuleId, number> = {
  'wemm-stage2-omni-0.9b': 1_625_513_024,
  'wemm-stage3-video-2b': 5_322_645_088
}

export function toSetupModuleId(moduleId: WeMMModuleId): AvEnhanceModuleId {
  return moduleId === STAGE3_MODULE_ID ? 'av_video' : 'av_embed'
}

export type AvEnhanceGuideState = 'HARDWARE_BLOCKED' | 'NOT_INSTALLED' | 'DOWNLOADING' | 'READY'

export interface VramConsumerHint {
  name: string
  vramMb: number
}

/** IPC 错误 key → 显式内联静态 t('...') 大白话映射（严禁动态 t(变量) 或顶层静态对象） */
export function resolveAvEnhanceErrorMessage(
  errorKey: string | null | undefined,
  topVramConsumers?: readonly VramConsumerHint[]
): string {
  const apps = (topVramConsumers ?? [])
    .filter(c => c?.name?.trim() && c.vramMb > 0)
    .slice(0, 3)
    .map(c =>
      c.vramMb >= 1024
        ? `${c.name} (${(c.vramMb / 1024).toFixed(1)} GB)`
        : `${c.name} (${c.vramMb} MB)`
    )
    .join('、')
  switch (errorKey) {
    case 'av_enhance.error.pro_required':
      return t('当前为免费版体验范围，升级 Pro 后可解锁整部视频的影音深度增强与优先处理。')
    case 'av_enhance.error.vram_busy':
      return apps
        ? t('当前显卡显存占用较高，已自动暂停。占用较高的应用：{apps}，建议关闭后重试。', { apps })
        : t('当前显卡显存占用较高，已自动暂停，显存释放后将自动恢复，也可稍后手动重试。')
    case 'av_enhance.error.stage3_vram_insufficient':
      return apps
        ? t(
            '当前可用显存不足，暂无法启动长视频深度理解。占用较高的应用：{apps}，建议关闭后重试。',
            { apps }
          )
        : t('当前可用显存不足，暂无法启动长视频深度理解，请关闭占用显存的应用后重试。')
    case 'av_enhance.error.hardware_unsupported':
      return t('当前系统或显卡硬件暂不支持影音深度增强。')
    case 'av_enhance.error.module_missing':
      return t('尚未完成影音深度增强组件配置，请先一键配置所需组件。')
    case 'av_enhance.error.engine_busy':
      return t('本地计算引擎正在处理其他任务，请稍候片刻再试。')
    case 'av_enhance.error.job_already_running':
      return t('当前目录正在执行影音深度增强，请等待本轮完成或先暂停。')
    case 'av_enhance.error.stale_version':
      return t('任务状态刚刚发生变化，已为您刷新最新列表，请重新操作。')
    case 'av_enhance.error.not_found':
      return t('未找到对应的视频增强任务，可能已完成或被移除。')
    case 'av_enhance.error.chunk_out_of_order':
      return t('视频片段进度出现偏差，系统将自动校正，请稍后重试。')
    case 'av_enhance.error.not_initialized':
      return t('影音深度增强服务正在准备中，请稍候再试。')
    case 'av_enhance.error.internal':
    default:
      return t('影音深度增强操作未能完成，请稍后重试。')
  }
}

/** 内部阶段错误码 → 显式内联静态 t('...') 大白话映射 */
export function resolveAvEnhanceStageErrorLabel(errorCode: WeMMStageErrorCode): string {
  switch (errorCode) {
    case 'codec_error':
      return t('视频编码格式暂不支持，已自动跳过')
    case 'io_error':
      return t('视频文件读取异常，请检查磁盘连接')
    case 'disk_full':
      return t('磁盘剩余空间不足，已暂停以保护系统盘')
    case 'oom_error':
      return t('可用内存不足，已暂停处理')
    case 'vram_overflow':
      return t('显存占用过高，已自动降级保护')
    case 'timeout_recoverable':
      return t('当前片段处理超时，可点击重试')
    case 'process_crash':
      return t('本地分析进程意外中断，可点击重试')
    case 'module_uninstalled':
      return t('所需增强组件已卸载')
    case 'entitlement_downgraded':
      return t('超出当前版本体验范围')
    case 'cancelled':
      return t('已取消处理')
    case 'none':
    default:
      return ''
  }
}

export function resolveExecutionModeLabel(
  mode: ResolvedWeMMConfig['executionMode'] | undefined
): string {
  switch (mode) {
    case 'wave_batched_swap':
      return t('双阶段全量增强模式')
    case 'stage2_only_gpu':
      return t('音画联合检索模式')
    case 'paused_vram_busy':
      return t('显存紧张等待恢复')
    case 'cpu_stage2_only':
      return t('低功耗兼容模式')
    case 'unsupported':
    default:
      return t('当前设备暂不支持')
  }
}

/** 生成用户可见大白话诊断摘要（严禁泄露任何工程黑话或内部错误码） */
export function buildPlainLanguageDiagnosticSummary(params: {
  guideState: AvEnhanceGuideState
  executionMode?: ResolvedWeMMConfig['executionMode']
  isQuarantined?: boolean
  degradedSingleRouteCount?: number
  pendingVideoCount?: number
}): string {
  const parts: string[] = [
    t('影音深度增强状态：{mode}', { mode: resolveExecutionModeLabel(params.executionMode) }),
    t('待增强视频数：{count}', { count: params.pendingVideoCount ?? 0 })
  ]
  if (params.isQuarantined) {
    parts.push(t('显卡加速通道当前处于安全保护隔离状态，建议重启本地计算引擎'))
  }
  if ((params.degradedSingleRouteCount ?? 0) > 0) {
    parts.push(
      t('近期检索降级保护触发次数：{count}', { count: params.degradedSingleRouteCount ?? 0 })
    )
  }
  return parts.join('；')
}

export function resolveModulePlainName(moduleId: WeMMModuleId): string {
  switch (moduleId) {
    case STAGE2_MODULE_ID:
      return t('音画联合检索组件')
    case STAGE3_MODULE_ID:
      return t('原生视频理解组件')
    default:
      return t('影音增强组件')
  }
}

export function resolveModulePlainDescription(moduleId: WeMMModuleId): string {
  switch (moduleId) {
    case STAGE2_MODULE_ID:
      return t('支持按画面氛围、背景音乐、音效与口播内容联合搜索视频片段')
    case STAGE3_MODULE_ID:
      return t('深度理解视频镜头运动、情绪氛围与完整剧情，生成精细内容摘要')
    default:
      return t('提升视频画面与声音的综合检索理解能力')
  }
}

export function getModuleManifestBytes(
  moduleId: WeMMModuleId,
  modules: PluginModuleItem[]
): number {
  const found = modules.find(m => m.id === moduleId)
  if (found) {
    if (Array.isArray(found.resources) && found.resources.length > 0) {
      const sum = found.resources.reduce(
        (acc, r) =>
          acc +
          (typeof r.expected_bytes === 'number' && r.expected_bytes > 0 ? r.expected_bytes : 0),
        0
      )
      if (sum > 0) return sum
    }
    if (typeof found.total_bytes === 'number' && found.total_bytes > 0) return found.total_bytes
  }
  return FALLBACK_MODULE_BYTES[moduleId] ?? 0
}

export function formatBytesToGb(bytes: number): string {
  return !Number.isFinite(bytes) || bytes <= 0 ? '0.00 GB' : `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s'
  return bytesPerSec >= 1024 * 1024
    ? `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
    : `${Math.round(bytesPerSec / 1024)} KB/s`
}

export function formatSecToTimestamp(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0))
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`
}

export function detectNonWindowsPlatform(platformOverride?: string): boolean {
  if (typeof platformOverride === 'string' && platformOverride.trim().length > 0) {
    return platformOverride.toLowerCase() !== 'win32'
  }
  if (typeof window !== 'undefined') {
    const p = (window as any).electronAPI?.platform
    if (typeof p === 'string' && p.length > 0) return p.toLowerCase() !== 'win32'
  }
  return false
}

export function resolveSetupErrorPlainHint(code: AvEnhanceSetupErrorCode | undefined): string {
  switch (code) {
    case 'ERR_DISK_SPACE_INSUFFICIENT':
      return t('磁盘剩余空间不足，请清理存储空间后重试。')
    case 'ERR_PROXY_AUTH_REQUIRED':
      return t('当前网络代理需要身份验证，请检查系统代理设置后重试。')
    case 'ERR_CHECKSUM_MISMATCH':
      return t('下载文件校验未通过，可能是网络波动或安全软件拦截所致，请点击重试。')
    case 'ERR_ENGINE_BINARY_MISSING':
      return t('尚未安装本地计算引擎，请先前往 AI 引擎设置完成安装。')
    case 'ERR_ENGINE_BUSY':
      return t('本地计算引擎正在处理其他任务，请稍候再试。')
    case 'ERR_LOCK_HELD':
    case 'ERR_LOCK_LOST':
      return t('另一项组件配置任务正在进行中，请稍候再试。')
    case 'ERR_PENDING_DELETE_LOCKED':
      return t('上次卸载的旧文件正等待系统释放，请重启应用后再试。')
    case 'ERR_UNINSTALL_BUSY':
      return t('增强组件正在运行中，请先暂停分析任务后再卸载。')
    case 'ERR_ENGINE_VERSION_TOO_LOW':
      return t('当前本地计算引擎版本偏低，请先更新应用后再配置。')
    case 'ERR_CANCELLED':
      return t('已取消本次组件配置。')
    case 'ERR_DOWNLOAD_FAILED':
    case 'ERR_RELEASE_INVALID':
    case 'ERR_MODELS_DIR_INVALID':
    case 'ERR_MIGRATION_IN_PROGRESS':
    case 'ERR_ENGINE_START_FAILED':
      return t('组件配置未能完成，请检查网络连接或安全软件拦截记录后点击重试。')
    default:
      return ''
  }
}

export type AvEnhanceQueueKind = 'stage2' | 'stage3'
export type AvEnhanceCompletionFilter = 'incomplete' | 'completed' | 'all'

export interface AvEnhanceSingleQueueCounts {
  incomplete: number
  completed: number
  total: number
  running: boolean
}

export interface AvEnhanceQueueCounts {
  stage2: AvEnhanceSingleQueueCounts
  stage3: AvEnhanceSingleQueueCounts
}

export function isItemCompletedForQueue(item: AvEnhanceItem, queue: AvEnhanceQueueKind): boolean {
  const status = queue === 'stage2' ? item.stage2Status : item.stage3Status
  return status === 'done' || status === 'skipped'
}

export interface AvEnhanceClearedWatermarks {
  stage2: number
  stage3: number
}

function getClearedWatermarkKey(workspaceId: string, queue: AvEnhanceQueueKind): string {
  return `firefly:av-enhance:cleared-completed:${workspaceId}:${queue}`
}

export function loadClearedCompletedWatermarks(workspaceId: string): AvEnhanceClearedWatermarks {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { stage2: 0, stage3: 0 }
  }
  const read = (queue: AvEnhanceQueueKind): number => {
    try {
      const raw = window.localStorage.getItem(getClearedWatermarkKey(workspaceId, queue))
      const parsed = raw ? Number(raw) : 0
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    } catch {
      return 0
    }
  }
  return { stage2: read('stage2'), stage3: read('stage3') }
}

export function saveClearedCompletedWatermark(
  workspaceId: string,
  queue: AvEnhanceQueueKind,
  watermarkTs: number
): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(getClearedWatermarkKey(workspaceId, queue), String(watermarkTs))
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function isItemClearedCompletedForQueue(
  item: AvEnhanceItem,
  queue: AvEnhanceQueueKind,
  clearedBeforeTs = 0
): boolean {
  if (clearedBeforeTs <= 0) return false
  if (!isItemCompletedForQueue(item, queue)) return false
  return (item.updatedAt ?? 0) <= clearedBeforeTs
}

export function computeAvEnhanceQueueCounts(
  items: AvEnhanceItem[],
  clearedWatermarks: AvEnhanceClearedWatermarks = { stage2: 0, stage3: 0 }
): AvEnhanceQueueCounts {
  const stage2: AvEnhanceSingleQueueCounts = {
    incomplete: 0,
    completed: 0,
    total: 0,
    running: false
  }
  const stage3: AvEnhanceSingleQueueCounts = {
    incomplete: 0,
    completed: 0,
    total: 0,
    running: false
  }
  for (const item of items) {
    if (!isItemClearedCompletedForQueue(item, 'stage2', clearedWatermarks.stage2)) {
      stage2.total += 1
      if (isItemCompletedForQueue(item, 'stage2')) {
        stage2.completed += 1
      } else {
        stage2.incomplete += 1
      }
    }
    if (item.stage2Status === 'processing') {
      stage2.running = true
    }

    if (!isItemClearedCompletedForQueue(item, 'stage3', clearedWatermarks.stage3)) {
      stage3.total += 1
      if (isItemCompletedForQueue(item, 'stage3')) {
        stage3.completed += 1
      } else {
        stage3.incomplete += 1
      }
    }
    if (item.stage3Status === 'processing') {
      stage3.running = true
    }
  }
  return { stage2, stage3 }
}

function getStage2ExecutionRank(item: AvEnhanceItem, isPro: boolean): number {
  if (item.stage2Status === 'processing') return 0
  if (item.stage2Status === 'done' || item.stage2Status === 'skipped') return 4
  const isLocked = item.stage2Status === 'locked_pro' || (!isPro && item.segIndex > 0)
  if (isLocked) return 3
  if (item.stage2Status === 'failed') return 2
  return 1
}

function getStage3ExecutionRank(item: AvEnhanceItem, isPro: boolean): number {
  if (item.stage3Status === 'processing') return 0
  if (item.stage3Status === 'done' || item.stage3Status === 'skipped') return 5
  const isLocked =
    item.stage3Status === 'locked_pro' ||
    item.stage2Status === 'locked_pro' ||
    (!isPro && item.segIndex > 0)
  if (isLocked) return 4
  if (item.stage3Status === 'failed') return 3
  if (item.stage2Status === 'done' && item.stage3Status === 'pending') return 1
  return 2
}

/**
 * 按真实分析执行顺序排序：
 * - 正在处理中置顶
 * - 可立即领取的排队项严格按 DAO `ORDER BY priority DESC, updated_at ASC, seg_index ASC` 排列
 * - 失败项与超出体验范围项排在待执行队列之后
 * - 已完成项按最近完成倒序排列
 */
export function sortAvEnhanceItemsByAnalysisOrder<T extends AvEnhanceItem>(
  items: T[],
  queue: AvEnhanceQueueKind,
  isPro: boolean
): T[] {
  return [...items].sort((a, b) => {
    const rankA =
      queue === 'stage2' ? getStage2ExecutionRank(a, isPro) : getStage3ExecutionRank(a, isPro)
    const rankB =
      queue === 'stage2' ? getStage2ExecutionRank(b, isPro) : getStage3ExecutionRank(b, isPro)
    if (rankA !== rankB) return rankA - rankB

    const doneRank = queue === 'stage2' ? 4 : 5
    if (rankA === 0 || rankA === doneRank) {
      const timeDiff = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      if (timeDiff !== 0) return timeDiff
      if (a.segIndex !== b.segIndex) return a.segIndex - b.segIndex
      return a.fileFingerprint.localeCompare(b.fileFingerprint)
    }

    if (queue === 'stage3' && rankA === 2) {
      const aS2Proc = a.stage2Status === 'processing' ? 0 : 1
      const bS2Proc = b.stage2Status === 'processing' ? 0 : 1
      if (aS2Proc !== bS2Proc) return aS2Proc - bS2Proc
    }

    const priDiff = (b.priority ?? 0) - (a.priority ?? 0)
    if (priDiff !== 0) return priDiff
    const updatedDiff = (a.updatedAt ?? 0) - (b.updatedAt ?? 0)
    if (updatedDiff !== 0) return updatedDiff
    if (a.segIndex !== b.segIndex) return a.segIndex - b.segIndex
    return a.fileFingerprint.localeCompare(b.fileFingerprint)
  })
}

export function filterAndSortAvEnhanceItems<T extends AvEnhanceItem>(
  items: T[],
  queue: AvEnhanceQueueKind,
  completionFilter: AvEnhanceCompletionFilter,
  isPro: boolean,
  clearedBeforeTs = 0
): T[] {
  const visible = items.filter(
    item => !isItemClearedCompletedForQueue(item, queue, clearedBeforeTs)
  )
  const filtered =
    completionFilter === 'all'
      ? visible
      : visible.filter(item =>
          completionFilter === 'completed'
            ? isItemCompletedForQueue(item, queue)
            : !isItemCompletedForQueue(item, queue)
        )
  return sortAvEnhanceItemsByAnalysisOrder(filtered, queue, isPro)
}
