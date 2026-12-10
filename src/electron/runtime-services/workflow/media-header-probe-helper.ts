/**
 * 主进程 L1 媒体文件头异步探测极薄 I/O 包装器 (Spec §2.3.2 & Ticket 04)
 *
 * 核心保障：
 * 1. 零 *Sync( 调用：全程 fs.promises 异步 I/O，每文件独立 try { open -> read } finally { close }；
 * 2. 跨平台云占位防 hydration：识别 OneDrive / Google Drive (DriveFS) / Dropbox / iCloud 路径前缀，
 *    非 Windows 校验 stat.blocks === 0 && stat.size > 0，Windows 校验 lstat.isSymbolicLink()，
 *    并统一捕获 ENOENT / EBUSY / EPERM / EINVAL / EACCES 平滑降级；
 * 3. 独立 L1 结果缓存 Map（TTL 10s，归一化路径键）供 Stage B 2.5s 重试直接复用跳过磁盘 I/O；
 * 4. 并发上限 <= 4、独立 AbortController + 请求级 aborted、30ms 超时熔断、单文件总读量 <= 64KB；
 * 5. 脱敏日志：logger.warn 仅输出 dirHash / reason / elapsedMs，严禁输出完整路径、文件名或 EXIF 原文。
 */

import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type { DirectoryMediaHeaderProfile } from '@firefly/types'
import {
  LogCategory,
  logger,
  extensionFromFileName,
  normalizeForCache,
  stripTrailingSlash,
  MAX_HEADER_READ_BYTES,
  aggregateMediaHeaderSamples,
  parseAudioHeader,
  parseImageHeader,
  parseMp4Header,
  parsePdfHeader,
  type MediaHeaderRangeReader,
  type MediaHeaderSample
} from '@firefly/shared'
import {
  getCachedSamplePaths,
  type CachedSamplePathEntry
} from '../filesystem/directory-profiler-service'

const L1_DEFAULT_TIMEOUT_MS = 30
const L1_MAX_CONCURRENCY = 4
const L1_MAX_FILES_PER_DIR = 8
const L1_RESULT_CACHE_TTL_MS = 10_000
const L1_RESULT_CACHE_MAX_DIRS = 32

const L1_VIDEO_EXTS = new Set(['mp4', 'mov', 'm4v'])
const L1_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp'])
const L1_AUDIO_EXTS = new Set(['mp3', 'wav', 'flac'])
const L1_PDF_EXTS = new Set(['pdf'])

const DEGRADED_FS_ERROR_CODES = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EINVAL', 'EACCES'])

/** 独立 L1 结果缓存（与 Stage A 样本路径缓存物理隔离，TTL 10s） */
const l1ResultCache = new Map<
  string,
  { profile: DirectoryMediaHeaderProfile | undefined; cachedAt: number }
>()

function getNormalizedKey(dirPath: string): string {
  return normalizeForCache(stripTrailingSlash(dirPath))
}

function hashDirKey(normalizedKey: string): string {
  return crypto.createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12)
}

function getCachedL1Result(
  normalizedKey: string
): { hit: true; profile: DirectoryMediaHeaderProfile | undefined } | { hit: false } {
  const entry = l1ResultCache.get(normalizedKey)
  if (!entry) return { hit: false }
  if (Date.now() - entry.cachedAt > L1_RESULT_CACHE_TTL_MS) {
    l1ResultCache.delete(normalizedKey)
    return { hit: false }
  }
  // 刷新 LRU 顺序
  l1ResultCache.delete(normalizedKey)
  l1ResultCache.set(normalizedKey, entry)
  return { hit: true, profile: entry.profile }
}

function setCachedL1Result(
  normalizedKey: string,
  profile: DirectoryMediaHeaderProfile | undefined
): void {
  if (l1ResultCache.has(normalizedKey)) {
    l1ResultCache.delete(normalizedKey)
  } else if (l1ResultCache.size >= L1_RESULT_CACHE_MAX_DIRS) {
    const oldestKey = l1ResultCache.keys().next().value
    if (oldestKey !== undefined) {
      l1ResultCache.delete(oldestKey)
    }
  }
  l1ResultCache.set(normalizedKey, { profile, cachedAt: Date.now() })
}

/** 仅供单测清理独立 L1 结果缓存 */
export function clearMediaHeaderProbeCache(): void {
  l1ResultCache.clear()
}

/**
 * 跨平台检测云盘同步目录前缀（防触发 Windows/macOS 脱机占位文件按需回拉 hydration）
 */
