/**
 * EngineBridge 启动期在途合流与熔断误判回归测试
 *
 * 复现并锁定 2026-12-21 启动日志事故：
 * - 主进程静默拉起 firefly-ai-engine 后 215ms，自适应 language 模型加载进入 ensureRunning()；
 * - 旧实现在冷启动前置探活累加失败触发熔断 open，且 ensureRunning() 在检查 startPromise 之前
 *   就被熔断器短路返回 false，导致误报 host_start_failed（engine:failed），
 *   而 369ms 后同一子进程通过 FIREFLY_READY 正常就绪。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockAppState } = vi.hoisted(() => ({
  mockAppState: { userDataDir: '' }
}))

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return mockAppState.userDataDir
      return os.tmpdir()
    })
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn()
  },
  powerMonitor: {
    on: vi.fn()
  },
  shell: {
    openPath: vi.fn()
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(),
      onValueChange: vi.fn(() => () => {})
    }))
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

import { EngineBridgeService } from '../engine-bridge-service/engine-bridge-service'
import type { EnsureReadyResult, Tier2EngineStatus } from '../engine-bridge-service/types'

interface EngineBridgeInternals {
  startPromise: Promise<boolean> | null
  stopPromise: Promise<void> | null
  stopController: AbortController
  lastImplicitStartAt: number
  isStarting: boolean
  lastError: string | null
  lastRawStatus: Tier2EngineStatus | null
  process: { killed: boolean } | null
  shouldEngineRun: () => Promise<boolean>
  resolveEngineExecutable: () => string | null
  doStart: () => Promise<boolean>
  probeStatus: () => Promise<Tier2EngineStatus | null>
  adoptRunningEnginePort: () => Promise<boolean>
  checkEngineMissingBeforeImplicitStart: () => EnsureReadyResult | null
  probeModelsBeforeImplicitStart: () => Promise<EnsureReadyResult | null>
  runSharedEnsureReady: (
    mode: 'language' | 'embedding',
    force: boolean
  ) => Promise<EnsureReadyResult>
}

describe('EngineBridge 启动期在途合流与冷启动裸探活回归', () => {
  let tempUserDataDir: string
  let service: EngineBridgeService

  beforeEach(() => {
    tempUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-bridge-race-'))
    mockAppState.userDataDir = tempUserDataDir
    service = new EngineBridgeService()
  })

  afterEach(async () => {
    await service.stop().catch(() => {})
    vi.restoreAllMocks()
    fs.rmSync(tempUserDataDir, { recursive: true, force: true })
  })

  it('在途 startPromise 期间即使熔断器处于 open，ensureRunning 与 runSharedEnsureReady 均合流等待且不误报 host_start_failed', async () => {
    const internal = service as unknown as EngineBridgeInternals
    vi.spyOn(internal, 'shouldEngineRun').mockResolvedValue(true)
    vi.spyOn(internal, 'checkEngineMissingBeforeImplicitStart').mockReturnValue(null)
    vi.spyOn(internal, 'probeModelsBeforeImplicitStart').mockResolvedValue(null)

    const failedEvents: EnsureReadyResult[] = []
    service.onEnsureFailed((_mode, res) => {
      failedEvents.push(res)
    })

    for (let i = 0; i < 5; i++) {
      service.circuitBreaker.recordFailure()
    }
    expect(service.circuitBreaker.getState()).toBe('open')

    let resolveInFlight!: (ok: boolean) => void
    internal.startPromise = new Promise<boolean>(resolve => {
      resolveInFlight = resolve
    })

    const readyPromise = internal.runSharedEnsureReady('language', false)

    // 模拟在途启动通过 FIREFLY_READY 就绪并置好状态
    internal.lastRawStatus = {
      status: 'ready',
      mode: 'language',
      active_mode: 'language',
      current_model: 'qwen-test',
      revision: 1
    } as Tier2EngineStatus
    service.circuitBreaker.recordSuccess()
    resolveInFlight(true)

    await expect(readyPromise).resolves.toEqual({ ok: true })
    expect(failedEvents).toEqual([])
  })

  it('在途 startPromise 期间若引擎被禁用（shouldEngineRun=false），隐式 ensureRunning 仍应返回 false', async () => {
    const internal = service as unknown as EngineBridgeInternals
    vi.spyOn(internal, 'shouldEngineRun').mockResolvedValue(false)

    let resolveInFlight!: (ok: boolean) => void
    internal.startPromise = new Promise<boolean>(resolve => {
      resolveInFlight = resolve
    })
    try {
      await expect(service.ensureRunning({ mode: 'language', force: false })).resolves.toBe(false)
    } finally {
      resolveInFlight(false)
      internal.startPromise = null
    }
  })

  it('ensureRunning({ force: true }) 在健康在途 startPromise 时复位熔断与节流并直接合流，不触发多余 healthCheck', async () => {
    const internal = service as unknown as EngineBridgeInternals
    const healthSpy = vi.spyOn(service, 'healthCheck')
    for (let i = 0; i < 4; i++) {
      service.circuitBreaker.recordFailure()
    }
    internal.lastImplicitStartAt = Date.now()

    let resolveInFlight!: (ok: boolean) => void
    internal.startPromise = new Promise<boolean>(resolve => {
      resolveInFlight = resolve
    })

    const ensurePromise = service.ensureRunning({ force: true })
    expect(service.circuitBreaker.getState()).toBe('closed')
    expect(internal.lastImplicitStartAt).toBe(0)

    resolveInFlight(true)
    await expect(ensurePromise).resolves.toBe(true)
    expect(healthSpy).not.toHaveBeenCalled()
  })

  it('ensureRunning({ force: true }) 遇已中止的旧 startPromise 时，不提前替换 stopController，待旧启动收尾后再重新拉起', async () => {
    const internal = service as unknown as EngineBridgeInternals
    const abortedController = new AbortController()
    abortedController.abort()
    internal.stopController = abortedController

    let resolveDying!: (ok: boolean) => void
    const dyingPromise = new Promise<boolean>(resolve => {
      resolveDying = resolve
    })
    internal.startPromise = dyingPromise

    vi.spyOn(internal, 'probeStatus').mockResolvedValue(null)
    vi.spyOn(internal, 'adoptRunningEnginePort').mockResolvedValue(false)
    const startSpy = vi.spyOn(service, 'start').mockResolvedValue(true)

    const ensurePromise = service.ensureRunning({ force: true })
    await Promise.resolve()

    // 旧启动未收尾前，绝不可替换 stopController（否则旧 waitForReady 会丢失中止信号）
    expect(internal.stopController).toBe(abortedController)
    expect(internal.stopController.signal.aborted).toBe(true)
    expect(startSpy).not.toHaveBeenCalled()

    internal.startPromise = null
    resolveDying(false)

    await expect(ensurePromise).resolves.toBe(true)
    expect(internal.stopController).not.toBe(abortedController)
    expect(internal.stopController.signal.aborted).toBe(false)
    expect(startSpy).toHaveBeenCalledTimes(1)
  })

  it('start() 并发重入且已有活体子进程在途启动时，优先合流 startPromise；无在途启动时活体探活走裸探活', async () => {
    const internal = service as unknown as EngineBridgeInternals
    const healthSpy = vi.spyOn(service, 'healthCheck')

    let resolveInFlight!: (ok: boolean) => void
    internal.startPromise = new Promise<boolean>(resolve => {
      resolveInFlight = resolve
    })
    internal.process = { killed: false }

    const joined = service.start()
    resolveInFlight(true)
    await expect(joined).resolves.toBe(true)
    expect(healthSpy).not.toHaveBeenCalled()

    // 无 startPromise 但存在活体子进程时，复用探活必须传入 recordFailure: false
    internal.startPromise = null
    healthSpy.mockResolvedValueOnce({ status: 'ready' } as Tier2EngineStatus)
    await expect(service.start()).resolves.toBe(true)
    expect(healthSpy).toHaveBeenCalledWith({ recordFailure: false })
  })

  it('ensureRunning 与 doStart 的冷启动前置复用探活均走裸探活（recordFailure=false），不误触发熔断 open', async () => {
    const internal = service as unknown as EngineBridgeInternals
    vi.spyOn(internal, 'shouldEngineRun').mockResolvedValue(true)
    vi.spyOn(internal, 'probeStatus').mockResolvedValue(null)
    vi.spyOn(internal, 'adoptRunningEnginePort').mockResolvedValue(false)
    vi.spyOn(internal, 'resolveEngineExecutable').mockReturnValue('C:\\fake\\firefly-ai-engine.exe')

    // 让 doStart 真实执行到 L350 前置探活，再于 spawn 前通过 isQuitting/abort 优雅中止（不触发真实子进程）
    const healthSpy = vi.spyOn(service, 'healthCheck').mockImplementation(async opts => {
      const res = await EngineBridgeService.prototype.healthCheck.call(service, opts)
      // 在第二次裸探活（doStart 内 L350）完成后中止，避免真正 spawn
      if (healthSpy.mock.calls.length % 2 === 0) {
        internal.stopController.abort()
      }
      return res
    })

    for (let i = 0; i < 3; i++) {
      internal.stopController = new AbortController()
      await expect(service.ensureRunning({ mode: 'language', force: false })).resolves.toBe(false)
    }

    // 3 轮共 6 次前置探活（每轮 ensureRunning + doStart 各 1 次），全部传 recordFailure: false，熔断器保持 closed
    expect(healthSpy).toHaveBeenCalledTimes(6)
    for (const [arg] of healthSpy.mock.calls) {
      expect(arg).toEqual({ recordFailure: false })
    }
    expect(service.circuitBreaker.getState()).toBe('closed')
  })

  it('doStart 发生真实启动异常（catch）时向熔断器记账失败并复位 isStarting 与 lastError', async () => {
    const internal = service as unknown as EngineBridgeInternals
    vi.spyOn(internal, 'resolveEngineExecutable').mockReturnValue('C:\\fake\\firefly-ai-engine.exe')
    vi.spyOn(service, 'healthCheck').mockRejectedValue(new Error('spawn EACCES'))

    for (let i = 0; i < 3; i++) {
      await expect(service.start()).resolves.toBe(false)
      expect(internal.isStarting).toBe(false)
      expect(internal.lastError).toContain('spawn EACCES')
    }
    expect(service.circuitBreaker.getState()).toBe('open')
  })
})
