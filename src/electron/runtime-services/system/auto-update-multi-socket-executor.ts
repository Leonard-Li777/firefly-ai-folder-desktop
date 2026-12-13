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
    const expectedBytes = Number(options?.size || 0)
    const expectedSha512 = typeof options?.sha512 === 'string' ? options.sha512 : undefined

    const canAccelerate =
      Boolean(urlStr) &&
      /^https?:\/\//i.test(urlStr) &&
      Number.isFinite(expectedBytes) &&
      expectedBytes >= minBytes &&
      (allowLoopback || !isLoopbackHost(urlStr))

    if (!canAccelerate) {
      return origDownload(url, destination, options)
    }

    const cancellationToken = options?.cancellationToken
    if (cancellationToken?.cancelled) {
      throw new Error('Cancelled')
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
        throw new Error('Cancelled')
      }

      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 多连接分片下载未成功，无缝回退原生下载: ${result.errorMessage || result.errorCode || 'unknown'}`
      )
    } catch (err: any) {
      if (cancelled || cancellationToken?.cancelled || controller.signal.aborted) {
        throw err
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 多连接分片下载异常，无缝回退原生下载: ${err?.message || String(err)}`
      )
    }

    return origDownload(url, destination, options)
  }

  httpExecutor[ACCELERATOR_INSTALLED_KEY] = true
  return true
}
