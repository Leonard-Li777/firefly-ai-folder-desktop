/**
 * 本体-聚类融合共享背景池向量去偏 CE 存根（`@pro/decision/ontology-vector-debias`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版透传原始余弦相似度。
 */

export const DEBIASED_COMPETITION_MIN_SIM = 0.28
export const DEBIASED_COMPETITION_HIGH_CONF = 0.52
export const DEBIASED_COMPETITION_MARGIN = 0.06

function denseCosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

export function computeMeanVector(_vectors: readonly (readonly number[])[]): number[] | null {
  return null
}

export function meanCenterVector(vec: readonly number[], _mean: readonly number[]): number[] {
  return [...vec]
}

export function computeMeanCenteredCosine(
  a: readonly number[],
  b: readonly number[],
  _backgroundMean?: readonly number[] | null
): number {
  return denseCosine(a, b)
}

export function deBiasVectorsWithBackgroundPool(
  vectorsByKey: ReadonlyMap<string, number[]>,
  _extraPool: readonly (readonly number[])[] = []
): { mean: number[] | null; debiasedMap: Map<string, number[]> } {
  const debiasedMap = new Map<string, number[]>()
  for (const [key, vec] of vectorsByKey.entries()) {
    debiasedMap.set(key, [...vec])
  }
  return { mean: null, debiasedMap }
}
