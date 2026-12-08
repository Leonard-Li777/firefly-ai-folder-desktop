// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockNativeFetch = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/mock/user/data'),
    getAppPath: vi.fn(() => '/mock/app'),
    isPackaged: false
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('@/electron/runtime-services/system/logging-service', () => ({
  loggingService: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn((key: string) => {
        if (key === 'AI_REQUEST_TIMEOUT') return 5000
        return []
      })
    })
  }
}))

vi.mock('@/electron/utils/native-network', () => ({
  nativeApi: {},
  nativeFetch: (...args: any[]) => mockNativeFetch(...args)
}))

vi.mock('@/electron/runtime-services/llama/unified-model-manager', () => ({
  unifiedModelManager: {
    ensureLoaded: vi.fn()
  }
}))

import { CloudModelConfigServiceImpl } from '@/electron/runtime-services/ai/cloud-model-config-service'

describe('Ticket 05 · P2-1 CloudModelConfigServiceImpl URL 归一与前置校验 (AC-5)', () => {
  let service: CloudModelConfigServiceImpl

  beforeEach(() => {
    vi.clearAllMocks()
    service = CloudModelConfigServiceImpl.getInstance()
  })

  it('AC-5: Ollama 空值/空白 baseUrl 在 testConfig 与 getProviderModels 均归一为 http://127.0.0.1:11434', async () => {
    mockNativeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: { models: [{ name: 'qwen2.5:7b' }] }
    })

    const okEmpty = await service.testConfig({
      provider: 'Ollama' as any,
      apiKey: '',
      baseUrl: '',
      model: ''
    })
    expect(okEmpty).toBe(true)
    expect(mockNativeFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:11434/api/tags',
      expect.objectContaining({ timeout: 5000 })
    )

    mockNativeFetch.mockClear()
    const models = await service.getProviderModels('Ollama', '', '   ', true)
    expect(models).toHaveLength(1)
    expect(mockNativeFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:11434/api/tags',
      expect.objectContaining({ timeout: 5000 })
    )
  })

  it('AC-5: resolveEffectiveBaseUrl 裁剪 pathname 尾斜杠并完整保留 userinfo / query / hash', async () => {
    mockNativeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      data: { models: [{ name: 'llama3' }] }
    })

    // userinfo 保留且空 search/hash 去除末尾 /
    await service.getProviderModels('ollama', '', 'http://user:pass@host:11434/', true)
    expect(mockNativeFetch).toHaveBeenLastCalledWith(
      'http://user:pass@host:11434/api/tags',
      expect.any(Object)
    )

    // pathname 裁剪尾斜杠且 query 中的 ?redirect=/ 完整保留
    const effective = (service as any).resolveEffectiveBaseUrl(
      'ollama',
      'http://host:11434/base/?redirect=/'
    )
    expect(effective).toBe('http://host:11434/base?redirect=/')

    // hash 保留
    const effectiveWithHash = (service as any).resolveEffectiveBaseUrl(
      'ollama',
      'http://host:11434/base///#sec/'
    )
    expect(effectiveWithHash).toBe('http://host:11434/base#sec/')
  })

  it('AC-5: 缺协议、ftp:// 与 openai 空白在 testConfig 与 getProviderModels 前置单次抛错且网络调用 = 0', async () => {
    const invalidCases = [
      { provider: 'Ollama', apiKey: '', baseUrl: 'localhost:11434' },
      { provider: 'Ollama', apiKey: '', baseUrl: 'ftp://x' },
      { provider: 'openai', apiKey: 'sk-test', baseUrl: '   ' }
    ]

    for (const c of invalidCases) {
      await expect(
        service.testConfig({
          provider: c.provider as any,
          apiKey: c.apiKey,
          baseUrl: c.baseUrl,
          model: ''
        })
      ).rejects.toThrow(/baseUrl/)

      await expect(
        service.getProviderModels(c.provider, c.apiKey, c.baseUrl, true)
      ).rejects.toThrow(/baseUrl/)
    }

    expect(mockNativeFetch).not.toHaveBeenCalled()
  })
})
