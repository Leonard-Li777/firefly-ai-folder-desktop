import { describe, expect, it, vi } from 'vitest'
import {
  DECISION_ESCAPE_OPTION_KEY,
  quantizeOptionPriorLogit,
  sortDecisionOptionsImmutable,
  validateDecisionBatchResponse,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../decision-runtime-port'
import {
  CachingDecisionRuntimePort,
  DecisionLruCache,
  buildDecisionLruCacheKey,
  computeDecisionRequestFingerprint,
  isDecisionResultCacheable
} from '../decision-lru-cache'
import { DecisionRuntimeSingleton } from '../decision-runtime-singleton'

describe('T3: LRU 稳定语义指纹、不可变副本排序、optionPriorLogits 定点量化与校准桶权威校验', () => {
  it('用例 4：candidates = [B, A] 与 [A, B] 哈希 100% 一致且调用方原数组未被原地修改；不同 targetText 零碰撞', () => {
    const optionsBA = [
      { key: DECISION_ESCAPE_OPTION_KEY, description: '无匹配' },
      { key: 'folder_b', description: '目录B' },
      { key: 'folder_a', description: '目录A' }
    ]
    const optionsAB = [
      { key: 'folder_a', description: '目录A' },
      { key: 'folder_b', description: '目录B' },
      { key: DECISION_ESCAPE_OPTION_KEY, description: '无匹配' }
    ]

    const sorted = sortDecisionOptionsImmutable(optionsBA)
    expect(sorted.map(o => o.key)).toEqual(['folder_a', 'folder_b', DECISION_ESCAPE_OPTION_KEY])
    // 严禁原地 mutate 入参
    expect(optionsBA.map(o => o.key)).toEqual([DECISION_ESCAPE_OPTION_KEY, 'folder_b', 'folder_a'])

    const fp1 = computeDecisionRequestFingerprint({
      sanitizedState: 'file: report.pdf',
      questions: [
        {
          id: 'q1',
          type: 'choice',
          instructions: 'classify',
          options: optionsBA,
          candidateTruncated: false
        }
      ],
      language: 'zh'
    })
    const fp2 = computeDecisionRequestFingerprint({
      sanitizedState: 'file: report.pdf',
      questions: [
        {
          id: 'q1',
          type: 'choice',
          instructions: 'classify',
          options: optionsAB,
          candidateTruncated: false
        }
      ],
      language: 'zh'
    })
    expect(fp1).toBe(fp2)
    expect(optionsBA.map(o => o.key)).toEqual([DECISION_ESCAPE_OPTION_KEY, 'folder_b', 'folder_a'])

    // 同一 query 对不同 targetText 的 Noul 指纹严格不同
    const noul1 = computeDecisionRequestFingerprint({
      sanitizedState: 'anchor: doc1',
      questions: [
        { id: 'n1', type: 'noul', instructions: 'same cluster?', targetText: 'target_alpha' }
      ],
      language: 'zh'
    })
    const noul2 = computeDecisionRequestFingerprint({
      sanitizedState: 'anchor: doc1',
      questions: [
        { id: 'n1', type: 'noul', instructions: 'same cluster?', targetText: 'target_beta' }
      ],
      language: 'zh'
    })
    expect(noul1).not.toBe(noul2)
  })

  it('optionPriorLogits 定点量化：-0.0 与 0.0、0.2500000000001 与 0.25 生成完全一致的哈希指纹', () => {
    expect(Object.is(quantizeOptionPriorLogit(-0.0), 0)).toBe(true)
    expect(quantizeOptionPriorLogit(0.2500000000001)).toBe(0.25)
    expect(quantizeOptionPriorLogit(1.9, 0.8)).toBe(0.8)

    const fpNegZero = computeDecisionRequestFingerprint({
      sanitizedState: 'file: invoice.pdf',
      questions: [
        {
          id: 'q1',
          type: 'choice',
          instructions: 'pick',
          optionPriorLogits: { b: 0.2500000000001, a: -0.0 }
        }
      ],
      language: 'en'
    })
    const fpPosZero = computeDecisionRequestFingerprint({
      sanitizedState: 'file: invoice.pdf',
      questions: [
        {
          id: 'q1',
          type: 'choice',
          instructions: 'pick',
          optionPriorLogits: { a: 0.0, b: 0.25 }
        }
      ],
      language: 'en'
    })
    expect(fpNegZero).toBe(fpPosZero)

    // 8 字段缓存键不含 sidecarSeq
    const key = buildDecisionLruCacheKey(fpPosZero, {
      workspaceId: 42,
      i18nContentHash: 'i18n-v1',
      taxonomyVersion: 'tax-1',
      templateVersion: 'tpl-1',
      modelAssetHash: 'mod-1',
      calibrationHash: 'cal-1',
      calibrationsSha256: 'sha-1'
    })
    expect(key.split('|')).toHaveLength(8)
    expect(key).toBe(`42|i18n-v1|${fpPosZero}|tax-1|tpl-1|mod-1|cal-1|sha-1`)
  })

  it('用例 2（TS 侧）：保留 Omni 权威 route (0.74 < 0.7858 => review)，单题异常与 CONTEXT_LIMIT_EXCEEDED 短路零连坐', () => {
    const questions: DecisionQuestion[] = [
      {
        id: 'c_auth',
        type: 'choice',
        instructions: 'pick',
        candidateTruncated: false,
        options: [
          { key: 'finance', description: '财务' },
          { key: DECISION_ESCAPE_OPTION_KEY, description: '无匹配' }
        ]
      },
      { id: 'n_ctx', type: 'noul', instructions: 'same?', targetText: 'huge' },
      {
        id: 'c_bad_sum',
        type: 'choice',
        instructions: 'pick',
        candidateTruncated: false,
        options: [{ key: 'a', description: 'A' }]
      },
      { id: 'n_missing', type: 'noul', instructions: 'missing?' },
      { id: 'n_ok1', type: 'noul', instructions: 'ok1?', targetText: 't1' },
      { id: 'n_ok2', type: 'noul', instructions: 'ok2?', targetText: 't2' }
    ]

    const { result, valid, isolatedQuestionIds } = validateDecisionBatchResponse(questions, {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        c_auth: {
          questionId: 'c_auth',
          type: 'choice',
          choiceKey: 'finance',
          probabilities: { finance: 0.74, [DECISION_ESCAPE_OPTION_KEY]: 0.26 },
          confidence: 0.74,
          route: 'review' // 桶 accept_threshold = 0.7858，严禁被旧版 0.7 覆写为 auto
        },
        n_ctx: {
          questionId: 'n_ctx',
          type: 'noul',
          degradedReason: 'CONTEXT_LIMIT_EXCEEDED',
          probabilities: {},
          confidence: 0,
          route: 'review'
        },
        c_bad_sum: {
          questionId: 'c_bad_sum',
          type: 'choice',
          choiceKey: 'a',
          probabilities: { a: 0.5 }, // sum != 1，仅隔离该题
          confidence: 0.5,
          route: 'review'
        },
        n_ok1: {
          questionId: 'n_ok1',
          type: 'noul',
          noulProbability: 0.91,
          probabilities: { true: 0.91, false: 0.09 },
          confidence: 0.91,
          route: 'auto'
        },
        n_ok2: {
          questionId: 'n_ok2',
          type: 'noul',
          noulProbability: 0.08,
          probabilities: { true: 0.08, false: 0.92 },
          confidence: 0.92,
          route: 'abstain'
        },
        unknown_extra: {
          questionId: 'unknown_extra',
          type: 'noul',
          noulProbability: 0.9,
          probabilities: { true: 0.9, false: 0.1 },
          confidence: 0.9,
          route: 'auto'
        }
      }
    })

    expect(valid).toBe(false)
    expect(result.tier).toBe('tier2_cpu_onnx')
    expect(result.answers.c_auth.route).toBe('review')
    expect(result.answers.c_auth.source).toBe('model')
    expect(result.answers.n_ctx.degradedReason).toBe('context_limit_single_question')
    expect(result.answers.n_ctx.route).toBe('review')
    expect(result.answers.c_bad_sum.degradedReason).toBe('schema_invalid')
    expect(result.answers.n_missing.degradedReason).toBe('schema_invalid')
    expect(result.answers.n_ok1.route).toBe('auto')
    expect(result.answers.n_ok2.route).toBe('abstain')
    expect(isolatedQuestionIds).toEqual(['c_bad_sum', 'n_missing'])
  })

  it('source === model 缓存门禁与 CachingDecisionRuntimePort.batchEvaluateItems 单 Item 粒度命中', async () => {
    const baseAnswer = {
      questionId: 'q1',
      type: 'noul' as const,
      noulProbability: 0.95,
      probabilities: { true: 0.95, false: 0.05 },
      confidence: 0.95,
      route: 'auto' as const,
      source: 'model' as const
    }

    expect(
      isDecisionResultCacheable({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: { q1: baseAnswer }
      })
    ).toBe(true)
    expect(
      isDecisionResultCacheable({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: { q1: { ...baseAnswer, source: 'fallback' } }
      })
    ).toBe(false)
    expect(
      isDecisionResultCacheable({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: { q1: { ...baseAnswer, source: 'prototype_broadcast' } }
      })
    ).toBe(false)
    expect(
      isDecisionResultCacheable({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: { q1: { ...baseAnswer, degradedReason: 'context_limit_single_question' } }
      })
    ).toBe(false)
    expect(
      isDecisionResultCacheable({
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: { q1: { ...baseAnswer, stateTruncated: true } }
      })
    ).toBe(false)

    const batchItemsSpy = vi.fn(async (items: readonly any[]) => {
      const out: Record<string, DecisionBatchResult> = {}
      for (const it of items) {
        out[it.itemId] = { tier: 'tier2_cpu_onnx', degradeChain: [], answers: { q1: baseAnswer } }
      }
      return out
    })
    const inner: DecisionRuntimePort = {
      batchEvaluate: vi.fn(),
      batchEvaluateItems: batchItemsSpy
    }
    const port = new CachingDecisionRuntimePort({
      inner,
      cache: new DecisionLruCache(64),
      getVersions: () => ({
        workspaceId: 1,
        i18nContentHash: 'h1',
        taxonomyVersion: 't1',
        templateVersion: 'v1',
        modelAssetHash: 'm1',
        calibrationHash: 'c1',
        calibrationsSha256: 's1'
      })
    })

    const itemA = {
      itemId: 'item-a',
      state: 'doc A',
      questions: [{ id: 'q1', type: 'noul' as const, instructions: 'ok?' }]
    }
    const itemB = {
      itemId: 'item-b',
      state: 'doc B',
      questions: [{ id: 'q1', type: 'noul' as const, instructions: 'ok?' }]
    }

    await port.batchEvaluateItems([itemA])
    expect(batchItemsSpy).toHaveBeenCalledTimes(1)
    expect(batchItemsSpy.mock.calls[0][0]).toHaveLength(1)

    // 第二次请求 [itemA, itemB] 时仅未命中的 itemB 下发到 inner
    await port.batchEvaluateItems([itemA, itemB])
    expect(batchItemsSpy).toHaveBeenCalledTimes(2)
    expect(batchItemsSpy.mock.calls[1][0].map((x: any) => x.itemId)).toEqual(['item-b'])
  })

  it('DecisionRuntimeSingleton.getManifest() 正确暴露 manifest 快照', () => {
    const singleton = new DecisionRuntimeSingleton({
      baseUrl: 'http://127.0.0.1:38200',
      getManifest: () => ({
        noulLogitMarginAvailable: true,
        scorer_architecture: 'siamese_dual_tower_v1',
        maxCtxTokens: 512
      })
    })
    const snap = singleton.getManifest()
    expect(snap?.noulLogitMarginAvailable).toBe(true)
    expect(snap?.scorer_architecture).toBe('siamese_dual_tower_v1')
  })

  it('DecisionRuntimeSingleton.setManifest() 同步 V2.0 manifest 快照、版本指纹并在清空时恢复 fail-closed', () => {
    const singleton = new DecisionRuntimeSingleton({
      baseUrl: 'http://127.0.0.1:38200'
    })
    expect(singleton.getManifest()).toBeUndefined()

    singleton.setManifest({
      scorerArchitecture: 'listwise_schema',
      scorer_architecture: 'listwise_schema',
      maxSeqLen: 384,
      supportsSharedOptionEmbs: false,
      reviewAdoptionGatePassed: true,
      templateVersion: 'v2.0.0',
      modelAssetHash: 'sha256-v20-model',
      calibrationHash: 'sha256-v20-cal',
      calibrationsSha256: 'sha256-v20-cals'
    })

    const snap = singleton.getManifest()
    expect(snap?.scorerArchitecture).toBe('listwise_schema')
    expect(snap?.maxSeqLen).toBe(384)
    expect(snap?.reviewAdoptionGatePassed).toBe(true)
    expect(snap?.supportsSharedOptionEmbs).toBe(false)

    const versions = singleton.getVersions()
    expect(versions.templateVersion).toBe('v2.0.0')
    expect(versions.modelAssetHash).toBe('sha256-v20-model')
    expect(versions.calibrationHash).toBe('sha256-v20-cal')
    expect(versions.calibrationsSha256).toBe('sha256-v20-cals')

    singleton.setManifest(undefined)
    expect(singleton.getManifest()).toBeUndefined()
  })
})
