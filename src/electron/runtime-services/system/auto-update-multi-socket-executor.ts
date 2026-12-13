/**
 * 主程序在线更新全量包多连接 HTTP/1.1 分片加速适配器
 *
 * 原理：
 * - 仅包装 electron-updater 的 httpExecutor.download(url, destination, options) 入口；
 * - Windows NSIS 差分更新（DifferentialDownloader）走 httpExecutor.createRequest，不受影响，完整保留原生 Blockmap 差分能力；
 * - 当进入全量包下载（Windows 无基线 / L1->L2 整包回退 / macOS / Linux）且文件大小 >= minBytesForChunked 时，
 *   委托 fileDownloadService.downloadWithFixedBlocks（直连自动走独立 HTTP/1.1 多 TCP 并发分片 + 断点续传 + 慢速熔断，
 *   代理场景自动回退 net.request），完成流式 SHA-512 校验后交还 electron-updater 执行签名校验与安装；
 * - 任何非取消异常自动无缝回退至 electron-updater 原生 download 实现，确保零回归。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { logger, LogCategory } from '@firefly/shared'
import { fileDownloadService } from './file-download-service'
import type { ChunkDownloadOptions, VerifiedDownloadResult } from './file-download-service/types'

const ACCELERATOR_INSTALLED_KEY = Symbol.for('firefly.autoUpdater.multiSocketDownloadAccelerator')
const DEFAULT_MIN_BYTES_FOR_CHUNKED = 8 * 1024 * 1024 // 8 MiB

export interface MultiSocketAcceleratorOptions {
  /** 启用分片加速的最小文件大小（默认 8 MiB） */
  minBytesForChunked?: number
  /** 并发分片数（默认 4） */
  maxConcurrency?: number
  /** 允许对 127.0.0.1 / localhost 启用加速（仅单元测试使用，默认 false 保留本地回环测试原路径） */
  allowLoopback?: boolean
  /** 可选注入自定义分片下载函数（供单测使用） */
  downloadWithFixedBlocksFn?: (options: ChunkDownloadOptions) => Promise<VerifiedDownloadResult>
}

function isLoopbackHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function hasAuthorizationHeader(headers: Record<string, unknown> | undefined): boolean {
  if (!headers || typeof headers !== 'object') return false
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization' && val != null && String(val).trim() !== '') {
      return true
    }
  }
  return false
}

function createCancellationError(): Error {
  const err = new Error('Cancelled')
  err.name = 'CancellationError'
  return err
}

function cleanupPartialArtifacts(destination: string): void {
  for (const suffix of ['.part', '.meta.json']) {
    const p = `${destination}${suffix}`
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p)
      }
    } catch {
      // 忽略清理瞬态错误，不影响回退原生下载
    }
  }
}

/**
 * 解析目标安装包精确字节数：
 * electron-updater 的 AppUpdater.executeDownload 构造的 downloadOptions 不包含 size，
 * 因此优先读取 options.size，缺失时从 updater.updateInfoAndProvider.info.files 按 sha512 或文件名匹配。
 */
function resolveExpectedBytes(
  updater: any,
  urlStr: string,
  options: any,
  expectedSha512?: string
): number {
  const directSize = Number(options?.size || 0)
  if (Number.isFinite(directSize) && directSize > 0) {
    return directSize
  }

  const files = updater?.updateInfoAndProvider?.info?.files
  if (!Array.isArray(files) || files.length === 0) {
    return 0
  }

  if (expectedSha512) {
    const bySha = files.find(
      (f: any) => typeof f?.sha512 === 'string' && f.sha512.trim() === expectedSha512.trim()
    )
    const size = Number(bySha?.size || 0)
    if (Number.isFinite(size) && size > 0) {
      return size
    }
  }

  try {
    const urlBase = path.basename(decodeURIComponent(new URL(urlStr).pathname))
    if (urlBase) {
      const byName = files.find((f: any) => {
        if (typeof f?.url !== 'string') return false
        try {
          return path.basename(decodeURIComponent(f.url)) === urlBase
        } catch {
          return path.basename(f.url) === urlBase
        }
      })
      const size = Number(byName?.size || 0)
      if (Number.isFinite(size) && size > 0) {
        return size
      }
    }
  } catch {
    // URL 解析失败则放弃推断，回退原生下载
  }

  return 0
}

