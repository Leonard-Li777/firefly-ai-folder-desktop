/**
 * llm-gateway-local-readiness.test.ts
 *
 * 验证 LlmGatewayService 在本地高级引擎 (local) 模式下的主动就绪门控与 503 自愈重试：
 * 1. 引擎处于 stopped 态时，chatCompletion 先调用 engineBridgeService.ensureReady({ mode: 'language' }) 主动拉起，再按动态端口发起推理；
 * 2. 快照短暂陈旧导致首次请求遇 503 时，自动触发一次 ensureReady({ mode: 'language', force: true }) 后重试成功；
 * 3. 引擎已处于 ready 态时，直接复用动态端口不重复拉起。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as os from 'os'

vi.mock('electron', () => {
  const app = {
    getPath: () => os.tmpdir(),
    isReady: () => true,
    whenReady: () => Promise.resolve()
  }
  return {
    default: { app },
    app
  }
})

vi.mock('electron-conf', () => {
  return {
    default: class MockConf {
      get() {
        return null
      }
      set() {}
      onDidChange() {
        return () => {}
      }
    },
    Conf: class MockConf {
      get() {
        return null
      }
      set() {}
      onDidChange() {
        return () => {}
      }
    }
  }
})

import { engineBridgeService } from '../../engine-bridge/engine-bridge-service'
import { LlmGatewayService } from '../llm-gateway-service'
import { subscribeRuntimeContextChange } from '../../system/workspace-runtime-context-bus'
import { resolveEffectiveAIConfig } from '@firefly/shared'
import { getHasInstalledAiEngine } from '../../analysis-queue-service/file-processor/stage-shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'

describe('LlmGatewayService 本地高级引擎主动就绪门控与 503 自愈', () => {
  let gateway: LlmGatewayService
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    ;(LlmGatewayService as any).instance = null
    gateway = LlmGatewayService.getInstance()
    ;(gateway as any).desiredMode = 'local'
    ;(gateway as any).installationOverride = { local: 'installed', cpu: 'not_installed' }
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('引擎处于 stopped 态时先主动 ensureReady(language) 再按动态端口发起推理', async () => {
    let status: 'stopped' | 'ready' = 'stopped'
    vi.spyOn(engineBridgeService, 'getSnapshot').mockImplementation(
      () =>
        ({
          connected: true,
          port: 38405,
          raw: { status }
        }) as any
    )
    const ensureReadySpy = vi
      .spyOn(engineBridgeService, 'ensureReady')
      .mockImplementation(async () => {
        status = 'ready'
        return { ok: true }
      })

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: 'local-test',
            choices: [{ message: { content: '{"renames":{}}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    )
    globalThis.fetch = fetchMock as any

    const res = await gateway.chatCompletion({
      taskId: 'short-name',
      messages: [{ role: 'user', content: 'hi' }]
    })

    expect(ensureReadySpy).toHaveBeenCalledTimes(1)
    expect(ensureReadySpy).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'language', force: false })
    )
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:38405/v1/chat/completions',
      expect.objectContaining({ method: 'POST' })
    )
    expect(res.content).toBe('{"renames":{}}')
    expect(res.servedBy).toBe('local')
  })

  it('快照陈旧导致首请求返回 503 时，自动 force=true 拉起并重试成功', async () => {
    vi.spyOn(engineBridgeService, 'getSnapshot').mockReturnValue({
      connected: true,
      port: 38402,
      raw: { status: 'ready' }
    } as any)
    const ensureReadySpy = vi
      .spyOn(engineBridgeService, 'ensureReady')
      .mockResolvedValue({ ok: true })

    let calls = 0
    const fetchMock = vi.fn(async () => {
      calls++
      if (calls === 1) {
        return new Response('AI engine is starting', { status: 503 })
      }
      return new Response(
        JSON.stringify({
          model: 'local-test',
          choices: [{ message: { content: '{"renames":{"a":"新名称"}}' }, finish_reason: 'stop' }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
    globalThis.fetch = fetchMock as any

    const res = await gateway.chatCompletion({
      taskId: 'short-name',
      messages: [{ role: 'user', content: 'hi' }]
    })

    expect(calls).toBe(2)
    expect(ensureReadySpy).toHaveBeenCalledTimes(1)
    expect(ensureReadySpy).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'language', force: true })
    )
    expect(res.content).toBe('{"renames":{"a":"新名称"}}')
  })

  it('引擎已处于 ready 态且首请求 200 时不重复调用 ensureReady', async () => {
    vi.spyOn(engineBridgeService, 'getSnapshot').mockReturnValue({
      connected: true,
      port: 38400,
      raw: { status: 'ready' }
    } as any)
    const ensureReadySpy = vi.spyOn(engineBridgeService, 'ensureReady')
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: 'local-test',
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    )
    globalThis.fetch = fetchMock as any

    const res = await gateway.chatCompletion({
      taskId: 'short-name',
      messages: [{ role: 'user', content: 'hi' }]
    })

    expect(ensureReadySpy).not.toHaveBeenCalled()
    expect(res.content).toBe('ok')
  })

  it('setupState 为 needs_model / needs_backend / needs_binary 时，网关判定 not_installed 并使结算模式落回 simple', () => {
    ;(gateway as any).installationOverride = null
    gateway.invalidateLocalProbeCache()
    vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: (key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)
    } as any)

    for (const setupState of ['needs_model', 'needs_backend', 'needs_binary'] as const) {
      vi.spyOn(engineBridgeService, 'getSnapshot').mockReturnValue({
        connected: true,
        port: 38400,
        setupState,
        raw: { status: 'stopped' }
      } as any)

      const snap = gateway.getSnapshot()
      expect(snap.installation.local).toBe('not_installed')
      expect(snap.effectiveMode).toBe('disabled')
      expect(snap.unavailableReason).toBe('NOT_INSTALLED')
      expect(getHasInstalledAiEngine()).toBe(false)

      const resolved = resolveEffectiveAIConfig(
        {
          baseAIConfig: {
            analysisMode: 'full',
            enableImageOcr: true,
            enableAsr: false,
            enableVideoVisualAnalysis: true,
            enableOfficeCover: false,
            enableNsfwPerception: true,
            enableFacePerception: false,
            ocrModelSize: 'tiny',
            videoQuotaMax: 16,
            videoSoftTokenBudget: 48,
            videoCutSensitivity: 'medium',
            videoAsrDurationSec: 0,
            audioAnalysisDurationSec: 0,
            reuseBasicAnalysisData: false
          }
        } as any,
        {
          isGenerativeAiEnabled: snap.effectiveMode !== 'disabled',
          globalEmbeddingProfile: 'gemma_unified',
          globalPluginStates: {},
          libreOfficeInstalled: false,
          userTier: 'pro',
          tierReady: true
        }
      )
      expect(resolved.effectiveParams.analysisMode).toBe('simple')
    }
  })

  it('冷启 offline 或 ready 态保持 installed，不误降 simple，且 setupState 跃迁触发 runtime context 变更', () => {
    ;(gateway as any).installationOverride = null
    gateway.invalidateLocalProbeCache()
    vi.spyOn(ConfigOrchestrator, 'getInstance').mockReturnValue({
      getValue: (key: string) => (key === 'AI_SERVICE_MODE' ? 'local' : undefined)
    } as any)

    let subscribedListener: ((snap: any) => void) | null = null
    vi.spyOn(engineBridgeService, 'subscribe').mockImplementation((cb: any) => {
      subscribedListener = cb
      return () => {}
    })
    ;(LlmGatewayService as any).instance = null
    const freshGateway = LlmGatewayService.getInstance()
    ;(freshGateway as any).desiredMode = 'local'
    ;(freshGateway as any).installationOverride = null

    for (const setupState of ['offline', 'ready'] as const) {
      vi.spyOn(engineBridgeService, 'getSnapshot').mockReturnValue({
        connected: setupState === 'ready',
        port: 38400,
        setupState,
        raw: setupState === 'ready' ? { status: 'stopped' } : null
      } as any)
      const snap = freshGateway.getSnapshot()
      expect(snap.installation.local).toBe('installed')
      expect(snap.effectiveMode).toBe('local')
      expect(getHasInstalledAiEngine()).toBe(true)
    }

    const reasons: string[] = []
    const unsub = subscribeRuntimeContextChange(r => reasons.push(r))
    try {
      expect(subscribedListener).not.toBeNull()
      subscribedListener!({
        connected: true,
        setupState: 'needs_model',
        raw: { status: 'stopped' }
      })
      subscribedListener!({ connected: true, setupState: 'ready', raw: { status: 'stopped' } })
      expect(reasons).toContain('generative_engine_setup_changed')
    } finally {
      unsub()
    }
  })
})
