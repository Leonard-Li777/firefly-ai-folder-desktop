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
  ENGINE_SLOT_BUSY_OR_TIMEOUT,
  isFastLaneBusySkipResult,
  sanitizeUntrustedText,
  type DecisionBatchEvalItem,
  type DecisionBatchResult,
  type DecisionDegradeEntry,
  type DecisionEvaluateOptions,
  type DecisionQuestion,
  type DecisionRuntimePort,
  type DecisionRuntimeTier
} from './decision-runtime-port'
import {
  runBranchBeamSearch,
  type BranchBeamSearchInput,
  type BranchBeamSearchResult
} from '@pro/decision/decision-branch-beam-search'
import {
  applyThreeSourceGraphSmoothing,
  solveSuperNodeUnits,
  type SuperNodeAndGraphSmoothingOptions
} from '@pro/decision/decision-super-node-and-graph-smoothing'
import {
  evaluateGroupCrcCoverage,
  formatDepthBucket,
  formatKBucket,
  type GroupConformalRiskConfig,
  type GroupCrcKeyParts
} from '@pro/decision/decision-group-crc'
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
      | 'conformalSetSize'
      | 'crcReason'
      | 'uncalibratedDepthReview'
    >
  >
  /** T14b：可选 Group-Conditional CRC 标定上下文（严禁以在线确认改写 baseProbabilities） */
  crcContext?: {
    config: GroupConformalRiskConfig
    keyParts?: Partial<GroupCrcKeyParts>
    depth?: number
    activeCalibrationVersion?: string
  }
}

export interface UniversalDecisionItemResult {
  taskId: string
  fileId: number
  scenario: UniversalDecisionScenario
  /** 逐题经 applyDecisionGuards 治理后的品牌化裁决结果 */
  guardedAnswers: Record<string, GuardedDecisionResult>
  tier: DecisionRuntimeTier
  degradeChain?: DecisionDegradeEntry[]
  degradedReason?: string
  /** 是否因 T0b 交互快车道忙/超时（ENGINE_SLOT_BUSY_OR_TIMEOUT）瞬退 */
  isFastLaneBusySkip?: boolean
}

export interface UniversalQueryAnchorTask {
  taskId: string
  scenario: 'search_rerank'
  queryText: string
  questions: DecisionQuestion[]
  locale?: DecisionTemplateLocale
}

export interface UniversalQueryAnchorResult {
  taskId: string
  scenario: 'search_rerank'
  rawResult?: DecisionBatchResult
  guardedAnswers: Record<string, GuardedDecisionResult>
  tier: DecisionRuntimeTier
  degradeChain: DecisionDegradeEntry[]
  degradedReason?: string
  isFastLaneBusySkip: boolean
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
  private readonly port: DecisionRuntimePort

