/**
 * 通用文件下载与资源解压服务 — 固定 4MiB 块网格高弹性并发断点续传下载器 (Ticket 02)
 */

import { net, session } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type {
  ChunkDownloadOptions,
  IDownloadTransport,
  IDownloadTransportRequest,
  IDownloadTransportResponse,
  VerifiedDownloadResult
} from './types'
import {
  assertPartialResponse,
  attachDownloadWatchdogs,
  createMultiSocketHttpTransport,
  isPrivateOrLoopbackHostForDownload,
  type MultiSocketHttpTransport
} from './download-watchdog'
import { renameWithRetry, streamVerifySha256, streamVerifySha512 } from './fs-atomics'
import { DualTrackSourceRouter } from './source-router'

async function shouldUseDirectMultiSocketTransport(url: string): Promise<boolean> {
  if (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  ) {
    return false
  }
  const resolveProxy = session?.defaultSession?.resolveProxy
  if (typeof resolveProxy !== 'function') {
    return false
  }
  try {
    const proxySpec = await Promise.race<string>([
      resolveProxy.call(session.defaultSession, url),
      new Promise<string>(resolve => setTimeout(() => resolve('PROXY_TIMEOUT'), 500))
    ])
    return typeof proxySpec === 'string' && proxySpec.trim().toUpperCase() === 'DIRECT'
  } catch {
    return false
  }
}

/**
 * 固定 4MiB 块网格高弹性并发断点续传下载器 (Ticket 02)
 */
