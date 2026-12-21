import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockState = vi.hoisted(() => ({
  tierConstants: undefined as any,
  trySyncImpl: vi.fn<() => Promise<void>>(),
  hasSyncedFromCloudImpl: vi.fn<() => boolean>(() => true),
  getDataImpl: vi.fn<() => any>(),
  resetInstanceSpy: vi.fn(),
  resolveKeysImpl: vi.fn<() => Promise<any>>(),
  checkLicenseStatusImpl: vi.fn<() => Promise<any>>(),
  configListeners: new Set<(changes: Record<string, unknown>) => void>()
}))

vi.mock('electron', () => ({
  app: {
    isReady: vi.fn(() => true),
    whenReady: vi.fn().mockResolvedValue(undefined),
    getPath: vi.fn(() => ''),
    getVersion: vi.fn(() => '4.2.0')
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  }
}))

vi.mock('@firefly/shared', () => ({
  LogCategory: { SYSTEM: 'SYSTEM', ANALYSIS_QUEUE: 'ANALYSIS_QUEUE', CONFIG: 'CONFIG' },
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  },
  isTestEnvironment: vi.fn(() => false),
  getSharedSchemaName: vi.fn(() => 'aifolder_cn_production_shared')
}))

vi.mock('@firefly/core-engine', () => ({
  UserTierDataManager: class MockUserTierDataManager {
    static resetInstance() {
      mockState.resetInstanceSpy()
    }
    static getInstance() {
      return {
        trySync: () => mockState.trySyncImpl(),
        hasSyncedFromCloud: () => mockState.hasSyncedFromCloudImpl(),
        getData: () => mockState.getDataImpl(),
        getRawData: () => mockState.getDataImpl()
      }
    }
  }
}))

vi.mock('@firefly/server', () => ({
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key'
  },
  UserTierService: class {},
  UserTierSupabaseQueries: class {}
}))

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getTierConstants: () => mockState.tierConstants,
      getValue: vi.fn(() => ''),
      updateValue: vi.fn().mockResolvedValue(undefined),
      onConfigChange: (cb: (changes: Record<string, unknown>) => void) => {
        mockState.configListeners.add(cb)
        return () => mockState.configListeners.delete(cb)
      }
    })
  }
}))

vi.mock('@/electron/runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'machine-fresh-1',
      getSignature: () => 'sig-fresh-1'
    })
  }
}))

vi.mock('@/electron/runtime-services/system/cache-key-resolver', () => ({
  resolveCacheEncryptionKeys: () => mockState.resolveKeysImpl()
}))

vi.mock('@/electron/runtime-services/system/license-service', () => ({
  LicenseService: {
    getInstance: () => ({
      isLicenseConfirmed: vi.fn(() => true),
      checkLicenseStatus: () => mockState.checkLicenseStatusImpl(),
      onLicenseConfirmed: vi.fn()
    })
  },
  LicenseStatus: {
    AUTHORIZED: 'AUTHORIZED',
    UNAUTHORIZED: 'UNAUTHORIZED'
  }
}))

vi.mock('@/electron/runtime-services/database/database-service', () => ({
  databaseService: {
    db: {},
    ensureInitialized: vi.fn().mockResolvedValue(undefined),
    tryEnsureInitialized: vi.fn(() => true)
  }
}))

vi.mock('@/electron/runtime-services/system/workspace-runtime-context-bus', () => ({
  emitRuntimeContextChange: vi.fn()
}))

vi.mock('@/electron/runtime-services/system/device-bind-service', () => ({
  DeviceBindService: {
    getInstance: () => ({
      getAuthSessionEpoch: () => 1
    })
  }
}))

import { UserTier } from '@firefly/types'
import { UserTierService } from '@/electron/runtime-services/user-tier/user-tier-service'

const VALID_TIER_CONSTANTS = {
  welcomeGrantFirecores: 50,
  tierLimits: {
    free: { analysis_quota_total: 200 },
    pro: { analysis_quota_total: 999999 }
  }
}

