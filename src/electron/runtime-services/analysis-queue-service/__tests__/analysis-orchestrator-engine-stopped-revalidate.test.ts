import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  default: {
    app: {
      getPath: vi.fn(() => 'D:/mock-path'),
      getName: vi.fn(() => 'desktop'),
      getVersion: vi.fn(() => '1.0.0')
    },
    ipcMain: { on: vi.fn(), handle: vi.fn() },
    powerMonitor: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn() }
  },
  app: {
    getPath: vi.fn(() => 'D:/mock-path'),
    getName: vi.fn(() => 'desktop'),
    getVersion: vi.fn(() => '1.0.0')
  },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
    onDidChange() {}
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

vi.mock('@firefly/shared', async () => {
  const actual = await vi.importActual<any>('@firefly/shared')
  return {
    ...actual,
    shouldSkipAIServiceInTest: vi.fn(() => false)
  }
})

const {
  mockResolveWorkspaceEffectiveConfig,
  mockDatabaseService,
  mockQueueFtsSync,
  mockCloudSyncTrigger
} = vi.hoisted(() => ({
  mockResolveWorkspaceEffectiveConfig: vi.fn(),
  mockDatabaseService: {
    db: null as any,
    getFileFingerprintByPath: vi.fn<(p: string) => string | null>(() => 'fp-1'),
    incrementQueueRetryCount: vi.fn(() => 1)
  },
  mockQueueFtsSync: vi.fn(),
  mockCloudSyncTrigger: vi.fn()
}))

vi.mock('../../system/workspace-analysis-context', () => ({
  resolveWorkspaceEffectiveConfig: (...args: any[]) => mockResolveWorkspaceEffectiveConfig(...args),
  lockWorkspaceAnalysisContext: vi.fn()
}))

vi.mock('../../database/database-service', () => ({
  databaseService: mockDatabaseService
}))

vi.mock('../fts-sync-hooks', () => ({
  queueFtsSync: (...args: any[]) => mockQueueFtsSync(...args)
}))

vi.mock('../../ai/cloud-sync-worker', () => ({
  cloudSyncWorker: {
    triggerSync: (...args: any[]) => mockCloudSyncTrigger(...args)
  }
}))

vi.mock('../../hibernation/module-hibernation-coordinator', () => ({
  moduleHibernationCoordinator: {
    notifyModuleResident: vi.fn(),
    cancelIdleHibernation: vi.fn()
  }
}))

import type { AnalysisQueueItem, ILlamaIndexAIService } from '@firefly/types'
import { AIServiceManager } from '../ai-service-manager'
import { AnalysisOrchestratorWorker } from '../analysis-orchestrator-worker'
import {
  isEngineServiceStoppedError,
  isTransientInfraError
} from '../file-processor/analysis-error-classifier'
import {
  engineBridgeService,
  engineSwappingCoordinator,
  type EngineBridgeSnapshot,
  type EnsureReadyResult,
  type EngineTargetMode,
  type Tier2EngineStatus
} from '../../engine-bridge'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { shouldSkipAIServiceInTest } from '@firefly/shared'

function createBridgeSnapshot(
  overrides: Partial<EngineBridgeSnapshot> & {
    raw?: EngineBridgeSnapshot['raw']
  } = {}
): EngineBridgeSnapshot {
  return {
    connected: true,
    available: true,
    backend: 'cuda',
    model: 'qwen',
    managed: true,
    circuitState: 'closed',
    exePath: null,
    devMode: false,
    port: 38400,
    version: null,
    backendMatchType: null,
    modelName: null,
    vramMb: null,
    modelCount: null,
    totalModelCount: 33,
    lastError: null,
    updatedAt: Date.now(),
    raw: { status: 'ready', mode: 'language', instance_id: 'inst-1', revision: 1 },
    ...overrides
  }
}

function createStoppedError(extra: Record<string, unknown> = {}): Error & Record<string, unknown> {
  const err = new Error('HTTP 503: AI engine service is not started') as Error &
    Record<string, unknown>
  err.status = 503
  err.code = 'engine_service_stopped'
  Object.assign(err, extra)
  return err
}

