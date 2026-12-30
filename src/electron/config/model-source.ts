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
  lastUpdated: '2026-12-31',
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
      description: t('体积极小又很聪明，看图、看文档、识别截图和表格都很准，老电脑也能轻松跑。'),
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
      description: t('最小巧的看图模型，下载快、不占空间，老电脑也能秒开，经典款。'),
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
      description: t('最小巧的看图模型，下载快、不占空间，老电脑也能秒开，经典款。'),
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
      description: t('看懂文字能力极强且百无禁忌，瘦身版更省显存，但聪明程度比标准版略低一点。'),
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
      description: t('文字理解与分类能力顶尖，百无禁忌不挑内容，唯一缺点不能看图。'),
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
      description: t('文字理解与分类能力顶尖，起名和归纳又快又准，唯一缺点不能看图。'),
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
      description: t('显存不够又想把文件分得准，选我就对了！百无禁忌不挑内容，唯一缺点不能看图。'),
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
      // 镜像源: ModelScope seaeye/LFM3-1.7B-GGUF（脱敏镜像，源自 AtomicChat/LFM3-1.7B-Uncensored-GGUF）
      id: 'seaeye/LFM3-1.7B-GGUF:AD-Q4_K_M',
      name: `LFM3 1.7B（${t('越狱')}•${t('轻量')}）`,
      company: 'AtomicChat',
      parameterSize: '1.7B',
      intelligenceLevel: 2,
      modelSize: '1.05GB',
      totalSize: '1.05GB',
      recommended: true,
      description: t('显存不够又想把文件分得准，选我就对了！百无禁忌不挑内容，唯一缺点不能看图。'),
      source: 'modelscope',
      quantization: 'AD-Q4_K_M',
      isMultiModal: false,
      contextLength: 131072,
      capabilities: ['TEXT'],
      performance: {
        speed: 'very_fast',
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
      description: t('全场最小、速度飞快，随便什么电脑都能秒运行，适合做最简单的文字描述。'),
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
      description: t('全场最小、速度飞快，随便什么电脑都能秒运行，适合做最简单的文字描述。'),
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
      description: t('体积小、速度快，看图读文字都很强，而且百无禁忌，什么图片都能帮你整理。'),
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
      description: t('体积小、速度快，看图读文字都很强，而且百无禁忌，什么图片都能帮你整理。'),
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
      description: t('显存不够又想把文件分得准，选我就对了！中文理解尤其出色，唯一缺点不能看图。'),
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
      description: t('显存不够又想把文件分得准，选我就对了！中文好且百无禁忌，唯一缺点不能看图。'),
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
      description: t('不到 1G 超小身材，速度飞快且百无禁忌，适合老电脑做简单的文本描述。'),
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
      description: t('不到 1G 超小身材，会先动脑再回答，百无禁忌，唯一缺点不能看图。'),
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
      description: t('谷歌出品的全能选手，文字、图片、录音都能看懂听懂，英文资料效果尤其好。'),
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
      // 同目录最小投影文件 mmproj-model-f16.gguf (1,110,117,984 B)
      // totalSize = 主模型 Q4_K_M (672,003,616 B) + 投影 (1,110,117,984 B) = 1,782,121,600 B ≈ 1.66GB
      // DSpark 草稿模型 dspark-MiniCPM-V-4_7-1B-Q4_K_M.gguf (133,276,416 B ≈ 127MB) 位于跨仓库 openbmb/MiniCPM-V-4.7-1B-DSpark-gguf，需单独下载故未计入 totalSize
      id: 'Abiray/MiniCPM-V-4.7-1B-abliterated-heretic-GGUF:Q4_K_M',
      dspark: 'openbmb/MiniCPM-V-4.7-1B-DSpark-gguf',
      mmproj: 'f16',
      modelSize: '641MB',
      mmprojSize: '1.03GB',
      dsparkSize: '127MB',
      name: `MiniCPM-V 4.7 1B（${t('识图小钢炮')}•${t('越狱')}）`,
      company: 'Abiray',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '1.66GB',
      recommended: true,
      description: t('小身材看图高手，识别图中文字很准，而且百无禁忌，还能搭配提速包变得更快。'),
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
      // 镜像源: ModelScope seaeye/MiniCPM-V-4.7-1B-GGUF（脱敏镜像，源自 Abiray/MiniCPM-V-4.7-1B-abliterated-heretic-GGUF + openbmb/MiniCPM-V-4.7-1B-DSpark-gguf）
      // 同目录最小投影文件 mmproj-model-f16.gguf (1,110,117,984 B)
      // totalSize = 主模型 Q4_K_M (672,003,616 B) + 投影 (1,110,117,984 B) = 1,782,121,600 B ≈ 1.66GB
      id: 'seaeye/MiniCPM-V-4.7-1B-GGUF:Q4_K_M',
      dspark: 'DSpark-Q4_K_M',
      mmproj: 'f16',
      modelSize: '641MB',
      mmprojSize: '1.03GB',
      dsparkSize: '127MB',
      name: `MiniCPM-V 4.7 1B（${t('识图小钢炮')}•${t('越狱')}）`,
      company: 'Abiray',
      parameterSize: '1B',
      intelligenceLevel: 2,
      totalSize: '1.66GB',
      recommended: true,
      description: t('小身材看图高手，识别图中文字很准，而且百无禁忌，还能搭配提速包变得更快。'),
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
      description: t('谷歌出品的全能选手，文字、图片、录音都能看懂听懂，英文资料效果尤其好。'),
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
      id: 'mudler/gemma-4-26B-A4B-it-APEX-GGUF:I-Nano',
      name: `Gemma 4 26B-it（${t('全能')}•${t('瘦身')}）`,
      company: 'Mudler',
      parameterSize: '26B',
      intelligenceLevel: 4,
      modelSize: '8.82GB',
      mmproj: 'F16',
      mmprojSize: '1.11GB',
      totalSize: '9.94GB',
      recommended: true,
      description: t(
        '谷歌旗舰全能瘦身版，文字、图片、录音都能处理，比标准版更省显存，英文资料效果尤其好。'
      ),
      source: 'modelscope',
      quantization: 'I-Nano',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('省显存'), t('多模态'), t('音频'), t('大参数'), t('英文更佳')],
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
      description: t('省显存的全能小钢炮，文字、图片、录音都能处理，速度飞快，英文资料更好用。'),
      source: 'modelscope',
      quantization: 'UD-Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('多模态'), t('音频'), t('省显存'), t('极小显存'), t('英文更佳')],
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
      description: t('文字、图片、录音样样都行，还自带加速提效，速度和省心程度都是目前首选。'),
      source: 'huggingface',
      quantization: 'UD-Q4_K_XL',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE', 'AUDIO'],
      performance: {
        speed: 'extreme',
        quality: 'medium'
      },
      tags: [t('多模态'), t('音频'), t('省显存'), t('极小显存'), t('英文更佳')],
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
      description: t('中国开源小模型断档第一名，支持文本与图像分析，需要较大显存。'),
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
      description: t('顶配看图写字高手，效果几乎无损且百无禁忌，唯一要求是显卡内存要大。'),
      source: 'huggingface',
      quantization: 'Q4_K_P',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'slow',
        quality: 'very_high'
      },
      tags: [t('越狱'), 'NSFW', t('多模态'), t('大参数'), t('高速')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },
    {
      id: 'ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M',
      name: `Ornith 1.5 9B（${t('强悍')}•${t('慢')}）`,
      company: 'ornith-ai',
      parameterSize: '9B',
      intelligenceLevel: 4,
      modelSize: '5.38GB',
      mmproj: 'BF16',
      mmprojSize: '879MB',
      totalSize: '6.24GB',
      recommended: true,
      description: t('Ornith 1.5 能给你超级满意的智能文件名，唯一缺点，比较慢。'),
      source: 'huggingface',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('多模态'), t('识图')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 4096
      }
    },
    {
      id: 'ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M',
      name: `Ornith 1.5 9B（${t('强悍')}•${t('慢')}）`,
      company: 'ornith-ai',
      parameterSize: '9B',
      intelligenceLevel: 3,
      modelSize: '5.38GB',
      mmproj: 'BF16',
      mmprojSize: '879MB',
      totalSize: '6.24GB',
      recommended: true,
      description: t('Ornith 1.5 能给你超级满意的智能文件名，唯一缺点，比较慢。'),
      source: 'modelscope',
      quantization: 'Q4_K_M',
      isMultiModal: true,
      contextLength: 131072,
      capabilities: ['TEXT', 'IMAGE'],
      performance: {
        speed: 'medium',
        quality: 'very_high'
      },
      tags: [t('多模态'), t('识图')],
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
      description: t(
        '专为精准搜文件和自动归类打造，找相似内容和打标签又准又稳（不用于聊天起名）。'
      ),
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
      tags: [t('搜索'), t('高精度'), t('自动归类')],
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
      description: t(
        '专为精准搜文件和自动归类打造，找相似内容和打标签又准又稳（不用于聊天起名）。'
      ),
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
      tags: [t('搜索'), t('高精度'), t('自动归类')],
      recommendedConfig: {
        numCtx: 8192,
        numPredict: 512
      }
    }
  ]
})
