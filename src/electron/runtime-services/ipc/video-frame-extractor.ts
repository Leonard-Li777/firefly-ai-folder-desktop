/**
 * 视频切片抽帧服务
 *
 * 目标：对浏览器 <video> 无法原生解码的格式（AVI/MKV/WMV/FLV 等），
 * 复用已内置的 ffmpeg 按指定时间点抽取单帧，转为 WebP base64 data URL 返回渲染进程。
 *
 * 设计约束：
 * 1. 抽单帧（非转码整片）：-ss 定位 + -frames:v 1，毫秒到百毫秒级，与片长无关。
 * 2. 不落库、不落盘：结果以 data URL 内存缓存，进程内复用，避免重复抽帧。
 * 3. 同键并发去重：首帧未返回前复用同一个 Promise，避免多个组件重复起 ffmpeg。
 * 4. 全局并发闸门：不同键的抽帧请求也排队，避免搜索页大量切片同时 spawn ffmpeg。
 * 5. 禁止静默降级：ffmpeg 缺失 / 抽帧失败一律 logger.warn 显式上报并上浮错误。
 * 6. 零新增依赖：复用系统内唯一的 ffmpegService 单例与 path 原生工具。
 * 7. 时间点按片长夹紧（2026-11-25 起，随 ffprobe 随包内置）：渲染层传入的时间点来自
 *    分析切片时间轴，短视频/坏时间轴会落在片长之外，ffmpeg 只会吐出空帧；
 *    先用 ffprobe 取真实 duration 把 -ss 夹到 `[0, duration-0.05]`，并把纯音频/非视频
 *    文件提前判为不可抽帧，避免把「请求越界」误报成「抽帧失败」。
 */

import { execFile } from 'child_process'
import { logger, LogCategory, ResourceLocator } from '@firefly/shared'
import { t } from '@app/languages'
import { ffmpegService } from '../system/ffmpeg-service'

export interface ExtractVideoFrameResult {
  success: boolean
  /** WebP base64 data URL，可直接作为 <img src> */
  dataUrl?: string
  /** 任务在排队阶段因视口离开且 refCount 归零被主动取消 */
  aborted?: boolean
  error?: string
}

/** 抽帧结果内存缓存：key = <filePath>|timestampSec(3位)，value = WebP data URL */
const frameCache = new Map<string, string>()
/** 同键并发去重：首帧返回前共享同一个 Promise，避免重复起 ffmpeg 进程 */
const inFlightFrames = new Map<string, Promise<ExtractVideoFrameResult>>()
/** 同键并发引用计数与排队状态（仅 refCount === 0 且未启动时允许撤销排队任务） */
interface InFlightFrameMeta {
  refCount: number
  started: boolean
  aborted: boolean
  queueEntry: FrameQueueEntry | null
}
const inFlightMeta = new Map<string, InFlightFrameMeta>()
/** 原始请求键到夹紧后 cacheKey 的别名映射，确保渲染层按原始秒数取消时精准命中 */
const requestKeyAliases = new Map<string, string>()
/** 缓存条目上限，超出时淘汰最早插入项，防止长会话内存无界增长 */
const FRAME_CACHE_MAX = 300

/** ffprobe 探测结果缓存：key = filePath；同一文件只探一次 */
const probeCache = new Map<string, Promise<VideoProbeInfo | null>>()
/** 探测缓存上限（文件数），避免长会话无界增长 */
const PROBE_CACHE_MAX = 300
/** ffprobe 探测超时：仅读头部元数据，正常在百毫秒级 */
const PROBE_TIMEOUT_MS = 10_000

interface VideoProbeInfo {
  /** 容器时长（秒）；ffprobe 未给出时为 null */
  durationSec: number | null
  /** 是否存在可解码的视频流（纯音频/损坏文件为 false） */
  hasVideoStream: boolean
}

/** 全局同时运行的 ffmpeg 抽帧进程上限；搜索页多切片场景避免 CPU/内存瞬时打满 */
const FRAME_CONCURRENCY_LIMIT = 3
/**
 * 独立于子进程退出的硬超时（execFile timeout + 5s）。
 * execFile 的 timeout 只发 killSignal，若 ffmpeg 卡在不可中断 I/O，回调可能永不触发；
 * 硬超时保证请求一定 settle、闸门许可一定归还，避免局部故障放大为全局排队瘫痪。
 */
