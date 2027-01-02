import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow } from 'electron'
import {
  AnalysisQueueItem,
  MagikaFileCategory as MagikaCategory,
  MarkitdownBenchmark,
  Stage1Benchmark
} from '@firefly/types'
import {
  LogCategory,
  logger,
  PerformanceTimer,
  calculateFileFingerprint,
  cleanSmartName,
  normalizeFileExtension
} from '@firefly/shared'
import { createTimeoutError } from './analysis-error-classifier'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { resolveEffectiveAnalysisMode, type AnalysisMode } from '../../../config/analysis-mode'
import { FileProcessorService, DimensionAnalyzer, type FileInfoInput } from '@firefly/core-engine'
import type { IErrorRecoveryConfig } from '../types'
import type { WorkspaceAnalysisContext } from '../../system/workspace-analysis-context'
import type { loadIgnoreRules } from '../../analysis/analysis-ignore-service'
import type { AnydocResult } from '../../system/anydoc-service'
import { engineBridgeService } from '../../engine-bridge'
import { queueFtsSync } from '../fts-sync-hooks'

/**
 * Stage 1~2（CPU 阶段）执行结果判别联合类型
 */
export type CpuPhaseOutcome =
  | { outcome: 'proceed'; fingerprint: string; cpuSkipped: boolean }
  | {
      outcome: 'terminal'
      terminalKind: 'cache_hit' | 'simple' | 'empty' | 'failed' | 'skipped'
    }

/**
 * 不可变 Stage 1 中间产物（Wave 3a）：
 * 封装文件物理 stat、工作区锁定配置、真实指纹与复用基础数据，杜绝跨阶段共享可变局部变量。
 */
export interface Stage1Artifact {
  readonly item: AnalysisQueueItem
  readonly phase: 'cpu' | 'gpu' | 'all'
  readonly cpuSkipped: boolean
  readonly signal: AbortSignal | undefined
  readonly filePath: string
  readonly currentWorkspaceId: number
  readonly workspaceCtx: WorkspaceAnalysisContext
  readonly analysisMode: AnalysisMode
  readonly db: any
  readonly timer: PerformanceTimer
  readonly initialStage: number
  readonly currentStats: fs.Stats
  readonly rootWorkspaceDir: any
  readonly isPrivate: boolean
  readonly isSpeedy: boolean
  readonly language: string
  readonly existingWorkspaceFile: any
  readonly fileFingerprint: string
  readonly isLocallyAnalyzed: boolean
  readonly existingBasicData: {
    category?: any
    thumbnailPath?: string
    metadata?: any
    perception?: Record<string, any>
    content?: string
    ocr?: string
    lrc?: string
    asr?: string
  }
  readonly magikaCategory: MagikaCategory | null
  readonly enhancedFileType: string
  readonly enhancedSmartName: string
  readonly effectiveExt: string
  readonly effectiveVirtualPath: string
  readonly isImage: boolean
  readonly isNativeImage: boolean
  readonly stage1FingerprintMs: number
  readonly stage1LocalReuseMs: number
  readonly stage1CloudReuseMs: number
}

/** GPU 阶段入口上下文（由 Stage 1 在 phase === 'gpu' 提前分流产生） */
export interface Stage1GpuEntryContext {
  readonly item: AnalysisQueueItem
  readonly cpuSkipped: boolean
  readonly signal: AbortSignal | undefined
  readonly filePath: string
  readonly currentWorkspaceId: number
  readonly workspaceCtx: WorkspaceAnalysisContext
  readonly analysisMode: AnalysisMode
  readonly db: any
  readonly timer: PerformanceTimer
  readonly initialStage: number
  readonly currentStats: fs.Stats
  readonly rootWorkspaceDir: any
  readonly isSpeedy: boolean
  readonly language: string
}

/**
 * 不可变 Stage 2 中间产物（Wave 3a）：
 * 封装感知正文/元数据、缩略图、预检特征、Benchmark 与最终指纹，交由 Stage 2 落库与 Stage 3 消费。
 */
