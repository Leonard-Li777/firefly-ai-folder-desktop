/**
 * Universal Decision T4 — `UniversalDecisionRouter` 统一决策路由冻结门面
 *
 * 铁律：
 * - 所有业务场景（workflow_organize / taxonomy / clustering / search_rerank / monitor_auto_file 等）
 *   必须经由本门面调用决策模型，严禁散落直连 `DecisionRuntimePort`；
 * - 入口强校验 `task.fileId === task.fileCard.fileId` 与 `task.scenario === scenario`；
 * - 所有输出必须经过纯函数 `applyDecisionGuards` 唯一单调降级治理序并带 `__guardedBrand`。
 */

import {
  buildDecisionText,
  type CanonicalFileCard,
  type DecisionCardVersion
} from './canonical-file-card'
import {
  applyDecisionGuards,
  type DecisionGuardInput,
  type GuardedDecisionResult
} from './apply-decision-guards'
import { DecisionBatchExecutor, type DecisionBatchExecutorOptions } from './decision-batch-executor'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchEvalItem,
  type DecisionQuestion,
  type DecisionRuntimePort
} from './decision-runtime-port'
import type { DecisionTemplateLocale } from '@firefly/i18n-content/decision-card-templates'

export type UniversalDecisionScenario =
  | 'workflow_organize'
  | 'taxonomy_classification'
  | 'clustering_arbiter'
  | 'search_rerank'
  | 'monitor_auto_file'
  | 'cleanup_review'

export interface UniversalDecisionTask {
  taskId: string
  fileId: number
  scenario: UniversalDecisionScenario
  fileCard: CanonicalFileCard
  cardVersion?: DecisionCardVersion
  locale?: DecisionTemplateLocale
  questions: DecisionQuestion[]
  /** 可选后置治理上下文（先验、图平滑、CRC、未校准深度等） */
  guardOverrides?: Partial<
    Pick<
      DecisionGuardInput,
      | 'postPriorSelectedId'
      | 'smoothedSelectedId'
      | 'smoothedDistribution'
      | 'crcPass'
      | 'uncalibratedDepthReview'
    >
  >
}

export interface UniversalDecisionItemResult {
  taskId: string
  fileId: number
  scenario: UniversalDecisionScenario
  /** 逐题经 applyDecisionGuards 治理后的品牌化裁决结果 */
  guardedAnswers: Record<string, GuardedDecisionResult>
  tier: string
  degradedReason?: string
}

export interface UniversalDecisionRouterOptions extends Omit<
  DecisionBatchExecutorOptions,
  'signal'
> {
  port: DecisionRuntimePort
}

/**
 * 通用决策路由冻结门面（公共服务目录已登记）。
 * 封装 `CanonicalFileCard` 渲染 → `DecisionBatchExecutor` 48KB 动态批控 → `applyDecisionGuards` 单调治理。
 */
export class UniversalDecisionRouter {
  private readonly executor: DecisionBatchExecutor

  constructor(options: UniversalDecisionRouterOptions) {
    this.executor = new DecisionBatchExecutor(options.port, {
      maxBatchItems: options.maxBatchItems,
      maxSerializedBytes: options.maxSerializedBytes
    })
  }

