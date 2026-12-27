import { BUILTIN_MODULE_CATALOG_META, buildResourceSpecFromCatalog } from '@firefly/shared'
import type { CatalogModuleEntry } from './types'

/**
 * 本地离线内置插件目录种子 (IN-04 纯离线兜底 SSOT)
 * 所有模块资源规格、字节数与 `_shared` 相对路径严格派生自 `@firefly/shared` 单一事实源。
 *
 * 国际化契约：
 * - 面向用户的多语言展示文案（name / description / tabTitle）由渲染层
 *   `plugin-center-store.support.ts` 通过构建期静态 `t('...')` 统一提供；
 * - 本种子仅保留中立英文标识与空描述占位，严禁硬编码中文透传至 UI。
 */
export const DEFAULT_CATALOG_SEEDS: CatalogModuleEntry[] = [
  // 1. 检索式引擎：经典轻量极速档 (二选一必选)
  {
    id: BUILTIN_MODULE_CATALOG_META.engine_classic_light.id,
    name: 'Classic Light Semantic Search',
    description: '',
    icon: 'Feather',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.engine_classic_light.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.engine_classic_light.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.engine_classic_light.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.engine_classic_light.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.engine_classic_light.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.engine_classic_light.backendType,
    author_code: 'official',
    total_bytes: BUILTIN_MODULE_CATALOG_META.engine_classic_light.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'workspace',
        tabTitle: 'Basic AI Engine',
        componentId: 'basic_ai_engine',
        priority: 10
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.engine_classic_light.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  // 2. 检索式引擎：统一全模态档 (二选一必选)
  {
    id: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.id,
    name: 'High-Precision Omni Semantic Search',
    description: '',
    icon: 'Layers',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.backendType,
    author_code: 'official',
    total_bytes: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'workspace',
        tabTitle: 'Basic AI Engine',
        componentId: 'basic_ai_engine',
        priority: 10
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.engine_gemma_unified.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  // 3. 生成式引擎：轻量 CPU 引擎 (Pocket CPU)
  {
    id: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].id,
    name: 'Lightweight CPU Engine',
    description: '',
    icon: 'Cpu',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].version,
    catalog_version: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].category,
    capability_slot: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].backendType,
    author_code: 'official',
    availability: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].availability,
    total_bytes: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'global',
        tabTitle: 'Generative Engine',
        componentId: 'ai_engine_config',
        priority: 15
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META['pocket-cpu-int8-onnx'].resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  // 4. 感知分析模型：敏感内容与安全识别
  {
    id: BUILTIN_MODULE_CATALOG_META.perception_nsfw.id,
    name: 'Sensitive Content Safety Detection',
    description: '',
    icon: 'ShieldAlert',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.perception_nsfw.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.perception_nsfw.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.perception_nsfw.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.perception_nsfw.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.perception_nsfw.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.perception_nsfw.backendType,
    author_code: 'official',
    total_bytes: BUILTIN_MODULE_CATALOG_META.perception_nsfw.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'workspace',
        tabTitle: 'Content Extraction',
        componentId: 'content_extraction',
        priority: 20
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.perception_nsfw.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  // 5. 语音识别与字幕提取 ASR (SenseVoice, 纯模型，转码复用系统内置 FFmpeg，运行时锁定域 A sherpa)
  {
    id: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.id,
    name: 'Speech Recognition & Subtitle Extraction',
    description: '',
    icon: 'Mic',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.backendType,
    author_code: 'official',
    total_bytes: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'workspace',
        tabTitle: 'Content Extraction',
        componentId: 'content_extraction',
        priority: 25
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.asr_sensevoice_onnx.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  // 6. 离线语音合成 TTS (Moss-TTS 与 M5-TTS)
  {
    id: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.id,
    name: 'Personalized Voice Cloning & TTS',
    // moss-tts 插件暂以 draft 状态发布：插件中心（scope=market，非开发者模式）不展示
    availability: 'draft',
    description: '',
    icon: 'Volume2',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.backendType,
    author_code: 'official',
    total_bytes: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'global',
        tabTitle: 'Voice Cloning',
        componentId: 'tts',
        priority: 30
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.tts_moss_onnx.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.id,
    name: 'Fast Voice Synthesis & TTS',
    description: '',
    icon: 'Zap',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.backendType,
    author_code: 'official',
    author_name: null,
    availability: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.availability,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.totalBytes,
    install_state: 'not_installed',
    contributes: {
      settings: {
        scope: 'global',
        tabTitle: 'Fast TTS',
        componentId: 'tts',
        priority: 30
      }
    },
    resources: BUILTIN_MODULE_CATALOG_META.tts_m5_onnx.resourceIds.map(buildResourceSpecFromCatalog)
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.diffusion_studio.id,
    name: 'Local Diffusion Studio',
    description: '',
    icon: 'Sparkles',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.diffusion_studio.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.diffusion_studio.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.diffusion_studio.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.diffusion_studio.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.diffusion_studio.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.diffusion_studio.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.diffusion_studio.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.id,
    name: 'Archive VFS Deep Parser',
    description: '',
    icon: 'Archive',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.archive_vfs_parser.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].id,
    name: 'Pro Design Asset Pack',
    description: '',
    icon: 'Palette',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].version,
    catalog_version: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].category,
    capability_slot: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META['pack-pro-design'].totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.id,
    name: 'Face Recognition & People Clustering',
    description: '',
    icon: 'ScanFace',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.face_recognition_tool.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.object_detection_pro.id,
    name: 'Object Detection Pro',
    description: '',
    icon: 'ScanSearch',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.object_detection_pro.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.object_detection_pro.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.object_detection_pro.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.object_detection_pro.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.object_detection_pro.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.object_detection_pro.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.object_detection_pro.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.id,
    name: 'Password Vault & Local Decryption',
    description: '',
    icon: 'KeyRound',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.password_vault_cracker.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.image_video_enhance.id,
    name: 'Image & Video Super-Resolution',
    description: '',
    icon: 'Wand2',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.image_video_enhance.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.image_video_enhance.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.image_video_enhance.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.image_video_enhance.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.image_video_enhance.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.image_video_enhance.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.image_video_enhance.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.id,
    name: 'Image & Video Deobfuscation',
    description: '',
    icon: 'Eraser',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.image_video_deobfuscate.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.id,
    name: 'Image & Video Watermark Removal',
    description: '',
    icon: 'Stamp',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.image_video_dewatermark.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.id,
    name: 'AI Universal Translation',
    description: '',
    icon: 'Languages',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.backendType,
    author_code: 'official',
    author_name: null,
    availability: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.availability,
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.video_ai_bilingual_subtitle.totalBytes,
    install_state: 'not_installed'
  },
  {
    id: BUILTIN_MODULE_CATALOG_META.file_ai_cover.id,
    name: 'AI Document Cover Generator',
    description: '',
    icon: 'FileImage',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.file_ai_cover.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.file_ai_cover.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.file_ai_cover.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.file_ai_cover.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.file_ai_cover.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.file_ai_cover.backendType,
    author_code: 'official',
    author_name: null,
    availability: 'coming_soon',
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.file_ai_cover.totalBytes,
    install_state: 'not_installed'
  },
  // Phase 1 Track A: 内置 CPU ONNX 决策模型插件 (IN-04 种子 SSOT)
  {
    id: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.id,
    name: 'Local Decision Model (CPU ONNX)',
    description: '',
    icon: 'Scale',
    kind: 'builtin-module',
    version: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.version,
    catalog_version: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.catalogVersion,
    category: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.category,
    capability_slot: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.capabilitySlot,
    slot_policy: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.slotPolicy,
    backend_type: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.backendType,
    author_code: 'official',
    author_name: null,
    availability: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.availability,
    delist_reason: null,
    firecore_cost: 0,
    total_bytes: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.totalBytes,
    install_state: 'not_installed',
    resources: BUILTIN_MODULE_CATALOG_META.decision_model_cpu_onnx.resourceIds.map(
      buildResourceSpecFromCatalog
    )
  }
]
