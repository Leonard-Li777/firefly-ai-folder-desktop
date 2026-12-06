// @vitest-environment node
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getLocale: () => 'en-US',
    getPath: () => ''
  },
  shell: {
    openExternal: vi.fn(async () => {})
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString('utf-8')
  }
}))

vi.mock('@firefly/server', () => ({
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon-key'
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    },
    LogCategory: { SYSTEM: 'SYSTEM', SUPABASE: 'SUPABASE', MAIN: 'MAIN' },
    getSharedSchemaName: () => 'aifolder_v4_intl_development'
  }
})

vi.mock('../../../main/window', () => ({
  getMainWindow: () => null
}))

vi.mock('../../../main/worktree-env', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    resolveAppRegion: () => 'intl',
    resolveAuthTargetRegion: () => 'intl',
    isRegionConfirmed: () => true,
    getCurrentAuthAttempt: () => null
  }
})

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => '',
      updateValue: vi.fn(async () => {})
    })
  }
}))

vi.mock('../../../utils/native-network', () => ({
  nativeFetch: vi.fn()
}))

import {
  IntlOAuthService,
  INTL_OAUTH_LOOPBACK_PORTS,
  type IntlAuthEventPayload,
  type IntlOAuthServiceDeps
} from '../intl-oauth-service'
import { CALLBACK_HTML_COPY, buildCallbackHtml } from '../intl-oauth-loopback'
import { appendLangQueryIfSafe, createIsolatedAuthClient } from '../supabase-client-factory'

/**
 * 发起真实 HTTP 请求到本地 127.0.0.1 环回端口
 */
function sendLoopbackRequest(options: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method || 'GET',
        headers: options.headers
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8')
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

/**
 * 构造短效测试 JWT（带可配置的 exp 秒级时间戳）
 */
function buildMockJwt(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub: 'user-intl-1', exp: expSec })).toString(
    'base64url'
  )
  return `${header}.${payload}.mock-sig`
}

interface MockHarness {
  service: IntlOAuthService
  mockSignInWithOAuth: ReturnType<typeof vi.fn>
  mockExchangeCodeForSession: ReturnType<typeof vi.fn>
  mockSignInWithOtp: ReturnType<typeof vi.fn>
  mockVerifyOtp: ReturnType<typeof vi.fn>
  mockSchema: ReturnType<typeof vi.fn>
  mockRpc: ReturnType<typeof vi.fn>
  mockOpenExternal: ReturnType<typeof vi.fn>
  emittedEvents: IntlAuthEventPayload[]
  mockWindow: {
    isDestroyed: () => boolean
    isMinimized: () => boolean
    restore: ReturnType<typeof vi.fn>
    show: ReturnType<typeof vi.fn>
    focus: ReturnType<typeof vi.fn>
    webContents: { send: ReturnType<typeof vi.fn> }
  }
  tokenStore: {
    seated: string | null
    unseated: string | null
  }
}

