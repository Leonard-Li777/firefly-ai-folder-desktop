// ============================================================
// 源配置数据 - 自动生成
// 源文件: model_zh-CN.json
// 所有用户可见文本均已包裹 t()，由 voerkai18n 提取与翻译
// 请勿手动修改此文件，修改请编辑 JSON 源文件后重新生成
// ============================================================

import { t } from '@app/languages'

export const MODEL_CONFIG_SOURCE = () => ({
  version: '2.0.0',
  language: 'zh',
  lastUpdated: '2026-09-26',
  models: [
    {
      id: 'LiquidAI/LFM3-VL-2B-GGUF:Q4_K_M',
      name: `LFM3-VL-2B (${t('轻量识图')})`,
      company: 'LiquidAI',
      parameterSize: '2B',
      intelligenceLevel: 2,
      modelSize: '1.02GB',
      mmproj: 'Q8_0',
      mmprojSize: '194MB',
      totalSize: '1.21GB',
      recommended: true,
      description: t(
        'LFM3-VL-2B 端侧轻量多模态模型（总计 1.21GB），支持文本、图像与视频理解及逐步思考推理，擅长文档 OCR、图表与界面识别，128K 上下文。'
      ),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'very_fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('多模态'), t('识图'), 'OCR', t('思考'), t('中文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL',
      name: `Qwen 3.5 0.8B (${t('轻量识图')})`,
      company: 'unsloth',
      parameterSize: '0.8B',
      intelligenceLevel: 1,
      modelSize: '533MB',
      mmproj: 'F16',
      mmprojSize: '195MB',
      totalSize: '728MB',
      recommended: true,
      description: t('Qwen3.5-0.8B 最小识图模型，经典款。'),
      source: 'huggingface',
      quantization: 'Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('支持CPU运行'), t('极速'), t('多模态')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'unsloth/Qwen3.5-0.8B-GGUF:Q4_K_XL',
      name: `Qwen 3.5 0.8B (${t('轻量识图')})`,
      company: 'unsloth',
      parameterSize: '0.8B',
      intelligenceLevel: 1,
      modelSize: '533MB',
      mmproj: 'F16',
      mmprojSize: '195MB',
      totalSize: '728MB',
      recommended: true,
      description: t('Qwen3.5-0.8B 最小识图模型，经典款。'),
      source: 'modelscope',
      quantization: 'Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('支持CPU运行'), t('极速'), t('多模态')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'AtomicChat/MiniCPM5-15B-A2.5B-Uncensored-GGUF:IQ3_XXS',
      name: `MiniCPM5-15B-A2.5B-IQ3（${t('越狱')}•${t('最强')}•${t('瘦身')}）`,
      company: 'AtomicChat',
      parameterSize: '15B',
      intelligenceLevel: 3,
      modelSize: '5.47GB',
      totalSize: '5.47GB',
      recommended: true,
      description: t('MiniCPM5-15B-A2.5B 最强文本模型,Q3量化弱化版。'),
      source: 'huggingface',
      quantization: 'IQ3_XXS',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'AtomicChat/MiniCPM5-15B-A2.5B-Uncensored-GGUF:Q4_K_M',
      name: `MiniCPM5-15B-A2.5B（${t('越狱')}•${t('最强')}）`,
      company: 'AtomicChat',
      parameterSize: '15B',
      intelligenceLevel: 4,
      modelSize: '8.66GB',
      totalSize: '8.66GB',
      recommended: true,
      description: t('MiniCPM5-15B-A2.5B 越狱，最强文本模型。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'OpenBMB/MiniCPM5-15B-A2.5B-GGUF:Q4_K_M',
      name: `MiniCPM5-15B-A2.5B（${t('最强')}）`,
      company: 'OpenBMB',
      parameterSize: '15B',
      intelligenceLevel: 4,
      modelSize: '8.49GB',
      totalSize: '8.49GB',
      recommended: true,
      description: t('MiniCPM5-15B-A2.5B 最强文本模型。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'Vortecks/LFM3-1.7B-Heretic-Abliterated-GGUF:Q4_K_M',
      name: `LFM3 1.7B（${t('去限制')}•${t('轻量')}）`,
      company: 'Vortecks',
      parameterSize: '1.7B',
      intelligenceLevel: 2,
      modelSize: '1.02GB',
      totalSize: '1.02GB',
      recommended: true,
      description: t('显存不足，又想正确分类文件，必须选我，去限制版本（Abliterated）。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本'), t('轻量'), t('支持CPU运行')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'alexwkleung/LFM3-1.7B-Ablated-GGUF:Q4_K_M',
      name: `LFM3 1.7B（${t('越狱')}•${t('轻量')}）`,
      company: 'alexwkleung',
      parameterSize: '1.7B',
      intelligenceLevel: 2,
      modelSize: '1.02GB',
      totalSize: '1.02GB',
      recommended: true,
      description: t('显存不足，又想正确分类文件，必须选我，唯一缺点仅支持文本。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本'), t('轻量'), t('支持CPU运行')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'MNN/MNN-Pocket-0.3B-GGUF:Q4_1',
      name: `MNN-Pocket 0.3B（${t('极速')}•${t('轻量')}）`,
      company: 'MNN',
      parameterSize: '0.3B',
      intelligenceLevel: 1,
      modelSize: '183MB',
      totalSize: '183MB',
      recommended: true,
      description: t('MNN-Pocket 0.3B 超轻量模型，极低内存与显存占用，支持快速文本理解与生成。'),
      source: 'modelscope',
      quantization: 'Q4_1',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('轻量'), t('支持CPU运行'), t('极速'), t('仅文本')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'taobao-mnn/MNN-Pocket-0.3B-GGUF:Q4_1',
      name: `MNN-Pocket 0.3B（${t('极速')}•${t('轻量')}）`,
      company: 'MNN',
      parameterSize: '0.3B',
      intelligenceLevel: 1,
      modelSize: '183MB',
      totalSize: '183MB',
      recommended: true,
      description: t('MNN-Pocket 0.3B 超轻量模型，极低内存与显存占用，支持快速文本理解与生成。'),
      source: 'huggingface',
      quantization: 'Q4_1',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('轻量'), t('支持CPU运行'), t('极速'), t('仅文本')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'saidutta69/LFM3-VL-2B-heretic:Q4_K_M',
      name: `LFM3-VL 2B Heretic（${t('越狱识图')}）`,
      company: 'saidutta69',
      parameterSize: '2B',
      intelligenceLevel: 3,
      modelSize: '1.02GB',
      mmproj: 'mmproj-F16.gguf',
      mmprojSize: '361MB',
      totalSize: '1.38GB',
      recommended: true,
      description: t('LFM3-VL 2B 越狱微调多模态模型，体积轻量，支持视觉与文本深度理解。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'very_fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('多模态'), t('越狱'), t('高性价比')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      // 镜像源: ModelScope seaeye/LFM3-VL-2B-GGUF（脱敏镜像，文件清单与大小同 HuggingFace 源）
      id: 'seaeye/LFM3-VL-2B-GGUF:Q4_K_M',
      name: `LFM3-VL 2B Heretic（${t('越狱识图')}）`,
      company: 'saidutta69',
      parameterSize: '2B',
      intelligenceLevel: 3,
      modelSize: '1.02GB',
      mmproj: 'F16',
      mmprojSize: '361MB',
      totalSize: '1.38GB',
      recommended: true,
      description: t('LFM3-VL 2B 越狱微调多模态模型，体积轻量，支持视觉与文本深度理解。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'very_fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('多模态'), t('越狱'), t('高性价比')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'OpenBMB/MiniCPM5-2B-gguf:Q4_K_M',
      // dspark: 'OpenBMB/MiniCPM5-2B-DSpark-GGUF',
      name: `MiniCPM5 2B（${t('高质量')}•${t('小体积')}）`,
      company: 'OpenBMB',
      parameterSize: '2B',
      intelligenceLevel: 3,
      totalSize: '1.45GB',
      recommended: true,
      description: t('显存不足，又想正确分类文件，必须选我，唯一缺点仅支持文本。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'very_fast',
        quality: 'high'
      },
      tags: [t('轻量'), t('支持CPU运行'), t('仅文本'), t('中文更佳'), 'DSpark'],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'Abiray/MiniCPM5-2B-heretic-abliterated-GGUF:Q4_K_M',
      // dspark: 'openbmb/MiniCPM5-2B-DSpark-GGUF',
      name: `MiniCPM5 2B（${t('高质量')}•${t('越狱')}）`,
      company: 'Abiray',
      parameterSize: '2B',
      intelligenceLevel: 3,
      totalSize: '1.45GB',
      recommended: true,
      description: t('显存不足，又想正确分类文件，必须选我，去限制版本（Abliterated）。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'very_fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本'), t('中文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      // 仓库内无 mmproj 投影文件，故 totalSize 即单文件 688,066,944 B ≈ 656MB
      id: 'mradermacher/MiniCPM5-1B-Uncensored-GGUF:Q4_K_M',
      name: `MiniCPM5 1B（${t('较好')}•${t('越狱')}）`,
      company: 'mradermacher',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '656MB',
      recommended: true,
      description: t('MiniCPM5 1B 去审查越狱版本，体积极小，仅支持文本分析。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [
        t('去限制'),
        t('越狱'),
        'NSFW',
        t('仅文本'),
        t('轻量'),
        t('支持CPU运行'),
        t('中文更佳')
      ],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      // 镜像源: ModelScope seaeye/MiniCPM5-1B-Flawless-Peymandc-i1-GGUF（脱敏镜像，源自 mradermacher/MiniCPM5-1B-Uncensored-Flawless-Peymandc-i1-GGUF）
      // 仓库内无 mmproj 投影文件，单文件 MiniCPM5-1B-Flawless-Peymandc.i1-Q4_K_M.gguf ≈ 656MB
      id: 'seaeye/MiniCPM5-1B-Flawless-Peymandc-i1-GGUF:Q4_K_M',
      name: `MiniCPM5 1B（${t('较好')}•${t('越狱')}）`,
      company: 'mradermacher',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '656MB',
      recommended: true,
      description: t('MiniCPM5 1B 越狱思考版本，仅支持文本分析。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('仅文本'), t('轻量'), t('支持CPU运行')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'unsloth/gemma-4-E4B-it-GGUF:Q4_K_S',
      name: `Gemma 4 E4B-it（${t('支持音频')}）`,
      company: 'Unsloth',
      parameterSize: '4B',
      intelligenceLevel: 3,
      modelSize: '4.51GB',
      mmproj: 'F16',
      mmprojSize: '944MB',
      totalSize: '5.43GB',
      recommended: true,
      description: t('谷歌的原版量化版本，支持文本、图像和音频分析。'),
      source: 'huggingface',
      quantization: 'Q4_K_S',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('多模态'), t('快速'), t('音频'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 3072
      }
    },
    {
      // 同目录最小投影文件 mmproj-MiniCPM-V-4.7-1B-CRACK-f16-4x.gguf (899,679,360 B)
      // totalSize = 主模型 Q4_K_M (727,459,936 B) + 投影 (899,679,360 B) = 1,627,139,296 B ≈ 1.52GB
      // DSpark 草稿模型 MiniCPM-V-4.7-1B-CRACK-DSpark-BF16.gguf (438,065,792 B ≈ 0.41GB) 与主模型同仓库，需单独下载故未计入 totalSize
      id: 'dealignai/MiniCPM-V-4.7-1B-CRACK-GGUF:Q4_K_M',
      dspark: 'DSpark-BF16',
      mmproj: 'f16',
      modelSize: '694MB',
      mmprojSize: '858MB',
      dsparkSize: '418MB',
      name: `MiniCPM-V 4.7 1B（${t('识图小钢炮')}•${t('越狱')}）`,
      company: 'dealignai',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '1.52GB',
      recommended: true,
      description: t(
        'MiniCPM-V 4.7 1B 多模态识图去审查版本，支持文本与图像分析，可下载 DSpark 草稿模型加速推理。'
      ),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 262144,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('多模态'), 'OCR', 'DSpark', t('中文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      // 镜像源: ModelScope dealignai/MiniCPM-V-4.7-1B-CRACK-GGUF（文件清单与大小同 HuggingFace 源）
      // 同目录最小投影文件 mmproj-MiniCPM-V-4.7-1B-CRACK-f16-4x.gguf (899,679,360 B)
      // totalSize = 主模型 Q4_K_M (727,459,936 B) + 投影 (899,679,360 B) = 1,627,139,296 B ≈ 1.52GB
      id: 'dealignai/MiniCPM-V-4.7-1B-CRACK-GGUF:Q4_K_M',
      dspark: 'DSpark-BF16',
      mmproj: 'f16',
      modelSize: '694MB',
      mmprojSize: '858MB',
      dsparkSize: '418MB',
      name: `MiniCPM-V 4.7 1B（${t('识图小钢炮')}•${t('越狱')}）`,
      company: 'dealignai',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '1.52GB',
      recommended: true,
      description: t(
        'MiniCPM-V 4.7 1B 多模态识图去审查版本，支持文本与图像分析，可下载 DSpark 草稿模型加速推理。'
      ),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 262144,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('去限制'), t('越狱'), 'NSFW', t('多模态'), 'OCR', 'DSpark', t('中文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 2048
      }
    },
    {
      id: 'unsloth/gemma-4-E4B-it-GGUF:UD-Q4_K_XL',
      name: `Gemma 4 E4B-it（${t('支持音频')}）`,
      company: 'Unsloth',
      parameterSize: '4B',
      intelligenceLevel: 3,
      modelSize: '4.77GB',
      mmproj: 'F16',
      mmprojSize: '944MB',
      totalSize: '5.70GB',
      recommended: false,
      description: t('谷歌的原版量化版本，支持文本、图像和音频分析。'),
      source: 'modelscope',
      quantization: 'UD-Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'fast',
        quality: 'high'
      },
      tags: [t('多模态'), t('快速'), t('音频'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 3072
      }
    },
    {
      id: 'mudler/gemma-4-26B-A4B-it-heretic-APEX-GGUF',
      name: `Gemma 4 26B-it（${t('全能')}）`,
      company: 'Mudler',
      parameterSize: '26B',
      intelligenceLevel: 4,
      modelSize: '12.09GB',
      mmproj: 'mmproj',
      mmprojSize: '1.11GB',
      totalSize: '13.20GB',
      recommended: true,
      description: t('APEX 特化去审查版，优化的 I-Mini 量化。'),
      source: 'modelscope',
      quantization: 'I-Mini',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('越狱'), 'NSFW', t('越狱'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 3072
      }
    },
    {
      id: 'unsloth/gemma-4-E2B-it-qat-GGUF:UD-Q4_K_XL',
      name: `Gemma 4 E2B-it QAT（${t('全能-主力')}）`,
      company: 'unsloth',
      parameterSize: '2B',
      intelligenceLevel: 2,
      modelSize: '2.44GB',
      mmproj: 'F16',
      mmprojSize: '940MB',
      totalSize: '3.36GB',
      recommended: false,
      description: t('统一多模态QAT量化版，MoE架构极致省显存，支持文本、图像和音频分析。'),
      source: 'modelscope',
      quantization: 'UD-Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('多模态'), t('音频'), t('QAT量化'), 'MoE', t('极小显存'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 16384,
        numPredict: 3072
      }
    },
    {
      id: 'unsloth/gemma-4-E2B-it-qat-MTP-GGUF:UD-Q4_K_XL',
      draftId: 'NicklausCairns/gemma-4-E2B-it-qat-assistant-MTP-Q8_0',
      downloadId: 'unsloth/gemma-4-E2B-it-qat-GGUF:UD-Q4_K_XL',
      modelSize: '2.44GB',
      mmproj: 'F16',
      mmprojSize: '940MB',
      draftSize: '100MB',
      name: `Gemma 4 E2B-it QAT MTP（${t('全能-高速')}）`,
      company: 'unsloth',
      parameterSize: '2B',
      intelligenceLevel: 2,
      totalSize: '3.36GB',
      recommended: false,
      description: t('全能力，外加MTP技术提速，目前为止不二之选的模型。'),
      source: 'huggingface',
      quantization: 'UD-Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('多模态'), t('音频'), t('QAT量化'), 'MoE', t('极小显存'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 16384,
        numPredict: 3072
      }
    },
    {
      id: 'unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M',
      name: `Qwen 3.8 27B（${t('最强')}）`,
      company: 'unsloth',
      parameterSize: '27B',
      intelligenceLevel: 4,
      modelSize: '15.33GB',
      mmproj: 'F16',
      mmprojSize: '885MB',
      totalSize: '16.2GB',
      recommended: true,
      description: t(
        'unsloth 官方 UD 动态量化版本，质量损耗极低，支持文本与图像分析，需要较大显存。'
      ),
      source: 'modelscope',
      quantization: 'UD-Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'slow',
        quality: 'very_high'
      },
      tags: [t('多模态'), t('大参数'), t('高精度'), t('最强')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },
    {
      id: 'HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF:Q4_K_P',
      name: `Qwen 3.8 27B（${t('越狱')}）`,
      company: 'HauhauCS',
      parameterSize: '27B',
      intelligenceLevel: 4,
      modelSize: '16.69GB',
      mmproj: 'BF16',
      mmprojSize: '888MB',
      totalSize: '17.56GB',
      recommended: true,
      description: t(
        'Qwen3.8-27B 激进去审查版本，P 系重量化在关键张量保留更高精度，越狱且支持图像分析。'
      ),
      source: 'huggingface',
      quantization: 'Q4_K_P',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'slow',
        quality: 'very_high'
      },
      tags: [t('越狱'), t('越狱'), 'NSFW', t('多模态'), t('大参数'), 'MTP'],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },
    {
      id: 'ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M',
      name: `Ornith 1.5 9B（${t('擅长英文')}）`,
      company: 'ornith-ai',
      parameterSize: '9B',
      intelligenceLevel: 3,
      modelSize: '5.38GB',
      mmproj: 'BF16',
      mmprojSize: '879MB',
      totalSize: '6.24GB',
      recommended: true,
      description: t('Ornith 1.5 多模态模型，支持文本与图像分析。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('多模态'), t('识图'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },
    {
      id: 'ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M',
      name: `Ornith 1.5 9B（${t('擅长英文')}）`,
      company: 'ornith-ai',
      parameterSize: '9B',
      intelligenceLevel: 3,
      modelSize: '5.38GB',
      mmproj: 'BF16',
      mmprojSize: '879MB',
      totalSize: '6.24GB',
      recommended: true,
      description: t('Ornith 1.5 多模态模型，支持文本与图像分析。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('多模态'), t('识图'), t('英文更佳')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },

    {
      // 仓库: https://huggingface.co/Qwen/Qwen3-Embedding-8B-GGUF/blob/main/Qwen3-Embedding-8B-Q6_K.gguf
      // 文件大小: 6,214,476,096 B ≈ 5.79GB
      id: 'Qwen/Qwen3-Embedding-8B-GGUF:Q6_K',
      name: `Qwen3-Embedding 8B (${t('高精度嵌入')})`,
      company: 'Qwen',
      parameterSize: '8B',
      intelligenceLevel: 3,
      totalSize: '5.79GB',
      recommended: false,
      description: t('Qwen3 8B 文本嵌入模型，4096 维稠密特征，支持高精度文本与标签语义匹配。'),
      source: 'huggingface',
      quantization: 'Q6_K',
      isEmbedding: true,
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('嵌入'), t('高精度'), t('文本嵌入'), t('4096维')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 512
      }
    },
    {
      // 镜像源: ModelScope Qwen/Qwen3-Embedding-8B-GGUF
      // 文件大小: 6,214,476,096 B ≈ 5.79GB
      id: 'Qwen/Qwen3-Embedding-8B-GGUF:Q6_K',
      name: `Qwen3-Embedding 8B (${t('高精度嵌入')})`,
      company: 'Qwen',
      parameterSize: '8B',
      intelligenceLevel: 3,
      totalSize: '5.79GB',
      recommended: false,
      description: t('Qwen3 8B 文本嵌入模型，4096 维稠密特征，支持高精度文本与标签语义匹配。'),
      source: 'modelscope',
      quantization: 'Q6_K',
      isEmbedding: true,
      isMultiModal: false,
      contextLength: 32768,
      capabilities: ['TEXT'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('嵌入'), t('高精度'), t('文本嵌入'), t('4096维')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 512
      }
    }
  ]
})
