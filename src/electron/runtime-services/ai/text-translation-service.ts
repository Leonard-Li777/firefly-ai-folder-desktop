/**
 * 通用离线文本快速翻译服务（HY-MT3-1.8B）
 *
 * 设计约束：
 * - 单次翻译严格截断至当前模型支持的最大字符数（TRANSLATION_MAX_INPUT_CHARS = 2000，对应 --ctx-size 8192 安全单轮预算），
 *   暂不支持更多翻译与增量/分段续译。
 * - 复用桌面端插件中心下载至 `{modelsDir}/_translation/hy-mt3-1.8b/` 的 HY-MT3-1.8B 权重与 chat_template.jinja。
 * - 通过 firefly-ai-engine 的 Named Model Broker 申请临时模型槽位，翻译结束立即释放，绝不污染通用对话默认模型。
 */

import { buildSubtitleMtSingleUserPrompt, stripThinkingContent } from '@firefly/core-engine'
import { logger, LogCategory } from '@firefly/shared'
import { engineBridgeService } from '../engine-bridge'
import { modularResourceService } from '../system/modular-resource-service'
import {
  TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
  TRANSLATION_PLUGIN_MODULE_ID,
  getTranslationModelSetupService,
  resolveInstalledTranslationModelPaths,
  type TranslationInstalledModelPaths
} from './translation-model-setup-service'

/** HY-MT3-1.8B (--ctx-size 8192) 单次翻译安全最大输入字符数 */
export const TRANSLATION_MAX_INPUT_CHARS = 2000

const TRANSLATION_BROKER_HOLDER = 'quick_text_translator'
const DEFAULT_TRANSLATE_TIMEOUT_MS = 45_000
const DEFAULT_BROKER_TIMEOUT_MS = 30_000
const DEFAULT_BROKER_RELEASE_TIMEOUT_MS = 60_000
const FALLBACK_ENGINE_BASE_URL = 'http://127.0.0.1:8765'

export type QuickTranslateErrorCode =
  | 'EMPTY_TEXT'
  | 'PLUGIN_NOT_INSTALLED'
  | 'ENGINE_UNAVAILABLE'
  | 'ENGINE_BUSY'
  | 'TRANSLATE_FAILED'

export interface QuickTranslateTextRequest {
  text: string
  targetLang?: string
  locale?: string
}

export interface QuickTranslateTextResult {
  success: boolean
  translatedText?: string
  targetLang: string
  truncated: boolean
  originalChars: number
  inputChars: number
  maxChars: number
  errorCode?: QuickTranslateErrorCode
  error?: string
}

export interface TextTranslationServiceDeps {
  resolveEngineBaseUrl?: () => string
  resolveInstalledPaths?: () => Promise<TranslationInstalledModelPaths | null>
  isPluginActive?: () => boolean
  fetchImpl?: typeof fetch
  timeoutMs?: number
  brokerTimeoutMs?: number
}

function detectPredominantlyCjk(text: string): boolean {
  const cleaned = text.replace(/\s+/g, '')
  if (!cleaned) return false
  const cjkMatches = cleaned.match(/[\u3400-\u9fff\uf900-\ufaff]/g)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  return cjkCount / cleaned.length >= 0.3
}

export function resolveDefaultTargetLang(text: string, preferredTargetLang?: string): string {
  const trimmed = preferredTargetLang?.trim()
  if (trimmed && trimmed !== 'auto') {
    return trimmed
  }
  return detectPredominantlyCjk(text) ? 'en' : 'zh-CN'
}

interface ResolvedTranslationPathsResult {
  paths: TranslationInstalledModelPaths | null
  /** 若因引擎暂未响应导致仅回退到 userData/models 且未找到模型，标记为非权威，避免误判 PLUGIN_NOT_INSTALLED */
  engineUnavailable: boolean
}

