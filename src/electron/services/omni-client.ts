/**
 * Omni 服务化客户端 SDK（ADR-0038 / PRD #679 / Issue #682）
 * apps/desktop/src/electron/services/omni-client.ts
 *
 * 职责：
 * 1. 消费 Omni 暴露的高阶业务 HTTP API（taxonomy / vector）
 * 2. 屏蔽 Desktop 对 OMW 底层 SQLite 与 file_vectors 堆表的直接依赖
 * 3. 供主库语言分表 tag_aliases 初值补录、虚拟目录渲染与分析向量链路统一调用
 *    （TaxonomyAliasCache 内存总线已按主设计废除，展示别名一律分表直查）
 */

import http from 'node:http'
import { LogCategory, logger } from '@firefly/shared'
import type { RetagOutcomeStatus, TextTagChainItem, TextTagRequestPayload } from '@firefly/types'
import { omniService } from '../runtime-services/system/omni-service'
import { isTransientStatusFetchError } from '../runtime-services/system/omni-service/mount-verify-classify'
import {
  M5FrameParser,
  type StreamChunkPayload,
  type StreamEndMeta,
  type StreamErrorMeta
} from '../runtime-services/ai/m5-frame-parser'
import { OmniClientBase } from './omni-client-base'
import type { TTSChunkResult } from './omni-client-base'

export type { StreamChunkPayload, StreamEndMeta, StreamErrorMeta }
export {
  ENCODER_ID,
  ENCODER_FILTER_CLASSIC_384,
  ENCODER_FILTER_GEMMA,
  ENCODER_FILTER_CHINESE_CLIP,
  ENCODER_FILTER_MOBILE_CLIP,
  resolveQueryEncoderFilter
} from './omni-client-base'
export type {
  OmniTaxonomyNode,
  OmniTaxonomyTreeResponse,
  OmniTagAliasRow,
  OmniTaxonomyAliasesResponse,
  OmniInspectTagItem,
  OmniInspectTagItemResult,
  OmniInspectTagBatchResponse,
  OmniVectorUpsertItem,
  OmniVectorUpsertResponse,
  OmniVectorMatchItem,
  OmniVectorSearchResponse,
  OmniVectorDeleteResponse,
  OmniVectorGetItem,
  OmniVectorGetResponse,
  OmniSearchFsItem,
  OmniSearchFsResponse,
  OmniFsProfileRequest,
  OmniFsProfileCandidateFile,
  OmniFsProfileResponse,
  OmniMatchPassagesItem,
  OmniPassageMatch,
  OmniMatchPassagesResponse,
  OmniClipTextHealth,
  OmniEmbedClipTextResult,
  TTSChunkResult
} from './omni-client-base'

export class OmniClient extends OmniClientBase {
  private static instance: OmniClient

  static getInstance(): OmniClient {
    if (!OmniClient.instance) {
      OmniClient.instance = new OmniClient()
    }
    return OmniClient.instance
  }

