import * as path from 'path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ILlamaIndexAIService } from '@firefly/types'

const mockState = vi.hoisted(() => {
  const toBuffer = vi.fn<() => Promise<Buffer>>()
  const jpeg = vi.fn()
  const flatten = vi.fn()
  const resize = vi.fn()
  const rotate = vi.fn()
  const pipeline = { rotate, resize, flatten, jpeg, toBuffer }
  rotate.mockReturnValue(pipeline)
  resize.mockReturnValue(pipeline)
  flatten.mockReturnValue(pipeline)
  jpeg.mockReturnValue(pipeline)

  const sharpCache = vi.fn()
  const sharpFn = Object.assign(
    vi.fn(() => pipeline),
    { cache: sharpCache }
  )

  const fsStat = vi.fn()
  const fsReadFile = vi.fn()

  const createFromPath = vi.fn()
  const createThumbnailFromPath = vi.fn()
  const nativeImageMock: {
    createFromPath: ReturnType<typeof vi.fn>
    createThumbnailFromPath?: ReturnType<typeof vi.fn>
  } = {
    createFromPath,
    createThumbnailFromPath
  }

  const loggerMock = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }

  return {
    sharpFn,
    sharpCache,
    pipeline,
    rotate,
    resize,
    flatten,
    jpeg,
    toBuffer,
    fsStat,
    fsReadFile,
    createFromPath,
    createThumbnailFromPath,
    nativeImageMock,
    loggerMock,
    runtimeContextSize: 8192 as number | null
  }
})

vi.mock('electron', () => ({
  nativeImage: mockState.nativeImageMock
}))

vi.mock('fs/promises', () => ({
  stat: mockState.fsStat,
  readFile: mockState.fsReadFile
}))

vi.mock('sharp', () => ({
  default: mockState.sharpFn
}))

vi.mock('@firefly/electron-llamaIndex-service', () => ({
  LlamaIndexAIService: {
    getInstance: vi.fn(() => null)
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: mockState.loggerMock
  }
})

vi.mock('@firefly/core-engine', () => ({
  JSONParser: {
    parse: vi.fn((text: string) => text)
  }
}))

vi.mock('@app/languages', () => ({
  t: (template: string, params?: Record<string, string>) => {
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (_, k: string) => params[k] ?? '')
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    getRuntimeContextSize: () => mockState.runtimeContextSize,
    isDSparkActive: () => false
  }
}))

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(() => 'llama')
    })
  }
}))

vi.mock('../../runtime-services/database/database-service', () => ({
  databaseService: {
    db: null
  }
}))

vi.mock('../../runtime-services/filesystem/audio-converter', () => ({
  audioConverter: {
    convertToStandard: vi.fn()
  }
}))

import {
  LlamaIndexAIAdapter,
  MAX_IMAGE_FILE_BYTES,
  THUMBNAIL_FALLBACK_TIMEOUT_MS
} from '../llama-index-ai-adapter'

// 在 beforeEach 清空调用记录之前，捕获模块初始化期间对 sharp.cache(false) 的一次性调用
const initialSharpCacheCalls = [...mockState.sharpCache.mock.calls]

