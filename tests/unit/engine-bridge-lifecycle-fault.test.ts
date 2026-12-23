import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn(() => os.tmpdir()),
    isPackaged: false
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

vi.mock('../../src/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(),
      onValueChange: vi.fn(() => () => {})
    }))
  }
}))

vi.mock('../../src/electron/runtime-services/system/logging-service', () => ({
  loggingService: {
    getRunId: vi.fn(() => 'run-test-001'),
    getCurrentSessionId: vi.fn(() => 'session-test-abc')
  }
}))

import { EngineBridgeService } from '../../src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-service'
import {
  ENGINE_FAULT_DAILY_LIMIT,
  ENGINE_FAULT_DEDUP_WINDOW_MS,
  ENGINE_FAULT_STDERR_MAX_CHARS
} from '../../src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-base'
import type { EngineLifecycleFaultPayload } from '../../src/electron/runtime-services/engine-bridge/engine-bridge-service/types'

describe('EngineBridge 引擎生命周期故障结构化直采 (AC-7 Desktop)', () => {
  const bridges: EngineBridgeService[] = []
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(async () => {
    process.env.NODE_ENV = originalNodeEnv
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (bridges.length > 0) {
      const b = bridges.pop()
      await b?.stop()
    }
  })

  function createBridgeWithFaultSpy() {
    const events: Array<{ event: string; payload: EngineLifecycleFaultPayload }> = []
    const bridge = EngineBridgeService.createForTest({
      disableAutoBootstrap: true,
      disableLifecycleHooks: true,
      onLifecycleFault: (event, payload) => {
        events.push({ event, payload })
      }
    })
    bridges.push(bridge)
    vi.spyOn(bridge, 'resolveEngineExecutable').mockReturnValue('C:\\fake\\firefly-ai-engine.exe')
    vi.spyOn(bridge, 'ensureEventStream').mockImplementation(() => {})
    vi.spyOn(bridge, 'syncThinkingModeFromEngine').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'refreshModelCount').mockResolvedValue(undefined)
    vi.spyOn(bridge as any, 'refreshBackendMatchType').mockResolvedValue(undefined)
    return { bridge, events }
  }

  it('挂载点 1 (applyStatus 首次进入 error)：上报 engine_lifecycle_fault，携带 run_id/session_id 并全环境脱敏 stderr_tail (≤300)', () => {
    process.env.NODE_ENV = 'development'
    const { bridge, events } = createBridgeWithFaultSpy()

    bridge.applyStatus({
      status: 'error',
      active_backend: 'NVIDIA(cuda134)',
      current_model: 'C:\\Users\\张三\\私密项目\\qwen3-8b.gguf',
      vram_usage_mb: 8192,
      last_error_code: 'CUDA_OOM',
      last_stderr_tail:
        `llama_load failed at C:\\Users\\张三\\私密项目\\合同.pdf api_key=sk-secret987654321 ` +
        'A'.repeat(400)
    })

    expect(events).toHaveLength(1)
    expect(events[0].event).toBe('engine_lifecycle_fault')
    const p = events[0].payload
    expect(p.fault_code).toBe('engine_error')
    expect(p.backend).toBe('NVIDIA(cuda134)')
    expect(p.error_code).toBe('CUDA_OOM')
    expect(p.vram_mb).toBe(8192)
    expect(p.run_id).toBe('run-test-001')
    expect(p.session_id).toBe('session-test-abc')
    expect(p.model_id).not.toContain('私密项目')
    expect(p.stderr_tail).not.toContain('私密项目')
    expect(p.stderr_tail).not.toContain('合同')
    expect(p.stderr_tail).not.toContain('sk-secret987654321')
    expect(Array.from(p.stderr_tail).length).toBeLessThanOrEqual(ENGINE_FAULT_STDERR_MAX_CHARS)

    // 停留在 error 态再次收到 status=error 不重复触发
    bridge.applyStatus({
      status: 'error',
      active_backend: 'NVIDIA(cuda134)',
      last_error_code: 'CUDA_OOM',
      last_stderr_tail: 'still failing'
    })
    expect(events).toHaveLength(1)
  })

  it('挂载点 2 (startService 命中 no_engine_installed / no_model_installed)：准确触发对应故障事件', async () => {
    const { bridge, events } = createBridgeWithFaultSpy()
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        json: async () => ({
          success: false,
          code: 'no_engine_installed',
          error: 'No compatible llama-server binary'
        })
      } as any)
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        json: async () => ({
          success: false,
          code: 'no_model_installed',
          mode: 'language',
          error: 'No language model downloaded'
        })
      } as any)

    const r1 = await bridge.startService({ mode: 'language', explicit: true })
    expect(r1.code).toBe('no_engine_installed')
    const r2 = await bridge.startService({ mode: 'language', explicit: true })
    expect(r2.code).toBe('no_model_installed')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(events.map(e => e.payload.fault_code)).toEqual([
      'no_engine_installed',
      'no_model_installed'
    ])
  })

  it('挂载点 3 (runCrashHeal)：触发 crash_heal_triggered 与自愈失败耗尽 crash_heal_exhausted', async () => {
    const { bridge, events } = createBridgeWithFaultSpy()
    vi.spyOn(bridge as any, 'shouldEngineRun').mockResolvedValue(true)
    vi.spyOn(bridge, 'ensureRunning').mockResolvedValue(false)

    await (bridge as any).runCrashHeal(false, -1073741819, 0)

    expect(events.map(e => e.payload.fault_code)).toEqual([
      'crash_heal_triggered',
      'crash_heal_exhausted'
    ])
    expect(events[0].payload.error_code).toBe('exit_code_-1073741819')
  })

  it('同 (fault_code, error_code, backend) 60s 去重，且单机本地自然日配额严格止步 30 条并跨日清零', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 22, 10, 0, 0))
    const { bridge, events } = createBridgeWithFaultSpy()

    // 同一指纹在 60s 内仅上报 1 次
    expect((bridge as any).reportLifecycleFault('engine_error', 'ERR_A', 'tail')).toBe(true)
    expect((bridge as any).reportLifecycleFault('engine_error', 'ERR_A', 'tail')).toBe(false)
    vi.advanceTimersByTime(ENGINE_FAULT_DEDUP_WINDOW_MS)
    expect((bridge as any).reportLifecycleFault('engine_error', 'ERR_A', 'tail')).toBe(true)
    expect(events).toHaveLength(2)

    // 继续上报不同错误码直至达到日上限 30 条
    for (let i = 0; i < 40; i++) {
      ;(bridge as any).reportLifecycleFault('engine_error', `ERR_UNIQUE_${i}`, 'tail')
    }
    expect(events).toHaveLength(ENGINE_FAULT_DAILY_LIMIT)

    // 跨本地自然日后配额清零恢复上报
    vi.setSystemTime(new Date(2026, 11, 23, 0, 1, 0))
    expect((bridge as any).reportLifecycleFault('engine_error', 'ERR_NEXT_DAY', 'tail')).toBe(true)
    expect(events).toHaveLength(ENGINE_FAULT_DAILY_LIMIT + 1)
  })

  it('防循环依赖 TDZ 回归：engine-bridge-base.ts 不得静态导入 posthog-service', () => {
    const baseFile = path.resolve(
      __dirname,
      '../../src/electron/runtime-services/engine-bridge/engine-bridge-service/engine-bridge-base.ts'
    )
    const source = fs.readFileSync(baseFile, 'utf8')
    expect(source).not.toMatch(/^\s*import\s+[^;]*from\s+['"][^'"]*posthog-service['"]/m)
    expect(source).toContain("import('../../../services/posthog-service')")
  })
})
