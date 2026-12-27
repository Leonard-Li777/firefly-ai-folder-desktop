import { describe, expect, it, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  isSearchFree: false
}))

vi.mock('../../../../shared/edition', () => ({
  getEditionPolicy: () => ({
    isSearchFree: mockState.isSearchFree,
    edition: mockState.isSearchFree ? 'search_free' : 'full'
  })
}))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { isReady: () => true, whenReady: () => Promise.resolve(), getPath: () => '/tmp' },
  net: { isOnline: () => false }
}))

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getTierConstants: () => undefined,
      getValue: vi.fn(() => ''),
      updateValue: vi.fn().mockResolvedValue(undefined),
      onConfigChange: () => () => {}
    })
  }
}))

vi.mock('@/electron/runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'machine-alight-1',
      getSignature: () => 'sig-alight-1'
    })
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
  FIRECORE_OPERATION_TYPES: [],
  getSharedSchemaName: vi.fn(() => 'aifolder_cn_production_shared')
}))

vi.mock('@firefly/core-engine', () => ({
  UserTierDataManager: class MockUserTierDataManager {
    static resetInstance() {}
  }
}))

vi.mock('@firefly/server', () => ({
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key'
  },
  TierService: class {},
  UserTierQueries: class {},
  KMLogic: {}
}))

vi.mock('../../database/database-service', () => ({
  databaseService: {
    db: null,
    tryEnsureInitialized: () => false,
    ensureInitialized: async () => {}
  }
}))

vi.mock('../../system/supabase-client-factory', () => ({
  createSupabaseClient: vi.fn()
}))

import { UserTierService } from '../user-tier-service'
import { QuotaCheckerProxy } from '../quota-checker-proxy'

describe('Alight (search_free) quota bypass', () => {
  beforeEach(() => {
    UserTierService.resetDataManagerForTest()
    mockState.isSearchFree = false
  })

  it('allows checkQuota without derived encryption keys in search_free edition', async () => {
    mockState.isSearchFree = true
    const service = UserTierService.getInstance()
    const result = await service.checkQuota({
      type: 'analyze_file',
      currentCount: 42,
      amount: 1
    })

    expect(result.allowed).toBe(true)
    expect(result.current).toBe(42)
    expect(result.limit).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('QuotaCheckerProxy short-circuits to allowed in search_free edition without DB or key errors', async () => {
    mockState.isSearchFree = true
    const proxy = new QuotaCheckerProxy()
    const result = await proxy.check('analyze_file', 1)

    expect(result.allowed).toBe(true)
    expect(result.limit).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('still requires derived encryption keys in full edition', async () => {
    mockState.isSearchFree = false
    const service = UserTierService.getInstance()
    await expect(
      service.checkQuota({
        type: 'analyze_file',
        currentCount: 0,
        amount: 1
      })
    ).rejects.toThrow(/密钥尚未派生/)
  })
})
