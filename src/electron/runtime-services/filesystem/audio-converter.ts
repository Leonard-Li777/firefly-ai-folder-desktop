import { app } from 'electron'
import * as path from 'path'
import { execFile } from 'child_process'
import fixPath from 'fix-path'
import { t } from '@app/languages'

// 在 macOS 和 Linux 上修复 PATH 环境变量
if (process.platform !== 'win32') {
  try {
    const fixPathFunc = typeof fixPath === 'function' ? fixPath : (fixPath as any).default
    if (typeof fixPathFunc === 'function') {
      fixPathFunc()
    }
  } catch (e) {
    console.error('Failed to fix PATH in AudioConverter:', e)
  }
}
import * as crypto from 'crypto'
import { logger, LogCategory, ResourceLocator } from '@firefly/shared'
import { existsAsync, mkdirp, readdirTyped, safeUnlink } from '../../infra/fs'
import { ffmpegService } from '../system/ffmpeg-service'

/**
 * 音频转换工具
 * 负责将各种格式的音频转换为 AI 专用的标准格式
 */
import os from 'node:os'

export class AudioConverter {
  private static instance: AudioConverter | null = null
  private tempDir: string
  private tempDirReady: Promise<void> | null = null

  private constructor() {
    const tempBase = app?.getPath ? app.getPath('temp') : os.tmpdir()
    this.tempDir = path.join(tempBase, 'firefly-ai-audio-cache')
  }

  private ensureTempDir(): Promise<void> {
    if (!this.tempDirReady) {
      this.tempDirReady = mkdirp(this.tempDir).catch(error => {
        this.tempDirReady = null
        throw error
      })
    }
    return this.tempDirReady
  }

  static getInstance(): AudioConverter {
    if (!AudioConverter.instance) {
      AudioConverter.instance = new AudioConverter()
    }
    return AudioConverter.instance
  }

  /**
   * 转换为标准 AI 音频格式 (16kHz, mono, pcm_s16le WAV + 频域降噪)
   * 限制输出时长以避免 AI 上下文超限
   * 优先下沉至 Rust Omni 引擎 /api/audio/convert 完成
   * @param inputPath 输入文件路径
   * @returns 转换后的文件路径
   */
  async convertToStandard(inputPath: string): Promise<string> {
    // 该路径只服务于「多模态大模型直接听音频」（如 Gemma 4 E4B）的上下文限制，
    // 与基础 AI 引擎的语音识别预算（AUDIO_ANALYSIS_DURATION）已隔离，固定 30 秒。
    // 基础引擎的 ASR 走 perceive 链路，不经此处。
    const DURATION_LIMIT = 30

    // 1. 优先调用 Omni 原生引擎进行降噪与标准重采样
    try {
      const { omniService } = await import('../system/omni-service')
      const omniRes = await omniService.convertToStandardAudio(inputPath, DURATION_LIMIT)
      if (omniRes && omniRes.output_path && (await existsAsync(omniRes.output_path))) {
        logger.info(
          LogCategory.FILE_PROCESSOR,
          `[AudioConverter] Omni 原生引擎标准音频转换完成: ${inputPath} -> ${omniRes.output_path} (耗时: ${omniRes.duration_ms}ms)`
        )
        return omniRes.output_path
      }
    } catch (omniErr: any) {
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        `[AudioConverter] Omni 原生转换降级至本地执行: ${omniErr?.message || omniErr}`
      )
    }

    // 2. 本地 FFmpeg 降级处理
    const ffmpegPath = ffmpegService.getFfmpegPath()
    if (!ffmpegPath) {
      throw new Error(t('FFmpeg 未就绪（未检测到系统 FFmpeg），无法转换音频'))
    }

    await this.ensureTempDir()

    // 2.1 生成基于路径和截断参数的哈希文件名
    const hash = crypto
      .createHash('md5')
      .update(inputPath)
      .update(`duration_${DURATION_LIMIT}`) // 如果未来调整了限制，将生成新缓存
      .digest('hex')
    const outputPath = path.join(this.tempDir, `${hash}.wav`)

    // 2.2 如果文件已存在，直接复用
    if (await existsAsync(outputPath)) {
      logger.debug(LogCategory.FILE_PROCESSOR, `[AudioConverter] 复用已有的转换文件: ${outputPath}`)
      return outputPath
    }

    // 2.3 执行本地转换与降噪
    // -t 参数限制输出时长，-af 添加降噪滤波链
    return new Promise((resolve, reject) => {
      const args = [
        '-i',
        inputPath,
        '-t',
        DURATION_LIMIT.toString(),
        '-af',
        'highpass=f=80,lowpass=f=7800,afftdn=nf=-25dB',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        '-y',
        outputPath
      ]

      logger.info(
        LogCategory.FILE_PROCESSOR,
        `[AudioConverter] 开始转换音频(降噪并截断时长 ${DURATION_LIMIT}s): ${inputPath} -> ${outputPath}`
      )

      // windowsHide: ffmpeg 为控制台程序，缺省会在每次转换时闪出控制台窗口；cwd 收口至二进制目录防 CWD 劫持
      const cwd = ResourceLocator.resolveSafeMediaCwd(ffmpegPath, [inputPath, outputPath])
      execFile(ffmpegPath, args, { windowsHide: true, cwd }, async (error, stdout, stderr) => {
        if (error) {
          logger.error(
            LogCategory.FILE_PROCESSOR,
            `[AudioConverter] 转换音频失败: ${error.message}`,
            { stderr }
          )
          reject(new Error(`音频转换失败: ${error.message}`))
          return
        }

        if (await existsAsync(outputPath)) {
          logger.info(LogCategory.FILE_PROCESSOR, `[AudioConverter] 音频转换成功: ${outputPath}`)
          resolve(outputPath)
        } else {
          reject(new Error('音频转换成功但未找到输出文件'))
        }
      })
    })
  }

  /**
   * 清理缓存目录
   */
  async clearCache(): Promise<void> {
    try {
      const files = await readdirTyped(this.tempDir)
      for (const file of files) {
        await safeUnlink(path.join(this.tempDir, file.name))
      }
      logger.info(LogCategory.FILE_PROCESSOR, '[AudioConverter] 音频缓存已清理')
    } catch (e: any) {
      if (e?.code === 'ENOENT') return
      logger.error(LogCategory.FILE_PROCESSOR, '[AudioConverter] 清理缓存失败:', e)
    }
  }
}

export const audioConverter = AudioConverter.getInstance()
