/**
 * 通道 B：当前引擎直出三合一目录规则包生成器 (ADR-0086)
 *
 * 契约：
 * - 受 LocalInferenceLease（文件分析队列 > 通道 B）二方互斥仲裁；
 * - 强制 maxTokens <= 512 保证单机最坏耗时有界；
 * - 不可硬取消时保锁至 finally 单次释放；
 * - 模型输出强制走 parseAndValidateDirectoryPolicyPack 同源校验器，
 *   非法时返回 { success: false, errorCode: 'VALIDATION_FAILED', validation } 且 pack 恒 undefined。
 */

import type { DirectoryPolicyGenerateResponse, DirectoryPolicyRulePack } from '@firefly/types'
import {
  LogCategory,
  buildDirectoryPolicyExternalPrompt,
  logger,
  parseAndValidateDirectoryPolicyPack
} from '@firefly/shared'
import { directoryProfileAggregator } from './directory-profile-aggregator'
import { localInferenceLease, type LocalInferenceLease } from './local-inference-lease'

export const CHANNEL_B_MAX_TOKENS = 512
export const CHANNEL_B_DEFAULT_TIMEOUT_MS = 60_000

/**
 * 通道 B 结构化输出 JSON Schema 硬约束：
 * 在推理采样层强制要求三字段必填非空，并将 analysisStrategy 硬限制在 <= 200 字符，保护后续文件分析上下文预算。
 */
export const DIRECTORY_POLICY_PACK_JSON_SCHEMA = {
  type: 'object',
  properties: {
    namingPattern: { type: 'string', minLength: 1, maxLength: 120 },
    namingTemplate: { type: 'string', minLength: 1, maxLength: 160 },
    analysisStrategy: { type: 'string', minLength: 1, maxLength: 200 }
  },
  required: ['namingPattern', 'namingTemplate', 'analysisStrategy'],
  additionalProperties: false
} as const

export interface ChannelBGenerateOptions {
  lease?: LocalInferenceLease
  timeoutMs?: number
  language?: string
  hardCancelable?: boolean
  /** 注入底层推理调用函数（便于真实引擎与单测解耦） */
  invokeModel?: (params: {
    prompt: string
    maxTokens: number
    signal: AbortSignal
  }) => Promise<string>
}

