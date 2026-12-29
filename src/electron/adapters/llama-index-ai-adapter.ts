/**
 * LlamaIndex AI适配器
 * 实现Core Engine与AI服务的解耦，提供依赖注入机制
 * 确保Core Engine的纯净性，不直接依赖具体的AI服务实现
 */

import { nativeImage, type NativeImage } from 'electron'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'fs/promises'
import os from 'node:os'
import sharp from 'sharp'
import * as path from 'path'
import { ffmpegService } from '../runtime-services/system/ffmpeg-service'
import type {
  IAIAdapter,
  IAIInferenceRequest,
  IAIInferenceResponse,
  AIChatMessage,
  ILlamaIndexAIService
} from '@firefly/types'
import type {
  ICoreEngine,
  IModelCapabilityAdapter,
  ILlamaRuntimeAdapter
} from '@firefly/core-engine'
import { getEditionPolicy } from '../../shared/edition'
import {
  createDisabledAIServiceNullObject,
  getRegisteredGenerativeService
} from '../main/generative'
import {
  logger,
  LogCategory,
  FileCategory,
  isCategory,
  isDecodableImage,
  getMimeTypeByExtension,
  calculateFileFingerprint,
  isSubPath,
  isPathEqual
} from '@firefly/shared'
import { engineBridgeService } from '../runtime-services/engine-bridge'
import { DEFAULT_IMAGE_MAX_EDGE, pickImageMaxEdge } from './image-budget'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import { databaseService } from '../runtime-services/database/database-service'
import { audioConverter } from '../runtime-services/filesystem/audio-converter'
// PRD-0049：accelerationMemoryService 已清退（BEST_ACCELERATION 配置键删除）
import { JSONParser } from '@firefly/core-engine'
import { t } from '@app/languages'

/** 图片预处理单文件体积硬上限（100 MB），防压缩文件读盘 OOM */
export const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024

/** 备路径 OS 缩略图解码调用等待超时上限（8s），防止异常 Windows Shell 缩略图处理器永久挂死 */
export const THUMBNAIL_FALLBACK_TIMEOUT_MS = 8000

/** Ticket 03 (Spec §2.4.2): 视频/音频多模态有界 Data URI 硬预算 */
export const VIDEO_MAX_KEYFRAMES = 4
export const VIDEO_FRAME_MAX_EDGE = 768
export const VIDEO_FRAME_MAX_BYTES = 256 * 1024
export const VIDEO_TOTAL_PAYLOAD_MAX_BYTES = 1024 * 1024
export const AUDIO_PREVIEW_MAX_DURATION_SEC = 60
export const AUDIO_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024

export interface BoundedVideoKeyframeBudget {
  maxFrames?: number
  maxEdgePx?: number
  maxFrameBytes?: number
  maxTotalBytes?: number
  cachedFramePaths?: readonly string[]
}

/**
 * 校验单帧/总载荷硬边界并在解码编码边界前置拒绝（防大视频整文件 Base64 OOM）。
 */
export function validateBoundedKeyframeBuffers(
  frames: ReadonlyArray<Buffer>,
  budget?: Pick<BoundedVideoKeyframeBudget, 'maxFrames' | 'maxFrameBytes' | 'maxTotalBytes'>
): Buffer[] {
  const maxFrames = Math.min(
    VIDEO_MAX_KEYFRAMES,
    Math.max(1, budget?.maxFrames ?? VIDEO_MAX_KEYFRAMES)
  )
  const maxFrameBytes = budget?.maxFrameBytes ?? VIDEO_FRAME_MAX_BYTES
  const maxTotalBytes = budget?.maxTotalBytes ?? VIDEO_TOTAL_PAYLOAD_MAX_BYTES

  if (frames.length === 0) {
    throw new Error('VIDEO_KEYFRAMES_EMPTY: no keyframes extracted')
  }
  if (frames.length > maxFrames) {
    throw new Error(`VIDEO_KEYFRAMES_LIMIT_EXCEEDED: ${frames.length} > ${maxFrames}`)
  }

  let totalBytes = 0
  const validated: Buffer[] = []
  for (let i = 0; i < frames.length; i++) {
    const buf = frames[i]
    if (!buf || buf.byteLength === 0) {
      throw new Error(`VIDEO_KEYFRAME_EMPTY: frame[${i}]`)
    }
    if (buf.byteLength > maxFrameBytes) {
      throw new Error(
        `VIDEO_KEYFRAME_TOO_LARGE: frame[${i}] ${buf.byteLength}B > ${maxFrameBytes}B`
      )
    }
    totalBytes += buf.byteLength
    if (totalBytes > maxTotalBytes) {
      throw new Error(`VIDEO_TOTAL_PAYLOAD_TOO_LARGE: ${totalBytes}B > ${maxTotalBytes}B`)
    }
    validated.push(buf)
  }
  return validated
}

