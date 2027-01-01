// @oss-thin-shell: Ticket 06 Worker thread transport shell consuming main-process UPDATE_CONFIG omniToken & generation-aware 401 retry
/**
 * Stage 2 Analysis Orchestrator Worker 独立线程实现（worker_threads）
 *
 * 严格遵守 Spec §2 / §3 / §7 / §8 / §9 职责白名单：
 * - 严禁加载 better-sqlite3 / electron / BrowserWindow
 * - 严禁调用 os.setPriority(process.pid)（§9.2 Phase A 禁令）
 * - 仅执行：队列优先级调度、本地 CPU 预处理（流式 SHA-256 / 文本提取 / 同步 deflateSync）、
 *   外部引擎 HTTP 编排（Omni 硬串行 MAX_OMNI_CONCURRENT=1）、写集序列化 + 安全 transferable 回传
 *
 * @doc-anchor: docs/specs/stage2-analysis-pipeline-worker-optimization-spec.md#3-analysis-orchestrator-worker-职责白名单
 */

import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import * as os from 'node:os'
import * as zlib from 'node:zlib'
import { isMainThread, parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { classifyWorkerErrorKind, type AnalysisErrorKind } from './worker-error-classifier'
// @pitfall: Worker 线程严禁经由 stage-shared.ts 间接导入（会触发顶层 BrowserWindow 求值崩溃），必须直连零副作用模块 omni-category.ts | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
import { resolveOmniMagikaCategory, sanitizeMagikaCategory } from '../file-processor/omni-category'
import {
  preparePerceptionRawTransfer,
  prepareWriteSetTransfer,
  type AnalysisWriteSet,
  type PerceptionRawArtifact,
  type WorkerConfigSnapshot,
  type WorkerInMessage,
  type WorkerOutMessage,
  type WorkerQueueItem
} from './protocol'

/** Spec §9.1：本地提取并发上限（双核 1、四核+ 2） */
export function computeDefaultMaxConcurrent(cpuCount = os.cpus().length): number {
  return Math.max(1, Math.min(2, cpuCount - 2))
}

/** Spec §9.1 硬约束：Omni Rust HTTP 并发上限恒为 1（为分类维度树留足线程池余量） */
export const MAX_OMNI_CONCURRENT = 1

/** 心跳周期（Spec §7.2：每 5s） */
export const WORKER_HEARTBEAT_INTERVAL_MS = 5000

/** 跨代际 401/ECONNREFUSED 有界等待新会话快照的上限（Spec §2.2-4：<= 24s） */
export const OMNI_SNAPSHOT_WAIT_MAX_MS = 24_000

/** 扩展的 Omni Pro 会话配置快照（支持代际与熔断状态同步） */
export type WorkerOmniConfigSnapshot = WorkerConfigSnapshot & {
  omniGeneration?: number
  omniRequireToken?: boolean
  omniFatalProBindingError?: string | null
  omniSnapshotWaitMs?: number
}

/** 默认文本提取字节上限（256KB） */
const DEFAULT_MAX_TEXT_EXTRACT_BYTES = 256 * 1024

/** 支持直接读取纯文本的常见扩展名 */
const PLAIN_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.yaml',
  '.yml',
  '.xml',
  '.csv',
  '.tsv',
  '.log',
  '.ini',
  '.toml',
  '.conf',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.ps1',
  '.sql',
  '.html',
  '.css',
  '.scss',
  '.vue',
  '.svelte'
])

/** 触发压缩的最小字节长度阈值（与 text-compressor.ts COMPRESSION_THRESHOLD_BYTES=64 严格同源） */
const COMPRESSION_THRESHOLD_BYTES = 64
/** 1 字节魔数头：0x00 RAW UTF-8 / 0x01 Zlib Deflate（与 text-compressor.ts CompressionFormat 字节级一致） */
const FORMAT_RAW_UTF8 = 0x00
const FORMAT_ZLIB_DEFLATE = 0x01

