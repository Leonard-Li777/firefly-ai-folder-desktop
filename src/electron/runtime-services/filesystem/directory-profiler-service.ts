/**
 * 主进程目录探测与场景画像服务 (Directory Profiler Service)
 *
 * 核心目标：
 * 1. 非阻塞快速嗅探：限定 Max Depth = 2，硬退出条件 (300 文件或 60ms 时间盒)；
 * 2. 扩充黑名单目录阻断：避免深入 node_modules、.git、target 等超大工程目录；
 * 3. 优先级正确的置信度数学判据：绝对多数类（图片>=60%、文档>=50%）优先，消除视频低门槛抢占问题；
 * 4. 悲观防穿透与 I/O 硬超时：遭遇空目录、权限拒绝、网络盘断链时安全返回 partial 结果或 confidence: 0，杜绝拖死主进程。
 */

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type {
  WorkspaceConfigIntent,
  SampledFileStemCount,
  DirectoryMediaSizeProfile
} from '@firefly/types'
import {
  DEFAULT_DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD,
  DEFAULT_DIRECTORY_PROFILER_TIMEOUT_MS,
  LogCategory,
  logger,
  extensionFromFileName,
  getFileCategory,
  normalizeProfileCategoryKey,
  normalizeForCache,
  stripTrailingSlash,
  FileCategory,
  SHORTCUT_LINK_EXTENSIONS
} from '@firefly/shared'
import type { OmniFsProfileRequest, OmniFsProfileResponse } from '../../services/omni-client-base'

/**
 * 常见黑名单目录名称 (小写比较，无条件跳过)
 * [RV-05] 补充 Monorepo 大型工程缓存：target-runs（Rust 热编译缓存）、
 * .worktrees（Git 多 worktree 根目录）、dist-electron（Electron 构建产物）
 */
export const IGNORED_DIRECTORY_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '$recycle.bin',
  'system volume information',
  '__pycache__',
  '.venv',
  'venv',
  '.cargo',
  'target',
  'target-runs',
  'dist',
  'dist-electron',
  'build',
  'out',
  '.next',
  '.nuxt',
  'pods',
  '.idea',
  '.vscode',
  '.trash',
  '.ds_store',
  '.worktrees'
])

/**
 * 文档与文本类扩展名
 */
export const DOCUMENT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'csv',
  'json',
  'xml',
  'html',
  'htm',
  'epub',
  'mobi',
  'chm',
  'rtf',
  'log',
  'tex',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'rs',
  'java',
  'c',
  'cpp',
  'h',
  'hpp',
  'cs',
  'go',
  'rb',
  'php',
  'sql',
  'sh',
  'bash',
  'ps1',
  'bat',
  'cmd',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env'
])

/**
 * 图片与视觉类扩展名
 */
export const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'tiff',
  'tif',
  'heic',
  'heif',
  'avif',
  'raw',
  'cr2',
  'cr3',
  'nef',
  'arw',
  'dng',
  'psd',
  'ai',
  'eps',
  'sketch',
  'xd',
  'fig'
])

/**
 * 视频与影视类扩展名
 */
export const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mkv',
  'mov',
  'avi',
  'wmv',
  'flv',
  'webm',
  'm4v',
  'rmvb',
  'rm',
  '3gp',
  'ts',
  'mpg',
  'mpeg',
  'vob',
  'm2ts',
  'mts'
])

/**
 * 安装包与可执行程序类扩展名
 */
export const INSTALLER_EXTENSIONS = new Set([
  'exe',
  'msi',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'apk',
  'appx',
  'msix'
])

/**
 * 压缩与归档包类扩展名
 */
export const ARCHIVE_EXTENSIONS = new Set([
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'bz2',
  'xz',
  'zst',
  'tgz',
  'iso',
  'cab'
])

/**
 * 快捷方式与链接类扩展名 (统一源自 file-extension-policies.json SSOT)
 */
export const SHORTCUT_EXTENSIONS = new Set(
  Array.from(SHORTCUT_LINK_EXTENSIONS).map(e => e.replace(/^\./, ''))
)

/**
 * 音频与音乐类扩展名
 */
export const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'flac',
  'aac',
  'ogg',
  'm4a',
  'ape',
  'wma',
  'opus',
  'dsf',
  'dff'
])

/**
 * 探测统计结果
 */
export interface DirectoryProfileStats {
  totalSampled: number
  directoryPath?: string
  observedEntryNames?: string[]
  docCount: number
  imageCount: number
  videoCount: number
  otherCount: number
  installerCount?: number
  executableCount?: number
  archiveCount?: number
  shortcutCount?: number
  audioCount?: number
  codeCount?: number
  countsByExt?: Record<string, number>
  categoryCounts?: Record<string, number>
  topExtensions: Array<{ ext: string; count: number }>
  /** 按扩展名均衡抽样的代表性文件名（带扩展名、不含路径） */
  representativeFileNames?: string[]
  sampledFileNames?: SampledFileStemCount[]
  sampledSubDirNames?: string[]
  /** L0 体积分位数画像（视频/音频/PDF 抽样 stat 聚合） */
  mediaSizeProfile?: DirectoryMediaSizeProfile
  /** 实际命中的目录扫描数据源（Omni Everything IPC / Omni Rust Fast-Walk / 本地 Node BFS） */
  scanSource?: 'everything' | 'fast_walk' | 'node_bfs'
  durationMs: number
  hitTimeBudget: boolean
}

/** 供 Stage B L1 媒体头采样复用的短生命周期样本路径条目 */
export interface CachedSamplePathEntry {
  readonly filePath: string
  readonly size?: number
}

const L0_MIN_REMAINING_BUDGET_MS = 15
const L0_MAX_PER_MODALITY = 15
const L0_MAX_TOTAL_FILES = 30
const L0_CONCURRENCY = 4
const L0_MIN_SAMPLE_COUNT = 3
const LARGE_VIDEO_THRESHOLD_BYTES = 400 * 1024 * 1024
const SMALL_VIDEO_THRESHOLD_BYTES = 150 * 1024 * 1024
const LARGE_AUDIO_THRESHOLD_BYTES = 25 * 1024 * 1024

const OBSERVED_ENTRY_DEPTH0_CAP = 80
const OBSERVED_ENTRY_DEPTH1_CAP = 48

const SAMPLE_PATH_CACHE_MAX_DIRS = 16
const SAMPLE_PATH_CACHE_MAX_FILES_PER_DIR = 8
const SAMPLE_PATH_CACHE_TTL_MS = 30_000