/**
 * 视频抽 1~4 帧缩放 JPEG（优先复用缓存关键帧，无缓存时经 FFmpeg 抽取并严格有界校验）。
 */
export async function extractBoundedVideoKeyframes(
  videoPath: string,
  budget?: BoundedVideoKeyframeBudget
): Promise<Buffer[]> {
  const maxFrames = Math.min(
    VIDEO_MAX_KEYFRAMES,
    Math.max(1, budget?.maxFrames ?? VIDEO_MAX_KEYFRAMES)
  )
  const maxEdgePx = Math.min(
    VIDEO_FRAME_MAX_EDGE,
    Math.max(128, budget?.maxEdgePx ?? VIDEO_FRAME_MAX_EDGE)
  )
  const maxFrameBytes = budget?.maxFrameBytes ?? VIDEO_FRAME_MAX_BYTES
  const maxTotalBytes = budget?.maxTotalBytes ?? VIDEO_TOTAL_PAYLOAD_MAX_BYTES

  if (budget?.cachedFramePaths && budget.cachedFramePaths.length > 0) {
    const loaded: Buffer[] = []
    for (const p of budget.cachedFramePaths.slice(0, maxFrames)) {
      const scaled = await sharp(p)
        .resize(maxEdgePx, maxEdgePx, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer()
      loaded.push(scaled)
    }
    return validateBoundedKeyframeBuffers(loaded, { maxFrames, maxFrameBytes, maxTotalBytes })
  }

  const ffmpegPath = ffmpegService.getFfmpegPath()
  if (!ffmpegPath) {
    throw new Error('FFMPEG_UNAVAILABLE: cannot extract bounded video keyframes')
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'firefly-vid-frames-'))
  try {
    const outPattern = path.join(tempDir, 'frame_%02d.jpg')
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      videoPath,
      '-vf',
      `fps=1/5,scale='min(${maxEdgePx},iw)':'min(${maxEdgePx},ih)':force_original_aspect_ratio=decrease`,
      '-frames:v',
      String(maxFrames),
      '-q:v',
      '5',
      outPattern
    ]
    await new Promise<void>((resolve, reject) => {
      execFile(ffmpegPath, args, { timeout: 20_000 }, err => {
        if (err) reject(err)
        else resolve()
      })
    })
    const files = (await fs.readdir(tempDir))
      .filter(f => f.endsWith('.jpg'))
      .sort()
      .slice(0, maxFrames)

    if (files.length === 0) {
      // 极短视频回退抽取首帧
      const fallbackPath = path.join(tempDir, 'frame_01.jpg')
      await new Promise<void>((resolve, reject) => {
        execFile(
          ffmpegPath,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            videoPath,
            '-vf',
            `scale='min(${maxEdgePx},iw)':'min(${maxEdgePx},ih)':force_original_aspect_ratio=decrease`,
            '-frames:v',
            '1',
            '-q:v',
            '5',
            fallbackPath
          ],
          { timeout: 15_000 },
          err => (err ? reject(err) : resolve())
        )
      })
      files.push('frame_01.jpg')
    }

    const buffers: Buffer[] = []
    for (const file of files) {
      buffers.push(await fs.readFile(path.join(tempDir, file)))
    }
    return validateBoundedKeyframeBuffers(buffers, { maxFrames, maxFrameBytes, maxTotalBytes })
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * 音频 FFmpeg 输出侧强制 `-t 60 -ar 16000 -ac 1` 生成 16kHz 单声道 PCM WAV，
 * 读取有界缓冲后在 `finally` 清理临时文件，严禁泄漏临时 WAV。
 */