/**
 * 与 apps/desktop/src/electron/utils/text-compressor.ts 字节级同源的同步压缩：
 * - 空串 / 纯空白返回 null（防 1 字节 [0x00] 空头陷阱）
 * - < 64B 短文本直接前置 0x00 保留明文
 * - >= 64B 使用 deflateSync(level: 6)；若压缩后体积 >= 原文则回退 0x00 + RAW，否则前置 0x01 + ZLIB
 */
export function compressFieldSync(text: string | null | undefined): Uint8Array | null {
  if (text === null || text === undefined) return null
  if (text.trim().length === 0) return null
  const rawBuffer = Buffer.from(text, 'utf8')
  if (rawBuffer.length < COMPRESSION_THRESHOLD_BYTES) {
    const out = Buffer.allocUnsafe(1 + rawBuffer.length)
    out[0] = FORMAT_RAW_UTF8
    rawBuffer.copy(out, 1)
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }
  try {
    const compressed = zlib.deflateSync(rawBuffer, { level: 6 })
    if (compressed.length >= rawBuffer.length) {
      const out = Buffer.allocUnsafe(1 + rawBuffer.length)
      out[0] = FORMAT_RAW_UTF8
      rawBuffer.copy(out, 1)
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
    }
    const out = Buffer.allocUnsafe(1 + compressed.length)
    out[0] = FORMAT_ZLIB_DEFLATE
    compressed.copy(out, 1)
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  } catch {
    const out = Buffer.allocUnsafe(1 + rawBuffer.length)
    out[0] = FORMAT_RAW_UTF8
    rawBuffer.copy(out, 1)
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }
}

/** 流式计算文件 SHA-256 指纹（支持 AbortSignal 中断） */
export async function computeFileSha256(filePath: string, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
      return
    }
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 })
    const onAbort = () => {
      stream.destroy()
      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    stream.on('data', chunk => {
      hash.update(chunk)
    })
    stream.on('error', err => {
      signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    stream.on('end', () => {
      signal.removeEventListener('abort', onAbort)
      resolve(hash.digest('hex'))
    })
  })
}

/** 有界读取纯文本内容（支持 AbortSignal） */
export async function readBoundedPlainText(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal
): Promise<string | undefined> {
  if (signal.aborted) return undefined
  const handle = await fs.promises.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    const readLen = Math.min(stat.size, maxBytes)
    if (readLen <= 0) return undefined
    const buf = Buffer.allocUnsafe(readLen)
    const { bytesRead } = await handle.read(buf, 0, readLen, 0)
    if (bytesRead <= 0) return undefined
    // 跳过含 NUL 字节的二进制伪装文本，防 PostgreSQL 22P05 与乱码污染
    const slice = buf.subarray(0, bytesRead)
    if (slice.includes(0)) return undefined
    return slice.toString('utf8')
  } finally {
    await handle.close()
  }
}

/** 串行水闸（用于强制 Omni HTTP 并发 ≤ 1，Spec §9.1） */
export class SerialGate {
  private active = 0
  private waiters: Array<() => void> = []

  constructor(private readonly maxConcurrent = MAX_OMNI_CONCURRENT) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>(resolve => this.waiters.push(resolve))
    }
    this.active++
    try {
      return await task()
    } finally {
      this.active--
      const next = this.waiters.shift()
      if (next) next()
    }
  }
}

export interface OrchestratorRuntimeDeps {
  postMessage: (msg: WorkerOutMessage, transferList?: ArrayBuffer[]) => void
  initialConfig?: WorkerOmniConfigSnapshot
  /** 可注入自定义 HTTP fetch（便于单测隔离外部引擎） */
  fetchFn?: typeof fetch
  heartbeatIntervalMs?: number
}

/**
 * Stage 2 Worker 编排运行时（可独立单测，也可由 worker_threads 入口直接驱动）
 */
