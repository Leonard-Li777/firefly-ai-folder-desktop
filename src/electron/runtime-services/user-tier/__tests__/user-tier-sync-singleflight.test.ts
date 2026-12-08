// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  tierConstants: undefined as any,
  getTierConstantsThrows: false,
  trySyncImpl: vi.fn<() => Promise<void>>(),
  getDataImpl: vi.fn<() => any>(),
  resetInstanceSpy: vi.fn(),
  resolveKeysImpl: vi.fn<() => Promise<any>>(),
  checkLicenseStatusImpl: vi.fn<() => Promise<any>>()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/mock/user/data'),
    getAppPath: vi.fn(() => '/mock/app'),
    isPackaged: false,
    isReady: vi.fn(() => true),
    whenReady: vi.fn().mockResolvedValue(undefined)
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  net: {
    isOnline: vi.fn(() => false)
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

vi.mock('@firefly/core-engine', () => ({
  UserTierDataManager: {
    resetInstance: (...args: any[]) => mockState.resetInstanceSpy(...args),
    ensureNotExpired: (d: any) => d,
    getInstance: vi.fn(() => ({
      trySync: () => mockState.trySyncImpl(),
      getData: () => mockState.getDataImpl(),
      getLocalPendingRecords: vi.fn(() => []),
      isOnline: vi.fn(() => false)
    }))
  }
}))

vi.mock('@firefly/server', () => ({
  TierService: vi.fn().mockImplementation(() => ({
    getFirecoreTransactions: vi.fn().mockResolvedValue([]),
    syncFromCloud: vi.fn()
  })),
  UserTierQueries: vi.fn(),
  KMLogic: {
    resolveKeys: () => mockState.resolveKeysImpl()
  },
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'mock-url',
    SUPABASE_ANON_KEY: 'mock-key'
  }
}))

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(() => null),
      updateValue: vi.fn().mockResolvedValue(undefined),
      getTierConstants: () => {
        if (mockState.getTierConstantsThrows) {
          throw new Error('config-orchestrator-not-ready')
        }
        return mockState.tierConstants
      }
    })
  }
}))

vi.mock('@/electron/runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: vi.fn(() => 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'),
      getSignature: vi.fn(() => 'mock-signature')
    })
  }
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

import { BrowserWindow } from 'electron'
import { logger } from '@firefly/shared'
import { UserTier } from '@firefly/types'
import { UserTierService } from '@/electron/runtime-services/user-tier/user-tier-service'

const VALID_TIER_CONSTANTS = {
  welcomeGrantFirecores: 95,
  tierLimits: {
    free: { analysis_quota_total: 200 },
    pro: { analysis_quota_total: 999999 }
  }
}

