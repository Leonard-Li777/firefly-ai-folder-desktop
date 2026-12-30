/**
 * Universal Decision T4 — 纯函数 `applyDecisionGuards`（裁决 A1：唯一单调降级治理序）
 *
 * 铁律：
 * - 声明式 guard 元组 + 冻结 `const` 治理序 + 品牌化出口结果；
 * - 严格按 5 阶段单一管线执行，严禁 `baseRoute` 绕过后置降级治理序；
 * - 强制偏序单调性：`auto (0) <= review (1) <= abstain (2)`（仅允许降级，绝不允许升格）；
 * - `stateTruncated` / `candidateTruncated` 仅允许单调 `false -> true` 传播。
 */

import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionAnswerSource,
  type DecisionRouteAction
} from './decision-runtime-port'

export const DECISION_GUARD_STAGE_ORDER = Object.freeze([
  'omni_raw_calibrated',
  'prior_consistency',
  'graph_smoothing',
  'crc_coverage',
  'final_route_arbitration'
] as const)

export type DecisionGuardStageName = (typeof DECISION_GUARD_STAGE_ORDER)[number]

/** 路由偏序秩：auto(0) <= review(1) <= abstain(2) */
export const DECISION_ROUTE_RANK: Readonly<Record<DecisionRouteAction, number>> = Object.freeze({
  auto: 0,
  review: 1,
  abstain: 2
})

/** 单调降级合并器：绝不允许从高秩降回低秩（例如 abstain 不可回到 review/auto，review 不可回到 auto） */
export function demoteDecisionRoute(
  current: DecisionRouteAction,
  floor: DecisionRouteAction
): DecisionRouteAction {
  return DECISION_ROUTE_RANK[floor] > DECISION_ROUTE_RANK[current] ? floor : current
}

export interface DecisionGuardInput {
  baseRoute: DecisionRouteAction
  baseSelectedId?: string
  baseProbability: number
  baseProbabilities?: Record<string, number>
  /** 先验融合后的最高候选 ID（缺省表示未应用先验或与 baseSelectedId 一致） */
  postPriorSelectedId?: string
  /** 先验融合后的全候选概率分布（用于对称改判与有效分布溯源） */
  postPriorProbabilities?: Record<string, number>
  /** 图平滑后的最高候选 ID */
  smoothedSelectedId?: string
  /** 图平滑后的分布（仅在改写 selectedId 时透出） */
  smoothedDistribution?: Record<string, number>
  /** CRC 覆盖校验结果（缺省为 true） */
  crcPass?: boolean
  /** T14b：CRC 预测集大小（供可观测审计与多集低 margin 诊断） */
  conformalSetSize?: number
  /** T14b：CRC 校验失败原因（仅在 `crcPass === false` 时记录） */
  crcReason?: string
  /** 显式逃生标志（或 selectedId === DECISION_ESCAPE_OPTION_KEY） */
  escapeSelected?: boolean
  /** 仅允许单调 false -> true */
  stateTruncated?: boolean
  /** 仅允许单调 false -> true */
  candidateTruncated?: boolean
  /** 未校准深度目录强转 review 标志 */
  uncalibratedDepthReview?: boolean
  source?: DecisionAnswerSource
  degradedReason?: string
}

export interface GuardedDecisionResult {
  readonly __guardedBrand: 'applyDecisionGuards'
  readonly appliedStages: readonly DecisionGuardStageName[]
  readonly route: DecisionRouteAction
  readonly selectedId?: string
  readonly baseSelectedId?: string
  readonly baseProbability: number
  readonly probabilities: Record<string, number>
  readonly postPriorProbabilities?: Record<string, number>
  readonly smoothedDistribution?: Record<string, number>
  readonly priorFlipped: boolean
  readonly smoothingFlipped: boolean
  readonly stateTruncated: boolean
  readonly candidateTruncated: boolean
  readonly conformalSetSize?: number
  readonly source: DecisionAnswerSource
  readonly degradedReason?: string
  readonly guardReasons: readonly string[]
  /** 是否允许写入 LRU 缓存与原型广播 */
  readonly allowCacheAndBroadcast: boolean
  /** 是否允许自动 CAS 写回 */
  readonly allowAutoWriteback: boolean
}

interface GuardContext {
  route: DecisionRouteAction
  selectedId?: string
  baseSelectedId?: string
  baseProbability: number
  probabilities: Record<string, number>
  postPriorProbabilities?: Record<string, number>
  smoothedDistribution?: Record<string, number>
  priorFlipped: boolean
  smoothingFlipped: boolean
  stateTruncated: boolean
  candidateTruncated: boolean
  conformalSetSize?: number
  source: DecisionAnswerSource
  degradedReason?: string
  guardReasons: string[]
}

type GuardStageFn = (ctx: GuardContext, input: DecisionGuardInput) => void

