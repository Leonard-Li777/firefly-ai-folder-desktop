// @vitest-environment node
import * as os from 'node:os'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { ipcRendererMock } = vi.hoisted(() => ({
  ipcRendererMock: {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '4.0.0'),
    getName: vi.fn(() => 'firefly-ai-folder'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  ipcMain: { handle: vi.fn() },
  ipcRenderer: ipcRendererMock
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
    },
    LogCategory: {
      ...(actual.LogCategory ?? {}),
      MAIN: 'MAIN'
    }
  }
})

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import '../../../runtime-services/database/database-service'
import { registerSafeIpcHandler, type IpcMainLike } from '../safe-ipc-handler'
import { DatabaseQuarantinedError } from '../../../runtime-services/database/database-service/shared'
import { systemApi } from '../../../preload/system-api'
import { workspaceApi } from '../../../preload/workspace'

describe('registerSafeIpcHandler & systemApi.database wiring (Ticket 06)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('registerSafeIpcHandler 捕获 DatabaseQuarantinedError 并返回结构化 DB_QUARANTINED 信封而不抛未捕获异常', async () => {
    const handlers = new Map<string, (...args: any[]) => any>()
    const fakeIpcMain: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener)
      }
    }

    registerSafeIpcHandler(
      'add-file',
      async () => {
        throw new DatabaseQuarantinedError('corrupt db')
      },
      fakeIpcMain
    )

    const handler = handlers.get('add-file')
    expect(handler).toBeDefined()

    const response = await handler!({} as any, { path: '/tmp/a.txt' })
    expect(response).toEqual({
      ok: false,
      code: 'DB_QUARANTINED',
      message: 'corrupt db',
      repairHint: 'restart_or_restore'
    })
  })

  it('systemApi.database 暴露 5 个生产桥接方法并正确绑定通道与反注册监听', async () => {
    ipcRendererMock.invoke.mockResolvedValue({ bodyIndexReady: true })
    await systemApi.database.getBodyIndexReady()
    expect(ipcRendererMock.invoke).toHaveBeenCalledWith('database:get-body-index-ready')

    ipcRendererMock.invoke.mockResolvedValue({ executed: true })
    await systemApi.database.runStorageOptimization()
    expect(ipcRendererMock.invoke).toHaveBeenCalledWith('database:run-storage-optimization')

    ipcRendererMock.invoke.mockResolvedValue({ status: 'ok' })
    await systemApi.database.runDeepIntegrityCheck()
    expect(ipcRendererMock.invoke).toHaveBeenCalledWith('database:run-deep-integrity-check')

    ipcRendererMock.invoke.mockResolvedValue({
      quarantinedPaths: [],
      stoppedOmniFallback: true,
      relaunched: true,
      relaunchCapped: false
    })
    await systemApi.database.confirmQuarantineRelaunch()
    expect(ipcRendererMock.invoke).toHaveBeenCalledWith('database:confirm-quarantine-relaunch')

    const listener = vi.fn()
    const unsubscribe = systemApi.database.onDatabaseQuarantined(listener)
    expect(ipcRendererMock.on).toHaveBeenCalledWith('database:quarantined', expect.any(Function))

    const registeredHandler = ipcRendererMock.on.mock.calls[0][1]
    const payload = { code: 'DB_QUARANTINED' as const, repairHint: 'restart_or_restore' as const }
    registeredHandler({}, payload)
    expect(listener).toHaveBeenCalledWith(payload)

    unsubscribe()
    expect(ipcRendererMock.removeListener).toHaveBeenCalledWith(
      'database:quarantined',
      registeredHandler
    )

    // 确认合并后保留原有 workspaceApi.database 方法不互相覆盖
    const mergedDatabase = { ...workspaceApi.database, ...systemApi.database }
    expect(typeof mergedDatabase.getAnalysisIgnoreRules).toBe('function')
    expect(typeof mergedDatabase.saveAnalysisIgnoreRules).toBe('function')
    expect(typeof mergedDatabase.resetAnalysisDatabase).toBe('function')
    expect(typeof mergedDatabase.getBodyIndexReady).toBe('function')
    expect(typeof mergedDatabase.onDatabaseQuarantined).toBe('function')
  })
})
