/**
 * 禁用态 AI 服务 Null-Object（零依赖叶子模块）
 *
 * 抽离自 `ai-adapter-factory.ts`，消除 `ai-adapter-factory.ts` ↔ `llama-index-ai-adapter.ts` 循环依赖。
 */

import { AIServiceStatus, type ILlamaIndexAIService } from '@firefly/types'
import {
  EDITION_NOT_SUPPORTED_CODE,
  EDITION_NOT_SUPPORTED_MESSAGE
} from './generative-runtime-port'

/**
 * 禁用态 AI 服务 Null-Object（用于 `search_free` 版本）
 * 严禁抛出未捕获异常；所有异步能力调用返回结构化 `{ ok: false, code: 'EDITION_NOT_SUPPORTED' }`。
 */
export function createDisabledAIServiceNullObject(): ILlamaIndexAIService {
  const unsupportedResult = Object.freeze({
    ok: false as const,
    code: EDITION_NOT_SUPPORTED_CODE,
    message: EDITION_NOT_SUPPORTED_MESSAGE,
    content: '',
    success: false
  })

  const noopAsync = async () => unsupportedResult

  const base: Record<string, unknown> = {
    enabled: false,
    isInitialized: () => false,
    isSwitchingService: () => false,
    getStatus: () => AIServiceStatus.STOPPED,
    getRuntimeState: () => ({
      status: AIServiceStatus.STOPPED,
      currentMode: 'disabled',
      currentModel: null,
      startTime: null,
      lastActivity: null
    }),
    initialize: noopAsync,
    start: noopAsync,
    stop: async () => undefined,
    restart: noopAsync,
    reloadConfig: noopAsync,
    healthCheck: async () => false,
    waitForReady: noopAsync,
    chat: noopAsync,
    chatCompletion: noopAsync,
    generateText: noopAsync,
    analyzeImage: noopAsync,
    getCapabilities: async () => ({
      ok: false,
      code: EDITION_NOT_SUPPORTED_CODE,
      message: EDITION_NOT_SUPPORTED_MESSAGE,
      text: false,
      vision: false,
      audio: false
    }),
    setConfigReloadSuspended: () => undefined,
    on: () => base,
    off: () => base,
    removeListener: () => base,
    listenerCount: () => 0,
    onStatusChange: () => () => undefined
  }

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) {
        return target[prop as string]
      }
      if (typeof prop === 'symbol' || prop === 'then') {
        return undefined
      }
      return noopAsync
    }
  }) as unknown as ILlamaIndexAIService
}
