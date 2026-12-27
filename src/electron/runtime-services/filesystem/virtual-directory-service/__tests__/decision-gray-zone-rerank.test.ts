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
  rerankGrayZoneCandidates,
  resolveEffectiveRerankK,
  selectGrayZoneSlice
} from '../decision-gray-zone-rerank'
import { HybridSearchArbiter } from '../HybridSearchArbiter'
import type { HybridRankedCandidate } from '../hybrid-search-host'
import type {
  DecisionBatchResult,
  DecisionQuestion,
  DecisionRuntimePort
} from '../../../ai/decision-runtime-port'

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
})