function createQueueItem(id: number): AnalysisQueueItem {
  return {
    id,
    path: `D:\\workspace\\doc-${id}.txt`,
    name: `doc-${id}.txt`,
    size: 512,
    type: '.txt',
    itemType: 'file',
    taskType: 'analysis',
    workspaceId: 1,
    status: 'pending',
    progress: 0,
    addedAt: new Date().toISOString()
  } as AnalysisQueueItem
}

describe('isEngineServiceStoppedError 精准识别器', () => {
  it('匹配结构化 code / errorCode / error.code 与规范消息，且严格为 isTransientInfraError 子集', () => {
    const nestedCodeErr = { error: { code: 'engine_service_stopped' } }
    const wrappedMsgErr = {
      message: 'HTTP 503',
      error: { message: 'AI engine service is not started' }
    }

    expect(isEngineServiceStoppedError({ code: 'engine_service_stopped' })).toBe(true)
    expect(isEngineServiceStoppedError({ errorCode: 'engine_service_stopped' })).toBe(true)
    expect(isEngineServiceStoppedError(nestedCodeErr)).toBe(true)
    expect(isEngineServiceStoppedError(wrappedMsgErr)).toBe(true)
    expect(isTransientInfraError(nestedCodeErr)).toBe(true)
    expect(isTransientInfraError(wrappedMsgErr)).toBe(true)
    expect(
      isEngineServiceStoppedError(new Error('HTTP 503: AI engine service is not started'))
    ).toBe(true)
    expect(
      isEngineServiceStoppedError(
        '{"error":{"code":"engine_service_stopped","message":"AI engine service is not started"}}'
      )
    ).toBe(true)
  })

  it('不误判非 engine_service_stopped 错误与空值', () => {
    expect(isEngineServiceStoppedError(null)).toBe(false)
    expect(isEngineServiceStoppedError(undefined)).toBe(false)
    expect(isEngineServiceStoppedError(503)).toBe(false)
    expect(isEngineServiceStoppedError({ status: 500, code: 'engine_failed' })).toBe(false)
    expect(isEngineServiceStoppedError(new Error('ECONNREFUSED 127.0.0.1:38400'))).toBe(false)
    expect(isEngineServiceStoppedError({ code: 'engine_starting' })).toBe(false)
  })
})

