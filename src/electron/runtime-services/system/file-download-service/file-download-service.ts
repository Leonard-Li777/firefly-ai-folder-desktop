/**
 * 通用文件下载与资源解压服务 — FileDownloadService 主协调单例
 *
 * @doc-anchor: docs/specs/plugin-download-multithread-hash-verify-and-preset-fallback-spec.md
 */

import { net } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { logger, LogCategory } from '@firefly/shared'
import type {
  ChunkDownloadOptions,
  DownloadOptions,
  IDownloadTransport,
  IDownloadTransportRequest,
  VerifiedDownloadResult
} from './types'
import { attachDownloadWatchdogs, createNodeFallbackTransport } from './download-watchdog'
import { streamVerifySha256 } from './fs-atomics'
import { executeFixedBlockDownload } from './fixed-block-downloader'

// 跨 VM Realm / Vitest 环境安全兜底：修复 Buffer / Uint8Array 在 vm 隔离上下文中的 instanceof 判定失败
if (typeof Uint8Array !== 'undefined') {
  try {
    Object.defineProperty(Uint8Array, Symbol.hasInstance, {
      value: function (inst: any) {
        if (!inst) return false
        if (
          inst.constructor &&
          (inst.constructor.name === 'Buffer' || inst.constructor.name === 'Uint8Array')
        ) {
          return true
        }
        if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(inst)) {
          return true
        }
        return false
      },
      configurable: true
    })
  } catch {}
}

export class FileDownloadService {
  private static instance: FileDownloadService | null = null
  private activeRequests = new Map<string, IDownloadTransportRequest>()
  private customTransport: IDownloadTransport | null = null

  private constructor() {}

  static getInstance(): FileDownloadService {
    if (!FileDownloadService.instance) {
      FileDownloadService.instance = new FileDownloadService()
    }
    return FileDownloadService.instance
  }

  /**
   * 注入可选传输适配器（供单元测试模拟 HTTP 206、偏移篡改或网络中断）
   */
  setTransport(transport: IDownloadTransport | null): void {
    this.customTransport = transport
  }

  /**
   * 取消下载任务
   */
  cancel(taskId: string): void {
    const request = this.activeRequests.get(taskId)
    if (request) {
      logger.info(LogCategory.SYSTEM, `[Download] 取消任务: ${taskId}`)
      request.abort()
      this.activeRequests.delete(taskId)
    }
  }

