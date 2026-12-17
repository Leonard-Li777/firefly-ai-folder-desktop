import * as os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

import { EngineBridgeService } from '../engine-bridge-service/engine-bridge-service'
import {
  getNoModelHint,
  sanitizeEngineError
} from '../engine-bridge-service/engine-bridge-lifecycle'
import {
  ENGINE_MISSING_COOLDOWN_MS,
  MODEL_MISSING_PROBE_INTERVAL_MS
} from '../service-start-policy'

describe('EngineBridgeService 双模式冷却、计数隔离与 I18N 出口消毒（AC-4 / AC-9）', () => {
  const bridges: EngineBridgeService[] = []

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
    vi.spyOn(bridge, 'resolveEngineExecutable').mockReturnValue('C:\\fake\\firefly-ai-engine.exe')
    vi.spyOn(bridge, 'ensureEventStream').mockImplementation(() => {})
    vi.spyOn(bridge, 'syncThinkingModeFromEngine').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'fetchModelMeta').mockResolvedValue([])
    return bridge
  }

  it('AC-4: 目录无模型时首次 422 后 60s 内 5 次隐式调用 0 请求；超 60s 并发 2 次到期探测仅发 1 次 /api/models 且 0 次 /api/engine/start', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T08:00:00.000Z'))

    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    ;(bridge as any).lastRawStatus = { status: 'stopped' }
    vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(true)

    let startCalls = 0
    let modelsCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/start')) {
        startCalls++
        return new Response(
          JSON.stringify({
            success: false,
            code: 'no_model_installed',
            mode: 'language',
            error: '[I18N:MODEL_NO_GGUF_IN_DIR]'
          }),
          { status: 422 }
        )
      }
      if (url.includes('/api/models')) {
        modelsCalls++
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // 首次隐式调用触发 422
    const first = await bridge.ensureMode('language')
    expect(first.ok).toBe(false)
    expect(first.code).toBe('no_model_installed')
    expect(first.error).not.toContain('[I18N:')
    expect((bridge as any).lastError).toBeNull()
    expect(startCalls).toBe(1)

    // 等待首次 422 触发的异步 refreshModelCount 落盘
    await vi.advanceTimersByTimeAsync(10)
    expect((bridge as any).lastModelCount).toBe(0)
    const modelsAfterFirst = modelsCalls

    // 60s 窗内连续 5 次隐式调用：均短路，0 次 HTTP 请求
    for (let i = 0; i < 5; i++) {
      const r = await bridge.startService({ mode: 'language', explicit: false })
      expect(r.ok).toBe(false)
      expect(r.code).toBe('no_model_installed')
      expect(r.error).not.toContain('[I18N:')
    }
    expect(startCalls).toBe(1)
    expect(modelsCalls).toBe(modelsAfterFirst)

    // 推进超 60s，并发 2 次到期探测：同一同步段乐观续期，仅发 1 次 /api/models 且 0 次 /api/engine/start
    vi.advanceTimersByTime(MODEL_MISSING_PROBE_INTERVAL_MS)
    const [p1, p2] = await Promise.all([
      bridge.startService({ mode: 'language', explicit: false }),
      bridge.startService({ mode: 'language', explicit: false })
    ])
    expect(p1.code).toBe('no_model_installed')
    expect(p2.code).toBe('no_model_installed')
    expect(startCalls).toBe(1)
    expect(modelsCalls).toBe(modelsAfterFirst + 1)
  })

  it('AC-4: 所选语言模型缺失但目录存在其他 GGUF 时，422 后异步刷新不自清冷却，UI 不误报 needs_model', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T08:10:00.000Z'))

    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    ;(bridge as any).lastRawStatus = { status: 'stopped' }
    ;(bridge as any).lastModelCount = 2

    let startCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/start')) {
        startCalls++
        return new Response(
          JSON.stringify({
            success: false,
            code: 'no_model_installed',
            mode: 'language',
            error: '[I18N:MODEL_PATH_NOT_EXISTS|path=/models/deleted.gguf]'
          }),
          { status: 422 }
        )
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([
            { id: 'lang-1', name: 'Qwen 7B', isDownloaded: true, isEmbedding: false },
            { id: 'lang-2', name: 'MiniCPM', isDownloaded: true, isEmbedding: false }
          ]),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const res = await bridge.startService({ mode: 'language', explicit: false })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('no_model_installed')
    expect((bridge as any).lastError).toBeNull()

    await vi.advanceTimersByTimeAsync(10)
    // 目录仍有 2 个其他语言模型，不自清冷却且 UI 不误报 needs_model
    expect((bridge as any).lastModelCount).toBe(2)
    expect((bridge as any).modelMissingAt.language).not.toBeNull()
    expect(bridge.getSnapshot().setupState).toBe('ready')

    // 60s 内隐式调用不再发请求
    const res2 = await bridge.startService({ mode: 'language', explicit: false })
    expect(res2.code).toBe('no_model_installed')
    expect(startCalls).toBe(1)
  })

  it('AC-4: embedding 422 与 embedding=0 不影响语言模型计数与全局 setupState', async () => {
    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    ;(bridge as any).lastRawStatus = { status: 'ready' }
    ;(bridge as any).lastModelCount = 1

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/start')) {
        return new Response(
          JSON.stringify({
            success: false,
            code: 'no_model_installed',
            mode: 'embedding',
            error: '[I18N:EMBEDDING_MODEL_NOT_FOUND]'
          }),
          { status: 422 }
        )
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([
            { id: 'lang-1', name: 'Qwen 7B', isDownloaded: true, isEmbedding: false },
            { id: 'emb-1', name: 'BGE', isDownloaded: false, isEmbedding: true }
          ]),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const res = await bridge.startService({ mode: 'embedding', explicit: false })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('no_model_installed')
    expect(res.error).toBe(getNoModelHint('embedding'))
    await (bridge as any).modelCountPromise

    expect((bridge as any).lastModelCount).toBe(1)
    expect((bridge as any).lastEmbeddingModelCount).toBe(0)
    expect((bridge as any).modelMissingAt.language).toBeNull()
    expect((bridge as any).modelMissingAt.embedding).not.toBeNull()
    expect(bridge.getSnapshot().setupState).toBe('ready')
  })

  it('AC-4: 在途 422 晚于 invalidateModelCountCache("language") 落地时丢弃冷却写回但仍返回大白话提示', async () => {
    const bridge = createBridge()
    bridge.hasInstalledEngines = true

    let resolveStartFetch!: (r: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/start')) {
        return new Promise<Response>(resolve => {
          resolveStartFetch = resolve
        })
      }
      if (url.includes('/api/models')) {
        return new Response(
          JSON.stringify([{ id: 'lang-1', name: 'Qwen', isDownloaded: true, isEmbedding: false }]),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    const pending = bridge.startService({ mode: 'language', explicit: false })
    // 等到 fetch 已经发出
    await vi.waitFor(() => {
      expect(typeof resolveStartFetch).toBe('function')
    })

    // 下载完成触发精准失效，递增 language epoch
    bridge.invalidateModelCountCache('language')
    expect((bridge as any).modelMissingAt.language).toBeNull()

    // 旧在途 422 此时才返回
    resolveStartFetch(
      new Response(
        JSON.stringify({
          success: false,
          code: 'no_model_installed',
          mode: 'language',
          error: '[I18N:MODEL_NO_GGUF_IN_DIR]'
        }),
        { status: 422 }
      )
    )

    const res = await pending
    expect(res.ok).toBe(false)
    expect(res.code).toBe('no_model_installed')
    expect(res.error).toBe(getNoModelHint('language'))
    expect((bridge as any).modelMissingAt.language).toBeNull()
  })

  it('AC-4 & AC-9: 出口消毒杜绝 [I18N: 泄漏，且 500 OOM 不被误报为缺模型提示', async () => {
    const bridge = createBridge()
    bridge.hasInstalledEngines = true

    // 1. 直接验证 sanitizeEngineError
    const noModelMsg = sanitizeEngineError(
      '[I18N:MODEL_NO_GGUF_IN_DIR]',
      'no_model_installed',
      'language'
    )
    const noEngineMsg = sanitizeEngineError(
      '[I18N:ENGINE_NOT_INSTALLED_OR_INCOMPATIBLE]',
      'no_engine_installed',
      'language'
    )
    const oomMsg = sanitizeEngineError('[I18N:MODEL_LOAD_OOM]', 'start_failed', 'language')

    expect(noModelMsg).not.toContain('[I18N:')
    expect(noEngineMsg).not.toContain('[I18N:')
    expect(oomMsg).not.toContain('[I18N:')
    expect(oomMsg).not.toBe(getNoModelHint('language'))
    expect(oomMsg).not.toBe(getNoModelHint('embedding'))

    // 2. 端到端通过 doStartService 验证 HTTP 500 + [I18N:MODEL_LOAD_OOM]
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          mode: 'language',
          error: '[I18N:MODEL_LOAD_OOM]'
        }),
        { status: 500 }
      )
    )

    const res = await bridge.startService({ mode: 'language', explicit: false })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('start_failed')
    expect(res.error).toBe(oomMsg)
    expect(res.error).not.toContain('[I18N:')
    expect((bridge as any).modelMissingAt.language).toBeNull()

    // 3. 状态流 applyStatus 上报裸 [I18N:...] 也必须经 setLastError 出口消毒，杜绝透传到错误弹窗
    bridge.applyStatus({
      status: 'error',
      last_error: '[I18N:GUARD_STARTUP_EXCEPTION|detail=ExitStatus(ExitStatus(1))]'
    } as any)
    expect((bridge as any).lastError).not.toContain('[I18N:')
    expect((bridge as any).lastError).toBeTruthy()

    bridge.applyStatus({
      status: 'error',
      last_error: '[I18N:GUARD_RUNTIME_EXIT|detail=exit code 1]'
    } as any)
    expect((bridge as any).lastError).not.toContain('[I18N:')
    expect((bridge as any).lastError).toContain('意外中断')
  })

  it('接缝回归: ensureRunning({ mode: "embedding" }) 在宿主 stopped 时不误触发无 mode 语言服务启动', async () => {
    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    vi.spyOn(bridge as any, 'shouldEngineRun').mockResolvedValue(true)
    vi.spyOn(bridge as any, 'healthCheck').mockResolvedValue({ status: 'stopped' })
    const startSpy = vi.spyOn(bridge, 'startService')

    const ok = await bridge.ensureRunning({ mode: 'embedding', force: false })
    expect(ok).toBe(true)
    expect(startSpy).not.toHaveBeenCalled()
  })

  it('422 风暴防护: no_engine_installed 后 60s 内隐式 ensureMode/startService 0 请求短路，显式 force 穿透，到期并发仅探 1 次', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T08:00:00.000Z'))

    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    ;(bridge as any).lastRawStatus = { status: 'stopped' }
    vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(true)

    let startCalls = 0
    let shouldSucceed = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/start')) {
        startCalls++
        if (shouldSucceed) {
          return new Response(JSON.stringify({ success: true, mode: 'language' }), { status: 200 })
        }
        return new Response(
          JSON.stringify({
            success: false,
            code: 'no_engine_installed',
            mode: 'language',
            error: '[I18N:ENGINE_NOT_INSTALLED_OR_INCOMPATIBLE]'
          }),
          { status: 422 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // 首次隐式调用命中 422 no_engine_installed
    const first = await bridge.ensureMode('language')
    expect(first.ok).toBe(false)
    expect(first.code).toBe('no_engine_installed')
    expect(first.canDegrade).toBe(true)
    expect(first.error).not.toContain('[I18N:')
    expect(bridge.hasInstalledEngines).toBe(false)
    expect(startCalls).toBe(1)

    // 60s 冷却窗内连续 5 次隐式 ensureMode 与 startService：必须全部短路，0 次 HTTP 请求
    for (let i = 0; i < 5; i++) {
      const r1 = await bridge.ensureMode('language')
      expect(r1.ok).toBe(false)
      expect(r1.code).toBe('no_engine_installed')
      expect(r1.canDegrade).toBe(true)
      const r2 = await bridge.startService({ mode: 'language', explicit: false })
      expect(r2.ok).toBe(false)
      expect(r2.code).toBe('no_engine_installed')
      expect(r2.canDegrade).toBe(true)
    }
    expect(startCalls).toBe(1)

    // 冷却窗边界前 1ms 仍应拦截（0 次额外 HTTP 请求）
    vi.advanceTimersByTime(ENGINE_MISSING_COOLDOWN_MS - 1)
    const beforeBoundary = await bridge.startService({ mode: 'language', explicit: false })
    expect(beforeBoundary.code).toBe('no_engine_installed')
    expect(startCalls).toBe(1)

    // 推进至 60s 到期后，并发 2 次隐式调用：同一同步段乐观续期，仅放行 1 次 /api/engine/start
    vi.advanceTimersByTime(1)
    const [p1, p2] = await Promise.all([
      bridge.startService({ mode: 'language', explicit: false }),
      bridge.startService({ mode: 'language', explicit: false })
    ])
    expect(p1.code).toBe('no_engine_installed')
    expect(p2.code).toBe('no_engine_installed')
    expect(startCalls).toBe(2)

    // 仍在冷却窗内时，用户显式 force/explicit 启动必须穿透冷却并在成功后恢复状态
    shouldSucceed = true
    const explicitRes = await bridge.startService({ mode: 'language', explicit: true })
    expect(explicitRes.ok).toBe(true)
    expect(startCalls).toBe(3)
    expect(bridge.hasInstalledEngines).toBe(true)
  })

  it('422 振荡防护: 已安装引擎全不合规时 /api/engine/list 未变更不破坏冷却，新增安装引擎后立即清冷却', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T08:10:00.000Z'))

    const bridge = createBridge()
    ;(bridge as any).lastRawStatus = { status: 'stopped' }
    vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(true)
    vi.spyOn(bridge as any, 'shouldEngineRun').mockResolvedValue(false)

    let installedList = [{ backend: 'cuda', isInstalled: true }]
    let startCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/list')) {
        return new Response(JSON.stringify(installedList), { status: 200 })
      }
      if (url.includes('/api/engine/start')) {
        startCalls++
        return new Response(
          JSON.stringify({
            success: false,
            code: 'no_engine_installed',
            mode: 'language',
            error: '[I18N:ENGINE_NOT_INSTALLED_OR_INCOMPATIBLE]'
          }),
          { status: 422 }
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })

    // 1. 初始拉取列表：cuda 已安装
    await (bridge as any).refreshBackendMatchType()
    expect(bridge.hasInstalledEngines).toBe(true)

    // 2. 启动触发 422（所有已安装引擎不合规）进入 60s 冷却
    const res422 = await bridge.startService({ mode: 'language', explicit: false })
    expect(res422.code).toBe('no_engine_installed')
    expect(startCalls).toBe(1)

    // 3. 冷却窗内再次拉取 /api/engine/list 返回相同集合：严禁清冷却或触发振荡
    await (bridge as any).refreshBackendMatchType()
    const blocked = await bridge.startService({ mode: 'language', explicit: false })
    expect(blocked.code).toBe('no_engine_installed')
    expect(startCalls).toBe(1)

    // 3.5 冷却到期后列表集合仍未变化：禁止由列表轮询主动清错或拉起（防每 60s 错误态闪烁）
    const triggerSpy = vi.spyOn(bridge as any, 'triggerServiceStartIfNeeded')
    vi.advanceTimersByTime(ENGINE_MISSING_COOLDOWN_MS + 1)
    await (bridge as any).refreshBackendMatchType()
    expect(bridge.hasInstalledEngines).toBe(false)
    expect(triggerSpy).not.toHaveBeenCalled()

    // 4. 用户新安装了 cpu 引擎导致集合变化：立即清冷却并允许后续探测
    installedList = [
      { backend: 'cuda', isInstalled: true },
      { backend: 'cpu', isInstalled: true }
    ]
    await (bridge as any).refreshBackendMatchType()
    expect(bridge.hasInstalledEngines).toBe(true)
    await bridge.startService({ mode: 'language', explicit: false })
    expect(startCalls).toBe(2)
  })

  it('engineStateEpoch 代际隔离: 滞后在途 422 不得覆写最新安装恢复态', async () => {
    const bridge = createBridge()
    bridge.hasInstalledEngines = true
    ;(bridge as any).lastRawStatus = { status: 'stopped' }
    vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(true)
    vi.spyOn(bridge as any, 'shouldEngineRun').mockResolvedValue(false)

    let resolveStale422!: (res: Response) => void
    let startCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation((input: any) => {
      const url = String(input)
      if (url.includes('/api/engine/list')) {
        return Promise.resolve(
          new Response(JSON.stringify([{ backend: 'vulkan', isInstalled: true }]), { status: 200 })
        )
      }
      if (url.includes('/api/engine/start')) {
        startCalls++
        if (startCalls === 1) {
          // 请求 A：滞后在途 422
          return new Promise<Response>(resolve => {
            resolveStale422 = resolve
          })
        }
        // 后续请求：200 成功
        return Promise.resolve(
          new Response(JSON.stringify({ success: true, mode: 'language' }), { status: 200 })
        )
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }))
    })

    // 1. 发起隐式请求 A（挂起在途，此时已捕获旧 engineStateEpoch）
    const pendingStale = bridge.startService({ mode: 'language', explicit: false })
    await Promise.resolve()
    await Promise.resolve()

    // 2. 在途期间发生引擎安装完成刷新（hasInstalledEngines false -> true，递增 engineStateEpoch）
    bridge.hasInstalledEngines = false
    await (bridge as any).refreshBackendMatchType()
    expect(bridge.hasInstalledEngines).toBe(true)

    // 3. 滞后请求 A 返回 422 no_engine_installed：必须被 engineStateEpoch 拦截丢弃写回
    resolveStale422(
      new Response(
        JSON.stringify({
          success: false,
          code: 'no_engine_installed',
          mode: 'language',
          error: '[I18N:ENGINE_NOT_INSTALLED_OR_INCOMPATIBLE]'
        }),
        { status: 422 }
      )
    )
    const staleRes = await pendingStale
    expect(staleRes.code).toBe('no_engine_installed')
    expect(bridge.hasInstalledEngines).toBe(true)
    expect((bridge as any).engineMissingAt).toBeNull()

    // 4. 后续隐式启动不得被滞后 422 误伤短路
    const nextRes = await bridge.startService({ mode: 'language', explicit: false })
    expect(nextRes.ok).toBe(true)
    expect(startCalls).toBe(2)
  })
})
