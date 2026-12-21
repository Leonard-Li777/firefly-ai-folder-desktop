import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => process.cwd()),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '4.2.1'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf<T extends Record<string, any>> {
    public store: T
    constructor(opts?: { defaults?: T }) {
      this.store = (opts?.defaults ?? {}) as T
    }
    get(key: string, defaultValue?: any) {
      return key in this.store ? this.store[key] : defaultValue
    }
    set(key: string, value: any) {
      this.store[key as keyof T] = value
    }
    has(key: string) {
      return key in this.store
    }
    delete(key: string) {
      delete this.store[key]
    }
  }
}))

import {
  EngineSwappingAbortError,
  engineSwappingCoordinator
} from '../../engine-bridge/engine-swapping-coordinator'
import { systemHealthService } from '../system-health-service'
import { EngineBridgeService } from '../../engine-bridge/engine-bridge-service/engine-bridge-service'

describe('引擎热更新换装闪退回归护栏', () => {
  afterEach(() => {
    engineSwappingCoordinator.reset()
    vi.restoreAllMocks()
  })

  it('SystemHealthService 无 error 监听器时 handleUnhandledRejection 不会同步抛 ERR_UNHANDLED_ERROR', () => {
    const svc = systemHealthService as any
    expect(svc.listenerCount('error')).toBe(0)

    const logSpy = vi.spyOn(svc, 'log').mockImplementation(() => {})
    const err = new EngineSwappingAbortError({
      kind: 'cancelled',
      code: 'engine_cancelled',
      message: 'AI engine intentionally stopped by user'
    })

    expect(() => svc.handleUnhandledRejection(err, Promise.resolve())).not.toThrow()
    expect(logSpy).toHaveBeenCalled()
  })

  it('SystemHealthService 有 error 监听器时仍会正常 emit error', () => {
    const svc = systemHealthService as any
    vi.spyOn(svc, 'log').mockImplementation(() => {})
    const listener = vi.fn()
    svc.on('error', listener)
    try {
      const err = new Error('boom')
      svc.handleUnhandledRejection(err, Promise.resolve())
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      svc.off('error', listener)
    }
  })

  it('enterSwapping 未被 await 时被 abortSwapping 不触发进程级 unhandledRejection，但被 await 时仍可捕获', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      // 场景 A：火种方式调用（模拟热更 enterSwapping hook）
      void engineSwappingCoordinator.enterSwapping(5)
      engineSwappingCoordinator.abortSwapping({
        kind: 'cancelled',
        code: 'engine_cancelled',
        message: 'cancelled during test'
      })
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toHaveLength(0)

      // 场景 B：调用方显式 await 时仍正常 reject EngineSwappingAbortError
      const p = engineSwappingCoordinator.enterSwapping(5)
      engineSwappingCoordinator.abortSwapping({
        kind: 'cancelled',
        code: 'engine_cancelled',
        message: 'cancelled awaited test'
      })
      await expect(p).rejects.toBeInstanceOf(EngineSwappingAbortError)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('EngineBridgeService.beginStopSync({ preserveSwapping: true }) 保留置换门闩，默认行为仍中止门闩', () => {
    const bridge = EngineBridgeService.getInstance() as any
    const abortSpy = vi.spyOn(engineSwappingCoordinator, 'abortSwapping')

    // 热更新换装停机：保留置换门闩
    bridge.beginStopSync({ preserveSwapping: true })
    expect(abortSpy).not.toHaveBeenCalled()

    // 用户主动停机（默认）：中止置换门闩
    bridge.beginStopSync()
    expect(abortSpy).toHaveBeenCalledTimes(1)
    expect(abortSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'cancelled',
        code: 'engine_cancelled'
      })
    )
  })

  it('EngineBridgeService.stop({ preserveSwapping: true }) 并发重入无参 stop() 仍会立即中止门闩', async () => {
    const bridge = EngineBridgeService.getInstance() as any
    const abortSpy = vi.spyOn(engineSwappingCoordinator, 'abortSwapping')

    // 模拟热更停机正在异步执行中
    let resolveStop!: () => void
    bridge.stopPromise = new Promise<void>(resolve => {
      resolveStop = resolve
    })
    try {
      // 用户在热更停机期间主动调用无参 stop()，应补调 abortSwapping 并复用同一 stopPromise
      const userStopPromise = bridge.stop()
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(abortSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'cancelled',
          code: 'engine_cancelled'
        })
      )
      resolveStop()
      await userStopPromise
    } finally {
      bridge.stopPromise = null
    }
  })
})