  constructor(options: UniversalDecisionRouterOptions) {
    this.port = options.port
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
    options?: DecisionEvaluateOptions & {
      superNodeAndSmoothing?: SuperNodeAndGraphSmoothingOptions
    }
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

    const batchResults = await this.executor.execute(evalItems, {
      signal: options?.signal,
      priority: options?.priority,
      timeoutMs: options?.timeoutMs
    })

    const initialResults: UniversalDecisionItemResult[] = tasks.map(task => {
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
          const postChoiceSelectedId =
            ans.type === 'choice'
              ? ans.choiceKey
              : ans.type === 'noul'
                ? (ans.noulProbability ?? 0) >= 0.5
                  ? 'true'
                  : 'false'
                : undefined
          const hasDualBase =
            ans.type === 'choice' && ans.baseSelectedId !== undefined && ans.baseRoute !== undefined
          const baseSelectedId = hasDualBase ? ans.baseSelectedId : postChoiceSelectedId
          const baseRoute = hasDualBase ? ans.baseRoute! : ans.route
          const postPriorSelectedId =
            task.guardOverrides?.postPriorSelectedId ?? (hasDualBase ? ans.choiceKey : undefined)
          const baseProb =
            hasDualBase && ans.baseProbability !== undefined
              ? ans.baseProbability
              : ans.type === 'choice' && ans.choiceKey
                ? (ans.probabilities?.[ans.choiceKey] ?? ans.confidence)
                : ans.type === 'noul'
                  ? (ans.noulProbability ?? ans.confidence)
                  : ans.confidence

          let resolvedCrcPass = task.guardOverrides?.crcPass
          let resolvedConformalSetSize = task.guardOverrides?.conformalSetSize
          let resolvedCrcReason = task.guardOverrides?.crcReason

          const hasOptionPriors =
            q.type === 'choice' &&
            q.optionPriorLogits !== undefined &&
            Object.keys(q.optionPriorLogits).length > 0
          // T14b 铁律：带先验的 Choice 题严禁回退至先验后 `ans.probabilities`，缺失时交由 CRC 返回 missing_base_distribution 降级 review
          const crcBaseProbs = hasOptionPriors
            ? ans.baseProbabilities
            : (ans.baseProbabilities ?? ans.probabilities)
          if (resolvedCrcPass === undefined && task.crcContext) {
            const kCount =
              q.type === 'choice'
                ? (q.options?.length ?? Object.keys(crcBaseProbs ?? ans.probabilities ?? {}).length)
                : Object.keys(crcBaseProbs ?? ans.probabilities ?? {}).length
            const crcEval = evaluateGroupCrcCoverage({
              config: task.crcContext.config,
              keyParts: {
                scenario: task.crcContext.keyParts?.scenario ?? task.scenario,
                mediaDomain:
                  task.crcContext.keyParts?.mediaDomain ?? task.fileCard.fileGroup ?? 'general',
                depthBucket:
                  task.crcContext.keyParts?.depthBucket ??
                  formatDepthBucket(task.crcContext.depth ?? 1),
                kBucket: task.crcContext.keyParts?.kBucket ?? formatKBucket(kCount)
              },
              baseProbabilities: crcBaseProbs,
              baseSelectedId,
              selectedId: postPriorSelectedId ?? baseSelectedId,
              activeCalibrationVersion: task.crcContext.activeCalibrationVersion
            })
            resolvedCrcPass = crcEval.crcPass
            resolvedConformalSetSize = crcEval.conformalSetSize
            resolvedCrcReason = crcEval.reason
          }

          const guarded = applyDecisionGuards({
            baseRoute,
            baseSelectedId,
            baseProbability: baseProb,
            baseProbabilities: crcBaseProbs,
            postPriorSelectedId,
            smoothedSelectedId: task.guardOverrides?.smoothedSelectedId,
            smoothedDistribution: task.guardOverrides?.smoothedDistribution,
            crcPass: resolvedCrcPass,
            conformalSetSize: resolvedConformalSetSize,
            crcReason: resolvedCrcReason,
            escapeSelected: (postPriorSelectedId ?? baseSelectedId) === DECISION_ESCAPE_OPTION_KEY,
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

      const isFastLaneBusySkip = raw ? isFastLaneBusySkipResult(raw) : false
      if (isFastLaneBusySkip) {
        itemDegradedReason = ENGINE_SLOT_BUSY_OR_TIMEOUT
      } else if (!itemDegradedReason && raw && raw.tier === 'tier3_deterministic_fallback') {
        const primary = raw.degradeChain[0]
        itemDegradedReason = primary?.subReason ?? primary?.reason
      }

      return {
        taskId: task.taskId,
        fileId: task.fileId,
        scenario: task.scenario,
        guardedAnswers,
        tier: raw?.tier ?? 'tier3_deterministic_fallback',
        ...(raw?.degradeChain ? { degradeChain: raw.degradeChain } : {}),
        ...(itemDegradedReason ? { degradedReason: itemDegradedReason } : {}),
        ...(isFastLaneBusySkip ? { isFastLaneBusySkip: true } : {})
      }
    })

    if (!options?.superNodeAndSmoothing) {
      return initialResults
    }

    const { results: unitSolved, unitDescriptors } = solveSuperNodeUnits(
      tasks,
      initialResults,
      options.superNodeAndSmoothing
    )
    return applyThreeSourceGraphSmoothing(
      tasks,
      unitSolved,
      options.superNodeAndSmoothing,
      unitDescriptors
    )
  }

  /**
   * 搜索灰区精排单查询锚点评估（T10 / T0b）：
   * - 严禁绕过 UniversalDecisionRouter 直连底层端口；
   * - 左塔为清洗后的用户查询词 `queryText`，右塔为 `M` 个 `Noul.targetText`（单次 `[1+M]` ORT Run）；
   * - 默认走 `priority: 'interactive'` 快车道，并在 `ENGINE_SLOT_BUSY_OR_TIMEOUT` 时标记 `isFastLaneBusySkip: true`。
   */
  public async evaluateQueryAnchor(
    task: UniversalQueryAnchorTask,
    options?: DecisionEvaluateOptions
  ): Promise<UniversalQueryAnchorResult> {
    if (task.scenario !== 'search_rerank') {
      throw new Error(
        `UniversalDecisionRouter.evaluateQueryAnchor: unsupported scenario=${String(task.scenario)}`
      )
    }
    const safeQuery = sanitizeUntrustedText(task.queryText)
    const evalItem: DecisionBatchEvalItem = {
      itemId: task.taskId,
      state: safeQuery,
      questions: task.questions,
      language: task.locale
    }
    const batchResults = await this.executor.execute([evalItem], {
      ...options,
      priority: options?.priority ?? 'interactive'
    })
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
          ans.type === 'noul'
            ? (ans.noulProbability ?? 0) >= 0.5
              ? 'true'
              : 'false'
            : ans.choiceKey
        const baseProb =
          ans.type === 'noul' ? (ans.noulProbability ?? ans.confidence) : ans.confidence
        guardedAnswers[q.id] = applyDecisionGuards({
          baseRoute: ans.route,
          baseSelectedId,
          baseProbability: baseProb,
          baseProbabilities: ans.probabilities,
          stateTruncated: ans.stateTruncated === true,
          candidateTruncated:
            q.type === 'choice'
              ? q.candidateTruncated !== false || ans.candidateTruncated === true
              : false,
          source: ans.source ?? (raw.tier === 'tier2_cpu_onnx' ? 'model' : 'fallback'),
          degradedReason: ans.degradedReason
        })
        if (ans.degradedReason && !itemDegradedReason) {
          itemDegradedReason = ans.degradedReason
        }
      }
    }

    const isFastLaneBusySkip = raw ? isFastLaneBusySkipResult(raw) : false
    if (isFastLaneBusySkip) {
      itemDegradedReason = ENGINE_SLOT_BUSY_OR_TIMEOUT
    } else if (!itemDegradedReason && raw && raw.tier === 'tier3_deterministic_fallback') {
      const primary = raw.degradeChain[0]
      itemDegradedReason = primary?.subReason ?? primary?.reason
    }

    return {
      taskId: task.taskId,
      scenario: task.scenario,
      rawResult: raw,
      guardedAnswers,
      tier: raw?.tier ?? 'tier3_deterministic_fallback',
      degradeChain: raw?.degradeChain ?? [],
      ...(itemDegradedReason ? { degradedReason: itemDegradedReason } : {}),
      isFastLaneBusySkip
    }
  }

  /**
   * 大目录树（`M > 11`）分分支多跳束搜索统一入口（T15）：
   * - 经由 `UniversalDecisionRouter` 门面调用 `@pro/decision/decision-branch-beam-search` 的 `runBranchBeamSearch`；
   * - CE 构建下自动路由至 `pro-stub` 保守降级存根。
   */
  public async evaluateBranchBeamSearch(
    input: Omit<BranchBeamSearchInput, 'port'>
  ): Promise<BranchBeamSearchResult> {
    return runBranchBeamSearch({
      ...input,
      port: this.port
    })
  }
}
