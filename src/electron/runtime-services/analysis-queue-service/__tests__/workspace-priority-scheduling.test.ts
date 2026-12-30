import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('electron', () => {
  const mockApp = {
    getPath: vi.fn(() => '/tmp/mock-user-data'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  }
  const mockPowerMonitor = { on: vi.fn() }
  const mockIpc = { on: vi.fn(), handle: vi.fn() }
  return {
    default: { app: mockApp, ipcMain: mockIpc, powerMonitor: mockPowerMonitor },
    app: mockApp,
    ipcMain: mockIpc,
    powerMonitor: mockPowerMonitor
  }
})

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    get(key: string, def?: any) {
      return this._store[key] ?? def
    }
    set(key: string, val: any) {
      this._store[key] = val
    }
    onDidChange() {}
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

import { AnalysisQueueService } from '../analysis-queue-service'
import { databaseService } from '../../database/database-service'
import { idleBackfillCoordinator } from '../../system/idle-backfill-coordinator'

describe('AnalysisQueueService: 当前工作目录优先调度与跨工作区抢占', () => {
  let service: AnalysisQueueService

  beforeEach(() => {
    vi.restoreAllMocks()
    idleBackfillCoordinator.dispose()
    service = new AnalysisQueueService()
  })

  it('无参 start() 时必须将当前工作目录置顶至运行栈末尾（最先分析）', async () => {
    const internal = service as any
    internal.isProcessingLoopActive = true
    internal.runningWorkspaceStack = []
    internal.queueManager = {
      getSnapshot: () => ({ items: [], running: true })
    }

    vi.spyOn(databaseService, 'getAllWorkspaceDirectories').mockResolvedValue([
      { id: 1, path: 'D:\\ws1', name: 'ws1', isActive: true } as any,
      { id: 2, path: 'D:\\ws2', name: 'ws2', isActive: false } as any,
      { id: 3, path: 'D:\\ws3', name: 'ws3', isActive: false } as any
    ])
    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 1,
      path: 'D:\\ws1',
      name: 'ws1',
      isActive: true
    } as any)

    await service.start()

    // 栈顶（数组末尾）必须是当前工作目录 1，而不是按列表顺序最后的 3
    expect(internal.runningWorkspaceStack).toEqual([2, 3, 1])
  })

  it('其它工作区正在执行分析周期（非预热阶段）时，start(currentWsId) 必须置顶并立即触发 preempt 抢占', async () => {
    const internal = service as any
    internal.isProcessingLoopActive = true
    internal.running = true
    internal.runningWorkspaceStack = [1, 2]
    internal.warmingUpWorkspaceId = null
    internal.activeCycleWorkspaceId = 2
    internal.queueManager = {
      getSnapshot: () => ({ items: [], running: true })
    }

    vi.spyOn(internal, 'ensureWorkspaceConfigReadyOrBrake').mockResolvedValue(true)
    const abortSpy = vi.spyOn(internal, 'triggerAbort')
    const wakeSpy = vi.spyOn(internal, 'wakeVisualBreakerWaiter')

    await service.start(1)

    expect(internal.runningWorkspaceStack).toEqual([2, 1])
    expect(abortSpy).toHaveBeenCalledWith('preempt')
    expect(wakeSpy).toHaveBeenCalledTimes(1)
  })

  it('主循环已在运行其它工作目录时，在当前工作目录调用 addItems 必须立即置顶并抢占当前工作目录', async () => {
    const internal = service as any
    internal.isInitialized = true
    internal.isProcessingLoopActive = true
    internal.running = true
    internal.runningWorkspaceStack = [2]
    internal.activeCycleWorkspaceId = 2
    internal.queueManager = {
      addItems: vi.fn().mockResolvedValue({
        addedCount: 2,
        updatedCount: 0,
        blockedCount: 0,
        blockedWorkspaces: [],
        enqueuedWorkspaceIds: [1]
      }),
      getSnapshot: () => ({ items: [], running: true })
    }

    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 1,
      path: 'D:\\ws1',
      name: 'ws1',
      isActive: true
    } as any)
    vi.spyOn(internal, 'ensureWorkspaceConfigReadyOrBrake').mockResolvedValue(true)
    const startSpy = vi.spyOn(service, 'start')
    const abortSpy = vi.spyOn(internal, 'triggerAbort')

    await service.addItems([{ path: 'D:\\ws1\\a.txt', name: 'a.txt', size: 10, type: '.txt' }])
    // 等待 void host.start(currentWsId) 异步微任务落定
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(startSpy).toHaveBeenCalledWith(1)
    expect(internal.runningWorkspaceStack).toEqual([2, 1])
    expect(abortSpy).toHaveBeenCalledWith('preempt')
  })

  it('主循环已在运行当前工作目录时，后台向其它工作目录 addItems 不得抢占当前工作目录，而是排入栈底', async () => {
    const internal = service as any
    internal.isInitialized = true
    internal.isProcessingLoopActive = true
    internal.running = true
    internal.runningWorkspaceStack = [1]
    internal.activeCycleWorkspaceId = 1
    internal.queueManager = {
      addItems: vi.fn().mockResolvedValue({
        addedCount: 1,
        updatedCount: 0,
        blockedCount: 0,
        blockedWorkspaces: [],
        enqueuedWorkspaceIds: [2]
      }),
      getSnapshot: () => ({ items: [], running: true })
    }

    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 1,
      path: 'D:\\ws1',
      name: 'ws1',
      isActive: true
    } as any)
    const startSpy = vi.spyOn(service, 'start')
    const abortSpy = vi.spyOn(internal, 'triggerAbort')

    await service.addItems([{ path: 'D:\\ws2\\b.txt', name: 'b.txt', size: 10, type: '.txt' }])
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(startSpy).not.toHaveBeenCalled()
    expect(abortSpy).not.toHaveBeenCalled()
    // ws2 排入栈底，栈顶仍是当前工作目录 ws1
    expect(internal.runningWorkspaceStack).toEqual([2, 1])
  })

  it('切换当前工作目录调用 prioritizeWorkspaceIfRunning：运行中且有 pending 任务则抢占置顶；已暂停则不拉起', async () => {
    const internal = service as any
    internal.isProcessingLoopActive = true
    internal.running = true
    internal.runningWorkspaceStack = [2]
    internal.activeCycleWorkspaceId = 2
    internal.queueManager = {
      getSnapshot: (_?: number, wsId?: number) => ({
        items:
          wsId === 1 ? [{ id: 10, workspaceId: 1, status: 'pending', path: 'D:\\ws1\\a.txt' }] : [],
        running: true
      })
    }

    vi.spyOn(internal, 'ensureWorkspaceConfigReadyOrBrake').mockResolvedValue(true)
    const abortSpy = vi.spyOn(internal, 'triggerAbort')

    await service.prioritizeWorkspaceIfRunning(1)
    expect(internal.runningWorkspaceStack).toEqual([2, 1])
    expect(abortSpy).toHaveBeenCalledWith('preempt')

    // 若队列已暂停，切换目录绝不擅自启动
    abortSpy.mockClear()
    internal.running = false
    internal.isProcessingLoopActive = false
    internal.userPaused = true
    internal.runningWorkspaceStack = []
    const startSpy = vi.spyOn(service, 'start')
    const idleSpy = vi
      .spyOn(idleBackfillCoordinator, 'scheduleOnMainQueueIdle')
      .mockImplementation(() => {})
    await service.prioritizeWorkspaceIfRunning(1)
    expect(startSpy).not.toHaveBeenCalled()
    expect(idleSpy).not.toHaveBeenCalled()

    // 若队列空闲且未暂停，切换目录仍不拉起主队列，但应按防抖调度新激活工作区的空闲补全
    internal.userPaused = false
    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 5,
      path: 'D:\\ws5',
      name: 'ws5',
      isActive: true
    } as any)
    await service.prioritizeWorkspaceIfRunning(5)
    expect(startSpy).not.toHaveBeenCalled()
    expect(idleSpy).toHaveBeenCalledWith(5, 'workspace_switched')
  })

  it('多工作区队列自然排空：空闲级联调度目标工作区应取当前激活工作区而非栈底工作区', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [1]
    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 4,
      path: 'G:\\ws4',
      name: 'ws4',
      isActive: true
    } as any)
    vi.spyOn(internal, 'schedulePanClusterPrecomputeAfterDrain').mockImplementation(
      (_wsId: number, onSettled?: () => void) => {
        onSettled?.()
        return true
      }
    )
    const idleSpy = vi
      .spyOn(idleBackfillCoordinator, 'scheduleOnMainQueueIdle')
      .mockImplementation(() => {})

    const res = await internal.advanceOrStopWorkspaceQueue(1)
    expect(res).toBe('break')
    expect(idleSpy).toHaveBeenCalledTimes(1)
    expect(idleSpy).toHaveBeenCalledWith(4, 'queue_drained')
  })

  it('冷启动空队列兜底：未运行且未暂停时触发 startup_idle，运行或暂停时静默跳过', async () => {
    const internal = service as any
    internal.running = false
    internal.isProcessingLoopActive = false
    internal.runningWorkspaceStack = []
    internal.userPaused = false
    internal.systemQuotaPaused = false

    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 4,
      path: 'G:\\ws4',
      name: 'ws4',
      isActive: true
    } as any)
    const idleSpy = vi
      .spyOn(idleBackfillCoordinator, 'scheduleOnMainQueueIdle')
      .mockImplementation(() => {})

    await internal.scheduleStartupIdleBackfillIfIdle()
    expect(idleSpy).toHaveBeenCalledTimes(1)
    expect(idleSpy).toHaveBeenCalledWith(4, 'startup_idle')

    idleSpy.mockClear()
    internal.userPaused = true
    await internal.scheduleStartupIdleBackfillIfIdle()
    expect(idleSpy).not.toHaveBeenCalled()
  })

  it('AC-4/5/11/12/13/22: 全局暂停下 addItems 三分支意图与系统配额硬停正交隔离', async () => {
    const internal = service as any
    internal.isInitialized = true
    const addItemsMock = vi.fn().mockResolvedValue({
      addedCount: 1,
      updatedCount: 0,
      blockedCount: 0,
      blockedWorkspaces: [],
      enqueuedWorkspaceIds: [1]
    })
    internal.queueManager = {
      addItems: addItemsMock,
      getSnapshot: () => ({ items: [], running: false })
    }
    vi.spyOn(databaseService, 'getCurrentWorkspaceDirectory').mockResolvedValue({
      id: 1,
      path: 'D:\\ws1',
      name: 'ws1',
      isActive: true
    } as any)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    // 1) 主队列点击用户暂停 → 同步委托至全局暂停 SSOT
    await service.pause(1, { byUser: true })
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(true)
    expect(service.isUserPaused()).toBe(true)

    // 2) internal 入队（修改文件/自动恢复/维护）不得解除全局暂停或拉起主队列
    await service.addItems(
      [{ path: 'D:\\ws1\\mod.jpg', name: 'mod.jpg', size: 10, type: '.jpg' }],
      false,
      { intent: 'internal' }
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(startSpy).not.toHaveBeenCalled()
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(true)

    // 3) user_new_file 全部去重（addedCount=0）不得解除全局暂停
    addItemsMock.mockResolvedValueOnce({
      addedCount: 0,
      updatedCount: 0,
      blockedCount: 0,
      blockedWorkspaces: [],
      enqueuedWorkspaceIds: []
    })
    await service.addItems(
      [{ path: 'D:\\ws1\\dup.jpg', name: 'dup.jpg', size: 10, type: '.jpg' }],
      false,
      { intent: 'user_new_file' }
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(startSpy).not.toHaveBeenCalled()
    expect(idleBackfillCoordinator.isGloballyUserPaused()).toBe(true)

    // 4) user_new_file (addedCount>0) 以 clearGlobalUserPause:true + byUser:false 启动，绝不借道 byUser:true 击穿 systemQuotaPaused（AC-4/13）
    await service.addItems(
      [{ path: 'D:\\ws1\\new2.jpg', name: 'new2.jpg', size: 10, type: '.jpg' }],
      false,
      { intent: 'user_new_file' }
    )
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(startSpy).toHaveBeenCalledWith(1, { clearGlobalUserPause: true, byUser: false })

    // 5) 实际调用 start(1, { clearGlobalUserPause: true, byUser: false }) 在 systemQuotaPaused=true 时保持配额锁不启动（AC-13）
    startSpy.mockRestore()
    internal.systemQuotaPaused = true
    await service.start(1, { clearGlobalUserPause: true, byUser: false })
    expect(internal.systemQuotaPaused).toBe(true)
    expect(internal.running).toBe(false)
  })
})
