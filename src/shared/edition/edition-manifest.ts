/**
 * 双版本单一真相源声明式清单 (EditionBundleManifest SSOT)
 *
 * 100% 纯浏览器安全叶子模块：严禁导入 node:*、electron 或反向导入 pro/。
 * 变更任何版本能力、配额、升级槽位、内置插件或 IPC 策略后，必须运行：
 *   `pnpm --filter desktop codegen:edition-manifest`
 * 以同步生成 `apps/desktop/src/shared/resources/edition-manifest.json`。
 *
 * // @pitfall: perception_nsfw 启用、nsfw-l3 打包与 l1_only 写/读双侧过滤为正交策略，禁止合并或回退
 */

export type FireflyEdition = 'full' | 'search_free'

export interface EditionIdentity {
  readonly edition: FireflyEdition
  readonly productName: string
  readonly displayNameZh: string
  readonly displayNameEn: string
  readonly bundleId: string
  readonly userDataDirName: string
  readonly updaterCacheDirName: string
  readonly modelsDirName: string
  readonly programDataAppDirName: string
  readonly protocolScheme: string
  readonly updateChannel: string
  readonly websiteOrigin: string
  readonly downloadOrigin: string
  readonly installerGuid: string
}

export const ALL_EDITION_CAPABILITY_IDS = [
  'virtual_directory',
  'organize',
  'plugin_center',
  'cloud_account',
  'license',
  'external_api',
  'workflow_engine',
  'generative_llm',
  'perception_nsfw',
  'perception_nsfw_fine_grained',
  'voice_tts',
  'text_preview_tts',
  'subtitle_basic_asr',
  'subtitle_translation',
  'subtitle_bilingual',
  'pending_backfill',
  'advanced_ai_prompts',
  'config_audit',
  'basic_ai_engine_settings',
  'content_extraction_settings',
  'workspace_plugins',
  'smart_hibernation_runtime',
  'smart_hibernation_setting',
  'plugin_storage_dir_setting',
  'multi_workspace',
  'gemma_unified_search',
  'unit_recognition',
  'analysis_ignore_rules',
  'storage_energy',
  'av_enhance'
] as const

export type EditionCapabilityId = (typeof ALL_EDITION_CAPABILITY_IDS)[number]

export type SensitiveTagLevelPolicy = 'all_levels' | 'l1_only'

export type FullEditionUtmMedium =
  | 'about_dialog'
  | 'settings_compare'
  | 'bilingual_subtitle_hint'
  | 'upgrade_banner'
  | 'website'
  | 'workspace_more_directories'
  | 'file_list_batch_organize'
  | 'preview_fine_grained_nsfw'

export type EditionUpgradeSlotId =
  | 'workspace_more_directories'
  | 'file_list_batch_organize'
  | 'preview_fine_grained_nsfw'
  | 'video_bilingual_subtitle'
  | 'about_dialog_full_edition'
  | 'settings_compare_full_edition'

/** 纯数据配置（零函数成员，可直接序列化入 JSON 清单） */
export interface EditionUpgradeSlotConfig {
  readonly slot: EditionUpgradeSlotId
  readonly utmMedium: FullEditionUtmMedium
  readonly i18nKey: string
  readonly pathname?: string
}

export type PackagingVariant = 'offline' | 'app-only'

export type SupportedPackageArch = 'x64' | 'arm64' | 'universal'

/**
 * 仅 full 版本需要打包进 ASAR 的外部依赖（search_free 通过 Vite 虚拟桩隔离并从 ASAR 剥离）。
 * 100% 纯字符串数组，保持浏览器安全（零 node:* / Electron / t() 导入）。
 */
export const FULL_ONLY_EXTERNAL_DEPENDENCIES = [
  'llamaindex',
  '@llamaindex/openai',
  '@llamaindex/env',
  '@llamaindex/core',
  'js-tiktoken',
  '@anthropic-ai/sdk',
  'openai',
  'cohere-ai',
  'portkey-ai'
] as const

/** 构建/打包校验正交上下文（contractEdition 与 edition 严禁混用） */
export interface EditionBuildContext {
  readonly edition: FireflyEdition
  readonly contractEdition: 'pro' | 'community'
  readonly packagingVariant: PackagingVariant
}

