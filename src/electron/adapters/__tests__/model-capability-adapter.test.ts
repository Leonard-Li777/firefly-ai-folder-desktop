import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  aiServiceMode: 'local',
  snapshot: {
    connected: true,
    model:
      'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf',
    modelName: 'Qwen 3.5 0.8B (轻量识图)',
    activeMmproj: null as string | null,
    raw: {
      status: 'ready',
      current_model:
        'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf',
      active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
    }
  },
  downloadedCaps: null as { isMultiModal: boolean; mmprojLocalPath?: string } | null,
  engineMeta: null as Record<string, any> | null,
  unifiedModels: [] as any[],
  runtimeContextSize: null as number | null
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    }
  }
})

vi.mock('@app/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'AI_SERVICE_MODE') return mockState.aiServiceMode
        return undefined
      }
    })
  }
}))

vi.mock('../../runtime-services/llama/unified-model-manager', () => ({
  unifiedModelManager: {
    ensureLoaded: vi.fn(),
    getModelById: (id: string) => {
      const cleanId = id.split('@')[0]
      return mockState.unifiedModels.find(m => m.id === id || m.id === cleanId)
    },
    getAllModels: () => mockState.unifiedModels
  }
}))

vi.mock('../../runtime-services/llama/model-capability-detector', () => ({
  modelCapabilityDetector: {
    detectCapabilities: vi.fn(async (cfg: any) => {
      const caps = (cfg?.local?.capabilities || []).map((c: string) => c.toUpperCase())
      return {
        supportsText: true,
        supportsImage: Boolean(cfg?.local?.mmprojPath) || caps.includes('IMAGE'),
        supportsAudio: caps.includes('AUDIO'),
        supportsVideo: caps.includes('VIDEO'),
        maxContextSize: cfg?.local?.contextLength || 4096,
        modelName: cfg?.local?.modelId || 'local',
        provider: 'local'
      }
    }),
    getCachedCapabilities: vi.fn(() => null),
    clearCache: vi.fn(),
    isMultiModalModel: vi.fn((m: any) => Boolean(m?.isMultiModal || m?.mmproj)),
    isMultiModalCloudModel: vi.fn(() => false)
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    getSnapshot: () => mockState.snapshot,
    getDownloadedModelCapabilities: () => mockState.downloadedCaps,
    getCachedEngineModelMeta: () => mockState.engineMeta,
    getRuntimeContextSize: () => mockState.runtimeContextSize
  }
}))

import { ModelCapabilityAdapter } from '../model-capability-adapter'

