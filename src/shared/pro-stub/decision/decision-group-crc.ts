/**
 * Decision Group-CRC CE 存根（`@pro/decision/decision-group-crc`）
 *
 * 【存根对称性（D-07）】与 Pro 版保持完全相同的导出符号与类型签名；
 * 开源社区版不执行分层 Group-CRC 与 3 级冷启动分位标定，保守透传或降级复核。
 */

export const GROUP_CRC_MIN_SAMPLES = 50
export const GROUP_CRC_GLOBAL_KEY = '__global__'
export const DEFAULT_MULTI_SET_MARGIN_THRESHOLD = 0.15

export interface GroupConformalRiskConfig {
  alpha: number
  groupQuantiles: Record<string, number>
  multiHopQuantiles?: Record<string, number>
  calibrationVersion: string
  groupSampleCounts?: Record<string, number>
  globalFallbackQuantile?: number
  multiSetMarginThreshold?: number
}

export interface GroupCrcKeyParts {
  scenario: string
  mediaDomain: string
  depthBucket: string
  kBucket: string
}

export type GroupCrcFallbackLevel = 'exact' | 'scenario_media' | 'scenario' | 'global_conservative'

export interface ResolvedGroupCrcQuantile {
  requestedKey: string
  matchedKey: string
  fallbackLevel: GroupCrcFallbackLevel
  quantile: number
  sampleCount?: number
}

export interface GroupCrcEvaluationInput {
  config: GroupConformalRiskConfig
  keyParts: GroupCrcKeyParts
  baseProbabilities?: Record<string, number>
  baseSelectedId?: string
  selectedId?: string
  activeCalibrationVersion?: string
}

export type GroupCrcFailureReason =
  | 'calibration_version_mismatch'
  | 'missing_base_distribution'
  | 'selected_outside_prediction_set'
  | 'ambiguous_prediction_set_low_margin'

export interface GroupCrcEvaluationResult {
  crcPass: boolean
  predictionSet: readonly string[]
  conformalSetSize: number
  selectedInPredictionSet: boolean
  topMargin: number
  thresholdProbability: number
  resolvedQuantile: ResolvedGroupCrcQuantile
  calibrationVersionMatched: boolean
  reason?: GroupCrcFailureReason
}

export function formatGroupCrcKey(parts: GroupCrcKeyParts): string {
  return [parts.scenario, parts.mediaDomain, parts.depthBucket, parts.kBucket]
    .map(s => (s.trim().length > 0 ? s.trim() : 'unknown'))
    .join(':')
}

export function formatDepthBucket(depth: number): string {
  if (!Number.isFinite(depth) || depth <= 1) return 'd1'
  if (depth === 2) return 'd2'
  if (depth === 3) return 'd3'
  return 'd4plus'
}

export function formatKBucket(k: number): string {
  if (!Number.isFinite(k) || k <= 2) return 'k2'
  if (k <= 5) return 'k3_5'
  if (k <= 8) return 'k6_8'
  return 'k9_12'
}

export function resolveGroupCrcQuantile(
  config: GroupConformalRiskConfig,
  keyParts: GroupCrcKeyParts
): ResolvedGroupCrcQuantile {
  const safeAlpha = Number.isFinite(config.alpha) ? Math.min(1, Math.max(0, config.alpha)) : 0.05
  return {
    requestedKey: formatGroupCrcKey(keyParts),
    matchedKey: GROUP_CRC_GLOBAL_KEY,
    fallbackLevel: 'global_conservative',
    quantile: Math.min(1, Math.max(0, 1 - safeAlpha))
  }
}

export function evaluateGroupCrcCoverage(input: GroupCrcEvaluationInput): GroupCrcEvaluationResult {
  const resolvedQuantile = resolveGroupCrcQuantile(input.config, input.keyParts)
  const selected = input.selectedId ?? input.baseSelectedId
  return {
    crcPass: true,
    predictionSet: Object.freeze(selected ? [selected] : []),
    conformalSetSize: selected ? 1 : 0,
    selectedInPredictionSet: Boolean(selected),
    topMargin: 1,
    thresholdProbability: Math.max(0, 1 - resolvedQuantile.quantile),
    resolvedQuantile,
    calibrationVersionMatched: true
  }
}
