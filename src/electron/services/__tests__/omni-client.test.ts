import { describe, it, expect, vi, beforeEach } from 'vitest'
import { OmniClient } from '../omni-client'

// 模拟 omniService
// 注意：mock 路径必须与 omni-client.ts 中 import 的模块解析到同一文件，
// 故这里相对 __tests__ 目录写作 ../../runtime-services/system/omni-service。
vi.mock('../../runtime-services/system/omni-service', () => ({
  omniService: {
    isReady: vi.fn().mockReturnValue(true),
    ensureRunning: vi.fn().mockResolvedValue(true),
    // getTaxonomyTree 前置快速探活：未就绪时不得阻塞等待冷启动（见下方护栏用例）
    checkHealth: vi.fn().mockResolvedValue(true),
    start: vi.fn().mockResolvedValue(true),
    getBaseUrl: vi.fn().mockReturnValue('http://127.0.0.1:39281')
  }
}))

describe('OmniClient Taxonomy Tree API 契约测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    OmniClient.getInstance().clearTaxonomyTreeCache(true)
  })

  it('getTaxonomyTree 构造的 URL 查询参数中不得存在重复的 dbPath/db_path 别名冲突', async () => {
    let capturedUrl = ''
    global.fetch = vi.fn().mockImplementation((url: string) => {
      capturedUrl = url
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          locale: 'zh-CN',
          rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
          totalNodes: 1
        })
      })
    })

    const client = OmniClient.getInstance()
    const testDbPath = 'C:\\test\\firefly.db'
    const res = await client.getTaxonomyTree('zh-CN', undefined, testDbPath, {
      workspaceId: 101,
      directoryPrefix: 'D:\\Music',
      includeFiles: true
    })

    expect(res).not.toBeNull()
    expect(res?.rootNodes).toHaveLength(1)

    // 解析发出的 URL
    const parsedUrl = new URL(capturedUrl)
    expect(parsedUrl.pathname).toBe('/api/v1/taxonomy/tree')

    const params = parsedUrl.searchParams
    // 验证 dbPath 存在且为唯一，严禁出现 db_path 导致 Rust Serde 报 duplicate field (HTTP 400)
    expect(params.get('dbPath')).toBe(testDbPath)
    expect(params.get('db_path')).toBeNull()

    // 验证其他参数统一为 camelCase
    expect(params.get('workspaceId')).toBe('101')
    expect(params.get('workspace_id')).toBeNull()

    expect(params.get('directoryPrefix')).toBe('D:\\Music')
    expect(params.get('directory_prefix')).toBeNull()

    expect(params.get('includeFiles')).toBe('true')
    expect(params.get('include_files')).toBeNull()

    // 验证参数键集合无任何重复项
    const keys = Array.from(params.keys())
    const uniqueKeys = new Set(keys)
    expect(keys.length).toBe(uniqueKeys.size)
  })

  it('并发多次调用 getTaxonomyTree 应自动合并在途请求 (Singleflight)，仅发起 1 次底层 HTTP 请求', async () => {
    const calledUrls: string[] = []
    global.fetch = vi.fn().mockImplementation((url: string) => {
      calledUrls.push(url)
      // 模拟 50ms 网络延迟
      return new Promise(resolve => {
        setTimeout(() => {
          resolve({
            ok: true,
            status: 200,
            json: async () => ({
              locale: 'zh-CN',
              rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
              totalNodes: 1
            })
          })
        }, 50)
      })
    })

    const client = OmniClient.getInstance()
    // 模拟 8 个并发组件同时触发 getTaxonomyTree
    const promises = Array.from({ length: 8 }).map(() =>
      client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', {
        workspaceId: 101,
        directoryPrefix: 'D:\\Music'
      })
    )

    const results = await Promise.all(promises)

    // 8 个结果全部成功且内容一致
    expect(results).toHaveLength(8)
    for (const r of results) {
      expect(r?.rootNodes).toHaveLength(1)
      expect(r?.rootNodes[0].code).toBe('builtin.file_type')
    }

    // 关键断言：即使并发 8 次触发，由于 In-Flight Request Coalescing，底层 /api/v1/taxonomy/tree HTTP 请求严格只有 1 次
    const treeCalls = calledUrls.filter(u => u.includes('/api/v1/taxonomy/tree'))
    expect(treeCalls).toHaveLength(1)
  })

  it('Omni 未就绪时 getTaxonomyTree 不得阻塞等待冷启动：立即降级返回 null 并触发后台预热', async () => {
    const { omniService } = await import('../../runtime-services/system/omni-service')
    ;(omniService.checkHealth as any).mockResolvedValueOnce(false)

    let fetchCalled = false
    global.fetch = vi.fn().mockImplementation(() => {
      fetchCalled = true
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ locale: 'zh-CN', rootNodes: [], totalNodes: 0 })
      })
    })

    const client = OmniClient.getInstance()
    const res = await client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db')

    // 降级返回空树，且未发起树请求（即未走 ensureRunning 的 40s 冷启动探活链路）
    expect(res).toBeNull()
    expect(fetchCalled).toBe(false)
    // 后台预热必须被触发，保证引擎就绪后受控维度树可被重取
    expect(omniService.start).toHaveBeenCalled()
  })

  it('软失效 clearTaxonomyTreeCache() 强制拉取新树，但失败时保留历史缓存兜底且不破坏在途 Singleflight', async () => {
    let callCount = 0
    global.fetch = vi.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            locale: 'zh-CN',
            rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
            totalNodes: 10
          })
        })
      }
      if (callCount === 2) {
        // 模拟新文件分析后第二次请求成功返回更新后的树
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            locale: 'zh-CN',
            rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
            totalNodes: 15
          })
        })
      }
      // 第三次及后续模拟超时/网络错误
      return Promise.reject(new Error('The operation was aborted due to timeout'))
    })

    const client = OmniClient.getInstance()
    const opts = { workspaceId: 9, showMissing: false }

    const res1 = await client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', opts)
    expect(res1?.totalNodes).toBe(10)

    // 软失效：强制下次拉取新树（新文件分析后刷新）
    client.clearTaxonomyTreeCache()
    const res2 = await client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', opts)
    expect(res2?.totalNodes).toBe(15)
    expect(res2?._fromStaleCache).toBeFalsy()

    // 再次软失效后遭遇超时：必须降级返回最近一次健康树(totalNodes=15)并标记 _fromStaleCache=true，绝不跌成 null 导致分类树塌缩
    client.clearTaxonomyTreeCache()
    const res3 = await client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', opts)
    expect(res3?.totalNodes).toBe(15)
    expect(res3?._fromStaleCache).toBe(true)
  })

  it('clearTaxonomyTreeCache(true) 硬重置递增 epoch：重置前在途旧请求返回后不得回写污染新缓存', async () => {
    const client = OmniClient.getInstance()
    client.clearTaxonomyTreeCache(true)

    let resolveSlowFetch!: (value: any) => void
    const slowFetchPromise = new Promise(resolve => {
      resolveSlowFetch = resolve
    })

    let fetchCount = 0
    global.fetch = vi.fn().mockImplementation(() => {
      fetchCount += 1
      if (fetchCount === 1) {
        return slowFetchPromise
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          locale: 'zh-CN',
          rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
          totalNodes: 99
        })
      })
    })

    const opts = { workspaceId: 2, showMissing: true }
    const pOld = client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', opts)
    // 等待 microtask 让 pOld 真正进入 fetch 阶段
    await new Promise(r => setTimeout(r, 10))

    // 数据库重置触发 hard=true
    client.clearTaxonomyTreeCache(true)

    // 旧请求此刻返回 totalNodes=11：虽然 pOld 自身可解析，但绝不能写入新 epoch 的缓存
    resolveSlowFetch({
      ok: true,
      status: 200,
      json: async () => ({
        locale: 'zh-CN',
        rootNodes: [{ code: 'builtin.file_type', name: '文件类型', children: [] }],
        totalNodes: 11
      })
    })
    const oldRes = await pOld
    expect(oldRes?.totalNodes).toBe(11)

    // 紧接着的新请求必须穿透并发起第 2 次 fetch 获取新库数据(totalNodes=99)，而非命中旧缓存(11)
    const freshRes = await client.getTaxonomyTree('zh-CN', undefined, 'C:\\test\\firefly.db', opts)
    expect(fetchCount).toBe(2)
    expect(freshRes?.totalNodes).toBe(99)
  })
})

