// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'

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
  })
})
