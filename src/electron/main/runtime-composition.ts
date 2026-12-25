/**
 * 主进程版本感知运行时装配根（SSOT）
 *
 * 统一根据 EditionPolicy 计算当前版本应启用与跳过的后台子系统，
 * 实现 construct-or-skip 门禁，杜绝零副作用模块的隐式装配。
 */

import { getEditionPolicy, type EditionPolicy } from '../../shared/edition'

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
