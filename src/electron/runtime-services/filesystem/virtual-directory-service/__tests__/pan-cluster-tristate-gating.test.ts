import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DimensionGroup, DimensionTag } from '@firefly/types'

const {
  mockOmniService,
  mockLoadPanClusterSnapshots,
  mockSavePanClusterSnapshots,
  mockLoadUserClusterOverrides,
  mockShouldTriggerFullRecluster,
  mockTryIncrementalCentroidAbsorb,
  mockSetPanClusterCacheEntry
} = vi.hoisted(() => ({
  mockOmniService: {
    isReady: vi.fn(() => true),
    getGemmaTextState: vi.fn((): 'cold_uninitialized' | 'loaded' | 'idle_evicted' => 'loaded'),
    clusterDocuments: vi.fn(),
    checkHealth: vi.fn(() => Promise.resolve(true)),
    batchEmbedText: vi.fn(() => Promise.resolve(null))
  },
  mockLoadPanClusterSnapshots: vi.fn(() => [] as any[]),
  mockSavePanClusterSnapshots: vi.fn(),
  mockLoadUserClusterOverrides: vi.fn(() => [] as any[]),
  mockShouldTriggerFullRecluster: vi.fn(() => true),
  mockTryIncrementalCentroidAbsorb: vi.fn((_snaps: any[], _active: string[]) => ({
    planClusters: [
      {
        clusterId: 'snap-1',
        folderName: '已有好快照',
        path: ['已有好快照'],
        fingerprints: ['tag-1', 'tag-2']
      }
    ],
    unmatchedNewKeys: ['tag-3', 'tag-4']
  })),
  mockSetPanClusterCacheEntry: vi.fn()
}))