export function attachMultiSocketDownloadAccelerator(
  updater: any,
  opts: MultiSocketAcceleratorOptions = {}
): boolean {
  const httpExecutor = updater?.httpExecutor
  if (!httpExecutor || typeof httpExecutor.download !== 'function') {
    return false
  }
  if (httpExecutor[ACCELERATOR_INSTALLED_KEY]) {
    return true
  }

  const minBytes = opts.minBytesForChunked ?? DEFAULT_MIN_BYTES_FOR_CHUNKED
  const maxConcurrency = opts.maxConcurrency ?? 4
  const allowLoopback = Boolean(opts.allowLoopback)
  const downloadFn =
    opts.downloadWithFixedBlocksFn ||
    ((chunkOpts: ChunkDownloadOptions) => fileDownloadService.downloadWithFixedBlocks(chunkOpts))

  const origDownload = httpExecutor.download.bind(httpExecutor)

  httpExecutor.download = async (url: URL | string, destination: string, options: any = {}) => {
    const urlStr = typeof url === 'string' ? url : url?.href
    const expectedSha512 = typeof options?.sha512 === 'string' ? options.sha512 : undefined
    const expectedBytes = urlStr ? resolveExpectedBytes(updater, urlStr, options, expectedSha512) : 0

    const canAccelerate =
      Boolean(urlStr) &&
      /^https?:\/\//i.test(urlStr) &&
      !hasAuthorizationHeader(options?.headers) &&
      Number.isFinite(expectedBytes) &&
      expectedBytes >= minBytes &&
      (allowLoopback || !isLoopbackHost(urlStr))

    if (!canAccelerate) {
      return origDownload(url, destination, options)
    }

    const cancellationToken = options?.cancellationToken
    if (cancellationToken?.cancelled) {
      throw createCancellationError()
    }

    const controller = new AbortController()
    let cancelled = false
    if (cancellationToken && typeof cancellationToken.onCancel === 'function') {
      cancellationToken.onCancel(() => {
        cancelled = true
        controller.abort()
      })
    }

    let lastTransferred = 0
    try {
      logger.info(
        LogCategory.SYSTEM,
        `[AutoUpdater] 全量安装包启用多连接 HTTP/1.1 分片加速 (${Math.round(expectedBytes / (1024 * 1024))}MB): ${urlStr}`
      )
      const result = await downloadFn({
        taskId: `app-update:${destination}`,
        assetId: destination,
        urls: [urlStr],
        destPath: destination,
        expectedBytes,
        expectedSha256: '',
        expectedSha512,
        maxConcurrency,
        maxInflightBlocks: maxConcurrency,
        signal: controller.signal,
        onProgress: progress => {
          if (typeof options?.onProgress === 'function') {
            const delta = Math.max(0, progress.receivedBytes - lastTransferred)
            lastTransferred = progress.receivedBytes
            options.onProgress({
              total: progress.totalBytes || expectedBytes,
              delta,
              transferred: progress.receivedBytes,
              percent: progress.percent,
              bytesPerSecond: progress.speed
            })
          }
        }
      })

      if (result.success) {
        return destination
      }

      if (cancelled || cancellationToken?.cancelled) {
        cleanupPartialArtifacts(destination)
        throw createCancellationError()
      }

      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 多连接分片下载未成功，无缝回退原生下载: ${result.errorMessage || result.errorCode || 'unknown'}`
      )
    } catch (err: any) {
      if (cancelled || cancellationToken?.cancelled || controller.signal.aborted) {
        cleanupPartialArtifacts(destination)
        throw err?.name === 'CancellationError' ? err : createCancellationError()
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 多连接分片下载异常，无缝回退原生下载: ${err?.message || String(err)}`
      )
    }

    cleanupPartialArtifacts(destination)
    return origDownload(url, destination, options)
  }

  httpExecutor[ACCELERATOR_INSTALLED_KEY] = true
  return true
}
