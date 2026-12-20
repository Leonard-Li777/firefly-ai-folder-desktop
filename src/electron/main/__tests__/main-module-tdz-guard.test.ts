import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '4.2.0'),
    on: vi.fn(),
    once: vi.fn()
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    get() {
      return undefined
    }
    set() {}
  }
}))
import { ERR_REGION_UNRESOLVED } from '@firefly/shared'
import { omniService } from '../../runtime-services/system/omni-service'
import { VoiceArchiveService } from '../../runtime-services/audio/voice-archive-service'
import { createVideoSegmentBackfillWorker } from '../../runtime-services/analysis-queue-service/analysis-queue-host'
import { AnalysisQueueService } from '../../runtime-services/analysis-queue-service/analysis-queue-service'
import { databaseService } from '../../runtime-services/database/database-service'
import {
  registerSafeIpcHandler,
  ERR_AUTH_REQUIRED,
  type IpcMainLike
} from '../ipc-handlers/safe-ipc-handler'
import {
  ERR_DATABASE_NOT_READY,
  ERR_DB_PROBE_FAILED
} from '../../runtime-services/database/region-db-probe'
import { DB_QUARANTINED_CODE } from '../../runtime-services/database/database-service/shared'

describe('主进程模块加载期 TDZ 防护回归', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('VoiceArchiveService 构造期不瞬时访问 omniService.onReady，微任务排空后准确注册一次', async () => {
    const onReadySpy = vi.spyOn(omniService, 'onReady').mockImplementation(() => {})

    const service = new (VoiceArchiveService as any)()
    try {
      // 同步构造期严禁触碰 omniService（防止打包循环依赖 TDZ）
      expect(onReadySpy).not.toHaveBeenCalled()

      // 微任务排空后完成注册
      await Promise.resolve()
      expect(onReadySpy).toHaveBeenCalledTimes(1)
    } finally {
      service.stopCleanupTimer()
    }
  })

  it('createVideoSegmentBackfillWorker 的 executorDeps 使用惰性 getter，避免顶层提前解引用', () => {
    let workerRef: any
    workerRef = createVideoSegmentBackfillWorker({
      isMainQueueActive: () => false,
      emitSnapshotUpdate: () => {},
      onHibernationChange: () => {},
      wakeVisualBreakerWaiter: () => {},
      getSelf: () => workerRef
    })

    const executorDeps = (workerRef as any).deps.executorDeps
    for (const key of ['db', 'databaseService', 'anydocService', 'omniClient'] as const) {
      const desc = Object.getOwnPropertyDescriptor(executorDeps, key)
      expect(typeof desc?.get).toBe('function')
    }
  })

  it('registerSafeIpcHandler 惰性构建结构化错误码集合并完整映射全部 6 个错误码', async () => {
    const handlers = new Map<string, (...args: any[]) => Promise<any>>()
    const fakeIpc: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener as any)
      }
    }

    const expectedCodes = [
      ERR_DATABASE_NOT_READY,
      ERR_REGION_UNRESOLVED,
      ERR_DB_PROBE_FAILED,
      ERR_AUTH_REQUIRED,
      DB_QUARANTINED_CODE,
      'ERR_QUITTING'
    ]

    for (const code of expectedCodes) {
      const channel = `test-tdz-safe-ipc/${code}`
      registerSafeIpcHandler(
        channel,
        async () => {
          const err = new Error(`mock ${code}`) as Error & { code?: string }
          err.code = code
          throw err
        },
        fakeIpc
      )

      const res = await handlers.get(channel)!({} as any)
      expect(res).toMatchObject({ ok: false, code })
    }
  })

  it('AnalysisQueueService 构造期不瞬时触碰 databaseService FTS 钩子，微任务排空后完成安装', async () => {
    const dirtyHookSpy = vi
      .spyOn(databaseService as any, 'setBodyFtsDirtyHook')
      .mockImplementation(() => {})
    const beforeCloseSpy = vi
      .spyOn(databaseService as any, 'setBeforeCloseHook')
      .mockImplementation(() => {})

    new AnalysisQueueService()
    expect(dirtyHookSpy).not.toHaveBeenCalled()
    expect(beforeCloseSpy).not.toHaveBeenCalled()

    await Promise.resolve()
    expect(dirtyHookSpy).toHaveBeenCalledTimes(1)
    expect(beforeCloseSpy).toHaveBeenCalledTimes(1)
  })
})
