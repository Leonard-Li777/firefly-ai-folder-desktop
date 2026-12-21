import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockBroadcastOmniStatus, mockAppState, mockLoggerWarn } = vi.hoisted(() => ({
  mockBroadcastOmniStatus: vi.fn(),
  mockAppState: { userDataDir: '' },
  mockLoggerWarn: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn((name: string) => (name === 'userData' ? mockAppState.userDataDir : os.tmpdir()))
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn() },
  powerMonitor: { on: vi.fn() },
  shell: { openPath: vi.fn() }
}))

vi.mock('../helpers', () => ({
  broadcastOmniStatus: mockBroadcastOmniStatus
}))

vi.mock('../../../../main/worktree-env', () => ({
  isLocalDevRuntime: vi.fn(() => false)
}))

vi.mock('../../../../config/config-orchestrator', () => ({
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

vi.mock('../../../database', () => ({
  databaseService: {
    getDbPath: vi.fn(() => null)
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: any[]) => mockLoggerWarn(...args)
    }
  }
})

import { parseOmniStatusEvent } from '../omni-status-contract'
import { OmniService } from '../omni-service'

function resetOmniSingleton(): OmniService {
  const prev = (OmniService as any).instance as OmniService | undefined
  if (prev) {
    try {
      prev.stopImmediatelySync()
    } catch {}
  }
  ;(OmniService as any).instance = undefined
  return OmniService.getInstance()
}

describe('Ticket 04 (S5): OmniService gemma_text_state 三态、SSE 同步、抖动保护与 clusterDocuments 契约', () => {
  let tmpUserData: string

  beforeEach(() => {
    tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-gemma-tristate-'))
    mockAppState.userDataDir = tmpUserData
    mockBroadcastOmniStatus.mockReset()
    mockLoggerWarn.mockReset()
  })

  afterEach(() => {
    const inst = (OmniService as any).instance as OmniService | undefined
    if (inst) {
      try {
        inst.stopImmediatelySync()
      } catch {}
      ;(OmniService as any).instance = undefined
    }
    try {
      fs.rmSync(tmpUserData, { recursive: true, force: true })
    } catch {}
  })

  it('parseOmniStatusEvent 解析 gemma_text_state（含 camelCase 兼容）并在缺失时保持向后兼容', () => {
    const base = {
      status: 'ok',
      pid: 12345,
      instanceId: 'inst-1',
      revision: 1,
      port: 38201,
      version: '1.2.3',
      profile: 'gemma_unified',
      mrlDimension: 512
    }

    const withSnake = parseOmniStatusEvent(JSON.stringify({ ...base, gemma_text_state: 'loaded' }))
    expect(withSnake?.gemma_text_state).toBe('loaded')

    const withEvicted = parseOmniStatusEvent(
      JSON.stringify({ ...base, gemma_text_state: 'idle_evicted' })
    )
    expect(withEvicted?.gemma_text_state).toBe('idle_evicted')

    const withCamel = parseOmniStatusEvent(
      JSON.stringify({ ...base, gemmaTextState: 'idle_evicted' })
    )
    expect(withCamel?.gemma_text_state).toBe('idle_evicted')

    const withInvalid = parseOmniStatusEvent(
      JSON.stringify({ ...base, gemma_text_state: 'invalid_state' })
    )
    expect(withInvalid?.gemma_text_state).toBeUndefined()
  })

  it('SSE 推送 gemma_text_state（loaded 与 idle_evicted）严格按 revision 保序更新本地状态', () => {
    const svc = resetOmniSingleton()
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')

    const baseEvt = {
      status: 'ok',
      pid: 12345,
      instanceId: 'inst-sse-1',
      port: 38201,
      version: '1.2.3',
      profile: 'gemma_unified',
      mrlDimension: 512
    }

    ;(svc as any).applyStatusEvent(
      { ...baseEvt, revision: 2, gemma_text_state: 'loaded' },
      'http://127.0.0.1:38201'
    )
    expect(svc.getGemmaTextState()).toBe('loaded')

    // 陈旧 revision=1 绝不能倒退已应用状态
    ;(svc as any).applyStatusEvent(
      { ...baseEvt, revision: 1, gemma_text_state: 'cold_uninitialized' },
      'http://127.0.0.1:38201'
    )
    expect(svc.getGemmaTextState()).toBe('loaded')

    // 新 revision=3 推送 idle_evicted 立即生效
    ;(svc as any).applyStatusEvent(
      { ...baseEvt, revision: 3, gemma_text_state: 'idle_evicted' },
      'http://127.0.0.1:38201'
    )
    expect(svc.getGemmaTextState()).toBe('idle_evicted')
  })

  it('/health 消费三态、兼容旧版无字段为 loaded，且已确认后单次抖动不降级为 cold_uninitialized', async () => {
    const svc = resetOmniSingleton()
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')

    // 未确认前单次 /health 超时：保持 cold_uninitialized，不打已确认态 warn
    const mockFetch = vi.fn().mockRejectedValueOnce(new Error('timeout before confirm'))
    ;(svc as any).omniFetch = mockFetch
    expect(await svc.checkHealth()).toBe(false)
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')
    expect(mockLoggerWarn).not.toHaveBeenCalled()

    // 旧版 Omni /health 无 gemma_text_state 字段 -> 兼容置 'loaded'
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'ok', version: '1.0.0' }), { status: 200 })
    )
    expect(await svc.checkHealth()).toBe(true)
    expect(svc.getGemmaTextState()).toBe('loaded')

    // 已确认 'loaded' 后单次 /health 抖动超时 -> 保留 'loaded' 且记录 logger.warn
    mockFetch.mockRejectedValueOnce(new Error('transient /health timeout'))
    expect(await svc.checkHealth()).toBe(false)
    expect(svc.getGemmaTextState()).toBe('loaded')
    expect(mockLoggerWarn).toHaveBeenCalled()

    // 显式收到 /health 返回 idle_evicted -> 更新为 idle_evicted
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ status: 'ok', version: '1.2.3', gemma_text_state: 'idle_evicted' }),
        { status: 200 }
      )
    )
    expect(await svc.checkHealth()).toBe(true)
    expect(svc.getGemmaTextState()).toBe('idle_evicted')
  })

  it('clusterDocuments 支持 skipIfEvicted 请求头，并与服务端响应双向同步三态', async () => {
    const svc = resetOmniSingleton()
    ;(svc as any).isReady = () => true
    svc.updateGemmaTextState('loaded')

    const mockFetch = vi.fn()
    ;(svc as any).omniFetch = mockFetch

    // 1. 后台 SWR 带 skipIfEvicted: true -> 透传 X-Omni-Skip-If-Evicted: 1，收到 skipped 同步为 idle_evicted
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          skipped: true,
          reason: 'gemma_text_not_loaded',
          gemma_text_state: 'idle_evicted'
        }),
        { status: 200 }
      )
    )

    const skippedRes = await svc.clusterDocuments(
      { documents: [], skipIfEvicted: true },
      1200,
      true
    )
    expect(skippedRes).toEqual({
      success: true,
      skipped: true,
      reason: 'gemma_text_not_loaded',
      gemma_text_state: 'idle_evicted'
    })
    expect(svc.getGemmaTextState()).toBe('idle_evicted')

    const firstCallInit = mockFetch.mock.calls[0][1]
    expect(firstCallInit.headers['X-Omni-Skip-If-Evicted']).toBe('1')
    expect(JSON.parse(firstCallInit.body)).not.toHaveProperty('skipIfEvicted')

    // 2. 前台重载（不带 skipIfEvicted）成功返回 -> 回迁本地状态为 loaded
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          gemma_text_state: 'loaded',
          result: { clusters: [], durationMs: 42 }
        }),
        { status: 200 }
      )
    )

    const okRes = await svc.clusterDocuments({ documents: [] }, 4000, true)
    expect(okRes?.success).toBe(true)
    expect(okRes && okRes.success && !okRes.skipped ? okRes.result.durationMs : -1).toBe(42)
    expect(svc.getGemmaTextState()).toBe('loaded')

    const secondCallInit = mockFetch.mock.calls[1][1]
    expect(secondCallInit.headers['X-Omni-Skip-If-Evicted']).toBeUndefined()
  })

  it('世代守卫：慢速 /health 返回时若期间已被更新的 SSE 推进，不得覆盖新状态', async () => {
    const svc = resetOmniSingleton()
    let resolveHealth!: (res: Response) => void
    ;(svc as any).omniFetch = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveHealth = resolve
        })
    )

    const healthPromise = svc.checkHealth()
    // 慢速 /health 在途期间，SSE 推送最新 idle_evicted
    ;(svc as any).applyStatusEvent(
      {
        status: 'ok',
        pid: 12345,
        instanceId: 'inst-race-1',
        revision: 5,
        port: 38201,
        version: '1.2.3',
        profile: 'gemma_unified',
        mrlDimension: 512,
        gemma_text_state: 'idle_evicted'
      },
      'http://127.0.0.1:38201'
    )
    expect(svc.getGemmaTextState()).toBe('idle_evicted')

    // 随后旧 /health 返回陈旧 loaded，必须被 epoch 守卫忽略
    resolveHealth(
      new Response(JSON.stringify({ status: 'ok', gemma_text_state: 'loaded' }), { status: 200 })
    )
    expect(await healthPromise).toBe(true)
    expect(svc.getGemmaTextState()).toBe('idle_evicted')
  })

  it('stop() 重置 gemmaTextState 为 cold_uninitialized 并清除已确认标记，防止跨进程残留', async () => {
    const svc = resetOmniSingleton()
    svc.updateGemmaTextState('loaded')
    expect(svc.getGemmaTextState()).toBe('loaded')

    await svc.stop()
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')
    mockLoggerWarn.mockReset()

    // 重置后在未再次确认前 /health 抖动不触发已确认态 warn
    const mockFetch = vi.fn().mockRejectedValueOnce(new Error('timeout after stop'))
    ;(svc as any).omniFetch = mockFetch
    expect(await svc.checkHealth()).toBe(false)
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')
    expect(mockLoggerWarn).not.toHaveBeenCalled()
  })

  it('stop() 入口立即推进 epoch，阻断异步停机期间晚到 /health 响应将状态回写为 loaded', async () => {
    const svc = resetOmniSingleton()
    svc.updateGemmaTextState('loaded')

    let resolveHealth!: (res: Response) => void
    const pendingHealth = new Promise<Response>(resolve => {
      resolveHealth = resolve
    })
    ;(svc as any).omniFetch = vi.fn().mockReturnValueOnce(pendingHealth)

    const healthPromise = svc.checkHealth()
    const stopPromise = svc.stop()

    // 在 stop() 尚未结束前，先返回的旧 /health 必须因入口 epoch 推进而被忽略
    resolveHealth(
      new Response(JSON.stringify({ status: 'ok', gemma_text_state: 'loaded' }), { status: 200 })
    )
    expect(await healthPromise).toBe(true)
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')

    await stopPromise
    expect(svc.getGemmaTextState()).toBe('cold_uninitialized')
  })
})
