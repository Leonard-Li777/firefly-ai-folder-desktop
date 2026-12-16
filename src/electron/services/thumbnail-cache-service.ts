/**
 * Desktop 唯一受管缩略图缓存服务 (`PRIVATE/thumbs`)
 *
 * 规格对齐：Pro Design Asset Parsing & Multimodal Pipeline Spec v1.8.4 §3.1 / Ticket 04
 *
 * 核心不变量：
 * 1. 内容寻址键：`thumb_key = blake3("v1:" + cover_schema_version + ":" + file_fingerprint)`
 *    （64 字符纯小写十六进制，规避 Windows 路径非法字符 `:` 且覆盖 cover_schema_version 演进失效）
 * 2. 无删窗原子写：目标已存在且 `RIFF`+`WEBP` 头与长度完整则跳过覆盖；
 *    否则写 `.tmp.<pid>.<rand>` + `fsync` + 原子 `rename`（Windows `EPERM`/`EBUSY` 有限退避，
 *    严禁先 `rm(dest)` 再 `rename`）。
 * 3. 容量上限 `≤ 1 GiB` 按 `mtime` LRU 淘汰；缓存命中时 `utimes` 刷新按 24h 节流；
 *    启动时清理孤儿 `.tmp.*`、损坏文件、无感知记录的孤儿条目与过期条目。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { blake3Hex } from '../../../pro/packages/core-engine/src/services/blake3'

export const DEFAULT_COVER_SCHEMA_VERSION = '1'
export const DEFAULT_MAX_CACHE_BYTES = 1024 * 1024 * 1024 // 1 GiB
export const DEFAULT_UTIMES_THROTTLE_MS = 24 * 60 * 60 * 1000 // 24h
export const DEFAULT_MAX_RENAME_RETRIES = 5
export const DEFAULT_RENAME_RETRY_BASE_MS = 15

const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const // "RIFF"
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const // "WEBP"
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const TMP_FILE_RE = /(?:^|\.)tmp\./

export interface ThumbnailCacheFsHooks {
  rename?: (oldPath: string, newPath: string) => Promise<void>
  utimes?: (targetPath: string, atime: Date, mtime: Date) => Promise<void>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface ThumbnailCacheOptions {
  /** 受管缩略图目录路径（通常为 `<PRIVATE>/thumbs`） */
  cacheDir: string
  /** 缓存总容量上限（默认 1 GiB） */
  maxBytes?: number
  /** 命中刷新 `utimes` 的节流窗口（默认 24h） */
  utimesThrottleMs?: number
  /** 默认封面 Schema 版本（变更即导致旧缓存自然失效） */
  coverSchemaVersion?: string | number
  /** Windows `EPERM`/`EBUSY` 原子重命名最大重试次数（默认 5） */
  maxRenameRetries?: number
  /** 重命名退避初始延迟毫秒（默认 15ms，指数退避） */
  renameRetryBaseMs?: number
  /** 可选测试注入钩子 */
  hooks?: ThumbnailCacheFsHooks
}

export interface ThumbnailLookupResult {
  thumbKey: string
  filePath: string
  bytes: number
  mtimeMs: number
  refreshedUtimes: boolean
}

export interface ThumbnailWriteResult {
  thumbKey: string
  filePath: string
  bytes: number
  skippedExisting: boolean
  renameAttempts: number
}

export interface ThumbnailEvictionResult {
  evictedCount: number
  evictedBytes: number
  remainingBytes: number
}

export interface ThumbnailCleanupOptions {
  /**
   * 已知仍被数据库感知记录引用的活跃 `thumb_key` 集合或判定器。
   * 传入时，未命中的 `.webp` 视为孤儿条目并清理。
   */
  knownActiveThumbKeys?: Set<string> | ((thumbKey: string) => boolean | Promise<boolean>)
  /** 可选最大存活时长（毫秒）；超过该时长未刷新的 `.webp` 视为过期清理 */
  maxAgeMs?: number
}

