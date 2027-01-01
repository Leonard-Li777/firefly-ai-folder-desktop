import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DimensionGroup, DimensionTag } from '@firefly/types'

const {
  mockOmniService,
  mockLoadPanClusterSnapshots,
  mockSavePanClusterSnapshots,
  mockLoadUserClusterOverrides,
  mockShouldTriggerFullRecluster,
  mockTryIncrementalCentroidAbsorb,
  mockSetPanClusterCacheEntry,
  mockLoadCachedTagEmbeddings
} = vi.hoisted(() => ({
  mockOmniService: {
    isReady: vi.fn(() => true),
    getGemmaTextState: vi.fn((): 'cold_uninitialized' | 'loaded' | 'idle_evicted' => 'loaded'),
    clusterDocuments: vi.fn(),
    createClusterSession: vi.fn(),
    appendClusterSession: vi.fn(),
    runClusterSession: vi.fn(),
    deleteClusterSession: vi.fn(() => Promise.resolve(true)),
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
  mockSetPanClusterCacheEntry: vi.fn(),
  mockLoadCachedTagEmbeddings: vi.fn(() => new Map<string, number[]>())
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
    loadCachedTagEmbeddings: (...args: any[]) => mockLoadCachedTagEmbeddings(...args),
    setPanClusterCacheEntry: (...args: any[]) => {
      mockSetPanClusterCacheEntry(...args)
      return actual.setPanClusterCacheEntry(...(args as [any, any]))
    }
  }
})

import {
  resolvePanClusterTimeoutMs,
  tagTreeQueryPanDomainSubsetMixin
} from '../tag-tree-query-pan-domain-subset'
import { fallbackClusterTags, fallbackClusterTagsAsync } from '../tag-tree-query-pan-helpers'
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

  it('自适应超时契约：docCount <= 100 严格保持 3000/6000ms，超基线后平滑递增且有上限', () => {
    expect(resolvePanClusterTimeoutMs('loaded', 3)).toBe(3000)
    expect(resolvePanClusterTimeoutMs('loaded', 100)).toBe(3000)
    expect(resolvePanClusterTimeoutMs('idle_evicted', 100)).toBe(6000)
    expect(resolvePanClusterTimeoutMs('loaded', 250)).toBe(7000)
    expect(resolvePanClusterTimeoutMs('loaded', 4000)).toBe(30000)
    expect(resolvePanClusterTimeoutMs('loaded', 50, true)).toBe(5000)
    expect(resolvePanClusterTimeoutMs('loaded', 2000, true)).toBe(25000)
  })

  it('大批量聚类 (>300 条) 自动走四段式流式预热会话并在 finally 清理会话，不塞入单次 clusterDocuments', async () => {
    mockOmniService.getGemmaTextState.mockReturnValue('loaded')
    const largeEmbMap = new Map<string, number[]>()
    const dummyVec = Array.from({ length: 384 }, (_, idx) => (idx === 0 ? 1 : 0))
    for (let i = 1; i <= 350; i += 1) {
      largeEmbMap.set(`tag-${i}`, dummyVec)
    }
    mockLoadCachedTagEmbeddings.mockReturnValueOnce(largeEmbMap)
    mockOmniService.createClusterSession.mockResolvedValueOnce({
      success: true,
      sessionId: 'sess-large-1',
      epoch: 1
    })
    mockOmniService.appendClusterSession.mockResolvedValue({ success: true })
    mockOmniService.runClusterSession.mockResolvedValueOnce({
      success: true,
      result: {
        clusters: [
          {
            folderName: '大批量流式簇',
            fingerprints: ['tag-1', 'tag-2']
          }
        ],
        durationMs: 1200
      }
    })

    const res = await host.clusterDomainTagSubset(
      dummyGroup,
      'image',
      makeTags(350),
      undefined,
      'ws-large'
    )

    expect(mockOmniService.clusterDocuments).not.toHaveBeenCalled()
    expect(mockOmniService.createClusterSession).toHaveBeenCalledTimes(1)
    expect(mockOmniService.appendClusterSession).toHaveBeenCalledTimes(2)
    // 校验 appendClusterSession 严格遵守 Rust SessionAppendRequest { sessionId, epoch, items: [{ fileId, ...doc }] } 契约
    const firstAppendReq = mockOmniService.appendClusterSession.mock.calls[0]?.[0]
    const secondAppendReq = mockOmniService.appendClusterSession.mock.calls[1]?.[0]
    expect(firstAppendReq).toMatchObject({ sessionId: 'sess-large-1', epoch: 1 })
    expect(firstAppendReq).not.toHaveProperty('documents')
    expect(Array.isArray(firstAppendReq.items)).toBe(true)
    expect(firstAppendReq.items).toHaveLength(200)
    expect(firstAppendReq.items[0]).toMatchObject({ fileId: -1, fingerprint: 'tag-1' })
    expect(secondAppendReq.items).toHaveLength(150)
    expect(secondAppendReq.items[0]).toMatchObject({ fileId: -201, fingerprint: 'tag-201' })
    expect(mockOmniService.runClusterSession).toHaveBeenCalledTimes(1)
    expect(mockOmniService.deleteClusterSession).toHaveBeenCalledWith('sess-large-1', 5000)
    expect(res.clusters[0]?.folderName).toBe('大批量流式簇')
  })

  it('fallbackClusterTagsAsync 与同步版 fallbackClusterTags 产出完全等价', async () => {
    const sampleTags: DimensionTag[] = [
      { tagValue: '项目方案一', code: 't1', fileCount: 3 } as DimensionTag,
      { tagValue: '项目方案二', code: 't2', fileCount: 2 } as DimensionTag,
      { tagValue: 'Rust Engine', code: 't3', fileCount: 1 } as DimensionTag,
      { tagValue: 'Rust Runtime', code: 't4', fileCount: 1 } as DimensionTag
    ]
    const syncRes = fallbackClusterTags(sampleTags, '内容标签')
    const asyncRes = await fallbackClusterTagsAsync(sampleTags, '内容标签')
    expect(asyncRes).toEqual(syncRes)
  })
})
