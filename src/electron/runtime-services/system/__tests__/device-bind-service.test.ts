// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const configMap = new Map<string, string>()
const mockFunctionsInvoke = vi.fn()
const mockRpc = vi.fn()
let mockUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: () => mockUserDataDir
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
    LogCategory: { SYSTEM: 'SYSTEM' },
    getSharedSchemaName: () => 'aifolder_v4_intl_development'
  }
})

vi.mock('../remote-config-service', () => ({
  RemoteConfigService: {
    getInstance: () => ({
      getSupabaseClient: () => ({
        schema: () => ({ rpc: mockRpc }),
        functions: { invoke: mockFunctionsInvoke }
      })
    })
  }
}))

vi.mock('../system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'machine-intl-9999',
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
      getValue: (k: string) => configMap.get(k) || '',
      updateValue: async (k: string, v: string) => {
        configMap.set(k, v)
      }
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
    resolveAppRegion: () => 'intl',
    resolveAuthTargetRegion: () => 'intl',
    isRegionConfirmed: () => true,
    getCurrentAuthAttempt: () => null
  }
})

import { logger, LogCategory } from '@firefly/shared'
import { DeviceBindService, normalizeDevicePlatform } from '../device-bind-service'

describe('DeviceBindService (国际版 seat-device 5 处透传与 unseated 凭据槽隔离)', () => {
  const service = DeviceBindService.getInstance()

  beforeEach(async () => {
    vi.clearAllMocks()
    configMap.clear()
    mockUserDataDir = ''
    await service.clearUnseatedDeviceToken()
  })

  it('normalizeDevicePlatform 将 win32 映射为 windows，其他平台保持原值', () => {
    expect(normalizeDevicePlatform('win32')).toBe('windows')
    expect(normalizeDevicePlatform('darwin')).toBe('darwin')
    expect(normalizeDevicePlatform('linux')).toBe('linux')
  })

  it('unseated 凭据不覆盖既有 seated DEVICE_AUTH_TOKEN，clearDeviceToken() 仅清理 unseated 槽', async () => {
    await service.setDeviceToken('seated-30d-token')
    await service.setUnseatedDeviceToken('unseated-24h-token')

    expect(service.getDeviceToken()).toBe('seated-30d-token')
    expect(service.getUnseatedDeviceToken()).toBe('unseated-24h-token')

    await service.clearDeviceToken()
    expect(service.getUnseatedDeviceToken()).toBeNull()
    expect(service.getDeviceToken()).toBe('seated-30d-token')
  })

  it('全部 5 处 seat-device 调用均透传 schema 与 region，且 seatThisDevice 透传 deviceLabel 与映射后的 platform', async () => {
    await service.setDeviceToken('seated-token-1')
    await service.setUnseatedDeviceToken('unseated-token-1')

    // 1. getUnseatedSession（优先读 unseated 槽，绝不回传 token 明文）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, seated: false },
      error: null
    })
    const unseatedRes = await service.getUnseatedSession()
    expect(unseatedRes).toEqual({ unseated: true, seated: false, sessionToken: undefined })
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'status',
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })

    // 2. listSeatedDevices（优先读 unseated 槽）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, devices: [], slot_limit: 2, active_count: 2 },
      error: null
    })
    await service.listSeatedDevices()
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'list',
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })

    // 3. seatThisDevice（透传 deviceLabel + platform + schema + region + idempotencyKey，成功后原子提升 unseated -> DEVICE_AUTH_TOKEN）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, seated: true, slot_index: 2, cost: 100, balance_after: 50 },
      error: null
    })
    const seatRes = await service.seatThisDevice(
      undefined,
      'old-device-id',
      '11111111-1111-4111-8111-111111111111'
    )
    expect(seatRes.success).toBe(true)
    expect(seatRes.seated).toBe(true)
    expect(seatRes.cost).toBe(100)
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        evictDeviceId: 'old-device-id',
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        deviceLabel: expect.any(String),
        platform: normalizeDevicePlatform(process.platform),
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })
    expect(service.getDeviceToken()).toBe('unseated-token-1')
    expect(service.getUnseatedDeviceToken()).toBeNull()

    // 4. unbindDevice（透传 UUID v4 idempotencyKey）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, cost: 100, balance_after: 0, replayed: false },
      error: null
    })
    await service.unbindDevice({
      deviceId: 'dev-other',
      idempotencyKey: '22222222-2222-4222-8222-222222222222'
    })
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'unbind',
        deviceId: 'dev-other',
        machineId: undefined,
        idempotencyKey: '22222222-2222-4222-8222-222222222222',
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })

    // 5. buyDeviceSlotAddon（透传 mode + clientOpId）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, purchased: true, cost: 300, slot_limit: 3, seated: true },
      error: null
    })
    const buyRes = await service.buyDeviceSlotAddon({
      mode: 'buy_only',
      clientOpId: '33333333-3333-4333-8333-333333333333'
    })
    expect(buyRes.success).toBe(true)
    expect(buyRes.purchased).toBe(true)
    expect(buyRes.slot_limit).toBe(3)
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'buy_slot_addon',
        mode: 'buy_only',
        clientOpId: '33333333-3333-4333-8333-333333333333',
        deviceLabel: expect.any(String),
        platform: normalizeDevicePlatform(process.platform),
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })

    // 6. logout（与云端解绑彻底解耦：仅清理本地凭据，不调用 seat-device unbind）
    const invokeCountBeforeLogout = mockFunctionsInvoke.mock.calls.length
    await service.logout()
    expect(mockFunctionsInvoke.mock.calls.length).toBe(invokeCountBeforeLogout)
    expect(service.getDeviceToken()).toBeNull()
  })

  it('safeStorage 不可用时 setUnseatedDeviceToken 记录 logger.warn 且不创建明文 .intl-unseated-token.enc（若旧文件存在则删除）', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-device-bind-test-'))
    const tokenFile = path.join(tmpDir, '.intl-unseated-token.enc')
    mockUserDataDir = tmpDir

    try {
      // 1. 无旧文件时：仅驻留内存、打 warn 日志、绝不创建明文落盘文件
      await service.setUnseatedDeviceToken('unseated-mem-only-token')
      expect(service.getUnseatedDeviceToken()).toBe('unseated-mem-only-token')
      expect(fs.existsSync(tokenFile)).toBe(false)
      expect(logger.warn).toHaveBeenCalledWith(
        LogCategory.SYSTEM,
        '[DeviceBindService] safeStorage 不可用，unseated 凭据仅驻留内存，不落明文盘'
      )

      // 2. 若历史明文/旧文件存在：写入时删除旧文件且同样打 warn
      vi.mocked(logger.warn).mockClear()
      fs.writeFileSync(tokenFile, 'legacy-plaintext-token', 'utf-8')
      expect(fs.existsSync(tokenFile)).toBe(true)

      await service.setUnseatedDeviceToken('unseated-mem-only-token-2')
      expect(service.getUnseatedDeviceToken()).toBe('unseated-mem-only-token-2')
      expect(fs.existsSync(tokenFile)).toBe(false)
      expect(logger.warn).toHaveBeenCalledWith(
        LogCategory.SYSTEM,
        '[DeviceBindService] safeStorage 不可用，unseated 凭据仅驻留内存，不落明文盘'
      )
    } finally {
      mockUserDataDir = ''
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('云端返回 bound_token_required / requires_device_token 时 getDeviceBindStatus 归一化 bound=false 强制重新登录', async () => {
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        bound: true,
        status: 'bound_token_required',
        bind_result: 'bound',
        slot_index: 1,
        requires_device_token: true,
        device_consumed_invitation: true
      },
      error: null
    })

    const res = await service.getDeviceBindStatus()
    expect(res.success).toBe(true)
    expect(res.bound).toBe(false)
    expect(res.requires_device_token).toBe(true)
    expect(res.status).toBe('bound_token_required')
    expect(res.device_consumed_invitation).toBe(true)
  })

  it('云端返回已鉴权 active 且无 requires_device_token 时 getDeviceBindStatus 保持 bound=true', async () => {
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        bound: true,
        status: 'active',
        slot_index: 1,
        effective_tier: 'pro',
        device_consumed_invitation: false
      },
      error: null
    })

    const res = await service.getDeviceBindStatus()
    expect(res.success).toBe(true)
    expect(res.bound).toBe(true)
    expect(res.requires_device_token).toBe(false)
    expect(res.status).toBe('active')
  })

  it('退出登录后再次写入 DEVICE_AUTH_TOKEN 时，主进程主动触发 UserTierService.syncLocalCacheAndNotify 拉取云端用户信息', async () => {
    const { UserTierService } = await import('../../user-tier/user-tier-service')
    const tierSvc = UserTierService.getInstance()
    const clearSpy = vi
      .spyOn(tierSvc, 'clearCloudTierCacheOnCredentialChange')
      .mockResolvedValue(undefined)
    const syncSpy = vi.spyOn(tierSvc, 'syncLocalCacheAndNotify').mockResolvedValue(undefined)
    const reloadSpy = vi.spyOn(tierSvc, 'reloadServices').mockImplementation(() => {})

    try {
      await service.setDeviceToken('initial-seated-token')
      expect(syncSpy).toHaveBeenCalledTimes(1)
      expect(syncSpy).toHaveBeenCalledWith('machine-intl-9999')

      syncSpy.mockClear()
      clearSpy.mockClear()

      // 退出登录仅清理凭据与云端缓存，不触发带凭据拉取
      await service.logout()
      expect(clearSpy).toHaveBeenCalledTimes(1)
      expect(reloadSpy).toHaveBeenCalledTimes(1)
      expect(syncSpy).not.toHaveBeenCalled()

      // 再次登录写入新 token 时，必须主动清空旧缓存并触发云端同步
      await service.setDeviceToken('relogin-seated-token')
      expect(clearSpy).toHaveBeenCalledTimes(2)
      expect(syncSpy).toHaveBeenCalledTimes(1)
      expect(syncSpy).toHaveBeenCalledWith('machine-intl-9999')
    } finally {
      clearSpy.mockRestore()
      syncSpy.mockRestore()
      reloadSpy.mockRestore()
    }
  })
})