export async function convertAudioToBoundedPreviewWav(
  inputPath: string,
  maxDurationSec: number = AUDIO_PREVIEW_MAX_DURATION_SEC
): Promise<{ buffer: Buffer; truncatedDurationSec: number }> {
  const durationSec = Math.min(
    AUDIO_PREVIEW_MAX_DURATION_SEC,
    Math.max(1, Math.floor(maxDurationSec))
  )
  const ffmpegPath = ffmpegService.getFfmpegPath()
  if (!ffmpegPath) {
    // 无 FFmpeg 时回退 audioConverter（同样校验体积上限）
    const standardWavPath = await audioConverter.convertToStandard(inputPath)
    const buffer = await fs.readFile(standardWavPath)
    if (buffer.byteLength > AUDIO_MAX_PAYLOAD_BYTES) {
      throw new Error(
        `AUDIO_PAYLOAD_TOO_LARGE: ${buffer.byteLength}B > ${AUDIO_MAX_PAYLOAD_BYTES}B`
      )
    }
    return { buffer, truncatedDurationSec: durationSec }
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'firefly-audio-preview-'))
  const outWav = path.join(tempDir, `${randomBytes(8).toString('hex')}.wav`)
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          inputPath,
          '-t',
          String(durationSec),
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          outWav
        ],
        { timeout: 30_000 },
        err => (err ? reject(err) : resolve())
      )
    })
    const buffer = await fs.readFile(outWav)
    if (buffer.byteLength === 0) {
      throw new Error('AUDIO_PREVIEW_EMPTY')
    }
    if (buffer.byteLength > AUDIO_MAX_PAYLOAD_BYTES) {
      throw new Error(
        `AUDIO_PAYLOAD_TOO_LARGE: ${buffer.byteLength}B > ${AUDIO_MAX_PAYLOAD_BYTES}B`
      )
    }
    return { buffer, truncatedDurationSec: durationSec }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * `cover_output_dir` 安全 Staging 校验与原子入库（Spec §2.4.2）：
 * - 拒绝 `..` / 绝对路径 / 符号链接逃逸；
 * - 校验 `X-File-Fingerprint` 与非空内容后原子 rename 进受管 CAS 缓存。
 */
export async function promoteStagedCoverToCas(options: {
  stagingDir: string
  stagedFileName: string
  expectedFingerprint: string
  responseFingerprint: string
  casTargetPath: string
}): Promise<void> {
  if (!options.expectedFingerprint || options.responseFingerprint !== options.expectedFingerprint) {
    throw new Error('COVER_STAGING_FINGERPRINT_MISMATCH')
  }
  if (
    !options.stagedFileName ||
    path.isAbsolute(options.stagedFileName) ||
    options.stagedFileName.includes('..') ||
    options.stagedFileName.includes('/') ||
    options.stagedFileName.includes('\\')
  ) {
    throw new Error('COVER_STAGING_PATH_TRAVERSAL_REJECTED')
  }
  const resolvedStagingRoot = await fs.realpath(options.stagingDir)
  const candidatePath = path.join(resolvedStagingRoot, options.stagedFileName)
  const stat = await fs.lstat(candidatePath)
  if (stat.isSymbolicLink()) {
    throw new Error('COVER_STAGING_SYMLINK_REJECTED')
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error('COVER_STAGING_EMPTY_OR_INVALID')
  }
  const resolvedCandidate = await fs.realpath(candidatePath)
  if (!isSubPath(resolvedStagingRoot, resolvedCandidate)) {
    throw new Error('COVER_STAGING_ESCAPE_REJECTED')
  }
  await fs.mkdir(path.dirname(options.casTargetPath), { recursive: true })
  await fs.rename(resolvedCandidate, options.casTargetPath)
}

// 模块初始化一次性禁用进程级 libvips 缓存，避免 Windows 下延迟释放文件句柄导致后续重命名/移动触发 EBUSY
if (typeof sharp?.cache === 'function') {
  sharp.cache(false)
}

type NativeImageWithThumbnail = typeof nativeImage & {
  createThumbnailFromPath?: (
    filePath: string,
    maxSize: { width: number; height: number }
  ) => Promise<NativeImage>
}

/**
 * 判断 sharp 异常是否属于像素安全上限（limitInputPixels）触发的硬失败。
 * 命中时严禁回退 OS 缩略图，避免绕过保护在主进程侧通过 WIC 展开超大位图引发 OOM。
 */
function isSharpPixelLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /exceeds pixel limit|limitInputPixels/i.test(msg)
}

/**
 * 带调用等待超时的异步 OS 缩略图解码：
 * Electron 当前 createThumbnailFromPath 不支持 AbortSignal，此处 8s 为调用等待上限，
 * 通过 finally 清理定时器并对原始 Promise 挂载空 catch 吞掉超时后的延迟 reject，杜绝 UnhandledPromiseRejection。
 */
async function createThumbnailWithTimeout(
  normalizedPath: string,
  maxImageEdge: number
): Promise<NativeImage> {
  const createThumb = (nativeImage as NativeImageWithThumbnail).createThumbnailFromPath
  if (typeof createThumb !== 'function') {
    throw new Error('nativeImage.createThumbnailFromPath is not available')
  }
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const thumbPromise: Promise<NativeImage> = Promise.resolve(
      createThumb.call(nativeImage, normalizedPath, {
        width: maxImageEdge,
        height: maxImageEdge
      })
    )
    thumbPromise.catch(() => {})
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(
          new Error(`createThumbnailFromPath timed out after ${THUMBNAIL_FALLBACK_TIMEOUT_MS}ms`)
        )
      }, THUMBNAIL_FALLBACK_TIMEOUT_MS)
    })
    return await Promise.race([thumbPromise, timeoutPromise])
  } finally {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
    }
  }
}