export interface Stage2Artifact {
  readonly fileFingerprint: string
  readonly anydocResult: AnydocResult
  readonly magikaCategory: MagikaCategory | null
  readonly magikaGroup: string | undefined
  readonly enhancedFileType: string
  readonly enhancedSmartName: string
  readonly effectiveExt: string
  readonly isImage: boolean
  readonly isAudioOrVideo: boolean
  readonly isVideo: boolean
  readonly canSkipContentExtraction: boolean
  readonly contentResult: { content: string; metadata: any }
  readonly thumbnailRelativePath: string | undefined
  readonly stage1Benchmark: Stage1Benchmark
  readonly markitdownBenchmark: MarkitdownBenchmark
  readonly stats: fs.Stats
  readonly preflightContext: any
  readonly omniDescription: string | undefined
  readonly cpuNameIsMachine: boolean
  readonly fileInfo: FileInfoInput
  readonly resolvedAuthor: string | null
  readonly seg0ChunksReplaced: boolean
}

export interface FileProcessorHost {
  getDependencies: () => {
    fileProcessor: FileProcessorService | undefined
    dimensionAnalyzer: DimensionAnalyzer | undefined
    errorRecoveryConfig: IErrorRecoveryConfig
  }
  updateItemStatus: (
    itemId: number,
    status: any,
    progress: number,
    error?: string,
    extra?: any
  ) => void
  pause: (options?: { byUser?: boolean; byQuota?: boolean }) => void
  collectAnalysisStats: (
    timer: PerformanceTimer,
    effectiveAnalysisMode?: AnalysisMode
  ) => Promise<any>
  getModelName: (modelId: string, mode: string) => string
  analyzeDirectoryContext: (
    directoryPath: string,
    force?: boolean,
    cacheOnly?: boolean
  ) => Promise<any>
  getCachedIsFreeUser: () => Promise<boolean>
  getCachedIgnoreRules: () => ReturnType<typeof loadIgnoreRules>
  selectWorkspaceFile: (workspaceId: number, filePath: string) => any
  saveCloudResultToDB: (
    item: AnalysisQueueItem,
    fileFingerprint: string,
    data: any,
    isCloudCache: boolean,
    workspaceId: number
  ) => Promise<void>
  handleEmptyFile: (item: AnalysisQueueItem, workspaceId: number) => Promise<void>
  applyMockResult: (itemId: number, filePath: string, workspaceId: number) => Promise<boolean>
  processFileRecursive: (
    item: AnalysisQueueItem,
    signal?: AbortSignal,
    phase?: 'cpu' | 'gpu' | 'all',
    cpuSkipped?: boolean
  ) => Promise<any>
  setFileAsrLease: (lease: { release(): void } | null) => void
}

/**
 * CPU 阶段耗时登记表（item.id → 毫秒）
 */
export const cpuPhaseElapsedMs = new Map<number, number>()

export function resolveRetagMediaKind(
  fileGroup: unknown
): 'image' | 'video' | 'audio' | 'document' | 'text' | 'code' | undefined {
  const raw =
    typeof fileGroup === 'string'
      ? fileGroup
      : fileGroup && typeof fileGroup === 'object'
        ? (fileGroup as { group?: string; label?: string }).group ||
          (fileGroup as { label?: string }).label
        : undefined
  const g = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (
    g === 'image' ||
    g === 'video' ||
    g === 'audio' ||
    g === 'document' ||
    g === 'text' ||
    g === 'code'
  ) {
    return g
  }
  return undefined
}

/**
 * 文件处理类
 * 处理单个文件的分析、缓存匹配和落库
 */

