import { describe, expect, it, vi } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import {
  DECISION_GUARD_STAGE_ORDER,
  DECISION_ROUTE_RANK,
  applyDecisionGuards
} from '../apply-decision-guards'
import {
  DECISION_BATCH_MAX_SERIALIZED_BYTES,
  DecisionBatchExecutor,
  applyPrototypeBroadcast,
  trimDecisionItemStructured,
  truncateStringByUtf8Bytes
} from '../decision-batch-executor'
import { UniversalDecisionRouter } from '../universal-decision-router'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchEvalItem,
  type DecisionBatchResult,
  type DecisionRouteAction,
  type DecisionRuntimePort
} from '../decision-runtime-port'
import type { CanonicalFileCard } from '../canonical-file-card'

function makeSampleCard(fileId: number): CanonicalFileCard {
  return {
    fileId,
    rawName: `report_${fileId}.pdf`,
    ext: '.pdf',
    fileGroup: 'document',
    fileCategory: 'document',
    parentDir: 'Finance',
    tags: ['财报'],
    ancestorTagNames: [],
    tagCodes: ['t_fin'],
    codePaths: [],
    canonicalTextHash: 'hash-ok',
    canonicalTextHashIsNull: false,
    isV15CardReady: true
  }
}

describe('T4: DecisionBatchExecutor, applyDecisionGuards & UniversalDecisionRouter', () => {
  it('用例 16（UTF-8 48KB 多语种/emoji 边界）：按 UTF-8 真实字节预裁剪零半截码点，单题超限直接返回 CONTEXT_LIMIT_EXCEEDED 占位零死循环', async () => {
    // 1) 验证 emoji + CJK 按 UTF-8 字节截断零半截 UTF-16 代理对
    const emojiStr = '财务报表📊🚀合同归档🎉'.repeat(20)
    const cut = truncateStringByUtf8Bytes(emojiStr, 31)
    expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(31)
    // 不应存在孤立高/低代理码元
    expect(/[\uD800-\uDFFF]/.test(cut.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false)

    // 2) 结构化预裁剪保 carrierHeader/fileId/unitId，裁 summary/尾部标签/exemplars
    const bigStructured: DecisionBatchEvalItem = {
      itemId: 'item-big-struct',
      state: {
        carrierHeader: 'DOC|pdf',
        fileId: 101,
        unitId: 5,
        summary: '中文摘要📊'.repeat(3500), // > 48KB UTF-8
        tags: ['核心1', '核心2', '低权3', '低权4', '低权5'],
        exemplars: ['样本A'.repeat(200)]
      },
      questions: [
        {
          id: 'q1',
          type: 'choice',
          instructions: 'classify',
          candidateTruncated: false,
          options: [
            { key: 'fin', description: '财务' },
            { key: DECISION_ESCAPE_OPTION_KEY, description: '无匹配' }
          ]
        }
      ]
    }
    const trimmed = trimDecisionItemStructured(bigStructured, DECISION_BATCH_MAX_SERIALIZED_BYTES)
    expect(trimmed.stateTruncated).toBe(true)
    expect(trimmed.utf8Bytes).toBeLessThanOrEqual(DECISION_BATCH_MAX_SERIALIZED_BYTES)
    const st = trimmed.item.state as Record<string, unknown>
    expect(st.carrierHeader).toBe('DOC|pdf')
    expect(st.fileId).toBe(101)
    expect(st.unitId).toBe(5)

    // 3) 单题即使预裁剪后仍超限（例如塞入超长不可裁字段），直接返回 CONTEXT_LIMIT_EXCEEDED 且零调用 port
    const impossibleItem: DecisionBatchEvalItem = {
      itemId: 'item-impossible',
      state: { carrierHeader: '不可裁超长头' },
      questions: Array.from({ length: 400 }, (_, i) => ({
        id: `q_${i}`,
        type: 'noul' as const,
        instructions: '校验长度🚀'.repeat(20),
        targetText: '目标文本📊'.repeat(20)
      }))
    }
    const spy = vi.fn()
    const port: DecisionRuntimePort = { batchEvaluate: spy, batchEvaluateItems: spy }
    const executor = new DecisionBatchExecutor(port)
    const res = await executor.execute([impossibleItem])
    expect(spy).not.toHaveBeenCalled()
    expect(res['item-impossible'].tier).toBe('tier3_deterministic_fallback')
    expect(res['item-impossible'].answers['q_0'].degradedReason).toBe('CONTEXT_LIMIT_EXCEEDED')
    expect(res['item-impossible'].answers['q_0'].route).toBe('review')
    expect(res['item-impossible'].answers['q_0'].stateTruncated).toBe(true)
  })

  it('用例 17（治理序交叉回归）+ 冻结顺序断言 + 随机组合偏序单调性 auto <= review <= abstain', () => {
    expect(DECISION_GUARD_STAGE_ORDER).toEqual([
      'omni_raw_calibrated',
      'prior_consistency',
      'graph_smoothing',
      'crc_coverage',
      'final_route_arbitration'
    ])
    expect(Object.isFrozen(DECISION_GUARD_STAGE_ORDER)).toBe(true)

    // 用例 17：postPriorSelectedId === baseSelectedId 且 baseRoute === 'auto'，但 stateTruncated === true => 强转 review
    const crossReg = applyDecisionGuards({
      baseRoute: 'auto',
      baseSelectedId: 'folder_fin',
      baseProbability: 0.96,
      baseProbabilities: { folder_fin: 0.96, [DECISION_ESCAPE_OPTION_KEY]: 0.04 },
      postPriorSelectedId: 'folder_fin',
      stateTruncated: true,
      candidateTruncated: false,
      source: 'model'
    })
    expect(crossReg.__guardedBrand).toBe('applyDecisionGuards')
    expect(crossReg.route).toBe('review')
    expect(crossReg.allowCacheAndBroadcast).toBe(false)
    expect(crossReg.allowAutoWriteback).toBe(false)

    // 图平滑改写 selectedId：输出 smoothedDistribution、保留 baseProbability、强转 review
    const smoothReg = applyDecisionGuards({
      baseRoute: 'auto',
      baseSelectedId: 'f1',
      baseProbability: 0.88,
      baseProbabilities: { f1: 0.88, f2: 0.12 },
      smoothedSelectedId: 'f2',
      smoothedDistribution: { f1: 0.45, f2: 0.55 },
      source: 'model'
    })
    expect(smoothReg.selectedId).toBe('f2')
    expect(smoothReg.baseProbability).toBe(0.88)
    expect(smoothReg.smoothedDistribution).toEqual({ f1: 0.45, f2: 0.55 })
    expect(smoothReg.route).toBe('review')

    // 确定性伪随机组合属性测试（256 组全覆盖）：输出秩恒 >= 输入 baseRoute 秩（绝不升格）
    const routes: DecisionRouteAction[] = ['auto', 'review', 'abstain']
    for (let mask = 0; mask < 128; mask++) {
      for (const baseRoute of routes) {
        const priorFlipped = Boolean(mask & 1)
        const stateTruncated = Boolean(mask & 2)
        const candidateTruncated = Boolean(mask & 4)
        const escapeSelected = Boolean(mask & 8)
        const smoothed = Boolean(mask & 16)
        const crcPass = !Boolean(mask & 32)
        const uncalibratedDepthReview = Boolean(mask & 64)

        const guarded = applyDecisionGuards({
          baseRoute,
          baseSelectedId: 'opt_a',
          baseProbability: 0.9,
          postPriorSelectedId: priorFlipped ? 'opt_b' : 'opt_a',
          smoothedSelectedId: smoothed ? 'opt_c' : undefined,
          crcPass,
          escapeSelected,
          stateTruncated,
          candidateTruncated,
          uncalibratedDepthReview,
          source: 'model'
        })
        // 偏序单调性：rank(output) >= rank(baseRoute)
        expect(DECISION_ROUTE_RANK[guarded.route]).toBeGreaterThanOrEqual(
          DECISION_ROUTE_RANK[baseRoute]
        )
        if (escapeSelected) {
          expect(guarded.route).toBe('abstain')
        }
        if (stateTruncated || candidateTruncated) {
          expect(guarded.route).not.toBe('auto')
          expect(guarded.allowCacheAndBroadcast).toBe(false)
          expect(guarded.allowAutoWriteback).toBe(false)
        }
      }
    }
  })

  it('Stage 2 原型广播门禁与代表失效级联失效；UniversalDecisionRouter 入口强校验', async () => {
    const repOk: DecisionBatchResult = {
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: {
        q1: {
          questionId: 'q1',
          type: 'choice',
          choiceKey: 'fin',
          probabilities: { fin: 0.95, [DECISION_ESCAPE_OPTION_KEY]: 0.05 },
          confidence: 0.95,
          route: 'auto',
          source: 'model',
          candidateTruncated: false
        }
      }
    }
    const { broadcasted, skippedPeerIds } = applyPrototypeBroadcast({
      representativeResult: repOk,
      representativeCandidateKeys: ['fin', DECISION_ESCAPE_OPTION_KEY],
      peers: [
        {
          itemId: 'peer-ok',
          candidateKeys: [DECISION_ESCAPE_OPTION_KEY, 'fin'],
          purifiedCosineSimilarity: 0.98,
          hasIndependentBody: false,
          hasBodyOrTags: true
        },
        {
          itemId: 'peer-no-body-no-tags',
          candidateKeys: ['fin', DECISION_ESCAPE_OPTION_KEY],
          purifiedCosineSimilarity: 0.99,
          hasIndependentBody: false,
          hasBodyOrTags: false
        }
      ]
    })
    expect(broadcasted['peer-ok']?.answers.q1.source).toBe('prototype_broadcast')
    expect(skippedPeerIds).toEqual(['peer-no-body-no-tags'])

    // 代表样本非 auto 时级联取消广播
    const repReview: DecisionBatchResult = {
      ...repOk,
      answers: { q1: { ...repOk.answers.q1, route: 'review' } }
    }
    const cascade = applyPrototypeBroadcast({
      representativeResult: repReview,
      representativeCandidateKeys: ['fin', DECISION_ESCAPE_OPTION_KEY],
      peers: [
        {
          itemId: 'peer-ok',
          candidateKeys: ['fin', DECISION_ESCAPE_OPTION_KEY],
          purifiedCosineSimilarity: 0.99,
          hasIndependentBody: false,
          hasBodyOrTags: true
        }
      ]
    })
    expect(Object.keys(cascade.broadcasted)).toHaveLength(0)
    expect(cascade.skippedPeerIds).toEqual(['peer-ok'])

    // UniversalDecisionRouter 入口强校验 fileId 与 scenario
    const mockPort: DecisionRuntimePort = {
      batchEvaluate: vi.fn(async () => repOk),
      batchEvaluateItems: vi.fn(async items => {
        const out: Record<string, DecisionBatchResult> = {}
        for (const it of items) out[it.itemId] = repOk
        return out
      })
    }
    const router = new UniversalDecisionRouter({ port: mockPort })
    await expect(
      router.evaluateBatch('workflow_organize', [
        {
          taskId: 't-bad-id',
          fileId: 999,
          scenario: 'workflow_organize',
          fileCard: makeSampleCard(1),
          questions: []
        }
      ])
    ).rejects.toThrow(/fileId mismatch/)

    await expect(
      router.evaluateBatch('workflow_organize', [
        {
          taskId: 't-bad-scenario',
          fileId: 1,
          scenario: 'search_rerank',
          fileCard: makeSampleCard(1),
          questions: []
        }
      ])
    ).rejects.toThrow(/scenario mismatch/)

    const okRes = await router.evaluateBatch('workflow_organize', [
      {
        taskId: 't-ok',
        fileId: 1,
        scenario: 'workflow_organize',
        fileCard: makeSampleCard(1),
        questions: [
          {
            id: 'q1',
            type: 'choice',
            instructions: 'classify',
            candidateTruncated: false,
            options: [
              { key: 'fin', description: '财务' },
              { key: DECISION_ESCAPE_OPTION_KEY, description: '无匹配' }
            ]
          }
        ]
      }
    ])
    expect(okRes[0].guardedAnswers.q1.__guardedBrand).toBe('applyDecisionGuards')
    expect(okRes[0].guardedAnswers.q1.route).toBe('auto')
  })
})
