/**
 * AI Skill API 多模态扩展能力路由
 * apps/desktop/src/electron/runtime-services/ai-skill-api-multimodal-routes.ts
 *
 * 覆盖：/api/ai/ocr、/api/ai/transcribe（含 #61 durationSec）、
 * /api/ai/synthesize（TTS 单飞四元组与预算切块）、/api/ai/assert-sensitive。
 */

import * as http from 'node:http'
import * as fs from 'node:fs/promises'
import * as crypto from 'node:crypto'
import * as path from 'path'
import { logger, LogCategory } from '@firefly/shared'
import { VoiceSeamDispatcher, VoiceSeamError } from './ai/voice-seam-dispatcher'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import { modularResourceService } from './system/modular-resource-service'
import { omniService } from './system/omni-service'
import {
  SKILL_API_CONSTRAINTS,
  countCodePoints,
  requireObjectBody,
  validateOcrFilePath,
  validateTranscribeFilePath,
  validateAbsoluteLocalPath,
  validateSynthesizePreFlight,
  hasKnownImageMagic,
  hasKnownNonAudioMagic
} from './ai-skill-api-validators'
import { statRegularFile, readBoundedUtf8File, VOICE_SEAM_HTTP_ERROR_MAP } from './ai-skill-api-fs'
import { cleanupTtsTempDir } from './ai-skill-api-capabilities'
import type { AISkillApiHost } from './ai-skill-api-host'

/**
 * 统一处理多模态扩展能力路由：先 readBody + 零 I/O 参数校验，再原子占槽(429) + AbortController 联动
 */
