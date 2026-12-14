// @vitest-environment node

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  deviceToken: null as string | null,
  licenseResult: { status: 'UNAUTHORIZED', source: 'local_fast' } as {
    status: string
    source: string
  },
  checkLicenseStatusSpy: vi.fn(),
  dbInitialized: false,
  addWorkspaceDirectorySpy: vi.fn(),
  getAllWorkspaceDirectoriesSpy: vi.fn(),
  getLocalWorkflowsSpy: vi.fn(),
  loggerErrorSpy: vi.fn(),
  loggerWarnSpy: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showOpenDialog: vi.fn()
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  },
  net: {
    isOnline: vi.fn(() => true)
  },
  shell: {
    openExternal: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: mockState.loggerWarnSpy,
      error: mockState.loggerErrorSpy,
      debug: vi.fn()
    }
  }
})

vi.mock('../../../runtime-services/system/device-bind-service', () => ({
  DeviceBindService: {
    getInstance: () => ({
      getDeviceToken: () => mockState.deviceToken
    })
  }
}))

vi.mock('../../../runtime-services/system/license-service', () => ({
  LicenseService: {
    getInstance: () => ({
      checkLicenseStatus: async () => {
        mockState.checkLicenseStatusSpy()
        return mockState.licenseResult
      }
    })
  }
}))

vi.mock('../../../runtime-services/database/database-service', () => ({
  databaseService: {
    tryEnsureInitialized: () => mockState.dbInitialized,
    addWorkspaceDirectory: (...args: any[]) => mockState.addWorkspaceDirectorySpy(...args),
    getAllWorkspaceDirectories: (...args: any[]) =>
      mockState.getAllWorkspaceDirectoriesSpy(...args),
    getCurrentWorkspaceDirectory: () => null
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(),
      updateValue: vi.fn(),
      onValueChange: vi.fn()
    })
  }
}))

vi.mock('../../../runtime-services/config/config-db-manager', () => ({
  ConfigDbManager: {
    getInstance: () => ({
      getLocalWorkflows: (...args: any[]) => mockState.getLocalWorkflowsSpy(...args)
    })
  }
}))

import { registerSafeIpcHandler, ERR_AUTH_REQUIRED } from '../safe-ipc-handler'
import { assertWorkspaceCreationAuthorized } from '../file'

describe('Ticket 02 · 主进程建目录写门禁 (ERR_AUTH_REQUIRED) 与探索态无库只读零报错', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-ticket02-'))
    mockState.deviceToken = null
    mockState.licenseResult = { status: 'UNAUTHORIZED', source: 'local_fast' }
    mockState.dbInitialized = false
    process.env.FIREFLY_TEST_REAL_AUTH_GATE = '1'
  })

  afterEach(() => {
    delete process.env.FIREFLY_TEST_REAL_AUTH_GATE
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('未登录且非有效离线授权调用 add-workspace-directory 返回 { ok: false, code: ERR_AUTH_REQUIRED }', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    registerSafeIpcHandler(
      'add-workspace-directory',
      async (_event, directory) => {
        await assertWorkspaceCreationAuthorized()
        return mockState.addWorkspaceDirectorySpy(directory)
      },
      {
        handle: (channel, listener) => {
          handlers.set(channel, listener)
        }
      }
    )

    const res = await handlers.get('add-workspace-directory')!({} as any, { path: tmpDir })
    expect(res).toMatchObject({ ok: false, code: ERR_AUTH_REQUIRED })
    expect(mockState.checkLicenseStatusSpy).toHaveBeenCalledTimes(1)
    expect(mockState.addWorkspaceDirectorySpy).not.toHaveBeenCalled()
  })

  it('存在空或过期 license.dat（status=EXPIRED, source=local_fast）时仍返回 ERR_AUTH_REQUIRED', async () => {
    fs.writeFileSync(path.join(tmpDir, 'license.dat'), 'expired-license-payload')
    mockState.licenseResult = { status: 'EXPIRED', source: 'local_fast' }

    await expect(assertWorkspaceCreationAuthorized()).rejects.toMatchObject({
      code: ERR_AUTH_REQUIRED
    })
  })

  it('持有有效 DEVICE_AUTH_TOKEN 时短路放行且不调用 checkLicenseStatus()', async () => {
    mockState.deviceToken = 'valid-device-token'

    await expect(assertWorkspaceCreationAuthorized()).resolves.toBeUndefined()
    expect(mockState.checkLicenseStatusSpy).not.toHaveBeenCalled()
  })

  it('无 Token 但 checkLicenseStatus() 返回 { status: AUTHORIZED, source: offline_file } 时放行', async () => {
    mockState.deviceToken = null
    mockState.licenseResult = { status: 'AUTHORIZED', source: 'offline_file' }

    await expect(assertWorkspaceCreationAuthorized()).resolves.toBeUndefined()
    expect(mockState.checkLicenseStatusSpy).toHaveBeenCalledTimes(1)
  })

  it('无库态源码守卫核验：get-local-workflows 含 !databaseService.tryEnsureInitialized() 早退且零 .db/-wal/-shm 残留', () => {
    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../runtime-services/ipc/settings-ipc-handler.ts'),
      'utf8'
    )
    const idx = settingsSrc.indexOf("'get-local-workflows'")
    expect(idx).toBeGreaterThan(-1)
    const head = settingsSrc.slice(idx, idx + 320)
    expect(head).toContain('!databaseService.tryEnsureInitialized()')
    expect(head).toContain('return { success: true, data: [] }')

    const fileSrc = fs.readFileSync(path.resolve(__dirname, '../file.ts'), 'utf8')
    const addWsIdx = fileSrc.indexOf("'add-workspace-directory'")
    expect(addWsIdx).toBeGreaterThan(-1)
    expect(fileSrc.slice(addWsIdx, addWsIdx + 400)).toContain(
      'await assertWorkspaceCreationAuthorized()'
    )
    const getAllWsIdx = fileSrc.indexOf("'get-all-workspace-directories'")
    expect(getAllWsIdx).toBeGreaterThan(-1)
    expect(fileSrc.slice(getAllWsIdx, getAllWsIdx + 320)).toContain(
      '!databaseService.tryEnsureInitialized()'
    )

    const leftovers = fs
      .readdirSync(tmpDir)
      .filter(f => f.endsWith('.db') || f.endsWith('-wal') || f.endsWith('-shm'))
    expect(leftovers).toHaveLength(0)
    expect(mockState.loggerErrorSpy).not.toHaveBeenCalled()
  })
})
