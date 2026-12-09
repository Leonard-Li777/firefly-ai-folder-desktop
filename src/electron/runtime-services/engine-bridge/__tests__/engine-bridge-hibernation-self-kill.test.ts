import * as os from 'node:os'
import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { CRASH_HEAL_DELAY_MS } from '../crash-heal-policy'
import type { ProcessTreeIdentity } from '../../hibernation/types'

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn(() => os.tmpdir())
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

vi.mock('../../system/engine-hot-update-service', () => ({
  engineHotUpdateService: {
    isBaselineDegraded: vi.fn(() => false),
    getActiveExecutableOverride: vi.fn(() => null),
    markBaselineDegraded: vi.fn(),
    registerRuntimeAdapter: vi.fn(),
    hotSwapEngine: vi.fn()
  },
  verifyBaselineCompanions: vi.fn(async () => ({ ok: true, errors: [] }))
}))

import { EngineBridgeService } from '../engine-bridge-service/engine-bridge-service'

/** 测试辅助视图：暴露受保护状态与方法以便精确构造竞态与边界条件 */
interface EngineBridgeTestAccess {
  process: ChildProcess | null
  spawnEpoch: number
  intentStopEpoch: number
  intentStopAt: number
  lastSelfKillAt: number
  autoHealAttempts: number
  autoHealTimer: NodeJS.Timeout | null
  isRunningCrashHeal: boolean
  isStarting: boolean
  processTreeManager: {
    setIdentity: (targetId: string, identity: ProcessTreeIdentity) => void
    clearIdentity: (targetId: string) => void
    currentIdentity: (targetId: string) => ProcessTreeIdentity | undefined
    stopProcessTree: (identity: ProcessTreeIdentity) => Promise<void>
    forceKillOldGeneration: (
      targetId: string,
      generation: number,
      jobHandle?: string
    ) => Promise<'killed' | 'no_handle' | 'unknown'>
  }
  shouldEngineRun: () => Promise<boolean>
  markIntentionalStop: (epoch?: number) => void
  isIntentionalStopForEpoch: (exitEpoch: number) => boolean
  isOwnProcessIdentity: (identity: ProcessTreeIdentity) => boolean
  scheduleCrashHeal: (
    deploying: boolean,
    exitCode: number | null,
    exitEpoch?: number
  ) => Promise<void>
  armStableReset: () => void
  killOwnProcess: () => void
}