/** 声明式冻结 5 阶段治理序元组（编译期与运行期双重锁定顺序不可颠倒） */
const FROZEN_DECISION_GUARDS: ReadonlyArray<readonly [DecisionGuardStageName, GuardStageFn]> =
  Object.freeze([
    [
      'omni_raw_calibrated',
      (ctx, input) => {
        ctx.route = input.baseRoute
        ctx.selectedId = input.baseSelectedId
        ctx.baseSelectedId = input.baseSelectedId
        ctx.baseProbability = Number.isFinite(input.baseProbability) ? input.baseProbability : 0
        ctx.probabilities = input.baseProbabilities ? { ...input.baseProbabilities } : {}
        ctx.stateTruncated = Boolean(input.stateTruncated)
        ctx.candidateTruncated = Boolean(input.candidateTruncated)
        ctx.source = input.source ?? 'model'
        ctx.degradedReason = input.degradedReason
      }
    ],
    [
      'prior_consistency',
      (ctx, input) => {
        if (input.postPriorProbabilities) {
          ctx.postPriorProbabilities = { ...input.postPriorProbabilities }
        }
        if (
          input.postPriorSelectedId !== undefined &&
          input.postPriorSelectedId !== ctx.baseSelectedId
        ) {
          ctx.priorFlipped = true
          ctx.selectedId = input.postPriorSelectedId
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('prior_flipped_review')
        }
        // 关键护栏：未翻盘时沿用当前 route，绝不提前 return 绕过后置治理序！
      }
    ],
    [
      'graph_smoothing',
      (ctx, input) => {
        if (input.smoothedSelectedId !== undefined && input.smoothedSelectedId !== ctx.selectedId) {
          ctx.smoothingFlipped = true
          ctx.selectedId = input.smoothedSelectedId
          if (input.smoothedDistribution) {
            ctx.smoothedDistribution = { ...input.smoothedDistribution }
          }
          // 保留 baseProbability，翻盘强转 review
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('graph_smoothing_flipped_review')
        }
      }
    ],
    [
      'crc_coverage',
      (ctx, input) => {
        if (input.conformalSetSize !== undefined) {
          ctx.conformalSetSize = input.conformalSetSize
        }
        if (input.crcPass === false) {
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('crc_coverage_failed')
          if (input.crcReason) {
            ctx.guardReasons.push(`crc:${input.crcReason}`)
          }
        }
      }
    ],
    [
      'final_route_arbitration',
      (ctx, input) => {
        // 逃生键 abstain 优先级最高（rank 2）
        const isEscape =
          input.escapeSelected === true || ctx.selectedId === DECISION_ESCAPE_OPTION_KEY
        if (isEscape) {
          ctx.route = demoteDecisionRoute(ctx.route, 'abstain')
          ctx.guardReasons.push('escape_option_abstain')
        }

        // 截断 / 未校准深度强转 review（受单调偏序保护：若已是 abstain 则保持 abstain）
        if (ctx.stateTruncated) {
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('state_truncated_review')
        }
        if (ctx.candidateTruncated) {
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('candidate_truncated_review')
        }
        if (input.uncalibratedDepthReview) {
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push('uncalibrated_depth_review')
        }
        if (ctx.degradedReason) {
          ctx.route = demoteDecisionRoute(ctx.route, 'review')
          ctx.guardReasons.push(`degraded:${ctx.degradedReason}`)
        }
      }
    ]
  ])

/**
 * 唯一单调降级治理纯函数（T4 裁决 A1）：
 * 返回带 `__guardedBrand` 品牌的不可变裁决对象。
 */
export function applyDecisionGuards(input: DecisionGuardInput): GuardedDecisionResult {
  const ctx: GuardContext = {
    route: input.baseRoute,
    baseProbability: 0,
    probabilities: {},
    priorFlipped: false,
    smoothingFlipped: false,
    stateTruncated: Boolean(input.stateTruncated),
    candidateTruncated: Boolean(input.candidateTruncated),
    source: input.source ?? 'model',
    degradedReason: input.degradedReason,
    guardReasons: []
  }

  for (const [, fn] of FROZEN_DECISION_GUARDS) {
    fn(ctx, input)
  }

  const allowCacheAndBroadcast =
    !ctx.stateTruncated &&
    !ctx.candidateTruncated &&
    ctx.source === 'model' &&
    ctx.degradedReason === undefined &&
    (ctx.route === 'auto' || ctx.route === 'abstain')

  const allowAutoWriteback =
    ctx.route === 'auto' &&
    !ctx.stateTruncated &&
    !ctx.candidateTruncated &&
    ctx.source === 'model' &&
    ctx.degradedReason === undefined

  return Object.freeze({
    __guardedBrand: 'applyDecisionGuards' as const,
    appliedStages: DECISION_GUARD_STAGE_ORDER,
    route: ctx.route,
    selectedId: ctx.selectedId,
    baseSelectedId: ctx.baseSelectedId,
    baseProbability: ctx.baseProbability,
    probabilities: ctx.probabilities,
    ...(ctx.postPriorProbabilities ? { postPriorProbabilities: ctx.postPriorProbabilities } : {}),
    ...(ctx.smoothedDistribution ? { smoothedDistribution: ctx.smoothedDistribution } : {}),
    priorFlipped: ctx.priorFlipped,
    smoothingFlipped: ctx.smoothingFlipped,
    stateTruncated: ctx.stateTruncated,
    candidateTruncated: ctx.candidateTruncated,
    ...(ctx.conformalSetSize !== undefined ? { conformalSetSize: ctx.conformalSetSize } : {}),
    source: ctx.source,
    ...(ctx.degradedReason !== undefined ? { degradedReason: ctx.degradedReason } : {}),
    guardReasons: Object.freeze([...ctx.guardReasons]),
    allowCacheAndBroadcast,
    allowAutoWriteback
  })
}