export async function executeFixedBlockDownload(
  options: ChunkDownloadOptions,
  customTransport: IDownloadTransport | null
): Promise<VerifiedDownloadResult> {
  const {
    taskId,
    assetId,
    urls,
    destPath,
    expectedBytes,
    expectedSha256,
    expectedSha512,
    maxRedirects,
    httpsOnly,
    maxConcurrency = 4,
    maxInflightBlocks = 4,
    transport,
    signal,
    onProgress
  } = options

  const FIXED_BLOCK_SIZE =
    typeof options.blockSize === 'number' && options.blockSize >= 1024 * 1024
      ? options.blockSize
      : 4 * 1024 * 1024 // 默认 4MiB，大模型可透传 32MiB
  const blockCount = Math.ceil(expectedBytes / FIXED_BLOCK_SIZE)
  const destDir = path.dirname(destPath)
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true })
  }

  const verifyFileIntegrity = async (targetPath: string) => {
    // 仅要求 SHA-512 校验（如 electron-updater 整包更新）时跳过无用的全文件 SHA-256 读取，避免双次全盘 I/O
    if (!expectedSha256 && expectedSha512) {
      const sha512Res = await streamVerifySha512(targetPath, expectedSha512)
      if (!sha512Res.valid) {
        return {
          valid: false,
          actualSha256: '',
          errorMessage: `CHECKSUM_MISMATCH: expected sha512 ${expectedSha512}, got ${sha512Res.actualSha512}`
        }
      }
      return { valid: true, actualSha256: '', errorMessage: '' }
    }

    const sha256Res = await streamVerifySha256(targetPath, expectedSha256)
    if (!sha256Res.valid) {
      return {
        valid: false,
        actualSha256: sha256Res.actualSha256,
        errorMessage: `CHECKSUM_MISMATCH: expected sha256 ${expectedSha256}, got ${sha256Res.actualSha256}`
      }
    }
    if (expectedSha512) {
      const sha512Res = await streamVerifySha512(targetPath, expectedSha512)
      if (!sha512Res.valid) {
        return {
          valid: false,
          actualSha256: sha256Res.actualSha256,
          errorMessage: `CHECKSUM_MISMATCH: expected sha512 ${expectedSha512}, got ${sha512Res.actualSha512}`
        }
      }
    }
    return { valid: true, actualSha256: sha256Res.actualSha256, errorMessage: '' }
  }

  // 1. 若目标正式文件已存在且哈希校验吻合，直接完成
  if (fs.existsSync(destPath) && fs.statSync(destPath).size === expectedBytes) {
    const verify = await verifyFileIntegrity(destPath)
    if (verify.valid) {
      onProgress?.({
        percent: 100,
        receivedBytes: expectedBytes,
        totalBytes: expectedBytes,
        speed: 0
      })
      return { success: true, actualSha256: verify.actualSha256, finalBytes: expectedBytes }
    }
  }

  const partPath = `${destPath}.part`
  const metaPath = `${partPath}.meta.json`
  const completedBlocks = new Set<number>()

  // 2. 读取或恢复单 Manifest 元数据
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
      if (
        meta.version === 1 &&
        meta.expectedBytes === expectedBytes &&
        meta.expectedSha256?.toLowerCase() === expectedSha256.toLowerCase() &&
        (meta.expectedSha512 || '') === (expectedSha512 || '') &&
        (meta.blockSize ?? 4 * 1024 * 1024) === FIXED_BLOCK_SIZE &&
        Array.isArray(meta.completedBlocks)
      ) {
        for (const b of meta.completedBlocks) {
          completedBlocks.add(b)
        }
      } else {
        // 元数据不匹配或损坏，清理
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
        fs.unlinkSync(metaPath)
      }
    } catch {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
      try {
        fs.unlinkSync(metaPath)
      } catch {}
    }
  }

  // 3. 打开文件句柄 (O_RDWR | O_CREAT)
  const isResumed = completedBlocks.size > 0
  const usedUrls = new Set<string>()
  const sessionStartTime = Date.now()
  let initialBytes = 0
  let smoothedSpeed = 0
  const fileHandle = await fs.promises.open(partPath, fs.constants.O_RDWR | fs.constants.O_CREAT)
  let autoMultiSocketTransport: MultiSocketHttpTransport | null = null

  try {
    const stat = await fileHandle.stat()
    if (stat.size === 0 && expectedBytes > 0) {
      await fileHandle.truncate(expectedBytes)
    }

    // 4. 计算待下载块列表
    const pendingBlocks: number[] = []
    for (let i = 0; i < blockCount; i++) {
      if (!completedBlocks.has(i)) {
        pendingBlocks.push(i)
      }
    }

    // 5. 串行写盘队列与背压信号量
    let writeQueue = Promise.resolve()
    let uncommittedBatchCount = 0

    const enqueueWrite = (offset: number, buffer: Buffer, sourceUrl: string): Promise<void> => {
      return new Promise((resolveWrite, rejectWrite) => {
        writeQueue = writeQueue.then(async () => {
          try {
            let written = 0
            while (written < buffer.length) {
              const res = await fileHandle.write(
                buffer,
                written,
                buffer.length - written,
                offset + written
              )
              if (res.bytesWritten === 0) {
                throw new Error('Disk write failed (bytesWritten === 0)')
              }
              // 仅当该原始候选源实际写入至少 1 字节 payload 时计入 usedUrls（自动保留重定向前的原始候选 URL）
              usedUrls.add(sourceUrl)
              written += res.bytesWritten
            }
            resolveWrite()
          } catch (err) {
            rejectWrite(err)
          }
        })
      })
    }

    const flushMeta = async (force = false) => {
      if (force || uncommittedBatchCount >= 8) {
        await fileHandle.datasync()
        const metaContent = {
          version: 1,
          assetId: assetId || taskId,
          expectedBytes,
          expectedSha256,
          ...(expectedSha512 ? { expectedSha512 } : {}),
          blockSize: FIXED_BLOCK_SIZE,
          blockCount,
          completedBlocks: Array.from(completedBlocks).sort((a, b) => a - b)
        }
        const tmpMeta = `${metaPath}.tmp-${Date.now()}`
        fs.writeFileSync(tmpMeta, JSON.stringify(metaContent, null, 2), 'utf-8')
        fs.renameSync(tmpMeta, metaPath)
        uncommittedBatchCount = 0
      }
    }

    let activeInflight = 0
    let committedBytes = completedBlocks.size * FIXED_BLOCK_SIZE
    if (completedBlocks.has(blockCount - 1)) {
      committedBytes =
        (completedBlocks.size - 1) * FIXED_BLOCK_SIZE +
        (expectedBytes - (blockCount - 1) * FIXED_BLOCK_SIZE)
    }

    initialBytes = committedBytes
    let lastProgressEmitTime = 0
    let lastSpeedSampleTime = sessionStartTime
    let lastSpeedSampleBytes = committedBytes
    const inFlightBlockBytes = new Map<number, number>()

    const emitProgressThrottled = (force = false) => {
      const now = Date.now()
      if (!force && now - lastProgressEmitTime < 150) {
        return
      }
      lastProgressEmitTime = now

      let inflightTotal = 0
      for (const b of inFlightBlockBytes.values()) {
        inflightTotal += b
      }
      const currentTotalBytes = Math.min(expectedBytes, committedBytes + inflightTotal)
      const currentPercent = Math.min(99, Math.round((currentTotalBytes / expectedBytes) * 100))

      const sampleDuration = (now - lastSpeedSampleTime) / 1000
      if (sampleDuration >= 0.4) {
        const sampleBytes = currentTotalBytes - lastSpeedSampleBytes
        const instantSpeed =
          sampleDuration > 0 && sampleBytes > 0 ? sampleBytes / sampleDuration : 0
        smoothedSpeed =
          smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.7 + instantSpeed * 0.3
        lastSpeedSampleTime = now
        lastSpeedSampleBytes = currentTotalBytes
      }

      const sessionDuration = (now - sessionStartTime) / 1000
      const sessionBytes = currentTotalBytes - initialBytes
      const fallbackSpeed =
        sessionDuration > 0 && sessionBytes > 0 ? sessionBytes / sessionDuration : 0
      const effectiveSpeed = smoothedSpeed > 0 ? smoothedSpeed : fallbackSpeed

      onProgress?.({
        percent: currentPercent,
        receivedBytes: currentTotalBytes,
        totalBytes: expectedBytes,
        speed: Math.round(effectiveSpeed)
      })
    }

    const sourceRouter = options.router || new DualTrackSourceRouter()
    let currentSource = sourceRouter.selectBestSource(urls)
    let activeUrl = currentSource.url
    if (!transport && !customTransport) {
      const allDirect = (
        await Promise.all(urls.map(u => shouldUseDirectMultiSocketTransport(u)))
      ).every(Boolean)
      if (allDirect) {
        autoMultiSocketTransport = createMultiSocketHttpTransport({
          maxSockets: Math.max(maxConcurrency, maxInflightBlocks),
          ...(maxRedirects !== undefined ? { maxRedirects } : {}),
          ...(httpsOnly ? { httpsOnly: true } : {})
        })
      }
    }
    const activeTransport = transport || customTransport || autoMultiSocketTransport
    const blockRetryCounts = new Map<number, number>()
    const MAX_BLOCK_RETRIES = 8

    // Worker 循环执行未完成块
    const workerRun = async () => {
      while (pendingBlocks.length > 0) {
        if (signal?.aborted) throw new Error('DOWNLOAD_ABORTED')

        const effectiveConcurrency = sourceRouter.getConcurrency(activeUrl, maxConcurrency)
        while (activeInflight >= Math.min(maxInflightBlocks, effectiveConcurrency)) {
          await new Promise(r => setTimeout(r, 20))
        }

        const blockIndex = pendingBlocks.shift()
        if (blockIndex === undefined) break

        activeInflight++
        const requestUrl = activeUrl
        const start = blockIndex * FIXED_BLOCK_SIZE
        const end = Math.min(start + FIXED_BLOCK_SIZE - 1, expectedBytes - 1)
        const rangeLength = end - start + 1

        try {
          const blockBuffer = await new Promise<Buffer>((resolveNet, rejectNet) => {
            const headers: Record<string, string> = {
              Range: `bytes=${start}-${end}`,
              'Accept-Encoding': 'identity'
            }

            if (httpsOnly) {
              let parsedInitial: URL
              try {
                parsedInitial = new URL(requestUrl)
              } catch {
                const err: any = new Error(`ERR_UNSAFE_REDIRECT: invalid URL ${requestUrl}`)
                err.errorCode = 'ERR_UNSAFE_REDIRECT'
                err.nonRetryable = true
                rejectNet(err)
                return
              }
              if (
                parsedInitial.protocol !== 'https:' ||
                isPrivateOrLoopbackHostForDownload(parsedInitial.hostname)
              ) {
                const err: any = new Error(`ERR_UNSAFE_REDIRECT: blocked URL ${requestUrl}`)
                err.errorCode = 'ERR_UNSAFE_REDIRECT'
                err.nonRetryable = true
                rejectNet(err)
                return
              }
            }

            const manualNetRedirect =
              !activeTransport && (maxRedirects !== undefined || Boolean(httpsOnly))
            const req = activeTransport
              ? activeTransport.request({ url: requestUrl, method: 'GET', headers })
              : (net.request({
                  url: requestUrl,
                  method: 'GET',
                  headers,
                  ...(manualNetRedirect ? { redirect: 'manual' as const } : {})
                }) as unknown as IDownloadTransportRequest)

            let clearWorkerWatchdogs: (() => void) | null = null
            clearWorkerWatchdogs = attachDownloadWatchdogs(
              req,
              {
                taskId: `${taskId}:block:${blockIndex}`,
                signal: options.signal
              },
              stage => {
                const timeoutErr: any = new Error(`Download block watchdog timed out: ${stage}`)
                timeoutErr.errorCode = stage
                timeoutErr.isTimeout = true
                rejectNet(timeoutErr)
              }
            )

            let settled = false
            const onAbort = () => {
              if (settled) return
              settled = true
              if (clearWorkerWatchdogs) clearWorkerWatchdogs()
              try {
                if (typeof req.abort === 'function') req.abort()
              } catch {}
              rejectNet(new Error('DOWNLOAD_ABORTED'))
            }
            const safeResolve = (buf: Buffer) => {
              if (settled) return
              settled = true
              signal?.removeEventListener('abort', onAbort)
              if (clearWorkerWatchdogs) clearWorkerWatchdogs()
              resolveNet(buf)
            }
            const safeReject = (err: unknown) => {
              if (settled) return
              settled = true
              signal?.removeEventListener('abort', onAbort)
              if (clearWorkerWatchdogs) clearWorkerWatchdogs()
              rejectNet(err)
            }
            if (signal) {
              if (signal.aborted) {
                onAbort()
                return
              }
              signal.addEventListener('abort', onAbort, { once: true })
            }

            if (manualNetRedirect && typeof (req as any).on === 'function') {
              let redirectCount = 0
              let currentUrl = requestUrl
              const redirectLimit = Math.max(0, maxRedirects ?? 5)
              ;(req as any).on(
                'redirect',
                (_statusCode: number, _method: string, redirectUrl: string) => {
                  redirectCount++
                  if (redirectCount > redirectLimit) {
                    try {
                      if (typeof req.abort === 'function') req.abort()
                    } catch {}
                    const err: any = new Error(`ERR_TOO_MANY_REDIRECTS: exceeded ${redirectLimit}`)
                    err.errorCode = 'ERR_TOO_MANY_REDIRECTS'
                    err.nonRetryable = true
                    safeReject(err)
                    return
                  }
                  try {
                    const parsedNext = new URL(redirectUrl, currentUrl)
                    if (
                      httpsOnly &&
                      (parsedNext.protocol !== 'https:' ||
                        isPrivateOrLoopbackHostForDownload(parsedNext.hostname))
                    ) {
                      if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                      try {
                        if (typeof req.abort === 'function') req.abort()
                      } catch {}
                      const err: any = new Error(
                        `ERR_UNSAFE_REDIRECT: blocked redirect to ${redirectUrl}`
                      )
                      err.errorCode = 'ERR_UNSAFE_REDIRECT'
                      err.nonRetryable = true
                      rejectNet(err)
                      return
                    }
                    currentUrl = parsedNext.toString()
                  } catch {
                    if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                    try {
                      if (typeof req.abort === 'function') req.abort()
                    } catch {}
                    const err: any = new Error(`ERR_UNSAFE_REDIRECT: invalid redirect URL`)
                    err.errorCode = 'ERR_UNSAFE_REDIRECT'
                    err.nonRetryable = true
                    rejectNet(err)
                    return
                  }
                  if (typeof (req as any).followRedirect === 'function') {
                    ;(req as any).followRedirect()
                  }
                }
              )
            }

            const chunks: Buffer[] = []
            let blockReceived = 0
            req.on('response', (res: IDownloadTransportResponse) => {
              if (res.statusCode === 407) {
                if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                try {
                  if (typeof req.abort === 'function') req.abort()
                } catch {}
                const err407: any = new Error('HTTP_407_PROXY_AUTH_REQUIRED')
                err407.errorCode = 'HTTP_407'
                err407.nonRetryable = true
                rejectNet(err407)
                return
              }

              if (res.statusCode === 429) {
                if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                const retryHeader =
                  (res as any).headers?.['retry-after'] || (res as any).headers?.['Retry-After']
                const retrySec = retryHeader
                  ? parseInt(Array.isArray(retryHeader) ? retryHeader[0] : retryHeader, 10)
                  : undefined
                const res429 = sourceRouter.handle429(requestUrl, retrySec)
                const err429: any = new Error('HTTP_429_TOO_MANY_REQUESTS')
                err429.is429 = true
                err429.routerResult = res429
                rejectNet(err429)
                return
              }

              try {
                // 深度核验 Range 206 契约，防假 200/HTML 污染分片
                assertPartialResponse(res, start, end, expectedBytes)
              } catch (rangeErr) {
                if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                try {
                  if (typeof req.abort === 'function') req.abort()
                } catch {}
                rejectNet(rangeErr)
                return
              }

              res.on('data', c => {
                chunks.push(c)
                blockReceived += c.length
                inFlightBlockBytes.set(blockIndex, blockReceived)
                emitProgressThrottled(false)
              })
              res.on('end', () => {
                safeResolve(Buffer.concat(chunks))
              })
              res.on('error', err => {
                safeReject(err)
              })
            })
            req.on('error', err => {
              safeReject(err)
            })
            req.end()
          })

          if (blockBuffer.length !== rangeLength) {
            throw new Error(
              `Block ${blockIndex} length mismatch: expected ${rangeLength}, got ${blockBuffer.length}`
            )
          }

          // 排队串行写入操作系统
          await enqueueWrite(start, blockBuffer, requestUrl)
          sourceRouter.recordSuccess(requestUrl)
          completedBlocks.add(blockIndex)
          inFlightBlockBytes.delete(blockIndex)
          uncommittedBatchCount++
          committedBytes += rangeLength

          emitProgressThrottled(true)

          await flushMeta(false)
        } catch (err: any) {
          inFlightBlockBytes.delete(blockIndex)
          const msg = String(err?.message || '')
          if (signal?.aborted || msg === 'DOWNLOAD_ABORTED' || err?.nonRetryable) {
            throw err
          }
          const retries = (blockRetryCounts.get(blockIndex) ?? 0) + 1
          blockRetryCounts.set(blockIndex, retries)
          if (retries > MAX_BLOCK_RETRIES) {
            throw err
          }

          if (err?.is429) {
            // 429 降并发并将块放回未完成队列
            pendingBlocks.unshift(blockIndex)
            const best = sourceRouter.selectBestSource(urls)
            activeUrl = best.url
            await new Promise(r => setTimeout(r, 50))
          } else {
            // 超时、非 206 假响应、或瞬态网络抖动（ECONNRESET/ERR_/5xx 等）：记入源失败，放回块并切换备用源
            sourceRouter.reportFailure(requestUrl, err?.errorCode || 'NETWORK_FAILURE')
            pendingBlocks.unshift(blockIndex)
            const best = sourceRouter.selectBestSource(urls)
            activeUrl = best.url
            await new Promise(r => setTimeout(r, 100))
          }
        } finally {
          activeInflight--
        }
      }
    }

    if (pendingBlocks.length > 0) {
      const workers = Array.from({ length: Math.min(maxConcurrency, pendingBlocks.length) }, () =>
        workerRun()
      )
      await Promise.all(workers)
    }

    await writeQueue
    await flushMeta(true)
  } finally {
    autoMultiSocketTransport?.destroy()
    await fileHandle.close()
  }

  // 6. 全量整包完整性流式校验 (SHA-256 / 可选 SHA-512)
  const finalVerify = await verifyFileIntegrity(partPath)
  if (!finalVerify.valid) {
    if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)
    // 仅当非续传且全程仅单一原始候选源写入字节时才归因 failedUrl，避免误杀健康源
    const failedUrl = usedUrls.size === 1 && !isResumed ? Array.from(usedUrls)[0] : undefined
    return {
      success: false,
      actualSha256: finalVerify.actualSha256,
      finalBytes: 0,
      isResumed,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: finalVerify.errorMessage,
      ...(failedUrl ? { failedUrl } : {})
    }
  }

  // 原子重命名为最终正式目标文件 (带 Windows EBUSY 退避)
  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath)
  }
  await renameWithRetry(partPath, destPath)
  if (fs.existsSync(metaPath)) {
    try {
      fs.unlinkSync(metaPath)
    } catch {}
  }

  const totalDuration = (Date.now() - sessionStartTime) / 1000
  const finalSpeed = totalDuration > 0 ? (expectedBytes - initialBytes) / totalDuration : 0
  onProgress?.({
    percent: 100,
    receivedBytes: expectedBytes,
    totalBytes: expectedBytes,
    speed: Math.round(smoothedSpeed > 0 ? smoothedSpeed : finalSpeed)
  })
  return {
    success: true,
    actualSha256: finalVerify.actualSha256,
    finalBytes: expectedBytes,
    isResumed
  }
}
