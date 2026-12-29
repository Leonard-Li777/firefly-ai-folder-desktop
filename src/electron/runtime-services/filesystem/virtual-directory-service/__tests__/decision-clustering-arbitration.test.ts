import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'

const mockIsReady = vi.fn<() => boolean>()
const mockCachingPort = {
  batchEvaluate: vi.fn(),
  batchEvaluateItems: vi.fn()
}
const mockArbitrateEdgeClusterMerges = vi.fn()
const mockClusterDocuments = vi.fn()

function buildBatchItemsResult(
  items: Array<{ itemId: string; questions: Array<{ id: string }> }>,
  batchResult: { tier: string; degradeChain: unknown[]; answers: Record<string, unknown> }
) {
  return Object.fromEntries(
    items.map(item => [
      item.itemId,
      {
        tier: batchResult.tier,
        degradeChain: batchResult.degradeChain,
        answers: Object.fromEntries(
          item.questions
            .filter(q => q.id in batchResult.answers)
            .map(q => [q.id, batchResult.answers[q.id]])
        )
      }
    ])
  )
}

vi.mock('@runtime/ai/decision-runtime-singleton', () => ({
  getDecisionRuntimeSingleton: () => ({
    isReady: mockIsReady,
    cachingPort: mockCachingPort
  })
}))

vi.mock('@runtime/clustering/decision-clustering-arbiter', async () => {
  const actual = await vi.importActual<
    typeof import('@runtime/clustering/decision-clustering-arbiter')
  >('@runtime/clustering/decision-clustering-arbiter')
  return {
    ...actual,
    arbitrateEdgeClusterMerges: (...args: unknown[]) => mockArbitrateEdgeClusterMerges(...args)
  }
})

vi.mock('@runtime/system/omni-service', () => ({
  omniService: {
    clusterDocuments: (...args: unknown[]) => mockClusterDocuments(...args)
  }
}))