vi.mock('../../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

vi.mock('../../../system/omni-service', () => ({
  omniService: mockOmniService
}))

vi.mock('../pan-cluster-persistence', async importOriginal => {
  const actual = await importOriginal<typeof import('../pan-cluster-persistence')>()
  return {
    ...actual,
    loadPanClusterSnapshots: (...args: any[]) => mockLoadPanClusterSnapshots(...args),
    savePanClusterSnapshots: (...args: any[]) => mockSavePanClusterSnapshots(...args),
    loadUserClusterOverrides: (...args: any[]) => mockLoadUserClusterOverrides(...args),
    shouldTriggerFullRecluster: (...args: any[]) => mockShouldTriggerFullRecluster(...args),
    tryIncrementalCentroidAbsorb: (...args: any[]) => mockTryIncrementalCentroidAbsorb(...args)
  }
})

vi.mock('../tag-tree-query-pan-helpers', async importOriginal => {
  const actual = await importOriginal<typeof import('../tag-tree-query-pan-helpers')>()
  return {
    ...actual,
    loadCachedTagEmbeddings: vi.fn(() => new Map<string, number[]>()),
    setPanClusterCacheEntry: (...args: any[]) => {
      mockSetPanClusterCacheEntry(...args)
      return actual.setPanClusterCacheEntry(...(args as [any, any]))
    }
  }
})

import { tagTreeQueryPanDomainSubsetMixin } from '../tag-tree-query-pan-domain-subset'
import { panDimensionClusterCache, inFlightClusterDomainMap } from '../tag-tree-query-pan-helpers'

function makeTags(count: number): DimensionTag[] {
  return Array.from({ length: count }, (_, idx) => ({
    code: `tag-${idx + 1}`,
    tagValue: `摄影主题${idx + 1}`,
    fileCount: 3
  })) as DimensionTag[]
}

const dummyGroup: DimensionGroup = {
  id: 'dim-topic',
  code: 'builtin.topic',
  name: '主题',
  tags: []
} as any

describe('Ticket 04 (S5): tag-tree-query-pan-domain-subset 三态门控、防覆写与动态超时', () => {
  const host = {
    db: {},
    clusterDomainTagSubset: tagTreeQueryPanDomainSubsetMixin.clusterDomainTagSubset
  }

  beforeEach(() => {
    panDimensionClusterCache.clear()
    inFlightClusterDomainMap.clear()
    vi.clearAllMocks()
    mockOmniService.isReady.mockReturnValue(true)
    mockOmniService.getGemmaTextState.mockReturnValue('loaded')
    mockOmniService.checkHealth.mockResolvedValue(true)
    mockLoadPanClusterSnapshots.mockReturnValue([])
    mockLoadUserClusterOverrides.mockReturnValue([])
    mockShouldTriggerFullRecluster.mockReturnValue(true)
  })

  it('后台 SWR：skipped: true 响应严禁调用 savePanClusterSnapshots 与二次 setPanClusterCacheEntry', async () => {
    mockLoadPanClusterSnapshots.mockReturnValue([
      {
        clusterId: 'snap-1',
        folderName: '已有好快照',
        memberTagKeys: ['tag-1', 'tag-2']
      }
    ])
    mockOmniService.getGemmaTextState.mockReturnValue('loaded')
    mockOmniService.clusterDocuments.mockResolvedValueOnce({
      success: true,
      skipped: true,
      reason: 'gemma_text_not_loaded',
      gemma_text_state: 'idle_evicted'
    })

    const tags = makeTags(4)
    const res = await host.clusterDomainTagSubset(dummyGroup, 'image', tags, undefined, 'ws-1')
    expect(res.clusters).toHaveLength(1)
    expect(res.clusters[0].folderName).toBe('已有好快照')

    // 等待后台 SWR Promise 结束
    await Promise.all(Array.from(inFlightClusterDomainMap.values()))
    await new Promise(r => setTimeout(r, 10))

    // 验证后台 SWR 携带 skipIfEvicted: true 与 5000ms 超时
    expect(mockOmniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const [reqOpts, timeoutMs, skipEnsure] = mockOmniService.clusterDocuments.mock.calls[0]
    expect(reqOpts.skipIfEvicted).toBe(true)
    expect(timeoutMs).toBe(5000)
    expect(skipEnsure).toBe(true)

    // 核心红线：skipped: true 严禁覆写快照或二次写缓存
    expect(mockSavePanClusterSnapshots).not.toHaveBeenCalled()
    // 仅有 SWR 首次读取时的 1 次缓存写入，后台 skipped 回调不得再次写入
    expect(mockSetPanClusterCacheEntry).toHaveBeenCalledTimes(1)
  })

  it('后台 SWR：idle_evicted / cold_uninitialized 状态下不触发后台重聚', async () => {
    mockLoadPanClusterSnapshots.mockReturnValue([
      {
        clusterId: 'snap-1',
        folderName: '已有好快照',
        memberTagKeys: ['tag-1', 'tag-2']
      }
    ])
    mockOmniService.getGemmaTextState.mockReturnValue('idle_evicted')

    await host.clusterDomainTagSubset(dummyGroup, 'image', makeTags(4), undefined, 'ws-2')
    expect(mockOmniService.clusterDocuments).not.toHaveBeenCalled()
  })

  it('前台同步聚类：cold_uninitialized 跳过 HTTP 直接走本地降级', async () => {
    mockOmniService.getGemmaTextState.mockReturnValue('cold_uninitialized')

    const res = await host.clusterDomainTagSubset(
      dummyGroup,
      'image',
      makeTags(4),
      undefined,
      'ws-3'
    )
    expect(mockOmniService.clusterDocuments).not.toHaveBeenCalled()
    expect(res).toBeDefined()
  })

  it('前台同步聚类：idle_evicted 使用 6000ms 超时且不带 skipIfEvicted，成功后回迁 loaded', async () => {
    let localState: 'cold_uninitialized' | 'loaded' | 'idle_evicted' = 'idle_evicted'
    mockOmniService.getGemmaTextState.mockImplementation(() => localState)
    mockOmniService.clusterDocuments.mockImplementationOnce(async () => {
      // 模拟 OmniService.clusterDocuments 内部收到非跳过成功响应后回迁本地状态为 loaded
      localState = 'loaded'
      return {
        success: true,
        gemma_text_state: 'loaded',
        result: {
          clusters: [
            {
              folderName: '重载成功簇',
              fingerprints: ['tag-1', 'tag-2']
            }
          ],
          durationMs: 950
        }
      }
    })

    const res = await host.clusterDomainTagSubset(
      dummyGroup,
      'image',
      makeTags(3),
      undefined,
      'ws-4'
    )
    expect(mockOmniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const [reqOpts, timeoutMs, skipEnsure] = mockOmniService.clusterDocuments.mock.calls[0]
    expect(reqOpts.skipIfEvicted).toBeUndefined()
    expect(timeoutMs).toBe(6000)
    expect(skipEnsure).toBe(true)
    expect(localState).toBe('loaded')
    expect(res.clusters[0]?.folderName).toBe('重载成功簇')
  })

  it('前台同步聚类：loaded 态超时回退本地降级并触发 fire-and-forget /health 刷新', async () => {
    mockOmniService.getGemmaTextState.mockReturnValue('loaded')
    // clusterDocuments 超时 abort 返回 null
    mockOmniService.clusterDocuments.mockResolvedValueOnce(null)

    await host.clusterDomainTagSubset(dummyGroup, 'image', makeTags(3), undefined, 'ws-5')

    expect(mockOmniService.clusterDocuments).toHaveBeenCalledTimes(1)
    const [, timeoutMs] = mockOmniService.clusterDocuments.mock.calls[0]
    expect(timeoutMs).toBe(3000)
    expect(mockOmniService.checkHealth).toHaveBeenCalledTimes(1)
  })
})