export async function generateDirectoryPolicyPack(
  dirPath: string,
  signalId: string,
  options?: ChannelBGenerateOptions
): Promise<DirectoryPolicyGenerateResponse> {
  const lease = options?.lease ?? localInferenceLease
  const timeoutMs = options?.timeoutMs ?? CHANNEL_B_DEFAULT_TIMEOUT_MS
  let language = options?.language
  if (!language) {
    try {
      const { ConfigOrchestrator } = await import('../../config/config-orchestrator')
      language = ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
    } catch {
      language = 'zh-CN'
    }
  }

  const acquired = lease.tryAcquireForChannelB(signalId, {
    hardCancelable: options?.hardCancelable ?? false
  })
  if (!acquired.acquired) {
    return {
      success: false,
      errorCode: acquired.errorCode
    }
  }

  const { abortController, isPreemptedByQueue, release } = acquired
  let timedOut = false
  const timeoutTimer = setTimeout(() => {
    timedOut = true
    if (!abortController.signal.aborted) {
      abortController.abort(new Error('GENERATION_TIMEOUT'))
    }
  }, timeoutMs)
  if (typeof timeoutTimer.unref === 'function') {
    timeoutTimer.unref()
  }

  try {
    const profileRes = await directoryProfileAggregator.getDirectoryProfileView(
      dirPath,
      `policy-gen-${signalId}`
    )
    if (!profileRes.view) {
      return {
        success: false,
        errorCode: 'GENERATION_FAILED'
      }
    }

    const prompt = await buildDirectoryPolicyExternalPrompt({ profile: profileRes.view }, language)

    let rawOutput: string
    if (options?.invokeModel) {
      rawOutput = await options.invokeModel({
        prompt,
        maxTokens: CHANNEL_B_MAX_TOKENS,
        signal: abortController.signal
      })
    } else {
      // 1. 检测是否处于不支持生成式引擎的标准模式（simple）
      try {
        const { ConfigOrchestrator } = await import('../../config/config-orchestrator')
        const analysisMode = ConfigOrchestrator.getInstance().getValue<string>('ANALYSIS_MODE')
        if (analysisMode === 'simple') {
          return {
            success: false,
            errorCode: 'MODE_NOT_SUPPORTED'
          }
        }
      } catch {
        // 配置读取失败不阻断后续引擎实例检测
      }

      // 2. 检测全局生成式引擎是否已初始化并就绪
      const { globalLlamaIndexService } = await import('../../main/state')
      if (!globalLlamaIndexService) {
        return {
          success: false,
          errorCode: 'ENGINE_UNAVAILABLE'
        }
      }
      if (
        typeof (globalLlamaIndexService as any).isInitialized === 'function' &&
        !(globalLlamaIndexService as any).isInitialized()
      ) {
        return {
          success: false,
          errorCode: 'ENGINE_UNAVAILABLE'
        }
      }

      // 3. 通过 LlamaIndexAIAdapter.inference 调用当前生效的生成式引擎（限 maxTokens <= 512 + JSON Schema 硬约束）
      const { LlamaIndexAIAdapter } = await import('../../adapters/llama-index-ai-adapter')
      const adapter = new LlamaIndexAIAdapter(globalLlamaIndexService)
      const inferRes = await adapter.inference({
        prompt,
        maxTokens: CHANNEL_B_MAX_TOKENS,
        response_format: { type: 'json_object' },
        json_schema: DIRECTORY_POLICY_PACK_JSON_SCHEMA,
        signal: abortController.signal,
        skipJsonParse: true
      })

      if (!inferRes.success || inferRes.response === undefined || inferRes.response === null) {
        logger.warn(
          LogCategory.DIRECTORY_CONTEXT,
          `[Channel B] 引擎推理返回失败: ${inferRes.error || 'unknown'}`
        )
        return {
          success: false,
          errorCode: 'GENERATION_FAILED'
        }
      }

      rawOutput =
        typeof inferRes.response === 'string'
          ? inferRes.response
          : JSON.stringify(inferRes.response)
    }

    if (isPreemptedByQueue()) {
      return { success: false, errorCode: 'ENGINE_BUSY' }
    }
    if (timedOut) {
      return { success: false, errorCode: 'GENERATION_TIMEOUT' }
    }
    if (abortController.signal.aborted) {
      return { success: false, errorCode: 'GENERATION_ABORTED' }
    }

    const validation = parseAndValidateDirectoryPolicyPack(rawOutput)
    if (validation.parseError) {
      return {
        success: false,
        errorCode: 'VALIDATION_FAILED',
        validation
      }
    }

    const pack: DirectoryPolicyRulePack = {}
    if (validation.fields.namingPattern.valid && !validation.fields.namingPattern.isEmpty) {
      pack.namingPattern = validation.fields.namingPattern.value
    }
    if (validation.fields.namingTemplate.valid && !validation.fields.namingTemplate.isEmpty) {
      pack.namingTemplate = validation.fields.namingTemplate.value
    }
    if (validation.fields.analysisStrategy.valid && !validation.fields.analysisStrategy.isEmpty) {
      pack.analysisStrategy = validation.fields.analysisStrategy.value
    }

    // 仅当全部字段均未通过校验（0 个有效字段）时返回 VALIDATION_FAILED；部分字段有效时放行已通过字段
    if (!pack.namingPattern && !pack.namingTemplate && !pack.analysisStrategy) {
      return {
        success: false,
        errorCode: 'VALIDATION_FAILED',
        validation
      }
    }

    return {
      success: true,
      pack,
      validation
    }
  } catch (err) {
    if (isPreemptedByQueue()) {
      return { success: false, errorCode: 'ENGINE_BUSY' }
    }
    if (timedOut) {
      return { success: false, errorCode: 'GENERATION_TIMEOUT' }
    }
    if (abortController.signal.aborted) {
      return { success: false, errorCode: 'GENERATION_ABORTED' }
    }
    logger.warn(LogCategory.DIRECTORY_CONTEXT, `[Channel B] 生成目录规则包失败: ${dirPath}`, err)
    return {
      success: false,
      errorCode: 'GENERATION_FAILED'
    }
  } finally {
    clearTimeout(timeoutTimer)
    // 严格在推理彻底结束后于 finally 单次释放租约
    release()
  }
}

export function cancelDirectoryPolicyGeneration(
  signalId: string,
  lease: LocalInferenceLease = localInferenceLease
): { cancelled: boolean; deferred?: boolean } {
  return lease.cancelChannelB(signalId)
}