function createHarness(overrides?: Partial<IntlOAuthServiceDeps>): MockHarness {
  const mockSignInWithOAuth = vi.fn(async ({ provider, options }: any) => ({
    data: {
      url: `https://mock.supabase.co/auth/v1/authorize?provider=${provider}&redirect_to=${encodeURIComponent(options.redirectTo)}`
    },
    error: null
  }))
  const futureExp = Math.floor(Date.now() / 1000) + 300
  const mockExchangeCodeForSession = vi.fn(async () => ({
    data: {
      session: {
        access_token: buildMockJwt(futureExp),
        expires_at: futureExp
      }
    },
    error: null
  }))
  const mockSignInWithOtp = vi.fn(async () => ({ data: {}, error: null }))
  const mockVerifyOtp = vi.fn(async () => ({
    data: {
      session: {
        access_token: buildMockJwt(futureExp),
        expires_at: futureExp
      }
    },
    error: null
  }))
  const mockRpc = vi.fn(async (name: string) => {
    if (name === 'rpc_precheck_intl_email') {
      return { data: { allowed: true }, error: null }
    }
    return {
      data: {
        success: true,
        user_id: 'user-intl-1',
        device_token: 'secret-device-token-64hex',
        session_id: 'sess-1',
        user: {
          id: 'user-intl-1',
          ref_code: 'REF123',
          display_name: 'Alice',
          email_canonical: 'alice@example.com'
        }
      },
      error: null
    }
  })
  const mockSchema = vi.fn(() => ({ rpc: mockRpc }))

  const mockOpenExternal = vi.fn(async () => {})
  const emittedEvents: IntlAuthEventPayload[] = []
  const mockWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: {
      send: vi.fn((channel: string, payload: IntlAuthEventPayload) => {
        if (channel === 'deviceBind:intlAuthEvent') {
          emittedEvents.push(payload)
        }
      })
    }
  }

  const tokenStore = {
    seated: null as string | null,
    unseated: null as string | null
  }

  const service = IntlOAuthService.createForTesting({
    createAuthClient: () =>
      ({
        auth: {
          signInWithOAuth: mockSignInWithOAuth,
          exchangeCodeForSession: mockExchangeCodeForSession,
          signInWithOtp: mockSignInWithOtp,
          verifyOtp: mockVerifyOtp
        },
        schema: mockSchema,
        removeAllChannels: vi.fn()
      }) as any,
    openExternal: mockOpenExternal,
    getMainWindow: () => mockWindow as any,
    getLocale: () => 'zh-CN',
    getPlatform: () => 'win32',
    getHostname: () => 'DEV-WIN-PC',
    getMachineId: () => 'machine-id-intl-0001',
    getSchemaName: () => 'aifolder_v4_intl_development',
    getSupabaseConfig: () => ({
      url: 'https://mock.supabase.co',
      anonKey: 'mock-anon-key'
    }),
    deviceBindService: {
      setDeviceToken: async (token: string) => {
        tokenStore.seated = token
      },
      getDeviceToken: () => tokenStore.seated,
      setUnseatedDeviceToken: async (token: string) => {
        tokenStore.unseated = token
      },
      clearUnseatedDeviceToken: async () => {
        tokenStore.unseated = null
      }
    },
    waitingTimeoutMs: 5_000,
    committingTimeoutMs: 500,
    otpCooldownMs: 60_000,
    otpContextTtlMs: 600_000,
    ...overrides
  })

  return {
    service,
    mockSignInWithOAuth,
    mockExchangeCodeForSession,
    mockSignInWithOtp,
    mockVerifyOtp,
    mockSchema,
    mockRpc,
    mockOpenExternal,
    emittedEvents,
    mockWindow,
    tokenStore
  }
}

/**
 * 占用指定端口以验证 EADDRINUSE 顺延行为
 */
async function occupyPort(port: number): Promise<http.Server> {
  const blocker = http.createServer((_req, res) => {
    res.writeHead(200)
    res.end('occupied')
  })
  await new Promise<void>((resolve, reject) => {
    blocker.once('listening', () => resolve())
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1')
  })
  return blocker
}