const FRAME_HARD_TIMEOUT_MS = 20_000
interface FrameQueueEntry {
  cacheKey: string
  grant: () => void
  cancel: () => void
}
let activeFrameJobs = 0
/** LIFO 视口优先等待栈：最新进入视口的切片优先获得抽帧槽位 */
const frameJobQueue: FrameQueueEntry[] = []

/** 构造统一的抽帧键（与渲染层 frameKeyOf 严格对齐） */
export function buildVideoFrameKey(filePath: string, timestampSec: number): string {
  const safeSec = Number.isFinite(timestampSec) && timestampSec > 0 ? timestampSec : 0
  return `${filePath}|${safeSec.toFixed(3)}`
}

/** 取得一个抽帧槽位；达到上限时进入 FIFO 等待队列 */
/**
 * 用 ffprobe 读取容器时长与是否存在视频流（按 filePath 缓存，单文件只探一次）。
 * ffprobe 未内置 / 探测失败时返回 null，调用方必须退化为「不夹紧时间点」的历史行为，
 * 严禁把探测失败当成「文件无视频流」。
 */
function probeVideoInfo(filePath: string): Promise<VideoProbeInfo | null> {
  const cached = probeCache.get(filePath)
  if (cached) return cached

  const ffprobePath = ffmpegService.getFfprobePath()
  if (!ffprobePath) {
    // ffprobe 缺失不告警刷屏（dev 精简包可能没有），退化为历史行为
    logger.debug(LogCategory.MAIN, '[视频抽帧] 未检测到 ffprobe，跳过时长夹紧')
    return Promise.resolve(null)
  }

  const task = new Promise<VideoProbeInfo | null>(resolve => {
    execFile(
      ffprobePath,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_entries',
        'format=duration:stream=codec_type',
        '-of',
        'json',
        filePath
      ],
      {
        encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        cwd: ResourceLocator.resolveSafeMediaCwd(ffprobePath, [filePath])
      },
      (error, stdout) => {
        if (error) {
          logger.warn(
            LogCategory.MAIN,
            `[视频抽帧] ffprobe 探测失败，退化为不夹紧时间点: ${String(error.message || error)}`
          )
          resolve(null)
          return
        }
        try {
          const data = JSON.parse(String(stdout ?? ''))
          const streams: any[] = Array.isArray(data?.streams) ? data.streams : []
          const durationNum = Number(data?.format?.duration)
          resolve({
            durationSec: Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null,
            hasVideoStream: streams.some(s => s?.codec_type === 'video')
          })
        } catch (e) {
          logger.warn(LogCategory.MAIN, `[视频抽帧] ffprobe 输出解析失败: ${String(e)}`)
          resolve(null)
        }
      }
    )
  })

  if (probeCache.size >= PROBE_CACHE_MAX) {
    const oldestKey = probeCache.keys().next().value
    if (oldestKey !== undefined) probeCache.delete(oldestKey)
  }
  probeCache.set(filePath, task)
  return task
}

/**
 * 取得一个抽帧槽位；达到上限时进入 LIFO 视口优先等待栈。
 * 返回 true 表示拿到槽位；返回 false 表示在排队阶段被 abortVideoFrameExtract 撤销。
 */
function acquireFrameSlot(cacheKey: string, meta: InFlightFrameMeta): Promise<boolean> {
  if (meta.aborted) return Promise.resolve(false)
  if (activeFrameJobs < FRAME_CONCURRENCY_LIMIT) {
    activeFrameJobs += 1
    meta.started = true
    return Promise.resolve(true)
  }
  return new Promise<boolean>(resolve => {
    const entry: FrameQueueEntry = {
      cacheKey,
      grant: () => {
        meta.queueEntry = null
        meta.started = true
        resolve(true)
      },
      cancel: () => {
        meta.queueEntry = null
        meta.aborted = true
        resolve(false)
      }
    }
    meta.queueEntry = entry
    frameJobQueue.push(entry)
  })
}

/** 归还抽帧槽位；优先唤醒栈顶（LIFO，最新进入视口的切片），不减少活跃计数 */
function releaseFrameSlot(): void {
  const next = frameJobQueue.pop()
  if (next) next.grant()
  else activeFrameJobs = Math.max(0, activeFrameJobs - 1)
}