export interface EditionPluginManifestEntry {
  /** 匹配 builtin-plugin-catalog.ts 权威目录模块 ID */
  readonly id: string
  readonly autoActivateOnStartup: boolean
  /** 仅作用于新建工作区，严禁回写存量工作区配置 */
  readonly workspaceDefaultEnabled: boolean
  readonly requiredModelAssets: readonly string[]
}

/** 去正则化 IPC 策略：deny 优先于 allow；search_free 强制 allowlist 默认拒绝 */
export interface EditionIpcPolicy {
  readonly mode: 'allow_all' | 'allowlist'
  readonly allowExact: readonly string[]
  readonly allowPrefixes: readonly string[]
  readonly denyExact: readonly string[]
  readonly denyPrefixes: readonly string[]
}

export interface EditionPackagingVariantRule {
  readonly requiredFiles?: readonly string[]
  readonly requiredFilesByArch?: Readonly<Partial<Record<SupportedPackageArch, readonly string[]>>>
  readonly excludedAssetGlobs?: readonly string[]
}

/**
 * 规范化打包目标架构（纯函数，严禁读取 process.arch）。
 * 仅接受 x64 / arm64 / universal（含常见别名 amd64 / x86_64 / aarch64），未知架构返回 null 由调用方 fail-closed 拒绝。
 */
export function normalizeSupportedPackageArch(
  rawArch?: string | null
): SupportedPackageArch | null {
  if (typeof rawArch !== 'string') return null
  const norm = rawArch.trim().toLowerCase()
  if (norm === 'x64' || norm === 'amd64' || norm === 'x86_64') return 'x64'
  if (norm === 'arm64' || norm === 'aarch64') return 'arm64'
  if (norm === 'universal') return 'universal'
  return null
}

/**
 * 按显式传入的目标架构解析 packagingVariant 的完整 requiredFiles 集合。
 * 当规则声明了 requiredFilesByArch 时，遇到未知或未声明架构立即抛错（fail-closed）。
 */
export function resolveVariantRequiredFilesForArch(
  rule: EditionPackagingVariantRule | null | undefined,
  arch?: string | null
): string[] {
  const base = Array.isArray(rule?.requiredFiles) ? [...rule.requiredFiles] : []
  const byArch = rule?.requiredFilesByArch
  if (!byArch || Object.keys(byArch).length === 0) {
    return base
  }
  const normalizedArch = normalizeSupportedPackageArch(arch)
  if (!normalizedArch) {
    throw new Error(
      `[edition-manifest] 非法或缺失目标架构 "${String(arch ?? '')}"，无法解析 requiredFilesByArch（仅允许 x64 / arm64 / universal）`
    )
  }
  const archFiles = byArch[normalizedArch]
  if (!Array.isArray(archFiles) || archFiles.length === 0) {
    throw new Error(
      `[edition-manifest] requiredFilesByArch 未声明架构 "${normalizedArch}" 的必需资产清单`
    )
  }
  return Array.from(new Set([...base, ...archFiles]))
}

export interface EditionManifestProfile {
  readonly identity: EditionIdentity
  readonly bundledPlugins: readonly EditionPluginManifestEntry[]
  readonly bundledModelAssets: readonly string[]
  readonly excludedAssetGlobs: readonly string[]
  /** 生效排除集 = profile.excludedAssetGlobs ∪ variant.excludedAssetGlobs，且与 requiredFiles 互斥 */
  readonly packagingVariants: Readonly<Record<PackagingVariant, EditionPackagingVariantRule>>
  /** 编译期穷尽每个 EditionCapabilityId，无需手写 enabled/disabled 双数组 */
  readonly capabilities: Readonly<Record<EditionCapabilityId, boolean>>
  readonly allowedPages: readonly string[]
  readonly allowedGlobalSettings: readonly string[]
  readonly allowedWorkspaceTabs: readonly string[]
  readonly hardIgnorePatterns: readonly string[]
  readonly upgradeSlots: Readonly<Partial<Record<EditionUpgradeSlotId, EditionUpgradeSlotConfig>>>
  readonly ipcPolicy: EditionIpcPolicy
  readonly quotas: {
    readonly maxWorkspaceCount: number | null
    readonly videoAnalysisCapSec: number | null
    readonly sensitiveTagPolicy: SensitiveTagLevelPolicy
  }
}

