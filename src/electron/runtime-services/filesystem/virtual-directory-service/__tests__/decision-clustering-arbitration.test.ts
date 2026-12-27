import { describe, it, expect, vi, beforeEach } from 'vitest'
import '../../../../../../pro/tests/mocks/electron-mock'
import Database from 'better-sqlite3'

const mockIsReady = vi.fn<() => boolean>()
const mockCachingPort = { batchEvaluate: vi.fn() }
const mockArbitrateEdgeClusterMerges = vi.fn()

vi.mock('@runtime/ai/decision-runtime-singleton', () => ({
  getDecisionRuntimeSingleton: () => ({
    isReady: mockIsReady,
    cachingPort: mockCachingPort
  })
}))

vi.mock('@runtime/clustering/decision-clustering-arbiter', () => ({
  arbitrateEdgeClusterMerges: (...args: unknown[]) => mockArbitrateEdgeClusterMerges(...args)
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
      results: [
        { pairId: 'merge_0_1', mergeApproved: true },
        { pairId: 'merge_1_2', mergeApproved: true }
      ]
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