export function isCloudSyncDirectory(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, '/').toLowerCase()

  // 1. 环境变量显式声明的 OneDrive 根目录前缀
  const envRoots = [
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial
  ]
  for (const root of envRoots) {
    if (!root) continue
    const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (normRoot && (normalized === normRoot || normalized.startsWith(`${normRoot}/`))) {
      return true
    }
  }

  // 2. 常见云盘目录段特征（OneDrive / Google Drive DriveFS / Dropbox / iCloud）
  // 使用按路径段精确比对替代复杂正则，彻底规避 ReDoS 风险
  const segments = normalized.split('/')
  for (const rawSeg of segments) {
    if (!rawSeg) continue
    const seg = rawSeg.replace(/\s+/g, ' ').trim()
    if (
      seg === 'onedrive' ||
      seg === 'onedriveconsumer' ||
      seg === 'onedrivecommercial' ||
      seg.startsWith('onedrive -') ||
      seg.startsWith('onedrive-') ||
      seg === 'drivefs' ||
      seg === 'google drive' ||
      seg === 'googledrive' ||
      seg === 'my drive' ||
      seg === 'mydrive' ||
      seg === 'dropbox' ||
      seg === 'icloud drive' ||
      seg === 'iclouddrive' ||
      seg === 'icloudphotos' ||
      seg === 'com~apple~clouddocs'
    ) {
      return true
    }
  }
  return false
}

function isSupportedL1Ext(extNoDot: string): boolean {
  return (
    L1_VIDEO_EXTS.has(extNoDot) ||
    L1_IMAGE_EXTS.has(extNoDot) ||
    L1_AUDIO_EXTS.has(extNoDot) ||
    L1_PDF_EXTS.has(extNoDot)
  )
}

async function resolveFallbackTopLevelEntries(
  dirPath: string
): Promise<ReadonlyArray<CachedSamplePathEntry>> {
  try {
    const dirents = await fs.promises.readdir(dirPath, { withFileTypes: true })
    const result: CachedSamplePathEntry[] = []
    for (const d of dirents) {
      if (result.length >= L1_MAX_FILES_PER_DIR) break
      if (d.isSymbolicLink() || !d.isFile()) continue
      if (d.name.startsWith('.')) continue
      const extNoDot = extensionFromFileName(d.name, { withDot: false })
      if (!extNoDot || !isSupportedL1Ext(extNoDot)) continue
      result.push({ filePath: path.join(dirPath, d.name) })
    }
    return result
  } catch {
    return []
  }
}

async function probeSingleFileHeader(
  entry: CachedSamplePathEntry,
  dirHash: string,
  probeStartMs: number,
  isAborted: () => boolean
): Promise<MediaHeaderSample | null> {
  if (isAborted()) return null
  const extNoDot = extensionFromFileName(entry.filePath, { withDot: false })
  if (!extNoDot || !isSupportedL1Ext(extNoDot)) return null

  let lstat: fs.Stats
  try {
    lstat = await fs.promises.lstat(entry.filePath)
  } catch (err: any) {
    const code = typeof err?.code === 'string' ? err.code : 'lstat_error'
    logger.warn(LogCategory.FILE_SCANNER, '[MediaHeaderProbe] 文件 lstat 降级', {
      dirHash,
      reason: DEGRADED_FS_ERROR_CODES.has(code) ? code : 'lstat_error',
      elapsedMs: Date.now() - probeStartMs
    })
    return null
  }

  if (isAborted()) return null
  if (lstat.isSymbolicLink() || !lstat.isFile()) return null

  // 非 Windows 平台检测稀疏/脱机云占位文件（blocks === 0 && size > 0）
  if (process.platform !== 'win32' && lstat.blocks === 0 && lstat.size > 0) {
    logger.warn(LogCategory.FILE_SCANNER, '[MediaHeaderProbe] 跳过脱机稀疏占位文件', {
      dirHash,
      reason: 'cloud_sparse_placeholder',
      elapsedMs: Date.now() - probeStartMs
    })
    return null
  }

  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(entry.filePath, 'r')
    if (isAborted()) return null

    let fileSize = entry.size
    if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize < 0) {
      if (typeof lstat.size === 'number' && Number.isFinite(lstat.size) && lstat.size >= 0) {
        fileSize = lstat.size
      } else {
        const fstat = await handle.stat()
        fileSize = fstat.size
      }
    }
    if (isAborted() || fileSize <= 0) return null

    const rangeReader: MediaHeaderRangeReader = async (offset: number, length: number) => {
      if (isAborted() || !handle || length <= 0 || offset < 0) return new Uint8Array(0)
      const buf = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buf, 0, length, offset)
      return bytesRead > 0 ? buf.subarray(0, bytesRead) : new Uint8Array(0)
    }

    if (L1_VIDEO_EXTS.has(extNoDot)) {
      const parsed = await parseMp4Header(rangeReader, fileSize)
      return parsed ? { kind: 'video', data: parsed } : null
    }

    if (L1_AUDIO_EXTS.has(extNoDot)) {
      const parsed = await parseAudioHeader(rangeReader, extNoDot, fileSize)
      return parsed ? { kind: 'audio', data: parsed } : null
    }

    if (L1_IMAGE_EXTS.has(extNoDot)) {
      const readLen = Math.min(MAX_HEADER_READ_BYTES, fileSize)
      const buf = await rangeReader(0, readLen)
      const parsed = parseImageHeader(buf, extNoDot)
      return parsed ? { kind: 'image', data: parsed } : null
    }

    if (L1_PDF_EXTS.has(extNoDot)) {
      const readLen = Math.min(MAX_HEADER_READ_BYTES, fileSize)
      const buf = await rangeReader(0, readLen)
      const parsed = parsePdfHeader(buf)
      return parsed ? { kind: 'pdf', data: parsed } : null
    }

    return null
  } catch (err: any) {
    const code = typeof err?.code === 'string' ? err.code : 'header_read_error'
    logger.warn(LogCategory.FILE_SCANNER, '[MediaHeaderProbe] 文件头读取异常降级', {
      dirHash,
      reason: DEGRADED_FS_ERROR_CODES.has(code) ? code : 'header_read_error',
      elapsedMs: Date.now() - probeStartMs
    })
    return null
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
    }
  }
}

