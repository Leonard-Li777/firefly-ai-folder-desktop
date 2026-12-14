import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachDownloadWatchdogs } from '../file-download-service/download-watchdog'
import { FileDownloadService } from '../file-download-service/file-download-service'
import type { IDownloadTransport, IDownloadTransportRequest } from '../file-download-service/types'

describe('FileDownloadService 看门狗超时与 abort/finish 竞态回归测试', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.useFakeTimers()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-dl-watchdog-'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    await new Promise(r => setTimeout(r, 30))
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('attachDownloadWatchdogs: 超时应先触发 onTimeout 再调用 req.abort()', () => {
    const order: string[] = []
    const req = new EventEmitter() as any
    req.abort = () => {
      order.push('abort')
      req.emit('abort')
    }

    attachDownloadWatchdogs(req, { connectTimeoutMs: 100 }, stage => {
      order.push(`timeout:${stage}`)
    })

    vi.advanceTimersByTime(150)
    expect(order).toEqual(['timeout:CONNECT_TIMEOUT', 'abort'])
  })

  it('downloadWithVerification: STALL_TIMEOUT 触发后返回 STALL_TIMEOUT 而非 ABORTED，且保留 .part 断点', async () => {
    const destPath = path.join(tmpDir, 'payload.zip')
    const partPath = `${destPath}.part`
    // 预置已写入断点文件，验证超时中止时保留 .part 不被删除
    fs.writeFileSync(partPath, 'existing-')

    const transport: IDownloadTransport = {
      request: () => {
        const req = new EventEmitter() as unknown as IDownloadTransportRequest & EventEmitter
        const res = new EventEmitter() as any
        res.statusCode = 200
        res.headers = { 'content-length': '100000' }

        req.abort = () => {
          req.emit('abort')
        }
        req.end = () => {
          queueMicrotask(() => {
            req.emit('response', res)
            res.emit('data', Buffer.from('partial-chunk-bytes'))
            // 随后流停滞，不再发送数据或 end
          })
        }
        return req
      }
    }

    const svc = FileDownloadService.getInstance()
    const promise = svc.downloadWithVerification({
      taskId: 'test-stall-task',
      url: 'https://example.com/payload.zip',
      destPath,
      expectedBytes: 100000,
      transport
    })

    await vi.advanceTimersByTimeAsync(31000)
    const result = await promise

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('STALL_TIMEOUT')
    expect(result.errorMessage).toContain('STALL_TIMEOUT')
    expect(result.finalBytes).toBe(Buffer.byteLength('partial-chunk-bytes'))
    expect(fs.existsSync(partPath)).toBe(true)
  })

  it('downloadWithVerification: 主动 cancel() 仍返回 ABORTED 并保留 .part 断点', async () => {
    vi.useRealTimers()
    const destPath = path.join(tmpDir, 'cancel.zip')
    const partPath = `${destPath}.part`

    const transport: IDownloadTransport = {
      request: () => {
        const req = new EventEmitter() as unknown as IDownloadTransportRequest & EventEmitter
        const res = new EventEmitter() as any
        res.statusCode = 200
        res.headers = { 'content-length': '100000' }

        req.abort = () => {
          req.emit('abort')
        }
        req.end = () => {
          queueMicrotask(() => {
            req.emit('response', res)
            res.emit('data', Buffer.from('cancel-bytes'))
          })
        }
        return req
      }
    }

    const svc = FileDownloadService.getInstance()
    const promise = svc.downloadWithVerification({
      taskId: 'test-cancel-task',
      url: 'https://example.com/cancel.zip',
      destPath,
      expectedBytes: 100000,
      transport
    })

    await new Promise(r => setTimeout(r, 40))
    svc.cancel('test-cancel-task')
    const result = await promise

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('ABORTED')
    expect(fs.existsSync(partPath)).toBe(true)
  })
})
