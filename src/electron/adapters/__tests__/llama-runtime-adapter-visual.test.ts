import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { VisualInputUnusableError } from '@firefly/core-engine'

const { createChatCompletionMock, getModelCapabilityMock } = vi.hoisted(() => ({
  createChatCompletionMock: vi.fn(),
  getModelCapabilityMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    getLocale: () => 'zh-CN'
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('@firefly/electron-llamaIndex-service', () => ({
  llamaServerService: {
    chatCompletion: createChatCompletionMock,
    isRunning: vi.fn(() => true)
  }
}))

vi.mock('@app/languages', () => ({
  t: (text: string, vars?: Record<string, any>) =>
    vars ? text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : text
}))

vi.mock('../../runtime-services/llama', () => ({
  modelCapabilityDetector: {
    detectCapabilities: getModelCapabilityMock
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    getSnapshot: vi.fn(() => ({
      model: 'qwen2.5-vl-7b'
    }))
  }
}))

import { LlamaRuntimeAdapter } from '../llama-runtime-adapter'
import { resolveThumbnailAbsolutePath } from '../../runtime-services/analysis-queue-service/file-processor/stage2-thumbnail-helper'

describe('resolveThumbnailAbsolutePath (AC-4)', () => {
  it('覆盖 4 种路径解析场景（空路径 / 绝对路径 / 相对路径+工作区根 / 相对路径无工作区根）', () => {
    expect(resolveThumbnailAbsolutePath('D:\\workspace', undefined)).toBeUndefined()
    expect(resolveThumbnailAbsolutePath('D:\\workspace', '   ')).toBeUndefined()

    const absPath = path.resolve(os.tmpdir(), 'thumbs', 'a1b2.webp')
    expect(resolveThumbnailAbsolutePath('D:\\workspace', absPath)).toBe(path.normalize(absPath))

    const rootDir = path.resolve(os.tmpdir(), 'ws-root')
    const relJoined = resolveThumbnailAbsolutePath(rootDir, '.firefly/thumbnails/a1b2.webp')
    expect(relJoined).toBe(path.resolve(rootDir, '.firefly/thumbnails/a1b2.webp'))

    expect(resolveThumbnailAbsolutePath(undefined, '.firefly/thumbnails/a1b2.webp')).toBeUndefined()
    expect(resolveThumbnailAbsolutePath('', '.firefly/thumbnails/a1b2.webp')).toBeUndefined()
  })
})

describe('LlamaRuntimeAdapter.prepareVisualInput & video_cover WebP->JPEG 转码 (AC-5 / AC-11)', () => {
  let tmpDir: string
  let pureBlackWebp: string
  let pureWhiteWebp: string
  let rgbaSubjectPng: string
  let darkNightSubjectWebp: string
  let wideWebp: string
  let corruptWebp: string

  beforeAll(async () => {
    sharp.cache(false)
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ff-visual-guard-'))

    pureBlackWebp = path.join(tmpDir, 'black.webp')
    await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 0, g: 0, b: 0 } }
    })
      .webp()
      .toFile(pureBlackWebp)

    pureWhiteWebp = path.join(tmpDir, 'white.webp')
    await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 255, g: 255, b: 255 } }
    })
      .webp()
      .toFile(pureWhiteWebp)

    // 透明底 + 中央彩色图形：经白底 flatten 后 RGB 方差远大于 3，必须判定 usable=true
    rgbaSubjectPng = path.join(tmpDir, 'rgba-subject.png')
    const subjectOverlay = await sharp({
      create: { width: 40, height: 40, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } }
    })
      .png()
      .toBuffer()
    await sharp({
      create: { width: 120, height: 80, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .composite([{ input: subjectOverlay, left: 40, top: 20 }])
      .png()
      .toFile(rgbaSubjectPng)

    // 暗夜景（底色较暗但含明亮主体）：stdev >= 3，必须不被误杀
    darkNightSubjectWebp = path.join(tmpDir, 'night-subject.webp')
    const brightLamp = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 235, g: 200, b: 80 } }
    })
      .png()
      .toBuffer()
    await sharp({
      create: { width: 160, height: 100, channels: 3, background: { r: 10, g: 12, b: 18 } }
    })
      .composite([{ input: brightLamp, left: 60, top: 30 }])
      .webp()
      .toFile(darkNightSubjectWebp)

    // 宽图 WebP (>500px)，验证 video_cover 模式触发缩放并转码为 JPEG
    wideWebp = path.join(tmpDir, 'wide-cover.webp')
    await sharp({
      create: { width: 800, height: 400, channels: 3, background: { r: 30, g: 90, b: 180 } }
    })
      .composite([{ input: brightLamp, left: 300, top: 180 }])
      .webp()
      .toFile(wideWebp)

    corruptWebp = path.join(tmpDir, 'corrupt.webp')
    await fs.promises.writeFile(corruptWebp, Buffer.from('RIFF\x00\x00\x00\x00WEBPcorrupt'))
  })

  afterAll(async () => {
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    getModelCapabilityMock.mockResolvedValue({
      isMultimodal: true,
      maxContextLength: 8192
    })
    createChatCompletionMock.mockResolvedValue({
      choices: [{ message: { content: '{"smartName":"测试","description":"有效画面"}' } }]
    })
  })

  it('prepareVisualInput 准确识别纯黑/纯白/损坏图并放行透明含主体图与暗夜景图', async () => {
    const adapter = new LlamaRuntimeAdapter()

    const blackRes = await adapter.prepareVisualInput(pureBlackWebp)
    expect(blackRes.usable).toBe(false)

    const whiteRes = await adapter.prepareVisualInput(pureWhiteWebp)
    expect(whiteRes.usable).toBe(false)

    const rgbaRes = await adapter.prepareVisualInput(rgbaSubjectPng)
    expect(rgbaRes.usable).toBe(true)

    const nightRes = await adapter.prepareVisualInput(darkNightSubjectWebp)
    expect(nightRes.usable).toBe(true)

    const corruptRes = await adapter.prepareVisualInput(corruptWebp)
    expect(corruptRes.usable).toBe(false)
  })

  it('video_cover 模式将 WebP 内存转码为 data:image/jpeg;base64,... 且宽 > 500 时缩放至 <= 500px', async () => {
    const adapter = new LlamaRuntimeAdapter()
    await adapter.inference({
      messages: [{ role: 'user', content: '请分析视频封面' }],
      filePath: wideWebp,
      visualInputKind: 'video_cover'
    })

    expect(createChatCompletionMock).toHaveBeenCalledTimes(1)
    const sentMessages = createChatCompletionMock.mock.calls[0][0].messages
    const userMsg = sentMessages.find((m: any) => m.role === 'user')
    const imagePart = Array.isArray(userMsg?.content)
      ? userMsg.content.find((p: any) => p.type === 'image')
      : undefined
    const url: string = imagePart?.data || ''
    expect(url.startsWith('data:image/jpeg;base64,')).toBe(true)

    const jpegBuf = Buffer.from(url.slice('data:image/jpeg;base64,'.length), 'base64')
    const meta = await sharp(jpegBuf).metadata()
    expect(meta.format).toBe('jpeg')
    expect(meta.width).toBeLessThanOrEqual(500)
  })

  it('video_cover 模式遇到损坏 WebP 抛出 VisualInputUnusableError（不被 catch 吞掉）', async () => {
    const adapter = new LlamaRuntimeAdapter()
    await expect(
      adapter.inference({
        messages: [{ role: 'user', content: '请分析视频封面' }],
        filePath: corruptWebp,
        visualInputKind: 'video_cover'
      })
    ).rejects.toBeInstanceOf(VisualInputUnusableError)
    expect(createChatCompletionMock).not.toHaveBeenCalled()
  })
})
