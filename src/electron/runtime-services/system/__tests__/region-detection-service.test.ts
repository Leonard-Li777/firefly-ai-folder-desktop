// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { logger } from '@firefly/shared'

vi.mock('electron', () => ({
  app: {
    getLocale: vi.fn(() => 'zh-CN'),
    getPath: vi.fn(() => '/tmp/userData')
  },
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('@firefly/server', () => ({
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://cn.supabase.example.com'
  }
}))

import {
  RegionDetectionService,
  resolveTimezoneRegion,
  isAuthenticEndpointResponse,
  type ProbeResponseLike
} from '../region-detection-service'
import { _resetCachedInfoForTesting } from '../../../main/worktree-env'

function makeRes(status: number, headers: Record<string, string> = {}): ProbeResponseLike {
  const lower = new Map<string, string>()
  for (const [k, v] of Object.entries(headers)) {
    lower.set(k.toLowerCase(), v)
  }
  return {
    status,
    headers: {
      get: (name: string) => lower.get(name.toLowerCase()) ?? null
    }
  }
}

describe('Ticket 03 · RegionDetectionService 并发网络探针', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetCachedInfoForTesting()
  })

  describe('时区白名单与港澳台 locale 纠偏', () => {
    it('仅中国大陆 5 时区归 cn，Asia/Shanghai + zh-HK/MO/TW 纠偏为 intl', () => {
      expect(resolveTimezoneRegion('Asia/Shanghai', 'zh-CN')).toBe('cn')
      expect(resolveTimezoneRegion('Asia/Chongqing', 'zh-CN')).toBe('cn')
      expect(resolveTimezoneRegion('Asia/Urumqi', 'zh-CN')).toBe('cn')
      expect(resolveTimezoneRegion('Asia/Shanghai', 'zh-HK')).toBe('intl')
      expect(resolveTimezoneRegion('Asia/Shanghai', 'zh-MO')).toBe('intl')
      expect(resolveTimezoneRegion('Asia/Shanghai', 'zh-TW')).toBe('intl')
      expect(resolveTimezoneRegion('Asia/Hong_Kong', 'zh-CN')).toBe('intl')
      expect(resolveTimezoneRegion('Asia/Taipei', 'zh-CN')).toBe('intl')
      expect(resolveTimezoneRegion('America/New_York', 'en-US')).toBe('intl')
      expect(resolveTimezoneRegion('UTC', 'en-US')).toBe('intl')
    })
  })

  describe('5 种仲裁组合与两条不变量', () => {
    it('覆盖离线 / 仅国内通 / 仅海外通 / 双通+北京时区 / 双通+海外时区', async () => {
      const okCn = makeRes(200, { 'content-type': 'application/json', 'cf-ray': 'abc-cn' })
      const okIntl = makeRes(200, {
        'content-type': 'application/json',
        'x-github-request-id': 'req-1'
      })

      // 1. 离线
      const svc1 = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        fetchFn: vi.fn().mockRejectedValue(new Error('ENOTFOUND'))
      })
      const r1 = await svc1.probe()
      expect(r1).toMatchObject({
        online: false,
        cnReachable: false,
        intlReachable: false,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn'
      })

      // 2. 仅国内通（即使在海外时区也应仲裁为 cn）
      const svc2 = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'America/Los_Angeles',
        getLocale: () => 'en-US',
        fetchFn: vi.fn(async url => {
          if (url.includes('cn.example.com')) return okCn
          throw new Error('ECONNREFUSED')
        })
      })
      const r2 = await svc2.probe()
      expect(r2).toMatchObject({
        online: true,
        cnReachable: true,
        intlReachable: false,
        timezoneRegion: 'intl',
        rawTimeZone: 'America/Los_Angeles',
        suggestedRegion: 'cn'
      })

      // 3. 仅海外通（即使在北京时区也应仲裁为 intl）
      const svc3 = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        fetchFn: vi.fn(async url => {
          if (url.includes('github.com')) return okIntl
          throw new Error('ECONNREFUSED')
        })
      })
      const r3 = await svc3.probe()
      expect(r3).toMatchObject({
        online: true,
        cnReachable: false,
        intlReachable: true,
        timezoneRegion: 'cn',
        suggestedRegion: 'intl'
      })

      // 4. 双通 + 北京时区 -> cn
      const svc4 = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        fetchFn: vi.fn(async url => (url.includes('cn.example.com') ? okCn : okIntl))
      })
      const r4 = await svc4.probe()
      expect(r4).toMatchObject({
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn',
        suggestedRegion: 'cn'
      })

      // 5. 双通 + 海外时区 -> intl
      const svc5 = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Europe/London',
        getLocale: () => 'en-GB',
        fetchFn: vi.fn(async url => (url.includes('cn.example.com') ? okCn : okIntl))
      })
      const r5 = await svc5.probe()
      expect(r5).toMatchObject({
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'intl',
        suggestedRegion: 'intl'
      })
    })
  })

  describe('Captive Portal 防误判与 405 回退 GET', () => {
    it('跨域 302 与 200 text/html 均判 online: false，405 自动回退 GET 一次', async () => {
      // 跨域 302 劫持
      expect(
        isAuthenticEndpointResponse(
          'https://api.github.com',
          makeRes(302, { location: 'http://portal.hotel-wifi.local/login' })
        )
      ).toBe(false)
      // 200 HTML 门户页
      expect(
        isAuthenticEndpointResponse(
          'https://api.github.com',
          makeRes(200, { 'content-type': 'text/html; charset=utf-8' })
        )
      ).toBe(false)
      // 同域重定向放行
      expect(
        isAuthenticEndpointResponse(
          'https://download.iocn.cn/a',
          makeRes(302, { location: 'https://cdn.iocn.cn/b' })
        )
      ).toBe(true)

      const fetchCaptive = vi.fn(async url => {
        if (url.includes('cn.example.com')) {
          return makeRes(302, { location: 'https://captive.campus.net/auth' })
        }
        return makeRes(200, { 'content-type': 'text/html' })
      })
      const svcCaptive = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        fetchFn: fetchCaptive
      })
      const captiveRes = await svcCaptive.probe()
      expect(captiveRes.online).toBe(false)
      expect(captiveRes.cnReachable).toBe(false)
      expect(captiveRes.intlReachable).toBe(false)

      // 405 回退 GET 一次
      const methods: string[] = []
      const svcFallback = new RegionDetectionService({
        cnEndpoints: [],
        intlEndpoints: ['https://api.github.com'],
        fetchFn: vi.fn(async (_url, init) => {
          methods.push(init.method)
          if (init.method === 'HEAD') return makeRes(405)
          return makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': 'ok' })
        })
      })
      const fbRes = await svcFallback.probe()
      expect(methods).toEqual(['HEAD', 'GET'])
      expect(fbRes.online).toBe(true)
      expect(fbRes.intlReachable).toBe(true)
    })
  })

  describe('超时熔断、离线 TTL=0、在线 60s 缓存与 force: true 单飞复用', () => {
    it('双侧均超 1500ms 时 AbortController 熔断并返回 timeoutOccurred: true、online: false', async () => {
      const svc = new RegionDetectionService({
        cnEndpoints: ['https://cn.example.com/health'],
        intlEndpoints: ['https://api.github.com'],
        timeoutMs: 30,
        fetchFn: vi.fn(
          (_url, init) =>
            new Promise<ProbeResponseLike>((_resolve, reject) => {
              init.signal.addEventListener('abort', () => {
                const err = new Error('Aborted')
                err.name = 'AbortError'
                reject(err)
              })
            })
        )
      })
      const res = await svc.probe()
      expect(res.online).toBe(false)
      expect(res.timeoutOccurred).toBe(true)
    })

    it('离线结果 TTL=0 每次重探；在线结果 60s 缓存命中不触发 fetch；force: true 跳过缓存但复用在途探测', async () => {
      let currentTime = 1_000_000
      let callCount = 0
      let shouldFail = true

      const fetchFn = vi.fn(async () => {
        callCount += 1
        if (shouldFail) throw new Error('OFFLINE')
        return makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': '1' })
      })

      const svc = new RegionDetectionService({
        cnEndpoints: [],
        intlEndpoints: ['https://api.github.com'],
        now: () => currentTime,
        onlineCacheTtlMs: 60_000,
        fetchFn
      })

      // 1. 离线结果 TTL=0：连续两次调用均真实触发 fetch
      const off1 = await svc.probe()
      expect(off1.online).toBe(false)
      const off2 = await svc.probe()
      expect(off2.online).toBe(false)
      expect(callCount).toBe(2)

      // 2. 恢复在线：60s 内命中缓存不触发 fetch
      shouldFail = false
      const on1 = await svc.probe()
      expect(on1.online).toBe(true)
      expect(callCount).toBe(3)

      currentTime += 30_000
      const onCached = await svc.probe()
      expect(onCached).toBe(on1)
      expect(callCount).toBe(3)

      // 3. force: true 跳过缓存，且并发调用复用同一在途探测
      let releaseSlow!: () => void
      const slowFetch = vi.fn(
        () =>
          new Promise<ProbeResponseLike>(resolve => {
            releaseSlow = () =>
              resolve(
                makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': '2' })
              )
          })
      )
      svc._configureForTesting({
        cnEndpoints: [],
        intlEndpoints: ['https://api.github.com'],
        now: () => currentTime,
        onlineCacheTtlMs: 60_000,
        fetchFn: slowFetch
      })

      const p1 = svc.probe({ force: true })
      const p2 = svc.probe({ force: true })
      expect(slowFetch).toHaveBeenCalledTimes(1)
      releaseSlow()
      const [res1, res2] = await Promise.all([p1, p2])
      expect(res1).toBe(res2)
      expect(res1.online).toBe(true)
    })

    it('Ticket 05 (v1.9.1): EdgeOne 响应头验真放行 200 text/plain，并拦截 text/html、5xx 与跨域 302', () => {
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(200, { 'content-type': 'text/plain', 'eo-log-uuid': 'eo-123' })
        )
      ).toBe(true)
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(200, { 'content-type': 'text/plain', 'eo-cache-status': 'HIT' })
        )
      ).toBe(true)
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(200, { 'content-type': 'text/plain', 'x-nws-log-uuid': 'nws-456' })
        )
      ).toBe(true)
      // Captive Portal text/html 即使携带 EdgeOne 头也必须拦截
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(200, { 'content-type': 'text/html; charset=utf-8', 'eo-log-uuid': 'eo-123' })
        )
      ).toBe(false)
      // 5xx 与跨域 302 拦截
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(502, { 'content-type': 'text/plain', 'eo-log-uuid': 'eo-123' })
        )
      ).toBe(false)
      expect(
        isAuthenticEndpointResponse(
          'https://aifolder.iocn.cn/robots.txt',
          makeRes(302, { location: 'https://portal.hotel.example/login' })
        )
      ).toBe(false)
    })

    it('Ticket 05 (v1.9.1): probeRegionSide 首达短路取消同侧在途请求，零 unhandledRejection', async () => {
      let primaryAborted = false
      const fetchFn = vi.fn<ProbeFetchFn>((url, init) => {
        if (url.includes('download.iocn.cn')) {
          return new Promise<ProbeResponseLike>((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              primaryAborted = true
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            })
          })
        }
        if (url.includes('aifolder.iocn.cn')) {
          return Promise.resolve(
            makeRes(200, { 'content-type': 'text/plain', 'eo-log-uuid': 'eo-hit-1' })
          )
        }
        return Promise.resolve(
          makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': 'gh-1' })
        )
      })

      const svc = new RegionDetectionService({
        cnEndpoints: [
          'https://download.iocn.cn/firefly-ai-folder/latest.json',
          'https://aifolder.iocn.cn/robots.txt'
        ],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        timeoutMs: 2_000,
        fetchFn
      })

      const res = await svc.probe()
      expect(res.online).toBe(true)
      expect(res.cnReachable).toBe(true)
      expect(res.cnTimedOut).toBe(false)
      expect(primaryAborted).toBe(true)
    })

    it('Ticket 05 (v1.9.1): 仅本时区侧未超时才写入 60s 缓存（大陆常态缓存保留，Case 3 本侧超时 TTL=0 不缓存）', async () => {
      let currentTime = 1_000_000

      // 场景 A：大陆常态（tz=cn, cnReachable=true, intlTimedOut=true）-> 应写入 60s 缓存
      const cnNormalFetch = vi.fn<ProbeFetchFn>((url, init) => {
        if (url.includes('iocn.cn')) {
          return Promise.resolve(
            makeRes(200, { 'content-type': 'application/json', 'eo-log-uuid': 'cn-ok' })
          )
        }
        return new Promise<ProbeResponseLike>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const err = new Error('timeout')
            err.name = 'AbortError'
            reject(err)
          })
        })
      })
      const svcNormal = new RegionDetectionService({
        cnEndpoints: ['https://download.iocn.cn/firefly-ai-folder/latest.json'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        now: () => currentTime,
        timeoutMs: 30,
        onlineCacheTtlMs: 60_000,
        fetchFn: cnNormalFetch
      })

      const normalFirst = await svcNormal.probe()
      expect(normalFirst.online).toBe(true)
      expect(normalFirst.cnReachable).toBe(true)
      expect(normalFirst.intlTimedOut).toBe(true)
      expect(normalFirst.cnTimedOut).toBe(false)
      const callsAfterNormalFirst = cnNormalFetch.mock.calls.length

      currentTime += 5_000
      const normalSecond = await svcNormal.probe()
      expect(normalSecond).toBe(normalFirst)
      expect(cnNormalFetch.mock.calls.length).toBe(callsAfterNormalFirst)

      // 场景 B：Case 3 降级（tz=cn, cnReachable=false, cnTimedOut=true, intlReachable=true）-> TTL=0 不缓存
      const case3Fetch = vi.fn<ProbeFetchFn>((url, init) => {
        if (url.includes('iocn.cn')) {
          return new Promise<ProbeResponseLike>((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('cn timeout')
              err.name = 'AbortError'
              reject(err)
            })
          })
        }
        return Promise.resolve(
          makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': 'intl-ok' })
        )
      })
      const svcCase3 = new RegionDetectionService({
        cnEndpoints: ['https://download.iocn.cn/firefly-ai-folder/latest.json'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        now: () => currentTime,
        timeoutMs: 30,
        onlineCacheTtlMs: 60_000,
        fetchFn: case3Fetch
      })

      const case3First = await svcCase3.probe()
      expect(case3First.online).toBe(true)
      expect(case3First.cnReachable).toBe(false)
      expect(case3First.cnTimedOut).toBe(true)
      expect(case3First.intlReachable).toBe(true)
      const callsAfterCase3First = case3Fetch.mock.calls.length

      currentTime += 5_000
      await svcCase3.probe()
      // 必须重测，绝不命中缓存
      expect(case3Fetch.mock.calls.length).toBeGreaterThan(callsAfterCase3First)
    })

    it('AC-7: 生产与 DEV-SIM 并发探测日志将 tz 与 suggested 前置在 online 与 cnHitHost 之前且位于前 100 字符内', async () => {
      const infoMock = vi.mocked(logger.info)

      // 1. 生产路径
      const prodFetch = vi.fn<ProbeFetchFn>(url => {
        if (url.includes('iocn.cn')) {
          return Promise.resolve(
            makeRes(200, { 'content-type': 'application/json', 'eo-log-uuid': 'cn-ok' })
          )
        }
        return Promise.resolve(
          makeRes(200, { 'content-type': 'application/json', 'x-github-request-id': 'intl-ok' })
        )
      })
      const svcProd = new RegionDetectionService({
        cnEndpoints: ['https://download.iocn.cn/firefly-ai-folder/latest.json'],
        intlEndpoints: ['https://api.github.com'],
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN',
        fetchFn: prodFetch
      })
      await svcProd.probe()

      const prodLog = infoMock.mock.calls
        .map(args => String(args[1] ?? args[0]))
        .find(msg => msg.includes('[RegionProbe] 并发探测完成:'))
      expect(prodLog).toBeDefined()
      const prodTzIdx = prodLog!.indexOf('tz=Asia/Shanghai(zh-CN)->cn')
      const prodSuggestedIdx = prodLog!.indexOf('suggested=cn')
      const prodOnlineIdx = prodLog!.indexOf('online=true')
      const prodCnHitHostIdx = prodLog!.indexOf('cnHitHost=')
      expect(prodTzIdx).toBeGreaterThan(0)
      expect(prodSuggestedIdx).toBeGreaterThan(prodTzIdx)
      expect(prodOnlineIdx).toBeGreaterThan(prodSuggestedIdx)
      expect(prodCnHitHostIdx).toBeGreaterThan(prodOnlineIdx)
      expect(prodTzIdx).toBeLessThan(100)
      expect(prodSuggestedIdx).toBeLessThan(100)

      // 2. DEV-SIM 路径（不传 fetchFn，走 FF_DEV_REGION_SIM.probeSequence）
      infoMock.mockClear()
      const prevSim = process.env.FF_DEV_REGION_SIM
      process.env.FF_DEV_REGION_SIM = JSON.stringify({
        probeSequence: [{ cnReachable: true, intlReachable: true }]
      })
      try {
        const svcSim = new RegionDetectionService({
          getTimeZone: () => 'Asia/Shanghai',
          getLocale: () => 'zh-CN'
        })
        await svcSim.probe()

        const simLog = infoMock.mock.calls
          .map(args => String(args[1] ?? args[0]))
          .find(msg => msg.includes('[RegionProbe][DEV-SIM'))
        expect(simLog).toBeDefined()
        const simTzIdx = simLog!.indexOf('tz=Asia/Shanghai(zh-CN)->cn')
        const simSuggestedIdx = simLog!.indexOf('suggested=cn')
        const simOnlineIdx = simLog!.indexOf('online=true')
        expect(simTzIdx).toBeGreaterThan(0)
        expect(simSuggestedIdx).toBeGreaterThan(simTzIdx)
        expect(simOnlineIdx).toBeGreaterThan(simSuggestedIdx)
        expect(simTzIdx).toBeLessThan(100)
        expect(simSuggestedIdx).toBeLessThan(100)
      } finally {
        if (prevSim === undefined) {
          delete process.env.FF_DEV_REGION_SIM
        } else {
          process.env.FF_DEV_REGION_SIM = prevSim
        }
      }
    })
  })
})
