// @oss-thin-shell: Ticket 04 pre-split Omni Pocket-CPU HTTP transport helper extracted from llm-gateway-service.ts
/**
 * apps/desktop/src/electron/runtime-services/llm/llm-gateway-omni-cpu.ts
 *
 * LlmGatewayService 的 Omni Pocket-CPU HTTP 传输与会话生命周期辅助模块
 * （由 llm-gateway-service.ts 拆分而来，保持原运行时行为与契约）
 */
import { logger, LogCategory } from '@firefly/shared'
import type { OmniService } from '../system/omni-service'
import { resourceArbiter } from '../resource-arbiter'

export interface OmniCpuGatewayCallbacks {
  getOmniService: () => OmniService
  getOmniBaseUrl: () => string
  onPreheatSucceeded: () => void
  onPreheatFailed: (errorMessage: string) => void
  onDrained: () => void
  onCpuConnectionLost: () => void
  onCpuCrashed500: () => void
  onCpuChatReady: () => void
  createError: (code: any, message: string, retryable?: boolean) => Error
  isGatewayError: (err: unknown) => boolean
}

export interface OmniTokenizeResult {
  tokens: number[][]
  counts: number[]
}

/**
 * 预热 Pocket-CPU 会话（最多 3 次瞬态网络重试，间隔 500ms）
 * @pitfall: 必须走 omniService.omniFetch 统一单令牌出口，严禁读磁盘 run/omni.token 或裸 fetch 绕过同源 Bearer 注入
 */
export async function preheatOmniCpuSession(
  callbacks: OmniCpuGatewayCallbacks,
  wait: boolean
): Promise<void> {
  const omniService = callbacks.getOmniService()
  const baseUrl = callbacks.getOmniBaseUrl()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }

  try {
    let lastErr: any = null
    let res: Response | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await omniService.omniFetch(`${baseUrl}/v1/engines/cpu/session`, {
          kind: 'long',
          method: 'POST',
          headers,
          body: JSON.stringify({ wait, reset_crash_count: true })
        })
        if (res) break
      } catch (fetchErr: any) {
        lastErr = fetchErr
        logger.warn(
          LogCategory.AI_SERVICE,
          `[LlmGateway] 预热网络请求异常 (尝试 ${attempt + 1}/3): ${fetchErr?.message}`
        )
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, 500))
        }
      }
    }

    if (!res) {
      throw lastErr || new Error('网络连接异常')
    }

    if (res.ok) {
      callbacks.onPreheatSucceeded()
      logger.info(LogCategory.AI_SERVICE, '[LlmGateway] 轻量CPU引擎预热成功，状态已就绪')
    } else {
      const errorText = await res.text().catch(() => '')
      const msg = `HTTP ${res.status}${errorText ? `: ${errorText}` : ''}`
      callbacks.onPreheatFailed(msg)
      logger.error(LogCategory.AI_SERVICE, `[LlmGateway] 预热请求返回错误: ${msg}`)
    }
  } catch (err: any) {
    const msg = err?.message || '网络连接异常'
    callbacks.onPreheatFailed(msg)
    logger.warn(LogCategory.AI_SERVICE, `[LlmGateway] 预热请求异常: ${msg}`)
  }
}

/**
 * 排空并销毁 Pocket-CPU 会话
 */
export async function drainOmniCpuSession(
  callbacks: OmniCpuGatewayCallbacks,
  waitDrainMs: number
): Promise<void> {
  const omniService = callbacks.getOmniService()
  const baseUrl = callbacks.getOmniBaseUrl()
  try {
    await omniService.omniFetch(`${baseUrl}/v1/engines/cpu/session?wait_drain_ms=${waitDrainMs}`, {
      kind: 'call',
      method: 'DELETE'
    })
    callbacks.onDrained()
  } catch {}
}

/**
 * 调用 Omni /v1/tokenize 统一分词计数端点
 */
export async function tokenizeViaOmni(
  callbacks: OmniCpuGatewayCallbacks,
  texts: string[]
): Promise<OmniTokenizeResult> {
  const omniService = callbacks.getOmniService()
  const baseUrl = callbacks.getOmniBaseUrl()
  const res = await omniService.omniFetch(`${baseUrl}/v1/tokenize`, {
    kind: 'call',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ texts })
  })

  if (!res.ok) {
    throw callbacks.createError(
      'UPSTREAM_5XX',
      `分词请求失败 (status=${res.status}): ${await res.text()}`
    )
  }

  return (await res.json()) as OmniTokenizeResult
}

/**
 * 经由 resourceArbiter 准入后向 Omni Pocket-CPU 发起 /v1/chat/completions 推理
 */
export async function postOmniCpuChatCompletion(
  callbacks: OmniCpuGatewayCallbacks,
  reqBody: Record<string, unknown>,
  signal?: AbortSignal
): Promise<any> {
  const omniService = callbacks.getOmniService()
  const baseUrl = callbacks.getOmniBaseUrl()
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  }
  const token = omniService.getOmniToken()
  if (token) {
    headers['X-Omni-Token'] = token
  }

  const combinedController = new AbortController()
  const onExternalAbort = () => combinedController.abort(signal?.reason ?? 'aborted')
  if (signal?.aborted) combinedController.abort(signal.reason ?? 'aborted')
  signal?.addEventListener('abort', onExternalAbort, { once: true })

  const admission = await resourceArbiter.admit({
    callerId: 'llm_gateway_pocket_cpu',
    priority: 'P1',
    targets: ['omni_ort'],
    targetModes: { omni_ort: 'cpu_ram' },
    targetDemands: { omni_ort: { ramMb: 380, vramMb: 0 } },
    executionProvider: 'cpu',
    cancelable: true,
    onPreempt: (reason: unknown) => combinedController.abort(reason)
  })
  if (!admission.admitted) {
    signal?.removeEventListener('abort', onExternalAbort)
    throw callbacks.createError(
      'BUSY',
      `Pocket CPU 资源准入受限 (${admission.reason ?? 'RESOURCE_BUSY'})`
    )
  }
  const lease = admission.lease

  let res: Response
  try {
    // @pitfall: 必须走 omniService.omniFetch 统一单令牌出口（自动合并 Authorization: Bearer 与既有 X-Omni-Token）
    res = await omniService.omniFetch(`${baseUrl}/v1/chat/completions`, {
      kind: 'long',
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal: combinedController.signal
    })
  } catch (err: any) {
    if (signal?.aborted || combinedController.signal.aborted) {
      if (callbacks.isGatewayError(signal?.reason)) {
        throw signal?.reason
      }
      throw callbacks.createError('CANCELLED', '请求已被取消')
    }
    callbacks.onCpuConnectionLost()
    throw callbacks.createError('ENGINE_CRASHED', `连接 Pocket CPU 失败: ${err.message}`)
  } finally {
    signal?.removeEventListener('abort', onExternalAbort)
    await lease?.release()
  }

  if (!res.ok) {
    if (res.status === 429) {
      throw callbacks.createError('BUSY', 'Pocket CPU 当前繁忙 (429)')
    }
    if (res.status === 500) {
      callbacks.onCpuCrashed500()
      throw callbacks.createError('ENGINE_CRASHED', 'Pocket CPU 发生故障 (500)')
    }
    if (res.status >= 500) {
      throw callbacks.createError('UPSTREAM_5XX', `上游服务错误: status=${res.status}`)
    }
    throw callbacks.createError('UPSTREAM_4XX', `请求参数不合法: status=${res.status}`)
  }

  const data = await res.json()
  callbacks.onCpuChatReady()
  return data
}
