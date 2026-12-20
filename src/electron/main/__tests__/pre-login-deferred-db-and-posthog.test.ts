import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// --- Hoisted Mocks ---
const mockPosthogInit = vi.hoisted(() => vi.fn())
const mockPosthogRegister = vi.hoisted(() => vi.fn())
const mockPosthogOnSessionId = vi.hoisted(() => vi.fn())
const mockPosthogGetSessionId = vi.hoisted(() => vi.fn(() => 'sess-1'))
const mockPosthogIdentify = vi.hoisted(() => vi.fn())
const mockPosthogSetPersonProperties = vi.hoisted(() => vi.fn())
const mockPosthogOptOut = vi.hoisted(() => vi.fn())
const mockPosthogOptIn = vi.hoisted(() => vi.fn())

vi.mock('posthog-js/dist/module.no-external', () => ({
  default: {
    init: mockPosthogInit,
    register: mockPosthogRegister,
    onSessionId: mockPosthogOnSessionId,
    get_session_id: mockPosthogGetSessionId,
    identify: mockPosthogIdentify,
    setPersonProperties: mockPosthogSetPersonProperties,
    opt_out_capturing: mockPosthogOptOut,
    opt_in_capturing: mockPosthogOptIn
  }
}))
vi.mock('posthog-js/dist/posthog-recorder', () => ({}))

const mockLoggerWarn = vi.hoisted(() => vi.fn())
const mockLoggerError = vi.hoisted(() => vi.fn())
const mockLoggerDebug = vi.hoisted(() => vi.fn())
const mockLoggerInfo = vi.hoisted(() => vi.fn())

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: mockLoggerWarn,
      error: mockLoggerError,
      debug: mockLoggerDebug,
      info: mockLoggerInfo
    }
  }
})

const mockDbState = vi.hoisted(() => ({
  initialized: false,
  db: null as any
}))

const mockFindRootWorkspaceDirectory = vi.hoisted(() => vi.fn(async () => null))
const mockGetFilesByParentPath = vi.hoisted(() => vi.fn(async () => []))

vi.mock('../../runtime-services/database/database-service', () => ({
  databaseService: {
    get db() {
      return mockDbState.db
    },
    tryEnsureInitialized: vi.fn(() => mockDbState.initialized),
    findRootWorkspaceDirectory: mockFindRootWorkspaceDirectory,
    getFilesByParentPath: mockGetFilesByParentPath,
    getAllWorkspaceDirectories: vi.fn(async () => []),
    getCurrentWorkspaceDirectory: vi.fn(async () => null),
    setCurrentWorkspaceDirectory: vi.fn(async () => {})
  }
}))

const mockSyncDirectory = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../runtime-services/filesystem/file-watcher-service', () => ({
  fileWatcherService: {
    syncDirectory: mockSyncDirectory
  }
}))

const mockCleanupVirtualDirectory = vi.hoisted(() => vi.fn(async () => {}))
const mockGetAnalyzedFilesCount = vi.hoisted(() => vi.fn(async () => 42))
vi.mock('../state', () => ({
  virtualDirectoryService: {
    cleanupVirtualDirectory: mockCleanupVirtualDirectory,
    getAnalyzedFilesCount: mockGetAnalyzedFilesCount
  },
  organizeRealDirectoryService: {},
  syncedDirectories: new Set<string>()
}))

const mockIpcHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      mockIpcHandlers.set(channel, handler)
    }),
    on: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  app: {
    isPackaged: false,
    getPath: vi.fn(() => os.tmpdir())
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  },
  dialog: {},
  shell: {},
  clipboard: {}
}))

const mockTierConstants = vi.hoisted(() => ({ value: undefined as any }))
vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getTierConstants: () => mockTierConstants.value,
      getValue: vi.fn(() => undefined),
      updateValue: vi.fn(),
      onValueChange: vi.fn(() => () => {})
    })
  }
}))

vi.mock('../../runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'machine-test-1'
    })
  }
}))

vi.mock('../../runtime-services/user-tier/user-tier-service', () => ({
  userTierService: {
    getCachedData: () => null
  }
}))