async function defaultResolveInstalledPathsDetailed(): Promise<ResolvedTranslationPathsResult> {
  try {
    const setupService = getTranslationModelSetupService()
    const resolved =
      typeof setupService.resolveModelsDirDetailed === 'function'
        ? await setupService.resolveModelsDirDetailed()
        : {
            modelsDir: await setupService.getModelsDir(),
            source: 'engine_profile' as const,
            authoritative: true
          }
    const paths = resolveInstalledTranslationModelPaths(resolved.modelsDir)
    return {
      paths,
      engineUnavailable: !paths && !resolved.authoritative
    }
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      `[TextTranslationService] 解析翻译模型路径异常: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return { paths: null, engineUnavailable: true }
  }
}

function defaultResolveEngineBaseUrl(): string {
  try {
    const url = engineBridgeService?.getBaseUrl?.()
    if (typeof url === 'string' && url.trim()) {
      return url.replace(/\/+$/, '')
    }
  } catch {
    // fall through
  }
  return FALLBACK_ENGINE_BASE_URL
}

function defaultIsPluginActive(): boolean {
  try {
    const mod = modularResourceService?.getModule?.(TRANSLATION_PLUGIN_MODULE_ID)
    return mod?.install_state === 'active'
  } catch {
    return false
  }
}

export class TextTranslationService {
  private readonly resolveEngineBaseUrl: () => string
  private readonly resolveInstalledPaths?: () => Promise<TranslationInstalledModelPaths | null>
  private readonly isPluginActive: () => boolean
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly brokerTimeoutMs: number

  constructor(deps?: TextTranslationServiceDeps) {
    this.resolveEngineBaseUrl = deps?.resolveEngineBaseUrl ?? defaultResolveEngineBaseUrl
    this.resolveInstalledPaths = deps?.resolveInstalledPaths
    this.isPluginActive = deps?.isPluginActive ?? defaultIsPluginActive
    this.fetchImpl = deps?.fetchImpl ?? globalThis.fetch
    this.timeoutMs = deps?.timeoutMs ?? DEFAULT_TRANSLATE_TIMEOUT_MS
    this.brokerTimeoutMs = deps?.brokerTimeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Timed out after ${timeoutMs}ms`, 'TimeoutError'))
    }, timeoutMs)
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  }

  public async translateText(req: QuickTranslateTextRequest): Promise<QuickTranslateTextResult> {
    const rawText = typeof req?.text === 'string' ? req.text.trim() : ''
    const targetLang = resolveDefaultTargetLang(rawText, req?.targetLang)

    if (!rawText) {
      return {
        success: false,
        targetLang,
        truncated: false,
        originalChars: 0,
        inputChars: 0,
        maxChars: TRANSLATION_MAX_INPUT_CHARS,
        errorCode: 'EMPTY_TEXT',
        error: '待翻译文本为空'
      }
    }

    const originalChars = rawText.length
    const truncated = originalChars > TRANSLATION_MAX_INPUT_CHARS
    const clippedText = truncated ? rawText.slice(0, TRANSLATION_MAX_INPUT_CHARS) : rawText

    const pluginActive = this.isPluginActive()
    const resolvedResult: ResolvedTranslationPathsResult = this.resolveInstalledPaths
      ? { paths: await this.resolveInstalledPaths(), engineUnavailable: false }
      : await defaultResolveInstalledPathsDetailed()
    const installedPaths = resolvedResult.paths

    if (pluginActive && !installedPaths && resolvedResult.engineUnavailable) {
      logger.warn(
        LogCategory.SYSTEM,
        '[TextTranslationService] 翻译插件已激活但引擎未就绪，无法解析自定义模型目录，返回 ENGINE_UNAVAILABLE 避免误报未安装'
      )
      return {
        success: false,
        targetLang,
        truncated,
        originalChars,
        inputChars: clippedText.length,
        maxChars: TRANSLATION_MAX_INPUT_CHARS,
        errorCode: 'ENGINE_UNAVAILABLE',
        error: '本地 AI 引擎未就绪，请等待引擎启动或唤醒后重试'
      }
    }

    if (!pluginActive || !installedPaths) {
      logger.warn(LogCategory.SYSTEM, '[TextTranslationService] 翻译插件未就绪', {
        pluginActive,
        hasInstalledPaths: Boolean(installedPaths)
      })
      return {
        success: false,
        targetLang,
        truncated,
        originalChars,
        inputChars: clippedText.length,
        maxChars: TRANSLATION_MAX_INPUT_CHARS,
        errorCode: 'PLUGIN_NOT_INSTALLED',
        error: '尚未安装或启用通用离线翻译插件'
      }
    }

    const baseUrl = this.resolveEngineBaseUrl().replace(/\/+$/, '')
    let slotAcquired = false
    let releaseYieldLease: (() => void) | null = null

    try {
      // 切到纯文本 Hy-MT3 前让后台分析队列让路：有独显仅暂停 GPU 阶段（CPU 继续），无独显则全队列暂停让出 CPU
      try {
        const { analysisQueueService } = await import('../analysis-queue-service')
        if (typeof analysisQueueService?.acquireComputeYieldLease === 'function') {
          releaseYieldLease = await analysisQueueService.acquireComputeYieldLease(
            'text-translation-hymt3',
            { scope: 'auto-by-gpu' }
          )
        }
      } catch (yieldErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[TextTranslationService] 获取分析队列让路租约失败，继续执行翻译: ${
            yieldErr instanceof Error ? yieldErr.message : String(yieldErr)
          }`
        )
      }

      const acquireResp = await this.fetchWithTimeout(
        `${baseUrl}/api/engine/broker/acquire`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetModel: TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
            holder: TRANSLATION_BROKER_HOLDER,
            priority: 'foreground',
            isTemporary: true,
            leaseTtlSecs: 60,
            launchProfile: {
              profileName: 'subtitle_mt_hymt3',
              parallel: 1,
              ctxSize: 8192,
              repeatPenalty: 1.05,
              jinja: true,
              chatTemplateFile: installedPaths.chatTemplatePath
            }
          })
        },
        this.brokerTimeoutMs
      )

      if (!acquireResp.ok) {
        const errBody = (await acquireResp.json().catch(() => ({}))) as Record<string, unknown>
        const errMsg = String(errBody.error ?? `HTTP ${acquireResp.status}`)
        const isBusy = acquireResp.status === 409 || acquireResp.status === 503
        return {
          success: false,
          targetLang,
          truncated,
          originalChars,
          inputChars: clippedText.length,
          maxChars: TRANSLATION_MAX_INPUT_CHARS,
          errorCode: isBusy ? 'ENGINE_BUSY' : 'ENGINE_UNAVAILABLE',
          error: errMsg
        }
      }

      slotAcquired = true

      const promptRes = await buildSubtitleMtSingleUserPrompt({
        sourceText: clippedText,
        tgtLang: targetLang,
        locale: req.locale
      })

      const chatResp = await this.fetchWithTimeout(
        `${baseUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
            messages: [{ role: 'user', content: promptRes.userPrompt }],
            temperature: 0,
            seed: 42,
            repeat_penalty: 1.05,
            stream: false,
            chat_template_kwargs: { enable_thinking: false },
            reasoning_budget: 0,
            reasoning_format: 'none'
          })
        },
        this.timeoutMs
      )

      if (!chatResp.ok) {
        const errText = await chatResp.text().catch(() => '')
        const isBusy = chatResp.status === 409 || chatResp.status === 503
        return {
          success: false,
          targetLang,
          truncated,
          originalChars,
          inputChars: clippedText.length,
          maxChars: TRANSLATION_MAX_INPUT_CHARS,
          errorCode: isBusy ? 'ENGINE_BUSY' : 'TRANSLATE_FAILED',
          error: `翻译引擎请求失败 (HTTP ${chatResp.status})${errText ? `: ${errText.slice(0, 160)}` : ''}`
        }
      }

      const data = (await chatResp.json()) as {
        choices?: Array<{ message?: { content?: string } }>
      }
      const rawTranslated = String(data.choices?.[0]?.message?.content ?? '')
      const translatedText = stripThinkingContent(rawTranslated)

      if (!translatedText) {
        return {
          success: false,
          targetLang,
          truncated,
          originalChars,
          inputChars: clippedText.length,
          maxChars: TRANSLATION_MAX_INPUT_CHARS,
          errorCode: 'TRANSLATE_FAILED',
          error: '翻译模型未返回有效结果'
        }
      }

      return {
        success: true,
        translatedText,
        targetLang,
        truncated,
        originalChars,
        inputChars: clippedText.length,
        maxChars: TRANSLATION_MAX_INPUT_CHARS
      }
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[TextTranslationService] 本地文本翻译失败: ${err instanceof Error ? err.message : String(err)}`
      )
      return {
        success: false,
        targetLang,
        truncated,
        originalChars,
        inputChars: clippedText.length,
        maxChars: TRANSLATION_MAX_INPUT_CHARS,
        errorCode: 'ENGINE_UNAVAILABLE',
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (slotAcquired) {
        const releaseLease = releaseYieldLease
        releaseYieldLease = null
        // 异步释放租约并使用充裕超时（60s），避免 5s 提前 abort 导致引擎在恢复基线模型时卡在 starting，
        // 待基线多模态模型恢复完成后再释放分析队列让路租约，避免恢复期间并发图生文/识图请求报错
        void this.fetchWithTimeout(
          `${baseUrl}/api/engine/broker/release`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ holder: TRANSLATION_BROKER_HOLDER })
          },
          DEFAULT_BROKER_RELEASE_TIMEOUT_MS
        )
          .catch(releaseErr => {
            logger.warn(
              LogCategory.SYSTEM,
              `[TextTranslationService] 释放翻译槽位失败: ${
                releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
              }`
            )
          })
          .finally(() => {
            releaseLease?.()
          })
      } else if (releaseYieldLease) {
        releaseYieldLease()
        releaseYieldLease = null
      }
    }
  }
}

let singletonTextTranslationService: TextTranslationService | null = null

export function getTextTranslationService(): TextTranslationService {
  if (!singletonTextTranslationService) {
    singletonTextTranslationService = new TextTranslationService()
  }
  return singletonTextTranslationService
}