vi.mock('@app/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import { SmartClusteringOrchestrator } from '@pro/smart-clustering/smart-clustering-orchestrator'

describe('SmartClusteringOrchestrator.arbitrateClustersWithDecision', () => {
  let orchestrator: SmartClusteringOrchestrator

  beforeEach(() => {
    vi.clearAllMocks()
    const db = new Database(':memory:')
    orchestrator = new SmartClusteringOrchestrator(db)
  })

  const buildResult = () => ({
    clusters: [
      { folderName: 'Cluster A', path: ['Cluster A'], fingerprints: ['fp_a1'] },
      { folderName: 'Cluster B', path: ['Cluster B'], fingerprints: ['fp_b1'] },
      { folderName: 'Cluster C', path: ['Cluster C'], fingerprints: ['fp_c1'] }
    ],
    unclassifiedFiles: [],
    otherFiles: [],
    durationMs: 12
  })

  const buildFpTagMap = () =>
    new Map<string, string[]>([
      ['fp_a1', ['invoice', 'finance', 'q1']],
      ['fp_b1', ['invoice', 'finance', 'q2']],
      ['fp_c1', ['invoice', 'finance', 'q3']]
    ])

  it('merges approved gray-zone pair without transitive cascade when DecisionRuntime is ready', async () => {
    mockIsReady.mockReturnValue(true)
    mockArbitrateEdgeClusterMerges.mockResolvedValue({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      results: [
        {
          pairId: 'merge_0_1',
          clusterAId: '0',
          clusterBId: '1',
          mergeApproved: true,
          route: 'auto',
          rankScore: 0.92,
          rankScoreKind: 'noul_probability',
          forbidTransitiveCascade: true
        },
        {
          pairId: 'merge_1_2',
          clusterAId: '1',
          clusterBId: '2',
          mergeApproved: true,
          route: 'auto',
          rankScore: 0.85,
          rankScoreKind: 'noul_probability',
          forbidTransitiveCascade: true
        },
        {
          pairId: 'merge_0_2',
          clusterAId: '0',
          clusterBId: '2',
          mergeApproved: false,
          route: 'auto',
          rankScore: 0.12,
          rankScoreKind: 'noul_probability',
          forbidTransitiveCascade: true
        }
      ],
      forbidTransitiveCascade: true
    })

    const input = buildResult()
    const out = await (orchestrator as any).arbitrateClustersWithDecision(input, buildFpTagMap())

    expect(mockArbitrateEdgeClusterMerges).toHaveBeenCalledTimes(1)
    expect(out.clusters).toHaveLength(2)
    expect(out.clusters[0].fingerprints).toEqual(['fp_a1', 'fp_b1'])
    expect(out.clusters[1].fingerprints).toEqual(['fp_c1'])
  })

  it('falls back to original clusters when DecisionRuntime is not ready', async () => {
    mockIsReady.mockReturnValue(false)

    const input = buildResult()
    const out = await (orchestrator as any).arbitrateClustersWithDecision(input, buildFpTagMap())

    expect(mockArbitrateEdgeClusterMerges).not.toHaveBeenCalled()
    expect(out).toBe(input)
  })

  it('falls back to original clusters when arbiter returns timeout/error fallback', async () => {
    mockIsReady.mockReturnValue(true)
    mockArbitrateEdgeClusterMerges.mockRejectedValue(new Error('decision timeout'))

    const input = buildResult()
    const out = await (orchestrator as any).arbitrateClustersWithDecision(input, buildFpTagMap())

    expect(mockArbitrateEdgeClusterMerges).toHaveBeenCalledTimes(1)
    expect(out).toBe(input)
  })
})

describe('SmartClusteringOrchestrator.rescueUnclassifiedFilesWithDecision', () => {
  let orchestrator: SmartClusteringOrchestrator

  beforeEach(() => {
    vi.clearAllMocks()
    const db = new Database(':memory:')
    orchestrator = new SmartClusteringOrchestrator(db)
  })

  const buildFileMap = () =>
    new Map<string, Array<{ id: number; name: string; path: string }>>([
      ['fp_u1', [{ id: 101, name: 'q1-invoice-2026.pdf', path: '/docs/q1-invoice-2026.pdf' }]],
      ['fp_u2', [{ id: 102, name: 'vacation-notes.txt', path: '/docs/vacation-notes.txt' }]],
      ['fp_u3', [{ id: 103, name: 'mystery.bin', path: '/docs/mystery.bin' }]]
    ])

  const buildFpTagMap = () =>
    new Map<string, string[]>([
      ['fp_fin_1', ['invoice', 'tax', 'receipt']],
      ['fp_code_1', ['typescript', 'react', 'build']],
      ['fp_u1', ['invoice', 'billing']],
      ['fp_u2', ['travel', 'notes']],
      ['fp_u3', ['unknown']]
    ])

  const buildResultWithOutliers = () => ({
    clusters: [
      { folderName: 'Finance', path: ['Finance'], fingerprints: ['fp_fin_1'] },
      { folderName: 'Code', path: ['Code'], fingerprints: ['fp_code_1'] }
    ],
    unclassifiedFiles: ['fp_u1', 'fp_u2', 'fp_u3'],
    otherFiles: [],
    durationMs: 15
  })

  it('moves high-confidence unclassified file into matching cluster and leaves escape/low-confidence files intact', async () => {
    mockIsReady.mockReturnValue(true)
    mockCachingPort.batchEvaluateItems.mockImplementation(async items =>
      buildBatchItemsResult(items, {
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          rescue_0: {
            questionId: 'rescue_0',
            type: 'choice',
            choiceKey: 'cluster_0',
            probabilities: { cluster_0: 0.86, cluster_1: 0.08, none_of_the_above: 0.06 },
            confidence: 0.86,
            route: 'auto'
          },
          rescue_1: {
            questionId: 'rescue_1',
            type: 'choice',
            choiceKey: 'cluster_1',
            probabilities: { cluster_0: 0.2, cluster_1: 0.55, none_of_the_above: 0.25 },
            confidence: 0.55,
            route: 'review'
          },
          rescue_2: {
            questionId: 'rescue_2',
            type: 'choice',
            choiceKey: 'none_of_the_above',
            probabilities: { cluster_0: 0.05, cluster_1: 0.05, none_of_the_above: 0.9 },
            confidence: 0.9,
            route: 'auto'
          }
        }
      })
    )

    const out = await orchestrator.rescueUnclassifiedFilesWithDecision(
      buildResultWithOutliers(),
      buildFileMap(),
      buildFpTagMap()
    )

    expect(mockCachingPort.batchEvaluateItems).toHaveBeenCalledTimes(1)
    expect(out.clusters[0].fingerprints).toEqual(['fp_fin_1', 'fp_u1'])
    expect(out.clusters[1].fingerprints).toEqual(['fp_code_1'])
    expect(out.unclassifiedFiles).toEqual(['fp_u2', 'fp_u3'])
  })

  it('keeps all unclassified files when DecisionRuntime is not ready', async () => {
    mockIsReady.mockReturnValue(false)
    const input = buildResultWithOutliers()

    const out = await orchestrator.rescueUnclassifiedFilesWithDecision(
      input,
      buildFileMap(),
      buildFpTagMap()
    )

    expect(mockCachingPort.batchEvaluateItems).not.toHaveBeenCalled()
    expect(out).toBe(input)
  })

  it('transparently falls back when batchEvaluate times out', async () => {
    mockIsReady.mockReturnValue(true)
    mockCachingPort.batchEvaluateItems.mockImplementation(
      () => new Promise(resolve => setTimeout(resolve, 200))
    )
    const input = buildResultWithOutliers()

    const out = await orchestrator.rescueUnclassifiedFilesWithDecision(
      input,
      buildFileMap(),
      buildFpTagMap(),
      undefined,
      { timeoutMs: 25 }
    )

    expect(mockCachingPort.batchEvaluateItems).toHaveBeenCalledTimes(1)
    expect(out).toBe(input)
  })

  it('does not auto-rescue high-confidence file when answer route is review', async () => {
    mockIsReady.mockReturnValue(true)
    mockCachingPort.batchEvaluateItems.mockImplementation(async items =>
      buildBatchItemsResult(items, {
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          rescue_0: {
            questionId: 'rescue_0',
            type: 'choice',
            choiceKey: 'cluster_0',
            probabilities: { cluster_0: 0.92, cluster_1: 0.05, none_of_the_above: 0.03 },
            confidence: 0.92,
            route: 'review'
          },
          rescue_1: {
            questionId: 'rescue_1',
            type: 'choice',
            choiceKey: 'cluster_1',
            probabilities: { cluster_0: 0.1, cluster_1: 0.85, none_of_the_above: 0.05 },
            confidence: 0.85,
            route: 'review'
          },
          rescue_2: {
            questionId: 'rescue_2',
            type: 'choice',
            choiceKey: 'none_of_the_above',
            probabilities: { cluster_0: 0.05, cluster_1: 0.05, none_of_the_above: 0.9 },
            confidence: 0.9,
            route: 'auto'
          }
        }
      })
    )
    const input = buildResultWithOutliers()

    const out = await orchestrator.rescueUnclassifiedFilesWithDecision(
      input,
      buildFileMap(),
      buildFpTagMap()
    )

    expect(mockCachingPort.batchEvaluateItems).toHaveBeenCalledTimes(1)
    expect(out).toBe(input)
    expect(out.unclassifiedFiles).toEqual(['fp_u1', 'fp_u2', 'fp_u3'])
  })

  it('preserves non-empty otherFiles in buildDirectoryStructure when unclassifiedFiles is empty', () => {
    const structure = (orchestrator as any).buildDirectoryStructure(
      {
        clusters: [{ folderName: 'Finance', path: ['Finance'], fingerprints: ['fp_fin_1'] }],
        unclassifiedFiles: [],
        otherFiles: ['fp_other_1', 'fp_other_2'],
        durationMs: 10
      },
      new Map<string, Array<{ id: number; name: string; path: string }>>([
        ['fp_fin_1', [{ id: 1, name: 'inv.pdf', path: '/inv.pdf' }]],
        ['fp_other_1', [{ id: 2, name: 'other1.txt', path: '/other1.txt' }]],
        ['fp_other_2', [{ id: 3, name: 'other2.txt', path: '/other2.txt' }]]
      ]),
      new Map<string, string[]>()
    )

    const allFileIds = structure.directories.flatMap((d: any) =>
      d.files.map((f: any) => f.fileId ?? f.id)
    )
    expect(allFileIds).toContain(2)
    expect(allFileIds).toContain(3)
  })
})