/**
 * 取消/释放视频抽帧引用（`ffmpeg:abort-frame`）。
 * 采用同键并发 refCount 引用计数：仅当 refCount 归零且任务仍在等待队列中（尚未 spawn ffmpeg）时，
 * 才从 LIFO 队列中撤销任务，避免同视频同时间点 2 个切片卸载 1 个时误杀另一个。
 */
export function abortVideoFrameExtract(filePath: string, timestampSec: number): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) return false
  const rawKey = buildVideoFrameKey(filePath, timestampSec)
  const resolvedKey = requestKeyAliases.get(rawKey) ?? rawKey
  const meta = inFlightMeta.get(resolvedKey)
  if (!meta) return false

  meta.refCount = Math.max(0, meta.refCount - 1)
  if (meta.refCount > 0 || meta.started) {
    return false
  }

  // refCount 归零且仍在排队：从等待栈剔除并立刻 resolve 为 aborted
  meta.aborted = true
  const entry = meta.queueEntry
  if (entry) {
    const idx = frameJobQueue.indexOf(entry)
    if (idx >= 0) {
      frameJobQueue.splice(idx, 1)
    }
    entry.cancel()
    return true
  }
  return true
}

/** 测试/诊断辅助：重置内存缓存与队列状态 */
export function resetVideoFrameExtractorForTest(): void {
  while (frameJobQueue.length > 0) {
    const entry = frameJobQueue.pop()
    entry?.cancel()
  }
  activeFrameJobs = 0
  frameCache.clear()
  inFlightFrames.clear()
  inFlightMeta.clear()
  requestKeyAliases.clear()
  probeCache.clear()
}

/** 测试/诊断辅助：读取当前排队与并发引用计数快照 */
export function getVideoFrameExtractorStats() {
  return {
    activeFrameJobs,
    queuedCount: frameJobQueue.length,
    inFlightCount: inFlightFrames.size,
    cacheSize: frameCache.size,
    getRefCount: (filePath: string, timestampSec: number) => {
      const rawKey = buildVideoFrameKey(filePath, timestampSec)
      const resolvedKey = requestKeyAliases.get(rawKey) ?? rawKey
      return inFlightMeta.get(resolvedKey)?.refCount ?? 0
    }
  }
}

/**
 * 按时间点抽取视频帧，返回 WebP base64 data URL。
 * @param filePath 视频文件绝对路径
 * @param timestampSec 抽帧时间点（秒），内部夹紧为非负有限数，不做片长上限截顶
 */