export class Stage2OrchestratorRuntime {
  private config: WorkerOmniConfigSnapshot
  private maxConcurrent: number
  private queue: WorkerQueueItem[] = []
  private activeTasks = new Map<number, AbortController>()
  private canceledIds = new Set<number>()
  private yielded = false
  private yieldAutoResumeTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private shuttingDown = false
  private readonly omniGate = new SerialGate(MAX_OMNI_CONCURRENT)
  private readonly fetchFn: typeof fetch
  private readonly omniSnapshotWaiters = new Set<() => void>()

  constructor(private readonly deps: OrchestratorRuntimeDeps) {
    this.config = { ...(deps.initialConfig ?? {}) }
    this.maxConcurrent = this.config.maxConcurrent ?? computeDefaultMaxConcurrent()
    this.fetchFn = deps.fetchFn ?? globalThis.fetch
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return
    const intervalMs = this.deps.heartbeatIntervalMs ?? WORKER_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimer = setInterval(() => {
      this.deps.postMessage({
        type: 'HEARTBEAT',
        queueDepth: this.queue.length,
        activeCount: this.activeTasks.size,
        yielded: this.yielded,
        ts: Date.now()
      })
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  getState(): { queueDepth: number; activeCount: number; yielded: boolean; maxConcurrent: number } {
    return {
      queueDepth: this.queue.length,
      activeCount: this.activeTasks.size,
      yielded: this.yielded,
      maxConcurrent: this.maxConcurrent
    }
  }

  handleMessage(msg: WorkerInMessage): void {
    switch (msg.type) {
      case 'ENQUEUE': {
        if (this.shuttingDown) return
        for (const item of msg.items) {
          this.canceledIds.delete(item.queueId)
          if (
            this.activeTasks.has(item.queueId) ||
            this.queue.some(q => q.queueId === item.queueId)
          ) {
            continue
          }
          this.queue.push(item)
        }
        // 按 priority DESC, queueId ASC 维护优先级序
        this.queue.sort((a, b) => b.priority - a.priority || a.queueId - b.queueId)
        this.pump()
        break
      }
      case 'CANCEL': {
        this.canceledIds.add(msg.queueId)
        this.queue = this.queue.filter(q => q.queueId !== msg.queueId)
        const controller = this.activeTasks.get(msg.queueId)
        if (controller) {
          controller.abort()
        }
        break
      }
      case 'YIELD_FOR_UI': {
        this.enterYield(msg.timeoutMs)
        break
      }
      case 'RESUME': {
        this.exitYield()
        break
      }
      case 'UPDATE_CONFIG': {
        this.config = { ...this.config, ...(msg.patch as Partial<WorkerOmniConfigSnapshot>) }
        this.notifyOmniSnapshotWaiters()
        if (msg.patch.maxConcurrent !== undefined && msg.patch.maxConcurrent > 0) {
          this.maxConcurrent = msg.patch.maxConcurrent
          this.pump()
        }
        break
      }
      case 'WRITE_ACK': {
        // WRITE_ACK 确认后继续泵送后续任务
        this.pump()
        break
      }
      case 'SHUTDOWN': {
        this.shutdown()
        break
      }
    }
  }

  private enterYield(timeoutMs: number): void {
    this.yielded = true
    if (this.yieldAutoResumeTimer) {
      clearTimeout(this.yieldAutoResumeTimer)
      this.yieldAutoResumeTimer = null
    }
    // Spec §8.2：等待 RESUME，或 timeoutMs * 3 超时自动恢复兜底
    const autoResumeMs = Math.max(1000, timeoutMs * 3)
    this.yieldAutoResumeTimer = setTimeout(() => {
      this.yieldAutoResumeTimer = null
      this.exitYield()
    }, autoResumeMs)
    this.yieldAutoResumeTimer.unref?.()
  }

  private exitYield(): void {
    if (!this.yielded) return
    this.yielded = false
    if (this.yieldAutoResumeTimer) {
      clearTimeout(this.yieldAutoResumeTimer)
      this.yieldAutoResumeTimer = null
    }
    this.pump()
  }

  shutdown(): void {
    this.shuttingDown = true
    this.notifyOmniSnapshotWaiters()
    this.stopHeartbeat()
    if (this.yieldAutoResumeTimer) {
      clearTimeout(this.yieldAutoResumeTimer)
      this.yieldAutoResumeTimer = null
    }
    this.queue = []
    for (const controller of this.activeTasks.values()) {
      controller.abort()
    }
    this.activeTasks.clear()
  }

  private pump(): void {
    if (this.shuttingDown || this.yielded) return
    while (this.activeTasks.size < this.maxConcurrent && this.queue.length > 0 && !this.yielded) {
      const next = this.queue.shift()!
      if (this.canceledIds.has(next.queueId)) {
        this.canceledIds.delete(next.queueId)
        continue
      }
      const controller = new AbortController()
      this.activeTasks.set(next.queueId, controller)
      void this.processItem(next, controller.signal).finally(() => {
        this.activeTasks.delete(next.queueId)
        this.canceledIds.delete(next.queueId)
        setImmediate(() => this.pump())
      })
    }
  }

  private async processItem(item: WorkerQueueItem, signal: AbortSignal): Promise<void> {
    try {
      this.deps.postMessage({ type: 'PROGRESS', queueId: item.queueId, stage: 2, pct: 10 })

      // 1. 流式计算文件指纹（或复用已有指纹）
      const fingerprint =
        item.existingFingerprint && item.existingFingerprint.trim().length > 0
          ? item.existingFingerprint
          : await computeFileSha256(item.physicalPath, signal)

      if (signal.aborted) return
      this.deps.postMessage({ type: 'PROGRESS', queueId: item.queueId, stage: 2, pct: 35 })

      // 2. 本地 CPU 预处理：有界文本提取（仅非跳过正文且属纯文本扩展名）
      let plainContent: string | undefined
      const extLower = (item.extension || '').toLowerCase()
      if (item.extractText !== false && PLAIN_TEXT_EXTENSIONS.has(extLower)) {
        plainContent = await readBoundedPlainText(
          item.physicalPath,
          this.config.maxTextExtractBytes ?? DEFAULT_MAX_TEXT_EXTRACT_BYTES,
          signal
        )
      }
      if (signal.aborted) return

      // 3. Wave 3b 薄 Worker 三段式路径：串行水闸调用 Omni /api/perceive + 5 字段同步压缩 + Transferable 回传 PERCEPTION_RAW
      if (item.thinMode) {
        const perceiveStartMs = Date.now()
        let perceiveResp: Record<string, any> | null = null
        if (this.config.omniBaseUrl) {
          perceiveResp = await this.omniGate.run(() =>
            this.requestOmniPerceive(item, fingerprint, signal)
          )
        }
        if (signal.aborted) return

        const perceivedContent =
          typeof perceiveResp?.content === 'string' && perceiveResp.content.trim().length > 0
            ? perceiveResp.content
            : plainContent
        const multimodalContent =
          typeof perceiveResp?.multimodal_content === 'string'
            ? perceiveResp.multimodal_content
            : typeof perceiveResp?.multimodalContent === 'string'
              ? perceiveResp.multimodalContent
              : undefined
        const ocrText =
          typeof perceiveResp?.ocr === 'string'
            ? perceiveResp.ocr
            : typeof perceiveResp?.perception?.ocr_text === 'string'
              ? perceiveResp.perception.ocr_text
              : undefined
        const lrcText =
          typeof perceiveResp?.lrc === 'string'
            ? perceiveResp.lrc
            : typeof perceiveResp?.perception?.lrc === 'string'
              ? perceiveResp.perception.lrc
              : undefined
        const asrText =
          typeof perceiveResp?.asr === 'string'
            ? perceiveResp.asr
            : typeof perceiveResp?.perception?.asr_text === 'string'
              ? perceiveResp.perception.asr_text
              : undefined
        const exifJson =
          perceiveResp?.metadata && typeof perceiveResp.metadata === 'object'
            ? JSON.stringify(perceiveResp.metadata)
            : undefined

        this.deps.postMessage({ type: 'PROGRESS', queueId: item.queueId, stage: 2, pct: 70 })

        // 5+1 字段线程内同步压缩（字段间 setImmediate 让出 tick，严禁阻塞心跳与控制面）
        const contentBlob = compressFieldSync(perceivedContent)
        await new Promise<void>(resolve => setImmediate(resolve))
        const multimodalContentBlob = compressFieldSync(multimodalContent)
        const ocrBlob = compressFieldSync(ocrText)
        await new Promise<void>(resolve => setImmediate(resolve))
        const lrcBlob = compressFieldSync(lrcText)
        const asrBlob = compressFieldSync(asrText)
        const exifBlob = compressFieldSync(exifJson)
        if (signal.aborted) return

        const resolvedMagikaCategory = sanitizeMagikaCategory(
          resolveOmniMagikaCategory(perceiveResp),
          item.physicalPath
        )
        const resolvedFileGroup = resolvedMagikaCategory
          ? JSON.stringify(resolvedMagikaCategory)
          : (item.fileGroup ?? null)

        const rawArtifact: PerceptionRawArtifact = {
          queueId: item.queueId,
          workspaceId: item.workspaceId,
          workspaceFileId: item.workspaceFileId,
          physicalPath: item.physicalPath,
          fileName: item.fileName,
          extension: item.extension,
          fileGroup: resolvedFileGroup,
          guard: item.guard,
          fileFingerprint: fingerprint,
          analysisMode: item.analysisMode,
          description:
            typeof perceiveResp?.description === 'string'
              ? perceiveResp.description
              : typeof perceiveResp?.perception?.caption === 'string'
                ? perceiveResp.perception.caption
                : null,
          author: typeof perceiveResp?.author === 'string' ? perceiveResp.author : null,
          language: typeof perceiveResp?.language === 'string' ? perceiveResp.language : null,
          metadata:
            perceiveResp?.metadata && typeof perceiveResp.metadata === 'object'
              ? (perceiveResp.metadata as Record<string, unknown>)
              : undefined,
          perception:
            perceiveResp?.perception && typeof perceiveResp.perception === 'object'
              ? (perceiveResp.perception as Record<string, unknown>)
              : undefined,
          thumbnailPath:
            typeof perceiveResp?.thumbnail_path === 'string'
              ? perceiveResp.thumbnail_path
              : (item.thumbnailPath ?? null),
          machineSmartName:
            perceiveResp?.machine_smart_name &&
            typeof perceiveResp.machine_smart_name.smartName === 'string'
              ? {
                  smartName: perceiveResp.machine_smart_name.smartName,
                  rawSmartName: perceiveResp.machine_smart_name.rawSmartName ?? null,
                  source: 'machine'
                }
              : undefined,
          videoSeg0Upsert:
            perceiveResp?.video_seg0_upsert && typeof perceiveResp.video_seg0_upsert === 'object'
              ? perceiveResp.video_seg0_upsert
              : undefined,
          compressedFields: {
            contentBlob,
            multimodalContentBlob,
            ocrBlob,
            lrcBlob,
            asrBlob,
            exifBlob
          },
          plainFields: {
            content: perceivedContent,
            multimodalContent,
            ocr: ocrText,
            lrc: lrcText,
            asr: asrText
          },
          rawTagCandidates: Array.isArray(perceiveResp?.tag_candidates)
            ? perceiveResp.tag_candidates
            : undefined,
          perceiveDurationMs: Date.now() - perceiveStartMs
        }

        const { payload, transferList } = preparePerceptionRawTransfer(rawArtifact)
        this.deps.postMessage({ type: 'PERCEPTION_RAW', payload }, transferList)
        return
      }

      // 3b. 兼容旧路径：外部 Omni HTTP 编排（受 MAX_OMNI_CONCURRENT=1 硬串行水闸约束，Spec §9.1）
      let tagRelations: AnalysisWriteSet['tagRelations']
      let description: string | null = null
      if (this.config.omniBaseUrl && plainContent && plainContent.trim().length > 0) {
        const omniResult = await this.omniGate.run(() =>
          this.requestOmniAnalyze(item, plainContent!, signal)
        )
        if (omniResult) {
          tagRelations = omniResult.tagRelations
          description = omniResult.description ?? null
        }
      }
      if (signal.aborted) return

      this.deps.postMessage({ type: 'PROGRESS', queueId: item.queueId, stage: 2, pct: 75 })

      // 4. Worker 内同步 Zlib 压缩（Spec §3：deflateSync 不走 libuv 线程池，字段间让出 tick）
      const contentBlob = compressFieldSync(plainContent)
      await new Promise<void>(resolve => setImmediate(resolve))
      if (signal.aborted) return

      const writeSet: AnalysisWriteSet = {
        queueId: item.queueId,
        guard: item.guard,
        fileFingerprint: fingerprint,
        workspaceFileId: item.workspaceFileId,
        physicalPath: item.physicalPath,
        fileName: item.fileName,
        filesUpdate: {
          description,
          size: item.guard.size,
          extension: item.extension,
          fileGroup: item.fileGroup ?? null
        },
        fileContents: plainContent
          ? {
              contentBlob,
              plainContent
            }
          : undefined,
        tagRelations,
        queueUpdate: {
          status: 'completed',
          endTime: new Date().toISOString(),
          progress: 100
        },
        canonicalVectorWakeup: Boolean(plainContent || (tagRelations && tagRelations.length > 0))
      }

      const { payload, transferList } = prepareWriteSetTransfer(writeSet)
      this.deps.postMessage({ type: 'WRITE_SET', payload }, transferList)
    } catch (err) {
      if (signal.aborted || this.canceledIds.has(item.queueId)) {
        return
      }
      const { kind, retryable } = classifyWorkerErrorKind(err)
      const errorMessage = err instanceof Error ? err.message : String(err)
      this.deps.postMessage({
        type: 'LOG',
        level: 'warn',
        msg: `[OrchestratorWorker] 任务处理失败 (queueId=${item.queueId}, kind=${kind}): ${errorMessage}`
      })
      this.deps.postMessage({
        type: 'ANALYSIS_FAILED',
        queueId: item.queueId,
        errorKind: kind as AnalysisErrorKind,
        errorMessage,
        retryable
      })
    }
  }

  private notifyOmniSnapshotWaiters(): void {
    for (const wake of Array.from(this.omniSnapshotWaiters)) {
      wake()
    }
    this.omniSnapshotWaiters.clear()
  }

  /**
   * 有界等待 Omni 会话快照更新（<= 24s），遇 fatalProBindingError（如 exit 78）或 abort 立即收敛。
   * 严禁在任何日志中打印 omniToken 或 headers。
   */
  private async waitForOmniSnapshot(
    predicate: () => boolean,
    signal: AbortSignal
  ): Promise<boolean> {
    if (predicate()) return true
    if (this.shuttingDown || signal.aborted || this.config.omniFatalProBindingError) {
      return false
    }
    const maxWaitMs = Math.min(
      this.config.omniSnapshotWaitMs ?? OMNI_SNAPSHOT_WAIT_MAX_MS,
      OMNI_SNAPSHOT_WAIT_MAX_MS
    )
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.omniSnapshotWaiters.delete(onUpdate)
        resolve(ok)
      }
      const onUpdate = () => {
        if (predicate()) {
          finish(true)
        } else if (this.shuttingDown || this.config.omniFatalProBindingError) {
          finish(false)
        }
      }
      const onAbort = () => finish(false)
      const timer = setTimeout(() => finish(predicate()), maxWaitMs)
      timer.unref?.()
      this.omniSnapshotWaiters.add(onUpdate)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private isConnectionRefusedError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false
    const code = (err as { code?: unknown; cause?: { code?: unknown } }).code
    const causeCode = (err as { cause?: { code?: unknown } }).cause?.code
    const msg = err instanceof Error ? err.message : String(err)
    return code === 'ECONNREFUSED' || causeCode === 'ECONNREFUSED' || msg.includes('ECONNREFUSED')
  }

  /**
   * 统一 Worker -> Omni HTTP 出口：
   * - 严禁无快照裸发（Pro 模式下需等待有效 omniBaseUrl + omniToken）
   * - 遇 fatalProBindingError（如 exit 78）立即收敛退出
   * - 跨代际 401/ECONNREFUSED 有界等待新代际（<= 24s），最多重试 1 次
   * - 严禁在任何日志中打印 omniToken 或 headers
   */
  private async fetchOmniEndpoint(
    endpointPath: string,
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Response | null> {
    if (typeof this.fetchFn !== 'function') return null
    if (this.config.omniFatalProBindingError) {
      throw Object.assign(new Error(`Omni Pro 绑定已熔断，拒绝请求 ${endpointPath}`), {
        fatalProBinding: true
      })
    }

    const requireToken =
      this.config.omniRequireToken === true || this.config.omniGeneration !== undefined
    const hasUsableSnapshot = (): boolean => {
      const base = this.config.omniBaseUrl?.replace(/\/+$/, '')
      if (!base) return false
      if (requireToken && !this.config.omniToken) return false
      return true
    }

    if (!hasUsableSnapshot()) {
      // 未配置 baseUrl 且非 Pro 等待态（CE/纯本地单测）直接跳过 Omni 调用
      if (!requireToken && !this.config.omniBaseUrl) {
        return null
      }
      const ready = await this.waitForOmniSnapshot(hasUsableSnapshot, signal)
      if (this.config.omniFatalProBindingError) {
        throw Object.assign(new Error(`Omni Pro 绑定已熔断，拒绝请求 ${endpointPath}`), {
          fatalProBinding: true
        })
      }
      if (!ready || !hasUsableSnapshot()) {
        throw new Error(`Omni 会话快照不可用，禁止裸发 ${endpointPath}`)
      }
    }

    const timeoutMs = this.config.httpTimeoutMs ?? 30_000
    for (let attempt = 0; attempt < 2; attempt++) {
      const baseUrl = this.config.omniBaseUrl?.replace(/\/+$/, '')
      if (!baseUrl) return null
      const requestGen = this.config.omniGeneration ?? 0
      const token = this.config.omniToken

      const reqController = new AbortController()
      const onParentAbort = () => reqController.abort()
      signal.addEventListener('abort', onParentAbort, { once: true })
      const timeoutTimer = setTimeout(() => reqController.abort(), timeoutMs)

      try {
        const targetUrl = `${baseUrl}${endpointPath}`
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (token) {
          let isSameOrigin = false
          try {
            isSameOrigin = new URL(targetUrl).origin === new URL(baseUrl).origin
          } catch {
            isSameOrigin = false
          }
          if (isSameOrigin) {
            headers['Authorization'] = `Bearer ${token}`
          }
        }
        const resp = await this.fetchFn(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: reqController.signal
        })
        if (resp.status === 401 && attempt === 0) {
          const gotNewGen = await this.waitForOmniSnapshot(
            () => (this.config.omniGeneration ?? 0) > requestGen && hasUsableSnapshot(),
            signal
          )
          if (this.config.omniFatalProBindingError) {
            throw Object.assign(new Error(`Omni Pro 绑定已熔断，拒绝重试 ${endpointPath}`), {
              fatalProBinding: true
            })
          }
          if (gotNewGen) {
            continue
          }
        }
        return resp
      } catch (err) {
        if (signal.aborted) throw err
        if (attempt === 0 && this.isConnectionRefusedError(err)) {
          const gotNewGen = await this.waitForOmniSnapshot(
            () => (this.config.omniGeneration ?? 0) > requestGen && hasUsableSnapshot(),
            signal
          )
          if (this.config.omniFatalProBindingError) {
            throw Object.assign(new Error(`Omni Pro 绑定已熔断，拒绝重试 ${endpointPath}`), {
              fatalProBinding: true
            })
          }
          if (gotNewGen) {
            continue
          }
        }
        throw err
      } finally {
        clearTimeout(timeoutTimer)
        signal.removeEventListener('abort', onParentAbort)
      }
    }
    return null
  }

  /** Wave 3b 薄 Worker：通过串行水闸调用 Omni /api/perceive（无状态 HTTP，零本地 DB 依赖） */
  private async requestOmniPerceive(
    item: WorkerQueueItem,
    fingerprint: string,
    signal: AbortSignal
  ): Promise<Record<string, any> | null> {
    try {
      const resp = await this.fetchOmniEndpoint(
        '/api/perceive',
        {
          file_path: item.physicalPath,
          file_name: item.fileName,
          extension: item.extension,
          file_fingerprint: fingerprint,
          ...(item.perceiveOptions ?? {})
        },
        signal
      )
      if (!resp) return null
      if (!resp.ok) {
        const httpErr = Object.assign(new Error(`Omni /api/perceive HTTP ${resp.status}`), {
          status: resp.status
        })
        throw httpErr
      }
      return (await resp.json()) as Record<string, any>
    } catch (err) {
      if (signal.aborted) throw err
      const status = (err as { status?: number })?.status
      if (status === 404) {
        this.deps.postMessage({
          type: 'LOG',
          level: 'warn',
          msg: `[OrchestratorWorker] Omni /api/perceive 返回 404，回退为本地预处理 (queueId=${item.queueId})`
        })
        return null
      }
      throw err
    }
  }

  private async requestOmniAnalyze(
    item: WorkerQueueItem,
    text: string,
    signal: AbortSignal
  ): Promise<{
    description?: string
    tagRelations?: AnalysisWriteSet['tagRelations']
  } | null> {
    try {
      const resp = await this.fetchOmniEndpoint(
        '/api/text/extract-tags',
        {
          file_name: item.fileName,
          extension: item.extension,
          text: text.slice(0, 16 * 1024)
        },
        signal
      )
      if (!resp) return null
      if (!resp.ok) {
        const httpErr = Object.assign(new Error(`Omni HTTP ${resp.status}`), {
          status: resp.status
        })
        throw httpErr
      }
      const data = (await resp.json()) as {
        description?: string
        tagRelations?: AnalysisWriteSet['tagRelations']
      }
      return data
    } catch (err) {
      if (signal.aborted) throw err
      // 外部接口非瞬态 404（老版本 Omni 未提供该路由）降级为纯本地预处理并显式打日志
      const status = (err as { status?: number })?.status
      if (status === 404) {
        this.deps.postMessage({
          type: 'LOG',
          level: 'warn',
          msg: `[OrchestratorWorker] Omni /api/text/extract-tags 返回 404，回退为本地预处理 (queueId=${item.queueId})`
        })
        return null
      }
      throw err
    }
  }
}

// ==================== worker_threads 独立线程入口 ====================
if (!isMainThread && parentPort) {
  const data = (workerData ?? {}) as {
    port?: MessagePort
    config?: WorkerConfigSnapshot
  }
  const channel: MessagePort = data.port ?? parentPort

  const runtime = new Stage2OrchestratorRuntime({
    initialConfig: data.config,
    postMessage: (msg, transferList) => {
      if (transferList && transferList.length > 0) {
        channel.postMessage(msg, transferList)
      } else {
        channel.postMessage(msg)
      }
    }
  })

  channel.on('message', (msg: WorkerInMessage) => {
    runtime.handleMessage(msg)
    if (msg.type === 'SHUTDOWN') {
      channel.close()
    }
  })

  runtime.startHeartbeat()
  channel.postMessage({ type: 'READY' } satisfies WorkerOutMessage)
}