export async function handleMultimodalRequest(
  host: AISkillApiHost,
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<boolean> {
  const rawBody = await host.readBody(req, host.getMaxMultimodalBodyBytes())
  const objRes = requireObjectBody(rawBody)
  if (!objRes.ok) {
    host.sendStructuredError(res, 400, { error: objRes.error, message: objRes.message })
    return true
  }
  const body = objRes.value

  // 零 I/O 前置校验（在抢占并发槽之前完成，确保繁忙态非法入参亦稳定返 400）
  let ttsPreFlight: ReturnType<typeof validateSynthesizePreFlight> | null = null
  let ocrFileRoute: 'image' | 'document' | null = null

  if (pathname === '/api/ai/synthesize') {
    ttsPreFlight = validateSynthesizePreFlight(body)
    if (!ttsPreFlight.ok) {
      host.sendStructuredError(res, 400, {
        error: ttsPreFlight.error,
        message: ttsPreFlight.message
      })
      return true
    }
  } else if (pathname === '/api/ai/ocr') {
    const ocrEnabled =
      ConfigOrchestrator.getInstance().getValue<boolean>('ENABLE_IMAGE_OCR') ?? true
    if (!ocrEnabled) {
      host.sendStructuredError(res, 400, {
        error: 'FEATURE_DISABLED',
        message: '图片文字识别功能未开启',
        requiredSetting: 'ENABLE_IMAGE_OCR'
      })
      return true
    }
    if (body.filePath !== undefined && body.filePath !== null && String(body.filePath).trim()) {
      const ocrCheck = validateOcrFilePath(body.filePath)
      if (!ocrCheck.ok) {
        host.sendStructuredError(res, 400, { error: ocrCheck.error, message: ocrCheck.message })
        return true
      }
      ocrFileRoute = ocrCheck.value.route
    }
  } else if (pathname === '/api/ai/transcribe') {
    if (body.filePath !== undefined && body.filePath !== null && String(body.filePath).trim()) {
      const asrCheck = validateTranscribeFilePath(body.filePath)
      if (!asrCheck.ok) {
        host.sendStructuredError(res, 400, { error: asrCheck.error, message: asrCheck.message })
        return true
      }
    }
  } else if (pathname === '/api/ai/assert-sensitive') {
    if (body.filePath !== undefined && body.filePath !== null && String(body.filePath).trim()) {
      const pathCheck = validateAbsoluteLocalPath(body.filePath)
      if (!pathCheck.ok) {
        host.sendStructuredError(res, 400, {
          error: pathCheck.error,
          message: pathCheck.message
        })
        return true
      }
    }
  }

  // 同步原子检查并发槽：先查 TTS 单飞槽（429 TTS_BUSY + Retry-After: 10），再查多模态总槽（429 + Retry-After: 2）
  const isTts = pathname === '/api/ai/synthesize'
  if (isTts && host.getActiveTtsCount() >= SKILL_API_CONSTRAINTS.tts.maxConcurrent) {
    host.sendStructuredError(
      res,
      429,
      {
        error: 'TTS_BUSY',
        message: '语音合成通道正忙，请稍后重试',
        retryable: true
      },
      { 'Retry-After': '10' }
    )
    return true
  }
  if (host.getActiveMultimodalCount() >= 2) {
    host.sendStructuredError(
      res,
      429,
      {
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many multimodal inference requests, please retry shortly',
        retryable: true
      },
      { 'Retry-After': '2' }
    )
    return true
  }

  if (isTts) host.incrementActiveTtsCount()
  host.incrementActiveMultimodalCount()
  const abortController = new AbortController()
  host.addAbortController(abortController)
  const onResClose = () => {
    if (!res.writableEnded) {
      abortController.abort()
    }
  }
  res.once('close', onResClose)

  const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => {
    if (abortController.signal.aborted) {
      return Promise.reject(Object.assign(new Error('Request aborted'), { statusCode: 503 }))
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(Object.assign(new Error('Request aborted'), { statusCode: 503 }))
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        val => {
          abortController.signal.removeEventListener('abort', onAbort)
          resolve(val)
        },
        err => {
          abortController.signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  const decodeBase64Payload = (raw: string): { buffer: Buffer; ext: string } => {
    const trimmed = raw.trim()
    let ext = 'bin'
    let b64 = trimmed
    const dataUriMatch = trimmed.match(/^data:([^;]+);base64,(.*)$/s)
    if (dataUriMatch) {
      const mime = dataUriMatch[1].toLowerCase()
      b64 = dataUriMatch[2]
      if (mime.includes('png')) ext = 'png'
      else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg'
      else if (mime.includes('webp')) ext = 'webp'
      else if (mime.includes('bmp')) ext = 'bmp'
      else if (mime.includes('gif')) ext = 'gif'
      else if (mime.includes('wav')) ext = 'wav'
      else if (mime.includes('mpeg') || mime.includes('mp3')) ext = 'mp3'
    }
    return { buffer: Buffer.from(b64, 'base64'), ext }
  }

  try {
    if (pathname === '/api/ai/ocr') {
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : ''
      const rawText = typeof body.text === 'string' ? body.text.trim() : ''

      if (!filePath && !imageBase64 && !rawText) {
        host.sendStructuredError(res, 400, {
          error: 'INVALID_ARGUMENT',
          message: '至少需要提供 filePath、imageBase64 或 text 之一'
        })
        return true
      }

      if (rawText && !filePath && !imageBase64) {
        host.sendSuccess(res, { text: rawText, source: 'text_passthrough' })
        return true
      }

      if (imageBase64) {
        const { buffer, ext: inferredExt } = decodeBase64Payload(imageBase64)
        if (buffer.byteLength === 0) {
          host.sendStructuredError(res, 400, {
            error: 'INVALID_ARGUMENT',
            message: '无效的 imageBase64 数据'
          })
          return true
        }
        if (!hasKnownImageMagic(buffer)) {
          host.sendStructuredError(res, 400, {
            error: 'UNSUPPORTED_FILE_TYPE',
            message: 'imageBase64 内容不是有效的图像格式（仅支持 PNG/JPEG/WEBP/GIF/BMP/TIFF）'
          })
          return true
        }
        const mimeHint = typeof body.mimeType === 'string' ? body.mimeType.toLowerCase() : ''
        const ext =
          inferredExt !== 'bin'
            ? inferredExt
            : mimeHint.includes('jpeg') || mimeHint.includes('jpg')
              ? 'jpg'
              : mimeHint.includes('webp')
                ? 'webp'
                : 'png'
        const tmpInputDir = host.getTmpInputDir()
        await fs.mkdir(tmpInputDir, { recursive: true })
        const tmpImgPath = path.join(tmpInputDir, `${crypto.randomUUID()}.${ext}`)
        try {
          await fs.writeFile(tmpImgPath, buffer)
          const perceived = await raceWithAbort(
            omniService.perceive(tmpImgPath, { enableImageOcr: true })
          )
          host.sendSuccess(res, {
            text: perceived?.ocr_text || '',
            source: 'image_ocr_base64'
          })
        } finally {
          await fs.unlink(tmpImgPath).catch(() => {})
        }
        return true
      }

      const statRes = await statRegularFile(
        filePath,
        ocrFileRoute === 'document' ? SKILL_API_CONSTRAINTS.ocr.maxDocumentBytes : undefined
      )
      if (!statRes.ok) {
        host.sendStructuredError(res, 400, { error: statRes.error, message: statRes.message })
        return true
      }

      if (ocrFileRoute === 'image') {
        const perceived = await raceWithAbort(
          omniService.perceive(filePath, { enableImageOcr: true })
        )
        host.sendSuccess(res, {
          text: perceived?.ocr_text || '',
          source: 'image_ocr'
        })
      } else {
        const extracted = await raceWithAbort(omniService.extract(filePath))
        host.sendSuccess(res, {
          text: extracted?.markdown_content || '',
          source: 'document_extract'
        })
      }
      return true
    }

    if (pathname === '/api/ai/transcribe') {
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
      const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : ''
      if (!filePath && !audioBase64) {
        host.sendStructuredError(res, 400, {
          error: 'INVALID_ARGUMENT',
          message: '至少需要提供 filePath 或 audioBase64 之一'
        })
        return true
      }

      let audioInput: string | Buffer
      if (audioBase64) {
        const { buffer } = decodeBase64Payload(audioBase64)
        if (buffer.byteLength === 0) {
          host.sendStructuredError(res, 400, {
            error: 'INVALID_ARGUMENT',
            message: '无效的 audioBase64 数据'
          })
          return true
        }
        if (hasKnownNonAudioMagic(buffer)) {
          host.sendStructuredError(res, 400, {
            error: 'UNSUPPORTED_FILE_TYPE',
            message: 'audioBase64 内容不是有效的音频或视频数据'
          })
          return true
        }
        audioInput = buffer
      } else {
        const statRes = await statRegularFile(filePath, SKILL_API_CONSTRAINTS.asr.maxFileBytes)
        if (!statRes.ok) {
          host.sendStructuredError(res, 400, { error: statRes.error, message: statRes.message })
          return true
        }
        audioInput = filePath
      }

      const language = typeof body.language === 'string' ? body.language.trim() : undefined
      try {
        const result = await VoiceSeamDispatcher.getInstance().transcribe(audioInput, {
          language,
          signal: abortController.signal
        })
        if (result.decodeFailed) {
          host.sendStructuredError(res, 400, {
            error: 'UNSUPPORTED_FILE_TYPE',
            message: '无法解码为有效音频或视频不含音轨'
          })
          return true
        }
        const segments = Array.isArray(result.segments)
          ? result.segments.map(seg => ({
              start: Number((seg.startMs / 1000).toFixed(3)),
              end: Number((seg.endMs / 1000).toFixed(3)),
              text: seg.text
            }))
          : []
        host.sendSuccess(res, {
          text: result.text || '',
          segments,
          timestamps: segments.length > 0 ? 'span_only' : 'none',
          durationSec: result.durationSec,
          truncated: result.truncated
        })
      } catch (err: any) {
        if (err instanceof VoiceSeamError) {
          const mapping = VOICE_SEAM_HTTP_ERROR_MAP[err.code]
          if (err.code === 'ABORTED' && (res.writableEnded || res.destroyed)) {
            logger.debug(LogCategory.SYSTEM, '[AI Skill API] ASR 客户端已断连，跳过响应写回')
            return true
          }
          const extra =
            err.code === 'NO_ACTIVE_PLUGIN' ? { requiredSlot: 'voice_asr' } : undefined
          const headers = mapping.retryAfterSec
            ? { 'Retry-After': String(mapping.retryAfterSec) }
            : undefined
          host.sendStructuredError(
            res,
            mapping.statusCode,
            {
              error: mapping.error,
              message: err.message || mapping.defaultMessage,
              retryable: mapping.retryable,
              ...extra
            },
            headers
          )
          return true
        }
        throw err
      }
      return true
    }

    if (pathname === '/api/ai/synthesize' && ttsPreFlight && ttsPreFlight.ok) {
      const pre = ttsPreFlight.value
      let text = pre.text || ''
      if (pre.mode === 'filePath' && pre.filePath) {
        const readRes = await readBoundedUtf8File(
          pre.filePath,
          SKILL_API_CONSTRAINTS.tts.maxFileBytes
        )
        if (!readRes.ok) {
          host.sendStructuredError(res, 400, { error: readRes.error, message: readRes.message })
          return true
        }
        text = readRes.value.trim()
        if (!text || countCodePoints(text) > SKILL_API_CONSTRAINTS.tts.maxTextChars) {
          host.sendStructuredError(res, 400, {
            error: 'INVALID_ARGUMENT',
            message: text
              ? `单次语音合成文本不得超过 ${SKILL_API_CONSTRAINTS.tts.maxTextChars} 字，请按句切分后串行调用`
              : '目标文本文件内容为空'
          })
          return true
        }
      }

      const totalBudgetSignal = AbortSignal.timeout(SKILL_API_CONSTRAINTS.tts.requestTimeoutMs)
      const combinedSignal = AbortSignal.any([abortController.signal, totalBudgetSignal])
      let writtenAudioPath: string | null = null

      try {
        const wavBuf = await VoiceSeamDispatcher.getInstance().synthesizeToWav(text, {
          voiceId: pre.voiceId,
          speed: pre.speed,
          signal: combinedSignal,
          chunkTimeoutMs: SKILL_API_CONSTRAINTS.tts.chunkTimeoutMs,
          firstChunkTimeoutMs: SKILL_API_CONSTRAINTS.tts.firstChunkTimeoutMs,
          totalBudgetMs: SKILL_API_CONSTRAINTS.tts.requestTimeoutMs,
          maxChunkChars: SKILL_API_CONSTRAINTS.tts.maxChunkChars
        })
        if (combinedSignal.aborted) {
          const code =
            (combinedSignal.reason as any)?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED'
          throw new VoiceSeamError(code)
        }
        const ttsTempDir = host.getTtsTempDir()
        await cleanupTtsTempDir(ttsTempDir, 'prune')
        await fs.mkdir(ttsTempDir, { recursive: true })
        const audioPath = path.join(ttsTempDir, `${crypto.randomUUID()}.wav`)
        const wavNodeBuf = Buffer.from(wavBuf)
        await fs.writeFile(audioPath, wavNodeBuf)
        writtenAudioPath = audioPath
        const pcmBytes = Math.max(0, wavBuf.byteLength - 44)
        const durationSec = Number((pcmBytes / (48000 * 2)).toFixed(2))
        host.sendSuccess(res, {
          audioPath,
          durationSec,
          ...(pre.responseFormat === 'base64'
            ? { audioBase64: wavNodeBuf.toString('base64'), mimeType: 'audio/wav' }
            : {})
        })
      } catch (err: any) {
        if (writtenAudioPath) {
          await fs.unlink(writtenAudioPath).catch(unlinkErr => {
            logger.warn(LogCategory.SYSTEM, '[AI Skill API] TTS 失败临时文件清理异常:', unlinkErr)
          })
        }
        if (err instanceof VoiceSeamError) {
          const mapping = VOICE_SEAM_HTTP_ERROR_MAP[err.code]
          if (err.code === 'ABORTED' && (res.writableEnded || res.destroyed)) {
            logger.debug(LogCategory.SYSTEM, '[AI Skill API] TTS 客户端已断连，跳过响应写回')
            return true
          }
          const extra =
            err.code === 'NO_ACTIVE_PLUGIN' ? { requiredSlot: 'voice_tts' } : undefined
          const headers = mapping.retryAfterSec
            ? { 'Retry-After': String(mapping.retryAfterSec) }
            : undefined
          host.sendStructuredError(
            res,
            mapping.statusCode,
            {
              error: mapping.error,
              message:
                err.code === 'TIMEOUT'
                  ? mapping.defaultMessage
                  : err.message || mapping.defaultMessage,
              retryable: mapping.retryable,
              ...extra
            },
            headers
          )
          return true
        }
        throw err
      }
      return true
    }

    if (pathname === '/api/ai/assert-sensitive') {
      const activeMod = modularResourceService.getActiveModuleBySlot('perception_nsfw')
      const isReady = Boolean(
        activeMod && modularResourceService.processManager.isUsable(activeMod.id)
      )
      if (!isReady) {
        host.sendStructuredError(res, 400, {
          error: 'PLUGIN_NOT_ACTIVE',
          message: '内容安全检测需安装并启用对应插件',
          requiredSlot: 'perception_nsfw'
        })
        return true
      }

      const text = typeof body.text === 'string' ? body.text.trim() : ''
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : ''
      const language = typeof body.language === 'string' ? body.language.trim() : undefined

      if (!text && !filePath && !imageBase64) {
        host.sendStructuredError(res, 400, {
          error: 'INVALID_ARGUMENT',
          message: '至少需要提供 text、filePath 或 imageBase64 之一'
        })
        return true
      }

      if (filePath) {
        const statRes = await statRegularFile(
          filePath,
          SKILL_API_CONSTRAINTS.sensitive.maxFileBytes
        )
        if (!statRes.ok) {
          host.sendStructuredError(res, 400, { error: statRes.error, message: statRes.message })
          return true
        }
      }

      const nsfwRes = await raceWithAbort(
        omniService.assertNsfw({
          text: text || undefined,
          filePath: filePath || undefined,
          imageBase64: imageBase64 || undefined,
          language
        })
      )
      if (!nsfwRes) {
        host.sendError(res, 500, '敏感内容鉴别引擎响应异常')
        return true
      }

      host.sendSuccess(res, {
        isSensitive: Boolean(nsfwRes.is_sensitive),
        status: nsfwRes.status || 'skipped',
        tags: Array.isArray(nsfwRes.tags) ? nsfwRes.tags : [],
        sensitiveTypes: Array.isArray(nsfwRes.sensitive_types) ? nsfwRes.sensitive_types : [],
        contentRating: nsfwRes.content_rating ?? undefined,
        ...(Array.isArray(nsfwRes.nsfw_probs) ? { nsfwProbs: nsfwRes.nsfw_probs } : {}),
        supportedDimensions: nsfwRes.supported_dimensions || [
          '暴恐',
          '涉政',
          '违规',
          '色情',
          '辱骂',
          '血腥'
        ]
      })
      return true
    }

    return false
  } finally {
    res.off('close', onResClose)
    host.deleteAbortController(abortController)
    host.decrementActiveMultimodalCount()
    if (isTts) {
      host.decrementActiveTtsCount()
    }
  }
}