export async function extractVideoFrameAsWebp(
  filePath: string,
  timestampSec: number
): Promise<ExtractVideoFrameResult> {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    logger.warn(LogCategory.MAIN, '[视频抽帧] 文件路径为空或非字符串，跳过抽帧')
    return { success: false, error: t('文件路径为空或非字符串') }
  }

  const ffmpegPath = ffmpegService.getFfmpegPath()
  if (!ffmpegPath) {
    logger.warn(LogCategory.MAIN, '[视频抽帧] 未检测到 FFmpeg，无法为非原生格式抽帧')
    return { success: false, error: t('FFmpeg 未就绪') }
  }

  const requestedSec = Number.isFinite(timestampSec) && timestampSec > 0 ? timestampSec : 0
  const rawKey = buildVideoFrameKey(filePath, requestedSec)

  // 快速路径：未夹紧前若已命中缓存，直接返回
  const earlyCached = frameCache.get(rawKey)
  if (earlyCached) return { success: true, dataUrl: earlyCached }

  // 在 await probeVideoInfo 之前预注册 inFlightMeta，避免虚拟行在 ffprobe 探测期间离屏取消时丢失信号
  let probeMeta = inFlightMeta.get(rawKey)
  if (probeMeta && !probeMeta.aborted) {
    probeMeta.refCount += 1
  } else {
    probeMeta = {
      refCount: 1,
      started: false,
      aborted: false,
      queueEntry: null
    }
    inFlightMeta.set(rawKey, probeMeta)
  }

  const releaseProbeMeta = () => {
    if (!probeMeta) return
    probeMeta.refCount = Math.max(0, probeMeta.refCount - 1)
    if (
      probeMeta.refCount === 0 &&
      !inFlightFrames.has(rawKey) &&
      inFlightMeta.get(rawKey) === probeMeta
    ) {
      inFlightMeta.delete(rawKey)
    }
  }

  // 时长/流型探测：把越界时间点夹回片内，并提前拦下纯音频/非视频文件。
  // probe 为 null（未内置 ffprobe 或探测失败）时完全沿用历史行为。
  const probe = await probeVideoInfo(filePath)

  // 若在 ffprobe 探测期间所有调用方已通过 abortVideoFrameExtract 取消，立即终止不再入队
  if (probeMeta.aborted && probeMeta.refCount === 0) {
    if (inFlightMeta.get(rawKey) === probeMeta && !inFlightFrames.has(rawKey)) {
      inFlightMeta.delete(rawKey)
    }
    return { success: false, aborted: true, error: t('抽帧任务已取消') }
  }

  if (probe && !probe.hasVideoStream) {
    releaseProbeMeta()
    logger.warn(LogCategory.MAIN, `[视频抽帧] 文件不含视频流，跳过抽帧: ${filePath}`)
    return { success: false, error: t('文件不含视频流') }
  }

  // 留 50ms 余量：-ss 恰好等于 duration 时多数容器取不到帧
  const maxSeekSec = probe?.durationSec != null ? Math.max(0, probe.durationSec - 0.05) : null
  const safeSec = maxSeekSec != null ? Math.min(requestedSec, maxSeekSec) : requestedSec
  // 与 ffmpeg -ss 的 toFixed(3) 对齐，避免 12.001/12.004 命中同一帧缓存
  const cacheKey = `${filePath}|${safeSec.toFixed(3)}`
  const cached = frameCache.get(cacheKey)
  if (cached) {
    releaseProbeMeta()
    return { success: true, dataUrl: cached }
  }

  if (rawKey !== cacheKey) {
    requestKeyAliases.set(rawKey, cacheKey)
  }

  const inFlight = inFlightFrames.get(cacheKey)
  if (inFlight) {
    const existingMeta = inFlightMeta.get(cacheKey)
    if (existingMeta && existingMeta !== probeMeta) {
      existingMeta.refCount += 1
      releaseProbeMeta()
    }
    return inFlight
  }

  let meta: InFlightFrameMeta
  if (rawKey === cacheKey) {
    meta = probeMeta
  } else {
    const existingTargetMeta = inFlightMeta.get(cacheKey)
    if (existingTargetMeta && existingTargetMeta !== probeMeta && !existingTargetMeta.aborted) {
      existingTargetMeta.refCount += probeMeta.refCount
      meta = existingTargetMeta
    } else {
      // 直接将同一 probeMeta 实例迁移至 cacheKey，保证同 rawKey 并发调用方命中 inFlightFrames 时
      // existingMeta === probeMeta 不重复累加 refCount，彻底杜绝夹紧场景引用计数泄漏
      meta = probeMeta
      inFlightMeta.set(cacheKey, meta)
    }
    if (inFlightMeta.get(rawKey) === probeMeta && !inFlightFrames.has(rawKey)) {
      inFlightMeta.delete(rawKey)
    }
  }

  // -ss 置于 -i 前为快速定位（input seeking），对大文件亦为毫秒~百毫秒级；
  // -frames:v 1 只取一帧；-vf scale 限制宽度避免超大帧产生巨型 data URL；
  // -nostdin 防止 execFile 场景下 ffmpeg 监听 stdin 导致挂起；
  // 输出到 pipe:1 直接拿 WebP 二进制，避免临时文件落盘。
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-ss',
    safeSec.toFixed(3),
    '-i',
    filePath,
    '-frames:v',
    '1',
    '-vf',
    'scale=640:-2',
    '-f',
    'image2pipe',
    '-vcodec',
    'webp',
    'pipe:1'
  ]

  const queuedAt = Date.now()
  const run = async (): Promise<ExtractVideoFrameResult> => {
    const acquired = await acquireFrameSlot(cacheKey, meta)
    if (!acquired) {
      return { success: false, aborted: true, error: t('抽帧任务已取消') }
    }
    const startedAt = Date.now()
    let spawnLogged = false
    /** 每次真实 spawn 仅记一行，路径/data URL 均不落日志，仅取扩展名 */
    const logSpawn = (ok: boolean, bytes: number) => {
      if (spawnLogged) return
      spawnLogged = true
      const ext = filePath.includes('.') ? filePath.split('.').pop()!.toLowerCase() : ''
      logger.info(
        LogCategory.MAIN,
        JSON.stringify({
          event: 'video_frame_extract',
          ext,
          elapsedMs: Date.now() - startedAt,
          queueWaitMs: startedAt - queuedAt,
          bytes,
          ok
        })
      )
    }
    try {
      return await new Promise<ExtractVideoFrameResult>(resolve => {
        let settled = false
        let hardTimer: NodeJS.Timeout | undefined
        // 幂等收口：子进程回调与硬超时谁先到谁生效，保证槽位只归还一次
        const finish = (result: ExtractVideoFrameResult) => {
          if (settled) return
          settled = true
          if (hardTimer) clearTimeout(hardTimer)
          resolve(result)
        }
        hardTimer = setTimeout(() => {
          logger.warn(LogCategory.MAIN, `[视频抽帧] 硬超时强制结束: ${filePath} @ ${safeSec}s`)
          logSpawn(false, 0)
          finish({ success: false, error: t('抽帧硬超时') })
        }, FRAME_HARD_TIMEOUT_MS)

        execFile(
          ffmpegPath,
          args,
          {
            windowsHide: true,
            cwd: ResourceLocator.resolveSafeMediaCwd(ffmpegPath, [filePath]),
            encoding: 'buffer',
            maxBuffer: 12 * 1024 * 1024,
            timeout: 15000,
            killSignal: 'SIGKILL'
          },
          (error, stdout, stderr) => {
            if (settled) {
              // 硬超时后的迟到回调：丢弃，不写缓存、不再次归还许可
              logger.warn(
                LogCategory.MAIN,
                `[视频抽帧] 丢弃硬超时后的迟到回调: ${filePath} @ ${safeSec}s`
              )
              return
            }
            if (error) {
              const detail = (stderr?.toString() || error.message || '').trim().slice(0, 400)
              const reason =
                (error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT'
                  ? t('抽帧超时')
                  : t('抽帧失败: {reason}', { reason: detail || error.message })
              logger.warn(LogCategory.MAIN, `[视频抽帧] ${reason}`)
              logSpawn(false, 0)
              finish({ success: false, error: reason })
              return
            }

            const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '')
            if (bytes.length === 0) {
              logger.warn(LogCategory.MAIN, `[视频抽帧] ffmpeg 返回空帧: ${filePath} @ ${safeSec}s`)
              logSpawn(false, 0)
              finish({ success: false, error: t('抽帧结果为空') })
              return
            }

            // 防止把非 WebP 字节或截断输出伪装成 data:image/webp 返回给渲染层
            const isWebpHeader =
              bytes.length >= 12 &&
              bytes.toString('ascii', 0, 4) === 'RIFF' &&
              bytes.toString('ascii', 8, 12) === 'WEBP'
            const riffSize = bytes.length >= 8 ? bytes.readUInt32LE(4) : -1
            if (!isWebpHeader || riffSize !== bytes.length - 8) {
              logger.warn(
                LogCategory.MAIN,
                `[视频抽帧] ffmpeg 返回非完整 WebP: ${filePath} @ ${safeSec}s`
              )
              logSpawn(false, bytes.length)
              finish({ success: false, error: t('抽帧结果不是有效 WebP') })
              return
            }

            const dataUrl = `data:image/webp;base64,${bytes.toString('base64')}`
            if (frameCache.size >= FRAME_CACHE_MAX) {
              const oldestKey = frameCache.keys().next().value
              if (oldestKey !== undefined) frameCache.delete(oldestKey)
            }
            // cache.set 先于 Promise settle；inFlight 在外部 .finally 删除，两者之间无空窗
            frameCache.set(cacheKey, dataUrl)
            logSpawn(true, bytes.length)
            finish({ success: true, dataUrl })
          }
        )
      })
    } finally {
      releaseFrameSlot()
    }
  }

  // settle 后无论成功或失败都移除 inFlightFrames 与元数据，禁止它充当第二缓存层
  const task = run().finally(() => {
    inFlightFrames.delete(cacheKey)
    inFlightMeta.delete(cacheKey)
    if (rawKey !== cacheKey) {
      requestKeyAliases.delete(rawKey)
    }
  })
  inFlightFrames.set(cacheKey, task)
  return task
}