  /**
   * 执行同场景批量决策任务：
   * - 入口强校验 `task.fileId === task.fileCard.fileId` 与 `task.scenario === scenario`；
   * - 严禁绕过 `applyDecisionGuards`。
   */
  public async evaluateBatch(
    scenario: UniversalDecisionScenario,
    tasks: readonly UniversalDecisionTask[],
    options?: { signal?: AbortSignal }
  ): Promise<UniversalDecisionItemResult[]> {
    if (tasks.length === 0) return []

    // 入口契约强校验（防跨文件张冠李戴与跨场景混用）
    for (const task of tasks) {
      if (task.fileId !== task.fileCard.fileId) {
        throw new Error(
          `UniversalDecisionRouter: fileId mismatch (task.fileId=${task.fileId} !== fileCard.fileId=${task.fileCard.fileId}, taskId=${task.taskId})`
        )
      }
      if (task.scenario !== scenario) {
        throw new Error(
          `UniversalDecisionRouter: scenario mismatch (task.scenario=${task.scenario} !== scenario=${scenario}, taskId=${task.taskId})`
        )
      }
    }

    const evalItems: DecisionBatchEvalItem[] = tasks.map(task => {
      const version: DecisionCardVersion =
        task.cardVersion ?? (task.fileCard.isV15CardReady ? 'v1.5' : 'v1.0')
      const stateText = buildDecisionText(task.fileCard, version, task.locale)
      return {
        itemId: task.taskId,
        state: stateText,
        questions: task.questions,
        language: task.locale
      }
    })

    const batchResults = await this.executor.execute(evalItems, { signal: options?.signal })

    return tasks.map(task => {
      const raw = batchResults[task.taskId]
      const guardedAnswers: Record<string, GuardedDecisionResult> = {}
      let itemDegradedReason: string | undefined

      if (!raw) {
        itemDegradedReason = 'missing_batch_result'
        for (const q of task.questions) {
          guardedAnswers[q.id] = applyDecisionGuards({
            baseRoute: 'review',
            baseProbability: 0,
            source: 'fallback',
            degradedReason: 'missing_batch_result',
            candidateTruncated: q.type === 'choice' ? q.candidateTruncated !== false : false
          })
        }
      } else {
        for (const q of task.questions) {
          const ans = raw.answers[q.id]
          if (!ans) {
            guardedAnswers[q.id] = applyDecisionGuards({
              baseRoute: 'review',
              baseProbability: 0,
              source: 'fallback',
              degradedReason: 'missing_question_answer',
              candidateTruncated: q.type === 'choice' ? q.candidateTruncated !== false : false
            })
            itemDegradedReason = itemDegradedReason ?? 'missing_question_answer'
            continue
          }
          const baseSelectedId =
            ans.type === 'choice'
              ? ans.choiceKey
              : ans.type === 'noul'
                ? (ans.noulProbability ?? 0) >= 0.5
                  ? 'true'
                  : 'false'
                : undefined
          const baseProb =
            ans.type === 'choice' && ans.choiceKey
              ? (ans.probabilities?.[ans.choiceKey] ?? ans.confidence)
              : ans.type === 'noul'
                ? (ans.noulProbability ?? ans.confidence)
                : ans.confidence

          const guarded = applyDecisionGuards({
            baseRoute: ans.route,
            baseSelectedId,
            baseProbability: baseProb,
            baseProbabilities: ans.probabilities,
            postPriorSelectedId: task.guardOverrides?.postPriorSelectedId,
            smoothedSelectedId: task.guardOverrides?.smoothedSelectedId,
            smoothedDistribution: task.guardOverrides?.smoothedDistribution,
            crcPass: task.guardOverrides?.crcPass,
            escapeSelected: ans.choiceKey === DECISION_ESCAPE_OPTION_KEY,
            stateTruncated: ans.stateTruncated === true,
            candidateTruncated:
              q.type === 'choice'
                ? q.candidateTruncated !== false || ans.candidateTruncated === true
                : false,
            uncalibratedDepthReview: task.guardOverrides?.uncalibratedDepthReview,
            source: ans.source ?? (raw.tier === 'tier2_cpu_onnx' ? 'model' : 'fallback'),
            degradedReason: ans.degradedReason
          })
          guardedAnswers[q.id] = guarded
          if (ans.degradedReason && !itemDegradedReason) {
            itemDegradedReason = ans.degradedReason
          }
        }
      }

      return {
        taskId: task.taskId,
        fileId: task.fileId,
        scenario: task.scenario,
        guardedAnswers,
        tier: raw?.tier ?? 'tier3_deterministic_fallback',
        ...(itemDegradedReason ? { degradedReason: itemDegradedReason } : {})
      }
    })
  }
}