export function notifyFileAnalysisUpdated(
  filePath: string,
  fileFingerprint: string,
  source: string,
  status = 'completed'
): void {
  try {
    const { BrowserWindow } = require('electron')
    const windows = BrowserWindow.getAllWindows()
    if (windows && windows.length > 0) {
      windows.forEach((win: any) => {
        if (!win.isDestroyed()) {
          win.webContents.send('file-analysis-updated', {
            filePath,
            fileFingerprint,
            source,
            status
          })
        }
      })
    }
  } catch (err) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 广播 file-analysis-updated 失败(非致命):',
      err
    )
  }
}

export function createRetagCompletedHandler(filePath: string, fileFingerprint: string) {
  return (outcome: any) => {
    if (outcome && outcome.tags && outcome.tags.length > 0) {
      try {
        queueFtsSync(fileFingerprint)
      } catch (err) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 返送打标后同步 FTS 失败:', err)
      }
      notifyFileAnalysisUpdated(filePath, fileFingerprint, 'retag', 'completed')
    }
  }
}

/**
 * 当前是否已安装可用本地生成式 AI 引擎与语言模型（单一事实源）：
 * - 优先消费 `engineBridgeService.getSnapshot().setupState`（`needs_binary` / `needs_backend` / `needs_model` 均判不可用）；
 * - 兼容 `hasInstalledEngines === false`；
 * - 冷启动 `offline`（尚未建连）或 `ready` 保持 `true`，防止冷启 `stopped` 被误降 `simple`。
 */
export function getHasInstalledAiEngine(): boolean {
  const aiServiceMode =
    ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE') ?? 'local'
  if (aiServiceMode !== 'local') return true
  if (engineBridgeService?.hasInstalledEngines === false) return false
  const setupState = engineBridgeService?.getSnapshot?.()?.setupState
  if (
    setupState === 'needs_binary' ||
    setupState === 'needs_backend' ||
    setupState === 'needs_model'
  ) {
    return false
  }
  return true
}

/**
 * 获取当前能力感知型有效分析模式
 */
export function getEffectiveAnalysisMode(): AnalysisMode {
  return resolveEffectiveAnalysisMode(getHasInstalledAiEngine())
}

export function buildAppliedCapabilities(params: {
  ocrModelSize: 'tiny' | 'small'
  asrEffectivelyEnabled: boolean
  enableOfficeCover: boolean
  analysisStage: number
  isImage: boolean
  isVideo: boolean
  videoVisualAnalysisEnabled: boolean
  nsfwEffectivelyEnabled: boolean
  /** 调用方显式告知当前阶段是否存在缩略图（如 .dwg/.dxf/.stl 在 Stage 2/3 尚未补图时为 false，防止误置 visualTagsApplied=true） */
  hasThumbnail: boolean
  /** 视觉运行是否有效且有实质产出（未传时兼容 Stage 2 默认按 true 处理；Stage 3 串行路径传入 isVisualRunValid && hasVisualOutput，与 GPU 路径对称） */
  visualRunValid?: boolean
  /** 仅当渲染补图/设计视觉资产文件实际产出了视觉描述或维度标签时置 true（防假阳跳过后续补全） */
  hasRendererThumbnailVisualOutput?: boolean
}) {
  const embeddingProfile =
    ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE') || 'gemma_unified'
  const visualTagsApplied =
    (params.isImage && params.hasThumbnail && params.visualRunValid !== false) ||
    (params.isVideo && params.videoVisualAnalysisEnabled) ||
    Boolean(params.hasRendererThumbnailVisualOutput)
  return {
    ocrSize: params.ocrModelSize,
    asrApplied: params.asrEffectivelyEnabled,
    officeCoverApplied: params.enableOfficeCover,
    analysisStage: params.analysisStage,
    visualTagsApplied,
    nsfwApplied: params.nsfwEffectivelyEnabled && visualTagsApplied,
    embeddingProfile
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('Aborted')
    error.name = 'AbortError'
    throw error
  }
}

/** 压缩包/镜像等在 Windows 下易触发安全软件实时扫描或大跨度寻道的文件后缀 */
const HEAVY_FINGERPRINT_ARCHIVE_EXTS = new Set([
  '.rar',
  '.zip',
  '.7z',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.zst',
  '.iso',
  '.dmg',
  '.cab',
  '.wim'
])

