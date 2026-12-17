import { app } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import fixPath from 'fix-path'
import {
  logger,
  LogCategory,
  toShortPathOnWindows,
  toShortPathOnWindowsAsync,
  getFfmpegPath,
  getFfmpegPathAsync,
  getFfprobePathAsync
} from '@firefly/shared'
import { EventEmitter } from 'events'

// 在 macOS 和 Linux 上修复 PATH 环境变量
if (process.platform !== 'win32') {
  try {
    const fixPathFunc = typeof fixPath === 'function' ? fixPath : (fixPath as any).default
    if (typeof fixPathFunc === 'function') {
      fixPathFunc()
    }
  } catch (e) {
    console.error('Failed to fix PATH in FfmpegService:', e)
  }
}

/**
 * FFmpeg 服务
 * 统一使用 @firefly/shared 的 ResourceLocator 定位安装包内置的 extraResources/bin/ffmpeg，
 * 未命中时降级检索系统 PATH；不再依赖 @ffmpeg-installer/ffmpeg npm 包（已移除，避免装包体积翻倍）
 */
export class FfmpegService extends EventEmitter {
  private static instance: FfmpegService | null = null
  private ffmpegPath: string | null = null
  private ffprobePath: string | null = null
  private initPromise: Promise<void> | null = null

  private constructor() {
    super()
  }

  static getInstance(): FfmpegService {
    if (!FfmpegService.instance) {
      FfmpegService.instance = new FfmpegService()
    }
    return FfmpegService.instance
  }

  /**
   * 重置实例缓存与单飞句柄（仅供测试使用）
   */
  public resetForTest(): void {
    this.ffmpegPath = null
    this.ffprobePath = null
    this.initPromise = null
  }

  /**
   * 初始化 FFmpeg 服务
   * 在应用启动时异步并行预热自带及系统 FFmpeg / FFprobe，复用同一 Promise 防重入；
   * 失败时在 finally 清除单飞句柄，允许后续重试。
   */
  initialize(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise
    }

    let failed = false
    const task = this.runInitialize()
      .catch(err => {
        failed = true
        throw err
      })
      .finally(() => {
        if (failed && this.initPromise === task) {
          this.initPromise = null
        }
      })