/** 独立样本路径短 TTL LRU 缓存（仅 Stage A 写入、Stage B 只读消费，与 L1 结果缓存严格隔离） */
const samplePathCache = new Map<
  string,
  { entries: readonly CachedSamplePathEntry[]; cachedAt: number }
>()

function getSamplePathCacheKey(dirPath: string): string {
  return normalizeForCache(stripTrailingSlash(dirPath))
}

function hashDirKey(normalizedKey: string): string {
  return crypto.createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12)
}

function setCachedSamplePaths(dirPath: string, entries: readonly CachedSamplePathEntry[]): void {
  const key = getSamplePathCacheKey(dirPath)
  if (samplePathCache.has(key)) {
    samplePathCache.delete(key)
  } else if (samplePathCache.size >= SAMPLE_PATH_CACHE_MAX_DIRS) {
    const oldestKey = samplePathCache.keys().next().value
    if (oldestKey !== undefined) {
      samplePathCache.delete(oldestKey)
    }
  }
  samplePathCache.set(key, { entries, cachedAt: Date.now() })
}

/**
 * 读取指定目录在短 TTL 窗口内缓存的样本文件路径（供 Stage B L1 复用，避免重复遍历目录）
 */
export function getCachedSamplePaths(
  dirPath: string
): ReadonlyArray<CachedSamplePathEntry> | undefined {
  const key = getSamplePathCacheKey(dirPath)
  const hit = samplePathCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.cachedAt > SAMPLE_PATH_CACHE_TTL_MS) {
    samplePathCache.delete(key)
    return undefined
  }
  // 刷新 LRU 顺序
  samplePathCache.delete(key)
  samplePathCache.set(key, hit)
  return hit.entries
}

function computeMedian(sortedAsc: readonly number[]): number {
  const len = sortedAsc.length
  const mid = Math.floor(len / 2)
  return len % 2 === 1 ? sortedAsc[mid] : Math.round((sortedAsc[mid - 1] + sortedAsc[mid]) / 2)
}

function computeP90(sortedAsc: readonly number[]): number {
  const idx = Math.min(sortedAsc.length - 1, Math.floor((sortedAsc.length - 1) * 0.9))
  return sortedAsc[idx]
}

/**
 * 画像推断输出结果
 */
export interface DirectoryProfileResult {
  detectedIntent: WorkspaceConfigIntent
  confidence: number // 0.0 ~ 1.0
  stats: DirectoryProfileStats
}

/**
 * 纯算法探测器 (DirectoryProfiler)
 */
export class DirectoryProfiler {
  private readonly maxDepth: number
  private readonly maxFiles: number
  private readonly hasExplicitMaxFiles: boolean
  private readonly timeBudgetMs: number
  private readonly hasExplicitTimeBudget: boolean
  private readonly adaptiveMinSamples?: number
  private readonly useOmniFastScan: boolean
  private readonly omniProfileProvider?: (
    req: OmniFsProfileRequest
  ) => Promise<OmniFsProfileResponse | null>

  constructor(options?: {
    maxDepth?: number
    maxFiles?: number
    timeBudgetMs?: number
    adaptiveMinSamples?: number
    useOmniFastScan?: boolean
    omniProfileProvider?: (req: OmniFsProfileRequest) => Promise<OmniFsProfileResponse | null>
  }) {
    this.maxDepth = options?.maxDepth ?? 2
    this.hasExplicitMaxFiles = options?.maxFiles !== undefined
    this.maxFiles = options?.maxFiles ?? 300
    this.hasExplicitTimeBudget = options?.timeBudgetMs !== undefined
    this.timeBudgetMs = options?.timeBudgetMs ?? DEFAULT_DIRECTORY_PROFILER_TIMEOUT_MS
    this.adaptiveMinSamples = options?.adaptiveMinSamples
    this.useOmniFastScan = options?.useOmniFastScan ?? true
    this.omniProfileProvider = options?.omniProfileProvider
  }