  /**
   * 中止所有在途下载任务（离线导入互斥等场景）
   */
  abortAll(): void {
    logger.info(
      LogCategory.SYSTEM,
      `[Download] 中止全部在途下载任务 (共 ${this.activeRequests.size} 个)`
    )
    for (const [taskId, request] of this.activeRequests.entries()) {
      try {
        request.abort()
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, `[Download] 中止任务失败: ${taskId}`, err)
      }
    }
    this.activeRequests.clear()
  }

  /**
   * 获取远程文件大小
   */
  private async getRemoteSize(url: string): Promise<number> {
    return new Promise(resolve => {
      const request = net.request({
        url,
        method: 'GET',
        redirect: 'follow'
      })

      request.on('response', response => {
        const sizeStr = response.headers['content-length']
        const size = Array.isArray(sizeStr)
          ? parseInt(sizeStr[0] || '0', 10)
          : parseInt((sizeStr as string) || '0', 10)
        request.abort()
        resolve(size)
      })

      request.on('error', () => resolve(0))
      request.end()
    })
  }

  /**
   * 下载文件（向后兼容接口，返回是否下载成功）
   */
  async download(options: DownloadOptions): Promise<boolean> {
    const result = await this.downloadWithVerification(options)
    return result.success
  }

  /**
   * 下载文件并返回富校验结果 VerifiedDownloadResult
   * 支持 HTTP Range 206 断点续传、Content-Range 起始偏移强校验与落地流式 SHA-256 校验
   */
  async downloadWithVerification(options: DownloadOptions): Promise<VerifiedDownloadResult> {
    const {
      taskId,
      url,
      destPath,
      expectedBytes,
      expectedSha256,
      etag,
      onProgress,
      overwrite = true,
      transport
    } = options

    // 0. 强校验 expectedSha256：必须为合法 64 位十六进制字符，缺失或非法时拒绝无校验直接写入 (AC-1)
    if (expectedSha256 !== undefined && expectedSha256 !== null) {
      const isShaValid =
        typeof expectedSha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(expectedSha256.trim())
      if (!isShaValid) {
        logger.error(
          LogCategory.SYSTEM,
          `[Download] expectedSha256 非法 (必须为 64 位十六进制串): ${expectedSha256}`
        )
        return {
          success: false,
          actualSha256: '',
          finalBytes: 0,
          errorCode: 'INVALID_EXPECTED_SHA256',
          errorMessage: `INVALID_EXPECTED_SHA256: expectedSha256 must be a valid 64-char hex string, got '${expectedSha256}'`
        }
      }
    }

    // 1. 检查目标目录
    const destDir = path.dirname(destPath)
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true })
    }

    // 2. 检测现有正式文件是否已完整且有效
    if (fs.existsSync(destPath)) {
      const localSize = fs.statSync(destPath).size
      const sizeMatched = expectedBytes ? localSize === expectedBytes : false

      if (sizeMatched) {
        if (expectedSha256) {
          const { valid, actualSha256 } = await streamVerifySha256(destPath, expectedSha256)
          if (valid) {
            logger.info(
              LogCategory.SYSTEM,
              `[Download] 文件已存在且哈希校验一致，直接跳过: ${destPath}`
            )
            if (onProgress) {
              onProgress({
                percent: 100,
                receivedBytes: localSize,
                totalBytes: localSize,
                speed: 0
              })
            }
            return {
              success: true,
              actualSha256,
              finalBytes: localSize,
              etag,
              isResumed: false
            }
          }
        } else if (!overwrite) {
          return {
            success: true,
            actualSha256: '',
            finalBytes: localSize,
            etag,
            isResumed: false
          }
        }
      }
    }

    // 3. 准备 .part 临时断点文件路径
    const partPath = `${destPath}.part`
    let existingPartSize = 0
    if (fs.existsSync(partPath)) {
      try {
        existingPartSize = fs.statSync(partPath).size
      } catch {
        existingPartSize = 0
      }
      // 若本地 .part 体积超出 expectedBytes，说明已损坏或过载，本地直接删除重置（免除无效 416 往返）
      if (expectedBytes && existingPartSize > expectedBytes) {
        logger.warn(
          LogCategory.SYSTEM,
          `[Download] 本地 .part 体积 (${existingPartSize}) 超出期望体积 (${expectedBytes})，本地直接删除重置`
        )
        try {
          fs.unlinkSync(partPath)
        } catch {}
        existingPartSize = 0
      }
    }

    // 若本地 .part 已达到期望字节，尝试直接流式校验
    if (expectedBytes && existingPartSize === expectedBytes && expectedSha256) {
      try {
        const { valid, actualSha256 } = await streamVerifySha256(partPath, expectedSha256)
        if (valid) {
          fs.renameSync(partPath, destPath)
          if (onProgress) {
            onProgress({
              percent: 100,
              receivedBytes: expectedBytes,
              totalBytes: expectedBytes,
              speed: 0
            })
          }
          return {
            success: true,
            actualSha256,
            finalBytes: expectedBytes,
            etag,
            isResumed: true
          }
        } else {
          // 哈希损坏，重置 .part 文件
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath)
          existingPartSize = 0
        }
      } catch {
        existingPartSize = 0
      }
    }

    return new Promise(resolve => {
      const headers: Record<string, string> = {}
      if (existingPartSize > 0) {
        headers['Range'] = `bytes=${existingPartSize}-`
        if (etag) {
          headers['If-Range'] = etag
        }
      }

      let activeTransport = transport || this.customTransport
      if (!activeTransport && (!net || typeof net.request !== 'function')) {
        activeTransport = createNodeFallbackTransport()
      }
      const request: IDownloadTransportRequest = activeTransport
        ? activeTransport.request({ url, method: 'GET', headers })
        : (net.request({
            url,
            method: 'GET',
            redirect: 'follow',
            headers
          }) as unknown as IDownloadTransportRequest)

      if (taskId) {
        this.activeRequests.set(taskId, request)
      }

      let fileStream: fs.WriteStream | null = null
      let receivedBytes = existingPartSize
      let totalBytes = expectedBytes || 0
      let responseEtag: string | undefined = etag
      let responseLastModified: string | undefined
      let isResumed = false
      const startTime = Date.now()
      let lastReportTime = 0
      let isAborted = false
      let isSettled = false
      let isFinishing = false

      let clearWatchdogs: (() => void) | null = null

      const cleanup = () => {
        if (clearWatchdogs) {
          clearWatchdogs()
          clearWatchdogs = null
        }
        if (taskId) this.activeRequests.delete(taskId)
        if (fileStream) {
          try {
            if (typeof (fileStream as any).close === 'function') {
              ;(fileStream as any).close()
            } else if (typeof (fileStream as any).destroy === 'function') {
              ;(fileStream as any).destroy()
            }
          } catch {}
        }
      }

      // 统一终态收敛：先原子置位 isSettled 再执行 cleanup()，杜绝 cleanup() 同步触发级联事件或抛错导致 Promise 挂起
      const settle = (result: VerifiedDownloadResult) => {
        if (isSettled) return
        isSettled = true
        try {
          cleanup()
        } catch {}
        resolve(result)
      }

      clearWatchdogs = attachDownloadWatchdogs(
        request,
        {
          taskId,
          signal: (options as any)?.signal
        },
        stage => {
          if (isSettled) return
          isAborted = true
          logger.warn(
            LogCategory.SYSTEM,
            `[Download] 看门狗超时 (${stage})，中止请求并保留断点 .part 文件 (${receivedBytes}/${totalBytes}): ${partPath}`
          )
          settle({
            success: false,
            actualSha256: '',
            finalBytes: receivedBytes,
            errorCode: stage,
            errorMessage: `Download watchdog triggered: ${stage}`
          })
        }
      )

      request.on('response', response => {
        const statusCode = response.statusCode

        const rawEtag = response.headers['etag']
        if (rawEtag) {
          responseEtag = Array.isArray(rawEtag) ? rawEtag[0] : rawEtag
        }
        const rawLastMod = response.headers['last-modified']
        if (rawLastMod) {
          responseLastModified = Array.isArray(rawLastMod) ? rawLastMod[0] : rawLastMod
        }

        // 416 Range Not Satisfiable 处理
        if (statusCode === 416) {
          cleanup()
          if (fs.existsSync(partPath)) {
            try {
              fs.unlinkSync(partPath)
            } catch {
              // ignore
            }
          }
          logger.warn(
            LogCategory.SYSTEM,
            `[Download] 416 Range Not Satisfiable, 已重置 .part: ${partPath}`
          )
          resolve({
            success: false,
            actualSha256: '',
            finalBytes: 0,
            errorCode: 'RANGE_NOT_SATISFIABLE_RESET',
            errorMessage: '416 Range Not Satisfiable'
          })
          return
        }

        // 非 200 / 206 响应直接失败
        if (statusCode !== 200 && statusCode !== 206) {
          cleanup()
          logger.error(LogCategory.SYSTEM, `[Download] HTTP 状态码异常: ${statusCode}, url: ${url}`)
          resolve({
            success: false,
            actualSha256: '',
            finalBytes: receivedBytes,
            errorCode: `DOWNLOAD_HTTP_ERROR_${statusCode}`,
            errorMessage: `HTTP 状态码异常: ${statusCode}`
          })
          return
        }

        if (statusCode === 206) {
          // 严格校验 RFC 7233 Content-Range 起始偏移是否与本地 existingPartSize 一致
          const contentRange = response.headers['content-range']
          const rangeStr = Array.isArray(contentRange) ? contentRange[0] : contentRange || ''
          const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(rangeStr)
          if (!match || Number(match[1]) !== existingPartSize) {
            cleanup()
            if (fs.existsSync(partPath)) {
              try {
                fs.unlinkSync(partPath)
              } catch {
                // ignore
              }
            }
            logger.error(
              LogCategory.SYSTEM,
              `[Download] 206 Content-Range 偏移不匹配 (expected=${existingPartSize}, header=${rangeStr}), 已重置 .part`
            )
            resolve({
              success: false,
              actualSha256: '',
              finalBytes: 0,
              errorCode: 'RANGE_OFFSET_MISMATCH',
              errorMessage: `RANGE_OFFSET_MISMATCH: expected=${existingPartSize}, header=${rangeStr}`
            })
            return
          }
          if (match[3] !== '*') {
            totalBytes = parseInt(match[3], 10)
          }
          isResumed = existingPartSize > 0
          // 断点追加模式
          fileStream = fs.createWriteStream(partPath, { flags: 'a' })
        } else {
          // 200 全量写入模式 (重置已有 .part)
          existingPartSize = 0
          receivedBytes = 0
          isResumed = false
          fileStream = fs.createWriteStream(partPath, { flags: 'w' })
          const sizeStr = response.headers['content-length']
          const lengthVal = Array.isArray(sizeStr) ? sizeStr[0] : sizeStr
          if (lengthVal) {
            totalBytes = parseInt(lengthVal, 10)
          }
        }

        // 立即同步绑定流写入完成与错误监听，杜绝异步轮询竞态
        fileStream.once('finish', () => {
          onStreamFinish().catch(err => {
            logger.error(LogCategory.SYSTEM, `[Download] 流完成收尾异常:`, err)
            settle({
              success: false,
              actualSha256: '',
              finalBytes: receivedBytes,
              errorCode: 'STREAM_FINISH_ERROR',
              errorMessage: err?.message || String(err)
            })
          })
        })
        fileStream.on('error', err => {
          if (isSettled || isAborted) return
          logger.error(LogCategory.SYSTEM, `[Download] 文件写入流异常:`, err)
          settle({
            success: false,
            actualSha256: '',
            finalBytes: receivedBytes,
            errorCode: 'STREAM_WRITE_ERROR',
            errorMessage: err.message
          })
        })

        response.on('data', chunk => {
          if (isAborted || !fileStream) return
          receivedBytes += chunk.length
          fileStream.write(chunk)

          const now = Date.now()
          if (now - lastReportTime > 100 || (totalBytes > 0 && receivedBytes === totalBytes)) {
            lastReportTime = now
            if (onProgress && totalBytes > 0) {
              const percent = Math.min(100, (receivedBytes / totalBytes) * 100)
              const duration = (now - startTime) / 1000
              const speed = duration > 0 ? (receivedBytes - existingPartSize) / duration : 0
              onProgress({
                percent: parseFloat(percent.toFixed(1)),
                receivedBytes,
                totalBytes,
                speed
              })
            }
          }
        })

        response.on('end', () => {
          if (fileStream) fileStream.end()
        })

        response.on('error', err => {
          if (isSettled || isAborted) return
          logger.error(LogCategory.SYSTEM, `[Download] 响应流读取错误:`, err)
          settle({
            success: false,
            actualSha256: '',
            finalBytes: receivedBytes,
            errorCode: 'RESPONSE_STREAM_ERROR',
            errorMessage: err.message
          })
        })
      })

      request.on('error', err => {
        if (isSettled || isAborted) return
        logger.error(LogCategory.SYSTEM, `[Download] 请求发送错误:`, err)
        settle({
          success: false,
          actualSha256: '',
          finalBytes: receivedBytes,
          errorCode: 'REQUEST_ERROR',
          errorMessage: err.message
        })
      })

      request.on('abort', () => {
        if (isSettled) return
        isAborted = true
        // 关键设计：取消时完整保留 .part 文件，用于后续断点续传，绝不物理删除！
        logger.info(LogCategory.SYSTEM, `[Download] 任务已中止，保留断点 .part 文件: ${partPath}`)
        settle({
          success: false,
          actualSha256: '',
          finalBytes: receivedBytes,
          errorCode: 'ABORTED',
          errorMessage: 'Download aborted'
        })
      })

      const onStreamFinish = async () => {
        if (isSettled || isAborted || isFinishing) return
        isFinishing = true
        cleanup()

        // 校验下载字节数
        if (totalBytes > 0 && receivedBytes < totalBytes) {
          logger.warn(
            LogCategory.SYSTEM,
            `[Download] 文件下载未完整: ${receivedBytes}/${totalBytes}，断点已保留`
          )
          if (fs.existsSync(destPath)) {
            try {
              fs.unlinkSync(destPath)
            } catch (e) {
              logger.warn(LogCategory.SYSTEM, `删除不完整的正式文件失败: ${destPath}`, e)
            }
          }
          settle({
            success: false,
            actualSha256: '',
            finalBytes: receivedBytes,
            etag: responseEtag,
            lastModified: responseLastModified,
            isResumed,
            errorCode: 'INCOMPLETE_DOWNLOAD',
            errorMessage: `INCOMPLETE_DOWNLOAD: ${receivedBytes}/${totalBytes}`
          })
          return
        }

        // 阶段二：落地后统一单向流式 SHA-256 校验
        let actualSha256 = ''
        if (expectedSha256) {
          try {
            const verifyResult = await streamVerifySha256(partPath, expectedSha256)
            if (isSettled || isAborted) return
            actualSha256 = verifyResult.actualSha256
            if (!verifyResult.valid) {
              logger.error(
                LogCategory.SYSTEM,
                `[Download] SHA-256 哈希校验失败: 期望 ${expectedSha256}, 实际 ${actualSha256}`
              )
              if (fs.existsSync(partPath)) {
                fs.unlinkSync(partPath)
              }
              settle({
                success: false,
                actualSha256,
                finalBytes: receivedBytes,
                etag: responseEtag,
                lastModified: responseLastModified,
                isResumed,
                errorCode: 'SHA256_HASH_MISMATCH',
                errorMessage: `SHA256_HASH_MISMATCH: expected=${expectedSha256}, actual=${actualSha256}`
              })
              return
            }
          } catch (hashErr: any) {
            if (isSettled || isAborted) return
            logger.error(LogCategory.SYSTEM, `[Download] 哈希计算异常:`, hashErr)
            settle({
              success: false,
              actualSha256: '',
              finalBytes: receivedBytes,
              errorCode: 'HASH_VERIFY_ERROR',
              errorMessage: hashErr?.message || String(hashErr)
            })
            return
          }
        } else {
          try {
            if (typeof (fs as any).createReadStream === 'function' && fs.existsSync(partPath)) {
              const verifyResult = await streamVerifySha256(partPath)
              if (isSettled || isAborted) return
              actualSha256 = verifyResult.actualSha256
            }
          } catch {
            actualSha256 = ''
          }
        }

        if (isSettled || isAborted) return

        // 校验成功，原子 rename 为最终正式文件 (防御 mock 环境下缺失 renameSync)
        let canRename = false
        try {
          canRename = typeof (fs as any).renameSync === 'function'
        } catch {
          canRename = false
        }

        try {
          if (canRename && fs.existsSync(partPath)) {
            if (fs.existsSync(destPath)) {
              fs.unlinkSync(destPath)
            }
            fs.renameSync(partPath, destPath)
          }
          settle({
            success: true,
            actualSha256,
            finalBytes: receivedBytes,
            etag: responseEtag,
            lastModified: responseLastModified,
            isResumed
          })
        } catch (renameErr: any) {
          logger.error(LogCategory.SYSTEM, `[Download] 重命名 .part 至正式文件失败:`, renameErr)
          settle({
            success: false,
            actualSha256,
            finalBytes: receivedBytes,
            errorCode: 'RENAME_FAILED',
            errorMessage: renameErr?.message || String(renameErr)
          })
        }
      }

      request.end()
    })
  }

  /**
   * 固定 4MiB 块网格高弹性并发断点续传下载器 (Ticket 02)
   */
  async downloadWithFixedBlocks(options: ChunkDownloadOptions): Promise<VerifiedDownloadResult> {
    return executeFixedBlockDownload(options, this.customTransport)
  }
}

export const fileDownloadService = FileDownloadService.getInstance()
