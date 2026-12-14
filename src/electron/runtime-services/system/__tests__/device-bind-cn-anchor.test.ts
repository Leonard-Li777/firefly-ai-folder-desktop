// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  targetRegion: 'intl' as 'cn' | 'intl',
  canSwitchInAuth: true,
  confirmed: false
}))

const mockSchema = vi.hoisted(() => vi.fn())
const mockRpc = vi.hoisted(() => vi.fn())
const mockFunctionsInvoke = vi.hoisted(() => vi.fn())
const mockBeginAuthAttempt = vi.hoisted(() =>
  vi.fn((region: 'cn' | 'intl') => ({ attemptId: `att-${region}`, targetRegion: region }))
)

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/mock-user-data' },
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
    LogCategory: { SYSTEM: 'SYSTEM' },
    getSharedSchemaName: ({ region }: { region: 'cn' | 'intl' }) =>
      region === 'cn' ? 'aifolder_v4_cn_production' : 'aifolder_v4_intl_production'
  }
})

vi.mock('../remote-config-service', () => ({
  RemoteConfigService: {
    getInstance: () => ({
      getSupabaseClient: () => ({
        schema: (name: string) => {
          mockSchema(name)
          return { rpc: mockRpc }
        },
        functions: { invoke: mockFunctionsInvoke }
      })
    })
  }
}))

vi.mock('../system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'machine-cn-anchor-001',
      getSignature: () => 'mock-sig'
    })
  }
}))

vi.mock('../supabase-client-factory', () => ({
  createSupabaseClient: vi.fn()
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => '',
      updateValue: vi.fn(async () => {})
    })
  }
}))

vi.mock('../../../main/window', () => ({
  getMainWindow: () => null
}))

vi.mock('../../../main/worktree-env', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    resolveAppRegion: () => mockState.targetRegion,
    resolveAuthTargetRegion: () => mockState.targetRegion,
    resolveAppRegionState: () => ({
      activeRegion: 'cn',
      pendingAuthRegion: null,
      confirmed: mockState.confirmed,
      source: mockState.confirmed ? 'region_file' : 'unconfirmed',
      confirmedBy: null,
      accountLinked: false,
      canSwitchInAuth: mockState.canSwitchInAuth,
      mountedDbRegion: null,
      startupPhase: 'idle',
      peerDataStatus: 'unknown'
    }),
    isRegionConfirmed: () => mockState.confirmed,
    getCurrentAuthAttempt: () => null,
    beginAuthAttempt: mockBeginAuthAttempt,
    getAuthAbortSignal: () => new AbortController().signal,
    isCurrentAttempt: () => true,
    isAuthAttemptCurrent: () => true
  }
})

import { logger, LogCategory } from '@firefly/shared'
import { DeviceBindService } from '../device-bind-service'

describe('DeviceBindService (未确权 RegionProbe 漂移至 intl 时微信扫码强制锚定 cn 回归)', () => {
  const service = DeviceBindService.getInstance()

  beforeEach(() => {
    vi.clearAllMocks()
    mockState.targetRegion = 'intl'
    mockState.canSwitchInAuth = true
    mockState.confirmed = false
  })

  it('未确权且 resolveAuthTargetRegion 漂移为 intl 时，createDeviceBindCode 强制锚定 cn Schema 建码并换取小程序码', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { success: true, code: 'CNANCHOR', expires_in_seconds: 300 },
      error: null
    })
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { imageDataUrl: 'data:image/png;base64,MOCK_CN_QR', envVersion: 'release' },
      error: null
    })

    const res = await service.createDeviceBindCode(true)

    expect(res.success).toBe(true)
    expect(res.code).toBe('CNANCHOR')
    expect(res.imageDataUrl).toBe('data:image/png;base64,MOCK_CN_QR')
    expect(mockBeginAuthAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ targetRegion: 'cn' })
    )
    expect(mockSchema).toHaveBeenCalledWith('aifolder_v4_cn_production')
    expect(mockSchema).not.toHaveBeenCalledWith('aifolder_v4_intl_production')
    expect(mockFunctionsInvoke).toHaveBeenCalledWith('wxpay-qrcode', {
      body: { type: 'bind', code: 'CNANCHOR' }
    })
  })

  it('未确权且 resolveAuthTargetRegion 漂移为 intl 时，pollBindResult 同步锚定 cn Schema 轮询', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { success: true, status: 'pending' },
      error: null
    })

    const res = await service.pollBindResult('CNANCHOR', 'mock-poll-secret')

    expect(res.success).toBe(true)
    expect(res.status).toBe('pending')
    expect(mockSchema).toHaveBeenCalledWith('aifolder_v4_cn_production')
    expect(mockSchema).not.toHaveBeenCalledWith('aifolder_v4_intl_production')
  })

  it('wxpay-qrcode 返回非 2xx 时，日志完整输出 region / schema / httpStatus / rawBody 便于排障', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { success: true, code: 'ERR404CD', expires_in_seconds: 300 },
      error: null
    })
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: null,
      error: {
        message: 'Edge Function returned a non-2xx status code',
        context: {
          status: 404,
          clone: () => ({
            text: async () => '{"error":"绑定短码无效或已被认领"}'
          })
        }
      }
    })

    const res = await service.createDeviceBindCode(false)

    expect(res.success).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      LogCategory.SYSTEM,
      '[DeviceBindService] wxpay-qrcode bind 换码失败:',
      'Edge Function returned a non-2xx status code',
      expect.objectContaining({
        region: 'cn',
        schema: 'aifolder_v4_cn_production',
        httpStatus: 404,
        rawBody: '{"error":"绑定短码无效或已被认领"}'
      })
    )
  })
})
