import '../../../../../pro/tests/mocks/electron-mock'
import { describe, expect, it, vi } from 'vitest'
import {
  SharedWhiteningPoolCache,
  T5_WHITENING_POLICY_VERSION,
  applySharedWhitening,
  computeClampedCslsScores,
  estimateSharedWhiteningStats,
  fuseMultiChannelRrfCandidates,
  type FileMetaItem,
  type FilePathScoreResult,
  type MultiChannelRrfCandidateInput,
  type PathCandidateHit
} from '@firefly/core-engine'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchEvalItem,
  type DecisionBatchResult,
  type DecisionRuntimePort
} from '../../ai/decision-runtime-port'
import { UniversalDecisionRouter } from '../../ai/universal-decision-router'
import { arbitrateOrganizeGrayZoneWithDecision } from '../../filesystem/organize-vector-match-orchestrator'

function makeUnitVec(dim: number, hotIndex: number, noise = 0): number[] {
  const vec = new Array<number>(dim).fill(0)
  vec[hotIndex % dim] = 1
  if (noise !== 0) {
    vec[(hotIndex + 1) % dim] = noise
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0))
  return norm > 0 ? vec.map(v => v / norm) : vec
}

describe('T5 — 共享空间白化、零 NaN 钳制 CSLS、多通道 RRF 与 UniversalDecisionRouter 接线', () => {
  it('用例 3: N=1 单文件与 N=5 同质向量时白化安全退化 dTop=0，CSLS 100% 有限实数且 0 NaN', () => {
    // 1. N = 1 单文件
    const singleFile = [makeUnitVec(8, 0)]
    const stats1 = estimateSharedWhiteningStats(singleFile)
    expect(stats1.mode).toBe('passthrough')
    expect(stats1.dTop).toBe(0)

    const wSingle = applySharedWhitening(singleFile[0], stats1)
    expect(wSingle.every(v => Number.isFinite(v))).toBe(true)

    // M = 1 目录 + N_pool = 1 文件，CSLS 必须自排除并钳制 r_T = 0, r_S = 0
    const csls1 = computeClampedCslsScores([wSingle], [makeUnitVec(8, 0)])
    expect(csls1).toHaveLength(1)
    expect(csls1[0]).toHaveLength(1)
    expect(Number.isFinite(csls1[0][0])).toBe(true)
    expect(Number.isNaN(csls1[0][0])).toBe(false)

    // 2. N = 5 同质向量（几乎完全同向，sampleCount < 16 且同质）
    const homoVecs = Array.from({ length: 5 }, (_, i) => makeUnitVec(8, 0, i * 1e-4))
    const stats5 = estimateSharedWhiteningStats(homoVecs)
    expect(stats5.mode).toBe('mean_center_only')
    expect(stats5.dTop).toBe(0)

    // 即使均值居中后出现近零向量，applySharedWhitening 也必须安全回退且 0 NaN
    const wHomo = homoVecs.map(v => applySharedWhitening(v, stats5))
    for (const vec of wHomo) {
      expect(vec.every(v => Number.isFinite(v))).toBe(true)
    }

    const targets = [makeUnitVec(8, 0), makeUnitVec(8, 1)]
    const csls5 = computeClampedCslsScores(wHomo, targets)
    for (const row of csls5) {
      for (const score of row) {
        expect(Number.isFinite(score)).toBe(true)
        expect(Number.isNaN(score)).toBe(false)
      }
    }
  })

  it('异质大池 (N>=16) 启用 ABTT (dTop 1..3)，且 SharedWhiteningPoolCache 增量插入冻结 backgroundRevision 直到 recalibrate', () => {
    const dim = 16
    const pool: number[][] = []
    for (let i = 0; i < 20; i += 1) {
      pool.push(makeUnitVec(dim, i % 8, 0.25))
    }

    const cache = new SharedWhiteningPoolCache()
    const rev1 = cache.getBackgroundRevision('ws1', 'gemma-300m', dim, 'epoch-1')
    expect(rev1).toBe(1)

    const buildPool = vi.fn(() => pool)
    const initStats = cache.getOrCompute(
      {
        workspaceId: 'ws1',
        embeddingModelId: 'gemma-300m',
        activeDim: dim,
        embeddingEpoch: 'epoch-1',
        backgroundRevision: rev1
      },
      buildPool
    )
    expect(initStats.mode).toBe('abtt')
    expect(initStats.dTop).toBeGreaterThanOrEqual(1)
    expect(initStats.dTop).toBeLessThanOrEqual(3)
    expect(buildPool).toHaveBeenCalledTimes(1)

    // 单文件/小增量推理复用缓存，backgroundRevision 保持冻结为 1
    const cachedStats = cache.getOrCompute(
      {
        workspaceId: 'ws1',
        embeddingModelId: 'gemma-300m',
        activeDim: dim,
        embeddingEpoch: 'epoch-1',
        backgroundRevision: cache.getBackgroundRevision('ws1', 'gemma-300m', dim, 'epoch-1')
      },
      buildPool
    )
    expect(cachedStats).toBe(initStats)
    expect(buildPool).toHaveBeenCalledTimes(1)

    // 显式 recalibrate 后才递增 backgroundRevision
    const rev2 = cache.recalibrate('ws1', 'gemma-300m', dim, 'epoch-1')
    expect(rev2).toBe(2)
    expect(cache.getBackgroundRevision('ws1', 'gemma-300m', dim, 'epoch-1')).toBe(2)
  })

  it('99 工作流 >11 叶子多通道 RRF 剪枝：margin >= delta 时 candidatePoolPruned=true 且 candidateTruncated=false，Tip-Adapter 只增不删', () => {
    const inputs: MultiChannelRrfCandidateInput[] = Array.from({ length: 18 }, (_, idx) => ({
      key: `k_${idx}`,
      path: `01-工作区/分类_${idx.toString().padStart(2, '0')}`,
      isLeaf: true,
      cslsRank: idx < 9 ? idx + 1 : 100 + idx,
      tagIdfRank: idx < 9 ? idx + 1 : 100 + idx,
      lexicalRank: idx < 9 ? idx + 1 : 100 + idx
    }))

    // 1. 基线 targetTopK = 9（<= rrfTopKMax=11），前 9 名显著领先第 10 名
    const baseline = fuseMultiChannelRrfCandidates(inputs, {
      targetTopK: 9,
      policy: { pruneMarginDelta: 0.002 }
    })
    expect(baseline.policyVersion).toBe(T5_WHITENING_POLICY_VERSION)
    expect(baseline.candidates).toHaveLength(9)
    expect(baseline.candidatePoolPruned).toBe(true)
    expect(baseline.candidateTruncated).toBe(false)

    // 2. 叠加 Tip-Adapter 强先验指向第 15 号冷门路径：只允许额外追加，绝不驱逐基线 Top-9 成员
    const inputsWithTip = inputs.map((item, idx) =>
      idx === 15 ? { ...item, tipAdapterRank: 1 } : item
    )
    const withTip = fuseMultiChannelRrfCandidates(inputsWithTip, {
      targetTopK: 9,
      policy: { pruneMarginDelta: 0.002 }
    })
    const withTipKeys = new Set(withTip.candidates.map(c => c.key))
    for (const c of baseline.candidates) {
      expect(withTipKeys.has(c.key)).toBe(true)
    }
    expect(withTipKeys.has('k_15')).toBe(true)
    expect(withTip.candidates.length).toBeLessThanOrEqual(11)
  })

  it('灰区仲裁经 UniversalDecisionRouter 执行并彻底取消 24 条硬截断（30 条灰区文件全部仲裁）', async () => {
    const fileIds = Array.from({ length: 30 }, (_, i) => i + 1)
    const results: Record<number, FilePathScoreResult> = {}
    const matches: Record<number, PathCandidateHit[]> = {}
    const fileMetaMap: Record<number, FileMetaItem> = {}

    for (const id of fileIds) {
      const hits: PathCandidateHit[] = [
        { path: '01-财务/报销单', score: 0.62, isLeaf: true },
        { path: '01-财务/发票归档', score: 0.59, isLeaf: true }
      ]
      matches[id] = hits
      results[id] = { fileId: id, candidates: hits, topScore: 0.62, isUnclassified: false }
      fileMetaMap[id] = {
        rawName: `invoice_${id}.pdf`,
        smartName: `发票_${id}.pdf`,
        extension: '.pdf',
        fileGroup: 'document',
        fileCategory: 'document',
        tags: ['发票']
      }
    }

    const batchEvaluateItems = vi.fn(
      async (items: DecisionBatchEvalItem[]): Promise<Record<string, DecisionBatchResult>> => {
        const out: Record<string, DecisionBatchResult> = {}
        for (const item of items) {
          const q = item.questions[0]
          const isLast = item.itemId.endsWith('_29')
          out[item.itemId] = {
            tier: 'tier2_cpu_onnx',
            answers: {
              [q.id]: {
                type: 'choice',
                choiceKey: isLast ? DECISION_ESCAPE_OPTION_KEY : 'opt_1',
                probabilities: isLast
                  ? { opt_0: 0.05, opt_1: 0.04, [DECISION_ESCAPE_OPTION_KEY]: 0.91 }
                  : { opt_0: 0.05, opt_1: 0.91, [DECISION_ESCAPE_OPTION_KEY]: 0.04 },
                confidence: 0.91,
                route: 'auto',
                source: 'model'
              }
            },
            degradeChain: [],
            elapsedMs: 3
          }
        }
        return out
      }
    )

    const mockPort: DecisionRuntimePort = {
      isReady: () => true,
      batchEvaluate: vi.fn(),
      batchEvaluateItems
    }
    const router = new UniversalDecisionRouter({ port: mockPort, maxBatchItems: 12 })

    const stats = await arbitrateOrganizeGrayZoneWithDecision(
      fileIds,
      results,
      matches,
      fileMetaMap,
      { router, batchSize: 12, totalBudgetMs: 10000 }
    )

    // 30 条全部进入仲裁（无 24 条硬顶）
    expect(stats.grayItems).toBe(30)
    expect(stats.arbitrated).toBe(30)
    expect(stats.flipped).toBe(29)
    expect(stats.vetoed).toBe(1)
    expect(batchEvaluateItems).toHaveBeenCalledTimes(3) // 12 + 12 + 6
    expect(matches[1][0].path).toBe('01-财务/发票归档')
    expect(matches[30]).toEqual([])
    expect(results[30].isUnclassified).toBe(true)
  })
})
