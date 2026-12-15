import * as path from 'path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ILlamaIndexAIService } from '@firefly/types'

const mockState = vi.hoisted(() => {
  const toBuffer = vi.fn<() => Promise<Buffer>>()
  const jpeg = vi.fn()
  const resize = vi.fn()
  const rotate = vi.fn()
  const pipeline = { rotate, resize, jpeg, toBuffer }
  rotate.mockReturnValue(pipeline)
  resize.mockReturnValue(pipeline)
  jpeg.mockReturnValue(pipeline)

  const sharpFn = vi.fn(() => pipeline)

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
    pipeline,
    rotate,
    resize,
    jpeg,
    toBuffer,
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

import { LlamaIndexAIAdapter } from '../llama-index-ai-adapter'

describe('LlamaIndexAIAdapter 图片解码主备反转 (AC-1)', () => {
  let mockChat: ReturnType<typeof vi.fn>
  let adapter: LlamaIndexAIAdapter

  beforeEach(() => {
    vi.clearAllMocks()
    mockState.rotate.mockReturnValue(mockState.pipeline)
    mockState.resize.mockReturnValue(mockState.pipeline)
    mockState.jpeg.mockReturnValue(mockState.pipeline)
    mockState.sharpFn.mockReturnValue(mockState.pipeline)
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

  it.each(['sample.webp', 'anim.gif', 'photo.png', 'pic.jpg'])(
    '主路径：%s 直走异步 sharp（animated: false）且 0 次调用 createThumbnailFromPath、0 条 WARN',
    async fileName => {
      const filePath = path.join('D:\\tmp', fileName)
      const expectedBuf = Buffer.from(`jpeg-from-sharp-${fileName}`)
      mockState.toBuffer.mockResolvedValueOnce(expectedBuf)

      const result = await adapter.inference({
        prompt: '描述图片内容',
        filePath,
        skipJsonParse: true
      })

      expect(result.success).toBe(true)
      expect(mockState.sharpFn).toHaveBeenCalledTimes(1)
      expect(mockState.sharpFn).toHaveBeenCalledWith(path.resolve(filePath), { animated: false })
      expect(mockState.rotate).toHaveBeenCalledTimes(1)
      expect(mockState.resize).toHaveBeenCalledWith(800, 800, {
        fit: 'inside',
        withoutEnlargement: true
      })
      expect(mockState.jpeg).toHaveBeenCalledWith({ quality: 80 })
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

  it.each([
    { fileName: 'photo.heic', sharpErr: 'heif: unsupported codec' },
    { fileName: 'app.ico', sharpErr: 'Input file contains unsupported image format' },
    { fileName: 'huge.png', sharpErr: 'Input image exceeds pixel limit' }
  ])(
    '备路径：$fileName 触发 sharp 抛错（$sharpErr）时回退 createThumbnailFromPath 并返回 JPEG base64',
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