/** 分卷压缩包后缀（如 .r00/.z01/.001） */
const SPLIT_ARCHIVE_EXT_RE = /^\.(?:r\d{2}|z\d{2}|\d{3})$/

const FINGERPRINT_LARGE_FILE_BYTES = 50 * 1024 * 1024
const FINGERPRINT_HUGE_FILE_BYTES = 500 * 1024 * 1024
const HEAVY_FINGERPRINT_MAX_CONCURRENCY = 2

let activeHeavyFingerprintCount = 0
const heavyFingerprintWaiters: Array<() => void> = []

function drainHeavyFingerprintWaiters(): void {
  while (
    activeHeavyFingerprintCount < HEAVY_FINGERPRINT_MAX_CONCURRENCY &&
    heavyFingerprintWaiters.length > 0
  ) {
    const next = heavyFingerprintWaiters.shift()
    if (next) next()
  }
}

function createHeavySlotRelease(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    activeHeavyFingerprintCount = Math.max(0, activeHeavyFingerprintCount - 1)
    drainHeavyFingerprintWaiters()
  }
}

function acquireHeavyFingerprintSlot(signal?: AbortSignal): Promise<() => void> {
  throwIfAborted(signal)
  if (
    activeHeavyFingerprintCount < HEAVY_FINGERPRINT_MAX_CONCURRENCY &&
    heavyFingerprintWaiters.length === 0
  ) {
    activeHeavyFingerprintCount++
    return Promise.resolve(createHeavySlotRelease())
  }
  return new Promise<() => void>((resolve, reject) => {
    const onAbort = () => {
      const idx = heavyFingerprintWaiters.indexOf(grant)
      if (idx >= 0) heavyFingerprintWaiters.splice(idx, 1)
      const error = new Error('Aborted')
      error.name = 'AbortError'
      reject(error)
    }
    const grant = () => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        const error = new Error('Aborted')
        error.name = 'AbortError'
        reject(error)
        return
      }
      activeHeavyFingerprintCount++
      resolve(createHeavySlotRelease())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    heavyFingerprintWaiters.push(grant)
  })
}

function isArchiveExt(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return HEAVY_FINGERPRINT_ARCHIVE_EXTS.has(ext) || SPLIT_ARCHIVE_EXT_RE.test(ext)
}

export function isHeavyFingerprintTarget(filePath: string, fileSize: number): boolean {
  return fileSize >= FINGERPRINT_LARGE_FILE_BYTES || isArchiveExt(filePath)
}

/**
 * 按文件类型与体积动态分配 Stage 1 哈希超时预算：
 * - 大体积压缩包（>=50MB）或超大文件（>=500MB）：30s（防 Windows Defender / 机械硬盘大跨度寻道误超时）
 * - 常规压缩包或大文件（>=50MB）：15s
 * - 普通小文件：8s
 */
export function resolveFingerprintTimeoutMs(filePath: string, fileSize: number): number {
  const isArchive = isArchiveExt(filePath)
  if (
    fileSize >= FINGERPRINT_HUGE_FILE_BYTES ||
    (isArchive && fileSize >= FINGERPRINT_LARGE_FILE_BYTES)
  ) {
    return 30_000
  }
  if (isArchive || fileSize >= FINGERPRINT_LARGE_FILE_BYTES) {
    return 15_000
  }
  return 8_000
}

/**
 * Stage 1 文件指纹计算包装：
 * - 对压缩包/大文件施加并发度上限（2），避免多分卷压缩包同时抢占磁盘寻道与杀软扫描队列引发雪崩超时；
 * - 仅在拿到并发槽位后开始计算动态超时，并严格清理定时器；
 * - 响应 AbortSignal，删除/取消任务时立即中止等待。
 */