/**
 * 异步执行目录 L1 文件头指纹探测（带 10s 结果缓存、云盘防护、30ms 超时与并发上限 4）
 */
export async function probeDirectoryMediaHeaders(
  dirPath: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<DirectoryMediaHeaderProfile | undefined> {
  if (!dirPath || typeof dirPath !== 'string') return undefined

  const probeStartMs = Date.now()
  const normalizedKey = getNormalizedKey(dirPath)
  const dirHash = hashDirKey(normalizedKey)

  // 1. 命中独立 10s 结果缓存直接返回（跳过磁盘 I/O）
  const cached = getCachedL1Result(normalizedKey)
  if (cached.hit) {
    return cached.profile
  }

  // 2. 云盘路径前缀拦截防 hydration
  if (isCloudSyncDirectory(dirPath)) {
    logger.warn(LogCategory.FILE_SCANNER, '[MediaHeaderProbe] 跳过云盘目录防脱机回拉', {
      dirHash,
      reason: 'cloud_placeholder_path',
      elapsedMs: Date.now() - probeStartMs
    })
    setCachedL1Result(normalizedKey, undefined)
    return undefined
  }

  const externalSignal = options?.signal
  if (externalSignal?.aborted) return undefined

  // 3. 优先复用 Stage A 样本路径缓存，未命中时仅浅读顶层 <= 8 文件
  let entries = getCachedSamplePaths(dirPath)
  if (!entries || entries.length === 0) {
    entries = await resolveFallbackTopLevelEntries(dirPath)
  }
  if (!entries || entries.length === 0) {
    setCachedL1Result(normalizedKey, undefined)
    return undefined
  }

  const targets = entries.slice(0, L1_MAX_FILES_PER_DIR)
  const timeoutMs = options?.timeoutMs ?? L1_DEFAULT_TIMEOUT_MS

  let aborted = false
  let timedOut = false
  const isAborted = () => aborted || Boolean(externalSignal?.aborted)

  const samples: MediaHeaderSample[] = []
  let nextIdx = 0

  const worker = async (): Promise<void> => {
    while (!isAborted()) {
      const idx = nextIdx++
      if (idx >= targets.length) break
      const sample = await probeSingleFileHeader(targets[idx], dirHash, probeStartMs, isAborted)
      if (sample && !isAborted()) {
        samples.push(sample)
      }
    }
  }

  const workerCount = Math.min(L1_MAX_CONCURRENCY, targets.length)
  const workers = Array.from({ length: workerCount }, () => worker())

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      aborted = true
      timedOut = true
      resolve()
    }, timeoutMs)
  })

  const onExternalAbort = () => {
    aborted = true
  }
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

  try {
    await Promise.race([Promise.all(workers), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }

  if (timedOut) {
    logger.warn(LogCategory.FILE_SCANNER, '[MediaHeaderProbe] L1 文件头探测超时降级', {
      dirHash,
      reason: 'l1_timeout',
      elapsedMs: Date.now() - probeStartMs
    })
  }

  const profile = aggregateMediaHeaderSamples(samples)
  setCachedL1Result(normalizedKey, profile)
  return profile
}
