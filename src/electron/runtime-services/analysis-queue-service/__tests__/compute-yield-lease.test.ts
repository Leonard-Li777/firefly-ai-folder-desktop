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

describe('AnalysisQueueService: 高优归类/聚类算力让路租约 (computeYieldLease)', () => {
  let service: AnalysisQueueService

  beforeEach(() => {
    service = new AnalysisQueueService()
  })

  it('运行中队列申请租约时自动暂停全队列且不置位 userPaused，释放后按原运行栈优先级自动恢复', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [10, 20]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')

    expect(internal.running).toBe(false)
    expect(internal.runningWorkspaceStack).toEqual([])
    expect(service.isUserPaused()).toBe(false)
    expect(service.isAutoYieldedForOrganize()).toBe(true)
    expect(service.getSnapshot().autoYieldedForOrganize).toBe(true)

    release()

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(service.getSnapshot().autoYieldedForOrganize).toBe(false)
    expect(internal.runningWorkspaceStack).toContain(10)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith(20)
  })

  it('队列原本空闲时申请/释放租约，不置位 autoYieldedForOrganize 且释放后不会误启动队列', async () => {
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(service.getSnapshot().autoYieldedForOrganize).toBe(false)

    release()

    expect(startSpy).not.toHaveBeenCalled()
  })

  it('嵌套/并发租约采用引用计数，仅当最后一个租约释放时才自动恢复队列', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [7]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release1 = await service.acquireComputeYieldLease('calculate-file-paths-cosine')
    const release2 = await service.acquireComputeYieldLease('virtual-directory-reorganize')

    expect(service.isAutoYieldedForOrganize()).toBe(true)

    release1()
    // 仍有租约未释放，不应提前恢复
    expect(service.isAutoYieldedForOrganize()).toBe(true)
    expect(startSpy).not.toHaveBeenCalled()

    // 重复调用已释放的回调应幂等
    release1()
    expect(startSpy).not.toHaveBeenCalled()

    release2()
    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith(7)
  })

  it('withComputeYieldLease 即使任务抛错也会在 finally 中释放租约并自动恢复队列', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [3]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    await expect(
      service.withComputeYieldLease('smart-cluster-hac', async () => {
        expect(service.isAutoYieldedForOrganize()).toBe(true)
        throw new Error('cluster failed')
      })
    ).rejects.toThrow('cluster failed')

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith(3)
  })

  it('让路期间用户显式点击暂停（byUser: true），归类结束后不违背用户意图自动恢复', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [5]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    expect(service.isAutoYieldedForOrganize()).toBe(true)

    await service.pause(5, { byUser: true })
    expect(service.isUserPaused()).toBe(true)
    expect(service.isAutoYieldedForOrganize()).toBe(false)

    release()
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('让路期间非用户发起的 start(wsId) 会被暂缓并入恢复栈，释放租约后自动启动', async () => {
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    expect(service.isAutoYieldedForOrganize()).toBe(false)

    // 后台文件监听在让路期间尝试非用户启动队列
    await service.start(42)
    expect((service as any).running).toBe(false)
    expect(service.isAutoYieldedForOrganize()).toBe(true)

    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)
    release()

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith(42)
  })

  it('让路期间待分析任务已清空（hasPendingItems=false），释放后不再空跑 start()', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [8]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(false)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    release()

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('userPaused 为 true 时，让路期间非用户发起的 start(wsId) 不得置位自动让路或触发自动恢复', async () => {
    const internal = service as any
    internal.userPaused = true
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    await service.start(99)

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)
    release()

    expect(startSpy).not.toHaveBeenCalled()
  })

  it('让路期间触发 clearAll 后，释放租约不再自动恢复旧工作区', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [11]
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    expect(service.isAutoYieldedForOrganize()).toBe(true)

    await service.clearAll().catch(() => {})
    expect(service.isAutoYieldedForOrganize()).toBe(false)

    release()
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('running=true 但 runningWorkspaceStack 为空时，释放租约不会误触发全量 start(undefined)', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = []
    vi.spyOn(service, 'hasPendingItems').mockReturnValue(true)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(undefined)

    const release = await service.acquireComputeYieldLease('smart-cluster-hac')
    release()

    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('acquireComputeYieldLease 内部 pause() 抛错时会回滚租约与状态，不发生租约泄漏', async () => {
    const internal = service as any
    internal.running = true
    internal.runningWorkspaceStack = [15]
    vi.spyOn(service, 'pause').mockRejectedValueOnce(new Error('pause failed'))

    await expect(service.acquireComputeYieldLease('smart-cluster-hac')).rejects.toThrow(
      'pause failed'
    )
    expect(service.isAutoYieldedForOrganize()).toBe(false)
    expect(internal.computeYieldLeases.size).toBe(0)
    expect(internal.computeYieldSavedStack).toBeNull()
  })
})
