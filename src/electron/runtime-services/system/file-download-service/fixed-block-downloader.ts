/**
 * 通用文件下载与资源解压服务 — 固定 4MiB 块网格高弹性并发断点续传下载器 (Ticket 02)
 */

import { net } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type {
  ChunkDownloadOptions,
  IDownloadTransport,
  IDownloadTransportRequest,
  IDownloadTransportResponse,
  VerifiedDownloadResult
} from './types'
import { assertPartialResponse, attachDownloadWatchdogs } from './download-watchdog'
import { renameWithRetry, streamVerifySha256 } from './fs-atomics'
import { DualTrackSourceRouter } from './source-router'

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
      maxConcurrency = 4,
      maxInflightBlocks = 4,
      transport,
      signal,
      onProgress
    } = options

    const FIXED_BLOCK_SIZE = 4 * 1024 * 1024 // 4MiB
    const blockCount = Math.ceil(expectedBytes / FIXED_BLOCK_SIZE)
    const destDir = path.dirname(destPath)
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true })
    }

    // 1. 若目标正式文件已存在且哈希校验吻合，直接完成
    if (fs.existsSync(destPath) && fs.statSync(destPath).size === expectedBytes) {
      const verify = await streamVerifySha256(destPath, expectedSha256)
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
    const sessionStartTime = Date.now()
    let initialBytes = 0
    let smoothedSpeed = 0
    const fileHandle = await fs.promises.open(partPath, fs.constants.O_RDWR | fs.constants.O_CREAT)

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

      const enqueueWrite = (offset: number, buffer: Buffer): Promise<void> => {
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

      const activeTransport = transport || customTransport
      const sourceRouter = options.router || new DualTrackSourceRouter()
      let currentSource = sourceRouter.selectBestSource(urls)
      let activeUrl = currentSource.url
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

              const req = activeTransport
                ? activeTransport.request({ url: requestUrl, method: 'GET', headers })
                : (net.request({
                    url: requestUrl,
                    method: 'GET',
                    headers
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

              const chunks: Buffer[] = []
              let blockReceived = 0
              req.on('response', (res: IDownloadTransportResponse) => {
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
                  if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                  resolveNet(Buffer.concat(chunks))
                })
                res.on('error', err => {
                  if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                  rejectNet(err)
                })
              })
              req.on('error', err => {
                if (clearWorkerWatchdogs) clearWorkerWatchdogs()
                rejectNet(err)
              })
              req.end()
            })

            if (blockBuffer.length !== rangeLength) {
              throw new Error(
                `Block ${blockIndex} length mismatch: expected ${rangeLength}, got ${blockBuffer.length}`
              )
            }

            // 排队串行写入操作系统
            await enqueueWrite(start, blockBuffer)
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
            if (signal?.aborted || msg === 'DOWNLOAD_ABORTED') {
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
      await fileHandle.close()
    }

    // 6. 全量整包 SHA-256 流式校验
    const finalVerify = await streamVerifySha256(partPath, expectedSha256)
    if (!finalVerify.valid) {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath)
      return {
        success: false,
        actualSha256: finalVerify.actualSha256,
        finalBytes: 0,
        errorCode: 'CHECKSUM_MISMATCH',
        errorMessage: `CHECKSUM_MISMATCH: expected ${expectedSha256}, got ${finalVerify.actualSha256}`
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
      finalBytes: expectedBytes
    }
}
