import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => 'zh-CN'
    })
  }
}))

import {
  DECISION_RERANK_TIMEOUT_MS,
  mapScorerToRerankArch,
  rerankGrayZoneCandidates,
  resolveEffectiveRerankK,
  selectGrayZoneSlice
} from '../decision-gray-zone-rerank'
import { HybridSearchArbiter } from '../HybridSearchArbiter'
import type { HybridRankedCandidate } from '../hybrid-search-host'
import {
  DecisionTier3RatioTracker,
  ENGINE_SLOT_BUSY_OR_TIMEOUT,
  HttpDecisionRuntimePort,
  type DecisionBatchResult,
  type DecisionEvaluateOptions,
  type DecisionQuestion,
  type DecisionRuntimeManifestSubset,
  type DecisionRuntimePort
} from '../../../ai/decision-runtime-port'
import { UniversalDecisionRouter } from '../../../ai/universal-decision-router'

function makeCandidate(
  fp: string,
  score: number,
  extra?: Partial<HybridRankedCandidate>
): HybridRankedCandidate {
  return {
    fileFingerprint: fp,
    nameBoost: 0,
    score,
    hasLiteral: false,
    ...extra
  }
}

describe('decision-gray-zone-rerank', () => {
  it('resolves architecture-specific K_rerank caps', () => {
    expect(resolveEffectiveRerankK('late-interaction')).toBe(10)
    expect(resolveEffectiveRerankK('late-interaction', 3)).toBe(8)
    expect(resolveEffectiveRerankK('late-interaction', 50)).toBe(12)
    expect(resolveEffectiveRerankK('early-fusion')).toBe(4)
    expect(resolveEffectiveRerankK('early-fusion', 10)).toBe(4)
    expect(resolveEffectiveRerankK('early-fusion', 2)).toBe(2)
  })

  it('pins high-confidence exact hits above and drops low-score tail below', () => {
    const candidates = [
      makeCandidate('exact', 1.0, { exactRank: 1 }),
      makeCandidate('g1', 0.8),
      makeCandidate('g2', 0.72),
      makeCandidate('g3', 0.65),
      makeCandidate('low', 0.1)
    ]
    const slice = selectGrayZoneSlice(candidates, { kRerank: 10 })
    expect(slice).not.toBeNull()
    expect(slice!.startIndex).toBe(1)
    expect(slice!.endIndex).toBe(4)
    expect(slice!.items.map(c => c.fileFingerprint)).toEqual(['g1', 'g2', 'g3'])
  })

  it('skips early-fusion rerank when P95 exceeds 250ms budget', async () => {
    const batchEvaluate = vi.fn<DecisionRuntimePort['batchEvaluate']>()
    const candidates = [
      makeCandidate('g1', 0.8),
      makeCandidate('g2', 0.75),
      makeCandidate('g3', 0.7)
    ]
    const res = await rerankGrayZoneCandidates({
      keyword: 'budget report',
      candidates,
      config: {
        port: { batchEvaluate },
        architecture: 'early-fusion',
        earlyFusionP95Ms: 280
      }
    })
    expect(res.applied).toBe(false)
    expect(res.reason).toBe('early_fusion_over_budget')
    expect(res.candidates.map(c => c.fileFingerprint)).toEqual(['g1', 'g2', 'g3'])
    expect(batchEvaluate).not.toHaveBeenCalled()
  })

  it('ranks by same-batch noulLogitMargin when available, else falls back to noulProbability', async () => {
    const candidates = [makeCandidate('a', 0.8), makeCandidate('b', 0.75), makeCandidate('c', 0.7)]

    const portWithMargin: DecisionRuntimePort = {
      async batchEvaluate(_state, questions: DecisionQuestion[]): Promise<DecisionBatchResult> {
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: {
            [questions[0].id]: {
              questionId: questions[0].id,
              type: 'noul',
              noulProbability: 0.7,
              noulLogitMargin: 0.1,
              probabilities: { true: 0.7, false: 0.3 },
              confidence: 0.7,
              route: 'auto'
            },
            [questions[1].id]: {
              questionId: questions[1].id,
              type: 'noul',
              noulProbability: 0.6,
              noulLogitMargin: 2.5,
              probabilities: { true: 0.6, false: 0.4 },
              confidence: 0.6,
              route: 'auto'
            },
            [questions[2].id]: {
              questionId: questions[2].id,
              type: 'noul',
              noulProbability: 0.9,
              noulLogitMargin: 1.0,
              probabilities: { true: 0.9, false: 0.1 },
              confidence: 0.9,
              route: 'auto'
            }
          }
        }
      }
    }

    const byMargin = await rerankGrayZoneCandidates({
      keyword: 'q',
      candidates,
      config: {
        port: portWithMargin,
        noulLogitMarginAvailable: true,
        grayZoneHighRatio: 1.01
      }
    })
    expect(byMargin.applied).toBe(true)
    expect(byMargin.rankScoreKind).toBe('noul_logit_margin')
    expect(byMargin.candidates.map(c => c.fileFingerprint)).toEqual(['b', 'c', 'a'])

    const byProb = await rerankGrayZoneCandidates({
      keyword: 'q',
      candidates,
      config: {
        port: portWithMargin,
        noulLogitMarginAvailable: false,
        grayZoneHighRatio: 1.01
      }
    })
    expect(byProb.applied).toBe(true)
    expect(byProb.rankScoreKind).toBe('noul_probability')
    expect(byProb.candidates.map(c => c.fileFingerprint)).toEqual(['c', 'a', 'b'])
  })

  it('silently falls back to original order on >250ms timeout or AbortSignal cancellation', async () => {
    const candidates = [
      makeCandidate('g1', 0.8),
      makeCandidate('g2', 0.75),
      makeCandidate('g3', 0.7)
    ]

    const slowPort: DecisionRuntimePort = {
      async batchEvaluate(_state, _questions, options) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, DECISION_RERANK_TIMEOUT_MS + 200)
          options?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(options.signal?.reason ?? new Error('aborted'))
            },
            { once: true }
          )
        })
        return { tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} }
      }
    }

    const start = Date.now()
    const timedOut = await rerankGrayZoneCandidates({
      keyword: 'slow query',
      candidates,
      config: { port: slowPort, timeoutMs: 60 }
    })
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(250)
    expect(timedOut.applied).toBe(false)
    expect(timedOut.candidates.map(c => c.fileFingerprint)).toEqual(['g1', 'g2', 'g3'])

    const controller = new AbortController()
    controller.abort(new Error('user cancelled'))
    const aborted = await rerankGrayZoneCandidates({
      keyword: 'cancelled',
      candidates,
      config: { port: slowPort },
      externalSignal: controller.signal
    })
    expect(aborted.applied).toBe(false)
    expect(aborted.reason).toBe('aborted')
    expect(aborted.candidates.map(c => c.fileFingerprint)).toEqual(['g1', 'g2', 'g3'])
  })

  it('falls back silently on tier3_deterministic_fallback', async () => {
    const candidates = [makeCandidate('g1', 0.8), makeCandidate('g2', 0.75)]
    const res = await rerankGrayZoneCandidates({
      keyword: 'test',
      candidates,
      config: {
        grayZoneHighRatio: 1.01,
        port: {
          async batchEvaluate() {
            return {
              tier: 'tier3_deterministic_fallback',
              degradeChain: [{ from: 'tier2_cpu_onnx', reason: 'MODEL_NOT_INSTALLED' }],
              answers: {}
            }
          }
        }
      }
    })
    expect(res.applied).toBe(false)
    expect(res.reason).toBe('tier3_fallback')
    expect(res.candidates.map(c => c.fileFingerprint)).toEqual(['g1', 'g2'])
  })

  it('HybridSearchArbiter never invokes DecisionRuntimePort in Phase 1 (only Phase 2 after onPhase1)', async () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE workspace_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER DEFAULT 1,
        path TEXT,
        name TEXT,
        file_fingerprint TEXT UNIQUE,
        is_deleted INTEGER DEFAULT 0
      );
      CREATE TABLE file_analysis (
        file_fingerprint TEXT PRIMARY KEY,
        smart_name TEXT,
        description TEXT,
        tags TEXT
      );
    `)
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint) VALUES (1, '/a.txt', 'alpha.txt', 'fp1')`
    ).run()
    db.prepare(
      `INSERT INTO workspace_files (workspace_id, path, name, file_fingerprint) VALUES (1, '/b.txt', 'beta.txt', 'fp2')`
    ).run()

    const batchEvaluate = vi.fn<DecisionRuntimePort['batchEvaluate']>(async (_s, questions) => ({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      answers: Object.fromEntries(
        questions.map(q => [
          q.id,
          {
            questionId: q.id,
            type: 'noul' as const,
            noulProbability: 0.8,
            probabilities: { true: 0.8, false: 0.2 },
            confidence: 0.8,
            route: 'auto' as const
          }
        ])
      )
    }))

    const arbiter = new HybridSearchArbiter(db, {
      networkSignals: false,
      decisionRerank: { port: { batchEvaluate } }
    })

    let callsDuringPhase1 = -1
    await arbiter.searchHybrid(
      {
        keyword: 'alpha',
        whereClauses: ['wf.is_deleted = 0'],
        queryParams: [],
        poolSize: 10
      },
      () => {
        callsDuringPhase1 = batchEvaluate.mock.calls.length
      }
    )

    expect(callsDuringPhase1).toBe(0)
    db.close()
  })

  // ============================================================================
  // Stage 3 — T0b & T10 & Regression Case 6
  // ============================================================================

  it('Case 6: acyclic semantic anchoring slices [1..6] when candidates[0] is exact 0.20 and semantic tail is 0.042..0.035', () => {
    const candidates = [
      makeCandidate('exact_top', 0.2, { exactRank: 1, realNameBoost: 1.0 }),
      makeCandidate('sem_1', 0.042),
      makeCandidate('sem_2', 0.041),
      makeCandidate('sem_3', 0.039),
      makeCandidate('sem_4', 0.038),
      makeCandidate('sem_5', 0.036),
      makeCandidate('sem_6', 0.035)
    ]
    const slice = selectGrayZoneSlice(candidates, { kRerank: 10 })
    expect(slice).not.toBeNull()
    expect(slice!.startIndex).toBe(1)
    expect(slice!.endIndex).toBe(7)
    expect(slice!.items.map(c => c.fileFingerprint)).toEqual([
      'sem_1',
      'sem_2',
      'sem_3',
      'sem_4',
      'sem_5',
      'sem_6'
    ])
  })

  it('handles degeneration table cleanly (all exact hits, <2 semantic candidates, zero anchor) without infinite loop', () => {
    // 1. 全精确命中 -> null
    expect(
      selectGrayZoneSlice(
        [
          makeCandidate('e1', 0.9, { exactRank: 1 }),
          makeCandidate('e2', 0.8, { realNameBoost: 0.9 })
        ],
        { kRerank: 10 }
      )
    ).toBeNull()

    // 2. 精确命中后仅剩 1 条语义候选 -> null
    expect(
      selectGrayZoneSlice([makeCandidate('e1', 0.9, { exactRank: 1 }), makeCandidate('s1', 0.04)], {
        kRerank: 10
      })
    ).toBeNull()

    // 3. anchorScore <= 0 -> null
    expect(
      selectGrayZoneSlice([makeCandidate('s1', 0), makeCandidate('s2', 0)], { kRerank: 10 })
    ).toBeNull()

    // 4. 第二条语义候选低于 anchorScore * lowRatio -> 不足 2 条返回 null
    expect(
      selectGrayZoneSlice([makeCandidate('s1', 0.5), makeCandidate('s2', 0.05)], {
        kRerank: 10,
        grayZoneLowRatio: 0.25
      })
    ).toBeNull()

    // 5. 全高分同簇（全部 >= 0.95）-> 直通 RRF 返回 null
    expect(
      selectGrayZoneSlice(
        [makeCandidate('h1', 0.98), makeCandidate('h2', 0.97), makeCandidate('h3', 0.95)],
        { kRerank: 10 }
      )
    ).toBeNull()
  })

  it('T10: mapScorerToRerankArch + lazy getManifest() dynamically switches arch & margin without static freeze', async () => {
    expect(mapScorerToRerankArch('siamese')).toBe('late-interaction')
    expect(mapScorerToRerankArch('cross_encoder')).toBe('early-fusion')
    expect(mapScorerToRerankArch('listwise_schema')).toBe('early-fusion')
    expect(mapScorerToRerankArch(undefined)).toBe('late-interaction')

    let currentManifest: DecisionRuntimeManifestSubset = {
      scorer_architecture: 'siamese',
      noulLogitMarginAvailable: true
    }
    const receivedCounts: number[] = []
    const receivedOptions: Array<DecisionEvaluateOptions | undefined> = []

    const port: DecisionRuntimePort = {
      async batchEvaluate(_state, questions, options) {
        receivedCounts.push(questions.length)
        receivedOptions.push(options)
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: Object.fromEntries(
            questions.map((q, i) => [
              q.id,
              {
                questionId: q.id,
                type: 'noul' as const,
                noulProbability: 0.5 + i * 0.01,
                noulLogitMargin: 10 - i,
                probabilities: { true: 0.6, false: 0.4 },
                confidence: 0.6,
                route: 'auto' as const,
                source: 'model' as const
              }
            ])
          )
        }
      }
    }

    const router = new UniversalDecisionRouter({ port })
    const config = {
      router,
      getManifest: () => currentManifest
    }
    const candidates = Array.from({ length: 12 }, (_, i) =>
      makeCandidate(`f${i}`, 0.05 - i * 0.001)
    )

    // 第一次：siamese -> late-interaction (默认 K=10), margin=true
    const res1 = await rerankGrayZoneCandidates({
      keyword: '季度财报',
      candidates,
      config
    })
    expect(res1.applied).toBe(true)
    expect(res1.rankScoreKind).toBe('noul_logit_margin')
    expect(receivedCounts[0]).toBe(10)
    expect(receivedOptions[0]?.priority).toBe('interactive')

    // 热切换 manifest -> cross_encoder + margin=false（不重建 config）
    currentManifest = {
      scorer_architecture: 'cross_encoder',
      noulLogitMarginAvailable: false
    }
    const res2 = await rerankGrayZoneCandidates({
      keyword: '季度财报',
      candidates,
      config
    })
    expect(res2.applied).toBe(true)
    expect(res2.rankScoreKind).toBe('noul_probability')
    expect(receivedCounts[1]).toBe(4)
  })

  it('T10: sends single [1+M] Noul request via UniversalDecisionRouter with rich minimal candidate card targetText', async () => {
    let capturedState: unknown
    let capturedQuestions: DecisionQuestion[] = []
    let capturedPriority: string | undefined

    const port: DecisionRuntimePort = {
      async batchEvaluate(state, questions, options) {
        capturedState = state
        capturedQuestions = questions
        capturedPriority = options?.priority
        return {
          tier: 'tier2_cpu_onnx',
          degradeChain: [],
          answers: Object.fromEntries(
            questions.map((q, i) => [
              q.id,
              {
                questionId: q.id,
                type: 'noul' as const,
                noulProbability: i === 1 ? 0.92 : 0.4,
                probabilities: { true: i === 1 ? 0.92 : 0.4, false: i === 1 ? 0.08 : 0.6 },
                confidence: i === 1 ? 0.92 : 0.4,
                route: 'auto' as const,
                source: 'model' as const
              }
            ])
          )
        }
      }
    }

    const router = new UniversalDecisionRouter({ port })
    const candidates = [makeCandidate('fp_a', 0.045), makeCandidate('fp_b', 0.042)]
    const nameMap = new Map([
      ['fp_a', { name: 'report.pdf', smartName: '2026Q1财报', path: '/docs/finance/report.pdf' }],
      ['fp_b', { name: 'invoice.pdf', path: '/docs/tax/invoice.pdf' }]
    ])
    const richMeta = new Map([
      [
        'fp_a',
        { summary: '第一季度营收与利润摘要', tags: ['财务', '季报', '2026', '营收', '多余标签5'] }
      ],
      ['fp_b', { summary: '增值税专用发票清单', tags: ['税务', '发票'] }]
    ])

    const res = await rerankGrayZoneCandidates({
      keyword: '增值税发票',
      candidates,
      nameMap,
      loadCandidateRichMetadata: () => richMeta,
      config: { router }
    })

    expect(res.applied).toBe(true)
    expect(res.candidates.map(c => c.fileFingerprint)).toEqual(['fp_b', 'fp_a'])
    expect(capturedState).toBe('增值税发票')
    expect(capturedPriority).toBe('interactive')
    expect(capturedQuestions).toHaveLength(2)
    expect(capturedQuestions[0].type).toBe('noul')
    expect(capturedQuestions[0].targetText).toContain('name:report.pdf')
    expect(capturedQuestions[0].targetText).toContain('ext:.pdf')
    expect(capturedQuestions[0].targetText).toContain('summary:第一季度营收与利润摘要')
    expect(capturedQuestions[0].targetText).toContain('tags:财务,季报,2026,营收')
    expect(capturedQuestions[0].targetText).not.toContain('多余标签5')
  })

  it('T0b + T10: ENGINE_SLOT_BUSY_OR_TIMEOUT falls back to RRF immediately without polluting decision_tier3_ratio_1h', async () => {
    const tracker = new DecisionTier3RatioTracker()
    const capturedBodies: Array<Record<string, unknown>> = []

    const httpPort = new HttpDecisionRuntimePort({
      baseUrl: 'http://127.0.0.1:38200',
      ratioTracker: tracker,
      fetchFn: async (_url, init) => {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: {
              search_rerank: {
                tier: 'tier3_deterministic_fallback',
                degradeChain: [
                  {
                    from: 'tier2_cpu_onnx',
                    to: 'tier3_deterministic_fallback',
                    reason: 'RUNTIME_INFERENCE_ERROR',
                    subReason: ENGINE_SLOT_BUSY_OR_TIMEOUT
                  }
                ],
                answers: {}
              }
            }
          })
        }
      }
    })

    const router = new UniversalDecisionRouter({ port: httpPort })
    const candidates = [makeCandidate('c1', 0.042), makeCandidate('c2', 0.041)]

    const res = await rerankGrayZoneCandidates({
      keyword: '合同模板',
      candidates,
      config: { router }
    })

    expect(res.applied).toBe(false)
    expect(res.reason).toBe('fast_lane_busy_skip')
    expect(res.candidates.map(c => c.fileFingerprint)).toEqual(['c1', 'c2'])
    expect(capturedBodies[0]?.priority).toBe('interactive')

    // 关键指标隔离验收：decision_tier3_ratio_1h 必须保持 0，而 fastLaneBusySkip / busySkipRatio 独立统计
    expect(tracker.getRatio()).toBe(0)
    expect(tracker.getFastLaneBusySkipCount()).toBe(1)
    expect(tracker.getBusySkipRatio()).toBe(1)
    expect(tracker.getCounts()).toEqual({
      total: 0,
      tier3: 0,
      ratio: 0
    })
    expect(tracker.getBusySkipMetrics()).toEqual({
      fastLaneBusySkip: 1,
      busySkipRatio: 1,
      alert: true
    })

    // 正常非 busy 的 Tier2 成功 + Tier3 故障仍正常计入 decision_tier3_ratio_1h
    tracker.record({ tier: 'tier2_cpu_onnx', degradeChain: [], answers: {} })
    tracker.record({
      tier: 'tier3_deterministic_fallback',
      degradeChain: [{ from: 'tier2_cpu_onnx', reason: 'MODEL_NOT_INSTALLED' }],
      answers: {}
    })
    expect(tracker.getRatio()).toBeCloseTo(0.5, 6)
    expect(tracker.getFastLaneBusySkipCount()).toBe(1)
    expect(tracker.getBusySkipRatio()).toBeCloseTo(1 / 3, 6)
  })
})