export interface EditionBundleManifest {
  readonly schemaVersion: 1
  readonly fullOnlyExternalDependencies: readonly string[]
  readonly editions: Readonly<Record<FireflyEdition, EditionManifestProfile>>
}

const FULL_IDENTITY: EditionIdentity = {
  edition: 'full',
  productName: 'firefly-ai-folder_v4',
  displayNameZh: '萤核智能文件夹',
  displayNameEn: 'Firefly AI Folder',
  bundleId: 'com.firefly.ai-folder',
  userDataDirName: 'firefly-ai-folder_v4',
  updaterCacheDirName: 'firefly-ai-folder_v4-updater',
  modelsDirName: 'firefly-models',
  programDataAppDirName: 'firefly-ai-folder',
  protocolScheme: 'firefly-ai-folder',
  updateChannel: 'latest',
  websiteOrigin: 'https://www.aifolder.net',
  downloadOrigin: 'https://download.iocn.cn/firefly-ai-folder',
  installerGuid: '9f3e7b1a-5c24-4d8e-8a11-3b7e2f4c9d01'
}

const SEARCH_FREE_IDENTITY: EditionIdentity = {
  edition: 'search_free',
  productName: 'firefly-alight',
  displayNameZh: '萤核千寻',
  displayNameEn: 'Firefly Alight',
  bundleId: 'com.firefly.alight',
  userDataDirName: 'firefly-alight_v1',
  updaterCacheDirName: 'firefly-alight_v1-updater',
  modelsDirName: 'firefly-alight-models',
  programDataAppDirName: 'firefly-alight',
  protocolScheme: 'firefly-alight',
  updateChannel: 'alight',
  websiteOrigin: 'https://fireflyalight.com',
  downloadOrigin: 'https://download.iocn.cn/firefly-alight',
  installerGuid: 'a17f9c4e-8b3d-4e21-9a56-7c8d9e0f1a2b'
}

