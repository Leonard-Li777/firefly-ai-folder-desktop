/**
 * EmbeddingGemma MRL 维度契约
 * 依据 docs/developer/architecture/vector-semantic-text-unified-scheme.md §3.4：
 * gemma_unified 只允许 256/512/768 三个合法槽位；1024 不是合法槽位，
 * 引擎在 HAC/检索侧会回退到配置维度，desktop 侧同样禁止从档位字符串嗅探出 1024。
 */

import { logger, LogCategory } from '@firefly/shared'

/** gemma_unified 合法 MRL 维度白名单 */
export const GEMMA_MRL_DIMS = [256, 512, 768] as const

/** gemma_unified 合法 MRL 维度 */
export type GemmaMrlDim = (typeof GEMMA_MRL_DIMS)[number]

/** 判断给定数值是否为合法 MRL 维度槽位 */
export function isGemmaMrlDim(dim: unknown): dim is GemmaMrlDim {
  return dim === 256 || dim === 512 || dim === 768
}

/**
 * 将配置的 EMBEDDING_MRL_DIMENSION 归一化为合法槽位：
 * 256/768 原样返回，其余取值（含 512 与历史遗留的 1024）一律回退 512。
 */
export function normalizeGemmaMrlDim(dim: number | null | undefined): GemmaMrlDim {
  return dim === 256 || dim === 768 ? dim : 512
}

/**
 * 解析 gemma_unified 档位下实际使用的向量维度：
 * - 调用方档位字符串显式带 256/768 时尊重之；1024 等非法维度字符串一律忽略；
 * - 其余情况以配置的 MRL 维度为准，非法配置回退 512。
 * 返回值恒为合法槽位，杜绝 1024 从档位字符串流入下游。
 */
export function resolveGemmaDim(
  aiProfile: string | null | undefined,
  configuredMrlDim: number | null | undefined
): GemmaMrlDim {
  if (aiProfile?.includes('256')) return 256
  if (aiProfile?.includes('768')) return 768
  return normalizeGemmaMrlDim(configuredMrlDim)
}

/** W5.1 / T11: 冷启动文本塔尚未就绪时的模型指纹哨兵（禁止写入 pan_cluster_snapshots） */
export const PENDING_EMBEDDING_MODEL_FINGERPRINT = 'pending' as const

/** W5.1 / T11: 向量档位 / 维度 / 模型指纹三元组单一事实源 */
export interface EmbeddingProfileTriple {
  embeddingProfile: 'classic_light' | 'gemma_unified'
  embeddingDim: number
  embeddingModelFingerprint: string
}

/** 判断模型指纹是否处于 `'pending'` 未就绪哨兵态 */
export function isPendingEmbeddingFingerprint(fp: string | null | undefined): boolean {
  const normalized = (fp ?? '').trim().toLowerCase()
  return !normalized || normalized === PENDING_EMBEDDING_MODEL_FINGERPRINT
}

export interface ResolveEffectiveEmbeddingOptions {
  /** 可选传入当前活跃 Omni 文本塔摘要/serving epoch */
  activeTextTowerFingerprint?: string | null
  /** 文本塔是否已就绪；冷启动未就绪时返回 'pending' 哨兵并回退 app_config 读取 profile/dim */
  isTextTowerReady?: boolean
  /** 可选显式配置读取器（默认从传入 config 对象取值） */
  config?: {
    getValue?: <T = unknown>(key: string) => T | undefined
  } | null
}

/**
 * W5.1 / T11: 统一解析 `(embeddingProfile, embeddingDim, embeddingModelFingerprint)` 三元组：
 * 1. profile/dim 解析：优先 explicit app_config（gemma 仅允许 256/512/768，classic_light 固定 384）；
 * 2. fingerprint 解析：若活跃 Omni 文本塔已就绪且提供摘要/epoch，则返回稳定指纹；
 *    冷启动未就绪时返回 `'pending'` 哨兵（严禁在此状态下写入 `pan_cluster_snapshots`）。
 */
export function resolveEffectiveEmbeddingProfileAndDim(
  options?: ResolveEffectiveEmbeddingOptions
): EmbeddingProfileTriple {
  let configuredProfile = 'classic_light'
  let configuredDim: number | undefined

  try {
    const cfg = options?.config
    if (cfg && typeof cfg.getValue === 'function') {
      const p = cfg.getValue<string>('AI_EMBEDDING_PROFILE')
      if (typeof p === 'string' && p.trim()) configuredProfile = p.trim()
      const d = cfg.getValue<number>('EMBEDDING_MRL_DIMENSION')
      if (typeof d === 'number' && Number.isFinite(d)) configuredDim = d
    }
  } catch (err) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[embedding-dim] 读取配置 AI_EMBEDDING_PROFILE / EMBEDDING_MRL_DIMENSION 失败，回退 classic_light/384: ${err instanceof Error ? err.message : String(err)}`
    )
  }

  const isGemma = configuredProfile.toLowerCase().includes('gemma')
  const embeddingProfile: 'classic_light' | 'gemma_unified' = isGemma
    ? 'gemma_unified'
    : 'classic_light'
  const embeddingDim = isGemma ? normalizeGemmaMrlDim(configuredDim ?? 512) : 384

  const towerFp = (options?.activeTextTowerFingerprint ?? '').trim()
  const ready = options?.isTextTowerReady
  if (ready === true && towerFp && towerFp.toLowerCase() !== PENDING_EMBEDDING_MODEL_FINGERPRINT) {
    return { embeddingProfile, embeddingDim, embeddingModelFingerprint: towerFp }
  }
  if (
    ready === undefined &&
    towerFp &&
    towerFp.toLowerCase() !== PENDING_EMBEDDING_MODEL_FINGERPRINT
  ) {
    return { embeddingProfile, embeddingDim, embeddingModelFingerprint: towerFp }
  }
  return {
    embeddingProfile,
    embeddingDim,
    embeddingModelFingerprint: PENDING_EMBEDDING_MODEL_FINGERPRINT
  }
}
