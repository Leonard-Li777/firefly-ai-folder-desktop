// @vitest-environment node
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  aiServiceMode: 'local',
  skipAiInTest: false,
  intentMode: 'language' as 'language' | 'vision' | null,
  ensureModeResult: { ok: true }
}))

const mockEnsureMode = vi.hoisted(() => vi.fn(async () => mockState.ensureModeResult))
const mockOnConfigChange = vi.hoisted(() => vi.fn())
const mockDetermineIntentMode = vi.hoisted(() => vi.fn(() => mockState.intentMode))
const mockHandleError = vi.hoisted(() => vi.fn(async () => {}))
const mockCreateAIError = vi.hoisted(() => vi.fn((code, message) => ({ code, message })))

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/mock-user-data',
    isPackaged: false,
    getVersion: () => '4.1.2'
  },
  BrowserWindow: {
    getAllWindows: () => []
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    shouldSkipAIServiceInTest: () => mockState.skipAiInTest,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => (key === 'AI_SERVICE_MODE' ? mockState.aiServiceMode : ''),
      onConfigChange: mockOnConfigChange
    })
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    ensureMode: mockEnsureMode
  }
}))

vi.mock('../../runtime-services/analysis-queue-service', () => ({
  analysisQueueService: {
    determineIntentMode: mockDetermineIntentMode
  }
}))

vi.mock('../../runtime-services/ai/ai-error-handler', () => ({
  aiErrorHandler: {
    createAIError: mockCreateAIError,
    handleError: mockHandleError
  }
}))

vi.mock('../../runtime-services/database/database-service', () => ({
  databaseService: { db: null }
}))

vi.mock('../../runtime-services/user-tier/user-tier-service', () => ({
  userTierService: { getCachedData: () => null }
}))

vi.mock('../utils', () => ({
  enrichAIStatus: vi.fn(async (s: any) => s),
  clearEnrichCache: vi.fn()
}))

import { ensureLlamaIndexServiceBound } from '../initialization'

function createStubLlamaIndexService() {
  const emitter = new EventEmitter()
  let ensureHandler: (() => Promise<boolean>) | null = null
  const setEnsureLocalServerHandler = vi.fn((fn: () => Promise<boolean>) => {
    ensureHandler = fn
  })
  const onStatusChange = vi.fn()

  return Object.assign(emitter, {
    setEnsureLocalServerHandler,
    onStatusChange,
    getEnsureHandler: () => ensureHandler
  })
}