/**
 * 全异步图片解码主备两级链路：
 * 1. 前置 stat 100 MB 门控 + 异步 Buffer 读盘 + 二次 length 校验（闭合 TOCTOU 窗口）
 * 2. 主路径：sharp(fileBuffer, { animated: false }).rotate().resize(...).flatten('#ffffff').jpeg(80)
 * 3. 备路径：仅格式/编解码器不兼容时回退带 8s 超时的 createThumbnailFromPath；体积超限与像素超限禁回退
 */
async function decodeImageToJpegBuffer(
  normalizedPath: string,
  maxImageEdge: number
): Promise<Buffer> {
  const stat = await fs.stat(normalizedPath)
  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    throw new Error(`Image path is not a regular file: ${normalizedPath}`)
  }
  if (stat.size > MAX_IMAGE_FILE_BYTES) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[LlamaIndexAIAdapter] 图片体积超过安全上限，拒绝预处理: ${stat.size} > ${MAX_IMAGE_FILE_BYTES}`
    )
    throw new Error(
      `Image file size (${stat.size} bytes) exceeds limit (${MAX_IMAGE_FILE_BYTES} bytes)`
    )
  }

  const fileBuffer = await fs.readFile(normalizedPath)
  if (fileBuffer.length > MAX_IMAGE_FILE_BYTES) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[LlamaIndexAIAdapter] 读盘后图片缓冲区体积超过安全上限，拒绝预处理: ${fileBuffer.length} > ${MAX_IMAGE_FILE_BYTES}`
    )
    throw new Error(
      `Image buffer size (${fileBuffer.length} bytes) exceeds limit (${MAX_IMAGE_FILE_BYTES} bytes)`
    )
  }

  try {
    // 主路径：异步 Buffer 读盘 + sharp 解码（libuv 线程池，不阻塞主线程 Event Loop；
    // animated: false 避免动图多帧膨胀；flatten('#ffffff') 避免透明底 PNG/WebP 合成为纯黑底导致 VLM 失真；
    // 保留 sharp 默认 limitInputPixels (~2.68 亿像素) 兼顾 108MP/200MP 旗舰手机照片与内存安全）
    return await sharp(fileBuffer, { animated: false })
      .rotate()
      .resize(maxImageEdge, maxImageEdge, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 80 })
      .toBuffer()
  } catch (sharpError) {
    const sharpErrMsg = sharpError instanceof Error ? sharpError.message : String(sharpError)

    // 安全护栏：像素上限类异常归为预处理硬失败，严禁回退 OS 缩略图
    if (isSharpPixelLimitError(sharpError)) {
      logger.warn(
        LogCategory.AI_SERVICE,
        '[LlamaIndexAIAdapter] 图片像素超过安全上限，拒绝回退系统缩略图:',
        sharpErrMsg
      )
      throw new Error(`Image pixel limit exceeded (sharp: ${sharpErrMsg})`)
    }

    // 备路径：仅在普通格式/编解码器不兼容（如 .heic/.ico/.bmp/.jp2/.jxl）抛错时回退异步 OS 缩略图解码
    if (typeof (nativeImage as NativeImageWithThumbnail).createThumbnailFromPath === 'function') {
      logger.debug(
        LogCategory.AI_SERVICE,
        '[LlamaIndexAIAdapter] sharp处理图片失败，回退至系统缩略图解码:',
        sharpErrMsg
      )
      try {
        const thumb = await createThumbnailWithTimeout(normalizedPath, maxImageEdge)
        if (!thumb || thumb.isEmpty()) {
          throw new Error('createThumbnailFromPath returned empty image')
        }
        return thumb.toJPEG(80)
      } catch (thumbError) {
        const thumbErrMsg = thumbError instanceof Error ? thumbError.message : String(thumbError)
        logger.warn(
          LogCategory.AI_SERVICE,
          '[LlamaIndexAIAdapter] 图片主备解码均失败:',
          `sharp=${sharpErrMsg}; thumbnail=${thumbErrMsg}`
        )
        throw new Error(`Image decode failed (sharp: ${sharpErrMsg}; thumbnail: ${thumbErrMsg})`)
      }
    } else {
      const thumbErrMsg = 'nativeImage.createThumbnailFromPath is not available'
      logger.warn(
        LogCategory.AI_SERVICE,
        '[LlamaIndexAIAdapter] 图片解码失败且系统缩略图不可用:',
        `sharp=${sharpErrMsg}; thumbnail=${thumbErrMsg}`
      )
      throw new Error(`Image decode failed (sharp: ${sharpErrMsg}; thumbnail: ${thumbErrMsg})`)
    }
  }
}
/**
 * LlamaIndex AI适配器接口
 * 提供Core Engine的依赖注入机制
 */
