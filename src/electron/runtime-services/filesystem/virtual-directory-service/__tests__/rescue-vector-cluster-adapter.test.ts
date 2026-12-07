import { describe, it, expect, vi } from 'vitest'

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({ getValue: vi.fn() })
  }
}))
vi.mock('../../../system/omni-service', () => ({
  omniService: {
    isReady: vi.fn(() => true),
    clusterDocuments: vi.fn()
  }
}))
vi.mock('../../../../services/omni-client', () => ({
  omniClient: { getVectors: vi.fn() },
  ENCODER_FILTER_GEMMA: [3, 4]
}))

import { createRescueVectorClusterAdapter } from '../rescue-vector-cluster-adapter'
import { ENCODER_FILTER_GEMMA } from '../../../../services/omni-client'

function makeDocs(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    fingerprint: `fp_${i + 1}`,
    keywords: ['tag']
  }))
}

describe('createRescueVectorClusterAdapter', () => {
  it('AC-5: gemma_unified 档位仅保留 ENCODER_FILTER_GEMMA 合法向量并透传正确参数，无多余补算', async () => {
    const validEncoderId = ENCODER_FILTER_GEMMA[0]
    const getVectors = vi.fn(async (fps: string[]) => ({
      vectors: fps.map((fp, idx) => ({
        fileFingerprint: fp,
        encoderId: idx < 5 ? validEncoderId : 99999,
        vector: []
      }))
    }))
    const clusterDocuments = vi.fn(async () => ({
      success: true,
      result: {
        clusters: [{ fingerprints: ['fp_1', 'fp_2', 'fp_3'], folderName: '财务报表' }],
        unclassifiedFiles: ['fp_4', 'fp_5'],
        durationMs: 42
      }
    }))

    const adapter = createRescueVectorClusterAdapter({
      isOmniReady: () => true,
      getVectors: getVectors as any,
      clusterDocuments: clusterDocuments as any,
      getConfigValue: <T,>(key: string): T | undefined => {
        if (key === 'AI_EMBEDDING_PROFILE') return 'gemma_unified' as T
        if (key === 'EMBEDDING_MRL_DIMENSION') return 512 as T
        return undefined
      }
    })

    const res = await adapter({
      documents: makeDocs(8),
      maxClusterSize: 30,
      minClusterSize: 3,
      maxClusters: 25
    })

    expect(getVectors).toHaveBeenCalledTimes(1)
    expect(clusterDocuments).toHaveBeenCalledTimes(1)
    const [reqOpts, _timeout, skipEnsure] = clusterDocuments.mock.calls[0] as any[]
    expect(reqOpts.documents).toHaveLength(5)
    expect(reqOpts.embeddingProfile).toBe('gemma_unified')
    expect(reqOpts.embeddingDim).toBe(512)
    expect(reqOpts.maxDepth).toBe(1)
    expect(reqOpts.namingStrategy).toBe('keyword_consensus')
    expect(reqOpts.allowSingleFallbackCluster).toBe(false)
    expect(skipEnsure).toBe(true)
    expect(res?.clusters).toEqual([
      { fingerprints: ['fp_1', 'fp_2', 'fp_3'], topicHint: '财务报表' }
    ])
  })

  it('AC-6: Omni 离线不计入失败熔断；并发第 3 请求 fail-fast；连续 2 次失败进入 60s 冷却', async () => {
    let fakeNow = 100_000
    let ready = false
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstPending = new Promise<void>(r => {
      releaseFirst = r
    })
    const secondPending = new Promise<void>(r => {
      releaseSecond = r
    })

    let callIdx = 0
    const clusterDocuments = vi.fn(async () => {
      callIdx++
      if (callIdx === 1) {
        await firstPending
        return { success: true, result: { clusters: [] } }
      }
      if (callIdx === 2) {
        await secondPending
        return { success: true, result: { clusters: [] } }
      }
      return { success: false, error: 'boom' }
    })

    const adapter = createRescueVectorClusterAdapter({
      isOmniReady: () => ready,
      clusterDocuments: clusterDocuments as any,
      getConfigValue: <T,>() => undefined as T | undefined,
      now: () => fakeNow
    })

    // 1. 离线返回 null，不调 clusterDocuments 且不触发熔断
    expect(
      await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    ).toBeNull()
    expect(
      await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    ).toBeNull()
    expect(clusterDocuments).not.toHaveBeenCalled()

    // 2. 就绪后并发 2 个占位，第 3 个 fail-fast 返回 null 且不计失败
    ready = true
    const p1 = adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    const p2 = adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    const p3 = await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    expect(p3).toBeNull()
    expect(clusterDocuments).toHaveBeenCalledTimes(2)
    releaseFirst()
    releaseSecond()
    await Promise.all([p1, p2])

    // 3. 连续 2 次失败后进入 60s 冷却，冷却期内跳过 RPC
    await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    expect(clusterDocuments).toHaveBeenCalledTimes(4)

    fakeNow += 10_000
    const duringCooldown = await adapter({
      documents: makeDocs(5),
      maxClusterSize: 30,
      minClusterSize: 3,
      maxClusters: 25
    })
    expect(duringCooldown).toBeNull()
    expect(clusterDocuments).toHaveBeenCalledTimes(4)

    // 4. 冷却到期后仅 1 次失败不应立即再次冷却（需要重新累计 2 次失败）
    fakeNow += 60_000
    await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    expect(clusterDocuments).toHaveBeenCalledTimes(5)
    await adapter({ documents: makeDocs(5), maxClusterSize: 30, minClusterSize: 3, maxClusters: 25 })
    expect(clusterDocuments).toHaveBeenCalledTimes(6)
  })

  it('AC-7: 主动 AbortSignal 中断绝不污染熔断计数器', async () => {
    const controller = new AbortController()
    const clusterDocuments = vi.fn(async (_opts, _timeout, _skip, sig?: AbortSignal) => {
      if (sig) controller.abort()
      return null
    })

    const adapter = createRescueVectorClusterAdapter({
      isOmniReady: () => true,
      clusterDocuments: clusterDocuments as any,
      getConfigValue: <T,>() => undefined as T | undefined
    })

    // 主动中断 2 次，不应触发 60s 冷却
    await adapter({
      documents: makeDocs(5),
      maxClusterSize: 30,
      minClusterSize: 3,
      maxClusters: 25,
      signal: controller.signal
    })
    const c2 = new AbortController()
    c2.abort()
    await adapter({
      documents: makeDocs(5),
      maxClusterSize: 30,
      minClusterSize: 3,
      maxClusters: 25,
      signal: c2.signal
    })

    // 下一次正常请求仍能正常触达 clusterDocuments（证明未被冷却锁死）
    clusterDocuments.mockResolvedValueOnce({
      success: true,
      result: { clusters: [{ fingerprints: ['fp_1', 'fp_2', 'fp_3'], folderName: 'OK' }] }
    } as any)
    const okRes = await adapter({
      documents: makeDocs(5),
      maxClusterSize: 30,
      minClusterSize: 3,
      maxClusters: 25
    })
    expect(okRes?.clusters).toHaveLength(1)
  })
})
