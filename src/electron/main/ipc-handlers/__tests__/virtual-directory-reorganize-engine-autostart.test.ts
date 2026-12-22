import { describe, it, expect, vi, beforeEach } from 'vitest'

const {
  handlers,
  mockGetConfigValue,
  mockGetSnapshot,
  mockEnsureReady,
  mockBroadcastStatus,
  mockReorganize,
  mockWithComputeYieldLease,
  mockWaitForReady,
  mockIsSwitchingService,
  mockCoreEngineIsInitialized
} = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  mockGetConfigValue: vi.fn((key: string) => {
    if (key === 'AI_SERVICE_MODE') return 'local'
    if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
    return undefined
  }),
  mockGetSnapshot: vi.fn(),
  mockEnsureReady: vi.fn(),
  mockBroadcastStatus: vi.fn(),
  mockReorganize: vi.fn(),
  mockWithComputeYieldLease: vi.fn((_reason: string, fn: () => any) => fn()),
  mockWaitForReady: vi.fn().mockResolvedValue(undefined),
  mockIsSwitchingService: vi.fn().mockReturnValue(false),
  mockCoreEngineIsInitialized: vi.fn().mockReturnValue(true)
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: any[]) => any) => {
      handlers.set(channel, fn)
    }
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: mockGetConfigValue
    })
  }
}))

vi.mock('@firefly/shared', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  },
  LogCategory: {
    MAIN: 'MAIN',
    IPC: 'IPC'
  }
}))

vi.mock('@app/languages', () => ({
  t: (key: string) => key
}))

vi.mock('../../../runtime-services/analysis-queue-service', () => ({
  analysisQueueService: {
    withComputeYieldLease: mockWithComputeYieldLease
  }
}))

vi.mock('../../../runtime-services/engine-bridge', async () => {
  const barrier = await vi.importActual<
    typeof import('../../../runtime-services/engine-bridge/engine-readiness-barrier')
  >('../../../runtime-services/engine-bridge/engine-readiness-barrier')
  return {
    engineBridgeService: {
      getSnapshot: mockGetSnapshot,
      ensureReady: mockEnsureReady,
      broadcastStatus: mockBroadcastStatus
    },
    matchesEngineTargetMode: barrier.matchesEngineTargetMode
  }
})

vi.mock('../../state', () => ({
  virtualDirectoryService: {
    reorganize: mockReorganize,
    getVirtualDirectoryFileCount: vi.fn().mockResolvedValue(10)
  },
  organizeRealDirectoryService: {
    getWorkspaceAnalyzedFileCount: vi.fn().mockReturnValue(10)
  },
  reorganizePauseFlags: new Map<number, boolean>(),
  reorganizeEndFlags: new Map<number, boolean>(),
  globalLlamaIndexService: {
    isSwitchingService: mockIsSwitchingService,
    waitForReady: mockWaitForReady
  },
  coreEngine: {
    isInitialized: mockCoreEngineIsInitialized
  }
}))

import { registerVirtualDirectoryReorganizeIpc } from '../virtual-directory-reorganize-ipc'