  /**
   * 分句语音合成：POST /api/audio/tts/chunk
   * 返回 48kHz WAV 格式的 ArrayBuffer；按 6 级优先级显式上抛结构化错误，不再静默吞错
   */
  async synthesizeTTSChunk(
    text: string,
    voiceId: string | number,
    speed: number,
    sid?: number,
    signal?: AbortSignal,
    timeoutMs?: number
  ): Promise<TTSChunkResult | null> {
    let combinedSignal: AbortSignal | undefined = signal
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    }
    try {
      await omniService.ensureRunning()
      const payload: Record<string, any> = {
        text,
        voice_id: String(voiceId),
        speed
      }
      if (typeof sid === 'number') {
        payload.sid = sid
      }
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/audio/tts/chunk`, {
        kind: 'long',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: combinedSignal
      })
      if (res.status === 409) {
        logger.warn(
          LogCategory.MAIN,
          '[OmniClient] TTS 分块合成遭遇流式会话占用冲突 HTTP 409 (ENGINE_BUSY_STREAMING)'
        )
        throw new Error('ENGINE_BUSY_STREAMING')
      }
      if (res.status === 503) {
        logger.warn(LogCategory.MAIN, '[OmniClient] TTS 合成服务暂不可用 HTTP 503')
        throw new Error('ENGINE_UNAVAILABLE')
      }
      if (!res.ok) {
        logger.warn(LogCategory.MAIN, `[OmniClient] TTS 合成确定性失败 HTTP ${res.status}`)
        throw new Error('INFERENCE_FAILED')
      }
      const hitCap = res.headers.get('X-Moss-Hit-Cap') === 'true'
      const steps = parseInt(res.headers.get('X-Moss-Steps') || '0', 10)
      if (hitCap) {
        logger.warn(
          LogCategory.MAIN,
          `[OmniClient] ⚠️ TTS 分句触发 375 帧上限截断 (hitCap=true, steps=${steps}): "${text.slice(0, 30)}..."`
        )
      }
      const buffer = await res.arrayBuffer()
      return { buffer, hitCap, steps }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      // 1. 既有显式业务错误直接透传
      if (
        msg === 'ENGINE_BUSY_STREAMING' ||
        msg === 'ENGINE_UNAVAILABLE' ||
        msg === 'INFERENCE_FAILED' ||
        msg === 'TIMEOUT' ||
        msg === 'ABORTED'
      ) {
        throw err
      }
      // 2. HTTP 409 裸错误形态兜底
      const status = (err as any)?.status ?? (err as any)?.statusCode
      if (status === 409) {
        throw new Error('ENGINE_BUSY_STREAMING')
      }
      // 3. 超时判定（必须在 isTransientStatusFetchError 之前）
      const errName = (err as any)?.name
      const reasonName = (combinedSignal?.reason as any)?.name
      if (errName === 'TimeoutError' || reasonName === 'TimeoutError') {
        logger.warn(LogCategory.MAIN, '[OmniClient] TTS 分块合成超时 (TIMEOUT)')
        throw new Error('TIMEOUT')
      }
      // 4. 主动中止判定（必须在 isTransientStatusFetchError 之前）
      if (errName === 'AbortError' || signal?.aborted) {
        logger.debug(LogCategory.MAIN, '[OmniClient] TTS 合成请求已中止 (ABORTED)')
        throw new Error('ABORTED')
      }
      // 5. 网络瞬态故障判定（严禁使用 isTransientStatusHttpCode 以防下游 500 混入 503）
      if (isTransientStatusFetchError(err)) {
        logger.warn(LogCategory.MAIN, '[OmniClient] TTS 合成网络瞬态不可用:', msg)
        throw new Error('ENGINE_UNAVAILABLE')
      }
      // 6. 其余确定性失败统一归入 INFERENCE_FAILED
      logger.warn(LogCategory.MAIN, '[OmniClient] TTS 合成请求异常:', msg)
      throw new Error('INFERENCE_FAILED')
    }
  }

  /**
   * 音频声学特征分析与提取：POST /api/audio/analyze-voice
   */
  async analyzeVoice(
    filePath: string,
    signal?: AbortSignal
  ): Promise<{
    success: boolean
    lang?: 'zh' | 'en' | 'ja'
    emotion?: string
    text?: string
    frames?: number
    codes?: number[][]
    error?: string
  } | null> {
    try {
      await omniService.ensureRunning()
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/audio/analyze-voice`, {
        kind: 'long',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_path: filePath }),
        signal: signal || AbortSignal.timeout(60000)
      })
      const data = (await res.json().catch(() => null)) as any
      if (data) {
        return data
      }
      return { success: false, error: `HTTP ${res.status} ${res.statusText}` }
    } catch (err: any) {
      logger.warn(LogCategory.MAIN, '[OmniClient] analyzeVoice 失败:', err)
      return { success: false, error: err?.message || '请求 Omni 服务失败' }
    }
  }

  /**
   * 内存热注册用户自定义音色：POST /api/audio/tts/register-voice
   */
  async registerVoice(
    voiceId: string,
    frames: number,
    codes: number[][],
    signal?: AbortSignal
  ): Promise<{ success: boolean; error?: string } | null> {
    try {
      await omniService.ensureRunning()
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/audio/tts/register-voice`, {
        kind: 'call',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voice_id: voiceId,
          frames,
          codes
        }),
        signal: signal ?? AbortSignal.timeout(5000),
        timeoutMs: 5000
      })

      if (res.status === 501) {
        const errText = await res.text().catch(() => '')
        throw new Error(`NOT_IMPLEMENTED: ${errText || '当前激活的语音合成引擎不支持音色克隆'}`)
      }

      if (!res.ok) {
        logger.warn(LogCategory.MAIN, `[OmniClient] registerVoice HTTP ${res.status}`)
        return { success: false, error: `HTTP ${res.status}` }
      }

      return (await res.json()) as { success: boolean; error?: string }
    } catch (err: any) {
      logger.warn(LogCategory.MAIN, '[OmniClient] registerVoice 失败:', err?.message || String(err))
      if (err?.message?.includes('NOT_IMPLEMENTED') || err?.status === 501) {
        throw err
      }
      return null
    }
  }

  /**
   * 获取 TTS 引擎状态：GET /api/audio/tts/status
   */
  async getTTSStatus(signal?: AbortSignal): Promise<{
    ready: boolean
    total_voices?: number
    sample_rate?: number
    engine?: string
  } | null> {
    return this.request<{
      ready: boolean
      total_voices?: number
      sample_rate?: number
      engine?: string
    }>('/api/audio/tts/status', {
      method: 'GET',
      signal
    })
  }

  /**
   * 极速音频保音调倍速转换：POST /api/audio/tts/scale?speed=1.25
   * 基于纯 Rust WSOLA 算法在内存中毫秒级（< 30ms）派生目标倍率 WAV
   */
  async scaleWavSpeed(
    wavBuffer: Buffer | Uint8Array,
    speed: number,
    signal?: AbortSignal
  ): Promise<Buffer | null> {
    try {
      await omniService.ensureRunning()
      const url = `${this.getBaseUrl()}/api/audio/tts/scale?speed=${encodeURIComponent(speed)}`
      const rawBuffer = Buffer.isBuffer(wavBuffer) ? wavBuffer : Buffer.from(wavBuffer)
      const res = await this.fetchOmni(url, {
        kind: 'call',
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav'
        },
        body: rawBuffer as unknown as BodyInit,
        signal
      })
      if (!res.ok) {
        logger.warn(LogCategory.MAIN, `[OmniClient] scaleWavSpeed 失败 HTTP ${res.status}`)
        return null
      }
      const arrayBuf = await res.arrayBuffer()
      return Buffer.from(arrayBuf)
    } catch (err: unknown) {
      if ((err as any)?.name === 'AbortError') {
        logger.debug(LogCategory.MAIN, '[OmniClient] scaleWavSpeed 请求已中止')
        return null
      }
      logger.warn(LogCategory.MAIN, '[OmniClient] scaleWavSpeed 请求异常:', err)
      return null
    }
  }

  /**
   * 纯文本分词：POST /api/v1/text/tokenize
   * 返回由 Omni 结巴搜索切词提取的 tokens 列表（失败时安全降级返回空数组）。
   * - `!omniService.isReady()` 时边沿记录 1 条 info 并立即返回 []，严禁触发 ensureRunning() 冷启动阻塞；
   * - 热态默认 timeoutMs=800、retries=0、bypassEnsureRunning=true，超时/异常在内部显式 logger.warn。
   */
  async tokenizeText(
    text: string,
    signal?: AbortSignal,
    options?: { timeoutMs?: number; retries?: number; bypassEnsureRunning?: boolean }
  ): Promise<string[]> {
    if (!text || !text.trim()) return []
    const ready = Boolean(omniService.isReady())
    if (!ready) {
      if (this.lastTokenizeReadyState !== false) {
        this.lastTokenizeReadyState = false
        logger.info(
          LogCategory.MAIN,
          '[OmniClient] Omni 未就绪，跳过 tokenizeText 并回退本地 SearchQueryAnalyzer'
        )
      }
      return []
    }
    this.lastTokenizeReadyState = true

    const timeoutMs = options?.timeoutMs ?? 800
    const retries = options?.retries ?? 0
    const bypassEnsureRunning = options?.bypassEnsureRunning ?? true
    try {
      const data = await this.request<{ tokens: string[] }>(
        '/api/v1/text/tokenize',
        {
          method: 'POST',
          body: JSON.stringify({ text }),
          signal
        },
        timeoutMs,
        retries,
        { bypassEnsureRunning }
      )
      if (!data) {
        if (signal?.aborted) {
          logger.debug(LogCategory.MAIN, '[OmniClient] tokenizeText 已被主动取消，回退本地分词')
          return []
        }
        logger.warn(
          LogCategory.MAIN,
          `[OmniClient] tokenizeText 超时或无响应 (timeoutMs=${timeoutMs})，降级使用本地 SearchQueryAnalyzer`
        )
        return []
      }
      return data.tokens ?? []
    } catch (err: unknown) {
      logger.warn(LogCategory.MAIN, '[OmniClient] tokenizeText 请求异常，降级使用本地分词:', err)
      return []
    }
  }

  /**
   * 智能分句切片：POST /api/audio/tts/split-chunks
   */
  async splitTTSChunks(
    text: string,
    options?: {
      targetChunkChars?: number
      minChunkChars?: number
      maxChunkChars?: number
      language?: string
    },
    signal?: AbortSignal
  ): Promise<{ chunks: string[]; totalChunks: number; totalChars: number } | null> {
    if (!text || !text.trim()) {
      return { chunks: [], totalChunks: 0, totalChars: 0 }
    }
    try {
      await omniService.ensureRunning()
      return await this.request<{ chunks: string[]; totalChunks: number; totalChars: number }>(
        '/api/audio/tts/split-chunks',
        {
          method: 'POST',
          body: JSON.stringify({
            text,
            targetChunkChars: options?.targetChunkChars,
            minChunkChars: options?.minChunkChars,
            maxChunkChars: options?.maxChunkChars,
            language: options?.language
          }),
          signal
        }
      )
    } catch (err: unknown) {
      if ((err as any)?.name === 'AbortError') {
        logger.debug(LogCategory.MAIN, '[OmniClient] splitTTSChunks 请求已中止')
        return null
      }
      logger.warn(LogCategory.MAIN, '[OmniClient] splitTTSChunks 请求异常:', err)
      return null
    }
  }

  /**
   * 纯流式语音合成：POST /api/audio/tts/stream
   * 严格对齐 docs/specs/m5-tts-pure-streaming-session-spec.md v1.7.2 §3.4 / §4.2
   * 建立 HTTP Chunked 连接，通过 M5FrameParser 实时解帧，并提供 pause/resume 反压控制
   */
  async startTTSStream(
    params: {
      text: string
      voiceId: string | number
      speed: number
      resumeCharStart?: number
    },
    callbacks: {
      onChunk: (payload: StreamChunkPayload) => void
      onEnd: (meta: StreamEndMeta) => void
      onError: (meta: StreamErrorMeta) => void
    },
    signal?: AbortSignal
  ): Promise<{
    sessionId: string
    pause: () => void
    resume: () => void
    abort: () => void
  }> {
    await omniService.ensureRunning()

    const rawBaseUrl = this.getBaseUrl()
    const url = new URL(`${rawBaseUrl}/api/audio/tts/stream`)
    const port = parseInt(url.port, 10) || 80
    // 强制使用 127.0.0.1 字面量，消除 Windows DNS / IPv6 延迟
    const hostname = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname

    const requestBody = JSON.stringify({
      text: params.text,
      voice_id: String(params.voiceId),
      speed: params.speed,
      resume_char_start: params.resumeCharStart
    })

    return new Promise((resolve, reject) => {
      let isSettled = false
      let sessionId = ''
      let incomingRes: http.IncomingMessage | null = null
      let hasTerminalFrame = false
      let terminalNotified = false
      let abortedByCaller = Boolean(signal?.aborted)
      const parser = new M5FrameParser()

      const emitTerminalError = (code: string, message: string) => {
        if (terminalNotified) return
        terminalNotified = true
        hasTerminalFrame = true
        callbacks.onError({ code, message })
      }

      // 独立 3000ms 建连超时定时器（严禁依赖 socket 空闲超时）
      const connectTimeout = setTimeout(() => {
        if (!isSettled) {
          isSettled = true
          req.destroy(new Error('CONNECT_TIMEOUT'))
          reject(new Error('TTS_STREAM_CONNECT_TIMEOUT'))
        }
      }, 3000)

      const req = http.request(
        {
          hostname,
          port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(requestBody),
            ...omniService.getProAuthHeaders(url)
          }
        },
        res => {
          clearTimeout(connectTimeout)
          incomingRes = res

          // 提取会话 ID
          sessionId = (res.headers['x-session-id'] as string) || `sess_${Date.now()}`

          // 冲突处理：409 Conflict 拒绝并发流（Scheme A/B 互斥）
          if (res.statusCode === 409) {
            let errBuf = Buffer.alloc(0)
            res.on('data', chunk => {
              errBuf = Buffer.concat([errBuf, chunk])
            })
            res.on('end', () => {
              try {
                const errObj = JSON.parse(errBuf.toString('utf-8'))
                logger.warn(
                  LogCategory.MAIN,
                  `[OmniClient] TTS 流式请求冲突 409 (ENGINE_BUSY_STREAMING): ${errObj.message || ''}`
                )
                if (!isSettled) {
                  isSettled = true
                  reject(new Error(errObj.code || 'ENGINE_BUSY_STREAMING'))
                }
              } catch {
                if (!isSettled) {
                  isSettled = true
                  reject(new Error('ENGINE_BUSY_STREAMING'))
                }
              }
            })
            return
          }

          if (res.statusCode !== 200) {
            if (!isSettled) {
              isSettled = true
              reject(new Error(`TTS_STREAM_HTTP_${res.statusCode}`))
            }
            return
          }

          if (!isSettled) {
            isSettled = true
            resolve({
              sessionId,
              pause: () => {
                if (incomingRes && !incomingRes.destroyed) {
                  incomingRes.pause()
                }
              },
              resume: () => {
                if (incomingRes && !incomingRes.destroyed) {
                  incomingRes.resume()
                }
              },
              abort: () => {
                abortedByCaller = true
                if (!req.destroyed) {
                  req.destroy()
                }
              }
            })
          }

          res.on('data', (chunk: Buffer) => {
            const frames = parser.push(chunk)
            if (frames === 'FATAL_DESYNC') {
              logger.error(
                LogCategory.MAIN,
                `[OmniClient] M5SF 帧解析致命脱节 FATAL_DESYNC: sessionId=${sessionId}`
              )
              emitTerminalError('FATAL_DESYNC', 'Stream frame protocol desync detected')
              req.destroy()
              return
            }

            for (const frame of frames) {
              if (frame.type === 'AUDIO') {
                frame.payload.sessionId = sessionId
                callbacks.onChunk(frame.payload)
              } else if (frame.type === 'END') {
                if (!terminalNotified) {
                  terminalNotified = true
                  hasTerminalFrame = true
                  callbacks.onEnd(frame.meta)
                }
              } else if (frame.type === 'ERROR') {
                emitTerminalError(frame.meta.code, frame.meta.message)
              }
            }
          })

          res.on('end', () => {
            logger.debug(
              LogCategory.MAIN,
              `[OmniClient] TTS 流式连接结束: sessionId=${sessionId}, hasTerminalFrame=${hasTerminalFrame}`
            )
            if (!hasTerminalFrame && !abortedByCaller && !terminalNotified) {
              emitTerminalError('PREMATURE_EOF', 'TTS 流式连接在收到 END/ERROR 终态帧前意外断开')
            }
          })

          res.on('close', () => {
            if (!hasTerminalFrame && !abortedByCaller && !terminalNotified) {
              emitTerminalError(
                'PREMATURE_EOF',
                'TTS 流式底层连接在收到 END/ERROR 终态帧前提前关闭'
              )
            }
          })

          res.on('error', (err: Error) => {
            logger.warn(
              LogCategory.MAIN,
              `[OmniClient] TTS 流式响应流异常: sessionId=${sessionId}`,
              err
            )
            emitTerminalError('RESPONSE_STREAM_ERROR', err.message)
          })
        }
      )

      // 开启 TCP_NODELAY，消除 40ms Nagle 算法等待
      req.setNoDelay(true)

      req.on('error', (err: Error) => {
        clearTimeout(connectTimeout)
        if (!isSettled) {
          isSettled = true
          reject(err)
        } else if (!abortedByCaller) {
          emitTerminalError('REQUEST_ERROR', err.message)
        }
      })

      // 接入外部 AbortSignal
      if (signal) {
        if (signal.aborted) {
          abortedByCaller = true
          clearTimeout(connectTimeout)
          req.destroy()
          reject(new Error('ABORTED'))
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            abortedByCaller = true
            clearTimeout(connectTimeout)
            req.destroy()
          },
          { once: true }
        )
      }

      req.write(requestBody)
      req.end()
    })
  }

  /**
   * 统一文本返送打标接口：POST /api/text/tag（Spec §2.3 / §3.3）
   *
   * 硬约束：直接走 `this.fetchOmni`（kind: 'call', timeoutMs, retries: 0），
   * 绕开 `this.request()` 的默认重试，避免瞬态/重负载误触发引擎重启；
   * 返回严格 6 态权威映射（ok === (status === 'success_with_tags' || status === 'authoritative_empty')）。
   */
  async tagText(
    payload: TextTagRequestPayload,
    timeoutMs = 5000,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; status: RetagOutcomeStatus; items: TextTagChainItem[] }> {
    if (signal?.aborted) {
      return { ok: false, status: 'aborted', items: [] }
    }

    try {
      const res = await this.fetchOmni(`${this.getBaseUrl()}/api/text/tag`, {
        method: 'POST',
        kind: 'call',
        timeoutMs,
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })

      if (signal?.aborted) {
        return { ok: false, status: 'aborted', items: [] }
      }

      if (!res.ok) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[返送打标] omni 返回 HTTP ${res.status}，保留存量 AI 标签: fp=${payload.fileFingerprint}`
        )
        return { ok: false, status: 'failed', items: [] }
      }

      let data: unknown
      try {
        data = await res.json()
      } catch (parseErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[返送打标] omni 响应体解析失败，保留存量 AI 标签: fp=${payload.fileFingerprint}, error=${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`
        )
        return { ok: false, status: 'failed', items: [] }
      }

      if (!Array.isArray(data)) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[返送打标] omni 响应体非数组，保留存量 AI 标签: fp=${payload.fileFingerprint}`
        )
        return { ok: false, status: 'failed', items: [] }
      }

      const items = data as TextTagChainItem[]
      const degradedHeader = res.headers?.get?.('x-omni-tag-degraded')?.toLowerCase()
      const gateEvaluatedHeader = res.headers?.get?.('x-omni-tag-gate-evaluated')?.toLowerCase()

      if (degradedHeader !== 'false') {
        return { ok: false, status: 'degraded', items }
      }

      if (payload.allowNewTags !== true || gateEvaluatedHeader !== 'true') {
        return { ok: false, status: 'no_replacement', items }
      }

      if (items.length > 0) {
        return { ok: true, status: 'success_with_tags', items }
      }
      return { ok: true, status: 'authoritative_empty', items: [] }
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, status: 'aborted', items: [] }
      }
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[返送打标] omni 请求失败/超时，保留存量 AI 标签: fp=${payload.fileFingerprint}, error=${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return { ok: false, status: 'failed', items: [] }
    }
  }
}

export const omniClient = OmniClient.getInstance()