export interface ThumbnailCleanupResult {
  removedTmpFiles: number
  removedCorruptFiles: number
  removedOrphanFiles: number
  removedExpiredFiles: number
  evictedLruFiles: number
  remainingBytes: number
}

/**
 * 解析 `<PRIVATE>/thumbs` 唯一受管缩略图目录路径。
 */
export function resolveManagedThumbsDir(privateDir: string): string {
  return path.join(privateDir, 'thumbs')
}

/**
 * 计算内容寻址缩略图键：
 *   `thumb_key = blake3("v1:" + cover_schema_version + ":" + file_fingerprint)`
 */
export function computeThumbKey(
  coverSchemaVersion: string | number,
  fileFingerprint: string
): string {
  const schemaVer = String(coverSchemaVersion).trim()
  if (!schemaVer) {
    throw new Error('cover_schema_version must be non-empty')
  }
  if (!fileFingerprint || !fileFingerprint.trim()) {
    throw new Error('file_fingerprint must be non-empty')
  }
  return blake3Hex(`v1:${schemaVer}:${fileFingerprint}`)
}

/**
 * 校验内存缓冲是否为完整有效的 RIFF/WEBP 容器：
 * - 头部 0..4 为 `RIFF`
 * - 头部 8..12 为 `WEBP`
 * - 4..8 小端 uint32 声明长度 `riffSize >= 4` 且 `buf.byteLength === riffSize + 8`
 */