describe('Ticket 05 · P1-1 UserTierService 门控、单飞与异常边界 (AC-3 & AC-10)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    UserTierService.resetDataManagerForTest()
    const svc = UserTierService.getInstance() as any
    svc.encryptionKey = null
    svc.hmacKey = null
    mockState.tierConstants = undefined
    mockState.getTierConstantsThrows = false
    mockState.trySyncImpl.mockReset().mockResolvedValue(undefined)
    mockState.getDataImpl.mockReset().mockReturnValue({
      tier: UserTier.PRO,
      firecores: 100,
      ref_code: 'REF',
      entitlements: [],
      counters: {},
      computed_limits: {}
    })
    mockState.resetInstanceSpy.mockReset()
    mockState.resolveKeysImpl.mockReset().mockResolvedValue({
      encryptionKey: Buffer.alloc(32, 0x11),
      hmacKey: Buffer.alloc(32, 0x22),
      newKMHexToStore: undefined
    })
    mockState.checkLicenseStatusImpl.mockReset().mockResolvedValue({
      status: 'AUTHORIZED',
      type: 'ONLINE'
    })
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([])
  })

  it('AC-3: TIER_CONSTANTS 未就绪时首行早退（无 IO、0 error、info 限频且门控通过后同步复位）', async () => {
    const svc = UserTierService.getInstance()
    mockState.tierConstants = undefined

    const p1 = svc.syncLocalCacheAndNotify('machine-1')
    const p2 = svc.syncLocalCacheAndNotify('machine-1')
    await Promise.all([p1, p2])

    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(mockState.checkLicenseStatusImpl).not.toHaveBeenCalled()
    expect(mockState.resolveKeysImpl).not.toHaveBeenCalled()
    expect(mockState.resetInstanceSpy).not.toHaveBeenCalled()
    expect(mockState.trySyncImpl).not.toHaveBeenCalled()

    // 门控通过后 tierConstantsSkipLogged 同步复位；若再次未就绪应重新记录 1 次 info
    mockState.tierConstants = VALID_TIER_CONSTANTS
    await svc.syncLocalCacheAndNotify('machine-1')
    expect((svc as any).tierConstantsSkipLogged).toBe(false)

    mockState.tierConstants = undefined
    await svc.syncLocalCacheAndNotify('machine-1')
    expect(logger.info).toHaveBeenCalledTimes(2)
  })

  it('AC-3: 门控段同步抛错不向外抛出且永不 reject', async () => {
    const svc = UserTierService.getInstance()
    mockState.getTierConstantsThrows = true

    const promise = svc.syncLocalCacheAndNotify('machine-1')
    await expect(promise).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('AC-10: 并发 2 次调用非 async 的 syncLocalCacheAndNotify 共享同一 Promise（p1 === p2），失败释放后可重入', async () => {
    const svc = UserTierService.getInstance()
    mockState.tierConstants = VALID_TIER_CONSTANTS

    const refreshLicenseSpy = vi.spyOn(svc as any, 'refreshVerifiedOfflineLicense')
    const ensureKeysSpy = vi.spyOn(svc as any, 'ensureKeys')
    vi.spyOn(svc as any, 'fetchCloudTransactionsInBackground').mockResolvedValue(undefined)

    let releaseTrySync!: () => void
    mockState.trySyncImpl.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          releaseTrySync = () => reject(new Error('sync-network-boom'))
        })
    )

    const p1 = svc.syncLocalCacheAndNotify('machine-1')
    const p2 = svc.syncLocalCacheAndNotify('machine-1')
    expect(p1).toBe(p2)

    // 等待异步链路推进到 trySync
    await vi.waitFor(() => {
      expect(mockState.trySyncImpl).toHaveBeenCalledTimes(1)
    })

    releaseTrySync()
    await expect(Promise.all([p1, p2])).resolves.toEqual([undefined, undefined])

    expect(refreshLicenseSpy).toHaveBeenCalledTimes(1)
    expect(ensureKeysSpy).toHaveBeenCalledTimes(1)
    expect(mockState.resetInstanceSpy).toHaveBeenCalledTimes(1)
    expect(mockState.trySyncImpl).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()

    // 首次失败释放后再次调用可正常重入（计数 = 2）
    mockState.trySyncImpl.mockResolvedValueOnce(undefined)
    const p3 = svc.syncLocalCacheAndNotify('machine-1')
    expect(p3).not.toBe(p1)
    await expect(p3).resolves.toBeUndefined()
    expect(refreshLicenseSpy).toHaveBeenCalledTimes(2)
    expect(ensureKeysSpy).toHaveBeenCalledTimes(2)
    expect(mockState.resetInstanceSpy).toHaveBeenCalledTimes(2)
    expect(mockState.trySyncImpl).toHaveBeenCalledTimes(2)
  })

  it('AC-3: notifyProfileChanged 在 getData 抛错时不抛二次异常，单窗口销毁或发送失败不中断其余窗口', async () => {
    const svc = UserTierService.getInstance()
    mockState.tierConstants = VALID_TIER_CONSTANTS

    // 1. 密钥缺失或 getData 抛错时，notifyProfileChanged 与 sync 尾部安全早退
    mockState.resolveKeysImpl.mockRejectedValueOnce(new Error('km-derive-failed'))
    mockState.getDataImpl.mockImplementation(() => {
      throw new Error('data-not-ready')
    })

    await expect(svc.syncLocalCacheAndNotify('machine-1')).resolves.toBeUndefined()
    expect(logger.error).not.toHaveBeenCalled()

    // 2. 多窗口广播：销毁窗口跳过、异常窗口被捕获，健康窗口正常收到通知
    mockState.resolveKeysImpl.mockResolvedValueOnce({
      encryptionKey: Buffer.alloc(32, 0x11),
      hmacKey: Buffer.alloc(32, 0x22),
      newKMHexToStore: undefined
    })
    const profileData = {
      tier: UserTier.PRO,
      firecores: 50,
      ref_code: 'REF',
      entitlements: [],
      counters: {},
      computed_limits: {}
    }
    mockState.getDataImpl.mockReturnValue(profileData)

    const destroyedWin = {
      isDestroyed: vi.fn(() => true),
      webContents: { isDestroyed: vi.fn(() => false), send: vi.fn() }
    }
    const throwingWin = {
      isDestroyed: vi.fn(() => false),
      webContents: {
        isDestroyed: vi.fn(() => false),
        send: vi.fn(() => {
          throw new Error('window-closed-mid-send')
        })
      }
    }
    const healthyWin = {
      isDestroyed: vi.fn(() => false),
      webContents: { isDestroyed: vi.fn(() => false), send: vi.fn() }
    }
    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
      destroyedWin as any,
      throwingWin as any,
      healthyWin as any
    ])

    await expect(svc.syncLocalCacheAndNotify('machine-1')).resolves.toBeUndefined()
    expect(destroyedWin.webContents.send).not.toHaveBeenCalled()
    expect(throwingWin.webContents.send).toHaveBeenCalledTimes(1)
    expect(healthyWin.webContents.send).toHaveBeenCalledWith('userTier/profileChanged', profileData)
  })
})
