// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type EventListener = (...args: any[]) => void

const {
  mockSend,
  mockGetAllWindows,
  mockIpcHandle,
  mockIpcHandlers,
  mockAutoUpdater,
  mockUpdaterListeners,
  mockSubscribePowerEvent,
  mockPowerUnsubscribe,
  mockEngineHotUpdateService,
  mockLogger,
  mockIsTestEnvironment
} = vi.hoisted(() => {
  const send = vi.fn()
  const ipcHandlers = new Map<string, (...args: any[]) => any>()
  const updaterListeners = new Map<string, EventListener[]>()
  const powerUnsubscribe = vi.fn()

  return {
    mockSend: send,
    mockGetAllWindows: vi.fn(() => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }
    ]),
    mockIpcHandlers: ipcHandlers,
    mockIpcHandle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      ipcHandlers.set(channel, handler)
    }),
    mockUpdaterListeners: updaterListeners,
    mockAutoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      disableWebInstaller: false,
      disableDifferentialDownload: false,
      allowPrerelease: false,
      logger: null as any,
      on: vi.fn((event: string, listener: EventListener) => {
        const list = updaterListeners.get(event) ?? []
        list.push(listener)
        updaterListeners.set(event, list)
      }),
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(null),
      downloadUpdate: vi.fn().mockResolvedValue(null),
      quitAndInstall: vi.fn()
    },
    mockPowerUnsubscribe: powerUnsubscribe,
    mockSubscribePowerEvent: vi.fn(() => powerUnsubscribe),
    mockEngineHotUpdateService: {
      reconcileAfterDesktopUpgrade: vi.fn(),
      startBackgroundPolling: vi.fn(),
      stopBackgroundPolling: vi.fn(),
      checkAllEngines: vi.fn().mockResolvedValue(undefined),
      getShellUpgradeFlags: vi.fn(() => ({ needsShellUpgrade: false, hasBrokenEngine: false }))
    },
    mockLogger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    },
    mockIsTestEnvironment: vi.fn(() => false)
  }
})

vi.mock('electron', () => ({
  app: {
    getVersion: () => '4.1.0',
    getPath: () => '/tmp/firefly-auto-update-toggle-test',
    isPackaged: true,
    quit: vi.fn(),
    exit: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: mockGetAllWindows
  },
  ipcMain: {
    handle: mockIpcHandle
  },
  shell: {
    openPath: vi.fn().mockResolvedValue('')
  }
}))

vi.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    logger: mockLogger,
    isTestEnvironment: () => mockIsTestEnvironment(),
    isE2ETestEnvironment: () => false
  }
})

vi.mock('../../../main/power-hub', () => ({
  subscribePowerEvent: mockSubscribePowerEvent
}))

vi.mock('../../../main/worktree-env', () => ({
  resolveAppRegion: vi.fn(() => 'cn'),
  isQuittingForRegionSwitch: vi.fn(() => false)
}))

vi.mock('../engine-hot-update-service', () => ({
  engineHotUpdateService: mockEngineHotUpdateService
}))

vi.mock('../auto-update-multi-socket-executor', () => ({
  attachMultiSocketDownloadAccelerator: vi.fn()
}))

vi.mock('../file-download-service', () => ({
  checkDiskSpace: vi.fn(() => ({ sufficient: true, requiredBytes: 0, availableBytes: 9e9 }))
}))

vi.mock('../shutdown-coordinator', () => ({
  runShutdownSequence: vi.fn().mockResolvedValue({ canProceed: true, blockedBy: [] }),
  runShutdownSequenceWithOverallTimeout: vi
    .fn()
    .mockResolvedValue({ canProceed: true, blockedBy: [] })
}))

import {
  AutoUpdateService,
  autoUpdateService,
  type AutoUpdatePreferenceStore
} from '../auto-update-service'
import { registerUpdateIPCHandlers } from '../../../main/ipc-handlers/update'
import type { DistributionUpdatePolicy } from '../distribution-channel'

const STANDALONE_POLICY: DistributionUpdatePolicy = {
  channel: 'standalone',
  managedByStore: false,
  allowModularResourceDownload: true
}

