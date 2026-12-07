import { describe, it, expect } from 'vitest'
import {
  EngineModelCatalogResolver,
  type CatalogModelEntry
} from '../engine-model-catalog-resolver'

describe('EngineModelCatalogResolver 多语言模型展示名解析', () => {
  const enCatalog: CatalogModelEntry[] = [
    {
      id: 'AtomicChat/MiniCPM5-15B-A2.5B-Uncensored-GGUF:IQ3_XXS',
      name: 'MiniCPM5-15B-A2.5B-IQ3（Uncensored•Strongest•Slim）'
    },
    {
      id: 'AtomicChat/MiniCPM5-15B-A2.5B-Uncensored-GGUF:Q4_K_M',
      name: 'MiniCPM5-15B-A2.5B（Uncensored•Strongest）'
    },
    {
      id: 'zensignGG/MiniCPM5-1B-GGUF:Q4_K_M',
      name: 'MiniCPM5 1B (Good • Uncensored)'
    }
  ]

  it('运行态下应优先使用当前语言 builtinCatalog 名称，避免被引擎固定中文 current_model_name 覆盖', () => {
    const res = EngineModelCatalogResolver.resolveDisplayModelPair(
      {
        status: 'ready',
        current_model:
          'D:\\models\\hub\\models\\AtomicChat--MiniCPM5-15B-A2.5B-Uncensored-GGUF\\MiniCPM5-15B-A2.5B-Uncensored-IQ3_XXS.gguf',
        current_model_name: 'MiniCPM5-15B-A2.5B-IQ3（越狱•最强•瘦身）'
      },
      { builtinCatalog: enCatalog }
    )

    expect(res.modelName).toBe('MiniCPM5-15B-A2.5B-IQ3（Uncensored•Strongest•Slim）')
    expect(res.llm).toBe('MiniCPM5-15B-A2.5B-IQ3（Uncensored•Strongest•Slim）')
    expect(res.modelName).not.toMatch(/[\u4e00-\u9fa5]/)
  })

  it('同仓库多量化文件应按 GGUF 文件名末尾量化标记精准区分，不发生错配', () => {
    const res = EngineModelCatalogResolver.resolveDisplayModelPair(
      {
        status: 'ready',
        current_model:
          'D:\\models\\hub\\models\\AtomicChat--MiniCPM5-15B-A2.5B-Uncensored-GGUF\\MiniCPM5-15B-A2.5B-Uncensored-Q4_K_M.gguf',
        current_model_name: 'MiniCPM5-15B-A2.5B（越狱•最强）'
      },
      { builtinCatalog: enCatalog }
    )

    expect(res.modelName).toBe('MiniCPM5-15B-A2.5B（Uncensored•Strongest）')
  })

  it('未命中内置目录的用户自定义模型仍应保留引擎上报的 current_model_name', () => {
    const res = EngineModelCatalogResolver.resolveDisplayModelPair(
      {
        status: 'ready',
        current_model: 'D:\\custom\\my-private-finetune-v2.gguf',
        current_model_name: 'My Private Finetune v2'
      },
      { builtinCatalog: enCatalog }
    )

    expect(res.modelName).toBe('My Private Finetune v2')
  })

  it('分片 GGUF 文件名与含 Q 数字的模型名应精准提取末尾量化标记，不发生贪婪误吞', () => {
    const sharded = EngineModelCatalogResolver.resolveDisplayModelPair(
      {
        status: 'ready',
        current_model:
          'D:\\models\\hub\\models\\AtomicChat--MiniCPM5-15B-A2.5B-Uncensored-GGUF\\MiniCPM5-15B-A2.5B-UD-IQ3_XXS-00001-of-00002.gguf',
        current_model_name: 'MiniCPM5-15B-A2.5B-IQ3（越狱•最强•瘦身）'
      },
      { builtinCatalog: enCatalog }
    )
    expect(sharded.modelName).toBe('MiniCPM5-15B-A2.5B-IQ3（Uncensored•Strongest•Slim）')

    const qwenCatalog: CatalogModelEntry[] = [
      { id: 'org/Qwen-Q3-30B-A3B-GGUF:Q4_K_M', name: 'Qwen Q3 30B (Q4)' },
      { id: 'org/Qwen-Q3-30B-A3B-GGUF:BF16', name: 'Qwen Q3 30B (BF16)' }
    ]
    const bf16 = EngineModelCatalogResolver.resolveDisplayModelPair(
      {
        status: 'ready',
        current_model: 'D:\\models\\org--Qwen-Q3-30B-A3B-GGUF\\Qwen-Q3-30B-A3B-BF16.gguf',
        current_model_name: 'Qwen Q3 中文名'
      },
      { builtinCatalog: qwenCatalog }
    )
    expect(bf16.modelName).toBe('Qwen Q3 30B (BF16)')
  })

  it('无目录兜底时不应返回硬编码中文后缀', () => {
    const fallback = EngineModelCatalogResolver.resolveFriendlyModelName(
      'D:\\models\\MiniCPM5-1B-Q4_K_M.gguf'
    )
    expect(fallback).toBe('MiniCPM5 1B')
    expect(fallback).not.toMatch(/[\u4e00-\u9fa5]/)
  })
})
