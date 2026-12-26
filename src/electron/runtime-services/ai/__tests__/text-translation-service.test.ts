import { describe, it, expect, vi } from 'vitest'

const { getModuleMock, getBaseUrlMock } = vi.hoisted(() => ({
  getModuleMock: vi.fn(),
  getBaseUrlMock: vi.fn(() => 'http://127.0.0.1:8765')
}))

vi.mock('../../engine-bridge', () => ({
  engineBridgeService: {
    getBaseUrl: getBaseUrlMock
  }
}))

vi.mock('../../system/modular-resource-service', () => ({
  modularResourceService: {
    getModule: getModuleMock
  }
}))

import { TRANSLATION_MAX_INPUT_CHARS, TextTranslationService } from '../text-translation-service'
import {
  TRANSLATION_HYMT3_RELATIVE_MODEL_ID,
  getTranslationModelSetupService
} from '../translation-model-setup-service'

describe('TextTranslationService (HY-MT3-1.8B 快速单次离线翻译)', () => {
  it('未安装或未启用通用离线翻译插件时返回 PLUGIN_NOT_INSTALLED 且不调用引擎', async () => {
    const fetchMock = vi.fn()
    const service = new TextTranslationService({
      isPluginActive: () => false,
      resolveInstalledPaths: async () => null,
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    const res = await service.translateText({ text: 'Hello world', targetLang: 'zh-CN' })
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('PLUGIN_NOT_INSTALLED')
    expect(res.maxChars).toBe(TRANSLATION_MAX_INPUT_CHARS)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('默认依赖通过静态导入读取 modularResourceService 插件激活状态（不依赖动态 require）', async () => {
    getModuleMock.mockReturnValue({ id: 'video_ai_bilingual_subtitle', install_state: 'active' })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/engine/broker/acquire')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '默认依赖翻译成功' } }] }),
          { status: 200 }
        )
      }
      if (url.endsWith('/api/engine/broker/release')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const service = new TextTranslationService({
      resolveInstalledPaths: async () => ({
        modelDir: '/mock/_translation/hy-mt3-1.8b',
        ggufPath: '/mock/_translation/hy-mt3-1.8b/HY-MT3-1.8B-Q4_K_M.gguf',
        chatTemplatePath: '/mock/_translation/hy-mt3-1.8b/chat_template.jinja'
      }),
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    const res = await service.translateText({ text: 'Hello', targetLang: 'zh-CN' })
    expect(getModuleMock).toHaveBeenCalledWith('video_ai_bilingual_subtitle')
    expect(res.success).toBe(true)
    expect(res.translatedText).toBe('默认依赖翻译成功')
  })

  it('已安装时严格截断至最大字符数，通过 Broker 临时租约调用 /v1/chat/completions 并释放租约', async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })

      if (url.endsWith('/api/engine/broker/acquire')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '这是一段离线翻译结果。' } }]
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/api/engine/broker/release')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const service = new TextTranslationService({
      resolveEngineBaseUrl: () => 'http://127.0.0.1:8765',
      isPluginActive: () => true,
      resolveInstalledPaths: async () => ({
        modelDir: 'D:\\models\\_translation\\hy-mt3-1.8b',
        modelPath: 'D:\\models\\_translation\\hy-mt3-1.8b\\Hy-MT3-1.8B-Q4_K_M.gguf',
        chatTemplatePath: 'D:\\models\\_translation\\hy-mt3-1.8b\\chat_template.jinja',
        tokenizerPath: 'D:\\models\\_translation\\hy-mt3-1.8b\\tokenizer.json',
        tokenizerConfigPath: 'D:\\models\\_translation\\hy-mt3-1.8b\\tokenizer_config.json',
        relativeModelId: TRANSLATION_HYMT3_RELATIVE_MODEL_ID
      }),
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    const longText = 'A'.repeat(TRANSLATION_MAX_INPUT_CHARS + 350)
    const res = await service.translateText({ text: longText, targetLang: 'zh-CN' })

    expect(res.success).toBe(true)
    expect(res.translatedText).toBe('这是一段离线翻译结果。')
    expect(res.truncated).toBe(true)
    expect(res.originalChars).toBe(TRANSLATION_MAX_INPUT_CHARS + 350)
    expect(res.inputChars).toBe(TRANSLATION_MAX_INPUT_CHARS)
    expect(res.maxChars).toBe(TRANSLATION_MAX_INPUT_CHARS)

    expect(calls.map(c => c.url)).toEqual([
      'http://127.0.0.1:8765/api/engine/broker/acquire',
      'http://127.0.0.1:8765/v1/chat/completions',
      'http://127.0.0.1:8765/api/engine/broker/release'
    ])
    expect(calls[0].body.targetModel).toBe(TRANSLATION_HYMT3_RELATIVE_MODEL_ID)
    expect(calls[0].body.isTemporary).toBe(true)
    expect(calls[0].body.launchProfile.ctxSize).toBe(8192)
    expect(calls[0].body.launchProfile.chatTemplateFile).toBe(
      'D:\\models\\_translation\\hy-mt3-1.8b\\chat_template.jinja'
    )
    const sentPrompt = String(calls[1].body.messages[0].content)
    expect(sentPrompt).not.toContain('A'.repeat(TRANSLATION_MAX_INPUT_CHARS + 1))
    expect(sentPrompt).toContain('A'.repeat(TRANSLATION_MAX_INPUT_CHARS))
  })

  it('插件已激活但引擎未就绪导致 modelsDir 为非权威兜底时，返回 ENGINE_UNAVAILABLE 而非误报 PLUGIN_NOT_INSTALLED', async () => {
    getModuleMock.mockReturnValue({ id: 'video_ai_bilingual_subtitle', install_state: 'active' })
    const setupSpy = vi
      .spyOn(getTranslationModelSetupService(), 'resolveModelsDirDetailed')
      .mockResolvedValue({
        modelsDir: 'C:\\non-existent-userdata-models',
        source: 'userdata_fallback',
        authoritative: false
      })
    const fetchMock = vi.fn()

    try {
      const service = new TextTranslationService({
        fetchImpl: fetchMock as unknown as typeof fetch
      })
      const res = await service.translateText({ text: 'Hello world', targetLang: 'zh-CN' })
      expect(res.success).toBe(false)
      expect(res.errorCode).toBe('ENGINE_UNAVAILABLE')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      setupSpy.mockRestore()
    }
  })
})