describe('LlamaIndexAIAdapter 图片解码主备加固 (AC-1)', () => {
  let mockChat: ReturnType<typeof vi.fn>
  let adapter: LlamaIndexAIAdapter

  beforeEach(() => {
    vi.clearAllMocks()
    mockState.rotate.mockReturnValue(mockState.pipeline)
    mockState.resize.mockReturnValue(mockState.pipeline)
    mockState.flatten.mockReturnValue(mockState.pipeline)
    mockState.jpeg.mockReturnValue(mockState.pipeline)
    mockState.sharpFn.mockReturnValue(mockState.pipeline)
    mockState.fsStat.mockResolvedValue({ size: 2048, isFile: () => true })
    mockState.fsReadFile.mockResolvedValue(Buffer.from('raw-image-bytes'))
    mockState.nativeImageMock.createThumbnailFromPath = mockState.createThumbnailFromPath
    mockState.runtimeContextSize = 8192

    mockChat = vi.fn().mockResolvedValue({
      success: true,
      message: '{"ok":true}'
    })
    adapter = new LlamaIndexAIAdapter({
      chat: mockChat,
      healthCheck: vi.fn().mockResolvedValue(true)
    } as unknown as ILlamaIndexAIService)
  })

  it('模块初始化一次性调用 sharp.cache(false) 防止 Windows libvips EBUSY', () => {
    expect(initialSharpCacheCalls).toEqual([[false]])
  })

  it.each(['sample.webp', 'anim.gif', 'photo.png', 'pic.jpg'])(
    '主路径：%s 走异步 Buffer 读盘 + sharp({ animated: false }) + flatten(#ffffff)，0 次调用 createThumbnailFromPath、0 条 WARN',
    async fileName => {
      const filePath = path.join('D:\\tmp', fileName)
      const rawBuf = Buffer.from(`raw-bytes-${fileName}`)
      const expectedBuf = Buffer.from(`jpeg-from-sharp-${fileName}`)
      mockState.fsStat.mockResolvedValueOnce({ size: rawBuf.length })
      mockState.fsReadFile.mockResolvedValueOnce(rawBuf)
      mockState.toBuffer.mockResolvedValueOnce(expectedBuf)

      const result = await adapter.inference({
        prompt: '描述图片内容',
        filePath,
        skipJsonParse: true
      })

      expect(result.success).toBe(true)
      expect(mockState.fsStat).toHaveBeenCalledWith(path.resolve(filePath))
      expect(mockState.fsReadFile).toHaveBeenCalledWith(path.resolve(filePath))
      expect(mockState.sharpFn).toHaveBeenCalledTimes(1)
      expect(mockState.sharpFn).toHaveBeenCalledWith(rawBuf, { animated: false })
      expect(mockState.rotate).toHaveBeenCalledTimes(1)
      expect(mockState.resize).toHaveBeenCalledWith(800, 800, {
        fit: 'inside',
        withoutEnlargement: true
      })
      expect(mockState.flatten).toHaveBeenCalledWith({ background: '#ffffff' })
      expect(mockState.jpeg).toHaveBeenCalledWith({ quality: 80 })
      expect(mockState.resize.mock.invocationCallOrder[0]).toBeLessThan(
        mockState.flatten.mock.invocationCallOrder[0]
      )
      expect(mockState.flatten.mock.invocationCallOrder[0]).toBeLessThan(
        mockState.jpeg.mock.invocationCallOrder[0]
      )
      expect(mockState.toBuffer).toHaveBeenCalledTimes(1)
      expect(mockState.createFromPath).not.toHaveBeenCalled()
      expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
      expect(mockState.loggerMock.warn).not.toHaveBeenCalled()

      expect(mockChat).toHaveBeenCalledTimes(1)
      const sentMessages = mockChat.mock.calls[0][0]
      expect(sentMessages[0].content).toEqual([
        { type: 'text', text: '描述图片内容' },
        {
          type: 'image_url',
          image_url: { url: `data:image/jpeg;base64,${expectedBuf.toString('base64')}` }
        }
      ])
    }
  )

  it('边界放行：文件体积恰好等于 100 MB 时正常走 sharp 主路径不误杀', async () => {
    const filePath = path.join('D:\\tmp', 'exact-100mb.jpg')
    const expectedBuf = Buffer.from('jpeg-from-sharp-exact-100mb')
    const exactBoundaryBuf = { length: MAX_IMAGE_FILE_BYTES } as unknown as Buffer
    mockState.fsStat.mockResolvedValueOnce({ size: MAX_IMAGE_FILE_BYTES, isFile: () => true })
    mockState.fsReadFile.mockResolvedValueOnce(exactBoundaryBuf)
    mockState.toBuffer.mockResolvedValueOnce(expectedBuf)

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath,
      skipJsonParse: true
    })

    expect(result.success).toBe(true)
    expect(mockState.sharpFn).toHaveBeenCalledWith(exactBoundaryBuf, { animated: false })
    expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(mockState.loggerMock.warn).not.toHaveBeenCalled()
  })

  it('预处理硬失败（非普通文件如目录/FIFO）：直接抛错且 0 次读盘、0 次调用 createThumbnailFromPath', async () => {
    const filePath = path.join('D:\\tmp', 'not-a-file.png')
    mockState.fsStat.mockResolvedValueOnce({ size: 0, isFile: () => false })

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('not a regular file')
    expect(mockState.fsReadFile).not.toHaveBeenCalled()
    expect(mockState.sharpFn).not.toHaveBeenCalled()
    expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(mockChat).not.toHaveBeenCalled()
  })

  it('预处理硬失败（fs.stat 超 100 MB）：直接抛错且 0 次读盘、0 次调用 createThumbnailFromPath', async () => {
    const filePath = path.join('D:\\tmp', 'oversized.png')
    mockState.fsStat.mockResolvedValueOnce({ size: MAX_IMAGE_FILE_BYTES + 1 })

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('exceeds limit')
    expect(mockState.fsReadFile).not.toHaveBeenCalled()
    expect(mockState.sharpFn).not.toHaveBeenCalled()
    expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(mockChat).not.toHaveBeenCalled()
  })

  it('预处理硬失败（TOCTOU 读盘后 fileBuffer.length 超 100 MB）：直接抛错且 0 次调用 sharp 与 createThumbnailFromPath', async () => {
    const filePath = path.join('D:\\tmp', 'growing.jpg')
    mockState.fsStat.mockResolvedValueOnce({ size: 1024 })
    mockState.fsReadFile.mockResolvedValueOnce({ length: MAX_IMAGE_FILE_BYTES + 1 })

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('exceeds limit')
    expect(mockState.sharpFn).not.toHaveBeenCalled()
    expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(mockChat).not.toHaveBeenCalled()
  })

  it('预处理硬失败（sharp 抛 limitInputPixels 像素超限）：直接抛错且 0 次调用 createThumbnailFromPath', async () => {
    const filePath = path.join('D:\\tmp', 'pixel-bomb.png')
    mockState.toBuffer.mockRejectedValueOnce(new Error('Input image exceeds pixel limit'))

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('Input image exceeds pixel limit')
    expect(mockState.createThumbnailFromPath).not.toHaveBeenCalled()
    expect(mockChat).not.toHaveBeenCalled()
  })

  it.each([
    { fileName: 'photo.heic', sharpErr: 'heif: unsupported codec' },
    { fileName: 'app.ico', sharpErr: 'Input file contains unsupported image format' }
  ])(
    '备路径：$fileName 触发格式不兼容（$sharpErr）时回退 createThumbnailFromPath 并返回 JPEG base64',
    async ({ fileName, sharpErr }) => {
      const filePath = path.join('D:\\tmp', fileName)
      const fallbackBuf = Buffer.from(`jpeg-from-thumb-${fileName}`)
      mockState.toBuffer.mockRejectedValueOnce(new Error(sharpErr))
      const toJPEG = vi.fn(() => fallbackBuf)
      mockState.createThumbnailFromPath.mockResolvedValueOnce({
        isEmpty: () => false,
        toJPEG
      })

      const result = await adapter.inference({
        prompt: '识别图片',
        filePath,
        skipJsonParse: true
      })

      expect(result.success).toBe(true)
      expect(mockState.createFromPath).not.toHaveBeenCalled()
      expect(mockState.createThumbnailFromPath).toHaveBeenCalledTimes(1)
      expect(mockState.createThumbnailFromPath).toHaveBeenCalledWith(path.resolve(filePath), {
        width: 800,
        height: 800
      })
      expect(toJPEG).toHaveBeenCalledWith(80)
      expect(mockState.loggerMock.debug).toHaveBeenCalled()
      expect(mockState.loggerMock.warn).not.toHaveBeenCalled()

      expect(mockChat).toHaveBeenCalledTimes(1)
      const sentMessages = mockChat.mock.calls[0][0]
      expect(sentMessages[0].content).toEqual([
        { type: 'text', text: '识别图片' },
        {
          type: 'image_url',
          image_url: { url: `data:image/jpeg;base64,${fallbackBuf.toString('base64')}` }
        }
      ])
    }
  )

  it('备路径 8s 超时：正确 clearTimeout、吞掉延迟 reject 杜绝 UnhandledPromiseRejection 且返回含双原因错误', async () => {
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    try {
      const filePath = path.join('D:\\tmp', 'stalled.heic')
      mockState.toBuffer.mockRejectedValueOnce(new Error('heif: unsupported codec'))

      let rejectDelayedThumb!: (err: Error) => void
      mockState.createThumbnailFromPath.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectDelayedThumb = reject
          })
      )

      const inferencePromise = adapter.inference({
        prompt: '识别图片',
        filePath
      })

      await vi.advanceTimersByTimeAsync(THUMBNAIL_FALLBACK_TIMEOUT_MS)
      const result = await inferencePromise

      expect(result.success).toBe(false)
      expect(result.error).toContain('heif: unsupported codec')
      expect(result.error).toContain(`timed out after ${THUMBNAIL_FALLBACK_TIMEOUT_MS}ms`)
      expect(clearTimeoutSpy).toHaveBeenCalled()
      expect(mockState.loggerMock.warn).toHaveBeenCalledTimes(1)
      expect(mockChat).not.toHaveBeenCalled()

      // 模拟超时后底层 Shell 缩略图 Promise 延迟 reject，冲刷微任务队列确认不会触发 UnhandledPromiseRejection
      rejectDelayedThumb(new Error('delayed shell thumbnail rejection'))
      await Promise.resolve()
      await new Promise<void>(resolve => queueMicrotask(resolve))
      expect(unhandledRejections).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      clearTimeoutSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('双失败（thumbnail 抛错）：记 WARN、抛含双原因错误且外层返回 { success: false, error }', async () => {
    const filePath = path.join('D:\\tmp', 'corrupt.heic')
    mockState.toBuffer.mockRejectedValueOnce(new Error('sharp decode boom'))
    mockState.createThumbnailFromPath.mockRejectedValueOnce(new Error('shell thumbnail failed'))

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('sharp decode boom')
    expect(result.error).toContain('shell thumbnail failed')
    expect(mockState.loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(mockChat).not.toHaveBeenCalled()
  })

  it('双失败（thumbnail 返回空图）：记 WARN、抛含双原因错误且外层返回 { success: false, error }', async () => {
    const filePath = path.join('D:\\tmp', 'empty.ico')
    mockState.toBuffer.mockRejectedValueOnce(new Error('sharp unsupported ico'))
    mockState.createThumbnailFromPath.mockResolvedValueOnce({
      isEmpty: () => true,
      toJPEG: vi.fn()
    })

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('sharp unsupported ico')
    expect(result.error).toContain('createThumbnailFromPath returned empty image')
    expect(mockState.loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(mockChat).not.toHaveBeenCalled()
  })

  it('双失败（createThumbnailFromPath 不可用）：记 WARN、抛含双原因错误且外层返回 { success: false, error }', async () => {
    const filePath = path.join('D:\\tmp', 'broken.bmp')
    mockState.toBuffer.mockRejectedValueOnce(new Error('sharp bmp error'))
    mockState.nativeImageMock.createThumbnailFromPath = undefined

    const result = await adapter.inference({
      prompt: '识别图片',
      filePath
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('sharp bmp error')
    expect(result.error).toContain('nativeImage.createThumbnailFromPath is not available')
    expect(mockState.loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(mockChat).not.toHaveBeenCalled()
  })
})