describe('ModelCapabilityAdapter 本地多模态能力判定（以引擎物理扫描与权威目录为准）', () => {
  let adapter: ModelCapabilityAdapter

  beforeEach(() => {
    adapter = new ModelCapabilityAdapter()
    mockState.aiServiceMode = 'local'
    mockState.snapshot = {
      connected: true,
      model:
        'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf',
      modelName: 'Qwen 3.5 0.8B (轻量识图)',
      activeMmproj: null,
      raw: {
        status: 'ready',
        current_model:
          'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\Qwen3.5-0.8B-UD-Q4_K_XL.gguf',
        active_language_model: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL@modelscope'
      }
    }
    mockState.downloadedCaps = null
    mockState.engineMeta = null
    mockState.runtimeContextSize = null
    // 复现生产事故：SQLite LOCAL_MODEL_CONFIGS 中 Qwen3.5-0.8B 被陈旧云端配置标为 isMultiModal=false 且仅 TEXT
    mockState.unifiedModels = [
      {
        id: 'unsloth/Qwen3.5-0.8B-GGUF:UD-Q4_K_XL',
        name: 'Qwen 3.5 0.8B (轻量识图)',
        source: 'modelscope',
        isMultiModal: false,
        capabilities: ['TEXT'],
        contextLength: 131072,
        parameterSize: '0.8B'
      }
    ]
  })

  it('当引擎 /api/models 物理扫描确认存在 mmprojLocalPath 时，即使 SQLite 配置陈旧仍判为多模态', async () => {
    mockState.downloadedCaps = {
      isMultiModal: true,
      mmprojLocalPath:
        'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\mmproj-F16.gguf'
    }

    expect(adapter.isMultiModalModel()).toBe(true)

    const caps = await adapter.getCapabilities()
    expect(caps.supportsImage).toBe(true)
  })

  it('当引擎快照直接携带 activeMmproj 时，优先判为多模态', async () => {
    mockState.snapshot.activeMmproj =
      'C:\\Users\\lilun\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\unsloth\\Qwen3.5-0.8B-GGUF\\mmproj-F16.gguf'

    expect(adapter.isMultiModalModel()).toBe(true)

    const caps = await adapter.getCapabilities()
    expect(caps.supportsImage).toBe(true)
  })

  it('当物理扫描尚未完成但引擎 /api/models/meta 权威目录标明多模态时，仍正确判为多模态', async () => {
    mockState.engineMeta = {
      id: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL',
      name: 'Qwen 3.5 0.8B (轻量识图)',
      source: 'modelscope',
      isMultiModal: true,
      mmproj: 'F16',
      capabilities: ['TEXT', 'IMAGE']
    }

    expect(adapter.isMultiModalModel()).toBe(true)

    const caps = await adapter.getCapabilities()
    expect(caps.supportsImage).toBe(true)
  })

  it('纯文本模型在引擎与目录均无视觉投影器时，必须保持返回 false（防误判）', async () => {
    mockState.snapshot = {
      connected: true,
      model: 'C:\\models\\OpenBMB\\MiniCPM5-2B-gguf\\MiniCPM5-2B-Q4_K_M.gguf',
      modelName: 'MiniCPM5 2B（高质量•小体积）',
      activeMmproj: null,
      raw: {
        status: 'ready',
        current_model: 'C:\\models\\OpenBMB\\MiniCPM5-2B-gguf\\MiniCPM5-2B-Q4_K_M.gguf',
        active_language_model: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M@modelscope'
      }
    }
    mockState.downloadedCaps = { isMultiModal: false }
    mockState.engineMeta = {
      id: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M',
      name: 'MiniCPM5 2B（高质量•小体积）',
      isMultiModal: false,
      capabilities: ['TEXT']
    }
    mockState.unifiedModels = [
      {
        id: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M',
        name: 'MiniCPM5 2B（高质量•小体积）',
        source: 'modelscope',
        isMultiModal: false,
        capabilities: ['TEXT']
      }
    ]

    expect(adapter.isMultiModalModel()).toBe(false)

    const caps = await adapter.getCapabilities()
    expect(caps.supportsImage).toBe(false)
  })

  it('当物理磁盘扫描明确无 mmproj (isMultiModal=false) 时，短路静态目录与正则返回 false（防缺投影器传图报错）', async () => {
    mockState.downloadedCaps = { isMultiModal: false }
    mockState.engineMeta = {
      id: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL',
      name: 'Qwen 3.5 0.8B (轻量识图)',
      source: 'modelscope',
      isMultiModal: true,
      mmproj: 'F16',
      capabilities: ['TEXT', 'IMAGE']
    }

    expect(adapter.isMultiModalModel()).toBe(false)

    const caps = await adapter.getCapabilities()
    expect(caps.supportsImage).toBe(false)
  })
})

describe('ModelCapabilityAdapter 运行时上下文与输出预算夹紧', () => {
  let adapter: ModelCapabilityAdapter

  beforeEach(() => {
    adapter = new ModelCapabilityAdapter()
    mockState.aiServiceMode = 'local'
    mockState.runtimeContextSize = null
    mockState.snapshot = {
      connected: true,
      model:
        'C:\\Users\\86567\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\OpenBMB\\MiniCPM5-2B-gguf\\MiniCPM5-2B-Q4_K_M.gguf',
      modelName: 'MiniCPM5 2B（高质量•小体积）',
      activeMmproj: null,
      raw: {
        status: 'ready',
        current_model:
          'C:\\Users\\86567\\AppData\\Roaming\\com.firefly.ai-engine\\models\\hub\\models\\OpenBMB\\MiniCPM5-2B-gguf\\MiniCPM5-2B-Q4_K_M.gguf',
        active_language_model: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M@modelscope'
      }
    }
    mockState.downloadedCaps = { isMultiModal: false }
    mockState.engineMeta = null
    mockState.unifiedModels = [
      {
        id: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M',
        name: 'MiniCPM5 2B（高质量•小体积）',
        source: 'modelscope',
        isMultiModal: false,
        capabilities: ['TEXT'],
        contextLength: 32768,
        parameterSize: '2B',
        recommendedConfig: {
          numCtx: 8192,
          numPredict: 2048
        }
      }
    ]
  })

  it('当引擎运行时上下文被压到 2048 时，getActualContextLimit 与 getSafeOutputLimit 均应同步夹紧（2048 / 512）', async () => {
    mockState.runtimeContextSize = 2048

    expect(await adapter.getActualContextLimit()).toBe(2048)
    expect(await adapter.getSafeOutputLimit()).toBe(512)
  })

  it('当引擎运行时上下文为 8192 或未上报时，getSafeOutputLimit 保持推荐值 2048 不误伤', async () => {
    mockState.runtimeContextSize = 8192
    expect(await adapter.getSafeOutputLimit()).toBe(2048)

    mockState.runtimeContextSize = null
    expect(await adapter.getSafeOutputLimit()).toBe(2048)
  })

  it('当模型目录未命中配置走默认 2048 回退时，仍受运行时上下文 25% 夹紧保护', async () => {
    mockState.unifiedModels = []
    mockState.runtimeContextSize = 2048

    expect(await adapter.getSafeOutputLimit()).toBe(512)
  })
})