export function isValidWebpBuffer(buf: Uint8Array | Buffer): boolean {
  if (!buf || buf.byteLength < 12) return false
  if (
    buf[0] !== RIFF_MAGIC[0] ||
    buf[1] !== RIFF_MAGIC[1] ||
    buf[2] !== RIFF_MAGIC[2] ||
    buf[3] !== RIFF_MAGIC[3]
  ) {
    return false
  }
  if (
    buf[8] !== WEBP_MAGIC[0] ||
    buf[9] !== WEBP_MAGIC[1] ||
    buf[10] !== WEBP_MAGIC[2] ||
    buf[11] !== WEBP_MAGIC[3]
  ) {
    return false
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const riffSize = view.getUint32(4, true)
  if (riffSize < 4) return false
  return buf.byteLength === riffSize + 8
}

/**
 * 校验磁盘文件是否为完整有效的 RIFF/WEBP 文件（读取 12 字节头并核对 fstat 文件长度）。
 */
export async function isValidWebpFile(
  filePath: string
): Promise<{ valid: boolean; bytes: number; mtimeMs: number }> {
  let fh: fs.promises.FileHandle | undefined
  try {
    fh = await fs.promises.open(filePath, 'r')
    const st = await fh.stat()
    if (!st.isFile() || st.size < 12) {
      return { valid: false, bytes: st.size, mtimeMs: st.mtimeMs }
    }
    const header = Buffer.alloc(12)
    const { bytesRead } = await fh.read(header, 0, 12, 0)
    if (bytesRead < 12) {
      return { valid: false, bytes: st.size, mtimeMs: st.mtimeMs }
    }
    const headerOk =
      header[0] === RIFF_MAGIC[0] &&
      header[1] === RIFF_MAGIC[1] &&
      header[2] === RIFF_MAGIC[2] &&
      header[3] === RIFF_MAGIC[3] &&
      header[8] === WEBP_MAGIC[0] &&
      header[9] === WEBP_MAGIC[1] &&
      header[10] === WEBP_MAGIC[2] &&
      header[11] === WEBP_MAGIC[3]
    if (!headerOk) {
      return { valid: false, bytes: st.size, mtimeMs: st.mtimeMs }
    }
    const riffSize = header.readUInt32LE(4)
    const valid = riffSize >= 4 && st.size === riffSize + 8
    return { valid, bytes: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return { valid: false, bytes: 0, mtimeMs: 0 }
  } finally {
    if (fh) {
      await fh.close().catch(() => {})
    }
  }
}

function getErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class ThumbnailCacheService {
  readonly cacheDir: string
  readonly maxBytes: number
  readonly utimesThrottleMs: number
  readonly defaultCoverSchemaVersion: string
  private readonly maxRenameRetries: number
  private readonly renameRetryBaseMs: number
  private readonly renameFn: (oldPath: string, newPath: string) => Promise<void>
  private readonly utimesFn: (targetPath: string, atime: Date, mtime: Date) => Promise<void>
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly nowFn: () => number

  constructor(options: ThumbnailCacheOptions) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES
    this.utimesThrottleMs = options.utimesThrottleMs ?? DEFAULT_UTIMES_THROTTLE_MS
    this.defaultCoverSchemaVersion = String(
      options.coverSchemaVersion ?? DEFAULT_COVER_SCHEMA_VERSION
    )
    this.maxRenameRetries = Math.max(1, options.maxRenameRetries ?? DEFAULT_MAX_RENAME_RETRIES)
    this.renameRetryBaseMs = Math.max(0, options.renameRetryBaseMs ?? DEFAULT_RENAME_RETRY_BASE_MS)
    this.renameFn = options.hooks?.rename ?? ((a, b) => fs.promises.rename(a, b))
    this.utimesFn = options.hooks?.utimes ?? ((p, a, m) => fs.promises.utimes(p, a, m))
    this.sleepFn = options.hooks?.sleep ?? defaultSleep
    this.nowFn = options.hooks?.now ?? (() => Date.now())
  }

  /** 计算给定指纹与可选 schema 版本的 `thumb_key` */
  getThumbKey(fileFingerprint: string, coverSchemaVersion?: string | number): string {
    return computeThumbKey(coverSchemaVersion ?? this.defaultCoverSchemaVersion, fileFingerprint)
  }

  /** 根据 `thumb_key` 获取受管目录内的 `.webp` 完整路径 */
  getThumbPathByKey(thumbKey: string): string {
    return path.join(this.cacheDir, `${thumbKey}.webp`)
  }

  /** 根据文件指纹获取受管目录内的 `.webp` 完整路径 */
  getThumbPath(fileFingerprint: string, coverSchemaVersion?: string | number): string {
    return this.getThumbPathByKey(this.getThumbKey(fileFingerprint, coverSchemaVersion))
  }

  /**
   * 缓存查询：命中有效 WebP 时返回路径与元信息，并按 24h 节流刷新 `mtime` 以支持 LRU。
   */
  async get(
    fileFingerprint: string,
    coverSchemaVersion?: string | number
  ): Promise<ThumbnailLookupResult | null> {
    const thumbKey = this.getThumbKey(fileFingerprint, coverSchemaVersion)
    return this.getByKey(thumbKey)
  }

  /**
   * 按 `thumb_key` 查询缓存并执行 24h `utimes` 节流刷新。
   */
  async getByKey(thumbKey: string): Promise<ThumbnailLookupResult | null> {
    const filePath = this.getThumbPathByKey(thumbKey)
    const check = await isValidWebpFile(filePath)
    if (!check.valid) {
      return null
    }

    const nowMs = this.nowFn()
    let refreshedUtimes = false
    let effectiveMtimeMs = check.mtimeMs

    if (nowMs - check.mtimeMs >= this.utimesThrottleMs) {
      const nowDate = new Date(nowMs)
      try {
        await this.utimesFn(filePath, nowDate, nowDate)
        refreshedUtimes = true
        effectiveMtimeMs = nowMs
      } catch {
        // Windows 偶发只读/句柄占用锁不应导致缓存命中失败
      }
    }

    return {
      thumbKey,
      filePath,
      bytes: check.bytes,
      mtimeMs: effectiveMtimeMs,
      refreshedUtimes
    }
  }

  /**
   * 内容寻址无删窗原子写入：
   * 1. 校验输入为完整有效的 RIFF/WEBP；
   * 2. 若目标已存在且头与长度完整有效，直接跳过覆盖；
   * 3. 否则写 `.tmp.<pid>.<rand>` + `fsync` + 原子 `rename`（Windows `EPERM`/`EBUSY` 有限退避，
   *    严禁先 `rm(dest)` 再 `rename`）；
   * 4. 写后按 `maxBytes` 执行 mtime LRU 淘汰。
   */
  async put(
    fileFingerprint: string,
    webpBytes: Uint8Array | Buffer,
    coverSchemaVersion?: string | number
  ): Promise<ThumbnailWriteResult> {
    if (!isValidWebpBuffer(webpBytes)) {
      throw new Error('Refusing to write invalid or truncated WebP payload to thumbnail cache')
    }

    const thumbKey = this.getThumbKey(fileFingerprint, coverSchemaVersion)
    const destPath = this.getThumbPathByKey(thumbKey)

    await fs.promises.mkdir(this.cacheDir, { recursive: true })

    // 内容寻址不可变：目标已存在且 RIFF+WEBP 完整有效时直接跳过覆盖
    const existing = await isValidWebpFile(destPath)
    if (existing.valid) {
      return {
        thumbKey,
        filePath: destPath,
        bytes: existing.bytes,
        skippedExisting: true,
        renameAttempts: 0
      }
    }

    const rand = crypto.randomBytes(6).toString('hex')
    const tmpPath = path.join(this.cacheDir, `.tmp.${process.pid}.${rand}`)

    let fh: fs.promises.FileHandle | undefined
    try {
      fh = await fs.promises.open(tmpPath, 'wx')
      const buffer = Buffer.isBuffer(webpBytes)
        ? webpBytes
        : Buffer.from(webpBytes.buffer, webpBytes.byteOffset, webpBytes.byteLength)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesWritten } = await fh.write(buffer, offset, buffer.length - offset)
        if (bytesWritten <= 0) {
          throw new Error('Short write while writing thumbnail temp file')
        }
        offset += bytesWritten
      }
      await fh.sync()
      await fh.close()
      fh = undefined

      // 原子 rename（严禁先 rm(dest) 再 rename）
      let renameAttempts = 0
      let renamed = false
      let lastRenameError: unknown

      for (let attempt = 1; attempt <= this.maxRenameRetries; attempt++) {
        renameAttempts = attempt
        try {
          await this.renameFn(tmpPath, destPath)
          renamed = true
          break
        } catch (err) {
          lastRenameError = err
          const code = getErrnoCode(err)
          if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < this.maxRenameRetries) {
            const delayMs = this.renameRetryBaseMs * Math.pow(2, attempt - 1)
            if (delayMs > 0) {
              await this.sleepFn(delayMs)
            }
            continue
          }
          break
        }
      }

      if (!renamed) {
        // 并发写入竞争兜底：若另一写者已成功落盘完整有效 WebP，则清理自身临时文件并视为成功
        const raced = await isValidWebpFile(destPath)
        if (raced.valid) {
          await fs.promises.unlink(tmpPath).catch(() => {})
          return {
            thumbKey,
            filePath: destPath,
            bytes: raced.bytes,
            skippedExisting: true,
            renameAttempts
          }
        }
        await fs.promises.unlink(tmpPath).catch(() => {})
        throw lastRenameError instanceof Error
          ? lastRenameError
          : new Error(String(lastRenameError))
      }

      await this.evictLru(thumbKey)

      return {
        thumbKey,
        filePath: destPath,
        bytes: webpBytes.byteLength,
        skippedExisting: false,
        renameAttempts
      }
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => {})
      }
      await fs.promises.unlink(tmpPath).catch(() => {})
      throw err
    }
  }

  /**
   * 按 mtime 升序执行 LRU 淘汰，确保受管目录总大小 `≤ maxBytes`。
   */
  async evictLru(protectedThumbKey?: string): Promise<ThumbnailEvictionResult> {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(this.cacheDir, { withFileTypes: true })
    } catch {
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: 0 }
    }

    const webpFiles: Array<{ name: string; thumbKey: string; fullPath: string; size: number; mtimeMs: number }> = []
    let totalBytes = 0

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.webp')) continue
      const fullPath = path.join(this.cacheDir, entry.name)
      try {
        const st = await fs.promises.stat(fullPath)
        if (!st.isFile()) continue
        const thumbKey = entry.name.slice(0, -'.webp'.length)
        webpFiles.push({
          name: entry.name,
          thumbKey,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs
        })
        totalBytes += st.size
      } catch {
        // 文件可能已被并发删除
      }
    }

    if (totalBytes <= this.maxBytes) {
      return { evictedCount: 0, evictedBytes: 0, remainingBytes: totalBytes }
    }

    // 按 mtime 升序（最久未访问优先淘汰），同 mtime 按文件名升序保证确定性
    webpFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))

    let evictedCount = 0
    let evictedBytes = 0

    for (const file of webpFiles) {
      if (totalBytes <= this.maxBytes) break
      if (protectedThumbKey && file.thumbKey === protectedThumbKey) continue
      try {
        await fs.promises.unlink(file.fullPath)
        totalBytes -= file.size
        evictedCount += 1
        evictedBytes += file.size
      } catch {
        // 忽略并发锁或已删除错误
      }
    }

    return {
      evictedCount,
      evictedBytes,
      remainingBytes: Math.max(0, totalBytes)
    }
  }

  /**
   * 启动清理：
   * 1. 清理残留孤儿 `.tmp.*` 临时文件；
   * 2. 清理损坏/截断的 `.webp` 文件；
   * 3. 清理无感知记录的孤儿 `.webp` 条目（当提供 `knownActiveThumbKeys` 时）；
   * 4. 清理过期 `.webp` 条目（当提供 `maxAgeMs` 时）；
   * 5. 执行 `maxBytes` LRU 容量收口。
   */
  async cleanupOnStartup(options: ThumbnailCleanupOptions = {}): Promise<ThumbnailCleanupResult> {
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(this.cacheDir, { withFileTypes: true })
    } catch {
      return {
        removedTmpFiles: 0,
        removedCorruptFiles: 0,
        removedOrphanFiles: 0,
        removedExpiredFiles: 0,
        evictedLruFiles: 0,
        remainingBytes: 0
      }
    }

    const nowMs = this.nowFn()
    let removedTmpFiles = 0
    let removedCorruptFiles = 0
    let removedOrphanFiles = 0
    let removedExpiredFiles = 0

    const isActiveKey = async (thumbKey: string): Promise<boolean> => {
      if (!options.knownActiveThumbKeys) return true
      if (options.knownActiveThumbKeys instanceof Set) {
        return options.knownActiveThumbKeys.has(thumbKey)
      }
      return Boolean(await options.knownActiveThumbKeys(thumbKey))
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue
      const fullPath = path.join(this.cacheDir, entry.name)

      // 1. 清理孤儿临时文件 (.tmp.<pid>.<rand>)
      if (TMP_FILE_RE.test(entry.name)) {
        try {
          await fs.promises.unlink(fullPath)
          removedTmpFiles += 1
        } catch {
          // ignore
        }
        continue
      }

      if (!entry.name.endsWith('.webp')) continue

      // 2. 清理损坏 WebP
      const check = await isValidWebpFile(fullPath)
      if (!check.valid) {
        try {
          await fs.promises.unlink(fullPath)
          removedCorruptFiles += 1
        } catch {
          // ignore
        }
        continue
      }

      // 3. 清理无感知记录的孤儿条目
      const thumbKey = entry.name.slice(0, -'.webp'.length)
      if (!(await isActiveKey(thumbKey))) {
        try {
          await fs.promises.unlink(fullPath)
          removedOrphanFiles += 1
        } catch {
          // ignore
        }
        continue
      }

      // 4. 清理过期条目
      if (
        typeof options.maxAgeMs === 'number' &&
        options.maxAgeMs > 0 &&
        nowMs - check.mtimeMs > options.maxAgeMs
      ) {
        try {
          await fs.promises.unlink(fullPath)
          removedExpiredFiles += 1
        } catch {
          // ignore
        }
      }
    }

    // 5. LRU 容量上限收口
    const lru = await this.evictLru()

    return {
      removedTmpFiles,
      removedCorruptFiles,
      removedOrphanFiles,
      removedExpiredFiles,
      evictedLruFiles: lru.evictedCount,
      remainingBytes: lru.remainingBytes
    }
  }
}
