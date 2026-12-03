/**
 * `ff-thumb://` 薄协议适配器 —— 开源侧直通存根（`@pro/perf/thumb-protocol-adapter`）
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { isSubPath, logger, LogCategory, normalizeForCache } from '@firefly/shared'

export const FF_THUMB_SCHEME = 'ff-thumb'
export const DEFAULT_THUMB_WIDTH = 384
export const MIN_THUMB_WIDTH = 64
export const MAX_THUMB_WIDTH = 1024

const DEFAULT_LRU_MAX_ENTRIES = 200
const DEFAULT_LRU_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_CONCURRENCY_LIMIT = 6

export interface ThumbFileStat {
  mtimeMs: number
  size: number
}

export interface ThumbEncodedPayload {
  buffer: Buffer
  contentType: string
}

export interface ThumbProtocolAdapterDeps {
  getWorkspacePaths: () => Promise<string[]>
  getCommonThumbnailsDir: () => string
  createNativeThumbnail: (filePath: string, width: number) => Promise<ThumbEncodedPayload | null>
  renderWithSharp: (filePath: string, width: number) => Promise<Buffer | null>
  statFile?: (filePath: string) => Promise<ThumbFileStat>
  readFile?: (filePath: string) => Promise<Buffer>
  platform?: NodeJS.Platform
  lruMaxEntries?: number
  lruMaxBytes?: number
  concurrencyLimit?: number
}

interface LruEntry {
  buffer: Buffer
  contentType: string
  bytes: number
}

export function clampThumbWidth(raw: string | number | null | undefined): number {
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_THUMB_WIDTH
  return Math.max(MIN_THUMB_WIDTH, Math.min(MAX_THUMB_WIDTH, Math.round(num)))
}

export function buildThumbProtocolUrl(filePath: string, width = DEFAULT_THUMB_WIDTH): string {
  if (!filePath) return ''
  const w = clampThumbWidth(width)
  return `${FF_THUMB_SCHEME}://local?path=${encodeURIComponent(filePath)}&w=${w}`
}

function guessContentTypeByExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.webp':
      return 'image/webp'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.svg':
      return 'image/svg+xml'
    case '.avif':
      return 'image/avif'
    case '.bmp':
      return 'image/bmp'
    case '.ico':
      return 'image/x-icon'
    default:
      return 'application/octet-stream'
  }
}

export class ThumbProtocolAdapter {
  private readonly deps: ThumbProtocolAdapterDeps
  private readonly lruMaxEntries: number
  private readonly lruMaxBytes: number
  private readonly concurrencyLimit: number

  private allowedRoots = new Set<string>()
  private whitelistInitialized = false
  private refreshPromise: Promise<void> | null = null

  private lruCache = new Map<string, LruEntry>()
  private lruBytes = 0

  private activeJobs = 0
  private waitQueue: Array<() => void> = []

  constructor(deps: ThumbProtocolAdapterDeps) {
    this.deps = deps
    this.lruMaxEntries = deps.lruMaxEntries ?? DEFAULT_LRU_MAX_ENTRIES
    this.lruMaxBytes = deps.lruMaxBytes ?? DEFAULT_LRU_MAX_BYTES
    this.concurrencyLimit = deps.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT
  }

  public async refreshWhitelist(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = (async () => {
      try {
        const nextRoots = new Set<string>()
        const commonThumbDir = this.deps.getCommonThumbnailsDir()
        if (commonThumbDir) {
          nextRoots.add(path.resolve(commonThumbDir))
        }
        const workspaces = await this.deps.getWorkspacePaths()
        for (const ws of workspaces) {
          if (typeof ws === 'string' && ws.trim().length > 0) {
            nextRoots.add(path.resolve(ws))
          }
        }
        this.allowedRoots = nextRoots
        this.whitelistInitialized = true
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[ff-thumb] 刷新工作区白名单失败:', err)
      } finally {
        this.refreshPromise = null
      }
    })()
    return this.refreshPromise
  }

  public setAllowedRoots(roots: string[]): void {
    const next = new Set<string>()
    const commonThumbDir = this.deps.getCommonThumbnailsDir()
    if (commonThumbDir) next.add(path.resolve(commonThumbDir))
    for (const root of roots) {
      if (root && root.trim().length > 0) {
        next.add(path.resolve(root))
      }
    }
    this.allowedRoots = next
    this.whitelistInitialized = true
  }

  public getAllowedRoots(): string[] {
    return Array.from(this.allowedRoots)
  }

  public isPathAllowed(targetPath: string): boolean {
    if (!targetPath) return false
    const resolved = path.resolve(targetPath)
    for (const root of this.allowedRoots) {
      if (isSubPath(root, resolved)) {
        return true
      }
    }
    return false
  }

  private isPreGeneratedCasThumbnail(resolvedPath: string): boolean {
    const commonThumbDir = this.deps.getCommonThumbnailsDir()
    if (commonThumbDir && isSubPath(path.resolve(commonThumbDir), resolvedPath)) {
      return true
    }
    const lower = resolvedPath.toLowerCase()
    return lower.includes('.thumbnail') && lower.endsWith('.webp')
  }

  private getFromLru(key: string): LruEntry | undefined {
    const entry = this.lruCache.get(key)
    if (!entry) return undefined
    this.lruCache.delete(key)
    this.lruCache.set(key, entry)
    return entry
  }

  private setToLru(key: string, buffer: Buffer, contentType: string): void {
    const bytes = buffer.byteLength
    if (bytes > this.lruMaxBytes) return

    const existing = this.lruCache.get(key)
    if (existing) {
      this.lruBytes -= existing.bytes
      this.lruCache.delete(key)
    }

    while (this.lruCache.size >= this.lruMaxEntries || this.lruBytes + bytes > this.lruMaxBytes) {
      const oldestKey = this.lruCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.lruCache.get(oldestKey)
      this.lruCache.delete(oldestKey)
      if (oldest) this.lruBytes -= oldest.bytes
    }

    this.lruCache.set(key, { buffer, contentType, bytes })
    this.lruBytes += bytes
  }

  private acquireSlot(): Promise<void> {
    if (this.activeJobs < this.concurrencyLimit) {
      this.activeJobs += 1
      return Promise.resolve()
    }
    return new Promise(resolve => {
      this.waitQueue.push(resolve)
    })
  }

  private releaseSlot(): void {
    const next = this.waitQueue.pop()
    if (next) next()
    else this.activeJobs = Math.max(0, this.activeJobs - 1)
  }

  public clearCache(): void {
    this.lruCache.clear()
    this.lruBytes = 0
  }

  public async handleRequest(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS'
        }
      })
    }

    try {
      const url = new URL(request.url)
      const rawPath = url.searchParams.get('path')
      if (!rawPath) {
        return new Response('Missing path parameter', { status: 400 })
      }

      if (!this.whitelistInitialized) {
        await this.refreshWhitelist()
      }

      const resolvedPath = path.resolve(rawPath)
      if (!this.isPathAllowed(resolvedPath)) {
        logger.warn(
          LogCategory.MAIN,
          `[ff-thumb] 拦截越权路径访问 (403 Forbidden): ${resolvedPath}`
        )
        return new Response('Forbidden', { status: 403 })
      }

      const statFn =
        this.deps.statFile ??
        (async (p: string) => {
          const st = await fs.stat(p)
          return { mtimeMs: st.mtimeMs, size: st.size }
        })
      const readFn = this.deps.readFile ?? ((p: string) => fs.readFile(p))

      let stat: ThumbFileStat
      try {
        stat = await statFn(resolvedPath)
      } catch (err: any) {
        logger.warn(
          LogCategory.MAIN,
          `[ff-thumb] 目标文件不可读或不存在: ${resolvedPath} (${err?.message || err})`
        )
        return new Response('Not Found', { status: 404 })
      }

      const width = clampThumbWidth(url.searchParams.get('w'))
      const cacheKey = `${normalizeForCache(resolvedPath)}|${stat.mtimeMs}|${stat.size}|${width}`

      const cached = this.getFromLru(cacheKey)
      if (cached) {
        return new Response(new Uint8Array(cached.buffer), {
          status: 200,
          headers: {
            'Content-Type': cached.contentType,
            'Cache-Control': 'private, max-age=3600',
            'Access-Control-Allow-Origin': '*'
          }
        })
      }

      if (this.isPreGeneratedCasThumbnail(resolvedPath)) {
        const rawBuf = await readFn(resolvedPath)
        const contentType = guessContentTypeByExt(resolvedPath)
        this.setToLru(cacheKey, rawBuf, contentType)
        return new Response(new Uint8Array(rawBuf), {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'private, max-age=3600',
            'Access-Control-Allow-Origin': '*'
          }
        })
      }

      const ext = path.extname(resolvedPath).toLowerCase()
      if (ext === '.svg' || ext === '.gif' || ext === '.ico') {
        const rawBuf = await readFn(resolvedPath)
        const contentType = guessContentTypeByExt(resolvedPath)
        this.setToLru(cacheKey, rawBuf, contentType)
        return new Response(new Uint8Array(rawBuf), {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'private, max-age=3600',
            'Access-Control-Allow-Origin': '*'
          }
        })
      }

      await this.acquireSlot()
      try {
        const recheck = this.getFromLru(cacheKey)
        if (recheck) {
          return new Response(new Uint8Array(recheck.buffer), {
            status: 200,
            headers: {
              'Content-Type': recheck.contentType,
              'Cache-Control': 'private, max-age=3600',
              'Access-Control-Allow-Origin': '*'
            }
          })
        }

        const platform = this.deps.platform ?? process.platform
        let encoded: ThumbEncodedPayload | null = null

        if (platform !== 'linux') {
          try {
            encoded = await this.deps.createNativeThumbnail(resolvedPath, width)
          } catch (nativeErr) {
            logger.warn(
              LogCategory.MAIN,
              `[ff-thumb] nativeImage 缩略图未命中，回落 Sharp 内存缩放: ${resolvedPath}`,
              nativeErr
            )
          }
        }

        if (!encoded) {
          const sharpBuf = await this.deps.renderWithSharp(resolvedPath, width)
          if (sharpBuf && sharpBuf.byteLength > 0) {
            encoded = { buffer: sharpBuf, contentType: 'image/webp' }
          }
        }

        if (!encoded) {
          logger.warn(
            LogCategory.MAIN,
            `[ff-thumb] Native 与 Sharp 均未能生成缩略图: ${resolvedPath}`
          )
          return new Response('Thumbnail Generation Failed', { status: 500 })
        }

        this.setToLru(cacheKey, encoded.buffer, encoded.contentType)
        return new Response(new Uint8Array(encoded.buffer), {
          status: 200,
          headers: {
            'Content-Type': encoded.contentType,
            'Cache-Control': 'private, max-age=3600',
            'Access-Control-Allow-Origin': '*'
          }
        })
      } finally {
        this.releaseSlot()
      }
    } catch (err: any) {
      logger.warn(LogCategory.MAIN, `[ff-thumb] 协议处理异常: ${err?.message || err}`)
      return new Response('Internal Thumbnail Protocol Error', { status: 500 })
    }
  }
}