  /**
   * 从全局配置中心解析目录画像总时间预算（默认 1500ms）；
   * 显式传入的 overrideOptions / constructor.timeBudgetMs 优先于配置中心。
   */
  private async resolveTimeBudgetMs(explicit?: number): Promise<number> {
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return Math.floor(explicit)
    }
    if (this.hasExplicitTimeBudget) {
      return Math.floor(this.timeBudgetMs)
    }
    try {
      const { ConfigOrchestrator } = await import('../../config/config-orchestrator')
      const configured = ConfigOrchestrator.getInstance().getValue<number>(
        'DIRECTORY_PROFILER_TIMEOUT_MS'
      )
      if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 100) {
        return Math.floor(configured)
      }
    } catch {
      // 纯 Node/单测环境无 Electron 上下文时回退 SSOT 默认值
    }
    return DEFAULT_DIRECTORY_PROFILER_TIMEOUT_MS
  }

  /**
   * 尝试通过 Omni 双轨高速端点（POST /api/v1/fs/profile：Everything IPC 优先 + Rust 并行分层 BFS 降轨）
   * 完成目录画像采样；Omni 未就绪、超时或异常时返回 null 由调用方零感知回退本地 Node BFS。
   */
  private async tryOmniFastProfile(
    req: OmniFsProfileRequest
  ): Promise<OmniFsProfileResponse | null> {
    if (!this.useOmniFastScan) return null
    try {
      if (this.omniProfileProvider) {
        return await this.omniProfileProvider(req)
      }
      // 单元测试环境下未注入 omniProfileProvider 时直接回退本地 Node BFS，
      // 避免首次动态加载 omni-client/omni-service 模块图拖慢轻量画像单测耗时。
      if (process.env.VITEST) {
        return null
      }
      const { omniClient } = await import('../../services/omni-client')
      return await omniClient.profileDirectoryFastFs(req)
    } catch (err) {
      logger.warn(
        LogCategory.FILE,
        `[DirectoryProfiler] Omni 双轨高速画像失败，已回退本地 Node BFS: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    }
  }

  /**
   * 将 Omni 双轨端点返回的精简画像聚合为标准 DirectoryProfileResult，
   * 复用本地分类口径、词干清洗与 L0/L1 缓存，零额外磁盘 stat 开销。
   */
  private buildResultFromOmniProfile(
    targetPath: string,
    resp: OmniFsProfileResponse,
    startTime: number
  ): DirectoryProfileResult {
    let docCount = 0
    let imageCount = 0
    let videoCount = 0
    let audioCount = 0
    let archiveCount = 0
    let codeCount = 0
    let executableCount = 0
    let shortcutCount = 0
    let otherCount = 0

    const countsByExt: Record<string, number> = {}
    let extTotal = 0
    for (const [rawExt, rawCount] of Object.entries(resp.countsByExt ?? {})) {
      const extNoDot = rawExt.replace(/^\./, '').toLowerCase()
      const count = Number(rawCount)
      if (!extNoDot || !Number.isFinite(count) || count <= 0) continue
      countsByExt[extNoDot] = (countsByExt[extNoDot] ?? 0) + count
      extTotal += count

      const category = getFileCategory(`sample.${extNoDot}`)
      if (INSTALLER_EXTENSIONS.has(extNoDot)) {
        executableCount += count
      } else if (category === FileCategory.IMAGE) {
        imageCount += count
      } else if (category === FileCategory.VIDEO) {
        videoCount += count
      } else if (category === FileCategory.AUDIO || AUDIO_EXTENSIONS.has(extNoDot)) {
        audioCount += count
      } else if (category === FileCategory.CODE) {
        codeCount += count
        docCount += count
      } else if (
        category === FileCategory.DOCUMENT ||
        category === FileCategory.OFFICE ||
        category === FileCategory.TEXT ||
        category === FileCategory.EBOOK ||
        DOCUMENT_EXTENSIONS.has(extNoDot)
      ) {
        docCount += count
      } else if (category === FileCategory.EXECUTABLE) {
        executableCount += count
      } else if (category === FileCategory.ARCHIVE || ARCHIVE_EXTENSIONS.has(extNoDot)) {
        archiveCount += count
      } else if (SHORTCUT_EXTENSIONS.has(extNoDot)) {
        shortcutCount += count
      } else {
        otherCount += count
      }
    }

    const totalSampled = Math.max(resp.totalSampled ?? 0, extTotal)
    if (totalSampled > extTotal) {
      otherCount += totalSampled - extTotal
    }

    const rawStemFrequency = new Map<string, number>()
    const reservoirByCategory = new Map<string, string[]>()
    for (const fileName of resp.sampledFileNames ?? []) {
      const extWithDot = extensionFromFileName(fileName, { withDot: true })
      const dotIdx = extWithDot ? fileName.toLowerCase().lastIndexOf(extWithDot) : -1
      const baseStem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName
      const cleanedStem = this.cleanFileNameStem(baseStem)
      if (cleanedStem) {
        rawStemFrequency.set(cleanedStem, (rawStemFrequency.get(cleanedStem) ?? 0) + 1)
      }
      const catBucketKey = normalizeProfileCategoryKey(getFileCategory(fileName))
      const list = reservoirByCategory.get(catBucketKey) ?? []
      if (list.length < 5 && !list.includes(fileName)) {
        list.push(fileName)
        reservoirByCategory.set(catBucketKey, list)
      }
    }

    const sampledSubDirNames: string[] = []
    for (const rawDirName of resp.topLevelSubDirNames ?? []) {
      if (sampledSubDirNames.length >= 12) break
      const cleaned = this.cleanFileNameStem(rawDirName) || rawDirName.trim().slice(0, 24)
      if (cleaned && !sampledSubDirNames.includes(cleaned)) {
        sampledSubDirNames.push(cleaned)
      }
    }

    // 直接利用 Omni 返回的媒体候选体积构造 L0 mediaSizeProfile 并写入 L1 样本路径缓存（零额外 stat）
    const videoCandidates: Array<{ filePath: string; size: number }> = []
    const audioCandidates: Array<{ filePath: string; size: number }> = []
    const pdfCandidates: Array<{ filePath: string; size: number }> = []
    const imageCandidates: Array<{ filePath: string; size: number }> = []
    for (const cand of resp.mediaCandidates ?? []) {
      const extNoDot = (cand.ext ?? '').replace(/^\./, '').toLowerCase()
      const entry = { filePath: cand.path, size: Math.max(0, Number(cand.size) || 0) }
      if (extNoDot === 'pdf') {
        pdfCandidates.push(entry)
      } else if (VIDEO_EXTENSIONS.has(extNoDot)) {
        videoCandidates.push(entry)
      } else if (AUDIO_EXTENSIONS.has(extNoDot)) {
        audioCandidates.push(entry)
      } else if (IMAGE_EXTENSIONS.has(extNoDot)) {
        imageCandidates.push(entry)
      }
    }

    const videoSizes = videoCandidates.slice(0, L0_MAX_PER_MODALITY).map(c => c.size)
    const audioSizes = audioCandidates.slice(0, L0_MAX_PER_MODALITY).map(c => c.size)
    const pdfSizes = pdfCandidates.slice(0, L0_MAX_PER_MODALITY).map(c => c.size)
    const sampledStatCount = videoSizes.length + audioSizes.length + pdfSizes.length
    let mediaSizeProfile: DirectoryMediaSizeProfile | undefined
    if (sampledStatCount > 0) {
      const profile: {
        sampledStatCount: number
        videoSampleCount: number
        videoMedianBytes?: number
        videoP90Bytes?: number
        largeVideoRatio?: number
        smallVideoRatio?: number
        audioSampleCount: number
        audioMedianBytes?: number
        largeAudioRatio?: number
        pdfSampleCount: number
        pdfMedianBytes?: number
      } = {
        sampledStatCount,
        videoSampleCount: videoSizes.length,
        audioSampleCount: audioSizes.length,
        pdfSampleCount: pdfSizes.length
      }
      if (videoSizes.length >= L0_MIN_SAMPLE_COUNT) {
        videoSizes.sort((a, b) => a - b)
        profile.videoMedianBytes = computeMedian(videoSizes)
        profile.videoP90Bytes = computeP90(videoSizes)
        profile.largeVideoRatio =
          videoSizes.filter(s => s >= LARGE_VIDEO_THRESHOLD_BYTES).length / videoSizes.length
        profile.smallVideoRatio =
          videoSizes.filter(s => s <= SMALL_VIDEO_THRESHOLD_BYTES).length / videoSizes.length
      }
      if (audioSizes.length >= L0_MIN_SAMPLE_COUNT) {
        audioSizes.sort((a, b) => a - b)
        profile.audioMedianBytes = computeMedian(audioSizes)
        profile.largeAudioRatio =
          audioSizes.filter(s => s >= LARGE_AUDIO_THRESHOLD_BYTES).length / audioSizes.length
      }
      if (pdfSizes.length >= L0_MIN_SAMPLE_COUNT) {
        pdfSizes.sort((a, b) => a - b)
        profile.pdfMedianBytes = computeMedian(pdfSizes)
      }
      mediaSizeProfile = profile
    }

    const l1Buckets = [
      { items: videoCandidates, count: videoCount },
      { items: imageCandidates, count: imageCount },
      { items: audioCandidates, count: audioCount },
      { items: pdfCandidates, count: countsByExt['pdf'] ?? 0 }
    ]
      .filter(b => b.items.length > 0)
      .sort((a, b) => b.count - a.count)

    const cachedEntries: CachedSamplePathEntry[] = []
    const cursors = l1Buckets.map(() => 0)
    while (cachedEntries.length < SAMPLE_PATH_CACHE_MAX_FILES_PER_DIR) {
      let progressed = false
      for (let bIdx = 0; bIdx < l1Buckets.length; bIdx++) {
        if (cachedEntries.length >= SAMPLE_PATH_CACHE_MAX_FILES_PER_DIR) break
        const bucket = l1Buckets[bIdx]
        const cur = cursors[bIdx]
        if (cur < bucket.items.length) {
          const item = bucket.items[cur]
          cursors[bIdx] = cur + 1
          cachedEntries.push({ filePath: item.filePath, size: item.size })
          progressed = true
        }
      }
      if (!progressed) break
    }
    if (cachedEntries.length > 0) {
      setCachedSamplePaths(targetPath, cachedEntries)
    }

    const topExtensions = Object.entries(countsByExt)
      .map(([ext, count]) => ({ ext, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)

    const sampledFileNames: SampledFileStemCount[] = Array.from(rawStemFrequency.entries())
      .map(([stem, count]) => ({ stem, count }))
      .sort((a, b) => b.count - a.count || a.stem.localeCompare(b.stem))
      .slice(0, 24)

    const representativeFileNames: string[] = []
    for (const list of reservoirByCategory.values()) {
      representativeFileNames.push(...list)
    }

    const scanSource: 'everything' | 'fast_walk' =
      resp.source === 'everything' ? 'everything' : 'fast_walk'

    const stats: DirectoryProfileStats = {
      totalSampled,
      directoryPath: targetPath,
      observedEntryNames: resp.observedEntryNames ?? [],
      docCount,
      imageCount,
      videoCount,
      otherCount,
      installerCount: executableCount,
      executableCount,
      archiveCount,
      shortcutCount,
      audioCount,
      codeCount,
      countsByExt,
      categoryCounts: {
        installer: executableCount,
        executable: executableCount,
        archive: archiveCount,
        shortcut: shortcutCount,
        doc: docCount,
        code: codeCount,
        image: imageCount,
        video: videoCount,
        audio: audioCount,
        other: otherCount
      },
      topExtensions,
      sampledFileNames,
      representativeFileNames,
      sampledSubDirNames,
      ...(mediaSizeProfile ? { mediaSizeProfile } : {}),
      scanSource,
      durationMs: Math.max(Date.now() - startTime, resp.durationMs ?? 0),
      hitTimeBudget: resp.hitTimeBudget === true
    }

    const { detectedIntent, confidence } = this.deriveIntentFromStats(stats)
    return { detectedIntent, confidence, stats }
  }

  /**
   * 从全局配置中心解析自适应深度下钻的文件数阈值（默认 3000）；
   * 使用按需动态导入，避免纯单元测试环境在未 mock electron 时引入 electron-conf 报错。
   */
  private async resolveAdaptiveMinSamples(explicit?: number): Promise<number> {
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return Math.floor(explicit)
    }
    if (
      typeof this.adaptiveMinSamples === 'number' &&
      Number.isFinite(this.adaptiveMinSamples) &&
      this.adaptiveMinSamples > 0
    ) {
      return Math.floor(this.adaptiveMinSamples)
    }
    try {
      const { ConfigOrchestrator } = await import('../../config/config-orchestrator')
      const configured = ConfigOrchestrator.getInstance().getValue<number>(
        'DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD'
      )
      if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
        return Math.floor(configured)
      }
    } catch {
      // 纯 Node/单测环境无 Electron 上下文时回退 SSOT 默认值
    }
    return DEFAULT_DIRECTORY_PROFILER_ADAPTIVE_THRESHOLD
  }

  /**
   * 清洗文件名并提取标准化词干 (Spec §2.3.2)
   * 剥离：① 日期/时间戳；② UUID/长十六进制串；③ 副本括号与末尾连续数字序号；截断 24 字符
   */
  private cleanFileNameStem(rawStem: string): string | null {
    if (!rawStem || typeof rawStem !== 'string') return null
    let s = rawStem.trim()
    if (!s) return null

    // 剥离两端常见括号与中英文标点
    s = s.replace(/^[\s\[\]()（）【】_.-]+|[\s\[\]()（）【】_.-]+$/g, '')
    if (!s) return null

    // 剥离日期前缀或后缀 (如 2026-11-12, 20261112_ 等)
    s = s.replace(/^(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])[\s_-]*/i, '')
    s = s.replace(/[\s_-]*(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])$/i, '')

    // 剥离 UUID 或 长十六进制串
    s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
    s = s.replace(/[0-9a-f]{16,64}/gi, '')

    // 剥离副本括号与末尾序号 (如 (1), [2], _01, -副本)，采用无嵌套正则规避 ReDoS
    while (/[\s_-]*(?:副本|\(\d{1,4}\)|\[\d{1,4}\])$/i.test(s)) {
      s = s.replace(/[\s_-]*(?:副本|\(\d{1,4}\)|\[\d{1,4}\])$/i, '')
    }
    s = s.replace(/[\s_-]+\d{1,4}$/g, '')

    // 再次剥离边缘标点
    s = s.replace(/^[\s\[\]()（）【】_.-]+|[\s\[\]()（）【】_.-]+$/g, '')

    // 过滤纯符号、纯数字编号（如 000 / 001 / 002）或长度 < 2 的碎片，防止无意义数字占满 Stage B 语义窗口
    if (s.length < 2) return null
    if (/^\d+$/.test(s)) return null
    if (!/[a-zA-Z0-9\u4e00-\u9fa5]/.test(s)) return null

    return s.slice(0, 24)
  }

  /**
   * 异步广度优先遍历嗅探目录扩展名分布 (带硬超时竞速防护)
   */
  async profileDirectory(
    targetPath: string,
    overrideOptions?: {
      maxDepth?: number
      maxFiles?: number
      timeBudgetMs?: number
      adaptiveMinSamples?: number
    }
  ): Promise<DirectoryProfileResult> {
    const startTime = Date.now()
    const maxDepth = overrideOptions?.maxDepth ?? this.maxDepth
    // 自适应深度下钻参数：默认仅扫 2 层以控制大目录耗时；当调用方未显式锁死 maxDepth 且前 2 层累计样本不足全局配置阈值（默认 3000）时，
    // 在原有 timeBudgetMs 时间盒内逐层下钻（最多至第 5 层），避免深层嵌套目录（如网盘合集/微信目录）因前 2 层无文件而盲猜。
    const adaptiveMinSamples = await this.resolveAdaptiveMinSamples(
      overrideOptions?.adaptiveMinSamples
    )
    const adaptiveMaxDepth =
      overrideOptions?.maxDepth !== undefined ? maxDepth : Math.max(maxDepth, 5)
    const deferredQueueCap = 200
    let currentMaxDepth = maxDepth
    const maxFiles =
      overrideOptions?.maxFiles ??
      (this.hasExplicitMaxFiles ? this.maxFiles : Math.max(this.maxFiles, adaptiveMinSamples))
    const resolvedBudgetMs = await this.resolveTimeBudgetMs(overrideOptions?.timeBudgetMs)

    // 快轨：优先调用 Omni 双轨目录画像端点（Everything IPC 优先 + Rust 多线程分层 BFS 降轨），
    // Omni 未就绪、超时或返回错误时自动回落下方本地 Node BFS 兜底。
    const omniResp = await this.tryOmniFastProfile({
      dir: targetPath,
      maxDepth,
      adaptiveMaxDepth,
      adaptiveMinSamples,
      maxFiles,
      timeBudgetMs: resolvedBudgetMs
    })
    if (omniResp && !omniResp.error && (omniResp.totalSampled > 0 || !omniResp.hitTimeBudget)) {
      return this.buildResultFromOmniProfile(targetPath, omniResp, startTime)
    }

    const elapsedAfterOmni = Date.now() - startTime
    const timeBudgetMs = Math.max(
      Math.min(resolvedBudgetMs, 500),
      resolvedBudgetMs - elapsedAfterOmni
    )
    // 冷盘/新建目录并发全量同步时，根层首次 readdir 可能超过单次预算；若尚未采到任何样本，
    // 允许最长等待 2000ms 完成根层读取（已有样本后仍按 timeBudgetMs 及时收口，不拖慢热盘）
    const coldStartBudgetMs =
      overrideOptions?.timeBudgetMs !== undefined ? timeBudgetMs : Math.max(timeBudgetMs, 2000)
    const extensionCounts = new Map<string, number>()
    const rawStemFrequency = new Map<string, number>()
    // 每种文件类型使用蓄水池抽样，随机保留最多 5 条带扩展名代表性文件名
    const reservoirByCategory = new Map<string, { items: string[]; seen: number }>()

    let docCount = 0
    let imageCount = 0
    let videoCount = 0
    let audioCount = 0
    let archiveCount = 0
    let codeCount = 0
    let executableCount = 0
    let shortcutCount = 0
    let otherCount = 0
    let totalSampled = 0
    let hitTimeBudget = false
    const sampledSubDirNames: string[] = []
    const observedDepth0 = new Set<string>()
    const observedDepth1 = new Set<string>()
    const subtreeSampledCounts = new Map<string, number>()
    let perSubtreeQuota = maxFiles
    // L0 / L1 候选文件路径池（按模态限流，避免大目录内存膨胀）
    const candidateVideoPaths: string[] = []
    const candidateAudioPaths: string[] = []
    const candidatePdfPaths: string[] = []
    const candidateImagePaths: string[] = []

    // 内部实际执行遍历的异步任务
    const traverseTask = async (): Promise<void> => {
      const queue: Array<{ dirPath: string; depth: number; rootSubdirKey: string | null }> = [
        { dirPath: targetPath, depth: 0, rootSubdirKey: null }
      ]
      const deferredQueue: Array<{
        dirPath: string
        depth: number
        rootSubdirKey: string | null
      }> = []
      let filesProcessedSinceYield = 0

      while (true) {
        if (queue.length === 0) {
          // 当前深度层已扫完：若样本仍低于自适应阈值且还有更深层候选目录，在时间预算内放宽一层深度继续下钻
          if (
            totalSampled < adaptiveMinSamples &&
            deferredQueue.length > 0 &&
            currentMaxDepth < adaptiveMaxDepth &&
            Date.now() - startTime < timeBudgetMs
          ) {
            currentMaxDepth++
            const remaining: typeof deferredQueue = []
            for (const item of deferredQueue) {
              if (item.depth <= currentMaxDepth) {
                queue.push(item)
              } else {
                remaining.push(item)
              }
            }
            deferredQueue.length = 0
            deferredQueue.push(...remaining)
            if (queue.length === 0) break
          } else {
            break
          }
        }
        if (totalSampled >= maxFiles) {
          break
        }
        if (Date.now() - startTime >= timeBudgetMs) {
          hitTimeBudget = true
          break
        }

        const current = queue.shift()!
        if (!current) break

        // 若该顶层子树已达均衡采样配额，直接跳过避免单一海量素材子目录绑架全局画像
        if (
          current.rootSubdirKey &&
          (subtreeSampledCounts.get(current.rootSubdirKey) ?? 0) >= perSubtreeQuota
        ) {
          continue
        }

        let entries: fs.Dirent[]
        try {
          entries = await fs.promises.readdir(current.dirPath, { withFileTypes: true })
        } catch {
          // 遭遇权限拒绝、文件被占用或目录不存在时安全跳过
          continue
        }

        // 第 0 层预先统计有效顶层子目录数量并计算均衡采样配额，同时采集顶层子目录语义名称
        if (current.depth === 0) {
          let validTopLevelSubDirs = 0
          for (const e of entries) {
            if (e.isSymbolicLink() || !e.isDirectory()) continue
            const lower = e.name.toLowerCase()
            if (IGNORED_DIRECTORY_NAMES.has(lower) || lower.startsWith('.')) continue
            validTopLevelSubDirs++
            if (sampledSubDirNames.length < 12) {
              const cleanedDirName = this.cleanFileNameStem(e.name) || e.name.trim().slice(0, 24)
              if (cleanedDirName && !sampledSubDirNames.includes(cleanedDirName)) {
                sampledSubDirNames.push(cleanedDirName)
              }
            }
          }
          if (validTopLevelSubDirs >= 2) {
            perSubtreeQuota = Math.max(40, Math.floor(maxFiles / Math.min(validTopLevelSubDirs, 6)))
          }
        }

        for (const entry of entries) {
          if (totalSampled >= maxFiles) break
          // 根层 entries 已读入内存，若因冷盘/并发扫描导致 readdir 耗时略超 timeBudgetMs，
          // 必须先完成本层内存采样（零额外磁盘 I/O），避免耗时等完 readdir 却 0 采样误判空目录
          const allowRootMemoryDrain = current.depth === 0 && totalSampled < maxFiles
          if (!allowRootMemoryDrain && Date.now() - startTime >= timeBudgetMs) {
            hitTimeBudget = true
            break
          }

          // 协作式调度：每处理 32 个条目让出事件循环微任务
          filesProcessedSinceYield++
          if (filesProcessedSinceYield >= 32) {
            filesProcessedSinceYield = 0
            await new Promise(r => setImmediate(r))
          }

          // 符号链接 / Windows Reparse Point 一律跳过，防止目录循环与网络映射死锁
          if (entry.isSymbolicLink()) {
            continue
          }

          // 在黑名单/隐藏目录跳过之前，顺手收集深度 0~1 条目名（分层配额 80/48，合计 <=128，零额外 I/O）
          // 使 .obsidian 等隐藏目录特征天然可见，同时仍不递归进入黑名单/隐藏目录
          if (current.depth === 0 && observedDepth0.size < OBSERVED_ENTRY_DEPTH0_CAP) {
            const entryLower = entry.name.trim().toLowerCase()
            if (entryLower) observedDepth0.add(entryLower)
          } else if (current.depth === 1 && observedDepth1.size < OBSERVED_ENTRY_DEPTH1_CAP) {
            const entryLower = entry.name.trim().toLowerCase()
            if (entryLower && !observedDepth0.has(entryLower)) observedDepth1.add(entryLower)
          }

          if (entry.isDirectory()) {
            const dirNameLower = entry.name.toLowerCase()
            // 黑名单目录与点号隐藏目录快速排除
            if (IGNORED_DIRECTORY_NAMES.has(dirNameLower) || dirNameLower.startsWith('.')) {
              continue
            }
            // 深度未超限且队列未暴涨则推入 BFS 队列下一层；达到当前深度边界且允许自适应下钻时暂存到延迟队列
            if (current.depth < currentMaxDepth && queue.length < 1000) {
              queue.push({
                dirPath: path.join(current.dirPath, entry.name),
                depth: current.depth + 1,
                rootSubdirKey: current.depth === 0 ? entry.name : current.rootSubdirKey
              })
            } else if (
              current.depth === currentMaxDepth &&
              currentMaxDepth < adaptiveMaxDepth &&
              deferredQueue.length < deferredQueueCap
            ) {
              deferredQueue.push({
                dirPath: path.join(current.dirPath, entry.name),
                depth: current.depth + 1,
                rootSubdirKey: current.depth === 0 ? entry.name : current.rootSubdirKey
              })
            }
          } else if (entry.isFile()) {
            const fileName = entry.name
            // 忽略隐藏文件 (如 .DS_Store, .gitignore)
            if (fileName.startsWith('.')) {
              continue
            }

            if (current.rootSubdirKey) {
              const subCnt = subtreeSampledCounts.get(current.rootSubdirKey) ?? 0
              if (subCnt >= perSubtreeQuota) {
                break
              }
              subtreeSampledCounts.set(current.rootSubdirKey, subCnt + 1)
            }

            totalSampled++
            const extNoDot = extensionFromFileName(fileName, { withDot: false })
            const extWithDot = extensionFromFileName(fileName, { withDot: true })

            // 词干提取与频次统计
            const dotIdx = extWithDot ? fileName.toLowerCase().lastIndexOf(extWithDot) : -1
            const baseStem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName
            const cleanedStem = this.cleanFileNameStem(baseStem)
            if (cleanedStem) {
              rawStemFrequency.set(cleanedStem, (rawStemFrequency.get(cleanedStem) ?? 0) + 1)
            }

            if (extNoDot) {
              extensionCounts.set(extNoDot, (extensionCounts.get(extNoDot) ?? 0) + 1)
            }

            const category = getFileCategory(fileName)
            const catBucketKey = normalizeProfileCategoryKey(category)

            // 收集 L0 体积抽样与 L1 媒体头抽样候选路径（每模态上限 30 条）
            if (
              (category === FileCategory.VIDEO || VIDEO_EXTENSIONS.has(extNoDot)) &&
              candidateVideoPaths.length < L0_MAX_TOTAL_FILES
            ) {
              candidateVideoPaths.push(path.join(current.dirPath, fileName))
            } else if (
              (category === FileCategory.AUDIO || AUDIO_EXTENSIONS.has(extNoDot)) &&
              candidateAudioPaths.length < L0_MAX_TOTAL_FILES
            ) {
              candidateAudioPaths.push(path.join(current.dirPath, fileName))
            } else if (extNoDot === 'pdf' && candidatePdfPaths.length < L0_MAX_TOTAL_FILES) {
              candidatePdfPaths.push(path.join(current.dirPath, fileName))
            } else if (
              (category === FileCategory.IMAGE || IMAGE_EXTENSIONS.has(extNoDot)) &&
              candidateImagePaths.length < L0_MAX_TOTAL_FILES
            ) {
              candidateImagePaths.push(path.join(current.dirPath, fileName))
            }
            const resBucket = reservoirByCategory.get(catBucketKey) || { items: [], seen: 0 }
            resBucket.seen++
            if (resBucket.items.length < 5) {
              if (!resBucket.items.includes(fileName)) resBucket.items.push(fileName)
            } else {
              const randIdx = Math.floor(Math.random() * resBucket.seen)
              if (randIdx < 5 && !resBucket.items.includes(fileName)) {
                resBucket.items[randIdx] = fileName
              }
            }
            reservoirByCategory.set(catBucketKey, resBucket)

            if (INSTALLER_EXTENSIONS.has(extNoDot)) {
              executableCount++
            } else if (category === FileCategory.IMAGE) {
              imageCount++
            } else if (category === FileCategory.VIDEO) {
              videoCount++
            } else if (category === FileCategory.AUDIO || AUDIO_EXTENSIONS.has(extNoDot)) {
              audioCount++
            } else if (category === FileCategory.CODE) {
              codeCount++
              docCount++
            } else if (
              category === FileCategory.DOCUMENT ||
              category === FileCategory.OFFICE ||
              category === FileCategory.TEXT ||
              category === FileCategory.EBOOK ||
              DOCUMENT_EXTENSIONS.has(extNoDot)
            ) {
              docCount++
            } else if (category === FileCategory.EXECUTABLE) {
              executableCount++
            } else if (category === FileCategory.ARCHIVE || ARCHIVE_EXTENSIONS.has(extNoDot)) {
              archiveCount++
            } else if (SHORTCUT_EXTENSIONS.has(extNoDot)) {
              shortcutCount++
            } else {
              otherCount++
            }
          }
        }
      }
    }

    // 建立两段式硬超时 Timer 竞速：
    // 1. 达到 timeBudgetMs + 10ms 时，若已有样本则立即收口，保持热盘大目录极速响应；
    // 2. 若此时 totalSampled 仍为 0（冷盘/并发扫描阻塞根层 readdir），宽限至 coldStartBudgetMs + 10ms 防误判空目录，同时防止网络盘挂死。
    let primaryTimer: ReturnType<typeof setTimeout> | null = null
    let coldStartTimer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<void>(resolve => {
      primaryTimer = setTimeout(() => {
        if (totalSampled > 0 || coldStartBudgetMs <= timeBudgetMs) {
          hitTimeBudget = true
          resolve()
          return
        }
        const remainingMs = Math.max(10, coldStartBudgetMs - timeBudgetMs)
        coldStartTimer = setTimeout(() => {
          hitTimeBudget = true
          resolve()
        }, remainingMs)
      }, timeBudgetMs + 10)
    })

    try {
      await Promise.race([traverseTask(), timeoutPromise])
    } catch (error) {
      logger.warn(
        LogCategory.FILE_SCANNER,
        `[DirectoryProfiler] 嗅探目录发生非致命异常: ${targetPath}`,
        error
      )
    } finally {
      if (primaryTimer) clearTimeout(primaryTimer)
      if (coldStartTimer) clearTimeout(coldStartTimer)
    }

    // L0 体积分位数采集（仅在剩余预算 >= 15ms 时启动，并发 <= 4，严格受请求级 aborted 守卫约束）
    const sizeByPath = new Map<string, number>()
    let mediaSizeProfile: DirectoryMediaSizeProfile | undefined

    const l0Buckets: Array<{
      modality: 'video' | 'audio' | 'pdf'
      paths: string[]
      count: number
    }> = [
      { modality: 'video' as const, paths: candidateVideoPaths, count: videoCount },
      { modality: 'audio' as const, paths: candidateAudioPaths, count: audioCount },
      {
        modality: 'pdf' as const,
        paths: candidatePdfPaths,
        count: extensionCounts.get('pdf') ?? 0
      }
    ]
    l0Buckets.sort((a, b) => b.count - a.count)

    const l0Targets: Array<{ modality: 'video' | 'audio' | 'pdf'; filePath: string }> = []
    for (const bucket of l0Buckets) {
      const remainingSlots = L0_MAX_TOTAL_FILES - l0Targets.length
      if (remainingSlots <= 0) break
      const quota = Math.min(L0_MAX_PER_MODALITY, remainingSlots)
      for (let i = 0; i < Math.min(quota, bucket.paths.length); i++) {
        l0Targets.push({ modality: bucket.modality, filePath: bucket.paths[i] })
      }
    }

    const remainingBeforeL0 = timeBudgetMs - (Date.now() - startTime)
    if (remainingBeforeL0 >= L0_MIN_REMAINING_BUDGET_MS && l0Targets.length > 0) {
      const l0TimeoutMs = Math.min(15, Math.max(5, remainingBeforeL0 - 5))
      const l0Start = Date.now()
      const videoSizes: number[] = []
      const audioSizes: number[] = []
      const pdfSizes: number[] = []
      let sampledStatCount = 0
      let aborted = false
      let timedOut = false
      let nextIdx = 0

      const worker = async (): Promise<void> => {
        while (!aborted) {
          const idx = nextIdx++
          if (idx >= l0Targets.length) break
          const target = l0Targets[idx]
          try {
            const st = await fs.promises.stat(target.filePath)
            if (aborted) break
            const size = st.size
            sizeByPath.set(target.filePath, size)
            sampledStatCount++
            if (target.modality === 'video') {
              videoSizes.push(size)
            } else if (target.modality === 'audio') {
              audioSizes.push(size)
            } else {
              pdfSizes.push(size)
            }
          } catch {
            // 单个文件删移或权限异常时跳过，继续采样其余样本
          }
        }
      }

      const workerCount = Math.min(L0_CONCURRENCY, l0Targets.length)
      const workers = Array.from({ length: workerCount }, () => worker())
      let l0Timer: ReturnType<typeof setTimeout> | null = null
      const l0TimeoutPromise = new Promise<void>(resolve => {
        l0Timer = setTimeout(() => {
          aborted = true
          timedOut = true
          resolve()
        }, l0TimeoutMs)
      })

      try {
        await Promise.race([Promise.all(workers), l0TimeoutPromise])
      } finally {
        if (l0Timer) clearTimeout(l0Timer)
      }

      if (timedOut) {
        const dirHash = hashDirKey(getSamplePathCacheKey(targetPath))
        logger.warn(LogCategory.FILE_SCANNER, '[DirectoryProfiler] L0 体积采样超时降级', {
          dirHash,
          reason: 'l0_timeout',
          elapsedMs: Date.now() - l0Start
        })
      }

      if (sampledStatCount > 0) {
        const profile: {
          sampledStatCount: number
          videoSampleCount: number
          videoMedianBytes?: number
          videoP90Bytes?: number
          largeVideoRatio?: number
          smallVideoRatio?: number
          audioSampleCount: number
          audioMedianBytes?: number
          largeAudioRatio?: number
          pdfSampleCount: number
          pdfMedianBytes?: number
        } = {
          sampledStatCount,
          videoSampleCount: videoSizes.length,
          audioSampleCount: audioSizes.length,
          pdfSampleCount: pdfSizes.length
        }

        if (videoSizes.length >= L0_MIN_SAMPLE_COUNT) {
          videoSizes.sort((a, b) => a - b)
          profile.videoMedianBytes = computeMedian(videoSizes)
          profile.videoP90Bytes = computeP90(videoSizes)
          profile.largeVideoRatio =
            videoSizes.filter(s => s >= LARGE_VIDEO_THRESHOLD_BYTES).length / videoSizes.length
          profile.smallVideoRatio =
            videoSizes.filter(s => s <= SMALL_VIDEO_THRESHOLD_BYTES).length / videoSizes.length
        }

        if (audioSizes.length >= L0_MIN_SAMPLE_COUNT) {
          audioSizes.sort((a, b) => a - b)
          profile.audioMedianBytes = computeMedian(audioSizes)
          profile.largeAudioRatio =
            audioSizes.filter(s => s >= LARGE_AUDIO_THRESHOLD_BYTES).length / audioSizes.length
        }

        if (pdfSizes.length >= L0_MIN_SAMPLE_COUNT) {
          pdfSizes.sort((a, b) => a - b)
          profile.pdfMedianBytes = computeMedian(pdfSizes)
        }

        mediaSizeProfile = profile
      }
    }

    // 写入短 TTL 样本路径缓存（按主模态优先均衡选取 <= 8 条，透传 L0 已获 size 供 Stage B L1 复用）
    const l1Buckets = [
      { paths: candidateVideoPaths, count: videoCount },
      { paths: candidateImagePaths, count: imageCount },
      { paths: candidateAudioPaths, count: audioCount },
      { paths: candidatePdfPaths, count: extensionCounts.get('pdf') ?? 0 }
    ]
      .filter(b => b.paths.length > 0)
      .sort((a, b) => b.count - a.count)

    const cachedEntries: CachedSamplePathEntry[] = []
    const cursors = l1Buckets.map(() => 0)
    while (cachedEntries.length < SAMPLE_PATH_CACHE_MAX_FILES_PER_DIR) {
      let progressed = false
      for (let bIdx = 0; bIdx < l1Buckets.length; bIdx++) {
        if (cachedEntries.length >= SAMPLE_PATH_CACHE_MAX_FILES_PER_DIR) break
        const bucket = l1Buckets[bIdx]
        const cur = cursors[bIdx]
        if (cur < bucket.paths.length) {
          const fp = bucket.paths[cur]
          cursors[bIdx] = cur + 1
          const knownSize = sizeByPath.get(fp)
          cachedEntries.push(
            knownSize !== undefined ? { filePath: fp, size: knownSize } : { filePath: fp }
          )
          progressed = true
        }
      }
      if (!progressed) break
    }
    if (cachedEntries.length > 0) {
      setCachedSamplePaths(targetPath, cachedEntries)
    }

    const durationMs = Date.now() - startTime

    // 统计频率最高的前 5 个扩展名与完整扩展名频次字典
    const topExtensions = Array.from(extensionCounts.entries())
      .map(([ext, count]) => ({ ext, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)

    const countsByExt: Record<string, number> = {}
    for (const [ext, count] of extensionCounts.entries()) {
      countsByExt[ext] = count
    }

    // 统计词干频次 Top 24
    const sampledFileNames: SampledFileStemCount[] = Array.from(rawStemFrequency.entries())
      .map(([stem, count]) => ({ stem, count }))
      .sort((a, b) => b.count - a.count || a.stem.localeCompare(b.stem))
      .slice(0, 24)

    // 汇总各文件类型随机抽样的代表性文件名（每类最多 5 条）
    const representativeFileNames: string[] = []
    for (const bucket of reservoirByCategory.values()) {
      representativeFileNames.push(...bucket.items)
    }

    const observedEntryNames = [...observedDepth0, ...observedDepth1]

    const stats: DirectoryProfileStats = {
      totalSampled,
      directoryPath: targetPath,
      observedEntryNames,
      docCount,
      imageCount,
      videoCount,
      otherCount,
      installerCount: executableCount, // 兼容历史 installerCount 字段
      executableCount,
      archiveCount,
      shortcutCount,
      audioCount,
      codeCount,
      countsByExt,
      categoryCounts: {
        installer: executableCount,
        executable: executableCount,
        archive: archiveCount,
        shortcut: shortcutCount,
        doc: docCount,
        code: codeCount,
        image: imageCount,
        video: videoCount,
        audio: audioCount,
        other: otherCount
      },
      topExtensions,
      sampledFileNames,
      representativeFileNames,
      sampledSubDirNames,
      ...(mediaSizeProfile ? { mediaSizeProfile } : {}),
      scanSource: 'node_bfs',
      durationMs,
      hitTimeBudget
    }

    // 执行数学判据推导
    const { detectedIntent, confidence } = this.deriveIntentFromStats(stats)

    return {
      detectedIntent,
      confidence,
      stats
    }
  }

  /**
   * 置信度与场景意图数学判据纯函数 (消灭优先级倒置)
   */
  deriveIntentFromStats(stats: DirectoryProfileStats): {
    detectedIntent: WorkspaceConfigIntent
    confidence: number
  } {
    const { totalSampled, docCount, imageCount, videoCount } = stats

    // 1. 空目录或权限拒绝
    if (totalSampled === 0) {
      return { detectedIntent: 'fast_archive', confidence: 0 }
    }

    const docRatio = docCount / totalSampled
    const imageRatio = imageCount / totalSampled
    const videoRatio = videoCount / totalSampled

    // 2. 绝对多数派优先判定：视觉图库意图 (图片 >= 60%)
    if (imageRatio >= 0.6) {
      return { detectedIntent: 'visual_gallery', confidence: 0.9 }
    }

    // 3. 绝对多数派优先判定：文档文献意图 (文档/代码 >= 50%)
    if (docRatio >= 0.5) {
      return { detectedIntent: 'fast_archive', confidence: 0.9 }
    }

    // 4. 视频次要优势意图 (在无绝对多数派时，视频 >= 25% 裁决为影视素材)
    if (videoRatio >= 0.25) {
      return { detectedIntent: 'footage_studio', confidence: 0.9 }
    }

    // 5. 混合杂乱桌面 (存在常见多媒体，但无单类达到绝对压倒性门限)
    if (docCount + imageCount + videoCount > 0) {
      return { detectedIntent: 'chaotic_inbox', confidence: 0.8 }
    }

    // 6. 纯其他格式 (如压缩包/二进制)
    return { detectedIntent: 'fast_archive', confidence: 0.3 }
  }
}

/**
 * 运行时单例服务 (DirectoryProfilerService)
 */
export class DirectoryProfilerService {
  private static instance: DirectoryProfilerService
  private profiler: DirectoryProfiler

  constructor() {
    this.profiler = new DirectoryProfiler()
  }

  static getInstance(): DirectoryProfilerService {
    if (!DirectoryProfilerService.instance) {
      DirectoryProfilerService.instance = new DirectoryProfilerService()
    }
    return DirectoryProfilerService.instance
  }

  /**
   * 快速嗅探目录画像（支持按调用方覆写时间盒与采样上限）
   */
  async probeProfile(
    dirPath: string,
    options?: {
      maxDepth?: number
      maxFiles?: number
      timeBudgetMs?: number
      adaptiveMinSamples?: number
    }
  ): Promise<DirectoryProfileResult> {
    return this.profiler.profileDirectory(dirPath, options)
  }
}

export const directoryProfilerService = DirectoryProfilerService.getInstance()
