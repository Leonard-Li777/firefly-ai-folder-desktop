// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const configMap = new Map<string, string>()
const mockFunctionsInvoke = vi.fn()
const mockRpc = vi.fn()

vi.mock('electron', () => ({
  app: {
    getPath: () => ''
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

vi.mock('@firefly/shared', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  },
  LogCategory: { SYSTEM: 'SYSTEM' },
  getSharedSchemaName: () => 'aifolder_v4_intl_development'
}))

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

vi.mock('../../../main/worktree-env', () => ({
  resolveAppRegion: () => 'intl'
}))

import { DeviceBindService, normalizeDevicePlatform } from '../device-bind-service'

describe('DeviceBindService (国际版 seat-device 5 处透传与 unseated 凭据槽隔离)', () => {
  const service = DeviceBindService.getInstance()

  beforeEach(async () => {
    vi.clearAllMocks()
    configMap.clear()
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

    // 3. seatThisDevice（透传 deviceLabel + platform + schema + region，成功后原子提升 unseated -> DEVICE_AUTH_TOKEN）
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true, seated: true, slot_index: 2 },
      error: null
    })
    const seatRes = await service.seatThisDevice(undefined, 'old-device-id')
    expect(seatRes.success).toBe(true)
    expect(seatRes.seated).toBe(true)
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        evictDeviceId: 'old-device-id',
        deviceLabel: expect.any(String),
        platform: normalizeDevicePlatform(process.platform),
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })
    expect(service.getDeviceToken()).toBe('unseated-token-1')
    expect(service.getUnseatedDeviceToken()).toBeNull()

    // 4. unbindDevice
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true },
      error: null
    })
    await service.unbindDevice({ deviceId: 'dev-other' })
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'unbind',
        deviceId: 'dev-other',
        machineId: undefined,
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })

    // 5. logout
    mockFunctionsInvoke.mockResolvedValueOnce({
      data: { success: true },
      error: null
    })
    await service.logout()
    expect(mockFunctionsInvoke).toHaveBeenLastCalledWith('seat-device', {
      headers: { authorization: 'Bearer unseated-token-1' },
      body: {
        action: 'unbind',
        schema: 'aifolder_v4_intl_development',
        region: 'intl'
      }
    })
    expect(service.getDeviceToken()).toBeNull()
  })
})