describe('IntlOAuthService (Electron ABI 主进程双通道认证引擎)', () => {
  const activeServers: http.Server[] = []

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(async () => {
    while (activeServers.length > 0) {
      const s = activeServers.pop()!
      await new Promise<void>(resolve => {
        try {
          s.close(() => resolve())
          ;(s as any).closeAllConnections?.()
        } catch {
          resolve()
        }
      })
    }
  })

  it('INTL_OAUTH_LOOPBACK_PORTS 严格枚举 43100~43119 共 20 个固定端口', () => {
    expect(INTL_OAUTH_LOOPBACK_PORTS).toHaveLength(20)
    expect(INTL_OAUTH_LOOPBACK_PORTS[0]).toBe(43100)
    expect(INTL_OAUTH_LOOPBACK_PORTS[19]).toBe(43119)
  })

  it('真实 Loopback 回调：/favicon.ico 返 204 不 settle、Keep-Alive 立即断开、win32 映射 windows 且不向渲染层泄露 token/code', async () => {
    const h = createHarness({ getPlatform: () => 'win32' })

    let resolvedPort = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      const redirectTo = new URL(authUrl).searchParams.get('redirect_to') || ''
      resolvedPort = Number(new URL(redirectTo).port)
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })

    // 等待浏览器拉起后获取实际监听端口
    await vi.waitFor(() => expect(resolvedPort).toBeGreaterThanOrEqual(43100))

    // 1. /favicon.ico 必须返 204 + Connection: close，且不得 settle OAuth Promise
    const favRes = await sendLoopbackRequest({
      port: resolvedPort,
      path: '/favicon.ico',
      headers: { Host: `127.0.0.1:${resolvedPort}`, Connection: 'keep-alive' }
    })
    expect(favRes.statusCode).toBe(204)
    expect(favRes.headers.connection?.toLowerCase()).toBe('close')

    // 2. 伪造 Host 头必须被 403 拒绝且不 settle
    const badHostRes = await sendLoopbackRequest({
      port: resolvedPort,
      path: '/auth/callback?code=evil-code',
      headers: { Host: 'evil.com' }
    })
    expect(badHostRes.statusCode).toBe(403)

    // 3. 合法 /auth/callback 携带 Keep-Alive 头，必须返回静态 HTML + Connection: close 并立即释放端口
    const cbRes = await sendLoopbackRequest({
      port: resolvedPort,
      path: '/auth/callback?code=real-pkce-code-xyz',
      headers: { Host: `127.0.0.1:${resolvedPort}`, Connection: 'keep-alive' }
    })
    expect(cbRes.statusCode).toBe(200)
    expect(cbRes.headers.connection?.toLowerCase()).toBe('close')
    expect(cbRes.body).toContain('<title>Firefly AI Folder - 登录完成</title>')
    expect(cbRes.body).not.toContain('萤核')
    expect(cbRes.body).toContain('已收到授权结果')
    expect(cbRes.body).not.toMatch(/https?:\/\//) // 禁外部 CDN

    const result = await loginPromise
    expect(result.success).toBe(true)
    expect(result.status).toBe('bound')
    expect(result.user?.id).toBe('user-intl-1')
    // 渲染层返回体与推送事件均绝不包含 device_token 或 code 明文
    expect(JSON.stringify(result)).not.toContain('secret-device-token-64hex')
    expect(JSON.stringify(result)).not.toContain('real-pkce-code-xyz')
    expect(JSON.stringify(h.emittedEvents)).not.toContain('secret-device-token-64hex')
    expect(JSON.stringify(h.emittedEvents)).not.toContain('real-pkce-code-xyz')

    // 校验 phase 切换事件推送
    expect(h.emittedEvents.map(e => e.phase)).toEqual(['waiting', 'committing'])

    // 校验 win32 -> windows 映射与显式 schema 调用
    expect(h.mockSchema).toHaveBeenCalledWith('aifolder_v4_intl_development')
    expect(h.mockRpc).toHaveBeenCalledWith('rpc_bind_intl_device', {
      p_machine_id: 'machine-id-intl-0001',
      p_device_info: {
        platform: 'windows',
        device_label: 'DEV-WIN-PC'
      }
    })
    expect(h.tokenStore.seated).toBe('secret-device-token-64hex')

    // 验证端口已立即释放（可重新绑定同一端口）
    const rebound = await occupyPort(resolvedPort)
    activeServers.push(rebound)
  })

  it('EADDRINUSE 顺延尝试下一固定端口', async () => {
    const blocker = await occupyPort(43100)
    activeServers.push(blocker)

    const h = createHarness()
    let resolvedPort = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      const redirectTo = new URL(authUrl).searchParams.get('redirect_to') || ''
      resolvedPort = Number(new URL(redirectTo).port)
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(resolvedPort).toBeGreaterThanOrEqual(43101))
    expect(resolvedPort).toBe(43101)

    await sendLoopbackRequest({
      port: resolvedPort,
      path: '/auth/callback?code=code-43101',
      headers: { Host: `127.0.0.1:${resolvedPort}` }
    })

    const res = await loginPromise
    expect(res.success).toBe(true)
    expect(res.status).toBe('bound')
  })

  it('EACCES 异步错误立即降级为 firefly://auth/callback 深链模式并经 handleDeepLinkCallback 完成登录', async () => {
    let createCount = 0
    const h = createHarness({
      createHttpServer: () => {
        createCount++
        const fakeServer = new EventEmitter() as any
        fakeServer.listen = () => {
          process.nextTick(() => {
            const err: NodeJS.ErrnoException = new Error('permission denied')
            err.code = 'EACCES'
            fakeServer.emit('error', err)
          })
        }
        fakeServer.close = vi.fn()
        fakeServer.closeAllConnections = vi.fn()
        return fakeServer
      }
    })

    let openedAuthUrl = ''
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      openedAuthUrl = authUrl
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(openedAuthUrl).toBeTruthy())

    // 遇 EACCES 必须立即降级（不尝试剩余 19 个端口）
    expect(createCount).toBe(1)
    expect(new URL(openedAuthUrl).searchParams.get('redirect_to')).toBe('firefly://auth/callback')

    h.service.handleDeepLinkCallback('firefly://auth/callback?code=deeplink-code-123')
    const res = await loginPromise
    expect(res.success).toBe(true)
    expect(res.status).toBe('bound')
    expect(h.mockExchangeCodeForSession).toHaveBeenCalledWith('deeplink-code-123')
  })

  it('reopenIntlOAuthBrowser 仅在 waiting 态复用原 authUrl 重开浏览器，不换端口且原回调仍生效', async () => {
    const h = createHarness()
    const openedUrls: string[] = []
    h.mockOpenExternal.mockImplementation(async (authUrl: string) => {
      openedUrls.push(authUrl)
    })

    // 空闲态调用返回 LOGIN_SESSION_EXPIRED
    expect(await h.service.reopenIntlOAuthBrowser()).toEqual({
      success: false,
      error_code: 'LOGIN_SESSION_EXPIRED'
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(openedUrls).toHaveLength(1))

    const reopenRes = await h.service.reopenIntlOAuthBrowser()
    expect(reopenRes).toEqual({ success: true })
    expect(openedUrls).toHaveLength(2)
    expect(openedUrls[1]).toBe(openedUrls[0])

    const port = Number(new URL(new URL(openedUrls[0]).searchParams.get('redirect_to')!).port)
    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=reopened-code',
      headers: { Host: `127.0.0.1:${port}` }
    })

    const res = await loginPromise
    expect(res.success).toBe(true)
    expect(res.status).toBe('bound')
  })

  it('Provider 参数精确映射：azure 必传 scopes，forceAccountPicker 仅对 google/azure 传 prompt=select_account（GitHub 不传）', async () => {
    const h = createHarness()

    const runQuick = async (
      provider: 'google' | 'azure' | 'github',
      forceAccountPicker: boolean
    ) => {
      let port = 0
      h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
        port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
      })
      const p = h.service.startIntlOAuth({ provider, forceAccountPicker })
      await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))
      await h.service.cancelIntlOAuth()
      await p
    }

    await runQuick('google', true)
    expect(h.mockSignInWithOAuth).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'google',
        options: expect.objectContaining({
          skipBrowserRedirect: true,
          queryParams: { prompt: 'select_account' }
        })
      })
    )

    await runQuick('azure', true)
    expect(h.mockSignInWithOAuth).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'azure',
        options: expect.objectContaining({
          scopes: 'email openid profile',
          skipBrowserRedirect: true,
          queryParams: { prompt: 'select_account' }
        })
      })
    )

    await runQuick('github', true)
    const githubCallArg = h.mockSignInWithOAuth.mock.calls.at(-1)?.[0]
    expect(githubCallArg.provider).toBe('github')
    expect(githubCallArg.options.queryParams).toBeUndefined()
  })

  it('waiting 态支持新请求 supersede；committing 态禁止 supersede 且新请求返回 BUSY', async () => {
    let releaseExchange!: () => void
    const exchangeGate = new Promise<void>(resolve => {
      releaseExchange = resolve
    })

    const h = createHarness()
    h.mockExchangeCodeForSession.mockImplementationOnce(async () => {
      await exchangeGate
      const exp = Math.floor(Date.now() / 1000) + 300
      return {
        data: { session: { access_token: buildMockJwt(exp), expires_at: exp } },
        error: null
      }
    })

    let firstPort = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      firstPort = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    // 启动第 1 个请求（waiting）
    const p1 = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(firstPort).toBeGreaterThanOrEqual(43100))

    // 启动第 2 个请求 supersede 第 1 个
    let secondPort = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      secondPort = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })
    const p2 = h.service.startIntlOAuth({ provider: 'github' })
    expect(await p1).toMatchObject({ success: false, status: 'superseded' })
    await vi.waitFor(() => expect(secondPort).toBeGreaterThanOrEqual(43100))

    // 触发第 2 个请求进入 committing 态
    await sendLoopbackRequest({
      port: secondPort,
      path: '/auth/callback?code=commit-code',
      headers: { Host: `127.0.0.1:${secondPort}` }
    })
    await vi.waitFor(() => expect(h.mockExchangeCodeForSession).toHaveBeenCalledTimes(1))

    // committing 态下新请求返回 BUSY，cancelIntlOAuth 返回 false 不得中止
    expect(await h.service.startIntlOAuth({ provider: 'azure' })).toMatchObject({
      success: false,
      status: 'error',
      error_code: 'BUSY'
    })
    expect(await h.service.cancelIntlOAuth()).toEqual({ success: false })

    releaseExchange()
    expect(await p2).toMatchObject({ success: true, status: 'bound' })
  })

  it('committing 30s 超时恢复：rpc_bind_intl_device 超时且 JWT 有效时进入 unknown 并幂等重试一次成功', async () => {
    const h = createHarness({ committingTimeoutMs: 40 })
    let rpcAttempts = 0
    h.mockRpc.mockImplementation(async () => {
      rpcAttempts++
      if (rpcAttempts === 1) {
        // 第 1 次模拟超时挂起
        await new Promise(resolve => setTimeout(resolve, 120))
      }
      return {
        data: {
          success: true,
          user_id: 'user-intl-1',
          device_token: 'retried-device-token',
          user: { id: 'user-intl-1' }
        },
        error: null
      }
    })

    let port = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    const p = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))
    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=retry-code',
      headers: { Host: `127.0.0.1:${port}` }
    })

    const res = await p
    expect(res).toMatchObject({ success: true, status: 'bound' })
    expect(rpcAttempts).toBe(2)
    expect(h.emittedEvents.map(e => e.phase)).toEqual(['waiting', 'committing', 'unknown'])
  })

  it('committing 超时发生在 exchangeCodeForSession 阶段时直接返回 LOGIN_SESSION_EXPIRED（不进入 unknown）', async () => {
    const h = createHarness({ committingTimeoutMs: 40 })
    h.mockExchangeCodeForSession.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 120))
      return { data: { session: null }, error: null }
    })

    let port = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    const p = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))
    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=timeout-exchange-code',
      headers: { Host: `127.0.0.1:${port}` }
    })

    const res = await p
    expect(res).toMatchObject({
      success: false,
      status: 'error',
      error_code: 'LOGIN_SESSION_EXPIRED'
    })
    expect(h.emittedEvents.map(e => e.phase)).toEqual(['waiting', 'committing'])
    expect(h.mockRpc).not.toHaveBeenCalled()
  })

  it('sendIntlEmailOtp 遇 DISPOSABLE_EMAIL_REJECTED 时 GoTrue signInWithOtp 调用次数严格为 0 (AC-2)', async () => {
    const h = createHarness()
    h.mockRpc.mockResolvedValueOnce({
      data: { allowed: false, error_code: 'DISPOSABLE_EMAIL_REJECTED' },
      error: null
    })

    const res = await h.service.sendIntlEmailOtp({ email: 'test@10minutemail.com' })
    expect(res).toEqual({
      success: false,
      error_code: 'DISPOSABLE_EMAIL_REJECTED'
    })
    expect(h.mockSignInWithOtp).toHaveBeenCalledTimes(0)
  })

  it('Email OTP 完整闭环：60s 冷却、邮箱一致性校验与相同 (email, code) 双击复用同一 Promise', async () => {
    let releaseVerify!: () => void
    const verifyGate = new Promise<void>(resolve => {
      releaseVerify = resolve
    })

    const h = createHarness()
    h.mockVerifyOtp.mockImplementationOnce(async () => {
      await verifyGate
      const exp = Math.floor(Date.now() / 1000) + 300
      return {
        data: { session: { access_token: buildMockJwt(exp), expires_at: exp } },
        error: null
      }
    })

    const sendRes = await h.service.sendIntlEmailOtp({ email: 'Alice@Example.com' })
    expect(sendRes).toEqual({ success: true, cooldown_seconds: 60 })
    expect(h.mockSignInWithOtp).toHaveBeenCalledWith({
      email: 'alice@example.com',
      options: { shouldCreateUser: true }
    })

    // 冷却期内重复发送被拦截
    const secondSend = await h.service.sendIntlEmailOtp({ email: 'alice@example.com' })
    expect(secondSend.success).toBe(false)
    expect(secondSend.error_code).toBe('OTP_COOLDOWN')

    // 邮箱不一致被拦截
    const mismatchRes = await h.service.verifyIntlEmailOtp({
      email: 'bob@example.com',
      code: '123456'
    })
    expect(mismatchRes).toMatchObject({
      success: false,
      status: 'error',
      error_code: 'EMAIL_MISMATCH'
    })

    // 相同 (email, code) 双击复用同一 Promise
    const v1 = h.service.verifyIntlEmailOtp({ email: 'alice@example.com', code: '123456' })
    const v2 = h.service.verifyIntlEmailOtp({ email: 'Alice@Example.com', code: '123456' })
    expect(v1).toBe(v2)

    releaseVerify()
    const [r1, r2] = await Promise.all([v1, v2])
    expect(r1).toMatchObject({ success: true, status: 'bound' })
    expect(r2).toEqual(r1)
    expect(h.mockVerifyOtp).toHaveBeenCalledTimes(1)
  })

  it('孤立深链回调：未登录且 inflight 为空时置顶窗口并发送 LOGIN_SESSION_EXPIRED；已 seated 时静默忽略', () => {
    const h = createHarness()

    // 未登录孤立深链
    const res1 = h.service.handleDeepLinkCallback('firefly://auth/callback?code=orphan-code')
    expect(res1).toEqual({ handled: true, expired: true })
    expect(h.mockWindow.show).toHaveBeenCalled()
    expect(h.mockWindow.focus).toHaveBeenCalled()
    expect(h.emittedEvents).toEqual([{ status: 'error', error_code: 'LOGIN_SESSION_EXPIRED' }])
    expect(JSON.stringify(h.emittedEvents)).not.toContain('orphan-code')

    // 已 seated 重放深链 -> 静默忽略
    h.tokenStore.seated = 'existing-seated-token'
    h.emittedEvents.length = 0
    h.mockWindow.focus.mockClear()

    const res2 = h.service.handleDeepLinkCallback('firefly://auth/callback?code=replay-code')
    expect(res2).toEqual({ handled: true, ignored: true })
    expect(h.mockWindow.focus).not.toHaveBeenCalled()
    expect(h.emittedEvents).toHaveLength(0)
  })

  it('中文回调页标题为 Firefly AI Folder - 登录完成 且不含旧品牌名「萤核」', () => {
    expect(CALLBACK_HTML_COPY.zh.title).toBe('Firefly AI Folder - 登录完成')
    const successHtml = buildCallbackHtml('zh-CN', false)
    const errorHtml = buildCallbackHtml('zh-CN', true)
    expect(successHtml).toContain('<title>Firefly AI Folder - 登录完成</title>')
    expect(errorHtml).toContain('<title>Firefly AI Folder - 登录完成</title>')
    expect(successHtml).not.toContain('萤核')
    expect(errorHtml).not.toContain('萤核')
  })

  it('committing 阶段重复到达 firefly://auth/callback 深链被静默忽略且不触发 LOGIN_SESSION_EXPIRED', async () => {
    let releaseExchange!: () => void
    const exchangeGate = new Promise<void>(resolve => {
      releaseExchange = resolve
    })

    const h = createHarness()
    h.mockExchangeCodeForSession.mockImplementationOnce(async () => {
      await exchangeGate
      const exp = Math.floor(Date.now() / 1000) + 300
      return {
        data: { session: { access_token: buildMockJwt(exp), expires_at: exp } },
        error: null
      }
    })

    let port = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))

    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=commit-phase-code',
      headers: { Host: `127.0.0.1:${port}` }
    })
    await vi.waitFor(() => expect(h.mockExchangeCodeForSession).toHaveBeenCalledTimes(1))

    h.mockWindow.focus.mockClear()
    const dupRes = h.service.handleDeepLinkCallback(
      'firefly://auth/callback?code=dup-committing-code'
    )
    expect(dupRes).toEqual({ handled: true, ignored: true })
    expect(h.mockWindow.focus).not.toHaveBeenCalled()
    expect(h.emittedEvents.some(e => e.error_code === 'LOGIN_SESSION_EXPIRED')).toBe(false)
    expect(h.emittedEvents.map(e => e.phase)).toEqual(['waiting', 'committing'])

    releaseExchange()
    expect(await loginPromise).toMatchObject({ success: true, status: 'bound' })
  })

  it('unknown 阶段重复到达 firefly://auth/callback 深链被静默忽略且不触发 LOGIN_SESSION_EXPIRED', async () => {
    let releaseRetry!: () => void
    const retryGate = new Promise<void>(resolve => {
      releaseRetry = resolve
    })

    const h = createHarness({ committingTimeoutMs: 40 })
    let rpcAttempts = 0
    h.mockRpc.mockImplementation(async () => {
      rpcAttempts++
      if (rpcAttempts === 1) {
        await new Promise(resolve => setTimeout(resolve, 120))
      } else {
        await retryGate
      }
      return {
        data: {
          success: true,
          user_id: 'user-intl-1',
          device_token: 'retried-device-token',
          user: { id: 'user-intl-1' }
        },
        error: null
      }
    })

    let port = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    const loginPromise = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))

    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=unknown-phase-code',
      headers: { Host: `127.0.0.1:${port}` }
    })
    await vi.waitFor(() => expect(h.emittedEvents.some(e => e.phase === 'unknown')).toBe(true))

    h.mockWindow.focus.mockClear()
    const dupRes = h.service.handleDeepLinkCallback('firefly://auth/callback?code=dup-unknown-code')
    expect(dupRes).toEqual({ handled: true, ignored: true })
    expect(h.mockWindow.focus).not.toHaveBeenCalled()
    expect(h.emittedEvents.some(e => e.error_code === 'LOGIN_SESSION_EXPIRED')).toBe(false)
    expect(h.emittedEvents.map(e => e.phase)).toEqual(['waiting', 'committing', 'unknown'])

    releaseRetry()
    expect(await loginPromise).toMatchObject({ success: true, status: 'bound' })
  })

  it('满槽 SLOT_LIMIT_REACHED 仅写入独立 unseated 槽，绝不覆盖既有 seated 凭据，且绝不下发 device_token 给渲染进程', async () => {
    const h = createHarness()
    h.tokenStore.seated = 'existing-30day-seated-token'
    h.mockRpc.mockResolvedValueOnce({
      data: {
        success: false,
        error_code: 'SLOT_LIMIT_REACHED',
        need_evict: true,
        seated: false,
        device_token: 'temp-unseated-token-24h',
        devices: []
      },
      error: null
    })

    let port = 0
    h.mockOpenExternal.mockImplementationOnce(async (authUrl: string) => {
      port = Number(new URL(new URL(authUrl).searchParams.get('redirect_to')!).port)
    })

    const p = h.service.startIntlOAuth({ provider: 'google' })
    await vi.waitFor(() => expect(port).toBeGreaterThanOrEqual(43100))
    await sendLoopbackRequest({
      port,
      path: '/auth/callback?code=slot-full-code',
      headers: { Host: `127.0.0.1:${port}` }
    })

    const res = await p
    expect(res.success).toBe(true)
    expect(res.status).toBe('need_evict')
    expect(JSON.stringify(res)).not.toContain('temp-unseated-token-24h')
    // 既有 seated 凭据毫发无损
    expect(h.tokenStore.seated).toBe('existing-30day-seated-token')
    expect(h.tokenStore.unseated).toBe('temp-unseated-token-24h')
  })

  it('supabase-client-factory: /auth/v1 排除 _lang 与 x-device-token，且隔离 Client 默认 30s 超时', async () => {
    const authUrl = 'https://mock.supabase.co/auth/v1/token?grant_type=pkce'
    expect(appendLangQueryIfSafe(authUrl, 'zh-CN')).toBe(authUrl)

    const capturedCalls: Array<{ url: string; options: any }> = []
    const mockFetchImpl = vi.fn(async (url: string, options: any) => {
      capturedCalls.push({ url, options })
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        data: JSON.stringify({ allowed: true }),
        headers: { 'content-type': 'application/json' }
      }
    })

    const storageMap = new Map<string, string>()
    const client = createIsolatedAuthClient(
      'https://mock.supabase.co',
      'mock-anon-key',
      {
        getItem: k => storageMap.get(k) ?? null,
        setItem: (k, v) => {
          storageMap.set(k, v)
        },
        removeItem: k => {
          storageMap.delete(k)
        }
      },
      {
        timeoutMs: 30_000,
        getAccessToken: () => 'short-lived-jwt',
        fetchImpl: mockFetchImpl as any
      }
    )

    // 1. Auth 请求不得含 _lang 或 x-device-token
    await client.auth.signInWithOtp({ email: 'alice@example.com' })
    const authCall = capturedCalls[0]
    expect(authCall.url).toContain('/auth/v1/')
    expect(authCall.url).not.toContain('_lang=')
    expect(authCall.options.headers.has('x-device-token')).toBe(false)
    expect(authCall.options.timeout).toBe(30_000)

    // 2. RPC 请求注入短效 Bearer JWT 且不含 _lang
    await (client as any).schema('aifolder_v4_intl_development').rpc('rpc_bind_intl_device', {
      p_machine_id: 'm1'
    })
    const rpcCall = capturedCalls[1]
    expect(rpcCall.url).toContain('/rest/v1/rpc/rpc_bind_intl_device')
    expect(rpcCall.url).not.toContain('_lang=')
    expect(rpcCall.options.headers.get('authorization')).toBe('Bearer short-lived-jwt')
  })
})