describe('延迟建库前冷启动门控与 PostHog 严格 CSP 防御回归', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDbState.initialized = false
    mockDbState.db = null
    mockTierConstants.value = undefined
    mockIpcHandlers.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('PostHog initPostHog 移除被污染的 loadExternalDependency 并开启 disable_external_dependency_loading', async () => {
    const phExtensions: Record<string, any> = {
      loadExternalDependency: vi.fn(),
      initSessionRecording: vi.fn()
    }
    vi.stubGlobal('VITE_POSTHOG_KEY', 'phc_test_key')
    vi.stubGlobal('VITE_POSTHOG_HOST', 'https://aifolder-analysis.iocn.cn')
    vi.stubGlobal('VITE_ENABLE_POSTHOG', 'true')
    vi.stubGlobal('__IS_PROD__', true)
    vi.stubGlobal('window', {
      __PosthogExtensions__: phExtensions,
      electronAPI: {
        isPackaged: true,
        onConfigChange: vi.fn(() => () => {}),
        getMachineId: vi.fn(async () => 'machine-test-1'),
        getHardwareInfo: vi.fn(async () => ({
          isSessionRecordingEligible: true,
          sessionRecordingReason: 'RTX 3060'
        }))
      },
      navigator: { onLine: true },
      localStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn()
      },
      addEventListener: vi.fn()
    })

    vi.resetModules()
    vi.doMock('../../../renderer/stores/tier-store', () => ({
      useTierStore: {
        getState: () => ({
          tier: 'free',
          isLoading: false,
          computed_limits: { telemetry: true },
          fetchProfile: vi.fn(async () => {})
        })
      }
    }))
    vi.doMock('../../../renderer/lib/dom-mutation-monitor', () => ({
      setupDomMutationMonitor: vi.fn()
    }))

    const { initPostHog } = await import('../../../renderer/lib/posthog')
    await initPostHog()

    expect('loadExternalDependency' in phExtensions).toBe(false)
    expect(phExtensions.initSessionRecording).toBeDefined()
    expect(mockPosthogInit).toHaveBeenCalledTimes(1)
    expect(mockPosthogInit.mock.calls[0][1]).toMatchObject({
      api_host: 'https://aifolder-analysis.iocn.cn',
      disable_external_dependency_loading: true
    })
  })

  it('DatabaseQueryProxyMixin 未建库时安全返回 null，已建库但 fileDao 异常缺失时仍显式抛错', async () => {
    const { DatabaseQueryProxyMixin } =
      await import('../../runtime-services/database/database-service/query-proxy')
    const fakeInstance = Object.create(DatabaseQueryProxyMixin.prototype)
    fakeInstance.fileDao = undefined
    fakeInstance.tryEnsureInitialized = vi.fn(() => false)

    await expect(fakeInstance.getDirectoryAnalysisResult('F:\\lilun\\Videos')).resolves.toBeNull()
    await expect(fakeInstance.getFileAnalysisResult('F:\\lilun\\Videos\\a.mp4')).resolves.toBeNull()

    // 已建库后若 fileDao 异常缺失，严禁静默吞错
    fakeInstance.tryEnsureInitialized = vi.fn(() => true)
    await expect(fakeInstance.getDirectoryAnalysisResult('F:\\lilun\\Videos')).rejects.toThrow()
  })

  it('DirectoryContextService.getDirectoryContext 在延迟建库前静默返回 null 且不打 error 日志', async () => {
    const { DirectoryContextService } =
      await import('../../runtime-services/filesystem/directory-context-service')
    const fakeInstance = Object.create(DirectoryContextService.prototype)

    mockDbState.initialized = false
    const res = await fakeInstance.getDirectoryContext('F:\\lilun\\Videos')
    expect(res).toBeNull()
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('InvitationService.getInvitationQuota 延迟建库前缺 TIER_CONSTANTS 仅记 debug，建库后缺仍记 warn', async () => {
    const { invitationService } =
      await import('../../runtime-services/invitation/invitation-service')

    mockDbState.initialized = false
    const resBeforeInit = await invitationService.getInvitationQuota()
    expect(resBeforeInit.quota).toBe(500)
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockLoggerDebug).toHaveBeenCalled()

    vi.clearAllMocks()
    mockDbState.initialized = true
    const resAfterInit = await invitationService.getInvitationQuota()
    expect(resAfterInit.quota).toBe(500)
    expect(mockLoggerWarn).toHaveBeenCalled()
  })

  it('analyzed-directory/get-analyzed-files-count 未建库返回 0，建库后正常委托 VirtualDirectoryService', async () => {
    const { registerVirtualDirectoryOrganizeIpc } =
      await import('../ipc-handlers/virtual-directory-organize-ipc')
    registerVirtualDirectoryOrganizeIpc()

    const countHandler = mockIpcHandlers.get('analyzed-directory/get-analyzed-files-count')
    const privateCountHandler = mockIpcHandlers.get(
      'analyzed-directory/get-private-analyzed-files-count'
    )
    expect(countHandler).toBeDefined()
    expect(privateCountHandler).toBeDefined()

    mockDbState.initialized = false
    await expect(countHandler!({}, undefined)).resolves.toBe(0)
    await expect(privateCountHandler!({})).resolves.toBe(0)
    expect(mockGetAnalyzedFilesCount).not.toHaveBeenCalled()

    mockDbState.initialized = true
    await expect(countHandler!({}, undefined)).resolves.toBe(42)
    expect(mockGetAnalyzedFilesCount).toHaveBeenCalledTimes(1)
  })

  it('read-directory 延迟建库前不污染 syncedDirectories、不调 cleanupVirtualDirectory；建库后首次访问正常触发同步', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-read-dir-gate-'))
    try {
      const { syncedDirectories } = await import('../state')
      syncedDirectories.clear()

      const { registerFileIPCHandlers } = await import('../ipc-handlers/file')
      registerFileIPCHandlers()

      const readDirHandler = mockIpcHandlers.get('read-directory')
      expect(readDirHandler).toBeDefined()

      // 1. 建库前访问：不污染 syncedDirectories，不触发 syncDirectory 与 cleanupVirtualDirectory
      mockDbState.initialized = false
      await readDirHandler!({}, tmpDir)
      expect(syncedDirectories.has(tmpDir)).toBe(false)
      expect(mockSyncDirectory).not.toHaveBeenCalled()
      expect(mockCleanupVirtualDirectory).not.toHaveBeenCalled()

      // 2. 建库后访问：正常登记 syncedDirectories 并触发同步与清理
      mockDbState.initialized = true
      await readDirHandler!({}, tmpDir)
      expect(syncedDirectories.has(tmpDir)).toBe(true)
      expect(mockSyncDirectory).toHaveBeenCalledWith(tmpDir)
      expect(mockCleanupVirtualDirectory).toHaveBeenCalledWith(tmpDir)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