describe('OmniClient searchFastFs API 契约测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Omni 未就绪时 searchFastFs 立即返回 null，触发后台预热且不发起 fetch', async () => {
    const { omniService } = await import('../../runtime-services/system/omni-service')
    ;(omniService.isReady as any).mockReturnValue(false)

    let fetchCalled = false
    global.fetch = vi.fn().mockImplementation(() => {
      fetchCalled = true
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ items: [], count: 0, durationMs: 1 })
      })
    })

    const client = OmniClient.getInstance()
    const res = await client.searchFastFs('D:\\workspace', 'test', 50)

    expect(res).toBeNull()
    expect(fetchCalled).toBe(false)
    expect(omniService.ensureRunning).toHaveBeenCalled()
  })

  it('Omni 已就绪时 searchFastFs 成功直通发起 fetch (bypassEnsureRunning: true) 并在短超时内返回结果', async () => {
    const { omniService } = await import('../../runtime-services/system/omni-service')
    ;(omniService.isReady as any).mockReturnValue(true)

    let capturedUrl = ''
    global.fetch = vi.fn().mockImplementation((url: string) => {
      capturedUrl = url
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          items: [{ path: 'D:\\workspace\\test.txt', name: 'test.txt', score: 100 }],
          count: 1,
          durationMs: 5
        })
      })
    })

    const client = OmniClient.getInstance()
    const res = await client.searchFastFs('D:\\workspace', 'test', 50)

    expect(res).not.toBeNull()
    expect(res?.items).toHaveLength(1)
    expect(res?.items[0].name).toBe('test.txt')

    const parsedUrl = new URL(capturedUrl)
    expect(parsedUrl.pathname).toBe('/api/v1/search/fs')
    expect(parsedUrl.searchParams.get('dir')).toBe('D:\\workspace')
    expect(parsedUrl.searchParams.get('q')).toBe('test')
    expect(parsedUrl.searchParams.get('limit')).toBe('50')
  })

  describe('tagText 6 态权威映射契约测试', () => {
    const basePayload = {
      fileFingerprint: 'fp-retag-1',
      text: '科技论文报告摘要',
      allowNewTags: true,
      excludeNames: [],
      sourceKind: 'document' as const,
      mediaKind: 'document' as const
    }

    it('支持 6 态权威优先级映射（success_with_tags / authoritative_empty / no_replacement / degraded / failed / aborted）', async () => {
      const client = OmniClient.getInstance()

      // 1. aborted (signal 预先中止)
      const ac = new AbortController()
      ac.abort('user-cancel')
      expect(await client.tagText(basePayload, 5000, ac.signal)).toEqual({
        ok: false,
        status: 'aborted',
        items: []
      })

      // 2. failed (HTTP 500)
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        headers: new Headers()
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: false,
        status: 'failed',
        items: []
      })

      // 3. degraded (x-omni-tag-degraded 缺失或为 true)
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'x-omni-tag-degraded': 'true',
          'x-omni-tag-gate-evaluated': 'false'
        }),
        json: async () => [{ code: 'omw.1', name: '科技' }]
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: false,
        status: 'degraded',
        items: [{ code: 'omw.1', name: '科技' }]
      })

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => []
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: false,
        status: 'degraded',
        items: []
      })

      // 4. no_replacement (Gate-Evaluated=false 或 allowNewTags=false)
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'x-omni-tag-degraded': 'false',
          'x-omni-tag-gate-evaluated': 'false'
        }),
        json: async () => [{ code: 'omw.1', name: '科技' }]
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: false,
        status: 'no_replacement',
        items: [{ code: 'omw.1', name: '科技' }]
      })

      // 5. success_with_tags
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'x-omni-tag-degraded': 'false',
          'x-omni-tag-gate-evaluated': 'true'
        }),
        json: async () => [{ code: '_ext.1', name: '深度学习' }]
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: true,
        status: 'success_with_tags',
        items: [{ code: '_ext.1', name: '深度学习' }]
      })

      // 6. authoritative_empty
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({
          'x-omni-tag-degraded': 'false',
          'x-omni-tag-gate-evaluated': 'true'
        }),
        json: async () => []
      })
      expect(await client.tagText(basePayload, 5000)).toEqual({
        ok: true,
        status: 'authoritative_empty',
        items: []
      })
    })
  })

  describe('getVectors 启动期未就绪防告警风暴守卫', () => {
    it('Omni 未就绪时 getVectors 应直接短路返回 null，不发起 HTTP 请求且不输出 WARN', async () => {
      const { logger } = await import('@firefly/shared')
      const { omniService } = await import('../../runtime-services/system/omni-service')
      ;(omniService.isReady as any).mockReturnValueOnce(false)
      const fetchSpy = vi.fn()
      global.fetch = fetchSpy as any
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      try {
        const client = OmniClient.getInstance()
        const res = await client.getVectors(['fp-1', 'fp-2'], 384, 5000)
        expect(res).toBeNull()
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(warnSpy).not.toHaveBeenCalled()
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('getVectors 在途时若 Omni 变为未就绪导致 fetch failed 应降级为 debug，就绪态真实异常仍输出 WARN', async () => {
      const { logger } = await import('@firefly/shared')
      const { omniService } = await import('../../runtime-services/system/omni-service')
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

      try {
        const client = OmniClient.getInstance()

        // 1. 入口就绪、在途期间变为未就绪 -> 降级为 debug，不输出 WARN
        ;(omniService.isReady as any).mockReturnValueOnce(true).mockReturnValueOnce(false)
        global.fetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')) as any
        expect(await client.getVectors(['fp-1'], 384, 5000)).toBeNull()
        expect(warnSpy).not.toHaveBeenCalled()

        // 2. 全程就绪态下真实异常 -> 保留 WARN 告警
        ;(omniService.isReady as any).mockReturnValue(true)
        global.fetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')) as any
        expect(await client.getVectors(['fp-1'], 384, 5000)).toBeNull()
        expect(warnSpy).toHaveBeenCalledTimes(1)
      } finally {
        warnSpy.mockRestore()
      }
    })
  })
})
