import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const spawnMock = vi.fn()

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process')
  const patched = {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args)
  }
  return {
    ...patched,
    default: patched
  }
})

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn()
  }
}))

vi.mock('../ffmpeg-service', () => ({
  ffmpegService: {
    getFfmpegPath: () => 'mock-ffmpeg',
    getFfprobePath: () => null
  }
}))

vi.mock('@firefly/shared', async () => {
  const actual = await vi.importActual<typeof import('@firefly/shared')>('@firefly/shared')
  return {
    ...actual,
    ResourceLocator: {
      resolveSafeMediaCwd: () => process.cwd()
    }
  }
})

import { LocalVideoStreamService } from '../local-video-stream-service'

describe('LocalVideoStreamService 背压控制', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    LocalVideoStreamService.resetForTest()
  })

  afterEach(async () => {
    await LocalVideoStreamService.getInstance().shutdown()
    LocalVideoStreamService.resetForTest()
  })

  it('当 res.write 返回 false 时暂停 proc.stdout，触发 drain 后恢复，且关闭后清理 drain 监听', async () => {
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const proc = Object.assign(new EventEmitter(), {
      pid: 99999,
      stdout,
      stderr,
      kill: vi.fn()
    })
    spawnMock.mockReturnValue(proc)

    const svc = LocalVideoStreamService.getInstance()

    // 注入最小会话并直接驱动 handleHttp 验证背压与槽位状态
    const session = {
      streamId: 'abcdef0123456789abcdef01',
      filePath: 'C:\\test\\movie.avi',
      fileKey: 'movie.avi|100|1',
      token: '0123456789abcdef0123456789abcdef',
      probeMeta: {
        startPts: null,
        timeBase: null,
        startTimeSec: 0,
        startTimeOriginMismatch: false,
        durationSec: 600,
        videoCodec: 'mpeg4',
        audioCodec: 'mp3',
        hasAudio: true,
        width: 1280,
        height: 720,
        pixFmt: 'yuv420p',
        bitsPerRawSample: 8,
        videoProfile: null,
        sampleAspectRatio: null,
        displayAspectRatio: null,
        rotationDeg: 0,
        videoStreamIndex: 0
      },
      baseMode: 'transcode' as const,
      pendingSeekPlan: {
        sid: 1,
        targetSec: 0,
        actualStartSec: 0,
        inputSeekSecStr: '0.000000',
        mode: 'transcode' as const
      },
      seekSeq: 1,
      streamUrl: '',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      generation: 0,
      closed: false,
      activeInstances: new Map()
    }
    ;(svc as any).serverPort = 45678
    ;(svc as any).sessions.set(session.streamId, session)

    const pauseSpy = vi.spyOn(stdout, 'pause')
    const resumeSpy = vi.spyOn(stdout, 'resume')

    let allowWrite = false
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead: vi.fn(function (this: any) {
        this.headersSent = true
      }),
      write: vi.fn(() => allowWrite),
      end: vi.fn(function (this: any) {
        this.writableEnded = true
      }),
      destroy: vi.fn(function (this: any) {
        this.destroyed = true
      })
    })
    const req = {
      method: 'GET',
      url: `/stream/${session.streamId}?token=${session.token}&t=0&sid=1`,
      headers: {}
    }

    await (svc as any).handleHttp(req, res)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(svc.getReservedGlobalSlots()).toBe(1)

    // 模拟 FFmpeg 输出 chunk 但响应缓冲区已满（res.write 返回 false）
    stdout.emit('data', Buffer.alloc(64 * 1024))
    expect(res.write).toHaveBeenCalledTimes(1)
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(stdout.isPaused()).toBe(true)

    // 模拟底层 socket 可写（drain），应恢复 stdout 读取
    resumeSpy.mockClear()
    allowWrite = true
    res.emit('drain')
    expect(resumeSpy).toHaveBeenCalledTimes(1)
    expect(stdout.isPaused()).toBe(false)

    // 进程正常结束，释放槽位并清理 drain 监听器
    proc.emit('exit', 0, null)
    proc.emit('close', 0, null)
    expect(svc.getReservedGlobalSlots()).toBe(0)
    expect(res.listenerCount('drain')).toBe(0)
  })
})
