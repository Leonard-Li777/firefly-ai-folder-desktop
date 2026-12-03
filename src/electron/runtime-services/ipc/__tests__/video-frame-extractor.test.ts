import { describe, it, expect, vi, beforeEach } from 'vitest'

// 构造合法的最小 WebP 帧（RIFF + size + WEBP），满足 video-frame-extractor 校验
function makeValidWebpBuffer(tag = 'TEST'): Buffer {
  const payload = Buffer.from(tag, 'ascii')
  const buf = Buffer.alloc(12 + payload.length)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WEBP', 8, 'ascii')
  payload.copy(buf, 12)
  return buf
}

type PendingExec = {
  filePath: string
  seekSec: string
  finish: (buf?: Buffer, err?: Error | null) => void
}

const pendingExecs: PendingExec[] = []
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>()
  const mockExecFile = vi.fn((_bin: string, args: string[], _opts: any, cb: any) => {
    const iIdx = args.indexOf('-i')
    const ssIdx = args.indexOf('-ss')
    const filePath = iIdx >= 0 ? args[iIdx + 1] : ''
    const seekSec = ssIdx >= 0 ? args[ssIdx + 1] : '0.000'
    pendingExecs.push({
      filePath,
      seekSec,
      finish: (buf = makeValidWebpBuffer(), err = null) => {
        cb(err, buf, Buffer.alloc(0))
      }
    })
  })
  return {
    ...actual,
    default: { ...actual, execFile: mockExecFile },
    execFile: mockExecFile
  }
})

vi.mock('../../system/ffmpeg-service', () => ({
  ffmpegService: {
    getFfmpegPath: () => 'ffmpeg',
    getFfprobePath: () => null
  }
}))

import {
  extractVideoFrameAsWebp,
  abortVideoFrameExtract,
  resetVideoFrameExtractorForTest,
  getVideoFrameExtractorStats
} from '../video-frame-extractor'

describe('video-frame-extractor LIFO 取消队列与 refCount 引用计数 (Ticket 04)', () => {
  beforeEach(() => {
    pendingExecs.length = 0
    resetVideoFrameExtractorForTest()
    vi.clearAllMocks()
  })

  it('同键 2 个切片并发抽帧时卸载 1 个不会误取消另一个（refCount 引用计数保护）', async () => {
    // 先占满 3 个并发槽位
    const s1 = extractVideoFrameAsWebp('D:\\v\\slot1.mp4', 1)
    const s2 = extractVideoFrameAsWebp('D:\\v\\slot2.mp4', 2)
    const s3 = extractVideoFrameAsWebp('D:\\v\\slot3.mp4', 3)
    await flush()
    expect(pendingExecs.length).toBe(3)

    // 第 4 个键进入排队队列，两个切片并发请求同一 (filePath, timestampSec)
    const sharedA = extractVideoFrameAsWebp('D:\\v\\shared.mp4', 12.5)
    const sharedB = extractVideoFrameAsWebp('D:\\v\\shared.mp4', 12.5)
    await flush()

    expect(getVideoFrameExtractorStats().queuedCount).toBe(1)
    expect(getVideoFrameExtractorStats().getRefCount('D:\\v\\shared.mp4', 12.5)).toBe(2)

    // 卸载其中 1 个切片：refCount 2 -> 1，不得撤销排队任务
    const aborted1 = abortVideoFrameExtract('D:\\v\\shared.mp4', 12.5)
    expect(aborted1).toBe(false)
    expect(getVideoFrameExtractorStats().queuedCount).toBe(1)
    expect(getVideoFrameExtractorStats().getRefCount('D:\\v\\shared.mp4', 12.5)).toBe(1)

    // 释放一个活跃槽位，shared.mp4 正常启动并完成
    pendingExecs[0].finish(makeValidWebpBuffer('S1'))
    await s1
    await flush()

    const sharedExec = pendingExecs.find(p => p.filePath === 'D:\\v\\shared.mp4')
    expect(sharedExec).toBeDefined()
    sharedExec!.finish(makeValidWebpBuffer('SHRD'))

    const [resA, resB] = await Promise.all([sharedA, sharedB])
    expect(resA.success).toBe(true)
    expect(resB.success).toBe(true)
    expect(resA.dataUrl).toBe(resB.dataUrl)

    // 清理剩余活跃槽位
    pendingExecs[1].finish()
    pendingExecs[2].finish()
    await Promise.all([s2, s3])
  })

  it('虚拟行快速滚过离屏且 refCount 归零时，排队中的任务立即被撤销', async () => {
    const s1 = extractVideoFrameAsWebp('D:\\v\\a1.mp4', 1)
    const s2 = extractVideoFrameAsWebp('D:\\v\\a2.mp4', 2)
    const s3 = extractVideoFrameAsWebp('D:\\v\\a3.mp4', 3)
    await Promise.resolve()

    const offscreen = extractVideoFrameAsWebp('D:\\v\\offscreen.mp4', 20)
    await Promise.resolve()
    expect(getVideoFrameExtractorStats().queuedCount).toBe(1)

    const aborted = abortVideoFrameExtract('D:\\v\\offscreen.mp4', 20)
    expect(aborted).toBe(true)
    expect(getVideoFrameExtractorStats().queuedCount).toBe(0)

    const res = await offscreen
    expect(res.success).toBe(false)
    expect(res.aborted).toBe(true)

    pendingExecs[0].finish()
    pendingExecs[1].finish()
    pendingExecs[2].finish()
    await Promise.all([s1, s2, s3])
  })

  it('LIFO 视口优先调度：最新进入队列的切片优先于旧排队切片获得槽位', async () => {
    const s1 = extractVideoFrameAsWebp('D:\\v\\run1.mp4', 1)
    const s2 = extractVideoFrameAsWebp('D:\\v\\run2.mp4', 2)
    const s3 = extractVideoFrameAsWebp('D:\\v\\run3.mp4', 3)
    await Promise.resolve()

    const older = extractVideoFrameAsWebp('D:\\v\\older.mp4', 10)
    const newer = extractVideoFrameAsWebp('D:\\v\\newer.mp4', 20)
    await Promise.resolve()
    expect(getVideoFrameExtractorStats().queuedCount).toBe(2)

    // 释放 1 个活跃槽位，应先启动 newer（LIFO 栈顶）
    pendingExecs[0].finish()
    await s1
    await Promise.resolve()

    expect(pendingExecs[3]?.filePath).toBe('D:\\v\\newer.mp4')

    // 再释放 1 个槽位，启动 older
    pendingExecs[1].finish()
    await s2
    await Promise.resolve()

    expect(pendingExecs[4]?.filePath).toBe('D:\\v\\older.mp4')

    pendingExecs[2].finish()
    pendingExecs[3].finish()
    pendingExecs[4].finish()
    await Promise.all([s3, older, newer])
  })

  it('ffprobe 探测阶段被 abortVideoFrameExtract 取消时立即返回 aborted 且不入队抽帧', async () => {
    const p = extractVideoFrameAsWebp('D:\\v\\probe-abort.mp4', 15)
    // 紧接在 await probeVideoInfo(filePath) 微任务尚未恢复前同步触发取消
    const aborted = abortVideoFrameExtract('D:\\v\\probe-abort.mp4', 15)
    expect(aborted).toBe(true)

    const res = await p
    expect(res.success).toBe(false)
    expect(res.aborted).toBe(true)
    expect(pendingExecs.length).toBe(0)
    expect(getVideoFrameExtractorStats().inFlightCount).toBe(0)
  })
})
