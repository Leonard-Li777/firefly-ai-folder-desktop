import { describe, it, expect, vi } from 'vitest'
import '../../../../../pro/tests/mocks/electron-mock'
import { runDecisionTaxonomyReconciliation } from '../decision-taxonomy-integration'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionBatchResult,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../../ai/decision-runtime-port'

function createMockPort(
  handler: (
    state: string | Record<string, unknown>,
    questions: DecisionQuestion[]
  ) => Promise<DecisionBatchResult>
): DecisionRuntimePort {
  return {
    batchEvaluate: vi.fn(handler)
  }
}

describe('decision-taxonomy-integration (Pipeline 1)', () => {
  it('gracefully degrades to no-op when runtime is not ready', async () => {
    const port = createMockPort(async () => {
      throw new Error('should not be called')
    })

    const res = await runDecisionTaxonomyReconciliation({
      preflightContext: {
        fileName: 'report.pdf',
        fileExtension: '.pdf',
        groundTruthTags: [{ tagValue: 'invoice', confidence: 0.5 }]
      },
      fileGroup: 'document',
      port,
      isReady: () => false
    })

    expect(res.executed).toBe(false)
    expect(res.reason).toBe('not_ready')
    expect(port.batchEvaluate).not.toHaveBeenCalled()
  })

  it('reviews non-visual gray-zone tags with Noul (reject/promote/review), isolates visual tags, and applies auto Choice', async () => {
    const capturedQuestions: DecisionQuestion[] = []
    const port = createMockPort(async (_state, questions) => {
      capturedQuestions.push(...questions)
      const answers: DecisionBatchResult['answers'] = {}
      for (const q of questions) {
        if (q.type === 'noul') {
          if (q.instructions.includes('noise_tag')) {
            answers[q.id] = {
              questionId: q.id,
              type: 'noul',
              noulProbability: 0.12,
              probabilities: { yes: 0.12, no: 0.88 },
              confidence: 0.88,
              route: 'auto'
            }
          } else if (q.instructions.includes('good_tag')) {
            answers[q.id] = {
              questionId: q.id,
              type: 'noul',
              noulProbability: 0.89,
              probabilities: { yes: 0.89, no: 0.11 },
              confidence: 0.89,
              route: 'auto'
            }
          } else {
            answers[q.id] = {
              questionId: q.id,
              type: 'noul',
              noulProbability: 0.52,
              probabilities: { yes: 0.52, no: 0.48 },
              confidence: 0.52,
              route: 'review'
            }
          }
        } else if (q.type === 'choice' && q.id === 'choice_builtin.security_level') {
          answers[q.id] = {
            questionId: q.id,
            type: 'choice',
            choiceKey: 'builtin.confidential',
            probabilities: {
              'builtin.public': 0.05,
              'builtin.internal': 0.1,
              'builtin.confidential': 0.8,
              [DECISION_ESCAPE_OPTION_KEY]: 0.05
            },
            confidence: 0.8,
            route: 'auto'
          }
        } else if (q.type === 'choice' && q.id === 'choice_builtin.file_source') {
          answers[q.id] = {
            questionId: q.id,
            type: 'choice',
            choiceKey: DECISION_ESCAPE_OPTION_KEY,
            probabilities: {
              'builtin.original_work': 0.1,
              'builtin.reprint': 0.1,
              [DECISION_ESCAPE_OPTION_KEY]: 0.8
            },
            confidence: 0.8,
            route: 'auto'
          }
        } else if (q.type === 'choice') {
          answers[q.id] = {
            questionId: q.id,
            type: 'choice',
            choiceKey: q.options?.[0]?.key ?? DECISION_ESCAPE_OPTION_KEY,
            probabilities: { [q.options?.[0]?.key ?? DECISION_ESCAPE_OPTION_KEY]: 0.5 },
            confidence: 0.5,
            route: 'review'
          }
        }
      }
      return { tier: 'tier2_cpu_onnx', degradeChain: [], answers }
    })

    const preflightContext: any = {
      fileName: 'salary_2026.pdf',
      fileExtension: '.pdf',
      lockedDimensions: ['builtin.time_season'],
      groundTruthTags: [
        { tagValue: 'noise_tag', confidence: 0.45, source: 'keyword' },
        { tagValue: 'good_tag', confidence: 0.55, source: 'keyword' },
        { tagValue: 'mid_tag', confidence: 0.5, source: 'keyword' },
        { tagValue: 'visual_only_tag', confidence: 0.5, source: 'visual' },
        { tagValue: 'high_conf_tag', confidence: 0.92, source: 'keyword' }
      ]
    }
    const dimResult: any = {
      dimensionTags: {},
      tags: []
    }

    const summary = await runDecisionTaxonomyReconciliation({
      preflightContext,
      dimResult,
      fileGroup: 'document',
      language: 'zh-CN',
      port,
      isReady: () => true
    })

    expect(summary.executed).toBe(true)
    expect(summary.tier).toBe('tier2_cpu_onnx')
    expect(summary.noulCount).toBe(3)
    expect(summary.rejected).toBe(1)
    expect(summary.promoted).toBe(1)
    expect(summary.choiceApplied).toBe(1)

    // Verify visual tag and high-conf tag were never sent to Noul
    const noulInstructions = capturedQuestions
      .filter(q => q.type === 'noul')
      .map(q => q.instructions)
      .join(' ')
    expect(noulInstructions).not.toContain('visual_only_tag')
    expect(noulInstructions).not.toContain('high_conf_tag')

    // Verify locked dimension was skipped
    expect(capturedQuestions.some(q => q.id === 'choice_builtin.time_season')).toBe(false)

    // Verify rejected tag removed, promoted tag boosted, visual/mid/high kept
    const remaining = preflightContext.groundTruthTags.map((t: any) => t.tagValue)
    expect(remaining).not.toContain('noise_tag')
    expect(remaining).toContain('good_tag')
    expect(remaining).toContain('mid_tag')
    expect(remaining).toContain('visual_only_tag')
    expect(remaining).toContain('high_conf_tag')

    const promotedEntry = preflightContext.groundTruthTags.find(
      (t: any) => t.tagValue === 'good_tag'
    )
    expect(promotedEntry.confidence).toBeCloseTo(0.89, 2)
    expect(promotedEntry.decisionPromoted).toBe(true)

    // Verify auto Choice written back, escape key NOT written
    expect(dimResult.dimensionTags['builtin.security_level']).toEqual(['builtin.confidential'])
    expect(dimResult.dimensionTags['builtin.file_source']).toBeUndefined()
  })

  it('gracefully degrades to no-op on tier3_deterministic_fallback and thrown errors', async () => {
    const fallbackPort = createMockPort(async () => ({
      tier: 'tier3_deterministic_fallback',
      degradeChain: [
        {
          from: 'tier2_cpu_onnx',
          to: 'tier3_deterministic_fallback',
          reason: 'MODEL_NOT_INSTALLED'
        }
      ],
      answers: {}
    }))

    const ctx1: any = {
      fileName: 'code.ts',
      groundTruthTags: [{ tagValue: 'ts_tag', confidence: 0.45, source: 'keyword' }]
    }
    const r1 = await runDecisionTaxonomyReconciliation({
      preflightContext: ctx1,
      fileGroup: 'code',
      port: fallbackPort,
      isReady: () => true
    })
    expect(r1.executed).toBe(true)
    expect(r1.reason).toBe('tier3_fallback')
    expect(ctx1.groundTruthTags).toHaveLength(1)

    const errorPort = createMockPort(async () => {
      throw new Error('simulated onnx crash')
    })
    const ctx2: any = {
      fileName: 'notes.md',
      groundTruthTags: [{ tagValue: 'md_tag', confidence: 0.45, source: 'keyword' }]
    }
    const r2 = await runDecisionTaxonomyReconciliation({
      preflightContext: ctx2,
      fileGroup: 'text',
      port: errorPort,
      isReady: () => true
    })
    expect(r2.executed).toBe(false)
    expect(r2.reason).toBe('timeout_or_error')
    expect(ctx2.groundTruthTags).toHaveLength(1)
  })
})