    this.initPromise = task
    return task
  }

  private async runInitialize(): Promise<void> {
    logger.info(LogCategory.SYSTEM, '[FfmpegService] 正在异步检测自带及系统 FFmpeg / FFprobe...')
    const [foundFfmpeg, foundFfprobe] = await Promise.all([
      this.detectFfmpeg(),
      this.detectFfprobe()
    ])
    if (foundFfmpeg) {
      this.ffmpegPath = foundFfmpeg
      ;(globalThis as any)._firefly_ffmpeg_path = foundFfmpeg
      logger.info(LogCategory.SYSTEM, `[FfmpegService] 检测到可用 FFmpeg: ${foundFfmpeg}`)
    } else {
      logger.warn(LogCategory.SYSTEM, '[FfmpegService] 未检测到可用 FFmpeg')
    }
    if (foundFfprobe) {
      this.ffprobePath = foundFfprobe
      logger.info(LogCategory.SYSTEM, `[FfmpegService] 检测到可用 FFprobe: ${foundFfprobe}`)
    } else {
      logger.debug(LogCategory.SYSTEM, '[FfmpegService] 未检测到可用 FFprobe')
    }
  }

  /**
   * 获取 FFmpeg 可执行文件路径（同步 O(1) 命中实例缓存；冷未命中仅告警并返回 null，严禁热路径 execSync）
   */
  getFfmpegPath(): string | null {
    if (!this.ffmpegPath) {
      logger.warn(
        LogCategory.SYSTEM,
        '[FfmpegService] getFfmpegPath() 冷未命中（尚未完成 initialize() 预热或未安装 FFmpeg），返回 null'
      )
      return null
    }
    return this.ffmpegPath
  }

  /**
   * 检测系统中是否存在 FFmpeg (公共接口)
   */
  async detectFfmpegStatus(): Promise<{ installed: boolean; path?: string; downloading: boolean }> {
    const foundPath = await this.detectFfmpeg()
    if (foundPath) {
      this.ffmpegPath = foundPath
      return { installed: true, path: foundPath, downloading: false }
    }
    return { installed: false, downloading: false }
  }

  /**
   * 同步检测可用 FFmpeg (仅保留兼容旧同步调用方；新代码请使用异步 detectFfmpeg)
   */
  public detectFfmpegSync(): string | null {
    // 1. 优先使用 @firefly/shared 导出的统一路径解析 (ResourceLocator 与 系统 PATH 探测)
    const resolved = getFfmpegPath()
    if (resolved) {
      return resolved
    }

    // 2. 检查应用数据 bin 目录 (userData/bin/ffmpeg)
    try {
      const isWin = process.platform === 'win32'
      const exeName = isWin ? 'ffmpeg.exe' : 'ffmpeg'
      const userDataPath = app.getPath('userData')
      const localPath = path.join(userDataPath, 'bin', exeName)
      if (fs.existsSync(localPath)) {
        return toShortPathOnWindows(localPath)
      }
    } catch {}

    return null
  }

  /**
   * 获取 FFprobe 可执行文件路径（同步 O(1) 命中实例缓存；冷未命中仅告警并返回 null，严禁热路径 execSync）
   *
   * 2026-11-25 起 ffprobe 随包内置（lock.resources.ffprobe → extraResources/bin/ffprobe），
   * 与 ffmpeg 同源发布；userData 回退在异步 detectFfprobe() 中覆盖「精简/裁剪包」等非标准装配形态。
   */
  getFfprobePath(): string | null {
    if (!this.ffprobePath) {
      logger.warn(
        LogCategory.SYSTEM,
        '[FfmpegService] getFfprobePath() 冷未命中（尚未完成 initialize() 预热或未安装 FFprobe），返回 null'
      )
      return null
    }
    return this.ffprobePath
  }

  /**
   * 异步检测可用 FFmpeg
   */
  public async detectFfmpeg(): Promise<string | null> {
    const resolved = await getFfmpegPathAsync()
    if (resolved) {
      this.ffmpegPath = resolved
      return resolved
    }

    // 检查应用数据 bin 目录 (userData/bin/ffmpeg)
    try {
      const isWin = process.platform === 'win32'
      const exeName = isWin ? 'ffmpeg.exe' : 'ffmpeg'
      const userDataPath = app.getPath('userData')
      const localPath = path.join(userDataPath, 'bin', exeName)
      await fs.promises.access(localPath)
      const shortPath = isWin
        ? await toShortPathOnWindowsAsync(localPath, { pinToToolCache: true })
        : localPath
      this.ffmpegPath = shortPath
      return shortPath
    } catch {}

    return null
  }

  /**
   * 异步检测 FFprobe 是否可用
   * 内置资产随包提供（lock.resources.ffprobe），返回可执行文件路径；被裁剪的环境返回 null，
   * 调用方（深度清理中心 ffprobe 门禁）据此置灰依赖 ffprobe 的能力，杜绝静默 0 结果。
   */
  public async detectFfprobe(): Promise<string | null> {
    const resolved = await getFfprobePathAsync()
    if (resolved) {
      this.ffprobePath = resolved
      return resolved
    }

    // 检查应用数据 bin 目录 (userData/bin/ffprobe)
    try {
      const isWin = process.platform === 'win32'
      const exeName = isWin ? 'ffprobe.exe' : 'ffprobe'
      const userDataPath = app.getPath('userData')
      const localPath = path.join(userDataPath, 'bin', exeName)
      await fs.promises.access(localPath)
      const shortPath = isWin
        ? await toShortPathOnWindowsAsync(localPath, { pinToToolCache: true })
        : localPath
      this.ffprobePath = shortPath
      return shortPath
    } catch {}

    return null
  }
}

export const ffmpegService = FfmpegService.getInstance()