export interface ILlamaIndexAIAdapter {
  /**
   * 向Core Engine注入AI服务
   */
  injectAIService(coreEngine: ICoreEngine): void

  /**
   * 从Core Engine移除AI服务
   */
  removeAIService(coreEngine: ICoreEngine): void
}

/**
 * LlamaIndex AI适配器实现类
 * 实现IAIAdapter接口，用于Core Engine的AI推理
 */
export class LlamaIndexAIAdapter implements IAIAdapter, ILlamaRuntimeAdapter {
  private llamaIndexService: ILlamaIndexAIService | null = null
  capabilityAdapter!: IModelCapabilityAdapter

  constructor(llamaIndexService?: ILlamaIndexAIService) {
    // 优先使用传入的实例，否则按版本策略读取已装配的全局单例（允许为 null）
    this.llamaIndexService =
      llamaIndexService ??
      (!getEditionPolicy().hasCapability('generative_llm')
        ? createDisabledAIServiceNullObject()
        : getRegisteredGenerativeService())

    if (logger) {
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] LlamaIndex AI适配器已创建')
    }
  }

  /**
   * 获取内部 AI 服务实例（支持动态获取）
   */
  private getService(): ILlamaIndexAIService {
    if (!this.llamaIndexService) {
      if (!getEditionPolicy().hasCapability('generative_llm')) {
        this.llamaIndexService = createDisabledAIServiceNullObject()
      } else {
        this.llamaIndexService = getRegisteredGenerativeService()
      }
    }

    if (!this.llamaIndexService) {
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI服务尚未初始化，无法执行操作')
      throw new Error(t('AI服务未就绪，请稍后重试'))
    }

    return this.llamaIndexService
  }

  /**
   * AI推理接口实现
   * 将Core Engine的推理请求适配到LlamaIndexAIService
   */
  async inference(request: {
    prompt?: string
    temperature?: number
    maxTokens?: number
    filePath?: string
    response_format?: { type: 'json_object' | 'text' }
    json_schema?: any
    messages?: Array<{
      role: 'system' | 'user' | 'assistant'
      content: string | Array<{ type: string; text?: string; image_url?: any; input_audio?: any }>
    }>
    signal?: AbortSignal
    isSpeedy?: boolean
    disableThinking?: boolean
    enableThinking?: boolean
    skipJsonParse?: boolean
    /**
     * 频率惩罚（对应 llama.cpp 的 `--repeat-penalty`）。
     * 缺省不传时由下层沿用既有缺省值 1.1；2026-10-12 用户裁定：快速命名与其余链路
     * 统一使用该默认值（不再显式传 0 关闭重复惩罚）。
     * 注意：本适配器是 Core Engine `ICoreEngineAdapters.llamaRuntime` 的实际注入实现
     * （见 `adapters/index.ts::createCoreEngineAdapters`），**必须在此显式声明并透传**，
     * 否则上游传值会在这一层被静默丢弃、回落到下层缺省 1.1
     * （历史上曾因此让上游显式传入的 0 变成 no-op）。
     */
    frequency_penalty?: number
    /** 存在惩罚。缺省不传时由下层沿用既有缺省值 0.3 */
    presence_penalty?: number
    /** 是否启用 DSpark / 草稿投机采样加速 */
    isDSpark?: boolean
  }): Promise<{
    success: boolean
    response?: any
    error?: string
    processingTime?: number
  }> {
    try {
      const service = this.getService()
      const startTime = Date.now()
      let messages: AIChatMessage[] = []
      // ... (省略部分逻辑以匹配上下文，实际应用中会包含原有推理逻辑)

      // 1. 初始化消息列表
      if (request.messages && request.messages.length > 0) {
        messages = request.messages as AIChatMessage[]
      } else if (request.prompt) {
        // 如果没有消息但有prompt，创建默认用户消息
        messages = [{ role: 'user', content: request.prompt }]
      }
      // 创建副本以避免修改原始引用
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 执行AI推理:', {
        promptLength: messages.map(m => m.content).join('').length,
        hasFilePath: !!request.filePath,
        hasMessages: !!request.messages
      })

      // 2. 如果提供了文件路径，注入文件内容
      if (request.filePath) {
        const ext = request.filePath.split('.').pop()?.toLowerCase() || ''
        const mimeType = this.getMimeType(ext)
        let mediaPart: any = null

        // 检查当前平台是否为 Ollama
        const configOrchestrator = ConfigOrchestrator.getInstance()
        const aiEngine = configOrchestrator.getValue<string>('AI_ENGINE')
        const isOllama = aiEngine === 'ollama'

        try {
          if (
            isCategory(request.filePath, FileCategory.IMAGE) &&
            isDecodableImage(request.filePath)
          ) {
            let buffer: Buffer

            // 图片最长边必须随引擎**真实**上下文窗口收敛：视觉 token 与像素面积成正比，
            // 固定 800px 在 2048 窗口的引擎上单张图即可吃掉大半窗口，请求会被 llama-server
            // 以 `exceeds the available context size` 拒绝（2026-10-29 事故）。
            const runtimeCtx = engineBridgeService.getRuntimeContextSize?.() ?? null
            const maxImageEdge = pickImageMaxEdge(runtimeCtx)
            if (maxImageEdge < DEFAULT_IMAGE_MAX_EDGE) {
              logger.warn(
                LogCategory.AI_SERVICE,
                `[LlamaIndexAIAdapter] 引擎上下文窗口较小 (${runtimeCtx ?? 'unknown'})，` +
                  `图片最长边由 ${DEFAULT_IMAGE_MAX_EDGE}px 收敛到 ${maxImageEdge}px 以适配窗口`
              )
            }

            const normalizedPath = path.resolve(request.filePath)
            buffer = await decodeImageToJpegBuffer(normalizedPath, maxImageEdge)

            mediaPart = {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${buffer.toString('base64')}` }
            }
          } else if (isCategory(request.filePath, FileCategory.VIDEO)) {
            // Ticket 03 (Spec §2.4.2): 严禁整文件 readFile Base64 OOM，改抽 1~4 帧有界缩放 JPEG
            const keyframes = await extractBoundedVideoKeyframes(request.filePath)
            const frameBase64List = keyframes.map(buf => buf.toString('base64'))
            if (isOllama) {
              let lastUserMsgIndex = -1
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === 'user') {
                  lastUserMsgIndex = i
                  break
                }
              }
              if (lastUserMsgIndex !== -1) {
                messages[lastUserMsgIndex].images = [
                  ...(messages[lastUserMsgIndex].images || []),
                  ...frameBase64List
                ]
              } else {
                messages.push({ role: 'user', content: '', images: frameBase64List })
              }
            } else {
              mediaPart = frameBase64List.map(b64 => ({
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${b64}` }
              }))
            }
          } else if (isCategory(request.filePath, FileCategory.AUDIO)) {
            // Ticket 03 (Spec §2.4.2): 输出侧强制 -t 60 -ar 16000 -ac 1 生成 16kHz 单声道 PCM WAV 并在 finally 清理
            logger.info(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 开始将音频转换为 60s 预览标准 WAV: ${request.filePath}`
            )
            const startTimeConv = Date.now()
            const { buffer, truncatedDurationSec } = await convertAudioToBoundedPreviewWav(
              request.filePath,
              AUDIO_PREVIEW_MAX_DURATION_SEC
            )
            const audioBase64 = buffer.toString('base64')
            logger.info(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 音频 60s 预览转换完成 (${truncatedDurationSec}s, ${buffer.byteLength}B)，耗时: ${Date.now() - startTimeConv}ms`
            )

            if (isOllama) {
              // 针对 Ollama 的特殊音频处理：放入 images 字段
              // 找到最后一条用户消息
              let lastUserMsgIndex = -1
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === 'user') {
                  lastUserMsgIndex = i
                  break
                }
              }

              if (lastUserMsgIndex !== -1) {
                messages[lastUserMsgIndex].images = [
                  ...(messages[lastUserMsgIndex].images || []),
                  audioBase64
                ]
              } else {
                messages.push({ role: 'user', content: '', images: [audioBase64] })
              }
            } else {
              // 非 Ollama 引擎（如 llama-server 或 Cloud）使用标准数据 URL，并明示 60s 预览截断
              mediaPart = {
                type: 'audio_url',
                audio_url: {
                  url: `data:audio/wav;base64,${audioBase64}`,
                  previewTruncatedSec: truncatedDurationSec
                }
              }
            }
          }

          if (mediaPart) {
            const mediaParts = Array.isArray(mediaPart) ? mediaPart : [mediaPart]
            // 找到最后一条用户消息
            let lastUserMsgIndex = -1
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i].role === 'user') {
                lastUserMsgIndex = i
                break
              }
            }

            if (lastUserMsgIndex !== -1) {
              const lastMsg = messages[lastUserMsgIndex]
              let newContent: any[] = []

              if (typeof lastMsg.content === 'string') {
                newContent = [{ type: 'text', text: lastMsg.content }]
              } else if (Array.isArray(lastMsg.content)) {
                newContent = [...lastMsg.content]
              }

              newContent.push(...mediaParts)

              // 更新消息
              messages[lastUserMsgIndex] = {
                ...lastMsg,
                content: newContent
              }
            } else {
              // 如果没有用户消息，创建一个新的
              messages.push({
                role: 'user',
                content: mediaParts
              })
            }
          }
        } catch (fileError) {
          const errorMsg = fileError instanceof Error ? fileError.message : String(fileError)
          // 判断是否为多模态文件
          const isMultimodalFile =
            (isCategory(request.filePath || '', FileCategory.IMAGE) &&
              isDecodableImage(request.filePath || '')) ||
            isCategory(request.filePath || '', FileCategory.AUDIO) ||
            isCategory(request.filePath || '', FileCategory.VIDEO)

          if (isMultimodalFile) {
            // 多模态文件处理失败应该抛出错误，而非静默忽略
            logger.error(
              LogCategory.AI_SERVICE,
              `[LlamaIndexAIAdapter] 多模态文件处理失败 (${ext}):`,
              errorMsg
            )
            throw new Error(
              t('处理多模态文件失败 [{filePath}]: {errorMsg}', {
                filePath: request.filePath,
                errorMsg
              })
            )
          } else {
            // 其他文件类型可以静默忽略（如文本文件等）
            logger.warn(
              LogCategory.AI_SERVICE,
              '[LlamaIndexAIAdapter] 读取或处理文件失败，忽略文件内容:',
              errorMsg
            )
          }
        }
      }

      let isSpeedy = request.isSpeedy || false
      let fileFingerprint: string | undefined = undefined

      if (request.filePath) {
        fileFingerprint = '0'.repeat(32)
        try {
          if (databaseService && databaseService.db) {
            const row = databaseService.db
              .prepare(
                `
              SELECT wf.file_fingerprint, wf.path, w.type
              FROM workspace_files wf
              JOIN workspaces w ON w.workspace_id = wf.workspace_id
              WHERE wf.path = ?
              LIMIT 1
            `
              )
              .get(request.filePath) as { file_fingerprint?: string; path?: string; type?: string }

            if (row) {
              if (row.type === 'SPEEDY') {
                isSpeedy = true
              }
              if (row.file_fingerprint) {
                fileFingerprint = row.file_fingerprint
              }
            } else {
              // 备选方案1：若 workspace_files 尚无记录（例如新文件正处于队列分析阶段），
              // 查询 workspaces 表判断 filePath 是否属于 SPEEDY 工作区
              try {
                const workspaces = databaseService.db
                  .prepare(`SELECT path, type FROM workspaces`)
                  .all() as Array<{ path: string; type: string }>
                if (Array.isArray(workspaces)) {
                  for (const ws of workspaces) {
                    if (
                      ws.path &&
                      (isSubPath(ws.path, request.filePath) ||
                        isPathEqual(ws.path, request.filePath))
                    ) {
                      if (ws.type === 'SPEEDY') {
                        isSpeedy = true
                      }
                      break
                    }
                  }
                }
              } catch {
                // 静默忽略无此表或 mock 数据库环境
              }
            }

            // 备选方案2：若指纹仍为 0000... 伪指纹，实时计算真实文件指纹
            if (fileFingerprint === '0'.repeat(32)) {
              try {
                const calcFp = await calculateFileFingerprint(request.filePath)
                if (calcFp) {
                  fileFingerprint = calcFp
                }
              } catch (fpErr) {
                logger.warn(
                  LogCategory.AI_SERVICE,
                  '[LlamaIndexAIAdapter] 实时计算文件指纹失败:',
                  fpErr
                )
              }
            }
          }
        } catch (e) {
          logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 获取文件指纹失败:', e)
        }
      }

      const isDSpark = request.isDSpark ?? engineBridgeService.isDSparkActive?.() ?? false
      const response = await service.chat(messages, false, {
        isDSpark,
        temperature: request.temperature,
        maxTokens: request.maxTokens,
        response_format: request.response_format,
        json_schema: request.json_schema,
        signal: request.signal, // 透传中止信号，支持取消请求
        isSpeedy,
        fileFingerprint,
        disableThinking: request.disableThinking || request.enableThinking === false,
        enableThinking: request.enableThinking,
        // 采样惩罚项原样透传：未传时保持 undefined，交由 service-switch-manager 沿用缺省值（1.1 / 0.3）
        frequency_penalty: request.frequency_penalty,
        presence_penalty: request.presence_penalty
      })
      const processingTime = Date.now() - startTime
      // 创建副本以避免修改原始引用
      // logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 原始响应:', response)

      // 提取响应文本
      let rawResponseText = ''
      if (typeof response.message === 'string') {
        rawResponseText = response.message
      } else if (
        response.message &&
        typeof response.message === 'object' &&
        'content' in response.message
      ) {
        const content = (response.message as { content: string | Array<{ text?: string }> }).content
        if (typeof content === 'string') {
          rawResponseText = content
        } else if (Array.isArray(content)) {
          rawResponseText = content.map(c => c.text || '').join(' ')
        }
      }

      // 统一使用 JSONParser 处理 <think> 标签并提取 JSON 字符串；
      // 若调用方显式指定 skipJsonParse（如找补容错解析），则原样透传原始文本并严格保留 success/error
      const responseText = request.skipJsonParse
        ? rawResponseText
        : (JSONParser.parse(rawResponseText) as Record<string, unknown> | undefined)

      // PRD-0049：accelerationMemoryService 已清退（BEST_ACCELERATION 配置键删除）

      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI推理完成 (预览):', responseText)
      return {
        success: response.success,
        response: responseText,
        processingTime,
        error: response.error
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] AI推理失败:', errorMessage)

      return {
        success: false,
        error: errorMessage
      }
    }
  }

  private getMimeType(ext: string): string {
    return getMimeTypeByExtension(ext)
  }

  /**
   * 健康检查接口实现
   */
  async checkHealth(): Promise<{ healthy: boolean; error?: string }> {
    try {
      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 执行健康检查')

      const service = this.getService()
      const healthy = await service.healthCheck()

      logger.debug(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 健康检查完成:', { healthy })

      return { healthy }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error(LogCategory.AI_SERVICE, '[LlamaIndexAIAdapter] 健康检查失败:', errorMessage)

      return {
        healthy: false,
        error: errorMessage
      }
    }
  }
}

