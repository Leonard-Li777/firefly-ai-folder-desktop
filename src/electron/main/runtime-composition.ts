/**
 * 主进程版本感知运行时装配根（SSOT）
 *
 * 统一根据 EditionPolicy 计算当前版本应启用与跳过的后台子系统，
 * 实现 construct-or-skip 门禁，杜绝零副作用模块的隐式装配。
 */

import { getEditionPolicy, type EditionPolicy } from '../../shared/edition'
import type { ILlamaIndexAIService } from '@firefly/types'
import { DisabledGenerativeAdapter, type GenerativeRuntimePort } from './generative'

declare const __FIREFLY_EDITION__: 'full' | 'search_free' | undefined

export interface RuntimeComposition {
  readonly edition: EditionPolicy['edition']
  readonly policy: EditionPolicy
  readonly enabledSubsystems: {
    readonly moduleHibernation: boolean
    readonly idleBackfill: boolean
    readonly cloudAccountAndLicense: boolean
    readonly pluginCenter: boolean
    readonly avEnhance: boolean
    readonly subtitleBilingual: boolean
    readonly externalApi: boolean
    readonly ttsVoice: boolean
    readonly generativeRuntime: boolean
  }
  readonly skippedSubsystems: readonly string[]
}

let cachedRuntimeComposition: RuntimeComposition | null = null
let cachedGenerativePort: GenerativeRuntimePort | null = null
let cachedGenerativeEdition: EditionPolicy['edition'] | null = null

export interface GenerativePortBindOptions {
  bindService?: (service: ILlamaIndexAIService) => void
  policy?: EditionPolicy
}

/**
 * 异步解析生成式运行时端口（编译期 DCE + 运行时能力双门禁）。
 *
 * 严禁将编译期 `__FIREFLY_EDITION__ !== 'search_free'` 守卫替换为纯运行时分支，
 * 否则 Rollup 无法在 `search_free` 产物中静态剔除 `full-generative-adapter` 与 `LlamaIndexAIService` 闭包。
 */
export async function resolveGenerativeRuntimePort(
  options: GenerativePortBindOptions = {}
): Promise<GenerativeRuntimePort> {
  const policy = options.policy ?? getEditionPolicy()
  if (cachedGenerativePort && cachedGenerativeEdition === policy.edition) {
    return cachedGenerativePort
  }

  let port: GenerativeRuntimePort
  if (typeof __FIREFLY_EDITION__ === 'undefined' || __FIREFLY_EDITION__ !== 'search_free') {
    if (policy.hasCapability('ai_generative_llm')) {
      const { FullGenerativeAdapter } = await import('./generative/full-generative-adapter')
      port = new FullGenerativeAdapter({ bindService: options.bindService })
    } else {
      port = new DisabledGenerativeAdapter()
    }
  } else {
    port = new DisabledGenerativeAdapter()
  }

  cachedGenerativePort = port
  cachedGenerativeEdition = policy.edition
  return port
}

/**
 * 同步获取已装配的生成式运行时端口；若尚未装配或当前版本禁用则返回 `DisabledGenerativeAdapter`。
 */
export function getGenerativeRuntimePort(): GenerativeRuntimePort {
  const policy = getEditionPolicy()
  if (cachedGenerativePort && cachedGenerativeEdition === policy.edition) {
    return cachedGenerativePort
  }
  return new DisabledGenerativeAdapter()
}

/**
 * 异步确保底层 `ILlamaIndexAIService` 单例已创建（仅在 `full` 模式下生效；`search_free` 恒返回 `null`）。
 */
export async function ensureGenerativeServiceInstance(
  bindService?: (service: ILlamaIndexAIService) => void
): Promise<ILlamaIndexAIService | null> {
  const policy = getEditionPolicy()
  if (typeof __FIREFLY_EDITION__ === 'undefined' || __FIREFLY_EDITION__ !== 'search_free') {
    if (!policy.hasCapability('ai_generative_llm')) {
      return null
    }
    const { ensureFullGenerativeServiceInstance } =
      await import('./generative/full-generative-adapter')
    return ensureFullGenerativeServiceInstance(bindService)
  }
  return null
}

/**
 * 仅用于单元测试重置缓存的生成式运行时端口。
 */
export function resetGenerativeRuntimePortForTests(): void {
  cachedGenerativePort = null
  cachedGenerativeEdition = null
}

export function composeRuntime(policy: EditionPolicy = getEditionPolicy()): RuntimeComposition {
  const enabledSubsystems = {
    moduleHibernation: policy.hasCapability('module_hibernation'),
    idleBackfill: policy.hasCapability('idle_backfill'),
    cloudAccountAndLicense: policy.hasCapability('account_cloud_sync'),
    pluginCenter: policy.hasCapability('plugin_center'),
    avEnhance: policy.hasCapability('av_enhance'),
    subtitleBilingual: policy.hasCapability('subtitle_bilingual'),
    externalApi: policy.hasCapability('external_api'),
    ttsVoice: policy.hasCapability('tts_voice'),
    generativeRuntime: policy.hasCapability('ai_generative_llm')
  }
  const skippedSubsystems = Object.entries(enabledSubsystems)
    .filter(([, enabled]) => !enabled)
    .map(([name]) => name)

  const composition: RuntimeComposition = Object.freeze({
    edition: policy.edition,
    policy,
    enabledSubsystems: Object.freeze(enabledSubsystems),
    skippedSubsystems: Object.freeze(skippedSubsystems)
  })
  cachedRuntimeComposition = composition
  return composition
}

export function getRuntimeComposition(): RuntimeComposition {
  const currentPolicy = getEditionPolicy()
  if (cachedRuntimeComposition && cachedRuntimeComposition.edition === currentPolicy.edition) {
    return cachedRuntimeComposition
  }
  return composeRuntime(currentPolicy)
}