describe('ensureLlamaIndexServiceBound (Split-init 钩子幂等绑定回归)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockState.aiServiceMode = 'local'
    mockState.skipAiInTest = false
    mockState.intentMode = 'language'
    mockState.ensureModeResult = { ok: true }
  })

  it('首次绑定注册 setEnsureLocalServerHandler / onStatusChange / onConfigChange，且重复调用对同实例保持幂等', async () => {
    const stub = createStubLlamaIndexService()

    // 模拟 Split Critical 阶段先绑定，随后 initializeFullServices() / IPC 懒创建再次调用
    ensureLlamaIndexServiceBound(stub as any)
    ensureLlamaIndexServiceBound(stub as any)
    ensureLlamaIndexServiceBound(stub as any)

    expect(stub.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
    expect(stub.onStatusChange).toHaveBeenCalledTimes(1)
    expect(mockOnConfigChange).toHaveBeenCalledTimes(1)
    expect(stub.listenerCount('memory-cache-save')).toBe(1)
    expect(stub.listenerCount('error')).toBe(1)

    // 等待 ensureLlamaIndexServiceBound 内部首帧动态 import('../runtime-services/engine-bridge') 落定
    await new Promise(resolve => setImmediate(resolve))

    // 验证绑定的 ensureLocalServerHandler 能真正拉起 engineBridgeService.ensureMode
    const handler = stub.getEnsureHandler()
    expect(handler).toBeTypeOf('function')
    const ok = await handler!()
    expect(ok).toBe(true)
    expect(mockEnsureMode).toHaveBeenCalledWith('language', { force: true })
  })

  it('AI_SERVICE_MODE 为外置/云端禁用本地引擎模式时，ensureLocalServerHandler 返回 false 且不拉起引擎', async () => {
    mockState.aiServiceMode = 'cloud'
    const stub = createStubLlamaIndexService()

    ensureLlamaIndexServiceBound(stub as any)
    const ok = await stub.getEnsureHandler()!()

    expect(ok).toBe(false)
    expect(mockEnsureMode).not.toHaveBeenCalled()
  })

  it('新建实例可独立完成绑定，null/undefined 安全跳过', () => {
    ensureLlamaIndexServiceBound(null)
    ensureLlamaIndexServiceBound(undefined)

    const stubA = createStubLlamaIndexService()
    const stubB = createStubLlamaIndexService()

    ensureLlamaIndexServiceBound(stubA as any)
    ensureLlamaIndexServiceBound(stubB as any)

    expect(stubA.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
    expect(stubB.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
  })

  it('局部 mock（engineBridgeService 缺失 getRuntimeContextSize/subscribe）下动态订阅安全降级零报错', async () => {
    const stub = createStubLlamaIndexService()
    expect(() => ensureLlamaIndexServiceBound(stub as any)).not.toThrow()
    // 等待内部动态 import('../runtime-services/engine-bridge').then(...) 完成
    await new Promise(resolve => setImmediate(resolve))
    expect(stub.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
  })
})

describe('AC-3: 宿主跨实例单例上下文窗口订阅与 EngineBridgeSnapshot 广播', () => {
  it('跨不同 service 实例连续调用 ensureLlamaIndexServiceBound 时仅向 engineBridgeService.subscribe 注册 1 次，并完整透传首帧、增量 ctx_size、离线 null 与 revision', async () => {
    vi.resetModules()

    let capturedSubscriber:
      | ((snap: {
          runtimeContextSize: number | null
          revision?: number
          backend?: string | null
          raw?: {
            revision?: number
            instance_id?: string
            status?: string
            active_backend?: string
            backend?: string
            runtime_params?: { ctx_size?: number; n_gpu_layers?: number } | null
          } | null
        }) => void)
      | null = null
    const mockSubscribe = vi.fn(fn => {
      capturedSubscriber = fn
      return () => {}
    })
    const mockGetRuntimeContextSize = vi.fn(() => 8192)
    const mockGetSnapshot = vi.fn(() => ({
      runtimeContextSize: 8192,
      revision: 3,
      backend: 'cuda',
      raw: {
        revision: 3,
        instance_id: 'inst-0',
        status: 'ready',
        runtime_params: { ctx_size: 8192, n_gpu_layers: -1 }
      }
    }))
    const mockSetContextSize = vi.fn()
    const mockSetOffloadModeFromRuntimeParams = vi.fn()

    vi.doMock('../../runtime-services/engine-bridge', () => ({
      engineBridgeService: {
        ensureMode: mockEnsureMode,
        getRuntimeContextSize: mockGetRuntimeContextSize,
        getSnapshot: mockGetSnapshot,
        subscribe: mockSubscribe
      }
    }))

    vi.doMock('@firefly/electron-llamaIndex-service', async importOriginal => {
      const actual = await importOriginal<any>()
      return {
        ...actual,
        llamaServerService: {
          ...actual.llamaServerService,
          setContextSize: mockSetContextSize,
          setOffloadModeFromRuntimeParams: mockSetOffloadModeFromRuntimeParams
        }
      }
    })

    const { ensureLlamaIndexServiceBound: freshEnsureBound } = await import('../initialization')

    const stubA = createStubLlamaIndexService()
    const stubB = createStubLlamaIndexService()
    const stubC = createStubLlamaIndexService()

    freshEnsureBound(stubA as any)
    freshEnsureBound(stubB as any)
    freshEnsureBound(stubC as any)

    await new Promise(resolve => setImmediate(resolve))

    expect(mockGetRuntimeContextSize).toHaveBeenCalledTimes(1)
    expect(mockSubscribe).toHaveBeenCalledTimes(1)
    expect(mockSetContextSize).toHaveBeenCalledTimes(1)
    expect(mockSetContextSize).toHaveBeenCalledWith(8192, 3, 'inst-0')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenCalledTimes(1)
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenCalledWith(
      { ctx_size: 8192, n_gpu_layers: -1 },
      'cuda',
      3,
      'inst-0'
    )

    expect(capturedSubscriber).toBeTypeOf('function')
    capturedSubscriber!({
      runtimeContextSize: 16384,
      revision: 4,
      backend: 'cuda',
      raw: {
        instance_id: 'inst-A',
        status: 'ready',
        runtime_params: { ctx_size: 16384, n_gpu_layers: 12 }
      }
    })
    expect(mockSetContextSize).toHaveBeenCalledTimes(2)
    expect(mockSetContextSize).toHaveBeenLastCalledWith(16384, 4, 'inst-A')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenLastCalledWith(
      { ctx_size: 16384, n_gpu_layers: 12 },
      'cuda',
      4,
      'inst-A'
    )

    // 离线/过渡态 null 与 revision、instance_id 必须完整透传至 setContextSize 与 setOffloadModeFromRuntimeParams
    capturedSubscriber!({
      runtimeContextSize: null,
      revision: 5,
      raw: { instance_id: 'inst-A', status: 'stopped' }
    })
    expect(mockSetContextSize).toHaveBeenCalledTimes(3)
    expect(mockSetContextSize).toHaveBeenLastCalledWith(null, 5, 'inst-A')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenLastCalledWith(null, null, 5, 'inst-A')

    // 彻底离线（revision 为 undefined）同样透传 null
    capturedSubscriber!({ runtimeContextSize: null, revision: undefined, raw: null })
    expect(mockSetContextSize).toHaveBeenCalledTimes(4)
    expect(mockSetContextSize).toHaveBeenLastCalledWith(null, undefined, null)
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenLastCalledWith(
      null,
      null,
      undefined,
      null
    )

    // 同端口新引擎实例换代（instance_id: inst-B, revision: 1）完整透传 instanceId
    capturedSubscriber!({
      runtimeContextSize: 60416,
      revision: 1,
      backend: 'cuda',
      raw: {
        instance_id: 'inst-B',
        status: 'ready',
        runtime_params: { ctx_size: 60416, n_gpu_layers: -1 }
      }
    })
    expect(mockSetContextSize).toHaveBeenCalledTimes(5)
    expect(mockSetContextSize).toHaveBeenLastCalledWith(60416, 1, 'inst-B')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenLastCalledWith(
      { ctx_size: 60416, n_gpu_layers: -1 },
      'cuda',
      1,
      'inst-B'
    )

    // 服务态 runtime_params 为 null 但 backend 为 cpu：必须归一化为 undefined（而非离线 null）再传入
    capturedSubscriber!({
      runtimeContextSize: null,
      revision: 2,
      backend: 'cpu',
      raw: {
        instance_id: 'inst-B',
        status: 'ready',
        active_backend: 'cpu',
        runtime_params: null
      }
    })
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenLastCalledWith(
      undefined,
      'cpu',
      2,
      'inst-B'
    )
  })

  it('ensureEngineCtxSyncBound 首次订阅异常复位后，同 service 实例重入 ensureLlamaIndexServiceBound 可自愈重试订阅', async () => {
    vi.resetModules()

    const mockSetContextSize = vi.fn()
    const mockSubscribe = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('transient subscribe failure')
      })
      .mockImplementationOnce(() => () => {})

    vi.doMock('../../runtime-services/engine-bridge', () => ({
      engineBridgeService: {
        getRuntimeContextSize: vi.fn().mockReturnValue(null),
        getSnapshot: vi
          .fn()
          .mockReturnValue({ runtimeContextSize: null, revision: undefined, raw: null }),
        subscribe: mockSubscribe
      }
    }))

    vi.doMock('@firefly/electron-llamaIndex-service', async importOriginal => {
      const actual = await importOriginal<any>()
      return {
        ...actual,
        llamaServerService: {
          ...actual.llamaServerService,
          setContextSize: mockSetContextSize
        }
      }
    })

    const { ensureLlamaIndexServiceBound: freshEnsureBound } = await import('../initialization')
    const sameStub = createStubLlamaIndexService()

    // 首次调用把 sameStub 加入 boundLlamaIndexServices，但 engine-bridge 订阅抛错将 engineCtxSyncBound 复位为 false
    freshEnsureBound(sameStub as any)
    await new Promise(resolve => setImmediate(resolve))
    expect(mockSubscribe).toHaveBeenCalledTimes(1)

    // 同一 service 实例再次调用，不得因 boundLlamaIndexServices.has(sameStub) 早退而跳过重试订阅
    freshEnsureBound(sameStub as any)
    await new Promise(resolve => setImmediate(resolve))
    expect(mockSubscribe).toHaveBeenCalledTimes(2)
  })

  it('ensureEngineCtxSyncBound 落地时若首帧快照为非服务态（stopped），主动推送 null 清除旧窗口与卸载档位', async () => {
    vi.resetModules()

    const mockSetContextSize = vi.fn()
    const mockSetOffloadModeFromRuntimeParams = vi.fn()
    const mockSubscribe = vi.fn(() => () => {})

    vi.doMock('../../runtime-services/engine-bridge', () => ({
      engineBridgeService: {
        getRuntimeContextSize: vi.fn().mockReturnValue(null),
        getSnapshot: vi.fn().mockReturnValue({
          runtimeContextSize: null,
          revision: 6,
          raw: { status: 'stopped', instance_id: 'inst-S', revision: 6 }
        }),
        subscribe: mockSubscribe
      }
    }))

    vi.doMock('@firefly/electron-llamaIndex-service', async importOriginal => {
      const actual = await importOriginal<any>()
      return {
        ...actual,
        llamaServerService: {
          ...actual.llamaServerService,
          setContextSize: mockSetContextSize,
          setOffloadModeFromRuntimeParams: mockSetOffloadModeFromRuntimeParams
        }
      }
    })

    const { ensureLlamaIndexServiceBound: freshEnsureBound } = await import('../initialization')
    freshEnsureBound(createStubLlamaIndexService() as any)
    await new Promise(resolve => setImmediate(resolve))

    expect(mockSetContextSize).toHaveBeenCalledWith(null, 6, 'inst-S')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenCalledWith(null, null, 6, 'inst-S')
    expect(mockSubscribe).toHaveBeenCalledTimes(1)
  })

  it('ensureEngineCtxSyncBound 落地时若首帧快照为服务态但缺失 ctx_size（runtime_params: null），对称推送 null 清除旧窗口', async () => {
    vi.resetModules()

    const mockSetContextSize = vi.fn()
    const mockSetOffloadModeFromRuntimeParams = vi.fn()
    const mockSubscribe = vi.fn(() => () => {})

    vi.doMock('../../runtime-services/engine-bridge', () => ({
      engineBridgeService: {
        getRuntimeContextSize: vi.fn().mockReturnValue(null),
        getSnapshot: vi.fn().mockReturnValue({
          runtimeContextSize: null,
          revision: 7,
          backend: 'cpu',
          raw: {
            status: 'ready',
            instance_id: 'inst-CPU',
            revision: 7,
            active_backend: 'cpu',
            runtime_params: null
          }
        }),
        subscribe: mockSubscribe
      }
    }))

    vi.doMock('@firefly/electron-llamaIndex-service', async importOriginal => {
      const actual = await importOriginal<any>()
      return {
        ...actual,
        llamaServerService: {
          ...actual.llamaServerService,
          setContextSize: mockSetContextSize,
          setOffloadModeFromRuntimeParams: mockSetOffloadModeFromRuntimeParams
        }
      }
    })

    const { ensureLlamaIndexServiceBound: freshEnsureBound } = await import('../initialization')
    freshEnsureBound(createStubLlamaIndexService() as any)
    await new Promise(resolve => setImmediate(resolve))

    expect(mockSetContextSize).toHaveBeenCalledWith(null, 7, 'inst-CPU')
    expect(mockSetOffloadModeFromRuntimeParams).toHaveBeenCalledWith(
      undefined,
      'cpu',
      7,
      'inst-CPU'
    )
    expect(mockSubscribe).toHaveBeenCalledTimes(1)
  })

  it('EngineBridgeService.getSnapshot() 仅在 ready/processing 返回 ctx_size，过渡态/离线态返回 null，applyStatus 变化触发广播', async () => {
    const { EngineBridgeService } =
      await import('../../runtime-services/engine-bridge/engine-bridge-service/engine-bridge-service')
    const bridge = EngineBridgeService.createForTest({
      userDataPath: '/tmp/mock-engine-bridge-ctx',
      disableAutoBootstrap: true
    })

    // 屏蔽异步网络刷新与 SSE 流副作用，仅测试快照与广播契约
    vi.spyOn(bridge as any, 'refreshModelCount').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'refreshBackendMatchType').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'syncThinkingModeFromEngine').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'ensureEventStream').mockImplementation(() => {})

    expect(bridge.getSnapshot().runtimeContextSize).toBeNull()
    expect(bridge.getSnapshot().revision).toBeUndefined()

    const listener = vi.fn()
    const unsubscribe = bridge.subscribe(listener)

    // 1. 首次在线同步 ready ctx_size = 4096
    bridge.applyStatus({
      status: 'ready',
      current_model: 'qwen3-8b',
      revision: 1,
      runtime_params: { ctx_size: 4096 }
    })
    expect(bridge.getSnapshot().runtimeContextSize).toBe(4096)
    expect(bridge.getSnapshot().revision).toBe(1)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeContextSize: 4096, revision: 1 })
    )

    // 2. 同状态同 ctx_size 不重复广播
    bridge.applyStatus({
      status: 'ready',
      current_model: 'qwen3-8b',
      revision: 2,
      runtime_params: { ctx_size: 4096 }
    })
    expect(listener).toHaveBeenCalledTimes(1)

    // 3. 仅 runtime_params.ctx_size 变更（4096 -> 8192）立即触发订阅广播
    bridge.applyStatus({
      status: 'ready',
      current_model: 'qwen3-8b',
      revision: 3,
      runtime_params: { ctx_size: 8192.9 }
    })
    expect(bridge.getSnapshot().runtimeContextSize).toBe(8192)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeContextSize: 8192, revision: 3 })
    )

    // 4. processing 态同样发布有效 ctx_size
    bridge.applyStatus({
      status: 'processing',
      current_model: 'qwen3-8b',
      revision: 4,
      runtime_params: { ctx_size: 8192, n_gpu_layers: -1 }
    })
    expect(bridge.getSnapshot().runtimeContextSize).toBe(8192)
    expect(listener).toHaveBeenCalledTimes(3)
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeContextSize: 8192, revision: 4 })
    )

    // 4b. 同状态/同模型/同 ctx_size 下仅 n_gpu_layers 发生变化（如 Step B1 半卸载回落），必须触发增量广播
    bridge.applyStatus({
      status: 'processing',
      current_model: 'qwen3-8b',
      revision: 5,
      runtime_params: { ctx_size: 8192, n_gpu_layers: 12 }
    })
    expect(listener).toHaveBeenCalledTimes(4)
    expect(bridge.getSnapshot().raw?.runtime_params?.n_gpu_layers).toBe(12)

    // 5. 过渡态（starting / stopped / error）即使 payload 残留 runtime_params.ctx_size，也必须发布 null
    for (const [idx, transitionStatus] of (['starting', 'stopped', 'error'] as const).entries()) {
      const rev = 6 + idx
      bridge.applyStatus({
        status: transitionStatus,
        current_model: 'qwen3-8b',
        revision: rev,
        runtime_params: { ctx_size: 8192 }
      })
      expect(bridge.getSnapshot().runtimeContextSize).toBeNull()
      expect(bridge.getSnapshot().revision).toBe(rev)
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({ runtimeContextSize: null, revision: rev })
      )
    }

    // 6. 恢复 ready 后 applyOffline 复位 runtimeContextSize 与 revision 并广播离线快照
    bridge.applyStatus({
      status: 'ready',
      current_model: 'qwen3-8b',
      revision: 10,
      runtime_params: { ctx_size: 4096 }
    })
    expect(bridge.getSnapshot().runtimeContextSize).toBe(4096)

    const countBeforeOffline = listener.mock.calls.length
    bridge.applyOffline()
    expect(bridge.getSnapshot().runtimeContextSize).toBeNull()
    expect(bridge.getSnapshot().revision).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(countBeforeOffline + 1)
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ runtimeContextSize: null, revision: undefined })
    )

    unsubscribe()
  })

  it('engine-bridge/ 保持 0 import @firefly/electron-llamaIndex-service（零耦合围栏）', () => {
    const bridgeDir = path.resolve(
      __dirname,
      '../../runtime-services/engine-bridge/engine-bridge-service'
    )
    for (const file of ['types.ts', 'engine-bridge-service.ts', 'engine-bridge-stream.ts']) {
      const content = fs.readFileSync(path.join(bridgeDir, file), 'utf8')
      expect(content).not.toContain('@firefly/electron-llamaIndex-service')
    }
  })
})