describe('virtual-directory/reorganize 自动拉起萤核AI引擎', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    mockGetConfigValue.mockImplementation((key: string) => {
      if (key === 'AI_SERVICE_MODE') return 'local'
      if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
      return undefined
    })
    mockWaitForReady.mockResolvedValue(undefined)
    mockIsSwitchingService.mockReturnValue(false)
    mockCoreEngineIsInitialized.mockReturnValue(true)
    mockReorganize.mockResolvedValue({ success: true, rescueDelta: [] })
    registerVirtualDirectoryReorganizeIpc()
  })

  it('本地引擎离线（offline）时执行找补，应发送启动进度并调用 ensureReady 自动拉起，成功后继续执行 reorganize', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: false,
      setupState: 'offline',
      raw: null
    })
    mockEnsureReady.mockResolvedValue({ ok: true })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    const res = await handler({ sender: { send: sendSpy } }, 1, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(sendSpy).toHaveBeenCalledWith(
      'virtual-directory/reorganize-progress',
      expect.objectContaining({
        message: '正在启动：萤核AI引擎',
        isRescue: true,
        phase: 'engine_starting'
      })
    )
    expect(mockEnsureReady).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'language',
        force: true,
        timeoutMs: 60_000,
        signal: expect.any(AbortSignal)
      })
    )
    expect(mockBroadcastStatus).toHaveBeenCalledTimes(1)
    expect(mockReorganize).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ success: true, rescueDelta: [] })
  })

  it('本地引擎宿主在线但服务为 stopped 时，也必须主动拉起推理服务', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: true,
      setupState: 'ready',
      raw: { status: 'stopped', current_model: 'Qwen3-4B-Q4.gguf' }
    })
    mockEnsureReady.mockResolvedValue({ ok: true })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    await handler({ sender: { send: sendSpy } }, 2, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockEnsureReady).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'language', force: true })
    )
    expect(mockReorganize).toHaveBeenCalledTimes(1)
  })

  it('本地引擎已处于 language ready 状态时，跳过 ensureReady 直接执行找补', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: true,
      setupState: 'ready',
      raw: { status: 'ready', current_model: 'Qwen3-4B-Q4.gguf' }
    })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    await handler({ sender: { send: sendSpy } }, 3, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockEnsureReady).not.toHaveBeenCalled()
    expect(mockReorganize).toHaveBeenCalledTimes(1)
  })

  it('本地引擎当前加载的是 embedding 模型（WeMM/embedding）且 ready 时，仍必须切回 language 模式拉起', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: true,
      setupState: 'ready',
      raw: { status: 'ready', current_model: 'WeMM-7B-Q4.gguf' }
    })
    mockEnsureReady.mockResolvedValue({ ok: true })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    await handler({ sender: { send: sendSpy } }, 31, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockEnsureReady).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'language', force: true })
    )
    expect(mockReorganize).toHaveBeenCalledTimes(1)
  })

  it('本地引擎正在启动语言模型（starting）时，复用在途启动（force: false）而非重复 kick', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: true,
      setupState: 'ready',
      raw: { status: 'starting', current_model: 'Qwen3-4B-Q4.gguf' }
    })
    mockEnsureReady.mockResolvedValue({ ok: true })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    await handler({ sender: { send: sendSpy } }, 32, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockEnsureReady).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'language', force: false })
    )
    expect(mockReorganize).toHaveBeenCalledTimes(1)
  })

  it('ensureReady 抛出非 AbortError 异常时，兜底返回 GENERATIVE_ENGINE_UNAVAILABLE + host_start_failed', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: false,
      setupState: 'offline',
      raw: null
    })
    mockEnsureReady.mockRejectedValue(new Error('spawn EACCES'))
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    const res = await handler({ sender: { send: sendSpy } }, 33, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockReorganize).not.toHaveBeenCalled()
    expect(res).toEqual(
      expect.objectContaining({
        success: false,
        status: 'GENERATIVE_ENGINE_UNAVAILABLE',
        reasonCode: 'host_start_failed'
      })
    )
  })

  it('自动拉起失败（如 no_model_installed）时，返回 GENERATIVE_ENGINE_UNAVAILABLE 与 reasonCode 且不调用 reorganize', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: true,
      setupState: 'needs_model',
      modelCount: 0,
      raw: { status: 'stopped' }
    })
    mockEnsureReady.mockResolvedValue({
      ok: false,
      code: 'no_model_installed',
      error: '未安装语言模型'
    })
    const sendSpy = vi.fn()
    const handler = handlers.get('virtual-directory/reorganize')!

    const res = await handler({ sender: { send: sendSpy } }, 4, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })

    expect(mockEnsureReady).toHaveBeenCalledTimes(1)
    expect(mockBroadcastStatus).toHaveBeenCalledTimes(1)
    expect(mockReorganize).not.toHaveBeenCalled()
    expect(res).toEqual(
      expect.objectContaining({
        success: false,
        status: 'GENERATIVE_ENGINE_UNAVAILABLE',
        reasonCode: 'no_model_installed'
      })
    )
  })

  it('等待引擎启动期间用户点击停止找补（end-reorganize），应中止 signal 并返回 ABORTED', async () => {
    mockGetSnapshot.mockReturnValue({
      connected: false,
      setupState: 'offline',
      raw: null
    })
    let onEnsureReadyEntered!: () => void
    const enteredPromise = new Promise<void>(resolve => {
      onEnsureReadyEntered = resolve
    })
    mockEnsureReady.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          onEnsureReadyEntered()
          const rejectAbort = () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }
          if (signal.aborted) {
            rejectAbort()
            return
          }
          signal.addEventListener('abort', rejectAbort)
        })
    )
    const sendSpy = vi.fn()
    const reorganizeHandler = handlers.get('virtual-directory/reorganize')!
    const endHandler = handlers.get('virtual-directory/end-reorganize')!

    const promise = reorganizeHandler({ sender: { send: sendSpy } }, 5, {
      isRescue: true,
      files: [{ id: 1, name: 'a.pdf' }]
    })
    await enteredPromise
    await endHandler({}, 5)

    const res = await promise
    expect(res).toEqual(
      expect.objectContaining({
        success: false,
        status: 'ABORTED'
      })
    )
    expect(mockReorganize).not.toHaveBeenCalled()
  })
})