export const EDITION_MANIFEST = {
  schemaVersion: 1,
  fullOnlyExternalDependencies: FULL_ONLY_EXTERNAL_DEPENDENCIES,
  editions: {
    full: {
      identity: FULL_IDENTITY,
      bundledPlugins: [],
      bundledModelAssets: ['chinese-clip', 'bekko-a8m'],
      excludedAssetGlobs: [],
      packagingVariants: {
        offline: {
          requiredFiles: [],
          excludedAssetGlobs: []
        },
        'app-only': {
          requiredFiles: [],
          excludedAssetGlobs: []
        }
      },
      capabilities: {
        virtual_directory: true,
        organize: true,
        plugin_center: true,
        cloud_account: true,
        license: true,
        external_api: true,
        workflow_engine: true,
        generative_llm: true,
        perception_nsfw: true,
        perception_nsfw_fine_grained: true,
        voice_tts: true,
        text_preview_tts: true,
        subtitle_basic_asr: true,
        subtitle_translation: true,
        subtitle_bilingual: true,
        pending_backfill: true,
        advanced_ai_prompts: true,
        config_audit: true,
        basic_ai_engine_settings: true,
        content_extraction_settings: true,
        workspace_plugins: true,
        smart_hibernation_runtime: true,
        smart_hibernation_setting: true,
        plugin_storage_dir_setting: true,
        multi_workspace: true,
        gemma_unified_search: true,
        unit_recognition: true,
        analysis_ignore_rules: true,
        storage_energy: true,
        av_enhance: true
      },
      allowedPages: [
        'REAL_DIRECTORY',
        'ANALYZED_DIRECTORY',
        'VIRTUAL_DIRECTORY',
        'SEARCH_OVERLAY',
        'PREVIEW_WINDOW',
        'PLUGIN_CENTER',
        'SETTINGS'
      ],
      allowedGlobalSettings: [
        'interface',
        'analysis_ignore_rules',
        'unit_recognition',
        'storage_energy',
        'ai_engine',
        'tts',
        'external_api',
        'account',
        'license',
        'plugin_storage_dir',
        'smart_hibernation',
        'config_audit'
      ],
      allowedWorkspaceTabs: [
        'maintenance',
        'unit_recognition',
        'ignore_rules',
        'workspace_plugins',
        'advanced_ai_prompts',
        'content_extraction'
      ],
      hardIgnorePatterns: [],
      upgradeSlots: {},
      ipcPolicy: {
        mode: 'allow_all',
        allowExact: [],
        allowPrefixes: [],
        denyExact: [],
        denyPrefixes: []
      },
      quotas: {
        maxWorkspaceCount: null,
        videoAnalysisCapSec: null,
        sensitiveTagPolicy: 'all_levels'
      }
    },
    search_free: {
      identity: SEARCH_FREE_IDENTITY,
      bundledPlugins: [
        {
          id: 'engine_gemma_unified',
          autoActivateOnStartup: true,
          workspaceDefaultEnabled: true,
          requiredModelAssets: ['embeddinggemma-2-onnx']
        },
        {
          id: 'asr_sensevoice_onnx',
          autoActivateOnStartup: true,
          workspaceDefaultEnabled: true,
          requiredModelAssets: ['sensevoice-onnx']
        },
        {
          // @pitfall: perception_nsfw 启用、nsfw-l3 打包与 l1_only 写/读双侧过滤为正交策略，禁止合并或回退
          id: 'perception_nsfw',
          autoActivateOnStartup: true,
          workspaceDefaultEnabled: true,
          requiredModelAssets: ['nsfw-mobilenetv2', 'nsfw-l3']
        },
        {
          // 与 perception_nsfw 同构：随包内置 decision_model_cpu_onnx（按架构选 avx2/arm64 + 独立校准子资源）
          id: 'decision_model_cpu_onnx',
          autoActivateOnStartup: true,
          workspaceDefaultEnabled: true,
          requiredModelAssets: [
            'decision-model-cpu-onnx-avx2',
            'decision-model-cpu-onnx-arm64',
            'decision-calibration-cpu-onnx'
          ]
        }
      ],
      bundledModelAssets: [
        'embeddinggemma-2-onnx',
        'sensevoice-onnx',
        'nsfw-mobilenetv2',
        'nsfw-l3',
        'decision-model-cpu-onnx-avx2',
        'decision-model-cpu-onnx-arm64',
        'decision-calibration-cpu-onnx'
      ],
      excludedAssetGlobs: [
        'models/moss-tts/**',
        'models/m5-tts/**',
        'models/llama/**',
        'binaries/llama-server*'
      ],
      packagingVariants: {
        offline: {
          requiredFiles: [
            'bundled-plugins/_shared/emb-391b9a03/.ready.json',
            'bundled-plugins/_shared/nsfw-d1a5b4e4/.ready.json',
            'bundled-plugins/_shared/nsfw-71e9aaa6/.ready.json',
            'bundled-plugins/_shared/asr-f3b8224c/.ready.json',
            'bundled-plugins/_shared/decision-calibration-cpu-onnx/.ready.json'
          ],
          requiredFilesByArch: {
            x64: ['bundled-plugins/_shared/decision-onnx-avx2/.ready.json'],
            arm64: ['bundled-plugins/_shared/decision-onnx-arm64/.ready.json'],
            universal: [
              'bundled-plugins/_shared/decision-onnx-avx2/.ready.json',
              'bundled-plugins/_shared/decision-onnx-arm64/.ready.json'
            ]
          },
          excludedAssetGlobs: []
        },
        'app-only': {
          requiredFiles: [],
          excludedAssetGlobs: [
            'bundled-plugins/**',
            'bundled-models/**/*.gguf',
            'bundled-models/**/*.onnx',
            'bundled-models/**/*.bin',
            'bundled-models/**/*.safetensors'
          ]
        }
      },
      capabilities: {
        virtual_directory: false,
        organize: false,
        plugin_center: false,
        cloud_account: false,
        license: false,
        external_api: false,
        workflow_engine: false,
        generative_llm: false,
        // @pitfall: perception_nsfw 启用、nsfw-l3 打包与 l1_only 写/读双侧过滤为正交策略，禁止合并或回退
        perception_nsfw: true,
        perception_nsfw_fine_grained: false,
        voice_tts: false,
        text_preview_tts: false,
        subtitle_basic_asr: true,
        subtitle_translation: false,
        subtitle_bilingual: false,
        pending_backfill: false,
        advanced_ai_prompts: false,
        config_audit: false,
        basic_ai_engine_settings: false,
        content_extraction_settings: false,
        workspace_plugins: false,
        smart_hibernation_runtime: false,
        smart_hibernation_setting: false,
        plugin_storage_dir_setting: false,
        multi_workspace: false,
        gemma_unified_search: true,
        unit_recognition: true,
        analysis_ignore_rules: true,
        storage_energy: true,
        av_enhance: false
      },
      allowedPages: ['REAL_DIRECTORY', 'ANALYZED_DIRECTORY', 'SEARCH_OVERLAY', 'PREVIEW_WINDOW'],
      allowedGlobalSettings: [
        'interface',
        'analysis_ignore_rules',
        'unit_recognition',
        'storage_energy'
      ],
      allowedWorkspaceTabs: ['maintenance', 'unit_recognition', 'ignore_rules'],
      hardIgnorePatterns: [
        '**/node_modules/**',
        '**/.git/**',
        '**/.svn/**',
        '**/.hg/**',
        '**/__pycache__/**',
        '**/.venv/**',
        '**/target/debug/**',
        '**/target/release/**',
        '**/$RECYCLE.BIN/**',
        '**/System Volume Information/**',
        '**/.Trash/**',
        '**/.DS_Store'
      ],
      upgradeSlots: {
        workspace_more_directories: {
          slot: 'workspace_more_directories',
          utmMedium: 'workspace_more_directories',
          i18nKey: '更多目录管理与多工作区请体验完整版'
        },
        file_list_batch_organize: {
          slot: 'file_list_batch_organize',
          utmMedium: 'file_list_batch_organize',
          i18nKey: '批量智能整理与虚拟目录请体验完整版'
        },
        preview_fine_grained_nsfw: {
          slot: 'preview_fine_grained_nsfw',
          utmMedium: 'preview_fine_grained_nsfw',
          i18nKey: '更多精细敏感内容分级标签请体验完整版'
        },
        video_bilingual_subtitle: {
          slot: 'video_bilingual_subtitle',
          utmMedium: 'bilingual_subtitle_hint',
          i18nKey: '双语字幕翻译请体验完整版'
        },
        about_dialog_full_edition: {
          slot: 'about_dialog_full_edition',
          utmMedium: 'about_dialog',
          i18nKey: '了解萤核智能文件夹完整版'
        },
        settings_compare_full_edition: {
          slot: 'settings_compare_full_edition',
          utmMedium: 'settings_compare',
          i18nKey: '对比完整版全部能力'
        }
      },
      ipcPolicy: {
        mode: 'allowlist',
        allowExact: [
          'get-app-version',
          'get-app-edition',
          'get-system-info',
          'open-external-url',
          'open-external',
          'open-download-page',
          'get-config',
          'update-config',
          'window-minimize',
          'window-maximize',
          'window-close',
          'window-is-maximized',
          'show-open-dialog',
          'show-save-dialog',
          'show-message-box',
          'show-item-in-folder',
          'open-path-in-explorer',
          'open-file-with-default-app',
          'copy-file-to-clipboard',
          'copy-files-to-clipboard',
          'copy-text-to-clipboard',
          'read-text-from-clipboard',
          'renderer-error',
          'get-resources-path',
          'get-user-home-path',
          'get-machine-id',
          'join-path',
          'detect-libreoffice',
          'detect-system-resources',
          'get-hardware-info',
          'get-recommended-embedding-settings',
          'open-queue-window',
          'close-queue-window',
          'focus-queue-window',
          'toggle-queue-window',
          'queue-window-control',
          'set-queue-view-mode',
          'check-directory-writable',
          'probe-directory-profile',
          'read-directory',
          'read-file-base64',
          'read-file-buffer',
          'write-file',
          'get-all-files',
          'add-workspace-directory',
          'get-all-workspace-directories',
          'get-current-workspace-directory',
          'set-current-workspace-directory',
          'get-directory-analysis-result',
          'get-directory-profile-view',
          'get-effective-directory-config',
          'get-file-analysis-result',
          'get-file-icon',
          'get-workspace-config',
          'getAnalysisIgnoreRules',
          'saveAnalysisIgnoreRules',
          'update-workspace-config',
          'update-workspace-directory-auto-watch',
          'update-workspace-inclusion',
          'update-workspace-whitelist',
          'preview-workspace-inclusion-impact',
          'preview-workspace-whitelist-impact',
          'apply-workspace-policy-mutation',
          'commit-workspace-policy',
          'delete-workspace-directory',
          'reset-workspace-directory',
          'rescanWorkspaceDirectory',
          'scan-workspace-directory',
          'resetAnalysisDatabase',
          'reset-file-analysis',
          'search-workspace-files',
          'tokenize-text',
          'preprocess-text-file',
          'delete-preprocessed-file',
          'filter-directory-files-by-tag',
          'resolve-tag-display-names',
          'delete-file-tag',
          'delete-tag-globally',
          'core-engine-analyze-now',
          'core-engine-enqueue-file',
          'core-engine-enqueue-files',
          'core-engine-get-dimensions',
          'core-engine-get-queue-snapshot',
          'core-engine-is-initialized',
          'core-engine-start-queue',
          'core-engine-stop-queue',
          'voice:transcribe'
        ],
        allowPrefixes: [
          'subtitle:asr',
          'asr:',
          'transcription:start',
          'transcription:stop',
          'transcription:status',
          'transcription:get',
          'transcription:list',
          'transcription:export',
          'media:subtitle:get',
          'media:subtitle:load',
          'media:subtitle:extract',
          'media:subtitle:asr',
          'search:',
          'workspace:',
          'workspace-runtime-context:',
          'file:',
          'files:',
          'file-cleanup/',
          'preview:',
          'preview/',
          'config:',
          'config/',
          'settings:',
          'startup/',
          'database/',
          'analysis:',
          'analysis-queue/',
          'analyzed-directory/',
          'queue-window:',
          'runtime-slot:',
          'engine-bridge/',
          'ffmpeg:',
          'video-stream:',
          'video-chunk-tags:',
          'tag:',
          'tags:',
          'unit:',
          'units/',
          'window:',
          'dialog:',
          'shell:',
          'app:',
          'system:',
          'omni:',
          'omni/',
          'nsfw:',
          'perception-nsfw:',
          'update:',
          'updater:',
          'i18n:',
          'log:'
        ],
        denyExact: [
          'ai-chat',
          'classify-file-with-llm',
          'get-ai-status',
          'initialize-ai-service',
          'llama-server-chat',
          'llama-server-health',
          'llama-server-port',
          'voice:synthesize-to-wav',
          'analyze-directory-context',
          'clear-directory-context',
          'update-directory-context-analysis',
          'generate-directory-policy-pack',
          'cancel-directory-policy-generation',
          'apply-directory-naming-template-to-files',
          'count-directory-naming-template-targets',
          'get-local-workflows',
          'score-workflow-semantics',
          'update-workspace-bound-workflow',
          'core-engine-approve-dimension-expansion',
          'core-engine-reject-dimension-expansion',
          'core-engine-get-pending-expansions',
          'video-stage3-summary:get-by-path',
          'analyzed-directory/rename-directory',
          'analyzed-directory/delete-directory',
          'analyzed-directory/cleanup',
          'plugins:install',
          'plugins:uninstall',
          'plugins:enable',
          'plugins:disable',
          'plugins:catalog',
          'plugins:marketplace',
          'auth:login',
          'auth:logout',
          'auth:session',
          'auth:oauth',
          'auth:profile',
          'auth:sync',
          'backfill:enqueue',
          'backfill:run',
          'backfill:resume',
          'backfill:list'
        ],
        denyPrefixes: [
          'organize:',
          'organize-real-directory/',
          'virtual-dir:',
          'virtualDirectory:',
          'virtual-directory/',
          'plugin-center:',
          'account:',
          'deviceBind/',
          'userTier/',
          'invitation/',
          'cloud-sync/',
          'cloud-model-config:',
          'license:',
          'license/',
          'subscription:',
          'entitlement:',
          'external-api:',
          'workflow:',
          'tts:',
          'voice-tts:',
          'subtitle:translate',
          'subtitle:bilingual',
          'translation:',
          'ai-service/',
          'ai-service:',
          'llama-server-',
          'llm-gateway/',
          'video-backfill:',
          'batch-rename:',
          'batch-tag:',
          'duplicate:',
          'empty-folder/'
        ]
      },
      quotas: {
        maxWorkspaceCount: 1,
        videoAnalysisCapSec: 300,
        sensitiveTagPolicy: 'l1_only'
      }
    }
  }
} as const satisfies EditionBundleManifest