const MSIX_POLICY: DistributionUpdatePolicy = {
  channel: 'msix',
  managedByStore: true,
  allowModularResourceDownload: true
}

const FLATPAK_POLICY: DistributionUpdatePolicy = {
  channel: 'flatpak',
  managedByStore: true,
  allowModularResourceDownload: true
}

function emitUpdaterEvent(event: string, payload?: any): void {
  const listeners = mockUpdaterListeners.get(event) ?? []
  for (const listener of listeners) {
    listener(payload)
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: any) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('AutoUpdateService 自动更新开关状态机、代际守卫与 IPC 校验（Ticket 02）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdaterListeners.clear()
    mockIpcHandlers.clear()
    mockIsTestEnvironment.mockReturnValue(false)
    mockAutoUpdater.autoDownload = false
    mockAutoUpdater.autoInstallOnAppQuit = false
    mockAutoUpdater.disableDifferentialDownload = false
    mockAutoUpdater.checkForUpdates.mockResolvedValue(null)
    mockAutoUpdater.downloadUpdate.mockResolvedValue(null)
    mockSubscribePowerEvent.mockImplementation(() => mockPowerUnsubscribe)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    AutoUpdateService.setInstanceForTesting(null)
  })

  describe('偏好存储注入与兜底语义', () => {
    it('默认纯内存适配器 standalone 为 true，msix/flatpak 恒为 false', () => {
      const standalone = new AutoUpdateService(STANDALONE_POLICY)
      expect(standalone.getState().autoUpdateEnabled).toBe(true)

      const msix = new AutoUpdateService(MSIX_POLICY)
      expect(msix.getState().autoUpdateEnabled).toBe(false)

      const flatpak = new AutoUpdateService(FLATPAK_POLICY)
      expect(flatpak.getState().autoUpdateEnabled).toBe(false)
    })

    it('setPreferenceStore 在读取非布尔脏值或抛异常时记录 warn 并回退 true，绝不写回磁盘', () => {
      const setSpy = vi.fn().mockResolvedValue(undefined)
      const svc = new AutoUpdateService(STANDALONE_POLICY)

      svc.setPreferenceStore({
        getAutoUpdateEnabled: () => 'corrupted' as unknown as boolean,
        setAutoUpdateEnabled: setSpy
      })
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      expect(mockLogger.warn).toHaveBeenCalled()
      expect(setSpy).not.toHaveBeenCalled()

      mockLogger.warn.mockClear()
      svc.setPreferenceStore({
        getAutoUpdateEnabled: () => {
          throw new Error('disk read failed')
        },
        setAutoUpdateEnabled: setSpy
      })
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      expect(mockLogger.warn).toHaveBeenCalled()
      expect(setSpy).not.toHaveBeenCalled()
    })

    it('setPreferenceStore 未初始化前不广播 emitState；初始化后变更值时协调运行态并广播', async () => {
      const svc = new AutoUpdateService(STANDALONE_POLICY)
      svc.setPreferenceStore({
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      expect(svc.getState().autoUpdateEnabled).toBe(false)
      expect(mockSend).not.toHaveBeenCalled()

      svc.initialize()
      await (svc as any).initPromise
      expect(mockEngineHotUpdateService.startBackgroundPolling).not.toHaveBeenCalled()
      expect(mockEngineHotUpdateService.stopBackgroundPolling).toHaveBeenCalledTimes(1)

      svc.setPreferenceStore({
        getAutoUpdateEnabled: () => true,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      expect(mockEngineHotUpdateService.startBackgroundPolling).toHaveBeenCalledTimes(1)
      expect(mockSend).toHaveBeenCalledWith(
        'update:status-changed',
        expect.objectContaining({ autoUpdateEnabled: true, downloadedFilePath: null })
      )

      // 清理调度器避免残留定时器
      ;(svc as any).stopBackgroundSchedulers()
    })
  })

  describe('AC-3: setAutoUpdateEnabled 持久化、失败回滚与同值幂等', () => {
    it('setAutoUpdateEnabled(false) 持久化成功后同步状态、脱敏返回并广播', async () => {
      let persisted = true
      const store: AutoUpdatePreferenceStore = {
        getAutoUpdateEnabled: () => persisted,
        setAutoUpdateEnabled: vi.fn(async val => {
          persisted = val
        })
      }
      const svc = new AutoUpdateService(STANDALONE_POLICY, store)
      ;(svc as any).state.downloadedFilePath = 'C:\\secret\\installer.exe'

      const dto = await svc.setAutoUpdateEnabled(false)
      expect(store.setAutoUpdateEnabled).toHaveBeenCalledWith(false)
      expect(persisted).toBe(false)
      expect(svc.getState().autoUpdateEnabled).toBe(false)
      expect(dto.autoUpdateEnabled).toBe(false)
      expect(dto.downloadedFilePath).toBeNull()
      expect(svc.getState().downloadedFilePath).toBe('C:\\secret\\installer.exe')
      expect(mockSend).toHaveBeenCalledWith(
        'update:status-changed',
        expect.objectContaining({ autoUpdateEnabled: false, downloadedFilePath: null })
      )
    })

    it('落盘抛错（异步 reject 与同步 throw）时 reject、不篡改内存态与代际号，且不毒化后续队列', async () => {
      let mode: 'reject' | 'throw' | 'ok' = 'reject'
      const store: AutoUpdatePreferenceStore = {
        getAutoUpdateEnabled: () => true,
        setAutoUpdateEnabled: vi.fn((val: boolean) => {
          if (mode === 'reject') return Promise.reject(new Error('disk full'))
          if (mode === 'throw') throw new Error('sync io error')
          return Promise.resolve()
        })
      }
      const svc = new AutoUpdateService(STANDALONE_POLICY, store)
      const genBefore = (svc as any).preferenceGeneration

      await expect(svc.setAutoUpdateEnabled(false)).rejects.toThrow('disk full')
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      expect((svc as any).preferenceGeneration).toBe(genBefore)

      mode = 'throw'
      await expect(svc.setAutoUpdateEnabled(false)).rejects.toThrow('sync io error')
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      expect((svc as any).preferenceGeneration).toBe(genBefore)

      // 队列未被毒化，后续正常落盘应成功
      mode = 'ok'
      const res = await svc.setAutoUpdateEnabled(false)
      expect(res.autoUpdateEnabled).toBe(false)
      expect((svc as any).preferenceGeneration).toBe(genBefore + 1)
    })

    it('相同值重复调用幂等跳过落盘但返回 getPublicState()，且不豁免 triggerCheck / available 续传', async () => {
      const setSpy = vi.fn().mockResolvedValue(undefined)
      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => true,
        setAutoUpdateEnabled: setSpy
      })
      const checkSpy = vi.spyOn(svc, 'checkForUpdates').mockResolvedValue(svc.getState())

      const dto1 = await svc.setAutoUpdateEnabled(true)
      expect(setSpy).not.toHaveBeenCalled()
      expect(checkSpy).not.toHaveBeenCalled()
      expect(dto1.autoUpdateEnabled).toBe(true)
      expect(dto1.downloadedFilePath).toBeNull()

      // 同值 true + triggerCheck: true 仍应触发 enable-transition 检查
      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      expect(setSpy).not.toHaveBeenCalled()
      expect(checkSpy).toHaveBeenCalledWith(false, 'enable-transition', 0)
    })
  })

  describe('AC-3 & AC-5: 并发串行锁、代际守卫、非阻塞触发与开→关→开三连切', () => {
    it('并发 setAutoUpdateEnabled(true, { triggerCheck: true }) 后紧接 setAutoUpdateEnabled(false) 按 FIFO 收敛且 0 误检查/0 误下载', async () => {
      const firstPersist = createDeferred<void>()
      const secondPersist = createDeferred<void>()
      let callCount = 0
      const store: AutoUpdatePreferenceStore = {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn(async () => {
          callCount += 1
          if (callCount === 1) return firstPersist.promise
          return secondPersist.promise
        })
      }

      const svc = new AutoUpdateService(STANDALONE_POLICY, store)
      const probeDeferred = createDeferred<'alive'>()
      vi.spyOn(svc, 'probeEndpoint').mockReturnValue(probeDeferred.promise)

      const p1 = svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      const p2 = svc.setAutoUpdateEnabled(false)

      // 放行第一次持久化（true）：内部 fire-and-forget 触发 checkForUpdates(false, 'enable-transition', 1) 并停在 probeEndpoint
      firstPersist.resolve()
      const res1 = await p1
      expect(res1.autoUpdateEnabled).toBe(true)

      // 放行第二次持久化（false）：preferenceGeneration 升至 2，autoUpdateEnabled 回到 false
      secondPersist.resolve()
      const res2 = await p2
      expect(res2.autoUpdateEnabled).toBe(false)

      // 此时 probeEndpoint 返回，但因代际号过期，必须中止，绝不调用 updater.checkForUpdates，且状态不卡在 checking
      probeDeferred.resolve('alive')
      await new Promise(r => setTimeout(r, 20))

      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()
      expect(svc.getState().autoUpdateEnabled).toBe(false)
      expect(svc.getState().status).toBe('idle')
    })

    it('开→关→开三连切（重开先于在途 updater.checkForUpdates 完成）不卡 checking 且按最新开关态自动下载', async () => {
      const svc = new AutoUpdateService(STANDALONE_POLICY)
      await (svc as any).ensureUpdaterInitialized()
      vi.spyOn(svc, 'probeEndpoint').mockResolvedValue('alive')

      const checkDeferred = createDeferred<null>()
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(() => checkDeferred.promise)

      // 1. 初始开启态发起检查，停在 updater.checkForUpdates() 在途
      const inFlight = svc.checkForUpdates(false, 'enable-transition', 0)
      await new Promise(r => setTimeout(r, 10))
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(svc.getState().status).toBe('checking')

      // 2. 关 -> 开（在途请求尚未返回）
      await svc.setAutoUpdateEnabled(false)
      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      expect(svc.getState().autoUpdateEnabled).toBe(true)

      // 3. 在途请求返回并触发 update-available：终态绝不丢弃，且因最新 autoUpdateEnabled === true 自动启动下载
      emitUpdaterEvent('update-available', {
        version: '4.2.0',
        releaseNotes: 'notes',
        releaseDate: '2026-12-18',
        files: [{ size: 1024 }]
      })
      checkDeferred.resolve(null)
      await inFlight
      await new Promise(r => setTimeout(r, 10))

      expect(svc.getState().status).toBe('downloading')
      expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    })

    it('status === available 时切回 true（无论 triggerCheck 真假）立即非阻塞续传下载', async () => {
      const downloadDeferred = createDeferred<null>()
      mockAutoUpdater.downloadUpdate.mockReturnValue(downloadDeferred.promise)

      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      await (svc as any).ensureUpdaterInitialized()
      vi.spyOn(svc, 'probeEndpoint').mockResolvedValue('alive')

      // 手动检查命中常规新版：关闭态停留在 available 且 0 下载
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        emitUpdaterEvent('update-available', {
          version: '4.2.0',
          releaseNotes: 'new',
          files: [{ size: 1024 }]
        })
        return null
      })
      await svc.checkForUpdates(true)
      expect(svc.getState().status).toBe('available')
      expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()

      // 切回 true（即使 triggerCheck: false）立即非阻塞 resolve，并异步触发 downloadUpdate
      const res = await svc.setAutoUpdateEnabled(true, { triggerCheck: false })
      expect(res.autoUpdateEnabled).toBe(true)
      await new Promise(r => setTimeout(r, 10))
      expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)

      downloadDeferred.resolve(null)
    })

    it('idle 态 setAutoUpdateEnabled(true, { triggerCheck: true }) 立即非阻塞 resolve 并触发 enable-transition 检查', async () => {
      const probeDeferred = createDeferred<'alive'>()
      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      vi.spyOn(svc, 'probeEndpoint').mockReturnValue(probeDeferred.promise)

      const res = await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      expect(res.autoUpdateEnabled).toBe(true)
      // 在 probeDeferred 尚未 resolve 时，setAutoUpdateEnabled 已经返回
      expect(svc.getState().status).toBe('checking')

      probeDeferred.resolve('alive')
      await new Promise(r => setTimeout(r, 10))
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    })

    it('probeEndpoint 延迟在途时发生 开(triggerCheck) -> 关 -> 再开(triggerCheck)：旧代际中止后新代际检查不被吞并立即执行', async () => {
      const firstProbe = createDeferred<'alive'>()
      const secondProbe = createDeferred<'alive'>()
      let probeCalls = 0

      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      await (svc as any).ensureUpdaterInitialized()
      const probeSpy = vi.spyOn(svc, 'probeEndpoint').mockImplementation(() => {
        probeCalls += 1
        return probeCalls === 1 ? firstProbe.promise : secondProbe.promise
      })

      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        emitUpdaterEvent('update-available', {
          version: '4.2.0',
          releaseNotes: 'notes',
          files: [{ size: 1024 }]
        })
        return null
      })

      // 1. 首次开启（gen=1）：进入 probeEndpoint 在途
      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      await new Promise(r => setTimeout(r, 10))
      expect(probeSpy).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()

      // 2. 探针尚未返回前：关闭（gen=2）-> 再开启（gen=3, triggerCheck: true）
      await svc.setAutoUpdateEnabled(false)
      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      expect(svc.getState().autoUpdateEnabled).toBe(true)
      // 并发期间不会提前发起第二次探针，仍复用单飞通道等待旧探针收尾
      expect(probeSpy).toHaveBeenCalledTimes(1)

      // 3. 旧代际探针返回：被 stale guard 中止后应自动补发 gen=3 的新检查
      firstProbe.resolve('alive')
      await new Promise(r => setTimeout(r, 20))
      expect(probeSpy).toHaveBeenCalledTimes(2)
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()

      // 4. 新代际探针返回：正常执行 updater.checkForUpdates 并自动下载
      secondProbe.resolve('alive')
      await new Promise(r => setTimeout(r, 20))
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(svc.getState().status).toBe('downloading')
    })

    it('probeEndpoint 延迟在途时发生 开 -> 关 -> 再开 -> 再关：待补发的新代际同样因过期被跳过（0 误检查）', async () => {
      const firstProbe = createDeferred<'alive'>()
      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      await (svc as any).ensureUpdaterInitialized()
      const probeSpy = vi.spyOn(svc, 'probeEndpoint').mockReturnValue(firstProbe.promise)

      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      await new Promise(r => setTimeout(r, 10))
      await svc.setAutoUpdateEnabled(false)
      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      await svc.setAutoUpdateEnabled(false)

      firstProbe.resolve('alive')
      await new Promise(r => setTimeout(r, 20))

      expect(probeSpy).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()
      expect(svc.getState().autoUpdateEnabled).toBe(false)
      expect(svc.getState().status).toBe('idle')
    })

    it('probeEndpoint 延迟在途时发生 开 -> 关 -> 手动检查：旧代际中止后手动检查不被吞', async () => {
      const firstProbe = createDeferred<'alive'>()
      const secondProbe = createDeferred<'alive'>()
      let probeCalls = 0

      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      await (svc as any).ensureUpdaterInitialized()
      const probeSpy = vi.spyOn(svc, 'probeEndpoint').mockImplementation(() => {
        probeCalls += 1
        return probeCalls === 1 ? firstProbe.promise : secondProbe.promise
      })

      await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
      await new Promise(r => setTimeout(r, 10))
      await svc.setAutoUpdateEnabled(false)

      const manualPromise = svc.checkForUpdates(true)
      firstProbe.resolve('alive')
      await new Promise(r => setTimeout(r, 20))
      expect(probeSpy).toHaveBeenCalledTimes(2)

      secondProbe.resolve('alive')
      await manualPromise
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-3: 后台调度句柄清理、启停对称与 scheduleInitialCheck 短路不污染单飞锁', () => {
    it('关闭态 initialize / scheduleInitialCheck / checkForUpdates(false) 均为 0 网络请求，且不缓存 initialCheckPromise', async () => {
      vi.useFakeTimers()
      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      const probeSpy = vi.spyOn(svc, 'probeEndpoint').mockResolvedValue('alive')

      svc.initialize()
      await (svc as any).initPromise
      await vi.advanceTimersByTimeAsync(10_000)

      expect(mockEngineHotUpdateService.reconcileAfterDesktopUpgrade).toHaveBeenCalledTimes(1)
      expect(mockEngineHotUpdateService.startBackgroundPolling).not.toHaveBeenCalled()
      expect(mockEngineHotUpdateService.stopBackgroundPolling).toHaveBeenCalledTimes(1)
      expect(mockSubscribePowerEvent).not.toHaveBeenCalled()
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false)

      // scheduleInitialCheck 短路且不污染 initialCheckPromise
      await svc.scheduleInitialCheck({ allowDifferentialCache: false })
      expect(svc.isDifferentialCacheAllowed()).toBe(false)
      expect((svc as any).initialCheckPromise).toBeNull()

      // background 检查短路
      await svc.checkForUpdates(false)
      expect(probeSpy).not.toHaveBeenCalled()
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()

      // 后续切回 true 时，scheduleInitialCheck 可正常执行，不会被旧短路锁死
      await svc.setAutoUpdateEnabled(true)
      expect(mockEngineHotUpdateService.startBackgroundPolling).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true)

      await svc.scheduleInitialCheck({ allowDifferentialCache: true })
      expect(probeSpy).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
      ;(svc as any).stopBackgroundSchedulers()
    })

    it('开启态 -> 关闭态 -> 开启态：3 类调度句柄与唤醒防孤儿清理、退订与热更轮询对称恢复且无重复监听', async () => {
      vi.useFakeTimers()
      let capturedResumeHandler: (() => void) | null = null
      mockSubscribePowerEvent.mockImplementation((_ev: string, handler: () => void) => {
        capturedResumeHandler = handler
        return mockPowerUnsubscribe
      })

      const svc = new AutoUpdateService(STANDALONE_POLICY)
      const checkSpy = vi.spyOn(svc, 'checkForUpdates').mockResolvedValue(svc.getState())

      svc.initialize()
      await (svc as any).initPromise
      expect(mockEngineHotUpdateService.startBackgroundPolling).toHaveBeenCalledTimes(1)
      expect(mockSubscribePowerEvent).toHaveBeenCalledTimes(1)
      expect((svc as any).initialDelayTimer).not.toBeNull()
      expect((svc as any).pollTimer).not.toBeNull()
      expect((svc as any).powerResumeUnsubscribe).not.toBeNull()

      // 连续触发两次唤醒，验证只保留一个 resumeDelayTimer（不产生孤儿定时器）
      capturedResumeHandler?.()
      const firstResumeTimer = (svc as any).resumeDelayTimer
      capturedResumeHandler?.()
      const secondResumeTimer = (svc as any).resumeDelayTimer
      expect(firstResumeTimer).not.toBeNull()
      expect(secondResumeTimer).not.toBe(firstResumeTimer)

      // 切到关闭态：全部 3 类定时器清理、powerResumeUnsubscribe 调用、热更停止、autoInstallOnAppQuit=false
      await svc.setAutoUpdateEnabled(false)
      expect((svc as any).initialDelayTimer).toBeNull()
      expect((svc as any).resumeDelayTimer).toBeNull()
      expect((svc as any).pollTimer).toBeNull()
      expect((svc as any).powerResumeUnsubscribe).toBeNull()
      expect(mockPowerUnsubscribe).toHaveBeenCalledTimes(1)
      expect(mockEngineHotUpdateService.stopBackgroundPolling).toHaveBeenCalledTimes(1)
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false)

      // 推进 5 小时也不应触发任何后台检查
      await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000)
      expect(checkSpy).not.toHaveBeenCalled()

      // 切回开启态：对称恢复热更轮询与 powerMonitor 订阅，且不重复注册
      await svc.setAutoUpdateEnabled(true)
      expect(mockEngineHotUpdateService.startBackgroundPolling).toHaveBeenCalledTimes(2)
      expect(mockSubscribePowerEvent).toHaveBeenCalledTimes(2)
      expect((svc as any).pollTimer).not.toBeNull()
      expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true)
      ;(svc as any).stopBackgroundSchedulers()
    })
  })

  describe('AC-3: 手动检查与强更下载策略', () => {
    it('关闭态手动 checkForUpdates(true) 命中常规新版停在 available（0 下载），命中强更仍自动下载', async () => {
      const svc = new AutoUpdateService(STANDALONE_POLICY, {
        getAutoUpdateEnabled: () => false,
        setAutoUpdateEnabled: vi.fn().mockResolvedValue(undefined)
      })
      await (svc as any).ensureUpdaterInitialized()
      vi.spyOn(svc, 'probeEndpoint').mockResolvedValue('alive')

      // 常规更新：不自动下载
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        emitUpdaterEvent('update-available', {
          version: '4.2.0',
          files: [{ size: 1024 }]
        })
        return null
      })
      await svc.checkForUpdates(true)
      expect(svc.getState().status).toBe('available')
      expect(svc.getState().isMandatory).toBe(false)
      expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()

      // 强制更新（minVersion > currentVersion 4.1.0）：即使自动更新关闭也允许自动下载
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        emitUpdaterEvent('update-available', {
          version: '4.3.0',
          minVersion: '4.2.0',
          files: [{ size: 1024 }]
        })
        return null
      })
      await svc.checkForUpdates(true)
      await new Promise(r => setTimeout(r, 10))
      expect(svc.getState().isMandatory).toBe(true)
      expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC-6: 商店托管态恒不可开启（0 磁盘 / 0 网络）', () => {
    for (const [label, policy] of [
      ['msix', MSIX_POLICY],
      ['flatpak', FLATPAK_POLICY]
    ] as const) {
      it(`${label}: setAutoUpdateEnabled(true, { triggerCheck: true }) 恒返回 autoUpdateEnabled: false 且 0 磁盘与网络写入`, async () => {
        const setSpy = vi.fn().mockResolvedValue(undefined)
        const svc = new AutoUpdateService(policy, {
          getAutoUpdateEnabled: () => true,
          setAutoUpdateEnabled: setSpy
        })
        const probeSpy = vi.spyOn(svc, 'probeEndpoint').mockResolvedValue('alive')

        const res = await svc.setAutoUpdateEnabled(true, { triggerCheck: true })
        expect(res.autoUpdateEnabled).toBe(false)
        expect(res.managedByStore).toBe(true)
        expect(res.distributionChannel).toBe(label)
        expect(setSpy).not.toHaveBeenCalled()
        expect(probeSpy).not.toHaveBeenCalled()
        expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
      })
    }
  })

  describe('AC-3: IPC update:set-auto-update-enabled 严格运行时参数校验', () => {
    it('非法 enabled 或非法 options / options.triggerCheck 直接抛出 TypeError，合法参数正确透传', async () => {
      const setAutoSpy = vi.spyOn(autoUpdateService, 'setAutoUpdateEnabled')

      registerUpdateIPCHandlers()
      const handler = mockIpcHandlers.get('update:set-auto-update-enabled')
      expect(handler).toBeTypeOf('function')

      await expect(handler!({}, 'false')).rejects.toThrow(TypeError)
      await expect(handler!({}, 1)).rejects.toThrow(TypeError)
      await expect(handler!({}, null)).rejects.toThrow(TypeError)
      await expect(handler!({}, undefined)).rejects.toThrow(TypeError)
      await expect(handler!({}, true, null)).rejects.toThrow(TypeError)
      await expect(handler!({}, true, 'invalid')).rejects.toThrow(TypeError)
      await expect(handler!({}, true, [])).rejects.toThrow(TypeError)
      await expect(handler!({}, true, { triggerCheck: 'true' })).rejects.toThrow(TypeError)
      expect(setAutoSpy).not.toHaveBeenCalled()

      const res1 = await handler!({}, false)
      expect(setAutoSpy).toHaveBeenCalledWith(false, undefined)
      expect(res1.autoUpdateEnabled).toBe(false)

      const res2 = await handler!({}, true, { triggerCheck: false })
      expect(setAutoSpy).toHaveBeenCalledWith(true, { triggerCheck: false })
      expect(res2.autoUpdateEnabled).toBe(true)
    })
  })
})