/**
 * Core Engine AI适配器实现类
 * 提供依赖注入机制，确保Core Engine与AI服务的解耦
 */
export class CoreEngineAIAdapter implements ILlamaIndexAIAdapter {
  constructor() {
    if (logger) {
      logger.debug(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] Core Engine AI适配器已创建')
    }
  }

  /**
   * 向Core Engine注入AI服务
   * 实现依赖注入机制，保持Core Engine的纯净性
   */
  injectAIService(coreEngine: ICoreEngine): void {
    try {
      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] 开始向Core Engine注入AI服务')

      // 通过版本感知工厂/全局端口解析 AI 服务
      const aiService = !getEditionPolicy().hasCapability('generative_llm')
        ? createDisabledAIServiceNullObject()
        : getRegisteredGenerativeService()
      if (!aiService) {
        throw new Error('AI Service not initialized')
      }

      // 创建 LlamaIndex AI 适配器 (实现 ILlamaRuntimeAdapter)
      const llamaAdapter = new LlamaIndexAIAdapter(aiService)

      // 注入到 Core Engine
      if ('setAIAdapter' in coreEngine && typeof (coreEngine as any).setAIAdapter === 'function') {
        ;(coreEngine as any).setAIAdapter(llamaAdapter)
      } else if (
        'injectAIService' in coreEngine &&
        typeof (coreEngine as any).injectAIService === 'function'
      ) {
        ;(coreEngine as any).injectAIService(llamaAdapter)
      } else {
        logger.warn(
          LogCategory.AI_SERVICE,
          '[CoreEngineAIAdapter] Core Engine不支持AI服务注入，可能需要更新接口'
        )
      }

      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务注入完成')
    } catch (error) {
      logger.error(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务注入失败:', error)
      throw error
    }
  }

  /**
   * 从Core Engine移除AI服务
   */
  removeAIService(coreEngine: ICoreEngine): void {
    try {
      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] 开始从Core Engine移除AI服务')

      // 移除AI服务
      if ('setAIAdapter' in coreEngine && typeof (coreEngine as any).setAIAdapter === 'function') {
        ;(coreEngine as any).setAIAdapter(null)
      } else if (
        'removeAIService' in coreEngine &&
        typeof (coreEngine as any).removeAIService === 'function'
      ) {
        ;(coreEngine as any).removeAIService()
      }

      logger.info(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务移除完成')
    } catch (error) {
      logger.error(LogCategory.AI_SERVICE, '[CoreEngineAIAdapter] AI服务移除失败:', error)
      throw error
    }
  }
}