describe('SmartClusteringOrchestrator fast-path decision arbitration', () => {
  it('runs arbitrateClustersWithDecision and rescueUnclassifiedFilesWithDecision on session cache hit', async () => {
    vi.clearAllMocks()
    const db = new Database(':memory:')
    const orchestrator = new SmartClusteringOrchestrator(db)

    const fpTagMap = new Map<string, string[]>([
      ['fp_a1', ['invoice', 'finance', 'q1']],
      ['fp_b1', ['invoice', 'finance', 'q2']],
      ['fp_c1', ['code', 'typescript']],
      ['fp_u1', ['invoice', 'billing']]
    ])
    const fileMap = new Map<string, Array<{ id: number; name: string; path: string }>>([
      ['fp_a1', [{ id: 1, name: 'inv1.pdf', path: '/inv1.pdf' }]],
      ['fp_b1', [{ id: 2, name: 'inv2.pdf', path: '/inv2.pdf' }]],
      ['fp_c1', [{ id: 3, name: 'app.ts', path: '/app.ts' }]],
      ['fp_u1', [{ id: 4, name: 'inv3.pdf', path: '/inv3.pdf' }]]
    ])

    ;(orchestrator as any).sessionCache = {
      sessionKey: '1|ALL|0|0|classic_light|384|attr0|',
      cacheKey: 'ck_test',
      createdAt: Date.now(),
      fileMap,
      fpTagMap
    }

    mockClusterDocuments.mockResolvedValue({
      success: true,
      result: {
        clusters: [
          { folderName: 'Cluster A', path: ['Cluster A'], fingerprints: ['fp_a1'] },
          { folderName: 'Cluster B', path: ['Cluster B'], fingerprints: ['fp_b1'] },
          { folderName: 'Code', path: ['Code'], fingerprints: ['fp_c1'] }
        ],
        unclassifiedFiles: ['fp_u1'],
        otherFiles: [],
        durationMs: 5
      }
    })
    mockIsReady.mockReturnValue(true)
    mockArbitrateEdgeClusterMerges.mockResolvedValue({
      tier: 'tier2_cpu_onnx',
      degradeChain: [],
      results: [
        {
          pairId: 'merge_0_1',
          clusterAId: '0',
          clusterBId: '1',
          mergeApproved: true,
          route: 'auto',
          rankScore: 0.92,
          rankScoreKind: 'noul_probability',
          forbidTransitiveCascade: true
        }
      ],
      forbidTransitiveCascade: true
    })
    mockCachingPort.batchEvaluateItems.mockImplementation(async items =>
      buildBatchItemsResult(items, {
        tier: 'tier2_cpu_onnx',
        degradeChain: [],
        answers: {
          rescue_0: {
            questionId: 'rescue_0',
            type: 'choice',
            choiceKey: 'cluster_0',
            probabilities: { cluster_0: 0.9, cluster_1: 0.05, none_of_the_above: 0.05 },
            confidence: 0.9,
            route: 'auto'
          }
        }
      })
    )

    const outcome = await orchestrator.generateSchemeWithMeta(1)

    expect(outcome.ok).toBe(true)
    expect(mockClusterDocuments).toHaveBeenCalledTimes(1)
    expect(mockArbitrateEdgeClusterMerges).toHaveBeenCalledTimes(1)
    expect(mockCachingPort.batchEvaluateItems).toHaveBeenCalledTimes(1)
  })
})
