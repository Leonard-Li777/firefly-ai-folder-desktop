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
export const CHANNEL_B_DEFAULT_TIMEOUT_MS = 25_000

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
  const language = options?.language || 'zh-CN'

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
      // 默认接入全局 LlamaIndexAI 服务（若未就绪返回 ENGINE_UNAVAILABLE）
      const { globalLlamaIndexService } = await import('../../main/state')
      if (
        !globalLlamaIndexService ||
        typeof (globalLlamaIndexService as any).generateText !== 'function'
      ) {
        return {
          success: false,
          errorCode: 'ENGINE_UNAVAILABLE'
        }
      }
      rawOutput = await (globalLlamaIndexService as any).generateText(prompt, {
        maxTokens: CHANNEL_B_MAX_TOKENS,
        signal: abortController.signal
      })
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
    if (!validation.success) {
      return {
        success: false,
        errorCode: 'VALIDATION_FAILED',
        validation
      }
    }

    const pack: DirectoryPolicyRulePack = {}
    if (!validation.fields.namingPattern.isEmpty) {
      pack.namingPattern = validation.fields.namingPattern.value
    }
    if (!validation.fields.namingTemplate.isEmpty) {
      pack.namingTemplate = validation.fields.namingTemplate.value
    }
    if (!validation.fields.analysisStrategy.isEmpty) {
      pack.analysisStrategy = validation.fields.analysisStrategy.value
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