describe('UserTierService 首次登录云端同步自愈与冷却防抖', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    UserTierService.resetDataManagerForTest()
    const svc = UserTierService.getInstance() as any
    svc.encryptionKey = Buffer.alloc(32, 0x11)
    svc.hmacKey = Buffer.alloc(32, 0x22)
    mockState.tierConstants = VALID_TIER_CONSTANTS
    mockState.trySyncImpl.mockReset().mockResolvedValue(undefined)
    mockState.hasSyncedFromCloudImpl.mockReset().mockReturnValue(true)
    mockState.getDataImpl.mockReset().mockReturnValue({
      tier: UserTier.FREE,
      firecores: 50,
      ref_code: 'REF50',
      entitlements: [],
      counters: {},
      computed_limits: {}
    })
    mockState.resolveKeysImpl.mockReset().mockResolvedValue({
      encryptionKey: Buffer.alloc(32, 0x11),
      hmacKey: Buffer.alloc(32, 0x22),
      newKMHexToStore: undefined
    })
    mockState.checkLicenseStatusImpl.mockReset().mockResolvedValue({
      status: 'AUTHORIZED',
      type: 'ONLINE'
    })
    vi.spyOn(svc, 'fetchCloudTransactionsInBackground').mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('getProfile 在本会话尚未完成云端同步时异步兜底补拉，同步成功后不再重复触发，reloadServices 复位', async () => {
    const svc = UserTierService.getInstance() as any
    const syncSpy = vi.spyOn(svc, 'syncLocalCacheAndNotify')

    // 1. 首次调用 getProfile：未完成过云端同步，应触发一次后台补拉
    const profile1 = await svc.getProfile()
    expect(profile1.firecores).toBe(50)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    await syncSpy.mock.results[0].value
    expect(svc.hasCompletedCloudSync).toBe(true)

    // 2. 同步已成功后再次调用 getProfile：不再触发多余云端同步
    await svc.getProfile()
    expect(syncSpy).toHaveBeenCalledTimes(1)

    // 3. 退出/重载后复位标志，下次 getProfile 恢复兜底补拉
    svc.reloadServices()
    expect(svc.hasCompletedCloudSync).toBe(false)
    svc.encryptionKey = Buffer.alloc(32, 0x11)
    svc.hmacKey = Buffer.alloc(32, 0x22)
    await svc.getProfile()
    expect(syncSpy).toHaveBeenCalledTimes(2)
    await syncSpy.mock.results[1].value
  })

  it('云端同步失败时不误标 hasCompletedCloudSync，且 30s 冷却期内不重复打云端', async () => {
    const svc = UserTierService.getInstance() as any
    mockState.trySyncImpl.mockRejectedValueOnce(new Error('network-timeout'))
    const syncSpy = vi.spyOn(svc, 'syncLocalCacheAndNotify')

    await svc.getProfile()
    expect(syncSpy).toHaveBeenCalledTimes(1)
    await syncSpy.mock.results[0].value
    expect(svc.hasCompletedCloudSync).toBe(false)

    // 冷却期内再次调用 getProfile，不应重复触发同步
    await svc.getProfile()
    expect(syncSpy).toHaveBeenCalledTimes(1)
  })

  it('trySync 内部吞错/离线导致 hasSyncedFromCloud 为 false 时，不误标 hasCompletedCloudSync', async () => {
    const svc = UserTierService.getInstance() as any
    mockState.hasSyncedFromCloudImpl.mockReturnValue(false)
    const syncSpy = vi.spyOn(svc, 'syncLocalCacheAndNotify')

    await svc.getProfile()
    expect(syncSpy).toHaveBeenCalledTimes(1)
    await syncSpy.mock.results[0].value
    expect(svc.hasCompletedCloudSync).toBe(false)
  })

  it('在途同步跨 reloadServices 重置晚归时（syncGeneration 不匹配），不污染新状态的 hasCompletedCloudSync', async () => {
    const svc = UserTierService.getInstance() as any
    let releaseSync!: () => void
    mockState.trySyncImpl.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          releaseSync = resolve
        })
    )

    const inFlight = svc.syncLocalCacheAndNotify('machine-fresh-1')
    await vi.waitFor(() => {
      expect(mockState.trySyncImpl).toHaveBeenCalledTimes(1)
    })

    // 同步在途期间发生账号退出/重置
    svc.reloadServices()
    releaseSync()
    await inFlight

    expect(svc.hasCompletedCloudSync).toBe(false)
  })

  it('离线企业版（can_offline=true）调用 getProfile 不触发云端兜底同步', async () => {
    const svc = UserTierService.getInstance() as any
    mockState.getDataImpl.mockReturnValue({
      tier: UserTier.ENTERPRISE,
      firecores: 0,
      ref_code: 'ENT',
      entitlements: [],
      counters: {},
      computed_limits: { can_offline: true }
    })
    const syncSpy = vi.spyOn(svc, 'syncLocalCacheAndNotify')

    await svc.getProfile()
    expect(syncSpy).not.toHaveBeenCalled()
  })
})