export async function calculateStage1FileFingerprint(
  filePath: string,
  fileSize: number,
  signal?: AbortSignal,
  hashFn: (targetPath: string) => Promise<string> = calculateFileFingerprint
): Promise<string> {
  throwIfAborted(signal)
  const releaseSlot = isHeavyFingerprintTarget(filePath, fileSize)
    ? await acquireHeavyFingerprintSlot(signal)
    : null

  // 获槽微任务间隙若已中止，立刻归还槽位并不再启动无意义的底层磁盘读取
  if (signal?.aborted) {
    releaseSlot?.()
    throwIfAborted(signal)
  }

  const timeoutMs = resolveFingerprintTimeoutMs(filePath, fileSize)
  const timeoutSec = Math.round(timeoutMs / 1000)

  let hashPromise: Promise<string>
  try {
    hashPromise = Promise.resolve(hashFn(filePath))
  } catch (err) {
    releaseSlot?.()
    throw err
  }

  if (releaseSlot) {
    // 槽位随底层 I/O 实际结束而释放，避免超时后孤儿读取继续并发堆积
    hashPromise.finally(releaseSlot).catch(() => {})
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null
  let onAbort: (() => void) | null = null

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        createTimeoutError(
          `文件哈希计算超时(${timeoutSec}s)，文件可能损坏、被占用或正在被安全软件扫描`
        )
      )
    }, timeoutMs)
  })

  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        if (signal.aborted) {
          const error = new Error('Aborted')
          error.name = 'AbortError'
          reject(error)
          return
        }
        onAbort = () => {
          const error = new Error('Aborted')
          error.name = 'AbortError'
          reject(error)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
    : null

  try {
    return await Promise.race(
      abortPromise ? [hashPromise, timeoutPromise, abortPromise] : [hashPromise, timeoutPromise]
    )
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export { sanitizeMagikaCategory } from './omni-category'

export function getEnhancedFileInfo(
  originalName: string,
  originalType: string,
  filePath: string,
  magikaCategory: MagikaCategory | null
): { fileType: string; smartName: string } {
  const diskExt = path.extname(filePath).toLowerCase().replace(/^\./, '')
  let fileType = normalizeFileExtension(diskExt || originalType)
  let smartName = originalName || path.basename(filePath) || '未知文件'

  // 仅当原文件无扩展名时，尝试使用 Magika 结果补全
  if (!diskExt && magikaCategory && typeof magikaCategory !== 'string') {
    // 仅当 Magika 结果可靠时才使用其扩展名
    const isMagikaReliable =
      magikaCategory.group &&
      magikaCategory.group !== 'unknown' &&
      (magikaCategory.score ?? 1) >= 0.6

    if (isMagikaReliable) {
      const magikaExt =
        magikaCategory.extensions && magikaCategory.extensions.length > 0
          ? magikaCategory.extensions[0]
          : magikaCategory.label

      if (magikaExt && magikaExt.trim() !== '') {
        const newExt = normalizeFileExtension(magikaExt)

        // Only update if it's not a generic fallback like "empty"
        if (newExt !== '.empty' && newExt !== '.' && newExt !== '') {
          fileType = newExt
        }
      }
    }
  }

  // 确保 smartName 的扩展名与最终确定的 fileType 一致，并防止产生重复后缀（如 .pdf.pdf）
  if (fileType) {
    const targetExt = fileType.startsWith('.') ? fileType : `.${fileType}`
    smartName = smartName
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim()
      .replace(/^[\s"'“”‘’`″‟′,，;；:：{_.\-]+/, '')
      .replace(/[\s"'“”‘’`″‟′,，;；:：}_.\-]+$/, '')

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const match = smartName.match(/\.[a-zA-Z0-9]+$/)
      if (match) {
        smartName = smartName.substring(0, match.index)
      } else {
        break
      }
    }
    smartName = cleanSmartName(smartName, originalName || path.basename(filePath)).trim()
    smartName = smartName + targetExt
  } else {
    smartName = cleanSmartName(smartName, originalName || path.basename(filePath)).trim()
  }
  return { fileType, smartName }
}