describe('P1-1: Local Proxy Desync 单飞探活、双分支处置与 15s 冷却熔断', () => {
  let manager: AIServiceManager
  let currentSnap: EngineBridgeSnapshot
  let ensureFailedListeners: Set<(mode: EngineTargetMode, res: EnsureReadyResult) => void>
  let bridgeStatusListeners: Set<(snap: EngineBridgeSnapshot) => void>
  let healthCheckSpy: ReturnType<typeof vi.spyOn>
  let ensureReadySpy: ReturnType<typeof vi.spyOn>

  const emitBridgeStatus = (snap: EngineBridgeSnapshot) => {
    currentSnap = snap
    for (const fn of bridgeStatusListeners) {
      fn(snap)
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'))

    ensureFailedListeners = new Set()
    bridgeStatusListeners = new Set()
    currentSnap = createBridgeSnapshot({
      raw: { status: 'ready', mode: 'language', instance_id: 'inst-1', revision: 1 }
    })

    vi.mocked(shouldSkipAIServiceInTest).mockReturnValue(false)
    vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: vi.fn((key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined))
    } as any)

    vi.spyOn(engineSwappingCoordinator, 'isInSwapping').mockReturnValue(false)
    vi.spyOn(engineBridgeService, 'getSnapshot').mockImplementation(() => currentSnap)
    vi.spyOn(engineBridgeService, 'isCrashHealExhaustedAndOffline').mockReturnValue(false)
    vi.spyOn(engineBridgeService, 'isAutoHealing').mockReturnValue(false)
    Object.defineProperty(engineBridgeService, 'hasInstalledEngines', {
      configurable: true,
      get: () => true
    })
    vi.spyOn(engineBridgeService, 'onEnsureFailed').mockImplementation(cb => {
      ensureFailedListeners.add(cb)
      return () => ensureFailedListeners.delete(cb)
    })
    vi.spyOn(engineBridgeService, 'subscribe').mockImplementation(cb => {
      bridgeStatusListeners.add(cb)
      return () => bridgeStatusListeners.delete(cb)
    })

    healthCheckSpy = vi
      .spyOn(engineBridgeService, 'healthCheck')
      .mockImplementation(async () => currentSnap.raw ?? null)
    ensureReadySpy = vi.spyOn(engineBridgeService, 'ensureReady').mockResolvedValue({ ok: true })

    manager = new AIServiceManager(
      () => ({}) as ILlamaIndexAIService,
      () => true,
      vi.fn(async () => {})
    )
  })

  afterEach(() => {
    manager.dispose()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('AC-3: 冷却门控前置——处于冷却期时不发起 healthCheck()，直接降级', async () => {
    // 连续 3 轮跨 500ms 桶触发 15s engine_proxy_desync 冷却
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure()

    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    // revalidateOnStaleReady 路径：冷却前置拦断，绝不探活
    const revalidateLease = await manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true
    })
    expect(revalidateLease).toEqual({
      granted: false,
      reason: 'engine_proxy_desync',
      terminalKind: 'tier1_fallback'
    })
    expect(healthCheckSpy).not.toHaveBeenCalled()

    // 后续新文件普通路径（缓存快照仍为 ready）：同样受 engine_proxy_desync 冷却阻断，不抢跑也不清冷却
    const nextFileLease = await manager.acquireStage3Capability('full')
    expect(nextFileLease).toEqual({
      granted: false,
      reason: 'engine_proxy_desync',
      terminalKind: 'tier1_fallback'
    })
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')
  })

  it('AC-3: 40 并发 revalidateOnStaleReady 仅发出 1 次单飞 healthCheck()，结束后清槽可再次探活', async () => {
    let resolveProbe!: (val: Tier2EngineStatus | null) => void
    healthCheckSpy.mockImplementation(
      () =>
        new Promise<Tier2EngineStatus | null>(resolve => {
          resolveProbe = resolve
        })
    )

    const promises = Array.from({ length: 40 }, () =>
      manager.acquireStage3Capability('full', undefined, { revalidateOnStaleReady: true })
    )

    // 微任务调度后，40 并发只触发 1 次 healthCheck
    await Promise.resolve()
    expect(healthCheckSpy).toHaveBeenCalledTimes(1)

    // 探活返回 ready/language → 进入分支 B 共享 500ms 退避
    resolveProbe(currentSnap.raw ?? null)
    await vi.advanceTimersByTimeAsync(500)

    const results = await Promise.all(promises)
    expect(results.every(r => r.granted === true)).toBe(true)
    expect(ensureReadySpy).not.toHaveBeenCalled()

    // 槽位已清理：下一轮调用可发起新探活
    healthCheckSpy.mockResolvedValue(currentSnap.raw ?? null)
    const p2 = manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(await p2).toEqual({ granted: true })
    expect(healthCheckSpy).toHaveBeenCalledTimes(2)
  })

  it('AC-3 分支 A: healthCheck 失败/抛错或刷新后非 ready/模式不匹配时调用 ensureReady 且不累加 desync', async () => {
    const controller = new AbortController()

    // 场景 1：探活耗时 200ms 后返回 null（失败/超时）
    healthCheckSpy.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 200))
      return null
    })

    const p1 = manager.acquireStage3Capability('full', controller.signal, {
      revalidateOnStaleReady: true,
      timeoutMs: 5000
    })
    await vi.advanceTimersByTimeAsync(200)
    const lease1 = await p1

    expect(lease1).toEqual({ granted: true })
    expect(ensureReadySpy).toHaveBeenCalledTimes(1)
    expect(ensureReadySpy).toHaveBeenCalledWith({
      mode: 'language',
      timeoutMs: 4800,
      signal: controller.signal
    })
    expect(manager.getActiveCooldown('local')).toBeNull()

    // 场景 2：探活成功但刷新后为 stopped 或模式不匹配（embedding）→ 分支 A
    healthCheckSpy.mockImplementation(async () => {
      currentSnap = createBridgeSnapshot({
        raw: { status: 'stopped', mode: 'language', instance_id: 'inst-1', revision: 2 }
      })
      return currentSnap.raw ?? null
    })
    const lease2 = await manager.acquireStage3Capability('full', controller.signal, {
      revalidateOnStaleReady: true,
      timeoutMs: 3000
    })
    expect(lease2).toEqual({ granted: true })
    expect(ensureReadySpy).toHaveBeenCalledTimes(2)

    healthCheckSpy.mockImplementation(async () => {
      currentSnap = createBridgeSnapshot({
        raw: {
          status: 'ready',
          current_model: 'bge-m3-embedding',
          instance_id: 'inst-1',
          revision: 3
        }
      })
      return currentSnap.raw ?? null
    })
    const lease2b = await manager.acquireStage3Capability('full', controller.signal, {
      revalidateOnStaleReady: true,
      timeoutMs: 3000
    })
    expect(lease2b).toEqual({ granted: true })
    expect(ensureReadySpy).toHaveBeenCalledTimes(3)

    // 场景 3：探活直接 reject → 异常隔离，走分支 A 不崩溃
    healthCheckSpy.mockRejectedValueOnce(new Error('probe network failure'))
    ensureReadySpy.mockResolvedValueOnce({ ok: false, code: 'engine_start_timeout' })
    const lease3 = await manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true,
      timeoutMs: 4000
    })
    expect(lease3).toEqual({
      granted: false,
      reason: 'engine_start_timeout',
      terminalKind: 'tier1_fallback'
    })
    expect(manager.getActiveCooldown('local')).toBeNull()
  })

  it('AC-3/AC-4 分支 B: 共享 500ms 退避支持 AbortSignal 中断，且退避结束后二次复核冷却阻止放行', async () => {
    const abortCtrl = new AbortController()
    const survivorCtrl = new AbortController()

    const abortedPromise = manager.acquireStage3Capability('full', abortCtrl.signal, {
      revalidateOnStaleReady: true
    })
    const survivorPromise = manager.acquireStage3Capability('full', survivorCtrl.signal, {
      revalidateOnStaleReady: true
    })

    // 探活完成后进入共享 500ms 退避
    await vi.advanceTimersByTimeAsync(100)
    abortCtrl.abort()
    await expect(abortedPromise).rejects.toMatchObject({ name: 'AbortError' })

    // 在剩余退避期间触发 3 轮跨桶上报写入 engine_proxy_desync 冷却
    // （为了在当前 500ms 退避窗内模拟退避期间外部已触发冷却，先置第 1 轮，退避中途补足至 3 轮）
    // 注：直接通过提前写入 2 轮 + 退避内第 3 轮验证真实触发路径
    vi.advanceTimersByTime(400)
    await expect(survivorPromise).resolves.toEqual({ granted: true })

    // 验证退避期间触发冷却时，二次复核拦断返回 granted: false
    manager.reportLocalProxyDesyncFailure() // #1
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure() // #2
    vi.advanceTimersByTime(500)

    const pDuringCooldown = manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true
    })
    // 推进 100ms 确保已完成探活并进入 500ms 共享退避窗口
    await vi.advanceTimersByTimeAsync(100)

    // 退避中途第 3 次失败上报触发 15s engine_proxy_desync 冷却
    manager.reportLocalProxyDesyncFailure() // #3 -> latch set
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    await vi.advanceTimersByTimeAsync(400)
    const lease = await pDuringCooldown
    expect(lease).toEqual({
      granted: false,
      reason: 'engine_proxy_desync',
      terminalKind: 'tier1_fallback'
    })
  })

  it('边界守卫: 静态不可用 / 模型置换门闩 / 探活超时预算耗尽 均不绕过保护', async () => {
    // 1. 探活耗时超出 timeoutMs 预算时直接返回 revalidate_timeout，不以 1ms 调用 ensureReady
    healthCheckSpy.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 300))
      return null
    })
    const timeoutPromise = manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true,
      timeoutMs: 100
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(await timeoutPromise).toEqual({
      granted: false,
      reason: 'revalidate_timeout',
      terminalKind: 'tier1_fallback'
    })
    expect(ensureReadySpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)

    // 2. hasInstalledEngines === false 优先返回 no_installed_engine，不发探活
    Object.defineProperty(engineBridgeService, 'hasInstalledEngines', {
      configurable: true,
      get: () => false
    })
    healthCheckSpy.mockClear()
    expect(
      await manager.acquireStage3Capability('full', undefined, { revalidateOnStaleReady: true })
    ).toEqual({
      granted: false,
      reason: 'no_installed_engine',
      terminalKind: 'tier1_fallback'
    })
    expect(healthCheckSpy).not.toHaveBeenCalled()
    Object.defineProperty(engineBridgeService, 'hasInstalledEngines', {
      configurable: true,
      get: () => true
    })

    // 3. isCrashHealExhaustedAndOffline() 优先返回 crash_heal_exhausted，不发探活
    vi.spyOn(engineBridgeService, 'isCrashHealExhaustedAndOffline').mockReturnValueOnce(true)
    expect(
      await manager.acquireStage3Capability('full', undefined, { revalidateOnStaleReady: true })
    ).toEqual({
      granted: false,
      reason: 'crash_heal_exhausted',
      terminalKind: 'tier1_fallback'
    })
    expect(healthCheckSpy).not.toHaveBeenCalled()

    // 4. inSwapping 门闩结束后：revalidateOnStaleReady 仍走实时探活不短路，且普通路径不误清 engine_proxy_desync 冷却
    let swapping = true
    vi.spyOn(engineSwappingCoordinator, 'isInSwapping').mockImplementation(() => swapping)
    vi.spyOn(engineSwappingCoordinator, 'executeWithBarrier').mockImplementation(async fn => {
      swapping = false
      return fn()
    })
    healthCheckSpy.mockResolvedValue(currentSnap.raw ?? null)

    const afterSwapRevalidate = manager.acquireStage3Capability('full', undefined, {
      revalidateOnStaleReady: true
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(await afterSwapRevalidate).toEqual({ granted: true })
    expect(healthCheckSpy).toHaveBeenCalledTimes(1)

    // 写入 engine_proxy_desync 冷却后再次经历 inSwapping 门闩：普通路径严禁误清冷却
    manager.reportLocalProxyDesyncFailure('inst-1')
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure('inst-1')
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure('inst-1')
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    swapping = true
    const afterSwapNormal = await manager.acquireStage3Capability('full')
    expect(afterSwapNormal).toEqual({
      granted: false,
      reason: 'engine_proxy_desync',
      terminalKind: 'tier1_fallback'
    })
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')
  })

  it('AC-4: 500ms 独立桶（含恰好 500ms 边界）、30s 滑动衰减、15s 独立 TTL 与归零计数', () => {
    // 第 1 桶：t=0 与 t=499 合并为 1 次
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(499)
    manager.reportLocalProxyDesyncFailure()
    expect(manager.getActiveCooldown('local')).toBeNull()

    // 恰好 500ms 边界（距首次 500ms）：计为第 2 次
    vi.advanceTimersByTime(1)
    manager.reportLocalProxyDesyncFailure()
    expect(manager.getActiveCooldown('local')).toBeNull()

    // 30s 滑动衰减：间隔 30_001ms 后归零并重计为第 1 次
    vi.advanceTimersByTime(30_001)
    manager.reportLocalProxyDesyncFailure() // 计为 1
    expect(manager.getActiveCooldown('local')).toBeNull()

    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure() // 计为 2
    expect(manager.getActiveCooldown('local')).toBeNull()

    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure() // 计为 3 -> 触发 15_000ms 冷却并归零计数
    const latch = manager.getActiveCooldown('local')
    expect(latch?.reason).toBe('engine_proxy_desync')
    expect(latch?.ttlMs).toBe(15_000)

    // 14_999ms 仍在冷却期
    vi.advanceTimersByTime(14_999)
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    // 到达 15_000ms 自动过期
    vi.advanceTimersByTime(1)
    expect(manager.getActiveCooldown('local')).toBeNull()

    // 因触发冷却时已归零计数，过期后再报 1 次不会立刻再次熔断
    manager.reportLocalProxyDesyncFailure()
    expect(manager.getActiveCooldown('local')).toBeNull()
  })

  it('AC-4: 同 instance_id 心跳保留冷却；instance_id 变更清空冷却与计数并丢弃旧实例迟到上报；成功推理清除冷却', () => {
    // 触发 inst-1 的 15s 冷却
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure()
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    // 同 instance_id 心跳推送 ready/processing → 必须保留冷却
    emitBridgeStatus(
      createBridgeSnapshot({
        raw: { status: 'ready', mode: 'language', instance_id: 'inst-1', revision: 2 }
      })
    )
    emitBridgeStatus(
      createBridgeSnapshot({
        raw: { status: 'processing', mode: 'language', instance_id: 'inst-1', revision: 3 }
      })
    )
    expect(manager.getActiveCooldown('local')?.reason).toBe('engine_proxy_desync')

    // 推理成功 → 清除冷却与计数
    manager.reportLocalInferenceSuccess()
    expect(manager.getActiveCooldown('local')).toBeNull()

    // 在 inst-1 累计 2 次后，切换到 inst-2
    manager.reportLocalProxyDesyncFailure()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure()

    emitBridgeStatus(
      createBridgeSnapshot({
        raw: { status: 'ready', mode: 'language', instance_id: 'inst-2', revision: 1 }
      })
    )

    // 旧实例 inst-1 的迟到上报必须被丢弃，不污染 inst-2
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure('inst-1')
    expect(manager.getActiveCooldown('local')).toBeNull()

    // inst-2 需独立满 3 轮才会触发冷却（证明 inst-1 的 2 次已被清零且迟到上报被丢弃）
    manager.reportLocalProxyDesyncFailure('inst-2')
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure('inst-2')
    expect(manager.getActiveCooldown('local')).toBeNull()
    vi.advanceTimersByTime(500)
    manager.reportLocalProxyDesyncFailure('inst-2')
    expect(manager.getActiveCooldown('local')?.instanceId).toBe('inst-2')

    // 再次切换到 inst-3 → 清空 inst-2 冷却
    emitBridgeStatus(
      createBridgeSnapshot({
        raw: { status: 'ready', mode: 'language', instance_id: 'inst-3', revision: 1 }
      })
    )
    expect(manager.getActiveCooldown('local')).toBeNull()
  })

  it('AC-4 Worker 集成: 单文件遇 engine_service_stopped 最多重试 1 次，失败后上报 desync 并走 completeAsCpuOnly', async () => {
    mockResolveWorkspaceEffectiveConfig.mockResolvedValue({
      effectiveParams: { analysisMode: 'full', reuseBasicAnalysisData: true }
    })

    const completeAsCpuOnly = vi.fn(async () => 'done' as const)
    const processFile = vi.fn(async (_item: any, _signal: any, phase: string) => {
      if (phase === 'cpu') {
        return { outcome: 'proceed', fingerprint: 'fp-1', cpuSkipped: false }
      }
      throw createStoppedError()
    })

    const acquireSpy = vi.spyOn(manager, 'acquireStage3Capability')
    const reportFailureSpy = vi.spyOn(manager, 'reportLocalProxyDesyncFailure')
    const reportSuccessSpy = vi.spyOn(manager, 'reportLocalInferenceSuccess')

    const worker = new AnalysisOrchestratorWorker(
      () => undefined,
      manager,
      { processDirectory: vi.fn() } as any,
      { processFile, completeAsCpuOnly } as any,
      vi.fn()
    )

    const item = createQueueItem(1)
    const runPromise = worker.runSerialItem(item, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(500)
    await runPromise

    // 1 次首次 + 1 次重试 = 2 次 GPU 调用（单文件最多重试 1 次）
    const gpuCalls = processFile.mock.calls.filter(c => c[2] === 'gpu')
    expect(gpuCalls).toHaveLength(2)

    // 重仲裁透传 revalidateOnStaleReady: true
    expect(acquireSpy).toHaveBeenNthCalledWith(2, 'full', expect.any(AbortSignal), {
      revalidateOnStaleReady: true
    })

    // 重试仍失败：上报 desync 并终态走 completeAsCpuOnly
    expect(reportFailureSpy).toHaveBeenCalledTimes(1)
    expect(reportFailureSpy).toHaveBeenCalledWith('inst-1')
    expect(reportSuccessSpy).not.toHaveBeenCalled()
    expect(completeAsCpuOnly).toHaveBeenCalledTimes(1)
    expect(completeAsCpuOnly).toHaveBeenCalledWith(
      item,
      'retry_inference_failed',
      'tier1_fallback',
      expect.any(AbortSignal),
      'fp-1'
    )
  })

  it('AC-4 Worker 集成: 重试成功时调用 reportLocalInferenceSuccess 且不降级 CPU', async () => {
    mockResolveWorkspaceEffectiveConfig.mockResolvedValue({
      effectiveParams: { analysisMode: 'full', reuseBasicAnalysisData: true }
    })

    let gpuAttempt = 0
    const completeAsCpuOnly = vi.fn(async () => 'done' as const)
    const processFile = vi.fn(async (_item: any, _signal: any, phase: string) => {
      if (phase === 'cpu') {
        return { outcome: 'proceed', fingerprint: 'fp-2', cpuSkipped: false }
      }
      gpuAttempt += 1
      if (gpuAttempt === 1) {
        throw createStoppedError()
      }
      return undefined
    })

    const reportSuccessSpy = vi.spyOn(manager, 'reportLocalInferenceSuccess')
    const reportFailureSpy = vi.spyOn(manager, 'reportLocalProxyDesyncFailure')

    const worker = new AnalysisOrchestratorWorker(
      () => undefined,
      manager,
      { processDirectory: vi.fn() } as any,
      { processFile, completeAsCpuOnly } as any,
      vi.fn()
    )

    const item = createQueueItem(2)
    const runPromise = worker.runSerialItem(item, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(500)
    await runPromise

    expect(gpuAttempt).toBe(2)
    expect(reportSuccessSpy).toHaveBeenCalledTimes(1)
    expect(reportFailureSpy).not.toHaveBeenCalled()
    expect(completeAsCpuOnly).not.toHaveBeenCalled()
  })

  it('AC-4 Worker 集成: 冷却期重仲裁返回 granted=false 时直接降级 CPU，不发第 2 次 GPU 调用', async () => {
    mockResolveWorkspaceEffectiveConfig.mockResolvedValue({
      effectiveParams: { analysisMode: 'full', reuseBasicAnalysisData: true }
    })

    const completeAsCpuOnly = vi.fn(async () => 'done' as const)
    const processFile = vi.fn(async (_item: any, _signal: any, phase: string) => {
      if (phase === 'cpu') {
        return { outcome: 'proceed', fingerprint: 'fp-3', cpuSkipped: false }
      }
      // 首次 GPU 调用期间触发 3 轮冷却，模拟重仲裁时已处于冷却期
      manager.reportLocalProxyDesyncFailure('inst-1')
      vi.advanceTimersByTime(500)
      manager.reportLocalProxyDesyncFailure('inst-1')
      vi.advanceTimersByTime(500)
      manager.reportLocalProxyDesyncFailure('inst-1')
      throw createStoppedError()
    })

    const worker = new AnalysisOrchestratorWorker(
      () => undefined,
      manager,
      { processDirectory: vi.fn() } as any,
      { processFile, completeAsCpuOnly } as any,
      vi.fn()
    )

    const item = createQueueItem(3)
    await worker.runSerialItem(item, new AbortController().signal)

    const gpuCalls = processFile.mock.calls.filter(c => c[2] === 'gpu')
    expect(gpuCalls).toHaveLength(1)
    expect(healthCheckSpy).not.toHaveBeenCalled()
    expect(completeAsCpuOnly).toHaveBeenCalledWith(
      item,
      'engine_proxy_desync',
      'tier1_fallback',
      expect.any(AbortSignal),
      'fp-3'
    )
  })
})