function makeMockChild(pid: number): ChildProcess {
  const emitter = new EventEmitter() as unknown as ChildProcess
  Object.assign(emitter, {
    pid,
    killed: false,
    exitCode: null,
    kill: vi.fn(() => true),
    stdin: { end: vi.fn() }
  })
  return emitter
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('EngineBridgeService 休眠唤醒自杀与进程纪元隔离 (P0-1)', () => {
  const bridges: EngineBridgeService[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (bridges.length > 0) {
      const b = bridges.pop()
      await b?.stop()
    }
  })

  function createBridge() {
    const bridge = EngineBridgeService.createForTest({ disableAutoBootstrap: true })
    bridges.push(bridge)
    const access = bridge as unknown as EngineBridgeTestAccess
    vi.spyOn(bridge, 'broadcastStatus').mockImplementation(() => {})
    vi.spyOn(bridge, 'ensureEventStream').mockImplementation(() => {})
    vi.spyOn(access, 'shouldEngineRun').mockResolvedValue(true)
    const ensureRunningSpy = vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(true)
    return { bridge, access, ensureRunningSpy }
  }

  function attachLiveProcess(
    access: EngineBridgeTestAccess,
    pid: number,
    generation: number
  ): { child: ChildProcess; identity: ProcessTreeIdentity; epoch: number } {
    const child = makeMockChild(pid)
    access.process = child
    const epoch = ++access.spawnEpoch
    access.lastSelfKillAt = 0
    const identity: ProcessTreeIdentity = {
      pid,
      startTimeMs: Date.now(),
      generation
    }
    access.processTreeManager.setIdentity('firefly-ai-engine', identity)
    return { child, identity, epoch }
  }

  describe('AC-1: 60 秒抑制边界、纪元隔离与活体归属守卫', () => {
    it('本引擎活体 stopProcessTree 在同步 tick 标记主动停机，并在 >5s 慢杀/延迟退出（59_999ms 内）抑制自愈', async () => {
      const { bridge, access, ensureRunningSpy } = createBridge()
      const { identity, epoch } = attachLiveProcess(access, 41001, 1)

      let epochAtUnderlyingCall = 0
      const stopTreeSpy = vi
        .spyOn(access.processTreeManager, 'stopProcessTree')
        .mockImplementation(async () => {
          // 验证归属校验与 markIntentionalStop 在同一同步 tick 完成（先于底层 await）
          epochAtUnderlyingCall = access.intentStopEpoch
        })

      await bridge.stopProcessTree(identity)

      expect(stopTreeSpy).toHaveBeenCalledWith(identity)
      expect(epochAtUnderlyingCall).toBe(epoch)
      expect(access.intentStopEpoch).toBe(epoch)

      // 模拟超过 SELF_KILL_SUPPRESS_MS (5000ms) 但仍在 60_000ms 上限内（恰好 59_999ms）的延迟退出
      vi.advanceTimersByTime(59_999)
      access.process = null
      await access.scheduleCrashHeal(false, 1, epoch)

      expect(access.isIntentionalStopForEpoch(epoch)).toBe(true)
      expect(access.autoHealTimer).toBeNull()
      expect(access.autoHealAttempts).toBe(0)

      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS + 1000)
      expect(ensureRunningSpy).not.toHaveBeenCalled()
    })

    it('同一 exitEpoch 在恰好 60_000ms 与超过 60_000ms 时不再被旧停机意图抑制（防止 kill 失败永久抑制）', async () => {
      // 场景 A：恰好 60_000ms 边界
      {
        const { bridge, access, ensureRunningSpy } = createBridge()
        const { identity, epoch } = attachLiveProcess(access, 41002, 1)
        vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

        await bridge.stopProcessTree(identity)
        expect(access.isIntentionalStopForEpoch(epoch)).toBe(true)

        // 模拟 kill 失败旧进程继续存活恰好 60_000ms 后真正崩溃
        vi.advanceTimersByTime(60_000)
        expect(access.isIntentionalStopForEpoch(epoch)).toBe(false)

        access.process = null
        await access.scheduleCrashHeal(false, 1, epoch)
        expect(access.autoHealTimer).not.toBeNull()

        await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
        expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
        expect(ensureRunningSpy).toHaveBeenCalledWith({ force: true })
        expect(access.autoHealAttempts).toBe(1)
      }

      // 场景 B：超过 60_000ms（60_001ms）
      {
        const { bridge, access, ensureRunningSpy } = createBridge()
        const { identity, epoch } = attachLiveProcess(access, 41003, 1)
        vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

        await bridge.stopProcessTree(identity)
        vi.advanceTimersByTime(60_001)
        expect(access.isIntentionalStopForEpoch(epoch)).toBe(false)

        access.process = null
        await access.scheduleCrashHeal(false, 1, epoch)
        await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
        expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
      }
    })

    it('forceKillOldGeneration 仅对活体且 pid + generation 匹配的本引擎写停机意图；process==null/旧代/跨模块均不误标不误清定时器', async () => {
      const { bridge, access } = createBridge()
      const { epoch: ep1 } = attachLiveProcess(access, 42001, 1)
      const forceKillSpy = vi
        .spyOn(access.processTreeManager, 'forceKillOldGeneration')
        .mockResolvedValue('killed')

      // 先模拟进程已退出且已有在臂自愈定时器
      access.process = null
      await access.scheduleCrashHeal(false, 1, ep1)
      expect(access.autoHealTimer).not.toBeNull()
      const armedTimer = access.autoHealTimer

      // 1) this.process == null 的迟到 forceKillOldGeneration 严禁写入 intentStopEpoch 或清除 autoHealTimer
      await bridge.forceKillOldGeneration('firefly-ai-engine', 1)
      expect(access.intentStopEpoch).toBe(0)
      expect(access.lastSelfKillAt).toBe(0)
      expect(access.autoHealTimer).toBe(armedTimer)

      // 2) 跨模块 targetId 不触发标记
      const { epoch: ep2 } = attachLiveProcess(access, 42002, 2)
      await bridge.forceKillOldGeneration('omni-service', 2)
      expect(access.intentStopEpoch).toBe(0)
      expect(access.autoHealTimer).toBe(armedTimer)

      // 3) 代际不匹配（活体已是 gen=2，迟到调用 gen=1）不触发标记
      await bridge.forceKillOldGeneration('firefly-ai-engine', 1)
      expect(access.intentStopEpoch).toBe(0)
      expect(access.autoHealTimer).toBe(armedTimer)

      // 4) 活体且 targetId + pid + generation 全部匹配：同步 tick 写入停机意图并清掉在臂定时器
      let epochAtUnderlyingCall = 0
      forceKillSpy.mockImplementationOnce(async () => {
        epochAtUnderlyingCall = access.intentStopEpoch
        return 'killed'
      })
      await bridge.forceKillOldGeneration('firefly-ai-engine', 2)
      expect(epochAtUnderlyingCall).toBe(ep2)
      expect(access.intentStopEpoch).toBe(ep2)
      expect(access.autoHealTimer).toBeNull()
    })

    it('isOwnProcessIdentity 拒绝 process==null、PID 不匹配或 PID 复用但 generation 不匹配的身份', async () => {
      const { bridge, access } = createBridge()
      const { identity } = attachLiveProcess(access, 43001, 2)
      vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

      expect(access.isOwnProcessIdentity(identity)).toBe(true)
      // PID 不匹配
      expect(access.isOwnProcessIdentity({ ...identity, pid: 99999 })).toBe(false)
      // PID 相同但 generation 是旧代（模拟 OS PID 复用）
      expect(access.isOwnProcessIdentity({ ...identity, generation: 1 })).toBe(false)

      await bridge.stopProcessTree({ ...identity, generation: 1 })
      expect(access.intentStopEpoch).toBe(0)

      // process == null 时拒绝
      access.process = null
      expect(access.isOwnProcessIdentity(identity)).toBe(false)
      await bridge.stopProcessTree(identity)
      expect(access.intentStopEpoch).toBe(0)

      // killOwnProcess 在 process == null 时也不写停机意图
      access.killOwnProcess()
      expect(access.intentStopEpoch).toBe(0)
      expect(access.lastSelfKillAt).toBe(0)
    })

    it('新 spawnEpoch 拉起后重置 lastSelfKillAt，旧纪元停机意图不产生跨代抑制，新进程崩溃仍自愈 1 次', async () => {
      const { bridge, access, ensureRunningSpy } = createBridge()
      const { identity: id1, epoch: ep1 } = attachLiveProcess(access, 44001, 1)
      vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

      // 纪元 1 被休眠主动排空
      await bridge.stopProcessTree(id1)
      expect(access.intentStopEpoch).toBe(ep1)
      expect(access.lastSelfKillAt).toBeGreaterThan(0)

      // 仅 1 秒后新进程（纪元 2）拉起：原子递增 spawnEpoch 并清零 lastSelfKillAt
      vi.advanceTimersByTime(1000)
      const { epoch: ep2 } = attachLiveProcess(access, 44002, 2)
      expect(ep2).toBe(ep1 + 1)
      expect(access.lastSelfKillAt).toBe(0)

      // 纪元 2 在 500ms 后真实崩溃：旧纪元停机意图不得跨代抑制
      vi.advanceTimersByTime(500)
      access.process = null
      await access.scheduleCrashHeal(false, 1, ep2)
      expect(access.autoHealTimer).not.toBeNull()

      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
      expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
      expect(access.autoHealAttempts).toBe(1)
    })

    it('ensureReady 的 needKick 不受 intentStopEpoch 抑制', async () => {
      const { bridge, access } = createBridge()
      const { identity, epoch } = attachLiveProcess(access, 45001, 1)
      vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)
      vi.spyOn(bridge, 'healthCheck').mockResolvedValue({ status: 'stopped', mode: 'language' })

      // 先触发主动停机意图（仍在 60s 抑制期内）
      await bridge.stopProcessTree(identity)
      expect(access.isIntentionalStopForEpoch(epoch)).toBe(true)

      // 宿主处于 stopped，ensureReady 仍应正常执行 needKick 拉起推理服务
      bridge.applyStatus({ status: 'stopped', mode: 'language' })
      const startServiceSpy = vi.spyOn(bridge, 'startService').mockImplementation(async () => {
        bridge.applyStatus({ status: 'ready', mode: 'language', revision: 2 })
        return { ok: true }
      })

      const res = await bridge.ensureReady({ mode: 'language', timeoutMs: 5000 })
      expect(startServiceSpy).toHaveBeenCalledTimes(1)
      expect(res.ok).toBe(true)
    })
  })

  describe('AC-2: 自愈配额 exactly-once、延迟落账与三重守卫', () => {
    it('await shouldEngineRun() 期间落地停机意图时，异步复核守卫拦截排期且不消耗配额', async () => {
      const { bridge, access, ensureRunningSpy } = createBridge()
      const { identity, epoch } = attachLiveProcess(access, 46001, 1)
      vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

      const deferred = createDeferred<boolean>()
      vi.spyOn(access, 'shouldEngineRun').mockReturnValueOnce(deferred.promise)

      const schedulePromise = access.scheduleCrashHeal(false, 1, epoch)

      // 在 shouldEngineRun() 悬停期间落地休眠停机意图
      await bridge.stopProcessTree(identity)
      deferred.resolve(true)
      await schedulePromise

      expect(access.autoHealTimer).toBeNull()
      expect(access.autoHealAttempts).toBe(0)

      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS + 1000)
      expect(ensureRunningSpy).not.toHaveBeenCalled()
    })

    it('setTimeout 等待期内被取消或 runCrashHeal 守卫命中（isStarting / 纪元变更）时，零配额损耗', async () => {
      // 场景 A：等待期内被 stopProcessTree 取消
      {
        const { bridge, access, ensureRunningSpy } = createBridge()
        const { identity, epoch } = attachLiveProcess(access, 47001, 1)
        vi.spyOn(access.processTreeManager, 'stopProcessTree').mockResolvedValue(undefined)

        await access.scheduleCrashHeal(false, 1, epoch)
        expect(access.autoHealTimer).not.toBeNull()
        // 调度阶段尚未落账
        expect(access.autoHealAttempts).toBe(0)

        await bridge.stopProcessTree(identity)
        expect(access.autoHealTimer).toBeNull()
        expect(access.autoHealAttempts).toBe(0)

        await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS + 1000)
        expect(ensureRunningSpy).not.toHaveBeenCalled()
        expect(access.autoHealAttempts).toBe(0)
      }

      // 场景 B：runCrashHeal 触发时 isStarting === true 拦截，不耗配额
      {
        const { access, ensureRunningSpy } = createBridge()
        const { epoch } = attachLiveProcess(access, 47002, 1)
        access.process = null

        await access.scheduleCrashHeal(false, 1, epoch)
        expect(access.autoHealTimer).not.toBeNull()
        expect(access.autoHealAttempts).toBe(0)

        access.isStarting = true
        await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
        expect(ensureRunningSpy).not.toHaveBeenCalled()
        expect(access.autoHealAttempts).toBe(0)
      }

      // 场景 C：runCrashHeal 正在执行（isRunningCrashHeal === true）时重入被拦，不耗配额
      {
        const { access, ensureRunningSpy } = createBridge()
        const { epoch } = attachLiveProcess(access, 47003, 1)
        access.process = null
        access.isRunningCrashHeal = true

        await access.scheduleCrashHeal(false, 1, epoch)
        expect(access.autoHealTimer).toBeNull()
        expect(access.autoHealAttempts).toBe(0)
        expect(ensureRunningSpy).not.toHaveBeenCalled()
      }

      // 场景 D：等待期内新进程 spawn 递增 spawnEpoch 后，旧定时器到点被 runCrashHeal 纪元守卫拦截，不干扰新进程且零配额损耗
      {
        const { access, ensureRunningSpy } = createBridge()
        const { epoch: oldEpoch } = attachLiveProcess(access, 47004, 1)
        access.process = null

        await access.scheduleCrashHeal(false, 1, oldEpoch)
        expect(access.autoHealTimer).not.toBeNull()
        expect(access.autoHealAttempts).toBe(0)

        // 等待期内新进程已通过其他路径拉起并递增 spawnEpoch
        const { epoch: newEpoch } = attachLiveProcess(access, 47005, 2)
        expect(newEpoch).toBe(oldEpoch + 1)

        await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
        expect(ensureRunningSpy).not.toHaveBeenCalled()
        expect(access.autoHealAttempts).toBe(0)
      }
    })

    it('armStableReset 在等待窗口内重置配额后，runCrashHeal 重新调用 decideCrashHeal 使用重置后的配额', async () => {
      const { access, ensureRunningSpy } = createBridge()
      const { epoch } = attachLiveProcess(access, 48001, 1)

      // 先挂起稳定运行重置计时器（60s 后将 autoHealAttempts 归零）
      access.armStableReset()
      // 推进 55s，此时还剩 5s 归零；触发一次崩溃排期（当前 attempts=0 允许排期）
      vi.advanceTimersByTime(55_000)
      access.process = null
      await access.scheduleCrashHeal(false, 1, epoch)
      expect(access.autoHealTimer).not.toBeNull()

      // 模拟等待窗口内外部先将 attempts 置为 1（已耗尽），随后 5s 后 armStableReset 触发将其归零
      access.autoHealAttempts = 1
      await vi.advanceTimersByTimeAsync(5_000)
      expect(access.autoHealAttempts).toBe(0)

      // 再推进剩余 3s 到点触发 runCrashHeal：重新调用 decideCrashHeal 使用归零后的 attempts=0
      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS - 5_000)
      expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
      expect(access.autoHealAttempts).toBe(1)
    })

    it('同一崩溃事件并发重复触发 scheduleCrashHeal 时，配额仅落账一次（exactly-once）', async () => {
      const { access, ensureRunningSpy } = createBridge()
      const { epoch } = attachLiveProcess(access, 49001, 1)
      access.process = null

      const deferred = createDeferred<boolean>()
      vi.spyOn(access, 'shouldEngineRun').mockReturnValue(deferred.promise)

      // 同一崩溃并发触发两次 scheduleCrashHeal
      const p1 = access.scheduleCrashHeal(false, 1, epoch)
      const p2 = access.scheduleCrashHeal(false, 1, epoch)
      deferred.resolve(true)
      await Promise.all([p1, p2])

      expect(access.autoHealTimer).not.toBeNull()
      expect(access.autoHealAttempts).toBe(0)

      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
      expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
      expect(access.autoHealAttempts).toBe(1)

      // 配额耗尽后再次触发同一崩溃不再自愈
      await access.scheduleCrashHeal(false, 1, epoch)
      expect(access.autoHealTimer).toBeNull()
      await vi.advanceTimersByTimeAsync(CRASH_HEAL_DELAY_MS)
      expect(ensureRunningSpy).toHaveBeenCalledTimes(1)
    })
  })
})
